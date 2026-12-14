/**
 * THE CONNECTOR FOLLOWS ACCESS ON THE NEXT CALL, against the database.
 *
 * Every tool call reads `accessSnapshot` fresh and runs it through `refusal`
 * and `toolAccess`, so these pin that each kind of access change is in that
 * snapshot at once — an app taken away, a screen narrowed, a level raised,
 * the account switched off, a person blocked, the switch turned off — and
 * that the triggers in 0415 move `access_version` (which keys the SQL views'
 * caches) for each of them, including a manager whose team changed.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, appModuleAccess, appSettings, mcpPeople, users } from "@/db/schema";
import { accessSnapshot, mcpSettings } from "./access-snapshot";
import { activePeople, connections, personRules, reach, recentCalls, toolUse, usageOn } from "./admin-service";
import { connectorCard, connectorStatus } from "./status";
import { refusal, toolAccess } from "./policy";
import { TOOLS } from "./tools";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
let n = 0;

async function person(name: string) {
  n++;
  const [u] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase()}${n}@test.local`,
      phone: `98300${String(10000 + n)}`,
      passwordHash: "x",
      role: "associate",
      initials: name.slice(0, 2).toUpperCase(),
    })
    .returning();
  return u;
}

async function setting(key: string, value: unknown) {
  await db
    .insert(appSettings)
    .values({ key, value, valueType: typeof value === "boolean" ? "boolean" : "text", category: "ai", label: key })
    .onConflictDoUpdate({ target: appSettings.key, set: { value } });
}

async function version(userId: string) {
  const [u] = await db.select({ v: users.accessVersion }).from(users).where(eq(users.id, userId));
  return u.v;
}

/** What the assistant would be offered now, as a connection that allowed changes. */
async function offered(userId: string): Promise<{ refused: string | null; tools: Set<string> }> {
  const [s, { settings }] = await Promise.all([accessSnapshot(userId), mcpSettings()]);
  if (!s) return { refused: "inactive", tools: new Set() };
  const refused = refusal(s, settings);
  if (refused) return { refused, tools: new Set() };
  return { refused: null, tools: new Set(toolAccess(TOOLS, s, "read write", settings).visible.map((v) => v.tool.name)) };
}

before(async () => {
  await db.execute(sql`truncate table mcp_people, app_module_access, app_access, sessions, users restart identity cascade`);
});
beforeEach(async () => {
  await setting("mcp.enabled", true);
  await setting("mcp.writesEnabled", true);
  await setting("mcp.audience", "everyone");
  await setting("mcp.writesAudience", "managers");
});
after(async () => {
  await db.execute(sql`delete from app_settings where key like 'mcp.%'`);
  await db.$client.end();
});

test("a web app opens the assistant; the handset and factory apps alone do not", async () => {
  const field = await person("Fieldonly");
  await db.insert(appAccess).values({ id: id("aca"), userId: field.id, app: "field", role: "associate" });
  assert.match((await offered(field.id)).refused ?? "", /web apps/);

  const desk = await person("Desk");
  await db.insert(appAccess).values({ id: id("aca"), userId: desk.id, app: "crm", role: "associate" });
  const o = await offered(desk.id);
  assert.equal(o.refused, null);
  assert.ok(o.tools.has("outstanding"));
  assert.ok(!o.tools.has("log_call"), "changes are for managers by default");
});

test("audience 'granted' needs the connector app itself", async () => {
  await setting("mcp.audience", "granted");
  const p = await person("Granted");
  await db.insert(appAccess).values({ id: id("aca"), userId: p.id, app: "crm", role: "associate" });
  assert.match((await offered(p.id)).refused ?? "", /Access screen/);
  await db.insert(appAccess).values({ id: id("aca"), userId: p.id, app: "connector", role: "associate" });
  assert.equal((await offered(p.id)).refused, null);
});

test("each access change is in the very next snapshot, and moves the version", async () => {
  const p = await person("Mover");
  const v0 = await version(p.id);
  await db.insert(appAccess).values({ id: id("aca"), userId: p.id, app: "crm", role: "associate" });
  const v1 = await version(p.id);
  assert.ok(v1 > v0, "granting an app moves the version");
  assert.ok((await offered(p.id)).tools.has("outstanding"));

  /* A screen narrowed away takes its tools with it. */
  await db.insert(appModuleAccess).values({ id: id("amx"), userId: p.id, app: "crm", module: "crm.reminders" });
  const v2 = await version(p.id);
  assert.ok(v2 > v1, "narrowing a screen moves the version");
  const narrowed = await offered(p.id);
  assert.ok(!narrowed.tools.has("outstanding"), "Outstanding is not on their screens any more");
  assert.ok(narrowed.tools.has("reminders"));
  assert.ok(!narrowed.tools.has("query_crm"), "a query over the whole book needs the Customers screen");

  /* A level raised opens changes. */
  await db.update(appAccess).set({ role: "manager" }).where(and(eq(appAccess.userId, p.id), eq(appAccess.app, "crm")));
  const v3 = await version(p.id);
  assert.ok(v3 > v2, "a level changed moves the version");
  assert.ok((await offered(p.id)).tools.has("add_reminder"));

  /* The app taken away: nothing left. */
  await db.delete(appAccess).where(eq(appAccess.userId, p.id));
  assert.ok((await version(p.id)) > v3, "taking an app away moves the version");
  assert.match((await offered(p.id)).refused ?? "", /web apps/);
});

test("switched off, blocked, or the account closed — refused on the next call", async () => {
  const p = await person("Stopper");
  await db.insert(appAccess).values({ id: id("aca"), userId: p.id, app: "crm", role: "associate" });
  assert.equal((await offered(p.id)).refused, null);

  await setting("mcp.enabled", false);
  assert.match((await offered(p.id)).refused ?? "", /switched off/);
  await setting("mcp.enabled", true);

  const before = await version(p.id);
  await db.insert(mcpPeople).values({ userId: p.id, blockedAt: new Date() });
  assert.ok((await version(p.id)) > before, "a block moves the version");
  assert.match((await offered(p.id)).refused ?? "", /turned the AI assistant off/);
  await db.update(mcpPeople).set({ blockedAt: null }).where(eq(mcpPeople.userId, p.id));
  assert.equal((await offered(p.id)).refused, null);

  await db.update(users).set({ active: false }).where(eq(users.id, p.id));
  assert.equal(await accessSnapshot(p.id), null);
});

test("a person's own rule on changes beats the organisation's", async () => {
  const p = await person("Ruled");
  await db.insert(appAccess).values({ id: id("aca"), userId: p.id, app: "crm", role: "associate" });
  assert.ok(!(await offered(p.id)).tools.has("log_call"));
  await db.insert(mcpPeople).values({ userId: p.id, writes: "allowed" });
  assert.ok((await offered(p.id)).tools.has("log_call"));
  await db.update(mcpPeople).set({ writes: "denied" }).where(eq(mcpPeople.userId, p.id));
  await setting("mcp.writesAudience", "everyone");
  assert.ok(!(await offered(p.id)).tools.has("log_call"), "refused for them even when everyone may");
});

test("a manager's version moves when somebody joins or leaves their team", async () => {
  const boss = await person("Boss");
  const big = await person("Bigboss");
  await db.update(users).set({ reportsToId: big.id }).where(eq(users.id, boss.id));
  const p = await person("Report");
  const [b0, g0] = [await version(boss.id), await version(big.id)];
  await db.update(users).set({ reportsToId: boss.id }).where(eq(users.id, p.id));
  assert.ok((await version(boss.id)) > b0, "the new manager");
  assert.ok((await version(big.id)) > g0, "and the manager above them");
  const b1 = await version(boss.id);
  await db.update(users).set({ reportsToId: null }).where(eq(users.id, p.id));
  assert.ok((await version(boss.id)) > b1, "the old manager when they leave");
});

test("the console's and the page's reads run against the real schema", async () => {
  /* Every one of these once failed only at runtime (a Date bound into raw SQL
     the driver cannot send) — on an empty table as much as a full one. */
  const p = await person("Reader");
  await db.insert(appAccess).values({ id: id("aca"), userId: p.id, app: "crm", role: "associate" });
  const [r, c, rules, people, use, conns, calls, tools] = await Promise.all([
    reach(),
    connectorCard(p.id),
    personRules(),
    activePeople(),
    usageOn("2026-12-15"),
    connections(),
    recentCalls(),
    toolUse(),
  ]);
  assert.equal(typeof r.consented, "number");
  assert.equal(r.oldAddressWeek, 0);
  assert.equal(c.show, true);
  assert.ok(Array.isArray(rules) && Array.isArray(use) && Array.isArray(conns) && Array.isArray(calls) && Array.isArray(tools));
  assert.ok(people.some((x) => x.id === p.id));
  const status = await connectorStatus(p.id);
  assert.equal(status.refused, null);
  assert.ok(status.reads.some((t) => t.name === "outstanding"));
});

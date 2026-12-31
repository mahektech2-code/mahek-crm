/**
 * HRMS and expense ticks against a real database: what Manage access gives is
 * what opens and what may be written, and migration 0482 gives today's HR
 * manager full HR access.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, appModuleAccess, appScreenAccess, hrmsUserPowers, users } from "@/db/schema";
import { canFor } from "@/lib/access-control";
import { setTestUser } from "@/lib/auth";
import { atScreen, has, hrmsContext, requireHrmsWrite } from "@/lib/hrms/access";
import { HRMS_POWERS } from "@/lib/hrms/powers";
import { HRMS_SCREENS, HRMS_TABS } from "@/lib/hrms/registry";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { expenseDesk } from "@/lib/services/expense-entry-service";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
type App = "hrms" | "accounts" | "founder";

async function person(name: string, app: App, position: "associate" | "manager" | "everyone", ticks: Record<string, "" | "E" | "D">, powers: string[] = []) {
  const [u] = await db.insert(users).values({ id: id("usr"), name, email: `${id("x")}@ticks.test`, phone: testPhone(), passwordHash: "x", role: position === "associate" ? "associate" : "manager", initials: "TT" }).returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app, role: position === "associate" ? "associate" : "manager", position });
  for (const [k, t] of Object.entries(ticks)) {
    await db.insert(appScreenAccess).values({ id: id("asa"), userId: u.id, app, screen: `${app}.${k}`, canEdit: t !== "", canDelete: t === "D" });
    await db.insert(appModuleAccess).values({ id: id("ama"), userId: u.id, app, module: `${app}.${k}` });
  }
  for (const power of powers) await db.insert(hrmsUserPowers).values({ userId: u.id, power });
  return u;
}
const as = async (u: typeof users.$inferSelect) => {
  setTestUser(u);
  return hrmsContext();
};

before(async () => {
  await db.execute(sql`truncate users, employees, audit_log restart identity cascade`);
});
after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("Edit on an HR screen opens it and works there, with no tick on People", async () => {
  const u = await person("Olga Offices", "hrms", "manager", { offices: "E", assetStock: "E", settings: "E", employees: "" });
  const ctx = await as(u);
  for (const s of ["offices", "assetStock", "settings", "refLists"]) assert.ok(ctx.screens.has(s), s);
  assert.ok(!ctx.screens.has("idCards"), "People was given at Access only");
  assert.ok(has(await requireHrmsWrite("offices"), "hr"));
  assert.ok(has(await requireHrmsWrite("settings"), "admin"));
  assert.ok(!has(await requireHrmsWrite("employees"), "hr"), "and nothing carries over to People");
});

test("an employee given HR's screens at Access sees none of them", async () => {
  const ctx = await as(await person("Asha Employee", "hrms", "associate", { offices: "", settings: "", onboarding: "", assetStock: "" }));
  for (const s of ["offices", "settings", "onboarding", "assetStock"]) assert.ok(!ctx.screens.has(s), s);
});

test("0482 gives the HR manager every screen and list, everybody's records, and never payroll approval; others stay as they were", async () => {
  const hr = await person("Hema HR", "hrms", "manager", { employees: "E", settings: "E", payroll: "E", leave: "D" }, ["hr", "payroll", "verifyExp"]);
  const boss = await person("Mina Manager", "hrms", "manager", { leave: "" });
  const clerk = await person("Clerk", "accounts", "manager", { payments: "E", expenses: "" });
  const reader = await person("Reader", "accounts", "associate", { payments: "", expenses: "" });
  assert.equal((await expenseDesk(clerk)).mayMatch, false);
  await db.transaction(async (tx) => {
    for (const q of readFileSync("drizzle/0482_ticks_that_work.sql", "utf8").split("--> statement-breakpoint")) await tx.execute(sql.raw(q));
  });
  const ctx = await as(hr);
  assert.equal(ctx.ticks?.position, "everyone");
  for (const s of HRMS_SCREENS) if (!s.views) assert.ok(ctx.screens.has(s.key), s.key);
  const shut = HRMS_TABS.filter((x) => !x.tab.flag && !ctx.screens.has(x.tab.key)).map((x) => x.tab.key);
  assert.deepEqual(shut, [], "every list opens");
  assert.deepEqual(HRMS_POWERS.filter((p) => !ctx.powers.has(p)), ["payApprove", "pay", "advance"]);
  for (const { tab } of HRMS_TABS) {
    const mod = tab.view === "list" ? hrmsScreenModule(tab.key) : undefined;
    if (mod) await mod.load(atScreen(ctx, tab.key), {});
  }
  const other = await as(boss);
  assert.equal(other.ticks?.position, "manager");
  assert.ok(!other.screens.has("offices"));
  const [row] = await db.select().from(appAccess).where(eq(appAccess.userId, boss.id));
  assert.equal(row.position, "manager");
});

test("expenses answer to their own ticks", async () => {
  const [c] = await db.select().from(users).where(eq(users.name, "Clerk"));
  const [r] = await db.select().from(users).where(eq(users.name, "Reader"));
  const matcher = await person("Matcher", "accounts", "associate", { expenses: "E" });
  setTestUser(c);
  assert.deepEqual(await expenseDesk(c), { opens: true, mayReturn: true, mayMatch: true, maySetUp: true });
  setTestUser(r);
  assert.deepEqual(await expenseDesk(r), { opens: true, mayReturn: true, mayMatch: false, maySetUp: false });
  assert.deepEqual(await expenseDesk(matcher), { opens: true, mayReturn: true, mayMatch: true, maySetUp: false });
  assert.equal(await canFor(matcher, "payment.confirm"), false, "matching an expense is not confirming a payment");
  const founder = await person("Fay Founder", "founder", "manager", { expenses: "E" });
  assert.equal(await canFor(founder, "expense.founder"), true);
});

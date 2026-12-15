/**
 * THE THREE PERMANENT TOOLS, through the endpoint an assistant calls: a tool
 * run by name is that tool — same access, same record, same preview — and the
 * read-only one can never save anything.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, bills, customers, mcpCalls, mcpClients, mcpGrants, reminders, sessions, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { addDays } from "@/lib/business-date";
import { invalidateConfig, seedConfig, updateSetting } from "@/lib/config/store";
import { recomputeFollowUpState, recomputeOutstanding, today } from "@/lib/recompute";
import { testPhone } from "@/lib/test-phone";
import { newToken } from "./oauth-rules";
import { handleMcpPost } from "./server";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
let me: typeof users.$inferSelect;
let shopId: string;

async function connect(scopes: string): Promise<string> {
  const [token, client, grant] = [newToken("mcpa_"), id("cl"), id("gr")];
  await db.insert(mcpClients).values({ id: client, name: "Claude", redirectUris: [] });
  await db.insert(mcpGrants).values({ id: grant, userId: me.id, clientId: client, scopes, refreshHash: grant, accessSessionId: token });
  await db.insert(sessions).values({ id: token, userId: me.id, expiresAt: new Date(Date.now() + 3_600_000), mcpGrantId: grant });
  return token;
}

async function rpc(token: string, method: string, params: unknown = {}) {
  const res = await handleMcpPost(
    new Request("http://localhost/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answer's shape is what is being asserted
  return ((await res.json()) as { result: any }).result;
}
const call = (token: string, name: string, args: unknown = {}) => rpc(token, "tools/call", { name, arguments: args });
const listed = async (token: string) => ((await rpc(token, "tools/list")).tools as { name: string }[]).map((t) => t.name);

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run against mahekone_test");
});
beforeEach(async () => {
  await db.execute(sql`truncate table follow_up_attempts, follow_up_states, payments, bills, mcp_calls, mcp_daily, mcp_previews, mcp_grants, mcp_clients, mcp_people, sessions, reminders, customers, app_module_access, app_access, users, app_settings restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  [me] = await db.insert(users).values({ id: id("usr"), name: "Asha", email: `${id("e")}@test.local`, phone: testPhone(), passwordHash: "x", role: "manager", initials: "AS" }).returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: me.id, app: "crm", role: "manager" });
  for (const k of ["mcp.enabled", "mcp.writesEnabled"] as const) await updateSetting(k, true, me.id);
  invalidateConfig();
  [{ id: shopId }] = await db
    .insert(customers)
    .values({ id: id("cus"), name: "Gateway Paints", contactPerson: "C", phone: testPhone(), city: "Pune", region: "Maharashtra", status: "active", ownerId: me.id, salesAmId: me.id })
    .returning();
  setTestUser(me);
});
after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("every connection is offered them, and the live list matches what it may use", async () => {
  const both = await connect("read write");
  const names = await listed(both);
  assert.deepEqual(names.slice(0, 3), ["mahekone_tools", "run_lookup", "run_change"]);
  const live = (await call(both, "mahekone_tools")).structuredContent.tools.map((t: { name: string }) => t.name);
  assert.deepEqual(live, names.slice(3));
  assert.ok(!(await listed(await connect("read"))).includes("run_change"));
});

test("a lookup by name answers as the tool itself, and is recorded as that tool", async () => {
  const token = await connect("read write");
  const direct = await call(token, "find_customers", { query: "Gateway" });
  const named = await call(token, "run_lookup", { tool: "find_customers", arguments: { query: "Gateway" } });
  assert.match(direct.content[0].text, /Gateway Paints/);
  assert.deepEqual(named, direct);
  assert.deepEqual((await db.select({ tool: mcpCalls.tool }).from(mcpCalls)).map((r) => r.tool), ["find_customers", "find_customers"]);
});

test("what this person may not use is refused through them too", async () => {
  const token = await connect("read write");
  const out = await call(token, "run_lookup", { tool: "erp_stock" });
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /Not available: needs an app/);
  const readOnly = await connect("read");
  const change = await call(readOnly, "run_change", { tool: "add_reminder", arguments: {} });
  assert.match(change.content[0].text, /reading only/);
  assert.match((await call(token, "run_lookup", { tool: "no_such" })).content[0].text, /mahekone_tools lists what there is now/);
});

test("a change is saved through run_change alone; a wrong field comes back with the right ones", async () => {
  const token = await connect("read write");
  const { arguments: fields } = (await call(token, "mahekone_tools", { names: ["add_reminder"] })).structuredContent.tools[0];
  assert.ok(fields.properties.customer_id, JSON.stringify(fields));
  const bad = await call(token, "run_change", { tool: "add_reminder", arguments: {} });
  assert.equal(bad.isError, true);
  assert.deepEqual(bad.structuredContent.arguments, fields);

  const args = { customer_id: shopId, due_date: addDays(await today(), 2), note: "Ring about the drums" };
  const refused = await call(token, "run_lookup", { tool: "add_reminder", arguments: args });
  assert.match(refused.content[0].text, /changes something/);
  assert.equal((await db.select().from(reminders)).length, 0);
  const saved = await call(token, "run_change", { tool: "add_reminder", arguments: args });
  assert.notEqual(saved.isError, true, saved.content[0].text);
  assert.equal((await db.select().from(reminders).where(eq(reminders.customerId, shopId))).length, 1);
});

test("a money-like change still shows its preview first, and its token works inside arguments", async () => {
  const token = await connect("read write");
  /* A promise is taken only from somebody who is overdue. */
  const day = await today();
  await db.insert(bills).values({ id: id("bil"), customerId: shopId, billNo: "B1", billDate: addDays(day, -90), dueDate: addDays(day, -40), paymentPosition: "stated", amount: 1_000_000 });
  await recomputeOutstanding(shopId);
  await recomputeFollowUpState(shopId);
  const promise = { customer_id: shopId, amount_rupees: 5000, by: addDays(day, 3) };
  const first = await call(token, "run_change", { tool: "record_payment_promise", arguments: promise });
  assert.match(first.content[0].text, /^NOT SAVED YET/);
  assert.match(first.content[0].text, /confirm_token inside arguments/);
  const confirm_token = first.structuredContent.confirm_token;
  const changed = await call(token, "run_change", { tool: "record_payment_promise", arguments: { ...promise, amount_rupees: 9000, confirm_token } });
  assert.match(changed.content[0].text, /NOT SAVED YET/, "the token belongs to the amount that was shown");
  const second = await call(token, "run_change", { tool: "record_payment_promise", arguments: { ...promise, confirm_token } });
  assert.notEqual(second.isError, true, second.content[0].text);
  assert.match(second.content[0].text, /promised/);
});

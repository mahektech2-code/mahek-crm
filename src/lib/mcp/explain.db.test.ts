/**
 * THE CONNECTOR'S "WHY" ANSWERS, against the database: each must say what the
 * app itself decided — the Call Log's own list, the bills behind Outstanding,
 * the points the score was added up from — and answer "not found" for a
 * customer or a person outside the asker's own.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, bills, customers, salesTargets, users } from "@/db/schema";
import type { AppId } from "@/lib/apps";
import { setTestUser } from "@/lib/auth";
import { addDays } from "@/lib/business-date";
import { invalidateConfig, seedConfig, updateSetting } from "@/lib/config/store";
import { getConfig } from "@/lib/config/store";
import { recomputeFollowUpState, recomputeOutstanding, today } from "@/lib/recompute";
import { outstandingPage } from "@/lib/services/payment-service";
import { getQueue } from "@/lib/services/queue-service";
import { testPhone } from "@/lib/test-phone";
import { mcpAppContext } from "./app-context";
import type { Level } from "./policy";
import { TOOLS } from "./tools";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
type Person = typeof users.$inferSelect;
let day: string;
let priya: Person;
let other: Person;

async function person(name: string, apps: AppId[]) {
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${id("e")}@test.local`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "XX" })
    .returning();
  for (const app of apps) await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app, role: "associate" });
  return u;
}

async function shop(owner: Person, over: Partial<typeof customers.$inferInsert> = {}) {
  const [row] = await db
    .insert(customers)
    .values({ id: id("cus"), name: `Shop ${randomUUID().slice(0, 6)}`, contactPerson: "C", phone: testPhone(), city: "Pune", region: "Maharashtra", status: "active", ownerId: owner.id, salesAmId: owner.id, ...over })
    .returning();
  return row;
}

async function bill(customerId: string, over: Partial<typeof bills.$inferInsert>) {
  await db.insert(bills).values({ id: id("bil"), customerId, billNo: id("B"), billDate: addDays(day, -60), amount: 100_000, ...over });
  await recomputeOutstanding(customerId);
}

/** Runs a tool as the server does, for whoever is signed in. */
async function ask(name: string, app: AppId, user: Person, input: Record<string, unknown>, level: Level = "associate") {
  const tool = TOOLS.find((t) => t.name === name)!;
  setTestUser(user);
  const out = await mcpAppContext.run({ app, accessVersion: 1 }, () =>
    tool.run(tool.input.parse(input), { user, userId: user.id, userName: user.name, app, held: [app], level, open: {}, grantId: "g", maxRows: 200, today: day }),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answer's shape is what is being asserted
  return out as { summary: string; data: any };
}

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run against mahekone_test");
});
beforeEach(async () => {
  await db.execute(sql`truncate table queue_snapshots, follow_up_attempts, follow_up_states, sales_targets, payments, bills, orders, calls, reminders, customers, app_access, users, app_settings restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  day = await today();
  priya = await person("Priya", ["crm", "sales"]);
  other = await person("Rakesh", ["crm", "sales"]);
  setTestUser(priya);
});
after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("a customer on the list: the same place and the same reason the Call Log gives", async () => {
  const late = await shop(priya, { lastOrderDate: addDays(day, -34), cycleDays: 30, cycleIsDefault: false, cycleConfidence: 80 });
  await shop(priya, { lastOrderDate: addDays(day, -31), cycleDays: 30, cycleIsDefault: false, cycleConfidence: 80 });
  const a = await ask("explain_call", "crm", priya, { customer_id: late.id });
  const queue = await mcpAppContext.run({ app: "crm", accessVersion: 1 }, () => getQueue());
  const at = queue.entries.findIndex((e) => e.customerId === late.id);
  assert.equal(a.data.status, "on_the_list", a.summary);
  assert.equal(a.data.position, at + 1);
  assert.deepEqual(a.data.reasons.map((r: { reason: string }) => r.reason), queue.entries[at].reasons.map((r) => r.label));
  assert.equal(a.data.facts.next_order_expected, addDays(day, -4));
});

test("held back, and simply not due, are two answers — each with its reason", async () => {
  const stop = await shop(priya, { doNotContact: true, lastOrderDate: addDays(day, -34), cycleDays: 30, cycleIsDefault: false });
  const held = await ask("explain_call", "crm", priya, { customer_id: stop.id });
  assert.equal(held.data.status, "held_back");
  assert.match(held.data.held_back_because, /do not contact/i);

  const early = await shop(priya, { lastOrderDate: addDays(day, -16), cycleDays: 60, cycleIsDefault: false, cycleConfidence: 50 });
  const not = await ask("explain_call", "crm", priya, { customer_id: early.id });
  assert.equal(not.data.status, "not_due", not.summary);
  assert.equal(not.data.next.on, not.data.facts.first_call_about_it_from, "the date given is the date the list will use");
});

test("a payment call that is due but kept off the Call Log is said, not left out", async () => {
  await updateSetting("queue.includePaymentDue", false, priya.id);
  invalidateConfig();
  const c = await shop(priya, { lastOrderDate: addDays(day, -5), cycleDays: 22, cycleIsDefault: false });
  await bill(c.id, { dueDate: addDays(day, -40), paymentPosition: "stated" });
  await recomputeFollowUpState(c.id);
  const off = await ask("explain_call", "crm", priya, { customer_id: c.id });
  assert.notEqual(off.data.status, "on_the_list");
  assert.equal(off.data.payment_call.due_today, true);
  assert.match(off.summary, /payment call is due separately/);
});

test("a changed setting changes the explanation", async () => {
  const c = await shop(priya, { lastOrderDate: addDays(day, -16), cycleDays: 60, cycleIsDefault: false, cycleConfidence: 50 });
  const was = (await ask("explain_call", "crm", priya, { customer_id: c.id })).data;
  const config = await getConfig();
  await updateSetting("queue.routineCallPercent", config["queue.routineCallPercent"] + 10, priya.id);
  invalidateConfig();
  const now = (await ask("explain_call", "crm", priya, { customer_id: c.id })).data;
  assert.equal(now.facts.first_call_about_it_from, addDays(was.facts.first_call_about_it_from, 6));
  assert.notDeepEqual(now.settings_used, was.settings_used);
});

test("dues: the bills add up to the Outstanding screen's figure, and what is left out is said", async () => {
  const c = await shop(priya);
  await bill(c.id, { amount: 500_000, paidAmount: 200_000, dueDate: addDays(day, -20), paymentPosition: "stated" });
  await bill(c.id, { amount: 100_000, dueDate: null, paymentPosition: "stated" });
  await bill(c.id, { amount: 900_000, dueDate: addDays(day, -5), paymentPosition: "unstated" });
  const a = await ask("explain_outstanding", "crm", priya, { customer_id: c.id });
  const page = await mcpAppContext.run({ app: "crm", accessVersion: 1 }, () => outstandingPage({}));
  assert.equal(page.rows.find((r) => r.customerId === c.id)?.outstanding, 400_000);
  assert.equal(a.data.outstanding, "₹4,000");
  assert.equal(a.data.figure_on_record, null, "the cached figure agrees");
  assert.equal(a.data.bills.filter((b: { counted: boolean }) => !b.counted).length, 1);
  const from = a.data.bills.map((b: { due_date_from: string }) => b.due_date_from);
  const credit = (await getConfig())["bills.defaultCreditDays"];
  assert.ok(from.includes("Written on the bill") && from.includes(`Bill date plus ${credit} credit days`), from.join("; "));
});

test("a score: the points shown add up to the score, with what was left out named", async () => {
  const month = day.slice(0, 7);
  await db.insert(salesTargets).values({ id: id("tgt"), userId: priya.id, period: month, status: "published", revenueTargetPaise: 10_000_000, newCustomerTarget: 2 });
  const a = await ask("explain_score", "sales", priya, {});
  const sum = a.data.parts.reduce((t: number, p: { points: number }) => t + p.points, 0);
  assert.ok(Math.abs(sum - a.data.score_out_of_100) < 0.01);
  const used = a.data.parts.reduce((t: number, p: { weight_used: number }) => t + p.weight_used, 0);
  assert.ok(Math.abs(used - 100) < 0.05, `weights used come to ${used}`);
  assert.ok(a.data.parts.find((p: { part: string }) => p.part === "Volume in litres").left_out_because);
});

test("somebody else's customer or figures are not found", async () => {
  const theirs = await shop(other);
  for (const t of ["explain_call", "explain_outstanding"]) {
    await assert.rejects(ask(t, "crm", priya, { customer_id: theirs.id }), /No customer with that id/);
  }
  await assert.rejects(ask("explain_score", "sales", priya, { person_id: other.id }), /among the people you can see/);
});

test("an administrator reads the rule as built, with the live settings", async () => {
  const found = await ask("find_rules", "admin", priya, { query: "call log" }, "admin");
  assert.equal(found.data.files[0].file, "src/lib/engines/queue.ts");
  for (const [q, file] of [
    ["how many quiet days after an order", "src/lib/engines/queue.ts"],
    ["when is an overdue customer called about payment", "src/lib/engines/payment-followup.ts"],
    ["how is the sales score worked out", "src/lib/engines/performance.ts"],
    ["how much leave does somebody get", "src/lib/hrms/engines/leave.ts"],
    ["which price list applies to a customer", "src/lib/engines/price-resolution.ts"],
  ]) {
    const files = (await ask("find_rules", "admin", priya, { query: q }, "admin")).data.files.map((f: { file: string }) => f.file);
    assert.equal(files[0], file, `${q}: ${files.join(", ")}`);
  }
  const part = await ask("read_rule", "admin", priya, { file: "src/lib/engines/queue.ts", function_name: "routineDayFor" }, "admin");
  assert.match(part.data.code, /^export function routineDayFor/);
  assert.ok(part.data.settings_now.length > 0);
  await assert.rejects(ask("read_rule", "admin", priya, { file: "src/lib/auth.ts" }, "admin"), /not one of the rules/);
});

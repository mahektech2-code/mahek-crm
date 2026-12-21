/**
 * LIMITS AND APPROVALS — monthly limits, going past them, and who approves,
 * end to end through the real actions. docs/agents/expenses.md, "Limits and
 * approvals". The PRD's AC-21 to AC-33 at the database.
 *
 *   npm run test:integration
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  appAccess,
  appSettings,
  employeeReporting,
  employees,
  expenseAllocations,
  expenseApprovals,
  expenseAssignments,
  expenseEntries,
  expenseLimitExtensions,
  expenseLimits,
  notifications,
  tallyCompanies,
  tallyLedgers,
  tallyVoucherLines,
  tallyVouchers,
  users,
} from "@/db/schema";
import { cancelExpense, saveExpense } from "@/lib/actions/expense-entries";
import { decideApproval, extendCarry, setLimit } from "@/lib/actions/expense-limits";
import { askAdjustmentApproval, decideAdjustment, matchPayment } from "@/lib/actions/expense-matching";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig } from "@/lib/config/store";
import { storedSettingValue } from "@/lib/config/storage";
import type { ExpenseInput } from "@/lib/engines/expense-entries";
import { tallyKey } from "@/lib/engines/expense-matching";
import { expenseList } from "@/lib/services/expense-entry-service";
import { remindExpenseApprovals } from "@/lib/services/expense-approval-reminders";
import { approvalsForUser, approvalsOfExpense, limitsOverview, scopeLedger } from "@/lib/services/expense-limits-service";
import { withSettlement } from "@/lib/services/expense-matching-service";

const DEPT = "Accounts";
const FUEL = "EXP-14-04"; // Vehicle Operating Expenses
const AUTO = "EXP-12-08"; // Employee Travel
type Person = typeof users.$inferSelect;
let desk: Person, admin: Person, boss: Person, worker: Person, direct: Person, alone: Person, outsider: Person;

async function person(name: string, apps: Array<[string, "associate" | "manager" | "admin"]>, department: string | null) {
  const id = `usr_${randomUUID().slice(0, 12)}`;
  const employeeId = `emp_${randomUUID().slice(0, 12)}`;
  await db.insert(employees).values({ id: employeeId, rowNumber: Math.floor(Math.random() * 1e7), employeeCode: `L-${employeeId}`, name, department, status: "active", raw: {}, rowHash: employeeId });
  const [u] = await db
    .insert(users)
    .values({ id, name, email: `${id}@limits.test`, phone: `96${Math.floor(Math.random() * 1e8).toString().padStart(8, "0")}`, passwordHash: "x", role: apps.some(([a]) => a === "admin") ? "admin" : apps[0][1], initials: "XX", employeeId })
    .returning();
  for (const [app, role] of apps) await db.insert(appAccess).values({ id: `aca_${id}_${app}`, userId: id, app: app as typeof appAccess.$inferInsert.app, role });
  return u;
}
const reportsTo = (who: Person, to: Person) => db.insert(employeeReporting).values({ id: `rep_${who.id}`, employeeId: who.employeeId!, managerId: to.employeeId! });

async function setting(key: string, value: unknown, valueType: "integer" | "text") {
  await db.insert(appSettings).values({ key, value: storedSettingValue(value), valueType, category: "payments", label: "x" }).onConflictDoUpdate({ target: appSettings.key, set: { value: storedSettingValue(value) } });
  invalidateConfig();
}

const input = (over: Partial<ExpenseInput> = {}): ExpenseInput => ({
  requestKey: randomUUID(), date: "2026-12-10", company: "mahek", department: DEPT, subcategory: FUEL, amountPaise: 300_000, description: "", payee: "Fuel pump",
  forEmployeeId: null, billNo: "", paidBy: "bank", reference: "", files: [], separate: true, ...over,
});
async function as<T>(who: Person, f: () => Promise<T>) {
  setTestUser(who);
  return f();
}
async function saved(who: Person, over: Partial<ExpenseInput> = {}) {
  const r = await as(who, () => saveExpense(null, input(over)));
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.data.id;
}
const pendingOf = async (expenseId: string) => (await db.select().from(expenseApprovals).where(and(eq(expenseApprovals.expenseId, expenseId), eq(expenseApprovals.status, "pending"))))[0];
const toldTo = async (who: Person) => db.select().from(notifications).where(eq(notifications.userId, who.id));
const limit = (who: Person, over: Partial<Parameters<typeof setLimit>[0]>) =>
  as(who, () => setLimit({ department: DEPT, categoryCode: "EXP-14", amountPaise: 500_000, carryForward: false, carryMonths: 1, month: "2026-12", reason: "", ...over }));

before(async () => {
  desk = await person("Limit Desk", [["accounts", "manager"]], "Finance Office");
  admin = await person("Platform Head", [["admin", "admin"]], "Management");
  boss = await person("Team Boss", [["crm", "manager"]], DEPT);
  worker = await person("Team Worker", [["crm", "associate"]], DEPT);
  direct = await person("Desk Report", [["crm", "associate"]], DEPT);
  alone = await person("No Manager", [["crm", "associate"]], DEPT);
  outsider = await person("Someone Else", [["crm", "associate"]], "Logistics");
  await reportsTo(worker, boss);
  await reportsTo(direct, desk);
});

beforeEach(async () => {
  for (const t of [expenseApprovals, expenseAllocations, expenseAssignments]) await db.delete(t);
  await db.delete(expenseEntries);
  await db.delete(expenseLimits);
  await db.delete(expenseLimitExtensions);
  await db.delete(notifications);
  for (const t of [tallyVoucherLines, tallyVouchers, tallyLedgers, tallyCompanies]) await db.delete(t);
  await setting("expenses.managerApprovalCapPaise", 0, "integer");
  await setting("expenses.approvalReminderHours", 24, "integer");
});
after(async () => {
  setTestUser(null);
  /* Limits left behind would make the next suite's expenses need approving. */
  await db.delete(expenseApprovals);
  await db.delete(expenseLimits);
  await db.delete(expenseLimitExtensions);
  await (db as unknown as { $client: { end(): Promise<void> } }).$client.end();
});

test("only Accounts or an administrator sets a limit; a change says why and keeps the old one (AC-33)", async () => {
  assert.equal((await limit(worker, {})).ok, false);
  assert.equal((await limit(desk, { department: "No Such Department" })).ok, false);
  assert.ok((await limit(desk, {})).ok);
  assert.equal((await limit(admin, { amountPaise: 600_000 })).ok, false, "a change needs its reason");
  assert.ok((await limit(admin, { amountPaise: 600_000, reason: "Diesel went up" })).ok);
  await saved(worker, { amountPaise: 100_000 });
  const [line] = (await limitsOverview("2026-12")).filter((l) => l.categoryCode === "EXP-14");
  assert.deepEqual([line.setting?.amountPaise, line.history.length, line.month?.usedPaise, line.month?.availablePaise], [600_000, 2, 100_000, 500_000]);
});

test("within the limit nothing is asked (AC-01); past it, only the extra goes to the manager (AC-22)", async () => {
  await limit(desk, {});
  await saved(worker);
  const r = await as(worker, () => saveExpense(null, input()));
  assert.ok(!r.ok && r.code === "rule_violation", "asked why first");
  const over = (r as { detail: { overLimit: { extraPaise: number; approvers: string[] } } }).detail.overLimit;
  assert.deepEqual([over.extraPaise, over.approvers], [100_000, ["Team Boss"]]);
  assert.equal((await db.select().from(expenseEntries)).length, 1, "nothing saved until they say why");

  const id = await saved(worker, { overLimitReason: "Two trips to Bhiwandi this week" });
  const a = await pendingOf(id);
  assert.deepEqual([a.extraPaise, a.route, a.approverIds, a.version], [100_000, "manager", [boss.id], 1]);
  assert.equal((await toldTo(boss)).length, 1);
  const [row] = await withSettlement((await as(worker, () => expenseList(worker, "mine", { from: "2026-12-01", to: "2026-12-31" }))).filter((e) => e.id === id));
  assert.equal(row.shown.label, "Waiting for approval");

  assert.equal((await as(worker, () => decideApproval(a.id, "approve", ""))).ok, false, "never their own");
  assert.equal((await as(outsider, () => decideApproval(a.id, "approve", ""))).ok, false, "not theirs to decide");
  assert.deepEqual((await approvalsForUser(boss)).map((x) => x.id), [a.id]);
  assert.deepEqual(await approvalsForUser(outsider), []);
  assert.equal((await as(boss, () => decideApproval(a.id, "reject", ""))).ok, false, "refusing says why");
  assert.ok((await as(boss, () => decideApproval(a.id, "approve", "Fine"))).ok);
  assert.equal((await as(boss, () => decideApproval(a.id, "approve", ""))).ok, false, "decided once");
  assert.equal((await toldTo(worker)).length, 1, "the employee hears the outcome");
  const [after_] = await withSettlement((await expenseList(worker, "mine", { from: "2026-12-01", to: "2026-12-31" })).filter((e) => e.id === id));
  assert.notEqual(after_.shown.label, "Waiting for approval");
});

test("past a category and the department's limit: one request showing both (AC-23)", async () => {
  await limit(desk, {});
  await limit(desk, { categoryCode: null, amountPaise: 700_000 });
  await saved(worker, { amountPaise: 400_000 });
  await saved(worker, { subcategory: AUTO, amountPaise: 200_000 });
  const id = await saved(worker, { amountPaise: 300_000, overLimitReason: "Urgent delivery run" });
  const a = await pendingOf(id);
  assert.equal(a.extraPaise, 200_000, "category: ₹1,000 left of ₹5,000 → ₹2,000 over; department: ₹1,000 left of ₹7,000 → ₹2,000 over");
  assert.equal((a.breaches as unknown[]).length, 2);
  assert.equal((await db.select().from(expenseApprovals)).length, 1);
});

test("who approves: straight to Accounts for a direct report, Admin with no manager, Admin above the manager's ceiling", async () => {
  await limit(desk, { amountPaise: 100 });
  const d = await saved(direct, { overLimitReason: "Needed" });
  const da = await pendingOf(d);
  assert.equal(da.route, "admin");
  assert.ok(da.approverIds.includes(desk.id) && da.approverIds.includes(admin.id));
  const n = await saved(alone, { overLimitReason: "Needed" });
  assert.equal((await pendingOf(n)).route, "admin");
  await setting("expenses.managerApprovalCapPaise", 50_000, "integer");
  const w = await saved(worker, { overLimitReason: "Needed" });
  const wa = await pendingOf(w);
  assert.deepEqual([wa.route, wa.approverIds.includes(boss.id)], ["admin", false]);
  assert.ok((await as(admin, () => decideApproval(wa.id, "approve", ""))).ok, "either Admin-level approver will do");
  assert.equal((await as(desk, () => decideApproval(da.id, "approve", ""))).ok, true);
});

test("an emergency spend is still visible and waits; sent back, the same expense is corrected and measured again", async () => {
  await limit(desk, {});
  const id = await saved(worker, { amountPaise: 600_000, overLimitReason: "Breakdown on the highway", emergency: true });
  const a = await pendingOf(id);
  assert.ok(a.emergency);
  assert.ok((await as(boss, () => decideApproval(a.id, "correction", "Split the toll from the fuel"))).ok);
  const [e] = await db.select().from(expenseEntries).where(eq(expenseEntries.id, id));
  assert.equal(e.status, "returned");
  const fixed = await as(worker, () => saveExpense(id, input({ amountPaise: 450_000 })));
  assert.ok(fixed.ok, fixed.ok ? "" : fixed.error);
  const history = await approvalsOfExpense(id, worker);
  assert.deepEqual(history.map((h) => h.status), ["superseded"], "within the limit now: nothing left to ask");
  const again = await as(worker, () => saveExpense(id, input({ amountPaise: 550_000 })));
  assert.ok(again.ok, "the earlier reason is used again");
  assert.deepEqual((await approvalsOfExpense(id, worker)).map((h) => [h.status, h.version]), [["pending", 2], ["superseded", 1]]);
  assert.ok((await as(worker, () => cancelExpense(id, "Not needed after all"))).ok);
  assert.equal((await approvalsOfExpense(id, worker))[0].status, "withdrawn");
});

test("a claim counts at what Accounts accept, a cancelled one at nothing (AC-26, AC-27); carry forward from an earlier month (AC-28)", async () => {
  await limit(desk, { month: "2026-11", amountPaise: 1_000_000, carryForward: true, carryMonths: 2 });
  await saved(worker, { date: "2026-11-15", amountPaise: 700_000 });
  const claim = await saved(worker, { paidBy: "employee", amountPaise: 1_000_000 });
  await db.update(expenseEntries).set({ acceptedPaise: 800_000, acceptedReason: "Over the policy", acceptedAt: new Date() }).where(eq(expenseEntries.id, claim));
  const gone = await saved(worker, { amountPaise: 200_000, overLimitReason: "x x x" });
  await as(worker, () => cancelExpense(gone, "Entered by mistake"));
  const { months } = await scopeLedger({ department: DEPT, categoryCode: "EXP-14" }, "2026-12");
  const dec = months.find((m) => m.month === "2026-12")!;
  assert.deepEqual([dec.carryInPaise, dec.effectivePaise, dec.usedPaise, dec.availablePaise], [300_000, 1_300_000, 800_000, 500_000]);
  assert.ok((await as(desk, () => extendCarry({ department: DEPT, categoryCode: "EXP-14", fromMonth: "2026-11", toMonth: "2027-03", reason: "Year-end trips" }))).ok);
  assert.equal((await as(worker, () => extendCarry({ department: DEPT, categoryCode: "EXP-14", fromMonth: "2026-11", toMonth: "2027-03", reason: "mine" }))).ok, false);
});

test("two saves at once cannot both slip under the limit", async () => {
  await limit(desk, {});
  await saved(worker, { amountPaise: 300_000 });
  const [a, b] = await Promise.all([as(worker, () => saveExpense(null, input({ amountPaise: 150_000 }))), saveExpense(null, input({ amountPaise: 150_000 }))]);
  assert.deepEqual([a.ok, b.ok].sort(), [false, true], "one of them is asked why");
});

test("reminders go to whoever may approve, once each interval", async () => {
  await limit(desk, {});
  const id = await saved(worker, { amountPaise: 600_000, overLimitReason: "Needed" });
  await db.delete(notifications);
  await db.update(expenseApprovals).set({ requestedAt: sql`now() - interval '25 hours'` }).where(eq(expenseApprovals.expenseId, id));
  assert.equal(await remindExpenseApprovals(new Date()), 1);
  assert.equal(await remindExpenseApprovals(new Date()), 0, "not again within the interval");
  assert.equal((await toldTo(boss)).length, 1);
  await setting("expenses.approvalReminderHours", 0, "integer");
  await db.update(expenseApprovals).set({ remindedAt: sql`now() - interval '99 hours'` });
  assert.equal(await remindExpenseApprovals(new Date()), 0, "0 hours: no reminders");
});

test("a difference past Accounts' allowance waits for an administrator, who records it (AC-12)", async () => {
  const C = "MAHEK LIMITS TEST";
  await db.insert(tallyCompanies).values({ company: C });
  await db.insert(tallyLedgers).values([
    { company: C, guid: "l:HDFC", name: "HDFC", parent: "Bank Accounts", primaryGroup: "Bank Accounts", hash: "h" },
    { company: C, guid: "l:Fuel", name: "Fuel", parent: "Indirect Expenses", primaryGroup: "Indirect Expenses", hash: "f" },
  ]);
  await db.insert(tallyVouchers).values({ company: C, guid: "v-big", voucherDate: "2026-12-10", voucherType: "Payment", voucherNumber: "9", amountPaise: 4_900_000, alterId: 1, hash: "v" });
  await db.insert(tallyVoucherLines).values([
    { company: C, voucherGuid: "v-big", lineNo: 0, ledgerGuid: "l:HDFC", ledgerName: "HDFC", amountPaise: -4_900_000, isMoney: true },
    { company: C, voucherGuid: "v-big", lineNo: 1, ledgerGuid: "l:Fuel", ledgerName: "Fuel", amountPaise: 4_900_000, isMoney: false },
  ]);
  const id = await saved(worker, { amountPaise: 5_000_000 });
  const key = tallyKey(C, "v-big", "l:HDFC");
  assert.ok((await as(desk, () => matchPayment({ expenseId: id, key, amountPaise: 4_900_000 }))).ok);
  const ask = { expenseId: id, key, amountPaise: 100_000, kind: "adjust_expense" as const, reason: "Discount agreed with the pump" };
  assert.equal((await as(desk, () => matchPayment(ask))).ok, false, "past ₹100: not Accounts' own to record");
  assert.ok((await as(desk, () => askAdjustmentApproval(ask))).ok);
  const [a] = await db.select().from(expenseApprovals).where(eq(expenseApprovals.kind, "adjustment"));
  assert.ok(a.approverIds.includes(admin.id) && !a.approverIds.includes(desk.id), "administrators, never the one who asked");
  assert.equal((await as(desk, () => decideAdjustment(a.id, true, ""))).ok, false, "never their own");
  assert.equal((await as(boss, () => decideAdjustment(a.id, true, ""))).ok, false, "an administrator's");
  assert.ok((await as(admin, () => decideAdjustment(a.id, true, "Seen the letter"))).ok);
  const allocs = await db.select().from(expenseAllocations).where(and(eq(expenseAllocations.expenseId, id), eq(expenseAllocations.status, "active")));
  assert.deepEqual(allocs.map((x) => [x.kind, x.amountPaise, x.confirmedById]).sort(), [["adjust_expense", 100_000, desk.id], ["payment", 4_900_000, desk.id]]);
  assert.equal((await toldTo(desk)).filter((n) => /approved/.test(n.title)).length, 1);
  assert.equal((await db.select().from(expenseApprovals).where(inArray(expenseApprovals.status, ["approved"]))).length, 1);
});

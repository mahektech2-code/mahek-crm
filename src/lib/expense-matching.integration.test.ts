/**
 * MATCHING — expenses to what paid them, end to end on a fake Tally book
 * written straight into the tally_* tables. No test ever asks the office
 * Tally. docs/agents/expenses.md, Matching.
 *
 *   npm run test:integration
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  appAccess,
  appSettings,
  employees,
  erpMoneyTxns,
  expenseAllocations,
  expenseApprovals,
  expenseAssignments,
  expenseEntries,
  expenseSubcategories,
  notifications,
  tallyCompanies,
  tallyLedgers,
  tallyVoucherLines,
  tallyVouchers,
  users,
} from "@/db/schema";
import { saveExpense, cancelExpense } from "@/lib/actions/expense-entries";
import { acceptClaim, answerAssignment, assignPayment, matchPayment, reverseMatch, withdrawAssignment } from "@/lib/actions/expense-matching";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig } from "@/lib/config/store";
import { storedSettingValue } from "@/lib/config/storage";
import type { ExpenseInput } from "@/lib/engines/expense-entries";
import { pettyKey, tallyKey } from "@/lib/engines/expense-matching";
import { expenseDetail, expenseList } from "@/lib/services/expense-entry-service";
import { assignmentsForUser, expenseMatching, expensesForPayment, paymentsToMatch, withSettlement } from "@/lib/services/expense-matching-service";

const MAHEK = "MAHEK MATCH TEST";
const MELODY = "MELODY MATCH TEST";
type Person = typeof users.$inferSelect;
let clerk: Person, desk: Person, hr: Person, logistics: Person;

async function person(name: string, app: "crm" | "accounts", role: "associate" | "manager", department?: string) {
  const id = `usr_${randomUUID().slice(0, 12)}`;
  let employeeId: string | undefined;
  if (department) {
    employeeId = `emp_${randomUUID().slice(0, 12)}`;
    await db.insert(employees).values({ id: employeeId, rowNumber: Math.floor(Math.random() * 1e6), employeeCode: `T-${employeeId}`, name, department, status: "active", raw: {}, rowHash: employeeId });
  }
  const [u] = await db
    .insert(users)
    .values({ id, name, email: `${id}@test.local`, phone: `95${Math.floor(Math.random() * 1e8).toString().padStart(8, "0")}`, passwordHash: "x", role, initials: "XX", employeeId })
    .returning();
  await db.insert(appAccess).values({ id: `aca_${id}`, userId: id, app, role });
  return u;
}

const ledger = (company: string, name: string, primaryGroup: string) => ({ company, guid: `l:${name}`, name, parent: primaryGroup, primaryGroup, hash: name });
let alter = 1;
async function voucher(company: string, guid: string, date: string, lines: Array<[ledger: string, paise: number, isMoney: boolean]>, extra: { reference?: string; narration?: string } = {}) {
  await db.insert(tallyVouchers).values({ company, guid, voucherDate: date, voucherType: "Payment", voucherNumber: guid, amountPaise: Math.abs(lines[0][1]), alterId: alter++, hash: guid });
  await db.insert(tallyVoucherLines).values(
    lines.map(([name, amountPaise, isMoney], i) => ({ company, voucherGuid: guid, lineNo: i, ledgerGuid: `l:${name}`, ledgerName: name, amountPaise, isMoney, reference: isMoney ? (extra.reference ?? null) : null, narration: extra.narration ?? null })),
  );
}
const key = (guid: string, company = MAHEK, bank = "HDFC") => tallyKey(company, guid, `l:${bank}`);

const input = (over: Partial<ExpenseInput> = {}): ExpenseInput => ({
  requestKey: randomUUID(), date: "2026-12-10", company: "mahek", department: "Logistics", subcategory: "EXP-13-06", amountPaise: 200_000, description: "", payee: "Sharma Transport",
  forEmployeeId: null, billNo: "", paidBy: "bank", reference: "", files: [], separate: false, ...over,
});
async function made(over: Partial<ExpenseInput> = {}) {
  const r = await saveExpense(null, input(over));
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.data.id;
}
async function asDesk<T>(f: () => Promise<T>) {
  setTestUser(desk);
  try {
    return await f();
  } finally {
    setTestUser(clerk);
  }
}
const detail = async (id: string, who = desk) => {
  const row = (await expenseDetail(who, id))!;
  return { row, m: await expenseMatching(who, row) };
};
const pettyCash = async (no: number, amountPaise: number, date = "2026-12-11") => {
  const id = `mtx_${randomUUID().slice(0, 10)}`;
  await db.insert(erpMoneyTxns).values({ id, txnNo: no, txnDate: date, kind: "expense", amountPaise, fromAccountId: "macc_petty", payee: "Fuel pump" });
  return id;
};

before(async () => {
  await db.insert(appSettings).values({ key: "expenses.matchFrom", value: storedSettingValue("2026-12-01"), valueType: "text", category: "payments", label: "x" }).onConflictDoUpdate({ target: appSettings.key, set: { value: storedSettingValue("2026-12-01") } });
  invalidateConfig();
  /* The account the migration seeds, put back: crm-accounts-impact truncates erp_money_accounts. */
  await db.execute(sql`insert into erp_money_accounts (id, name, kind, sort) values ('macc_petty', 'Petty Cash', 'petty', 4) on conflict do nothing`);
  desk = await person("Ledger Desk", "accounts", "manager");
  clerk = await person("Dispatch Clerk", "crm", "associate", "Logistics");
  hr = await person("HR Exec", "crm", "associate", "HR");
  logistics = await person("Second Logistics", "crm", "associate", "Logistics");
});
beforeEach(async () => {
  await db.delete(expenseApprovals);
  await db.delete(expenseAllocations);
  await db.delete(expenseAssignments);
  await db.delete(expenseEntries);
  await db.delete(notifications);
  /* The categories as the workbook seeds them: another suite narrows Train. */
  await db.update(expenseSubcategories).set({ departments: ["sales", "hr", "accounts", "admin"], billRequired: false, active: true }).where(eq(expenseSubcategories.code, "EXP-12-04"));
  /* Every Tally row, not only ours: another suite's book would show up as payments to match. */
  for (const t of [tallyVoucherLines, tallyVouchers, tallyLedgers, tallyCompanies]) await db.delete(t);
  await db.delete(erpMoneyTxns).where(eq(erpMoneyTxns.payee, "Fuel pump"));
  await db.insert(tallyCompanies).values([{ company: MAHEK }, { company: MELODY }]);
  await db.insert(tallyLedgers).values([
    ledger(MAHEK, "HDFC", "Bank Accounts"),
    ledger(MAHEK, "CASH", "Cash-in-Hand"),
    ledger(MAHEK, "Sharma Transport", "Indirect Expenses"),
    ledger(MAHEK, "Travelling Expenses", "Indirect Expenses"),
    ledger(MELODY, "HDFC", "Bank Accounts"),
    ledger(MELODY, "Sharma Transport", "Indirect Expenses"),
  ]);
  setTestUser(clerk);
});
after(async () => {
  setTestUser(null);
  await (db as unknown as { $client: { end(): Promise<void> } }).$client.end();
});

test("₹10,000 to a transporter settles four ₹2,000 bills, keeps ₹2,000 open, and locks each bill it verifies", async () => {
  await voucher(MAHEK, "v-transport", "2026-12-10", [["HDFC", -1_000_000, true], ["Sharma Transport", 1_000_000, false]], { narration: "Bills ST-1 to ST-4", reference: "UTR111" });
  await voucher(MAHEK, "v-contra", "2026-12-10", [["HDFC", -50_000, true], ["CASH", 50_000, true]]);
  const ids: string[] = [];
  for (const n of [1, 2, 3, 4]) ids.push(await made({ billNo: `ST-${n}` }));
  const fifth = await made({ billNo: "ST-5", amountPaise: 300_000 });

  const list = await asDesk(() => paymentsToMatch({ from: "2026-12-01", to: "2026-12-31", all: "1" }));
  assert.deepEqual(list.rows.map((r) => r.key), [key("v-transport")], "money moved between our own accounts is not a payment to match");
  assert.match(list.rows[0].likely[0].reasons[0], /^Bill ST-[1-4] on the payment$/);

  assert.equal((await matchPayment({ expenseId: ids[0], key: key("v-transport"), amountPaise: 200_000 })).ok, false, "only Accounts match");
  for (const id of ids) assert.ok((await asDesk(() => matchPayment({ expenseId: id, key: key("v-transport"), amountPaise: 200_000 }))).ok);
  const over = await asDesk(() => matchPayment({ expenseId: fifth, key: key("v-transport"), amountPaise: 300_000 }));
  assert.ok(!over.ok && /Only ₹2,000 of that payment/.test(over.error));
  const again = await asDesk(() => matchPayment({ expenseId: ids[0], key: key("v-transport"), amountPaise: 1 }));
  assert.ok(!again.ok && /already/.test(again.error));

  const row = (await asDesk(() => paymentsToMatch({ from: "2026-12-01", to: "2026-12-31", show: "every" }))).rows[0];
  assert.deepEqual([row.usedPaise, row.leftPaise, row.state], [800_000, 200_000, "partial"], "not shown as fully reconciled");

  const { m } = await detail(ids[0]);
  assert.deepEqual([m.settlement.payment, m.settlement.verification, m.settlement.locked], ["paid", "verified", true]);
  const listed = await withSettlement(await expenseList(clerk, "mine", { from: "2026-12-01", to: "2026-12-31" }));
  assert.equal(listed.find((r) => r.id === ids[0])!.shown.label, "Verified");
  assert.match((await saveExpense(ids[0], input({ billNo: "ST-1", amountPaise: 250_000 }))).ok ? "" : "refused", /refused/);
  assert.equal((await cancelExpense(ids[0], "Entered twice")).ok, false);
});

test("an expense paid from petty cash in instalments: partly paid, then paid; never past the expense", async () => {
  const id = await made({ paidBy: "petty_cash", amountPaise: 500_000, subcategory: "EXP-14-04", payee: "Fuel pump", department: "Accounts" });
  const [a, b, c] = [await pettyCash(9101, 200_000), await pettyCash(9102, 200_000), await pettyCash(9103, 200_000)];
  const { m } = await detail(id);
  assert.ok(m.suggestions.some((s) => s.key === pettyKey(a)), "petty cash the same days is offered");
  assert.ok((await asDesk(() => matchPayment({ expenseId: id, key: pettyKey(a), amountPaise: 200_000 }))).ok);
  assert.ok((await asDesk(() => matchPayment({ expenseId: id, key: pettyKey(b), amountPaise: 200_000 }))).ok);
  const part = (await detail(id)).m.settlement;
  assert.deepEqual([part.paidPaise, part.leftPaise, part.payment, part.verification], [400_000, 100_000, "partial", "unverified"]);
  /* Correcting the amount below what is already paid is refused; above it is fine until verified. */
  assert.equal((await saveExpense(id, input({ paidBy: "petty_cash", amountPaise: 300_000, subcategory: "EXP-14-04", payee: "Fuel pump", department: "Accounts" }))).ok, false);
  const big = await asDesk(() => matchPayment({ expenseId: id, key: pettyKey(c), amountPaise: 200_000 }));
  assert.ok(!big.ok && /Only ₹1,000 of the expense/.test(big.error));
  assert.ok((await asDesk(() => matchPayment({ expenseId: id, key: pettyKey(c), amountPaise: 100_000 }))).ok);
  assert.equal((await detail(id)).m.settlement.verification, "verified");
});

test("a small difference is recorded within 2% and ₹100 of the bank amount, never hidden", async () => {
  await voucher(MAHEK, "v-short", "2026-12-12", [["HDFC", -495_000, true], ["Sharma Transport", 495_000, false]]);
  const id = await made({ amountPaise: 500_000, billNo: "ST-9" });
  assert.ok((await asDesk(() => matchPayment({ expenseId: id, key: key("v-short"), amountPaise: 495_000 }))).ok);
  assert.equal((await detail(id)).m.adjustable[0].roomPaise, 9_900);
  const tooMuch = await asDesk(() => matchPayment({ expenseId: id, key: key("v-short"), amountPaise: 9_901, kind: "adjust_expense", reason: "Discount" }));
  assert.ok(!tooMuch.ok && /Admin Head/.test(tooMuch.error));
  assert.equal((await asDesk(() => matchPayment({ expenseId: id, key: key("v-short"), amountPaise: 5_000, kind: "adjust_expense", reason: "" }))).ok, false);
  assert.ok((await asDesk(() => matchPayment({ expenseId: id, key: key("v-short"), amountPaise: 5_000, kind: "adjust_expense", reason: "Vendor rounded off" }))).ok);
  assert.equal((await detail(id)).m.settlement.verification, "verified");
});

test("the other company's payment is never matched to this company's expense", async () => {
  await voucher(MELODY, "v-melody", "2026-12-10", [["HDFC", -200_000, true], ["Sharma Transport", 200_000, false]]);
  const id = await made({ billNo: "M-1" });
  assert.deepEqual((await detail(id)).m.suggestions, []);
  const r = await asDesk(() => matchPayment({ expenseId: id, key: key("v-melody", MELODY), amountPaise: 200_000 }));
  assert.ok(!r.ok && /other company/.test(r.error));
});

test("a payment cancelled in Tally after matching puts the expense up for recheck; Accounts undo the match with a reason", async () => {
  await voucher(MAHEK, "v-gone", "2026-12-10", [["HDFC", -200_000, true], ["Sharma Transport", 200_000, false]]);
  const id = await made({ billNo: "G-1" });
  assert.ok((await asDesk(() => matchPayment({ expenseId: id, key: key("v-gone"), amountPaise: 200_000 }))).ok);
  await db.update(tallyVouchers).set({ cancelled: true }).where(eq(tallyVouchers.guid, "v-gone"));
  const { m } = await detail(id);
  assert.equal(m.settlement.verification, "review");
  assert.ok(m.allocations[0].broken);
  assert.equal((await reverseMatch(m.allocations[0].id, "Cancelled in Tally")).ok, false, "not the clerk's to undo");
  assert.equal((await asDesk(() => reverseMatch(m.allocations[0].id, "no"))).ok, false, "a reason is needed");
  assert.ok((await asDesk(() => reverseMatch(m.allocations[0].id, "Cancelled in Tally"))).ok);
  const after_ = (await detail(id)).m;
  assert.deepEqual([after_.settlement.verification, after_.settlement.paidPaise, after_.allocations[0].status], ["unverified", 0, "reversed"]);
  assert.ok((await cancelExpense(id, "It was never paid")).ok, "with the match undone the expense is its enterer's again");
});

test("a claim is checked first, partly accepted with a reason, then paid back — and the employee is told each time", async () => {
  await voucher(MAHEK, "v-back", "2026-12-15", [["HDFC", -450_000, true], ["Travelling Expenses", 450_000, false]]);
  const id = await made({ paidBy: "employee", amountPaise: 500_000, subcategory: "EXP-12-08", payee: "Auto", department: "Accounts" });
  const early = await asDesk(() => matchPayment({ expenseId: id, key: key("v-back"), amountPaise: 450_000 }));
  assert.ok(!early.ok && /Accept the claim first/.test(early.error));
  assert.equal((await asDesk(() => acceptClaim(id, 450_000, ""))).ok, false, "the refused part needs its reason");
  assert.equal((await acceptClaim(id, 500_000, "")).ok, false, "not the clerk's own to accept");
  assert.ok((await asDesk(() => acceptClaim(id, 450_000, "Night fare above the policy"))).ok);
  assert.equal((await saveExpense(id, input({ paidBy: "employee", amountPaise: 600_000, subcategory: "EXP-12-08", payee: "Auto", department: "Accounts" }))).ok, false, "a checked claim is read-only");
  const s = (await detail(id)).m.settlement;
  assert.deepEqual([s.eligiblePaise, s.verification, s.payment], [450_000, "verified", "reimbursement_pending"]);
  assert.ok((await asDesk(() => matchPayment({ expenseId: id, key: key("v-back"), amountPaise: 450_000 }))).ok);
  assert.equal((await detail(id)).m.settlement.payment, "reimbursed");
  const told = await db.select({ title: notifications.title }).from(notifications).where(eq(notifications.userId, clerk.id));
  assert.deepEqual(told.map((t) => t.title).sort(), [`${"₹4,500"} of EX-${(await db.select().from(expenseEntries).where(eq(expenseEntries.id, id)))[0].entryNo} accepted`, `EX-${(await db.select().from(expenseEntries).where(eq(expenseEntries.id, id)))[0].entryNo} is paid back`].sort());
});

test("a payment with no expense: given to a department, sent back as not theirs, given again, entered, matched", async () => {
  await voucher(MAHEK, "v-train", "2026-12-12", [["HDFC", -153_000, true], ["Travelling Expenses", 153_000, false]], { reference: "PNR4455" });
  const k = key("v-train");
  assert.equal((await assignPayment({ key: k, department: "Logistics", subcategory: "EXP-12-04", note: "Train?" })).ok, false, "the desk gives payments out");
  assert.equal((await asDesk(() => assignPayment({ key: k, department: "Nobody Here", subcategory: null, note: "" }))).ok, false);
  assert.ok((await asDesk(() => assignPayment({ key: k, department: "logistics", subcategory: "EXP-12-04", note: "Train ticket?" }))).ok);
  const told = await db.select().from(notifications).where(inArray(notifications.userId, [clerk.id, logistics.id, hr.id]));
  assert.deepEqual(told.map((n) => n.userId).sort(), [clerk.id, logistics.id].sort(), "everybody in Logistics, nobody else");
  assert.equal((await asDesk(() => paymentsToMatch({ from: "2026-12-01", to: "2026-12-31", show: "assigned" }))).rows[0].state, "assigned");

  const [mine] = await assignmentsForUser(clerk);
  assert.deepEqual([mine.amountPaise, mine.paidOn, mine.subcategory], [153_000, "2026-12-12", "EXP-12-04"]);
  assert.deepEqual(await assignmentsForUser(hr), []);
  setTestUser(hr);
  assert.equal((await answerAssignment(mine.id, { notOurs: "Not our ticket" })).ok, false, "only the department it was given to answers");
  setTestUser(clerk);
  assert.equal((await answerAssignment(mine.id, { notOurs: "no" })).ok, false);
  assert.ok((await answerAssignment(mine.id, { notOurs: "HR booked the trainee's ticket", suggestedDepartment: "HR" })).ok);
  assert.equal((await db.select().from(notifications).where(eq(notifications.userId, desk.id))).length, 1, "Accounts hear it came back");
  const back = (await asDesk(() => paymentsToMatch({ from: "2026-12-01", to: "2026-12-31" }))).rows[0];
  assert.deepEqual([back.state, back.assignment?.suggestedDepartment], ["returned", "HR"]);

  assert.ok((await asDesk(() => assignPayment({ key: k, department: "HR", subcategory: "EXP-12-04", note: "Trainee's ticket" }))).ok, "the same row moves on");
  assert.equal((await db.select().from(expenseAssignments)).length, 1);
  setTestUser(hr);
  const [theirs] = await assignmentsForUser(hr);
  const r = await saveExpense(null, input({ department: "HR", subcategory: "EXP-12-04", amountPaise: 153_000, date: "2026-12-12", payee: "IRCTC", reference: "PNR4455", assignmentId: theirs.id }));
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal((await saveExpense(null, input({ department: "HR", subcategory: "EXP-12-04", assignmentId: theirs.id, billNo: "X" }))).ok, false, "answered once");
  setTestUser(clerk);

  const options = (await asDesk(() => expensesForPayment(k)))!;
  assert.equal(options.options[0].id, r.ok ? r.data.id : "");
  assert.deepEqual(options.options[0].reasons.slice(0, 2), ["Entered for this payment", "Same UTR or cheque number"]);
  assert.ok((await asDesk(() => matchPayment({ expenseId: r.ok ? r.data.id : "", key: k, amountPaise: 153_000, via: "assignment" }))).ok);
  assert.equal((await db.select().from(expenseAssignments))[0].status, "resolved");
  assert.equal((await asDesk(() => paymentsToMatch({ from: "2026-12-01", to: "2026-12-31", show: "matched" }))).rows[0].state, "matched");
  const [answered] = await db.select().from(expenseAssignments);
  assert.equal((await asDesk(() => withdrawAssignment(answered.id))).ok, false, "an answered one is not taken back");
});

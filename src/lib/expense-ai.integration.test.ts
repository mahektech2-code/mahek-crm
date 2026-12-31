/**
 * AI MATCHING AND CONFLICTS, end to end on a fake Tally book and with no model:
 * the test environment has no key, so the rules answer. What matters here is
 * what holds whoever answers: nothing matches itself, a stale suggestion is
 * never offered, and who may settle what. docs/agents/expenses.md.
 *
 *   npm run test:integration
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  appAccess,
  appSettings,
  employees,
  erpMoneyTxns,
  expenseAiReads,
  expenseAiRejections,
  expenseAllocations,
  expenseApprovals,
  expenseAssignments,
  expenseConflictMessages,
  expenseConflicts,
  expenseEntries,
  expensePaymentsElsewhere,
  expenseSubcategories,
  notifications,
  tallyCompanies,
  tallyLedgers,
  tallyVoucherLines,
  tallyVouchers,
  users,
} from "@/db/schema";
import { findPayment, saveExpense } from "@/lib/actions/expense-entries";
import { acceptWithoutBill, actOnConflict, askDepartments, confirmDraft, countedElsewhere, draftConflictMessage, handConflict, matchStrong, matchSuggested, raiseConflict, rejectSuggestion, replyConflict, settleConflict, undoElsewhere } from "@/lib/actions/expense-conflicts";
import { reverseMatch } from "@/lib/actions/expense-matching";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig } from "@/lib/config/store";
import { storedSettingValue } from "@/lib/config/storage";
import type { ExpenseInput } from "@/lib/engines/expense-entries";
import { tallyKey } from "@/lib/engines/expense-matching";
import { expensesByIds } from "@/lib/services/expense-entry-service";
import { readPayments } from "@/lib/services/expense-ai-service";
import { escalateConflicts } from "@/lib/services/expense-conflict-notify";
import { allConflicts, founderExpenses, matchesView, myConflicts } from "@/lib/services/expense-matches-service";
import { assignmentsForUser, paymentRows } from "@/lib/services/expense-matching-service";

const MAHEK = "MAHEK AI TEST";
const MELODY = "MELODY AI TEST";
type Person = typeof users.$inferSelect;
let clerk: Person, desk: Person, hr: Person, logistics: Person, founder: Person;

async function person(name: string, app: "crm" | "accounts" | "founder", role: "associate" | "manager" | "admin", department?: string) {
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
const asDesk = <T>(f: () => Promise<T>) => as(desk, f);
async function as<T>(who: Person, f: () => Promise<T>) {
  setTestUser(who);
  try {
    return await f();
  } finally {
    setTestUser(clerk);
  }
}
const good = <T extends { ok: boolean }>(r: T) => (assert.ok(r.ok, "error" in r ? String(r.error) : ""), r as Extract<T, { ok: true }>);

before(async () => {
  await db.insert(appSettings).values({ key: "expenses.matchFrom", value: storedSettingValue("2026-12-01"), valueType: "text", category: "payments", label: "x" }).onConflictDoUpdate({ target: appSettings.key, set: { value: storedSettingValue("2026-12-01") } });
  invalidateConfig();
  desk = await person("Ledger Desk", "accounts", "manager");
  clerk = await person("Dispatch Clerk", "crm", "associate", "Logistics");
  hr = await person("HR Exec", "crm", "associate", "HR");
  founder = await person("The Founder", "founder", "admin");
  logistics = await person("Second Logistics", "crm", "associate", "Logistics");
});
beforeEach(async () => {
  await db.delete(expenseConflictMessages);
  await db.delete(expenseConflicts);
  await db.delete(expenseAiReads);
  await db.delete(expenseAiRejections);
  await db.delete(expensePaymentsElsewhere);
  await db.delete(erpMoneyTxns).where(eq(erpMoneyTxns.payee, "Fuel pump"));
  await db.delete(expenseApprovals);
  await db.delete(expenseAllocations);
  await db.delete(expenseAssignments);
  await db.delete(expenseEntries);
  await db.delete(notifications);
  /* The categories as the workbook seeds them: another suite narrows Train. */
  await db.update(expenseSubcategories).set({ departments: ["sales", "hr", "accounts", "admin"], billRequired: false, active: true }).where(eq(expenseSubcategories.code, "EXP-12-04"));
  /* Every Tally row, not only ours: another suite's book would show up as payments to match. */
  for (const t of [tallyVoucherLines, tallyVouchers, tallyLedgers, tallyCompanies]) await db.delete(t);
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

const TRANSPORT = "v-one";
async function transport(paise = 200_000, narration = "Sharma Transport ST-1") {
  await voucher(MAHEK, TRANSPORT, "2026-12-11", [["HDFC", -paise, true], ["Sharma Transport", paise, false]], { narration });
}

test("a strong suggestion is offered, matched only when Accounts press it, and can be undone", async () => {
  await transport();
  const id = await made({ billNo: "ST-1" });
  await readPayments();
  const v = await matchesView();
  assert.deepEqual(v.ready.map((r) => [r.key, r.strength, r.expenses.map((e) => [e.id, e.amountPaise])]), [[key(TRANSPORT), "strong", [[id, 200_000]]]]);
  assert.equal((await db.select().from(expenseAllocations)).length, 0, "reading matches nothing");
  assert.equal((await matchStrong([key(TRANSPORT)])).ok, false, "the clerk may not");
  const done = good(await asDesk(() => matchStrong([key(TRANSPORT)])));
  assert.equal(done.data.ids.length, 1);
  assert.deepEqual((await matchesView()).counts, { ready: 0, none: 0, asked: 0, matched: 1 });
  good(await asDesk(() => reverseMatch(done.data.ids[0], "Wrong bill")));
  await readPayments();
  assert.equal((await matchesView()).ready.length, 1, "open again on both sides");
});

test("one payment for several bills is suggested as all of them, and matched in one press", async () => {
  await transport(500_000, "Sharma Transport");
  const a = await made({ billNo: "ST-1", amountPaise: 200_000 });
  const b = await made({ billNo: "ST-2", amountPaise: 300_000 });
  await readPayments();
  const [r] = (await matchesView()).ready;
  assert.deepEqual(r.expenses.map((e) => e.id).sort(), [a, b].sort());
  good(await asDesk(() => matchSuggested({ key: r.key, expenses: r.expenses.map(({ id, amountPaise }) => ({ id, amountPaise })) })));
  const { rows } = await paymentRows({ from: "2026-12-01", to: "2026-12-31" });
  assert.deepEqual([rows[0].leftPaise, rows[0].state], [0, "matched"]);
});

test("Not a match is remembered, and a suggestion whose expense has changed is not strong any more", async () => {
  await transport();
  const id = await made({ billNo: "ST-1" });
  await readPayments();
  good(await saveExpense(id, input({ billNo: "ST-1", amountPaise: 190_000 })));
  assert.notEqual((await matchesView()).ready[0]?.strength, "strong", "looked at as it stands now, before any new reading");
  assert.equal((await asDesk(() => matchStrong([key(TRANSPORT)]))).ok, false);
  good(await asDesk(() => rejectSuggestion(key(TRANSPORT), [id])));
  await readPayments();
  const v = await matchesView();
  assert.deepEqual([v.ready.length, v.none.length], [0, 1]);
});

test("a payment nobody entered: asked of the department, entered with one yes, then a strong match", async () => {
  await transport(150_000, "Sharma Transport");
  await readPayments();
  const [n] = (await matchesView()).none;
  assert.equal(n.key, key(TRANSPORT));
  assert.equal((await askDepartments([{ key: n.key, department: "Logistics", subcategory: "EXP-13-06" }])).ok, false, "only the desk asks");
  good(await asDesk(() => askDepartments([{ key: n.key, department: "Logistics", subcategory: "EXP-13-06" }])));
  await readPayments();
  const [a] = await assignmentsForUser(clerk);
  assert.equal(a.amountPaise, 150_000);
  assert.ok(a.draft, "the draft waits with it");
  assert.equal((await as(hr, () => confirmDraft(a.id, randomUUID()))).ok, false, "not HR's to answer");
  const made1 = good(await confirmDraft(a.id, randomUUID()));
  assert.equal((await as(logistics, () => confirmDraft(a.id, randomUUID()))).ok, false, "first answer wins");
  await readPayments();
  const [r] = (await matchesView()).ready;
  assert.deepEqual([r.expenses[0].id, r.strength], [made1.data.id, "strong"]);
});

test("while typing an expense: only an unexplained expense payment of exactly that amount, and yes ties the two", async () => {
  await transport();
  await db.insert(tallyLedgers).values(ledger(MAHEK, "Ravi Salary Payable", "Sundry Creditors"));
  await voucher(MAHEK, "v-supplier", "2026-12-10", [["HDFC", -200_000, true], ["Ravi Salary Payable", 200_000, false]]);
  const found = good(await findPayment({ company: "mahek", amountPaise: 200_000, date: "2026-12-10" }));
  assert.deepEqual(found.data.map((f) => f.key), [key(TRANSPORT)], "a supplier's payment is never shown to whoever types its amount");
  assert.deepEqual(good(await findPayment({ company: "mahek", amountPaise: 199_900, date: "2026-12-10" })).data, []);
  const id = await made({ payee: "", paymentKey: key(TRANSPORT) });
  const [as1] = await db.select().from(expenseAssignments);
  assert.deepEqual([as1.status, as1.expenseId], ["submitted", id]);
  assert.deepEqual(good(await findPayment({ company: "mahek", amountPaise: 200_000, date: "2026-12-10" })).data, [], "taken");
  await made({ amountPaise: 90_000, paymentKey: key(TRANSPORT) });
  assert.equal((await db.select().from(expenseAssignments)).length, 1, "a payment of another amount is not tied");
});

test("a conflict: raised, answered, and a small difference recorded and matched", async () => {
  await transport(485_000);
  const id = await made({ amountPaise: 490_000 });
  const about = { paymentKey: key(TRANSPORT), expenseId: id, kind: "amount", to: { who: "enterer" as const } };
  assert.equal((await as(hr, () => raiseConflict({ ...about, message: "Look at this" }))).ok, false, "not HR's expense");
  const draft = good(await asDesk(() => draftConflictMessage(about)));
  assert.match(draft.data.message, /₹4,850[^]*₹4,900/);
  assert.equal(draft.data.proposal.action, "difference");
  const c = good(await asDesk(() => raiseConflict({ ...about, message: draft.data.message })));
  assert.equal((await asDesk(() => raiseConflict({ ...about, message: "Again" }))).ok, false, "one open conflict about the same two");
  assert.equal((await db.select().from(notifications).where(eq(notifications.userId, clerk.id))).length, 1);
  assert.deepEqual((await matchesView()).ready, [], "not suggested while it is argued about");
  assert.deepEqual((await myConflicts(hr.id)).length, 0);
  assert.equal((await as(hr, () => replyConflict(c.data.id, "Me too"))).ok, false);
  good(await replyConflict(c.data.id, "He took 50 less because we paid the same day"));
  const [now] = await allConflicts();
  assert.equal(now.withWho, "accounts", "an answer goes back to Accounts");
  assert.equal((await actOnConflict(c.data.id, "difference", "Paid the same day")).ok, false, "not the clerk's to do");
  good(await asDesk(() => actOnConflict(c.data.id, "difference", "50 off for paying the same day")));
  assert.equal((await allConflicts())[0].status, "settled");
  const { rows } = await paymentRows({ from: "2026-12-01", to: "2026-12-31" });
  assert.equal(rows[0].leftPaise, 0);
  assert.equal((await db.select().from(expenseAllocations)).reduce((s, a) => s + a.amountPaise, 0), 490_000);
});

test("a difference past what Accounts may record is refused, and nothing is matched", async () => {
  await transport(400_000);
  const id = await made({ amountPaise: 490_000 });
  const c = good(await asDesk(() => raiseConflict({ paymentKey: key(TRANSPORT), expenseId: id, kind: "amount", to: { who: "accounts" }, message: "Ninety apart" })));
  assert.equal((await asDesk(() => actOnConflict(c.data.id, "difference", "Big discount"))).ok, false);
  assert.equal((await db.select().from(expenseAllocations)).length, 0);
  good(await asDesk(() => actOnConflict(c.data.id, "correct", "The bill says 4,000")));
  const [e] = await db.select().from(expenseEntries).where(eq(expenseEntries.id, id));
  assert.equal(e.status, "returned");
  assert.equal((await myConflicts(clerk.id)).length, 1, "with whoever entered it until it comes back right");
});

test("waited too long, it goes to the founders once, and then only they settle it", async () => {
  await transport(56_000, "");
  const c = good(await asDesk(() => raiseConflict({ paymentKey: key(TRANSPORT), expenseId: null, kind: "unknown", to: { who: "accounts" }, message: "Nobody knows it" })));
  assert.equal(await escalateConflicts(new Date()), 0);
  const later = new Date(Date.now() + 6 * 86_400_000);
  assert.equal(await escalateConflicts(later), 1);
  assert.equal(await escalateConflicts(later), 0, "once");
  assert.equal((await asDesk(() => settleConflict(c.data.id, "Written off"))).ok, false);
  const hq = await founderExpenses("2026-12");
  assert.deepEqual([hq.totals.paidPaise, hq.totals.conflictPaise, hq.totals.waitingPaise], [56_000, 56_000, 0]);
  good(await as(founder, () => handConflict(c.data.id, { who: "person", userId: logistics.id }, "Was this yours?")));
  assert.equal((await myConflicts(logistics.id)).length, 1);
  good(await as(founder, () => settleConflict(c.data.id, "Diwali sweets, known to me")));
});

test("only a founder accepts an expense without its bill, and it is then explained", async () => {
  await transport();
  const id = await made();
  await db.update(expenseSubcategories).set({ billRequired: true }).where(eq(expenseSubcategories.code, "EXP-13-06"));
  assert.equal((await expensesByIds([id]))[0].billRequired, true);
  good(await asDesk(() => matchSuggested({ key: key(TRANSPORT), expenses: [{ id, amountPaise: 200_000 }] })));
  assert.deepEqual((await founderExpenses("2026-12")).unbilled.map((e) => e.id), [id]);
  assert.equal((await asDesk(() => acceptWithoutBill(id, "Lost"))).ok, false);
  good(await as(founder, () => acceptWithoutBill(id, "Lost in the rain")));
  assert.equal((await expensesByIds([id]))[0].billRequired, false);
  assert.deepEqual((await founderExpenses("2026-12")).unbilled, []);
  await db.update(expenseSubcategories).set({ billRequired: false }).where(eq(expenseSubcategories.code, "EXP-13-06"));
});

test("a cash payment Petty Cash already has: never asked for in one press, marked as counted, and nothing can be matched to it", async () => {
  await db.execute(sql`insert into erp_money_accounts (id, name, kind, sort) values ('macc_petty', 'Petty Cash', 'petty', 4) on conflict do nothing`);
  await db.insert(erpMoneyTxns).values({ id: `mtx_${randomUUID().slice(0, 10)}`, txnNo: 9301, txnDate: "2026-12-11", kind: "expense", amountPaise: 60_000, fromAccountId: "macc_petty", payee: "Fuel pump" });
  await voucher(MAHEK, "v-cash", "2026-12-11", [["CASH", -60_000, true], ["Travelling Expenses", 60_000, false]], { narration: "fuel pump tempo" });
  const cash = key("v-cash", MAHEK, "CASH");
  await transport();
  await readPayments();
  const none = (await matchesView()).none;
  assert.match(none.find((r) => r.key === cash)!.draft!.warning!, /Petty Cash already/);
  assert.equal((await asDesk(() => countedElsewhere(key(TRANSPORT)))).ok, false, "only where something else counts it");
  assert.equal((await countedElsewhere(cash)).ok, false, "not the clerk");
  good(await asDesk(() => countedElsewhere(cash)));
  assert.deepEqual((await matchesView()).counts, { ready: 0, none: 1, asked: 0, matched: 1 });
  const id = await made({ amountPaise: 60_000, payee: "Fuel pump", separate: true });
  assert.equal((await asDesk(() => matchSuggested({ key: cash, expenses: [{ id, amountPaise: 60_000 }] }))).ok, false);
  good(await asDesk(() => undoElsewhere(cash)));
  good(await asDesk(() => matchSuggested({ key: cash, expenses: [{ id, amountPaise: 60_000 }] })));
});

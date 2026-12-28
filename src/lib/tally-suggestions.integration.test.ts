/**
 * WHAT TALLY'S COPY SUGGESTS — receipts, supplier payments, expenses, regular
 * bills and the cash position, end to end on a fake Tally book written straight
 * into the tally_* tables. No test ever asks the office Tally. docs/agents/tally.md.
 *
 *   npm run test:integration
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  appAccess, appSettings, auditLog, bills, customers, erpSuppliers, expenseEntries, notifications, payments, regularBillAlerts, tallyCompanies, tallyLedgerRoles,
  tallyLedgers, tallySyncRuns, tallyVoucherLines, tallyVouchers, users, vendorPayoutPayments, vendorPayouts,
} from "@/db/schema";
import { enterExpenseFromTally, enterExpensesFromTally } from "@/lib/actions/expense-entries";
import { amendReceiptAction, recordReceiptAction } from "@/lib/actions/payments";
import { dropRegularBill, saveRegularBill } from "@/lib/actions/regular-bills";
import { enterTallyReceipt, leaveTallyReceipt, lookAgainAtReceipt, openTallyReceipt, tallyReceiptsWaiting } from "@/lib/actions/tally-receipts";
import { linkTallySupplier, matchSupplierToTally, openSupplier } from "@/lib/actions/tally-suppliers";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig } from "@/lib/config/store";
import { storedSettingValue } from "@/lib/config/storage";
import { tallyKey } from "@/lib/engines/expense-matching";
import { lastMonths } from "@/lib/engines/regular-bills";
import { addDays } from "@/lib/format";
import { today as businessDay } from "@/lib/recompute";
import { cashPosition } from "@/lib/services/cash-position-service";
import { listPayouts, markPayoutPaid, reopenPayout } from "@/lib/services/vendor-payout-service";
import { reverseReceipt } from "@/lib/services/receipt-service";
import { regularBillsList, tellRegularBills } from "@/lib/services/regular-bills-service";
import { receiptByKey, receiptKey, receiptsFor, receiptsToLookAt } from "@/lib/services/tally-receipts-service";
import { settleAllSuppliers, supplierPayments } from "@/lib/services/tally-suppliers-service";
import { tallyDebtors } from "@/lib/services/tally-read-service";

const MAHEK = "MAHEK SUGGEST TEST";
const MELODY = "MELODY SUGGEST TEST";
type Person = typeof users.$inferSelect;
let desk: Person, clerk: Person;
let day: string;
const ago = (n: number) => addDays(day, -n);

async function person(name: string, role: "associate" | "manager") {
  const id = `usr_${randomUUID().slice(0, 12)}`;
  const [u] = await db.insert(users).values({ id, name, email: `${id}@test.local`, phone: `94${Math.floor(Math.random() * 1e8).toString().padStart(8, "0")}`, passwordHash: "x", role, initials: "XX" }).returning();
  await db.insert(appAccess).values({ id: `aca_${id}`, userId: id, app: "accounts", role });
  return u;
}
const ledger = (company: string, name: string, primaryGroup: string, closingPaise = 0, openingPaise = 0) => ({ company, guid: `l:${name}`, name, parent: primaryGroup, primaryGroup, hash: name, closingPaise, openingPaise });
let alter = 1;
/** Money first; positive is a debit, so money in is a positive line on the bank. */
async function voucher(company: string, guid: string, type: string, date: string, lines: Array<[ledger: string, paise: number, isMoney: boolean]>, x: { number?: string; party?: string; reference?: string; narration?: string } = {}) {
  await db.insert(tallyVouchers).values({ company, guid, voucherDate: date, voucherType: type, voucherNumber: x.number ?? guid, party: x.party ?? null, amountPaise: Math.abs(lines[0]?.[1] ?? 0), alterId: alter++, hash: guid });
  if (lines.some((l) => l[2]))
    await db.insert(tallyVoucherLines).values(lines.map(([name, amountPaise, isMoney], i) => ({ company, voucherGuid: guid, lineNo: i, ledgerGuid: `l:${name}`, ledgerName: name, amountPaise, isMoney, reference: isMoney ? (x.reference ?? null) : null, narration: x.narration ?? null })));
}
const received = (company: string, guid: string, party: string, paise: number, date: string, bank = "ICICI") => voucher(company, guid, "Receipt", date, [[bank, paise, true], [party, -paise, false]], { party, reference: `UTR-${guid}` });
const paidOut = (guid: string, to: string, paise: number, date: string, x: { narration?: string; bank?: string } = {}) => voucher(MAHEK, guid, "Payment", date, [[x.bank ?? "ICICI", -paise, true], [to, paise, false]], x);
const sale = (company: string, number: string, party: string, paise: number, date: string) => voucher(company, `s:${number}`, "Sales", date, [[party, paise, false]], { number, party });
const rk = (guid: string, party: string, company = MAHEK) => receiptKey(company, guid, `l:${party}`);

async function shop(id: string, name: string, own: Array<[no: string, paise: number, date: string]>) {
  await db.insert(customers).values({ id, name, city: "Pune", phone: `98${Math.floor(Math.random() * 1e8).toString().padStart(8, "0")}`, kind: "customer" });
  if (own.length) await db.insert(bills).values(own.map(([billNo, amount, billDate]) => ({ id: `bil_${billNo}`, customerId: id, billNo, amount, billDate, dueDate: addDays(billDate, 30), paidAmount: 0, paymentPosition: "stated" as const })));
}
const enter = (customerId: string, amount: number, receivedAt: string, x: Partial<Parameters<typeof recordReceiptAction>[0]> = {}) =>
  recordReceiptAction({ customerId, amount, receivedAt, mode: "Bank transfer", reference: "R1", allocation: "auto", source: "accounts", idempotencyKey: randomUUID(), ...x } as Parameters<typeof recordReceiptAction>[0]);
const must = <T,>(r: { ok: true; data: T } | { ok: false; error: string }): T => {
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.data;
};
const why = (r: { ok: boolean; error?: string }) => {
  assert.equal(r.ok, false);
  return r.error ?? "";
};

before(async () => {
  assert.match((await db.execute(sql`select current_database() as d`) as unknown as Array<{ d: string }>)[0].d, /mahekone_test/, "never on a working database");
  day = await businessDay();
  await db.execute(sql`truncate customers, bills, payments, payment_receipts, vendor_payouts, vendor_payout_payments, erp_suppliers, tally_sync_runs, tally_companies, tally_ledgers, tally_ledger_roles, tally_vouchers, tally_voucher_lines, tally_party_links, tally_receipt_reviews, tally_supplier_links, regular_bills, regular_bill_alerts, expense_entries, expense_allocations, expense_assignments, notifications cascade`);
  for (const [key, value] of [["tally.receiptsFrom", ago(60)], ["expenses.matchFrom", ago(60)]] as const)
    await db.insert(appSettings).values({ key, value: storedSettingValue(value), valueType: "text", category: "payments", label: "x" }).onConflictDoUpdate({ target: appSettings.key, set: { value: storedSettingValue(value) } });
  invalidateConfig();
  desk = await person("Ledger Desk", "manager");
  clerk = await person("Ledger Clerk", "associate");
  const now = new Date();
  await db.insert(tallySyncRuns).values({ id: `tsr_${randomUUID().slice(0, 8)}`, startedAt: now, finishedAt: now, ok: true, company: MAHEK });
  await db.insert(tallyCompanies).values([MAHEK, MELODY].map((company) => ({ company, readAt: now, linesReadAt: now })));
  await db.insert(tallyLedgers).values([
    ledger(MAHEK, "ICICI", "Bank Accounts", 5_000_000),
    ledger(MAHEK, "CASH", "Cash-in-Hand", 200_000),
    ledger(MAHEK, "KWALITY AUTO PAINTS", "Sundry Debtors", 2_438_500),
    ledger(MAHEK, "ELITE MARKETING", "Sundry Debtors", 0),
    ledger(MAHEK, "CAR COLOR CORNER", "Sundry Debtors", 0),
    ledger(MAHEK, "NOBODY KNOWS", "Sundry Debtors", 0),
    ledger(MAHEK, "Garnet Chemical Corporation", "Sundry Creditors", -300_000, -100_000),
    ledger(MAHEK, "Parth Enterprise", "Sundry Creditors", -50_000),
    ledger(MAHEK, "Laxman Yadav", "Indirect Expenses"),
    ledger(MAHEK, "Water Charges", "Indirect Expenses"),
    ledger(MAHEK, "Car Loan", "Secured Loans", -900_000),
    ledger(MELODY, "CASH", "Cash-in-Hand", 75_000_000_00),
    ledger(MELODY, "KWALITY AUTO PAINTS", "Sundry Debtors", 100_000),
  ]);
  setTestUser(desk);
});
after(async () => {
  setTestUser(null);
  await (db as unknown as { $client: { end(): Promise<void> } }).$client.end();
});

test("receipts: each stands where it should, one company at a time, and the count is what needs a look", async () => {
  await shop("cus_kw", "Kwality Auto Paints", [["MMI/26-27/0001", 2_076_400, ago(80)], ["MMI/26-27/0002", 2_301_800, ago(50)], ["MMI/26-27/0003", 2_438_500, ago(40)], ["M/26-27/0001", 100_000, ago(90)]]);
  await shop("cus_el", "Elite Marketing", [["MMI/26-27/0010", 3_727_796, ago(50)]]);
  await shop("cus_cc", "Car Color Corner", []);
  await shop("cus_rg", "Rangwala Traders", [["MMI/26-27/0020", 993_300, ago(30)]]);
  await sale(MAHEK, "MMI/26-27/0001", "KWALITY AUTO PAINTS", 2_076_400, ago(80));
  await sale(MAHEK, "MMI/26-27/0002", "KWALITY AUTO PAINTS", 2_301_800, ago(50));
  await sale(MAHEK, "MMI/26-27/0010", "ELITE MARKETING", 3_727_800, ago(50));
  await sale(MAHEK, "MMI/26-27/0020", "CAR COLOR CORNER", 993_300, ago(30));
  await sale(MELODY, "M/26-27/0001", "KWALITY AUTO PAINTS", 100_000, ago(90));
  await received(MAHEK, "r-kw", "KWALITY AUTO PAINTS", 4_378_200, ago(13));
  await received(MAHEK, "r-el", "ELITE MARKETING", 3_727_800, ago(45));
  await received(MAHEK, "r-cc", "CAR COLOR CORNER", 993_300, ago(5));
  await received(MAHEK, "r-un", "NOBODY KNOWS", 1_000_000, ago(4), "CASH");
  /* As typed on the day: no check stood in the way then. */
  must(await enter("cus_el", 372_779_600, ago(45)));
  must(await enter("cus_cc", 993_300, ago(5)));
  must(await enter("cus_rg", 5_000, ago(20)));

  const by = new Map((await receiptsFor(MAHEK)).rows.map((r) => [r.tally?.party ?? r.oursCustomerName, r]));
  assert.equal(by.get("KWALITY AUTO PAINTS")!.status, "missing");
  assert.deepEqual([by.get("ELITE MARKETING")!.status, by.get("ELITE MARKETING")!.hundred], ["differs", true]);
  assert.equal(by.get("CAR COLOR CORNER")!.status, "elsewhere", "the same money, on a customer Tally does not bill it to");
  assert.equal(by.get("CAR COLOR CORNER")!.customerName, "Rangwala Traders");
  assert.equal(by.get("NOBODY KNOWS")!.status, "missing");
  assert.equal(by.get("NOBODY KNOWS")!.customerName, null);
  assert.equal(by.get("Rangwala Traders")!.status, "only_here");
  assert.equal(await receiptsToLookAt(MAHEK), 4, "money only here is listed but is not a thing to look at");
  assert.deepEqual((await receiptsFor(MELODY)).rows, []);
});

test("entering: against that company's bills only, once, and again after it is reversed", async () => {
  const key = rk("r-kw", "KWALITY AUTO PAINTS");
  setTestUser(clerk);
  assert.equal((await enterTallyReceipt({ key, customerId: "cus_kw", amountPaise: 4_378_200, receivedAt: ago(13), mode: "Bank transfer", reference: "X" })).ok, false, "only whoever confirms payments");
  setTestUser(desk);
  const e = must(await openTallyReceipt(key));
  assert.equal(e.customer?.name, "Kwality Auto Paints");
  assert.deepEqual(e.bills.map((b) => b.billNo), ["MMI/26-27/0001", "MMI/26-27/0002", "MMI/26-27/0003"], "Melody's bill is not offered");
  assert.equal(e.tallyBalancePaise, 2_438_500);
  const x = { key, customerId: "cus_kw", amountPaise: 4_378_200, receivedAt: ago(13), mode: e.mode, reference: e.tally.reference ?? "", allocation: "auto" as const, order: "oldest" as const };
  const { receiptId } = must(await enterTallyReceipt(x));
  const on = await db.select({ no: bills.billNo, paise: payments.amount }).from(payments).leftJoin(bills, eq(bills.id, payments.billId)).where(eq(payments.receiptId, receiptId));
  assert.deepEqual(on.map((l) => [l.no, l.paise]).sort(), [["MMI/26-27/0001", 2_076_400], ["MMI/26-27/0002", 2_301_800]]);
  assert.equal((await receiptByKey(key))!.status, "match");
  assert.match(why(await enterTallyReceipt(x)), /entered this payment already/);

  must(await reverseReceipt(receiptId, "Wrong account, entering again"));
  assert.equal((await receiptByKey(key))!.status, "missing");
  const again = must(await enterTallyReceipt(x));
  assert.notEqual(again.receiptId, receiptId, "a new payment, not the reversed one handed back");
  assert.equal((await receiptByKey(key))!.status, "match");
});

test("a party no bill names is entered on the customer Accounts choose, and stays that receipt", async () => {
  const key = rk("r-un", "NOBODY KNOWS");
  assert.equal(must(await openTallyReceipt(key)).customer, null);
  const e = must(await openTallyReceipt(key, "cus_rg"));
  assert.equal(e.mode, "Cash", "it went into a cash ledger");
  must(await enterTallyReceipt({ key, customerId: "cus_rg", amountPaise: 1_000_000, receivedAt: ago(4), mode: "Cash", reference: "" }));
  const r = (await receiptByKey(key))!;
  assert.deepEqual([r.status, r.oursCustomerName], ["match", "Rangwala Traders"]);
});

test("a 100 times receipt is corrected and matches; one left as it is stays left until an amount changes", async () => {
  const el = rk("r-el", "ELITE MARKETING");
  const at = (await receiptByKey(el))!;
  must(await amendReceiptAction(at.ours[0].id, { amount: 3_727_796, receivedAt: ago(45), mode: "Bank transfer", reference: "R1", instrumentDate: "", note: "" }, "Typed without the decimal point."));
  assert.equal((await receiptByKey(el))!.status, "match", "four paise is Tally's rounding");

  const cc = rk("r-cc", "CAR COLOR CORNER");
  assert.match(why(await leaveTallyReceipt(cc, "ok")), /Say why/);
  must(await leaveTallyReceipt(cc, "The two are one shop"));
  const left = (await receiptByKey(cc))!;
  assert.deepEqual([left.status, left.review?.reason], ["match", "The two are one shop"]);
  await db.update(tallyVoucherLines).set({ amountPaise: -993_400 }).where(and(eq(tallyVoucherLines.voucherGuid, "r-cc"), eq(tallyVoucherLines.isMoney, false)));
  assert.equal((await receiptByKey(cc))!.status, "elsewhere", "Tally's amount changed, so it is asked again");
  must(await lookAgainAtReceipt(cc));
  assert.equal((await receiptByKey(cc))!.review, null);
});

test("record a payment: an amount Tally contradicts needs Tally's figure or a reason", async () => {
  await received(MAHEK, "r-kw2", "KWALITY AUTO PAINTS", 2_438_500, ago(2));
  assert.deepEqual((await tallyReceiptsWaiting("cus_kw")).map((r) => r.amountPaise), [2_438_500]);
  const typed = { customerId: "cus_kw", amount: 243_850_000, receivedAt: ago(2), mode: "Bank transfer", reference: "R9", allocation: "auto", source: "accounts", idempotencyKey: randomUUID() } as Parameters<typeof recordReceiptAction>[0];
  assert.match(why(await recordReceiptAction(typed, { differs: "" })), /Tally received ₹24,385 on/);
  must(await recordReceiptAction({ ...typed, amount: 2_438_500, allocation: "settle", selectedBillIds: ["bil_MMI/26-27/0003"] }, { differs: "" }));
  assert.deepEqual(await tallyReceiptsWaiting("cus_kw"), []);
  setTestUser(clerk);
  assert.deepEqual(await tallyReceiptsWaiting("cus_kw"), [], "bank figures are for whoever confirms payments");
  setTestUser(desk);
});

test("debtors: a customer both companies bill owes each only its own", async () => {
  const mel = (await tallyDebtors(MELODY)).find((r) => r.party === "KWALITY AUTO PAINTS")!;
  assert.deepEqual([mel.customerId, mel.mahekPaise, mel.status], ["cus_kw", 100_000, "match"]);
  const mah = (await tallyDebtors(MAHEK)).find((r) => r.party === "KWALITY AUTO PAINTS")!;
  assert.equal(mah.mahekPaise, 0, "its three bills are paid; Melody's is not counted here");
});

test("suppliers: what is still to pay comes to Tally's balance, in part where it must, and later payments follow", async () => {
  await db.insert(erpSuppliers).values([{ id: "sup_g", name: "Garnet Chemicals" }, { id: "sup_p", name: "Parth Traders" }]);
  const bill = (id: string, supplierId: string, reference: string, amountPaise: number, purchaseDate: string) => ({ id, source: "manual", supplierId, payeeName: supplierId, reference, amountPaise, purchaseDate, dueDate: purchaseDate, payOn: purchaseDate });
  await db.insert(vendorPayouts).values([
    bill("p1", "sup_g", "GCC1", 184_080, ago(50)),
    bill("p2", "sup_g", "GCC2", 184_080, ago(40)),
    bill("p3", "sup_g", "GCC3", 300_000, ago(20)),
    bill("p4", "sup_g", "OLD-NEW", 100_000, "2025-03-01"),
    bill("p5", "sup_g", "OLD-OLD", 77_000, "2024-08-15"),
    bill("p6", "sup_p", "PT1", 50_000, ago(20)),
  ]);
  for (const [n, paise, d] of [["GCC1", 184_080, 50], ["GCC2", 184_080, 40], ["GCC3", 300_000, 20]] as const) await voucher(MAHEK, `b:${n}`, "Purchase", ago(d), [["Garnet Chemical Corporation", -paise, false]], { number: n, party: "Garnet Chemical Corporation" });
  await db.update(tallyVouchers).set({ amountPaise: 184_080 }).where(sql`${tallyVouchers.guid} in ('b:GCC1', 'b:GCC2')`);
  await paidOut("sp1", "Garnet Chemical Corporation", 184_080, ago(30));

  must(await linkTallySupplier("sup_g", "Garnet Chemical Corporation"));
  const { rows, ledgers } = await supplierPayments(MAHEK);
  const g = rows.find((r) => r.supplierId === "sup_g")!;
  assert.deepEqual([g.party, g.bills, g.owedPaise, g.differencePaise, g.lastPaid], ["Garnet Chemical Corporation", 5, 300_000, 845_160 - 300_000, ago(30)]);
  assert.equal(rows.find((r) => r.supplierId === "sup_p")!.party, null);
  assert.ok(ledgers.includes("Parth Enterprise"));

  const before = must(await openSupplier("sup_g"));
  assert.deepEqual(before.rows.filter((r) => r.next).map((r) => r.id).sort(), ["p1", "p2", "p4", "p5"]);
  assert.equal((await db.select().from(vendorPayoutPayments)).length, 0, "looking changes nothing");
  assert.match((await settleAllSuppliers(MAHEK)) ?? "", /4 supplier bills settled/);
  assert.equal(await settleAllSuppliers(MAHEK), null, "nothing changed in Tally, so nothing is written");
  const at = async (id: string) => (await db.select().from(vendorPayouts).where(eq(vendorPayouts.id, id)))[0];
  assert.deepEqual([(await at("p1")).status, (await at("p1")).paidOn, (await at("p1")).paidAmountPaise], ["paid", ago(30), 184_080], "one payment, one bill: the older");
  assert.equal((await at("p3")).status, "open");
  assert.equal((await supplierPayments(MAHEK)).rows.find((r) => r.supplierId === "sup_g")!.differencePaise, 0);
  assert.equal((await db.select().from(auditLog).where(and(eq(auditLog.action, "payout.paid"), eq(auditLog.entityId, "p5")))).length, 1);

  /* The next payment in Tally pays part of what is left. */
  const owes = (paise: number) => db.update(tallyLedgers).set({ closingPaise: -paise }).where(eq(tallyLedgers.name, "Garnet Chemical Corporation"));
  await paidOut("sp2", "Garnet Chemical Corporation", 120_000, ago(2));
  await owes(180_000);
  await settleAllSuppliers(MAHEK);
  assert.deepEqual([(await at("p3")).status, (await at("p3")).paidAmountPaise], ["open", 120_000]);
  const p3 = (await listPayouts()).find((p) => p.id === "p3")!;
  assert.deepEqual([p3.balancePaise, p3.payments.map((y) => [y.source, y.amountPaise, y.paidOn])], [180_000, [["tally", 120_000, ago(2)]]]);

  /* Taken out of Tally again: it is owed again, and the history keeps both. */
  await db.update(tallyVouchers).set({ removedAt: new Date() }).where(eq(tallyVouchers.guid, "sp2"));
  await owes(300_000);
  await settleAllSuppliers(MAHEK);
  assert.equal((await at("p3")).paidAmountPaise, null);
  assert.equal((await db.select().from(vendorPayoutPayments).where(eq(vendorPayoutPayments.payoutId, "p3"))).length, 1);

  /* A person records a part payment before Tally has it; Tally's copy of it is not a second one. */
  assert.ok((await markPayoutPaid("p3", { paidOn: day, amountPaise: 50_000, mode: "UPI" })).ok);
  await settleAllSuppliers(MAHEK);
  assert.equal((await at("p3")).paidAmountPaise, 50_000);
  await paidOut("sp3", "Garnet Chemical Corporation", 50_000, day);
  await owes(250_000);
  await settleAllSuppliers(MAHEK);
  assert.deepEqual([(await at("p3")).paidAmountPaise, (await at("p3")).status], [50_000, "open"]);

  /* Undone by a person: Tally leaves it alone until let. */
  assert.ok((await reopenPayout("p1", "wrong bill")).ok);
  await settleAllSuppliers(MAHEK);
  assert.deepEqual([(await at("p1")).status, (await at("p1")).tallySkip], ["open", true]);
  must(await matchSupplierToTally({ supplierId: "sup_g", leave: [] }));
  assert.deepEqual([(await at("p1")).status, (await at("p1")).paidById], ["paid", desk.id]);

  assert.match(why(await openSupplier("sup_p")), /which Tally ledger/);
  assert.match(why(await linkTallySupplier("sup_p", "ICICI")), /supplier's ledger/);
  must(await linkTallySupplier("sup_p", "Parth Enterprise"));
  assert.equal((await supplierPayments(MAHEK)).rows.find((r) => r.supplierId === "sup_p")!.party, "Parth Enterprise");
  setTestUser(clerk);
  assert.equal((await matchSupplierToTally({ supplierId: "sup_g", leave: [] })).ok, false);
  setTestUser(desk);
});

test("an expense entered from Tally is made and matched in one press, once; one that cannot be says why", async () => {
  const role = (name: string, subcategoryCode: string) => ({ company: MAHEK, ledgerGuid: `l:${name}`, kind: "expense", subcategoryCode, confirmedById: desk.id });
  await db.insert(tallyLedgerRoles).values([role("Water Charges", "EXP-02-01")]);
  await paidOut("e1", "Water Charges", 308_200, ago(3), { narration: "Ambernath" });
  await paidOut("e2", "Water Charges", 10_000, ago(2));
  await paidOut("e3", "Laxman Yadav", 20_000, ago(2));
  const k = (g: string) => tallyKey(MAHEK, g, "l:ICICI");
  setTestUser(clerk);
  assert.equal((await enterExpenseFromTally({ key: k("e1") })).ok, false);
  setTestUser(desk);
  const { id } = must(await enterExpenseFromTally({ key: k("e1") }));
  const [e] = await db.select().from(expenseEntries).where(eq(expenseEntries.id, id));
  assert.deepEqual([e.amountPaise, e.subcategoryCode, e.payee, e.paidBy, e.expenseDate], [308_200, "EXP-02-01", "Ambernath", "bank", ago(3)]);
  assert.match(why(await enterExpenseFromTally({ key: k("e1") })), /already matched/);
  const bulk = must(await enterExpensesFromTally([k("e1"), k("e2"), k("e3")]));
  assert.equal(bulk.entered, 1);
  assert.deepEqual(bulk.refused.map((r) => r.key), [k("e1"), k("e3")], "one already matched, one whose ledger nobody has named");
  assert.equal((await db.select().from(expenseEntries)).length, 2);
});

test("regular bills: found from three months running, told once, dropped and added by a person", async () => {
  await db.insert(tallyLedgerRoles).values({ company: MAHEK, ledgerGuid: "l:Laxman Yadav", kind: "expense", subcategoryCode: "EXP-01-01", confirmedById: desk.id });
  const months = lastMonths(day, 4);
  await db.delete(tallyVoucherLines).where(eq(tallyVoucherLines.voucherGuid, "e3"));
  await db.delete(tallyVouchers).where(eq(tallyVouchers.guid, "e3"));
  for (const m of months.slice(0, 3)) await paidOut(`rent-${m}`, "Laxman Yadav", 2_200_000, `${m}-05`);
  await paidOut("rent-now", "Laxman Yadav", 3_300_000, day);
  const rent = (await regularBillsList()).rows.find((r) => r.ledger === "Laxman Yadav")!;
  assert.deepEqual([rent.usualPaise, rent.byDay, rent.state], [2_200_000, 5, "higher"]);
  assert.equal(await tellRegularBills(), 1);
  assert.equal(await tellRegularBills(), 0, "once a month");
  const told = await db.select().from(notifications).where(eq(notifications.userId, desk.id));
  assert.equal(told.length, 1);
  assert.match(`${told[0].title} ${told[0].body}`, /higher than usual.*₹33,000 this month, usually ₹22,000/);
  assert.equal((await db.select().from(notifications).where(eq(notifications.userId, clerk.id))).length, 0);

  must(await dropRegularBill(MAHEK, "l:Laxman Yadav"));
  assert.equal((await regularBillsList()).rows.some((r) => r.ledger === "Laxman Yadav"), false);
  must(await saveRegularBill({ company: MAHEK, ledgerGuid: "l:Laxman Yadav", name: "Office rent", usualPaise: 3_300_000, byDay: 8 }));
  const back = (await regularBillsList()).rows.find((r) => r.name === "Office rent")!;
  assert.deepEqual([back.state, back.byDay], ["paid", 8]);
  assert.equal((await db.select().from(regularBillAlerts)).length, 1);
});

test("cash position: the main company's bank and cash, both companies' accounts, and the box to count", async () => {
  const c = (await cashPosition())!;
  assert.deepEqual([c.bank, c.cash, c.loans], [{ paise: 5_000_000, n: 1 }, { paise: 200_000, n: 1 }, { paise: 900_000, n: 1 }]);
  assert.deepEqual(c.accounts.filter((a) => a.warning).map((a) => [a.companyLabel, a.name, a.warning!.kind]), [["Melody", "CASH", "count"]]);
  assert.equal(c.months.length, 6);
  assert.ok(c.months[0].outPaise >= 3_300_000);
});

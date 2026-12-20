import { test } from "node:test";
import assert from "node:assert/strict";
import { statusOf } from "./expense-entries";
import {
  adjustAllowance,
  expenseCompanyOfTally,
  lineState,
  matchRefusal,
  parseSourceKey,
  pettyKey,
  settlementOf,
  suggestExpenses,
  suggestPayments,
  tallyKey,
  type ExpenseForMatch,
  type MatchAsk,
  type PaymentCandidate,
} from "./expense-matching";

const bank = { amountPaise: 500_000, paidBy: "bank", status: "submitted", acceptedPaise: null, acceptedAt: null };
const pay = (amountPaise: number, over: object = {}) => ({ kind: "payment", amountPaise, status: "active", ...over });

test("₹5,000 paid ₹2,000 twice is ₹4,000 paid and ₹1,000 left, unverified until the last of it", () => {
  const s = settlementOf(bank, [pay(200_000), pay(200_000), pay(50_000, { status: "reversed" })], true);
  assert.deepEqual([s.paidPaise, s.leftPaise, s.payment, s.verification, s.locked], [400_000, 100_000, "partial", "unverified", false]);
  const done = settlementOf(bank, [pay(200_000), pay(200_000), pay(100_000)], true);
  assert.deepEqual([done.payment, done.verification, done.locked], ["paid", "verified", true]);
  assert.equal(statusOf(bank, done).label, "Verified");
  /* Paid, but the bill the category asks for is missing: not verified. */
  assert.equal(statusOf(bank, settlementOf(bank, [pay(500_000)], false)).label, "Paid, bill missing");
});

test("a bank charge counts on the bank side only; the bank paying less counts on the expense", () => {
  const s = settlementOf(bank, [pay(495_000), { kind: "adjust_expense", amountPaise: 5_000, status: "active" }, { kind: "adjust_bank", amountPaise: 300, status: "active" }], true);
  assert.deepEqual([s.paidPaise, s.leftPaise, s.verification], [500_000, 0, "verified"]);
});

test("a payment cancelled in Tally since puts the expense back to be rechecked, and nothing claims paid is confirmed", () => {
  const s = settlementOf(bank, [pay(500_000, { broken: true })], true);
  assert.equal(s.verification, "review");
  assert.equal(statusOf(bank, s).label, "Payment to recheck");
  assert.equal(statusOf(bank, settlementOf(bank, [], true)).label, "Not checked yet", "the person's word that the bank paid is not a payment");
  assert.equal(statusOf({ ...bank, paidBy: "unpaid" }, settlementOf({ ...bank, paidBy: "unpaid" }, [], true)).label, "Not paid yet");
});

test("a claim is verified by being accepted, then paid back against what was accepted", () => {
  const claim = { ...bank, paidBy: "employee" };
  assert.deepEqual(settlementOf(claim, [], true).verification, "unverified");
  const part = { ...claim, acceptedPaise: 450_000, acceptedAt: "2026-12-20T10:00:00Z" };
  const s = settlementOf(part, [pay(200_000)], true);
  assert.deepEqual([s.eligiblePaise, s.leftPaise, s.payment, s.verification, s.locked], [450_000, 250_000, "partially_reimbursed", "verified", true]);
  assert.equal(statusOf(part, s).label, "Partly paid back");
  assert.equal(statusOf(part, settlementOf(part, [pay(450_000)], true)).label, "Paid back");
});

test("adjustments: 2% of the bank amount, never past ₹100, all of them together", () => {
  assert.equal(adjustAllowance(500_000, 2, 10_000), 10_000);
  assert.equal(adjustAllowance(-200_000, 2, 10_000), 4_000);
  assert.equal(adjustAllowance(500_000, 0, 10_000), 0);
});

const ask = (over: Partial<MatchAsk> = {}): MatchAsk => ({
  kind: "payment",
  amountPaise: 100_000,
  reason: null,
  expense: { status: "submitted", paidBy: "bank", acceptedAt: null, leftPaise: 100_000, locked: false },
  source: { absPaise: 1_000_000, usedPaise: 800_000, adjustedPaise: 0, live: true, isPettyCash: false },
  allowancePaise: 10_000,
  ...over,
});

test("a match never takes either side past what is left", () => {
  assert.equal(matchRefusal(ask()), null);
  assert.match(matchRefusal(ask({ amountPaise: 100_001 }))!, /Only ₹1,000 of the expense/);
  /* ₹10,000 paid against four ₹2,000 bills: ₹2,000 left, and no more. */
  assert.match(matchRefusal(ask({ amountPaise: 100_000, source: { absPaise: 1_000_000, usedPaise: 950_000, adjustedPaise: 0, live: true, isPettyCash: false } }))!, /Only ₹500 of that payment/);
  assert.match(matchRefusal(ask({ expense: { ...ask().expense, leftPaise: 0 } }))!, /already fully paid/);
  assert.match(matchRefusal(ask({ source: { ...ask().source, live: false } }))!, /no longer in the books/);
  assert.match(matchRefusal(ask({ expense: { ...ask().expense, status: "returned" } }))!, /waiting to be corrected/);
  assert.match(matchRefusal(ask({ expense: { ...ask().expense, paidBy: "employee" } }))!, /Accept the claim first/);
  assert.match(matchRefusal(ask({ amountPaise: 0 }))!, /Enter the amount/);
});

test("an adjustment needs a reason, a bank payment, and room under the allowance", () => {
  const adj = (over: Partial<MatchAsk>) => matchRefusal(ask({ kind: "adjust_expense", amountPaise: 5_000, reason: "Rounded by the vendor", ...over }));
  assert.equal(adj({}), null);
  assert.match(adj({ reason: "" })!, /Say what the difference is/);
  assert.match(adj({ source: { ...ask().source, adjustedPaise: 6_000 } })!, /may total ₹100 \(₹60 already\)/);
  assert.match(adj({ source: { ...ask().source, isPettyCash: true } })!, /against a bank payment/);
  /* A charge on top uses the bank line, not the expense: an expense fully paid may still carry one. */
  assert.equal(matchRefusal(ask({ kind: "adjust_bank", amountPaise: 300, reason: "NEFT charge", expense: { ...ask().expense, leftPaise: 0 } })), null);
});

const exp: ExpenseForMatch = { id: "e1", date: "2026-12-10", leftPaise: 530_000, reference: null, payee: "Sharma Transport", billNo: "ST-118", subcategory: "EXP-13-06", subcategoryName: "Transport Charges", paidBy: "bank" };
const line = (over: Partial<PaymentCandidate>): PaymentCandidate => ({
  key: "t|M|v|b",
  date: "2026-12-12",
  absPaise: 530_000,
  leftPaise: 530_000,
  reference: null,
  narration: null,
  paidTo: null,
  subcategory: null,
  via: "bank",
  billNo: null,
  assignedExpenseId: null,
  ...over,
});

test("strong identifiers outrank the same amount, and every suggestion says why", () => {
  const sameAmount = line({ key: "a" });
  const utr = line({ key: "b", leftPaise: 600_000, reference: "UTR998877" });
  const named = line({ key: "c", leftPaise: 1_000_000, paidTo: "SHARMA TRANSPORT CO", narration: "bills ST-118 and ST-119", subcategory: "EXP-13-06" });
  const far = line({ key: "d", date: "2027-03-01" });
  const got = suggestPayments({ ...exp, reference: "utr 998877" }, [sameAmount, utr, named, far], 45);
  assert.deepEqual(got.map((g) => g.payment.key), ["c", "b", "a"]);
  assert.deepEqual(got[0].reasons, ["Bill ST-118 on the payment", "Pays more than this expense", "Paid to Sharma Transport", "Tally ledger is for Transport Charges", "2 days apart"]);
  assert.deepEqual(got[2].reasons, ["Same amount", "2 days apart"]);
});

test("the expense a department entered for a payment is the first suggestion, whatever its date", () => {
  const got = suggestExpenses(line({ assignedExpenseId: "e2", date: "2027-06-01" }), [exp, { ...exp, id: "e2", leftPaise: 1 }], 45);
  assert.deepEqual(got.map((g) => g.expense.id), ["e2"]);
  assert.equal(got[0].reasons[0], "Entered for this payment");
});

test("nothing is suggested from a payment already used, or on the amount being merely near", () => {
  assert.deepEqual(suggestPayments(exp, [line({ leftPaise: 0 }), line({ leftPaise: 529_900 })], 45), []);
});

test("a bank line's place in the work, and the keys that name a payment", () => {
  assert.equal(lineState(100, 100, "pending"), "matched");
  assert.equal(lineState(100, 40, null), "partial");
  assert.equal(lineState(100, 0, "submitted"), "entered");
  assert.equal(lineState(100, 0, "returned"), "returned");
  assert.equal(lineState(100, 0, null), "unmatched");
  assert.deepEqual(parseSourceKey(tallyKey("MAHEK", "g-1", "l:HDFC")), { source: "tally", company: "MAHEK", voucherGuid: "g-1", ledgerGuid: "l:HDFC" });
  assert.deepEqual(parseSourceKey(pettyKey("mtx_1")), { source: "petty_cash", txnId: "mtx_1" });
  assert.equal(parseSourceKey("t|a|b"), null);
  assert.deepEqual(["MELODY MARKETING 26-27", "MAHEK MARKETING INDIA"].map(expenseCompanyOfTally), ["melody", "mahek"]);
});

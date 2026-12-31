import { test } from "node:test";
import assert from "node:assert/strict";
import { compareSides, escalateDue, ruleMatch, shortlist, splitPayment, strengthOf, sumTo } from "./expense-ai";
import type { ExpenseForMatch, PaymentCandidate } from "./expense-matching";

const pay = (o: Partial<PaymentCandidate> = {}): PaymentCandidate => ({ key: "t|A|v|l", date: "2026-12-10", absPaise: 500_000, leftPaise: 500_000, reference: null, narration: "Sharma Transport freight", paidTo: "Freight Outward", subcategory: null, via: "bank", billNo: null, assignedExpenseId: null, ...o });
const exp = (id: string, o: Partial<ExpenseForMatch> = {}): ExpenseForMatch => ({ id, date: "2026-12-10", leftPaise: 500_000, reference: null, payee: "Sharma Transport", billNo: null, subcategory: "S1", subcategoryName: "Freight", paidBy: "bank", ...o });
const strong = (p: PaymentCandidate, chosen: ExpenseForMatch[], listed = chosen, confidence = 95) => strengthOf({ p, chosen, listed, confidence, strongAt: 85, windowDays: 45 });

test("strong needs the exact amount, something besides it, and no rival; the model being sure is not enough", () => {
  assert.equal(strong(pay(), [exp("a")]), "strong");
  assert.equal(strong(pay(), [exp("a", { leftPaise: 499_999 })]), "likely");
  assert.equal(strong(pay(), [exp("a", { payee: "Somebody Else" })]), "likely");
  assert.equal(strong(pay(), [exp("a")], [exp("a"), exp("b")]), "likely");
  assert.equal(strong(pay(), [exp("a")], [exp("a")], 60), "likely");
  assert.equal(strong(pay({ assignedExpenseId: "a" }), [exp("a", { payee: null })], [exp("a", { payee: null }), exp("b")]), "strong");
  assert.equal(strong(pay(), [exp("a", { leftPaise: 100 })], undefined, 20), "weak");
});

test("several bills are found by their sum, and an amount that fits two ways proves neither", () => {
  const of = (...n: number[]) => n.map((amountPaise) => ({ amountPaise }));
  assert.deepEqual(sumTo(500, of(200, 300, 90))?.map((x) => x.amountPaise), [200, 300]);
  assert.equal(sumTo(500, of(200, 300, 100, 400)), null);
  assert.equal(sumTo(500, of(500, 10)), null);
});

test("a pair a person refused is never offered again, nor one outside the window", () => {
  const list = [exp("a"), exp("b"), exp("old", { date: "2026-08-01" })];
  assert.deepEqual(shortlist(pay(), list, 45, new Set(["a"])).map((e) => e.id), ["b"]);
});

test("with no model the rules still match, one or several, and refuse a tie", () => {
  assert.deepEqual(ruleMatch(pay(), [exp("a")], 45)?.expenses.map((e) => e.id), ["a"]);
  assert.equal(ruleMatch(pay(), [exp("a"), exp("b")], 45), null);
  const parts = [exp("a", { leftPaise: 200_000 }), exp("b", { leftPaise: 300_000 })];
  assert.deepEqual(ruleMatch(pay(), parts, 45)?.expenses.map((e) => e.id), ["a", "b"]);
});

test("a payment is split over its expenses and never past either side", () => {
  assert.deepEqual(splitPayment(500, [{ id: "a", leftPaise: 200 }, { id: "b", leftPaise: 400 }, { id: "c", leftPaise: 1 }]), [{ id: "a", amountPaise: 200 }, { id: "b", amountPaise: 300 }]);
});

test("the two sides say where they differ", () => {
  const side = { ...exp("a"), enteredBy: "Asha", department: "Logistics", files: 0, leftPaise: 480_000, date: "2026-12-08" };
  const rows = compareSides({ ...pay(), subcategoryName: null }, [side]);
  const by = Object.fromEntries(rows.map((r) => [r.what, r]));
  assert.equal(by.Amount.verdict, "differs");
  assert.match(by.Amount.note!, /200/);
  assert.equal(by.Date.verdict, "agrees");
  assert.equal(by["Paid to"].verdict, "agrees");
  assert.equal(by.Bill.verdict, "missing");
});

test("a conflict goes to the founders after its days, once, and never when that is switched off", () => {
  const now = new Date("2026-12-20T10:00:00Z");
  const c = { status: "open", withWho: "accounts", withSince: new Date("2026-12-15T10:00:00Z") };
  assert.equal(escalateDue(c, now, 5), true);
  assert.equal(escalateDue(c, now, 6), false);
  assert.equal(escalateDue(c, now, 0), false);
  assert.equal(escalateDue({ ...c, withWho: "founders" }, now, 5), false);
});

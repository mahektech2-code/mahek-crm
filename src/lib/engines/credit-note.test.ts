import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCreditNote, exGst, gstBpOf, splitAcross, type CnBill } from "./credit-note";

const bill = (over: Partial<CnBill> = {}): CnBill => ({
  id: "b1", billNo: "MMI/26-27/1119", billDate: "2026-12-01", amount: 236000, open: 236000, held: 0, unstated: false,
  skus: [
    { product: "Nano 20 L", billedPaise: 177000, gstBp: 1800 },
    { product: "Astar 5 L", billedPaise: 59000, gstBp: 1800 },
  ],
  ...over,
});
const base = { reason: "payment_discount", remarks: "", keepExcess: false };

test("a percentage is of the SKU's billed value, GST in", () => {
  const c = checkCreditNote({ ...base, bills: [bill()], lines: [{ billId: "b1", product: "Nano 20 L", mode: "percent", value: 200 }] });
  assert.deepEqual(c.errors, []);
  assert.equal(c.total, 3540);
  assert.equal(exGst(3540, 1800), 3000);
});

test("a split across SKUs adds up to the paisa", () => {
  const lines = splitAcross([bill()], { mode: "amount", value: 10001 });
  assert.equal(lines.reduce((s, l) => s + l.value, 0), 10001);
  assert.deepEqual(lines.map((l) => l.value), [7501, 2500]);
});

test("more than the open balance is refused unless kept on account", () => {
  const b = bill({ open: 5000, held: 1000 });
  const lines = [{ billId: "b1", product: "Nano 20 L", mode: "amount" as const, value: 6000 }];
  assert.equal(checkCreditNote({ ...base, bills: [b], lines }).errors.length, 1);
  const kept = checkCreditNote({ ...base, keepExcess: true, bills: [b], lines });
  assert.deepEqual(kept.errors, []);
  assert.equal(kept.bills[0].onAccount, 2000);
});

test("duplicate rows, a missing remark and an empty bill are each refused", () => {
  const line = { billId: "b1", product: "Nano 20 L", mode: "amount" as const, value: 100 };
  const c = checkCreditNote({ ...base, reason: "other", bills: [bill(), bill({ id: "b2", billNo: "MMI/26-27/1120" })], lines: [line, line] });
  assert.equal(c.errors.length, 3, c.errors.join(" | "));
});

test("the GST rate is read off billed against net, and 18% where nothing says", () => {
  assert.equal(gstBpOf(118000, 100000), 1800);
  assert.equal(gstBpOf(105000, 100000), 500);
  assert.equal(gstBpOf(100000, 100000), 0);
  assert.equal(gstBpOf(100000), 1800);
});

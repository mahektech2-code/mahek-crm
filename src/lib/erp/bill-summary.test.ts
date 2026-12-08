import assert from "node:assert/strict";
import test from "node:test";
import { roundedTotal } from "@/lib/bill-round";
import { billSummary, type BillLine } from "./bill-summary";

const line = (over: Partial<BillLine> = {}): BillLine => ({ billed: true, cancelled: false, billNo: "T/1", billDate: "2026-12-01", finalPaise: 100_049, ...over });

test("an order not billed says nothing, even where a number was once typed", () => {
  assert.deepEqual(billSummary([line({ billed: false })]), { billNo: null, billDate: null, totalPaise: null });
});

test("the amount is the billed lines added up and rounded once", () => {
  const x = billSummary([line(), line({ finalPaise: 200_049 })]);
  assert.equal(x.billNo, "T/1");
  assert.equal(x.billDate, "2026-12-01");
  assert.equal(x.totalPaise, roundedTotal(300_098));
});

test("a cancelled line is not on the bill", () => {
  assert.equal(billSummary([line(), line({ cancelled: true, finalPaise: 999_900 })]).totalPaise, roundedTotal(100_049));
});

test("part of a bill is not its total", () => {
  assert.equal(billSummary([line(), line({ finalPaise: null })]).totalPaise, null);
});

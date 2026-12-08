import { test } from "node:test";
import assert from "node:assert/strict";
import { averages, changePercent, monthFigure, trend, type BillDay } from "./top-customer-analytics";

const days: BillDay[] = [
  { date: "2025-12-05", value: 1000, bills: 1 },
  { date: "2025-12-20", value: 9000, bills: 2 },
  { date: "2026-11-03", value: 2000, bills: 1 },
  { date: "2026-11-25", value: 8000, bills: 1 },
  { date: "2026-12-02", value: 1500, bills: 1 },
  { date: "2026-12-08", value: 1500, bills: 1 },
];

test("the current month is compared with the same days", () => {
  const now = monthFigure(days, "2026-12", 8);
  assert.deepEqual(now, { month: "2026-12", value: 3000, bills: 2 });
  assert.equal(monthFigure(days, "2026-11", 8).value, 2000);
  assert.equal(monthFigure(days, "2025-12", 8).value, 1000);
  assert.equal(changePercent(now.value, 2000), 50);
  assert.equal(monthFigure(days, "2026-11").value, 10000);
});

test("nothing to compare against is not a percentage", () => {
  assert.equal(changePercent(500, 0), null);
  assert.equal(changePercent(0, 500), -100);
});

test("the trend is twelve months ending with the one selected", () => {
  const t = trend(days, "2026-12", 8);
  assert.equal(t.length, 12);
  assert.equal(t[0].month, "2026-01");
  assert.equal(t[11].value, 3000);
});

test("averages count zero months from the first bill and agree with each other", () => {
  const a = averages(days, "2026-11");
  assert.equal(a.months, 12);
  assert.equal(a.bills, 5);
  assert.equal(a.avgMonth, Math.round(20000 / 12));
  assert.ok(Math.abs(a.avgBill! * a.billsPerMonth! - a.avgMonth!) <= 1);
});

test("too little history gives no average", () => {
  const a = averages([{ date: "2026-11-03", value: 2000, bills: 1 }], "2026-11");
  assert.equal(a.avgMonth, null);
  assert.equal(a.avgBill, null);
});

import test from "node:test";
import assert from "node:assert/strict";
import { lastMonths, ordinal, readRegular, repeatsMonthly } from "./regular-bills";

const R = { higherPercent: 25, graceDays: 2, maxPerMonth: 4 };
const T = "2026-12-24";
const p = (date: string, rupees: number) => ({ date, amountPaise: rupees * 100 });
const each = (d: string, rupees: number[]) => rupees.map((r, i) => p(`2026-${["09", "10", "11", "12"][i]}-${d}`, r));

test("months run across the year end", () => assert.deepEqual(lastMonths("2027-02-03", 4), ["2026-11", "2026-12", "2027-01", "2027-02"]));

test("rent paid on time is paid, by its usual day", () => {
  const r = readRegular(each("08", [22000, 22000, 22000, 22000]), T, R);
  assert.deepEqual([r.state, r.byDay, r.usualPaise], ["paid", 8, 2200000]);
});

test("not paid: due before its day, late after it and the days of grace", () => {
  const rent = each("08", [22000, 22000, 22000]);
  assert.equal(readRegular(rent, "2026-12-07", R).state, "due");
  assert.equal(readRegular(rent, "2026-12-10", R).state, "due");
  assert.equal(readRegular(rent, "2026-12-11", R).state, "late");
});

test("more than a quarter above usual is higher; exactly a quarter is not", () => {
  assert.equal(readRegular(each("05", [4408, 4408, 4407, 7589]), T, R).state, "higher");
  assert.equal(readRegular(each("05", [4000, 4000, 4000, 5000]), T, R).state, "paid");
});

test("electricity: one of three bills missing once its day is past", () => {
  const e = ["2026-09-09", "2026-10-21", "2026-11-20"].flatMap((d) => [p(d, 6000), p(d, 4000), p(d, 2400)]).concat([p("2026-12-11", 6000), p("2026-12-11", 2230)]);
  const r = readRegular(e, T, R);
  assert.deepEqual([r.state, r.missing, r.usualCount, r.byDay], ["short", 1, 3, 21]);
  assert.equal(readRegular(e, "2026-12-15", R).state, "paid");
});

test("water varies: no usual amount, so nothing is called higher or short", () => {
  const r = readRegular(each("20", [140, 6217, 8811, 30820]), T, R);
  assert.deepEqual([r.state, r.usualPaise, r.byDay], ["paid", null, null]);
});

test("found only when paid in each of the last three months, a few times at most", () => {
  assert.equal(repeatsMonthly(each("08", [1, 1, 1]), T, 4), true);
  assert.equal(repeatsMonthly(each("08", [1, 1]), T, 4), false);
  assert.equal(repeatsMonthly([...each("08", [1, 1, 1]), ...Array.from({ length: 4 }, () => p("2026-10-02", 1))], T, 4), false);
});

test("what Accounts said wins, even with no history", () => {
  const r = readRegular([], T, R, { usualPaise: 100000, byDay: 5 });
  assert.deepEqual([r.state, r.byDay, r.usualPaise], ["late", 5, 100000]);
});

test("ordinals", () => assert.deepEqual([1, 2, 3, 4, 11, 12, 21, 22, 30].map(ordinal), ["1st", "2nd", "3rd", "4th", "11th", "12th", "21st", "22nd", "30th"]));

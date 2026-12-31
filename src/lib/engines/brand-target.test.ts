import { test } from "node:test";
import assert from "node:assert/strict";
import { brandTotals, cansOf, dueTillDate, litresLabel, upliftedMillilitres } from "./brand-target";

test("till-date target is the month's share of working days", () => {
  assert.equal(dueTillDate(2700, 13, 27), 1300);
  assert.equal(dueTillDate(2700, 40, 27), 2700);
  assert.equal(dueTillDate(0, 13, 27), null);
  assert.equal(dueTillDate(2700, 13, 0), null);
});

test("cans come from the usual pack, and only when one is known", () => {
  assert.equal(cansOf(100_000, 20_000), 5);
  assert.equal(cansOf(100_000, null), null);
});

test("litres are printed with at most one decimal", () => {
  assert.equal(litresLabel(1_200_000), "1,200 L");
  assert.equal(litresLabel(7_500), "7.5 L");
});

test("an uplift averages the months, zeros included, in whole cans", () => {
  assert.equal(upliftedMillilitres([200_000, 0, 100_000], 10, 20_000), 120_000);
  assert.equal(upliftedMillilitres([0, 0, 0], 10, 20_000), 0);
});

test("a brand line sold past its target never hides another's gap", () => {
  const t = brandTotals([
    { target: 100_000, achieved: 300_000, pack: 20_000 },
    { target: 100_000, achieved: 40_000, pack: null },
    { target: 0, achieved: 5_000, pack: 5_000 },
  ]);
  assert.deepEqual(t, { target: 200_000, achieved: 345_000, gap: 60_000, cans: 5 });
});

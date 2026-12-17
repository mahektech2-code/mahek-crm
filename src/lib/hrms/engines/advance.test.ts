import { test } from "node:test";
import assert from "node:assert/strict";
import { advanceOpen, advanceVerdict, bandIndex, capCheck, capMultiple, defaultDeduction, emiFor, monthlyRecovery, monthsOfService, monthsToClear, tierBands, verdictLine, type EmiPlan } from "./advance";

const TIERS = [
  { fromMonths: 0, times: 0 },
  { fromMonths: 6, times: 1 },
  { fromMonths: 12, times: 2 },
];
const base = { on: "2026-12-16", monthlyPaise: 2000000, owedPaise: 0, pendingPaise: 0, amountPaise: 0, tiers: TIERS };
const rs = (p: number) => `₹${p / 100}`;

test("months of service are whole months; a day short of the anniversary is not one", () => {
  assert.equal(monthsOfService("2026-06-16", "2026-12-16"), 6);
  assert.equal(monthsOfService("2026-06-17", "2026-12-16"), 5);
  assert.equal(monthsOfService("2025-12-16", "2026-12-16"), 12);
  assert.equal(monthsOfService(null, "2026-12-16"), null);
  assert.equal(monthsOfService("2027-01-01", "2026-12-16"), 0);
});

test("the multiple is the highest tier reached, in whatever order the tiers are written", () => {
  assert.equal(capMultiple(5, TIERS), 0);
  assert.equal(capMultiple(6, TIERS), 1);
  assert.equal(capMultiple(30, [...TIERS].reverse()), 2);
});

test("under six months there is no advance, and the person is told when it opens", () => {
  const v = advanceVerdict({ ...base, joined: "2026-08-01", amountPaise: 100000 });
  assert.equal(v.kind, "too_new");
  assert.match(verdictLine(v, rs), /after 6 months/);
});

test("the limit covers everything owed at once: old balance, pending asks and this one", () => {
  /* 12+ months: 2 × ₹20,000 = ₹40,000; ₹8,000 owed and ₹15,000 asked leaves ₹17,000. */
  const v = advanceVerdict({ ...base, joined: "2025-01-10", owedPaise: 800000, pendingPaise: 1500000, amountPaise: 1700000 });
  assert.deepEqual(v, { kind: "ok", capPaise: 4000000, roomPaise: 1700000 });
  assert.equal(advanceVerdict({ ...base, joined: "2025-01-10", owedPaise: 800000, pendingPaise: 1500000, amountPaise: 1700100 }).kind, "over");
});

test("an old balance above the new limit blocks a new advance, said as that and not as 'over'", () => {
  const v = advanceVerdict({ ...base, joined: "2026-03-01", owedPaise: 2500000, amountPaise: 100000 });
  assert.equal(v.kind, "old_balance");
  assert.match(verdictLine(v, rs), /earlier advances/);
});

test("no salary or no joining date on the record cannot be guessed", () => {
  assert.equal(advanceVerdict({ ...base, joined: "2020-01-01", monthlyPaise: null }).kind, "no_salary");
  assert.equal(advanceVerdict({ ...base, joined: null }).kind, "no_joining_date");
});

test("open statuses and the monthly recovery", () => {
  assert.ok(advanceOpen("Verified") && !advanceOpen("Paid") && !advanceOpen("Withdrawn"));
  assert.equal(monthlyRecovery(1500000, 4), 375000);
  assert.equal(monthlyRecovery(1000000, 3), 333400);
});

test("the desk's service bands are the tiers, in the canvas's words", () => {
  const b = tierBands(TIERS);
  assert.deepEqual(
    b.map((x) => [x.label, x.times, x.rule]),
    [
      ["Under 6 mo", 0, "No advance in the first 6 months"],
      ["6–12 mo", 1, "Up to 1 month’s gross"],
      ["12 mo +", 2, "Up to 2 months’ gross"],
    ],
  );
  assert.equal(bandIndex(3, b), 0);
  assert.equal(bandIndex(6, b), 1);
  assert.equal(bandIndex(40, b), 2);
  /* Tiers that start above nothing get a band for the first months. */
  assert.equal(tierBands([{ fromMonths: 3, times: 1 }])[0].label, "Under 3 mo");
});

test("the calculator: within, over, an old balance above the cap, and not eligible", () => {
  assert.equal(capCheck({ capPaise: 4000000, outstandingPaise: 2500000, amountPaise: 1500000 }).kind, "ok");
  const over = capCheck({ capPaise: 2000000, outstandingPaise: 2500000 - 1000000, amountPaise: 1500000 });
  assert.equal(over.kind, "over");
  assert.equal(over.kind === "over" ? over.overPaise : 0, 1000000);
  assert.equal(capCheck({ capPaise: 4000000, outstandingPaise: 4500000, amountPaise: 1 }).kind, "old_balance");
  assert.equal(capCheck({ capPaise: 0, outstandingPaise: 0, amountPaise: 1 }).kind, "not_eligible");
  assert.equal(monthsToClear(4000000, 250000), 16);
  assert.equal(monthsToClear(100, 0), null);
});

test("the EMI in force: the latest change, a pause until its month, then what was before", () => {
  const P = (id: string, fromMonth: string, emi: number, paused = false, untilMonth: string | null = null, at = 0): EmiPlan => ({ id, fromMonth, emiPaise: emi, paused, untilMonth, reason: "r", at });
  const plans = [P("a", "2026-06", 150000), P("p", "2026-09", 0, true, "2026-09"), P("b", "2026-10", 200000)];
  assert.equal(emiFor(plans, "2026-05"), null);
  assert.equal(emiFor(plans, "2026-07")?.emiPaise, 150000);
  assert.equal(emiFor(plans, "2026-09")?.paused, true);
  assert.equal(defaultDeduction(plans, "2026-09", 2900000), 0, "nothing while paused");
  assert.equal(defaultDeduction(plans, "2026-11", 2700000), 200000);
  assert.equal(defaultDeduction(plans, "2026-11", 50000), 50000, "never more than is owed");
  /* A pause that has ended gives way to the EMI before it. */
  assert.equal(emiFor([P("a", "2026-06", 150000), P("p", "2026-09", 0, true, "2026-09")], "2026-10")?.emiPaise, 150000);
  /* Without any EMI the salary recovers the whole balance, the rule before EMIs. */
  assert.equal(defaultDeduction([], "2026-11", 2700000), 2700000);
});

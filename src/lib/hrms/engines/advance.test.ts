import { test } from "node:test";
import assert from "node:assert/strict";
import { advanceOpen, advanceVerdict, capMultiple, monthlyRecovery, monthsOfService, verdictLine } from "./advance";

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

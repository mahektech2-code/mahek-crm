import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tourDayClock } from "./tour-days";
import { computeDay, type Policy, type PolicyRule } from "./expense-policy";

const at = (s: string) => new Date(`${s}:00+05:30`);
const trip = {
  startedAt: at("2026-12-23T19:30"),
  endedAt: at("2026-12-25T05:00"),
  endDate: "2026-12-26",
  now: at("2026-12-28T12:00"),
};

const ANY = { grade: null, cityClass: null };
const meal = (m: "breakfast" | "lunch" | "dinner", paise: number, from: number, to: number) =>
  [
    { ...ANY, kind: "meal_rate", meal: m, amountPaise: paise },
    {
      ...ANY,
      kind: "meal_entitlement",
      meal: m,
      windowFromMinutes: from * 60,
      windowToMinutes: to * 60,
      returnedAfterMinutes: null,
      minAwayMinutes: null,
      awayFromHometownOnly: true,
    },
  ] as PolicyRule[];
const policy: Policy = {
  id: "t",
  versionNo: 1,
  effectiveFrom: "2000-01-01",
  effectiveTo: null,
  rules: [...meal("breakfast", 10000, 7, 9), ...meal("lunch", 20000, 13, 14), ...meal("dinner", 25000, 20, 21)],
};

const paid = (day: string, over: Partial<typeof trip> = {}) => {
  const clock = tourDayClock({ ...trip, ...over, day });
  if (!clock) return 0;
  return computeDay(policy, ANY, {
    day,
    clock: { ...clock, arrivedAtDestinationMinutes: null },
    departedFromHometown: true,
    stayedInHotel: false,
    overnight: false,
    legs: [],
    lines: [],
  }).foodPaise;
};

describe("meals on a tour date come from the trip, not the punches", () => {
  it("dinner on the departure evening, everything between, nothing after a 5 am return", () => {
    assert.equal(paid("2026-12-22"), 0);
    assert.equal(paid("2026-12-23"), 25000);
    assert.equal(paid("2026-12-24"), 55000);
    assert.equal(paid("2026-12-25"), 0);
  });

  it("an open tour pays a meal only once its time has come", () => {
    const open = { endedAt: null as unknown as Date, now: at("2026-12-24T12:00") };
    assert.equal(paid("2026-12-24", open), 10000);
    assert.equal(paid("2026-12-25", open), 0);
  });

  it("an open tour stops at its approved last date", () => {
    const open = { endedAt: null as unknown as Date, endDate: "2026-12-24" };
    assert.equal(paid("2026-12-24", open), 55000);
    assert.equal(paid("2026-12-25", open), 0);
  });
});

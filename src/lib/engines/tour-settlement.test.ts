import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { tourDayClock } from "./tour-days";
import { computeDay, type DayFacts } from "./expense-policy";
import { STANDARD_POLICY } from "../expense-policy-standard";
import { duplicateStayRefusal, hotelRefusal, settlementRows, tourBalance, tourTimings, type TourMoney } from "./tour-settlement";

const TIMINGS = tourTimings({
  breakfastLeftBefore: "08:00",
  lunchLeftBefore: "13:00",
  dinnerLeftBefore: "19:00",
  breakfastBackAt: "08:00",
  lunchBackAt: "13:00",
  dinnerBackAfter: "22:30",
})!;

const at = (s: string) => new Date(`${s}:00+05:30`);
const SUBJECT = { grade: null, cityClass: null };

const facts = (day: string, departed: number, returned: number, more: Partial<DayFacts> = {}): DayFacts => ({
  day,
  clock: { departedMinutes: departed, returnedMinutes: returned, arrivedAtDestinationMinutes: null },
  departedFromHometown: true,
  stayedInHotel: false,
  overnight: false,
  legs: [],
  lines: [],
  tour: TIMINGS,
  ...more,
});

/** Food for a whole trip. 2027-01-04 is a Monday. */
function food(start: string, end: string): number {
  let total = 0;
  for (const day of ["2027-01-04", "2027-01-05", "2027-01-06"]) {
    const clock = tourDayClock({ day, startedAt: at(start), endedAt: at(end), endDate: end.slice(0, 10), now: at("2027-02-01T00:00") });
    if (!clock) continue;
    total += computeDay(STANDARD_POLICY, SUBJECT, facts(day, clock.departedMinutes, clock.returnedMinutes)).foodPaise;
  }
  return total / 100;
}

describe("tour food, the policy's own test table", () => {
  const table: [string, string, number][] = [
    ["2027-01-04T07:00", "2027-01-05T14:00", 700],
    ["2027-01-04T16:00", "2027-01-05T13:00", 450],
    ["2027-01-04T20:00", "2027-01-05T12:00", 100],
    ["2027-01-04T21:00", "2027-01-05T23:00", 450],
    ["2027-01-04T07:00", "2027-01-05T06:00", 450],
    ["2027-01-04T07:00", "2027-01-06T23:00", 1350],
    ["2027-01-04T16:00", "2027-01-06T21:00", 900],
  ];
  for (const [start, end, rupees] of table) {
    it(`${start} to ${end} is ₹${rupees}`, () => assert.equal(food(start, end), rupees));
  }
});

describe("the exact cut-off minutes", () => {
  const first = (hhmm: string) => food(`2027-01-04T${hhmm}`, "2027-01-05T00:01");
  it("leaving at the cut-off loses the meal; a minute before keeps it", () => {
    assert.equal(first("07:59"), 450);
    assert.equal(first("08:00"), 350);
    assert.equal(first("12:59"), 350);
    assert.equal(first("13:00"), 200);
    assert.equal(first("18:59"), 200);
    assert.equal(first("19:00"), 0);
  });
  const back = (hhmm: string) => food("2027-01-04T20:00", `2027-01-05T${hhmm}`);
  it("back at 8:00 and 13:00 earns; dinner needs AFTER 22:30", () => {
    assert.equal(back("07:59"), 0);
    assert.equal(back("08:00"), 100);
    assert.equal(back("12:59"), 100);
    assert.equal(back("13:00"), 250);
    assert.equal(back("22:30"), 250);
    assert.equal(back("22:31"), 450);
  });
});

describe("hotel and fresh-up on tour", () => {
  const line = (id: string, kind: "lodging" | "fresh_up", claimedPaise: number) => ({ id, kind, claimedPaise, hasProof: true, nights: kind === "lodging" ? 1 : undefined });
  const policy = (cap: number) => ({ ...STANDARD_POLICY, rules: STANDARD_POLICY.rules.map((r) => (r.kind === "fresh_up" ? { ...r, maxPaise: cap } : r)) });

  it("a hotel is what it cost up to the cap, even under a flat rate", () => {
    const c = computeDay(STANDARD_POLICY, SUBJECT, facts("2027-01-04", 0, 1440, { lines: [line("a", "lodging", 30_000)] }));
    assert.equal(c.lineEligiblePaise.a, 30_000);
    const over = computeDay(STANDARD_POLICY, SUBJECT, facts("2027-01-04", 0, 1440, { lines: [line("a", "lodging", 60_000)] }));
    assert.equal(over.lineEligiblePaise.a, 45_000);
  });

  it("fresh-up pays the actual up to each salesman's cap", () => {
    for (const [cap, actual, payable] of [[250, 200, 200], [350, 300, 300], [450, 500, 450]]) {
      const c = computeDay(policy(cap! * 100), SUBJECT, facts("2027-01-04", 0, 1440, { lines: [line("f", "fresh_up", actual! * 100)] }));
      assert.equal(c.lineEligiblePaise.f, payable! * 100);
      assert.equal(c.totalEligiblePaise, c.foodPaise + payable! * 100);
    }
  });

  it("no automatic dormitory money on a tour", () => {
    const day = facts("2027-01-04", 0, 1440, { overnight: true, clock: { departedMinutes: 0, returnedMinutes: 1440, arrivedAtDestinationMinutes: 420 } });
    assert.equal(computeDay(STANDARD_POLICY, SUBJECT, day).dormitoryPaise, 0);
    assert.equal(computeDay(STANDARD_POLICY, SUBJECT, { ...day, tour: null }).dormitoryPaise, 25_000);
  });

  it("only a hotel stay earns a hotel", () => {
    const night = (type: "hotel" | "train" | "bus" | "other", exceptionReason: string | null = null) => [{ night: "2027-01-04", type, exceptionReason }];
    assert.equal(hotelRefusal("2027-01-04", night("hotel")), null);
    assert.match(hotelRefusal("2027-01-04", night("train"))!, /train journey/);
    assert.match(hotelRefusal("2027-01-04", night("bus"))!, /bus journey/);
    assert.match(hotelRefusal("2027-01-04", night("other"))!, /exception/);
    assert.equal(hotelRefusal("2027-01-04", night("other", "Dealer's guest room, billed")), null);
    assert.match(hotelRefusal("2027-01-05", night("hotel"))!, /No night halt/);
  });

  it("blocks a second claim, and hotel beside fresh-up, on one date", () => {
    const hotel = { id: "h", kind: "lodging" as const, date: "2027-01-04", approved: true };
    assert.match(duplicateStayRefusal({ ...hotel, id: "x", approved: false }, [hotel])!, /already approved/);
    assert.match(duplicateStayRefusal({ id: "f", kind: "fresh_up", date: "2027-01-04", approved: false }, [hotel])!, /HR exception/);
    assert.equal(duplicateStayRefusal({ id: "f", kind: "fresh_up", date: "2027-01-05", approved: false }, [hotel]), null);
  });
});

describe("advance and settlement", () => {
  const tour = (tourId: string, from: string, expense: number, paid: number, claimApproved = true): TourMoney => ({
    tourId,
    from,
    claimApproved,
    expensePaise: expense * 100,
    paidPaise: paid * 100,
  });

  it("case A pays the difference, case B carries the excess", () => {
    assert.equal(tourBalance([tour("a", "2027-01-04", 6000, 5000)]).payablePaise, 100_000);
    const b = tourBalance([tour("b", "2027-01-04", 4000, 5000)]);
    assert.equal(b.payablePaise, 0);
    assert.equal(b.carryForwardPaise, 100_000);
  });

  it("the excess comes off the next tour", () => {
    const tours = [tour("b", "2027-01-04", 4000, 5000), tour("c", "2027-02-01", 3000, 0)];
    assert.equal(tourBalance(tours).payablePaise, 200_000);
    assert.deepEqual(settlementRows(tours).map((r) => [r.adjustedPaise, r.duePaise]), [[0, 0], [100_000, 200_000]]);
  });

  it("several advances on an unfinished tour stay outstanding and do not pay another", () => {
    const b = tourBalance([tour("a", "2027-01-04", 2000, 0), tour("d", "2027-02-01", 0, 3000, false)]);
    assert.equal(b.payablePaise, 200_000);
    assert.equal(b.outstandingAdvancePaise, 300_000);
  });

  it("a correction after payment shows in the next settlement", () => {
    /* Paid 6000, HR moves the return time and the tour is now worth 5800, or 6200. */
    assert.equal(tourBalance([tour("a", "2027-01-04", 5800, 6000)]).carryForwardPaise, 20_000);
    assert.equal(tourBalance([tour("a", "2027-01-04", 6200, 6000)]).payablePaise, 20_000);
    const later = [tour("a", "2027-01-04", 6200, 6000), tour("b", "2027-02-01", 1000, 1200)];
    assert.equal(tourBalance(later).payablePaise, 0);
    assert.equal(settlementRows(later).reduce((n, r) => n + r.duePaise, 0), 0);
  });
});

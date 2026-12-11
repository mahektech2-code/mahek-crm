import { test } from "node:test";
import assert from "node:assert/strict";
import {
  awayRuns,
  dayIsAway,
  nightsFor,
  policyAdvancePaise,
  runIsCovered,
  tourDayOf,
  tourRangeLabel,
  tourRoute,
  tourSpan,
} from "./tour-runs";

const plan = (date: string, ...cities: string[]) => ({ date, cities });

test("no hometown, no detection — every day would otherwise read as away", () => {
  assert.deepEqual(awayRuns([plan("2026-12-16", "Wardha"), plan("2026-12-17", "Amravati")], []), []);
  assert.deepEqual(awayRuns([plan("2026-12-16", "Wardha"), plan("2026-12-17", "Amravati")], [null, " "]), []);
});

test("two or more consecutive days away are one run, with its route and nights", () => {
  const runs = awayRuns(
    [
      plan("2026-12-14", "Kamptee"),
      plan("2026-12-15", "Nagpur"),
      plan("2026-12-16", "Wardha"),
      plan("2026-12-17", "Amravati"),
      plan("2026-12-18", "Amravati"),
      plan("2026-12-19", "Nagpur"),
    ],
    ["Nagpur"],
  );
  /* Kamptee is away but alone — a day trip, not a tour. */
  assert.equal(runs.length, 1);
  const [r] = runs;
  assert.equal(r.from, "2026-12-16");
  assert.equal(r.to, "2026-12-18");
  assert.deepEqual(r.days, ["2026-12-16", "2026-12-17", "2026-12-18"]);
  assert.deepEqual(r.route, ["Wardha", "Amravati"]);
  assert.deepEqual(r.nights, [
    { date: "2026-12-16", city: "Amravati" },
    { date: "2026-12-17", city: "Amravati" },
  ]);
});

test("a gap in the dates ends a run, and so does a day at home", () => {
  const runs = awayRuns(
    [
      plan("2026-12-16", "Wardha"),
      plan("2026-12-18", "Amravati"),
      plan("2026-12-19", "Akola"),
      plan("2026-12-20", "Akola", "nagpur "),
      plan("2026-12-21", "Yavatmal"),
    ],
    ["Nagpur"],
  );
  assert.deepEqual(
    runs.map((r) => [r.from, r.to]),
    [["2026-12-18", "2026-12-19"]],
  );
});

test("any of several hometowns is home, and spelling and addresses fold", () => {
  assert.equal(dayIsAway(["WARDHA"], ["Nagpur", "Wardha"]), false);
  assert.equal(dayIsAway(["06, LBS Marg, Nagpur, Maharashtra"], ["nagpur"]), false);
  assert.equal(dayIsAway([], ["Nagpur"]), false, "a day with no city is no evidence of travel");
  assert.equal(dayIsAway(["Amravati"], ["Nagpur"]), true);
});

test("the dates sort themselves — a run is calendar order, not input order", () => {
  const runs = awayRuns([plan("2026-12-31", "Pune"), plan("2027-01-01", "Pune"), plan("2026-12-30", "Pune")], ["Nagpur"]);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].from, "2026-12-30");
  assert.equal(runs[0].to, "2027-01-01");
});

test("the last night is home, not a night of the tour", () => {
  assert.deepEqual(nightsFor([plan("2026-12-16", "Wardha")]), []);
  assert.deepEqual(tourSpan("2026-12-16", "2026-12-18"), { days: 3, nights: 2 });
  assert.deepEqual(tourSpan("2026-12-16", "2026-12-16"), { days: 1, nights: 0 });
});

test("the policy advance is nights of hotel and days of meals, null where nothing is priced", () => {
  assert.equal(
    policyAdvancePaise({ days: 3, nights: 2 }, { hotelPerNightPaise: 150_000, dailyPaise: 35_000 }),
    2 * 150_000 + 3 * 35_000,
  );
  assert.equal(policyAdvancePaise({ days: 3, nights: 2 }, null), null);
  assert.equal(policyAdvancePaise({ days: 3, nights: 2 }, { hotelPerNightPaise: null, dailyPaise: null }), null);
});

test("a refused tour does not cover a run; a pending or approved one does", () => {
  const run = { from: "2026-12-16", to: "2026-12-18" };
  assert.equal(runIsCovered(run, [{ startDate: "2026-12-17", lastDay: "2026-12-20", state: "rejected" }]), false);
  assert.equal(runIsCovered(run, [{ startDate: "2026-12-17", lastDay: "2026-12-20", state: "pending" }]), true);
  assert.equal(runIsCovered(run, [{ startDate: "2026-12-19", lastDay: "2026-12-20", state: "approved" }]), false);
});

test("day n of m counts the planned length, and ends where he came home", () => {
  const tour = { startDate: "2026-12-16", endDate: "2026-12-18", lastDay: "2026-12-18" };
  assert.deepEqual(tourDayOf(tour, "2026-12-17"), { n: 2, of: 3 });
  assert.equal(tourDayOf(tour, "2026-12-19"), null);
  assert.equal(tourDayOf({ ...tour, lastDay: "2026-12-16" }, "2026-12-17"), null);
});

test("a tour's dates and route read the way the screens print them", () => {
  assert.equal(tourRangeLabel("2026-12-16", "2026-12-18"), "16–18 Dec");
  assert.equal(tourRangeLabel("2026-12-30", "2027-01-02"), "30 Dec – 2 Jan");
  assert.equal(tourRangeLabel("2026-12-16", "2026-12-16"), "16 Dec");
  assert.equal(tourRoute(["Wardha", " Amravati ", ""]), "Wardha → Amravati");
});

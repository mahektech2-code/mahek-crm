import { test } from "node:test";
import assert from "node:assert/strict";
import { clashesWith, needsTravelAmount, pastTourRefusal, tourDates } from "./tour-schedule";

const base = { from: "2026-12-14", to: "2026-12-16", leftAt: "07:30", backAt: "17:40", today: "2026-12-28", withinDays: 15 };

test("a past tour inside the window is allowed", () => {
  assert.equal(pastTourRefusal(base), null);
  assert.equal(pastTourRefusal({ ...base, from: "2026-12-12", to: "2026-12-13" }), null);
});

test("older than the window, not yet over, or back before leaving is refused", () => {
  assert.match(pastTourRefusal({ ...base, from: "2026-12-10", to: "2026-12-12" })!, /up to 15 days/);
  assert.match(pastTourRefusal({ ...base, to: "2026-12-28" })!, /before today/);
  assert.match(pastTourRefusal({ ...base, to: base.from, leftAt: "10:00", backAt: "09:00" })!, /before he left/);
  assert.match(pastTourRefusal({ ...base, leftAt: "" })!, /time/);
});

test("only dates that touch the tour are a clash", () => {
  const items = [
    { from: "2026-12-16", to: "2026-12-20", label: "leave" },
    { from: "2026-12-17", to: "2026-12-17", label: "holiday" },
  ];
  assert.deepEqual(clashesWith("2026-12-14", "2026-12-16", items), ["leave"]);
  assert.deepEqual(clashesWith("2026-12-10", "2026-12-15", items), []);
});

test("dates and travel amounts", () => {
  assert.deepEqual(tourDates("2026-12-30", "2027-01-01"), ["2026-12-30", "2026-12-31", "2027-01-01"]);
  assert.equal(needsTravelAmount("own_bike"), true);
  assert.equal(needsTravelAmount("company_vehicle"), false);
});

test("a year that is still being typed gives no dates rather than throwing", () => {
  assert.deepEqual(tourDates("0002-12-21", "2026-12-22"), []);
  assert.deepEqual(tourDates("2026-12-21", "0202-12-22"), []);
  assert.deepEqual(tourDates("", "2026-12-22"), []);
});

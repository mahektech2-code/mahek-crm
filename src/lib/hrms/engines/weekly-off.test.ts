import { test } from "node:test";
import assert from "node:assert/strict";
import { weeklyOffDates, weeklyOffOn, withWeeklyOff, worksOn } from "./weekly-off";

/* 2027-01-01 is a Friday. */
const satSun = [{ from: "2027-01-01", days: ["Saturday", "Sunday"] }];

test("nothing set leaves the working hours in charge", () => {
  assert.equal(weeklyOffOn(null, "2027-01-03"), null);
  assert.equal(worksOn(null, "2027-01-03", true, false), false);
  assert.equal(worksOn(null, "2027-01-03", false, false), true);
});

test("the weekly off decides, whatever the working hours cover", () => {
  assert.equal(worksOn(satSun, "2027-01-02", true, true), false);
  assert.equal(worksOn([{ from: "2027-01-01", days: ["Thursday"] }], "2027-01-03", true, false), true);
});

test("a change applies from its date and not before", () => {
  const next = withWeeklyOff(satSun, "2027-02-01", ["Friday", "Thursday"]);
  assert.deepEqual(weeklyOffOn(next, "2027-01-31"), ["Saturday", "Sunday"]);
  assert.deepEqual(weeklyOffOn(next, "2027-02-01"), ["Thursday", "Friday"]);
});

test("saving the same days again adds no entry", () => {
  assert.equal(withWeeklyOff(satSun, "2027-03-01", ["Sunday", "Saturday"]).length, 1);
});

test("the dates of a month", () => {
  assert.equal(weeklyOffDates(satSun, "2027-01-01", "2027-01-31").length, 10);
  assert.deepEqual(weeklyOffDates(satSun, "2026-12-01", "2027-01-03"), ["2027-01-02", "2027-01-03"]);
});

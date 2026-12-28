import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { dayFigures, type AttendanceCfg } from "./engines/attendance";
import { gracePreviewLines, graceSpan, typedMinutes, type GraceDay } from "./grace";

const cfg: AttendanceCfg = { graceMinutes: 0, fullDayPercent: 90, qrGraceMinutes: 0, qrFullDayPercent: 90, presentMin: 330, halfMin: 300 };
const day = (graceMin: number, extra: Partial<Parameters<typeof dayFigures>[0]> = {}) =>
  dayFigures({ date: "2026-12-26", checkIn: "09:00", checkOut: "13:00", stoppageMin: 0, officialIn: null, officialOut: null, targetMin: 480, method: "geo", graceMin, ...extra }, cfg, "2026-12-28");

describe("grace time", () => {
  test("is counted with the worked time when the day is judged", () => {
    assert.equal(day(0).workDay, "Absent");
    assert.equal(day(59).workDay, "Absent");
    assert.equal(day(60).workDay, "Half Day");
    assert.equal(day(90).workDay, "Full Day");
    assert.equal(day(120).workDay, "Full Day");
  });

  test("changes the verdict and nothing else", () => {
    const f = day(120);
    assert.equal(f.workedMin, 240);
    assert.equal(f.durationMin, 240);
    assert.equal(f.pct, 50);
    assert.equal(f.differenceMin, 240);
  });

  test("does nothing before check-out, or on a day off", () => {
    assert.equal(day(120, { checkOut: null }).workDay, "");
    assert.equal(day(120, { offDay: "holiday" }).workDay, "Extra");
  });

  test("the typed hours and minutes add up, and only whole ones are taken", () => {
    assert.equal(typedMinutes("2", "35"), 155);
    assert.equal(typedMinutes("", "90"), 90);
    assert.equal(typedMinutes("", ""), 0);
    assert.equal(typedMinutes("1.5", ""), null);
    assert.equal(typedMinutes("-1", "0"), null);
    assert.equal(graceSpan(45), "45m");
    assert.equal(graceSpan(120), "2h");
    assert.equal(graceSpan(150), "2h 30m");
  });

  test("the preview says what one day becomes, and how many of several change", () => {
    const d: GraceDay = { workedMin: 240, graceMin: 0, presentMin: 330, halfMin: 300 };
    assert.deepEqual(gracePreviewLines({ kind: "grace", days: { a: d }, ids: ["a"] }, 120), ["Absent → Full Day", "Worked 4h + grace 2h = counted 6h"]);
    const full: GraceDay = { ...d, workedMin: 400 };
    assert.deepEqual(gracePreviewLines({ kind: "grace", days: { a: d, b: full }, ids: ["a", "b", "gone"] }, 60), ["1 of 2 days change", "After this: 1 Full Day, 1 Half Day, 0 Absent"]);
    assert.deepEqual(gracePreviewLines({ kind: "grace", days: { a: d }, ids: ["a"] }, 0), []);
  });
});

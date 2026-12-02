import { test } from "node:test";
import assert from "node:assert/strict";
import { clockText, insideWindow, parseClock, readWindow } from "./window";

test("clock times read as minutes; nonsense reads as nothing", () => {
  assert.equal(parseClock("10:00"), 600);
  assert.equal(parseClock(" 9:30 "), 570);
  assert.equal(parseClock("17.30"), 1050);
  assert.equal(parseClock("24:00"), null);
  assert.equal(parseClock("10"), null);
  assert.equal(parseClock(""), null);
  assert.equal(clockText(1050), "17:30");
});

test("the office window: 10am to 5:30pm, both ends included", () => {
  const w = readWindow("10:00", "17:30");
  assert.equal(insideWindow(9 * 60 + 59, w), false);
  assert.equal(insideWindow(10 * 60, w), true);
  assert.equal(insideWindow(17 * 60 + 7, w), true); // the cycle's last run of the day
  assert.equal(insideWindow(17 * 60 + 30, w), true);
  assert.equal(insideWindow(17 * 60 + 37, w), false);
  assert.equal(insideWindow(2 * 60, w), false);
});

test("a setting that makes no window means read every time, never read never", () => {
  assert.equal(readWindow("", "17:30"), null);
  assert.equal(readWindow("10:00", "nonsense"), null);
  assert.equal(readWindow("18:00", "10:00"), null);
  assert.equal(insideWindow(3 * 60, null), true);
});

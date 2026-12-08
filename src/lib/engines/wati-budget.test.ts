import test from "node:test";
import assert from "node:assert/strict";
import {
  admit,
  crossedThresholds,
  laneOf,
  parsePercents,
  pauseAfter429,
  runOutDay,
  waitBeforeCall,
} from "./wati-budget";

const CFG = { monthlyQuota: 10_000, backgroundMonthlyCap: 1_000, backgroundStopPercent: 80 };

test("a send or a sign-in code is never refused by us, even past the quota", () => {
  assert.deepEqual(admit("otp", { total: 12_000, background: 5_000 }, CFG), { ok: true });
  assert.deepEqual(admit("send", { total: 9_999, background: 1_000 }, CFG), { ok: true });
  assert.deepEqual(admit("chat", { total: 9_999, background: 1_000 }, CFG), { ok: true });
});

test("background stops at its own cap", () => {
  assert.equal(admit("ticks", { total: 2_000, background: 999 }, CFG).ok, true);
  assert.equal(admit("ticks", { total: 2_000, background: 1_000 }, CFG).ok, false);
  assert.equal(admit("backfill", { total: 2_000, background: 1_000 }, CFG).ok, false);
});

test("background stops early once the month is past its share, to keep the rest for sends", () => {
  assert.equal(admit("ticks", { total: 7_999, background: 10 }, CFG).ok, true);
  assert.equal(admit("ticks", { total: 8_000, background: 10 }, CFG).ok, false);
});

test("sends and codes share the send lane; everything else reads", () => {
  assert.equal(laneOf("send"), "send");
  assert.equal(laneOf("otp"), "send");
  assert.equal(laneOf("ticks"), "read");
  assert.equal(laneOf("chat"), "read");
});

test("room in the ten-second window means no wait", () => {
  assert.equal(waitBeforeCall({ now: 100_000, recent: [95_000, 96_000], perTenSeconds: 10, pausedUntil: 0 }), 0);
});

test("a full window waits for its oldest call to fall out", () => {
  const recent = Array.from({ length: 10 }, (_, i) => 91_000 + i * 100);
  assert.equal(waitBeforeCall({ now: 100_000, recent, perTenSeconds: 10, pausedUntil: 0 }), 1_000);
  /* Calls older than the window do not count. */
  assert.equal(waitBeforeCall({ now: 200_000, recent, perTenSeconds: 10, pausedUntil: 0 }), 0);
});

test("a pause after a 429 outlasts a free window", () => {
  assert.equal(waitBeforeCall({ now: 100_000, recent: [], perTenSeconds: 10, pausedUntil: 107_000 }), 7_000);
});

test("Retry-After is read in seconds or as a date, capped at five minutes", () => {
  assert.equal(pauseAfter429("3", 1_000), 4_000);
  assert.equal(pauseAfter429(null, 1_000), 11_000);
  assert.equal(pauseAfter429("9999", 0), 300_000);
  const now = Date.parse("2026-12-08T10:00:00Z");
  assert.equal(pauseAfter429("Tue, 08 Dec 2026 10:00:30 GMT", now), now + 30_000);
  assert.equal(pauseAfter429("soon", 0), 10_000);
});

test("alert thresholds are read from the setting and crossed in order", () => {
  assert.deepEqual(parsePercents("75, 50,90,abc,0,150,50"), [50, 75, 90]);
  assert.deepEqual(crossedThresholds(7_825, 10_000, [50, 75, 90]), [50, 75]);
  assert.deepEqual(crossedThresholds(100, 10_000, [50, 75, 90]), []);
  assert.deepEqual(crossedThresholds(5, 0, [50]), []);
});

test("the run-out day follows the month's pace", () => {
  /* December 2026: 7,825 calls in 8 days runs out on the 11th. */
  assert.equal(runOutDay({ total: 7_825, quota: 10_000, dayOfMonth: 8, daysInMonth: 31 }), 11);
  /* 1,000 in 8 days does not run out this month. */
  assert.equal(runOutDay({ total: 1_000, quota: 10_000, dayOfMonth: 8, daysInMonth: 31 }), null);
  /* Already out is today. */
  assert.equal(runOutDay({ total: 10_400, quota: 10_000, dayOfMonth: 17, daysInMonth: 30 }), 17);
  assert.equal(runOutDay({ total: 0, quota: 10_000, dayOfMonth: 3, daysInMonth: 31 }), null);
});

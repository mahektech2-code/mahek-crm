import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanRating, ratingState, tellsAsLow, type RatingPolicy, type StoredRating } from "./order-rating";

const policy: RatingPolicy = { enabled: true, windowDays: 30, editHours: 24, lowStars: 3 };
const now = new Date("2026-12-20T10:00:00+05:30");
const base = { policy, view: "full" as const, wholly: true, deliveredDay: "2026-12-18", today: "2026-12-20", existing: null, now };
const rated = (hoursAgo: number): StoredRating => ({ stars: 4, reasons: [], comment: null, createdAt: new Date(now.getTime() - hoursAgo * 3600_000) });

test("a delivered order may be rated by the billing party", () => {
  assert.equal(ratingState(base)?.mode, "new");
});

test("no card on the delivery party's view, before the whole order is delivered, or switched off", () => {
  assert.equal(ratingState({ ...base, view: "delivery" }), null);
  assert.equal(ratingState({ ...base, wholly: false }), null);
  assert.equal(ratingState({ ...base, deliveredDay: null }), null);
  assert.equal(ratingState({ ...base, policy: { ...policy, enabled: false } }), null);
});

test("the window closes after the thirtieth day", () => {
  assert.equal(ratingState({ ...base, today: "2027-01-17" })?.mode, "new");
  assert.equal(ratingState({ ...base, today: "2027-01-18" }), null);
});

test("a rating is editable for 24 hours, then read only", () => {
  assert.equal(ratingState({ ...base, existing: rated(23) })?.mode, "edit");
  assert.equal(ratingState({ ...base, existing: rated(24) })?.mode, "read");
});

test("a submission is cleaned: whole stars, known reasons, none on a good rating, a capped comment", () => {
  assert.ok("error" in cleanRating({ stars: 0 }, 3));
  assert.ok("error" in cleanRating({ stars: 6 }, 3));
  assert.ok("error" in cleanRating({ stars: 2.5 }, 3));
  assert.deepEqual(cleanRating({ stars: 2, reasons: ["late", "late", "drop table"], comment: "  leaking " }, 3), { stars: 2, reasons: ["late"], comment: "leaking" });
  assert.deepEqual(cleanRating({ stars: 5, reasons: ["late"], comment: "   " }, 3), { stars: 5, reasons: [], comment: null });
  const long = cleanRating({ stars: 5, comment: "x".repeat(900) }, 3);
  assert.ok(!("error" in long));
  assert.equal(long.comment?.length, 500);
});

test("a low rating is told once", () => {
  assert.equal(tellsAsLow(3, null, 3), true);
  assert.equal(tellsAsLow(2, 5, 3), true);
  assert.equal(tellsAsLow(1, 2, 3), false);
  assert.equal(tellsAsLow(4, null, 3), false);
});

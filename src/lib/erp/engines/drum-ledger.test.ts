import { test } from "node:test";
import assert from "node:assert/strict";
import { emptiedDrums, emptiedSince, nakedShortfall, reclaimed, returnSplit, supplierBalance, tareEstimate } from "./drum-ledger";

const lot = { lotQty: 2000, drums: 10 };

test("a drum is empty once its whole share is used, never part-way", () => {
  assert.equal(emptiedDrums({ ...lot, consumed: 0 }), 0);
  assert.equal(emptiedDrums({ ...lot, consumed: 199.999 }), 0);
  assert.equal(emptiedDrums({ ...lot, consumed: 600 }), 3);
  assert.equal(emptiedDrums({ ...lot, consumed: 1000 }), 5);
  assert.equal(emptiedDrums({ ...lot, consumed: 5000 }), 10);
});

test("uneven shares never lose the last drum or invent one", () => {
  assert.equal(emptiedDrums({ lotQty: 1000, drums: 3, consumed: 1000 }), 3);
  assert.equal(emptiedDrums({ lotQty: 1000, drums: 3, consumed: 666 }), 1);
  assert.equal(emptiedDrums({ lotQty: 0, drums: 3, consumed: 10 }), 0);
  assert.equal(emptiedDrums({ lotQty: 100, drums: 0, consumed: 10 }), 0);
});

test("only drums emptied after the count day are added", () => {
  assert.equal(emptiedSince({ ...lot, consumedAtCount: 600, consumed: 1000 }), 2);
  assert.equal(emptiedSince({ ...lot, consumedAtCount: 600, consumed: 500 }), 0);
});

test("a return takes the supplier's empties first, then Mahek's", () => {
  assert.deepEqual(returnSplit(150, 100, 60), { ok: true, fromSupplier: 100, fromMahek: 50 });
  assert.deepEqual(returnSplit(25, 100, 0), { ok: true, fromSupplier: 25, fromMahek: 0 });
  assert.equal(returnSplit(150, 100, 49).ok, false);
  assert.equal(returnSplit(0, 100, 10).ok, false);
});

test("an excess return sits against the next receipt, and the lent drums come back", () => {
  assert.equal(supplierBalance(100, 150), -50);
  assert.equal(supplierBalance(180, 150), 30);
  assert.equal(reclaimed(80, 50), 50);
  assert.equal(reclaimed(20, 50), 20);
  assert.equal(reclaimed(20, 0), 0);
});

test("a Naked line short of empties is refused in the business's words", () => {
  assert.equal(nakedShortfall("Plastic Drum", 100, 100), null);
  assert.equal(nakedShortfall("Plastic Drum", 50, 100), "Insufficient Empty Plastic Drum Stock. Available: 50, Required: 100. GRN cannot be saved.");
});

test("tare difference: unknown with nothing weighed, else stretched over the lot", () => {
  assert.equal(tareEstimate(9, [], 10).confidence, "Unknown");
  assert.equal(tareEstimate(9, [], 10).differenceKg, null);
  assert.deepEqual(tareEstimate(9, [10, 10, 10, 10], 10), { averageKg: 10, differenceKg: 10, coveragePct: 40, confidence: "Estimated" });
  assert.equal(tareEstimate(9, [8, 8], 10).confidence, "Low Confidence");
  assert.equal(tareEstimate(9, [8, 8], 10).differenceKg, -10);
  assert.equal(tareEstimate(9, [9], 1).confidence, "Fully Measured");
});

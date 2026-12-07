import { test } from "node:test";
import assert from "node:assert/strict";
import { tallyStanding } from "./billed-today";

const at = Date.parse("2026-12-07T05:30:00Z"); // 11:00 IST
const base = { confirmedAtMs: at, nowMs: at + 30 * 60_000, lastReadAtMs: at + 10 * 60_000, seenWithinMinutes: 120, voucherPaise: null as number | null, billPaise: 8644200, tolerancePaise: 100 };

test("found under its number: same total is seen, another total says by how much", () => {
  assert.deepEqual(tallyStanding({ ...base, voucherPaise: 8644200 }), { state: "seen" });
  assert.deepEqual(tallyStanding({ ...base, voucherPaise: 8644250 }), { state: "seen" });
  assert.deepEqual(tallyStanding({ ...base, voucherPaise: 8874200 }), { state: "differs", tallyPaise: 8874200, diffPaise: 230000 });
});

test("not found: waiting until the setting's time has passed AND a read has happened since", () => {
  assert.deepEqual(tallyStanding(base), { state: "waiting", readSince: true });
  const late = { ...base, nowMs: at + 150 * 60_000, lastReadAtMs: at + 140 * 60_000 };
  assert.deepEqual(tallyStanding(late), { state: "missing", minutes: 150 });
  /* Tally off since before it was confirmed: not the bill's fault, however long. */
  assert.deepEqual(tallyStanding({ ...late, lastReadAtMs: at - 60_000 }), { state: "waiting", readSince: false });
  assert.deepEqual(tallyStanding({ ...late, lastReadAtMs: null }), { state: "waiting", readSince: false });
});

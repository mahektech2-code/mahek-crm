/**
 * A mixing material poured from more than one drum: what the sheet still asks
 * for, where "Add another drum" goes, and that Next waits for the sheet.
 *
 *   npm run test
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { addRmDrum, mixMade, removeRmDrum, rmPlan, rmTotals, stepCheck } from "./rules";
import type { Draft, FactoryData, Task } from "./types";

const db = {
  rm: { tol: { n: "Toluene" }, mek: { n: "MEK" } },
  lots: {
    T1: { code: "T1", type: "rm", item: "tol", avail: 73 },
    T2: { code: "T2", type: "rm", item: "tol", avail: 500 },
    M1: { code: "M1", type: "rm", item: "mek", avail: 500 },
  },
} as unknown as FactoryData;
const t = { proc: "mixing" } as Task;
const draft = (rm: Draft["rm"]): Draft => ({ team: { owner: null, op: null, helpers: [], ver: null }, down: false, downR: null, downMin: null, batches: 2, rm });

test("a drum short of the sheet asks for another drum, and Next waits", () => {
  const d = draft([{ item: "tol", per: 50, lot: "T1", qty: 73 }, { item: "mek", per: 25, lot: "M1", qty: 50 }]);
  assert.deepEqual(rmTotals(d), [{ item: "tol", need: 100, poured: 73 }, { item: "mek", need: 50, poured: 50 }]);
  assert.equal(stepCheck(db, t, d, "materials"), "Toluene: 27 L more needed — add another drum");
  const p = rmPlan(d, 0);
  assert.deepEqual([p.need, p.rest, p.poured, p.last], [100, 100, 73, true]);
});

test("the second drum goes after the first, owes the rest, and the sheet then matches", () => {
  const d = draft([{ item: "tol", per: 50, lot: "T1", qty: 73 }, { item: "mek", per: 25, lot: "M1", qty: 50 }]);
  d.rm = addRmDrum(d.rm!, 0);
  assert.deepEqual(d.rm.map((r) => r.item + (r.extra ? "+" : "")), ["tol", "tol+", "mek"]);
  assert.equal(rmPlan(d, 1).rest, 27);
  assert.equal(rmPlan(d, 0).last, false);
  assert.equal(stepCheck(db, t, d, "materials"), "Scan the next Toluene drum, or remove it");
  d.rm[1] = { ...d.rm[1], lot: "T2", qty: 27 };
  assert.equal(stepCheck(db, t, d, "materials"), "");
  assert.equal(mixMade(d), 150, "what was made is what was poured");
});

test("more than the sheet is refused too, and only an added drum comes off", () => {
  const d = draft([{ item: "tol", per: 50, lot: "T1", qty: 73 }, { item: "tol", per: 50, lot: "T2", qty: 40, extra: true }, { item: "mek", per: 25, lot: "M1", qty: 50 }]);
  assert.equal(stepCheck(db, t, d, "materials"), "Toluene: 13 L more than the sheet — type less");
  assert.equal(removeRmDrum(d.rm!, 0).length, 3, "the sheet's own line stays");
  assert.equal(removeRmDrum(d.rm!, 1).length, 2);
});

test("the materials page also asks whether the machine stopped", () => {
  const d = draft([{ item: "tol", per: 50, lot: "T2", qty: 100 }, { item: "mek", per: 25, lot: "M1", qty: 50 }]);
  d.down = null;
  assert.equal(stepCheck(db, t, d, "materials"), "Did the machine stop? Choose Yes or No");
});

test("a formulation with no recipe rows expects nothing, and the difference is never Infinity% (S5)", async () => {
  const { mixDeviation } = await import("./rules");
  const none = { ...db, sfg: { nc: { short: "NC", batch: 0, tol: 5, recipe: [] } } } as unknown as FactoryData;
  const mix = { proc: "mixing", item: "nc" } as Task;
  const made = mixDeviation(none, mix, { ...draft([]), batches: 1, out: 40 });
  assert.ok(Number.isFinite(made.dev), `dev is a number: ${made.dev}`);
  assert.deepEqual(made, { exp: 0, dev: 0, over: true }, "made against nothing expected goes to the supervisor");
  assert.deepEqual(mixDeviation(none, mix, { ...draft([]), batches: 1 }), { exp: 0, dev: 0, over: false }, "nothing made yet is nothing to flag");
  /* An ordinary batch is unchanged. */
  const some = { ...db, sfg: { nc: { short: "NC", batch: 100, tol: 5, recipe: [] } } } as unknown as FactoryData;
  assert.deepEqual(mixDeviation(some, mix, { ...draft([]), batches: 1, out: 110 }), { exp: 100, dev: 10, over: true });
});

test("the batch count is whole batches from 1 to MIX_BATCH_MAX, on the step and on the server", async () => {
  const { clampBatches, mixBatchesProblem, stepBatches } = await import("./rules");
  const { MIX_BATCH_MAX, MIX_BATCH_MIN, MIX_BATCH_STEP } = await import("./types");
  assert.deepEqual([MIX_BATCH_MIN, MIX_BATCH_STEP, MIX_BATCH_MAX], [0.5, 0.25, 10], "half a batch to ten, in quarters");
  for (const ok of [0.5, 0.75, 1, 1.25, 1.5, 2.5, 9.75, 10, "1.5"]) assert.equal(mixBatchesProblem(ok), null, `takes ${String(ok)}`);
  assert.equal(mixBatchesProblem("4"), null, "an older page sends numbers as text");
  for (const bad of [0, 0.25, -1, 1.1, 1.3, 10.25, 11, Number.NaN, "x"]) assert.ok(mixBatchesProblem(bad), `refuses ${String(bad)}`);
  assert.deepEqual([clampBatches(0), clampBatches(11), clampBatches(null), clampBatches(1.3), clampBatches(1.4), clampBatches(2.5)], [0.5, 10, 1, 1.25, 1.5, 2.5], "typed counts snap to the nearest quarter");
  assert.deepEqual([stepBatches(1, 1), stepBatches(1, -1), stepBatches(0.5, -1), stepBatches(10, 1), stepBatches(null, 1)], [1.25, 0.75, 0.5, 10, 1.25], "− and + move a quarter, held to 0.5 – 10");
  const mix = { proc: "mixing", batches: 1 } as Task;
  assert.equal(stepCheck(db, mix, { ...draft([]), batches: 4 }, "identify"), "", "four batches go on");
  assert.equal(stepCheck(db, mix, { ...draft([]), batches: 1.5 }, "identify"), "", "one and a half goes on");
  assert.equal(stepCheck(db, mix, { ...draft([]), batches: 0 }, "identify"), "Choose 0.5 to " + MIX_BATCH_MAX + " batches, in steps of 0.25");
  assert.equal(stepCheck(db, { proc: "filling" } as Task, draft([]), "identify"), "", "only mixing counts batches");
});

test("raising the count in the job raises what each material needs", () => {
  const d = draft([{ item: "tol", per: 50, lot: "T2", qty: 100 }, { item: "mek", per: 25, lot: "M1", qty: 50 }]);
  assert.equal(stepCheck(db, t, d, "materials"), "", "two batches poured");
  d.batches = 4;
  assert.equal(stepCheck(db, t, d, "materials"), "Toluene: 100 L more needed — add another drum");
});

test("the yield check reads what was poured, now nobody types what was made", async () => {
  const { mixDeviation } = await import("./rules");
  const sheet = { ...db, sfg: { s: { short: "S", batch: 75, tol: 5, recipe: [["tol", 50], ["mek", 25]] } } } as unknown as FactoryData;
  const mix = { proc: "mixing", item: "s" } as Task;
  const onSheet = draft([{ item: "tol", per: 50, lot: "T2", qty: 100 }, { item: "mek", per: 25, lot: "M1", qty: 50 }]);
  assert.deepEqual(mixDeviation(sheet, mix, onSheet), { exp: 150, dev: 0, over: false });
  /* A material the sheet asks none of is not held to a figure on the step — the yield check is where it shows. */
  const extra = draft([...onSheet.rm!, { item: "mek", per: 0, lot: "M1", qty: 30 }]);
  assert.equal(mixDeviation(sheet, mix, extra).over, true);
});

test("a worker cancels only a job he started; a supervisor any in his departments; nobody a sent or loading job", async () => {
  const { mayCancelTask } = await import("./rules");
  const rakesh = { key: "u1", head: false, area: "mixing", areas: ["mixing", "filling"] };
  const mine = { proc: "mixing", status: "ready", by: "u1" } as const;
  assert.equal(mayCancelTask(rakesh, mine), true);
  assert.equal(mayCancelTask(rakesh, { ...mine, by: "boss" }), false, "given by a supervisor");
  assert.equal(mayCancelTask(rakesh, { ...mine, by: undefined }), false);
  assert.equal(mayCancelTask(rakesh, { ...mine, status: "held" }), false, "already sent");
  assert.equal(mayCancelTask(rakesh, { ...mine, status: "done" }), false);
  assert.equal(mayCancelTask({ ...rakesh, areas: ["filling"], area: "filling" }, mine), false, "no longer in mixing");
  const mixHead = { key: "h", head: true, area: "mixing", scopes: ["mixing" as const] };
  assert.equal(mayCancelTask(mixHead, { ...mine, by: "anyone" }), true);
  assert.equal(mayCancelTask(mixHead, { proc: "packing", status: "ready", by: "h" }), false, "not his department");
  assert.equal(mayCancelTask({ key: "p", head: true, area: "head", scopes: null }, { proc: "dispatch", status: "ready", by: "p" }), false, "loading follows the office's orders");
});

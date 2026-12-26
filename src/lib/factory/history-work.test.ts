import { test } from "node:test";
import assert from "node:assert/strict";
import { historyWork, type HistoryFacts, type HistoryRow, type HistorySave } from "./history-work";
import { firstTab, tabCount, tabTotal } from "./history-view";
import type { Draft } from "./types";

const at = (hm: string) => `2026-12-23T${hm}:00.000Z`;
const row = (hm: string, action: string, text: string, extra: Record<string, unknown> = {}, task: string | null = null): HistoryRow => ({ at: at(hm), action: "factory." + action, text, task, extra });
const draft = (d: Partial<Draft>): Draft => ({ team: { owner: null, op: null, helpers: [], ver: null }, down: false, downR: null, downMin: null, ...d });
const save = (d: Partial<Draft>, lot: string | null, rows: [string, string][] = []): HistorySave => ({ d: draft(d), lot, rows });

const facts = (rows: HistoryRow[], saves: [string, HistorySave][] = []): HistoryFacts => ({
  /* Written oldest first below; the query hands them over newest first. */
  rows: [...rows].reverse(),
  saves: new Map(saves),
  names: {
    sfg: new Map([["f1", "NC Thinner"]]),
    rm: new Map([["r1", "Toluene"]]),
    fg: new Map([["g1", "Nano Thinner"]]),
    box: new Map([["b1", { name: "Nano Thinner 1 L (12 Can/Box)", cpb: 12 }]]),
  },
  started: new Map([["T-1", at("05:00")]]),
  qc: new Map([["LOT-1", { status: "Approved", at: at("07:00") }]]),
  orders: new Map([[10, { transporter: "Mannath transport", city: "BOISAR" }]]),
});

test("a mixing job is one card with what went into it, and its start and approval fold into it", () => {
  const w = historyWork(facts(
    [
      row("05:00", "task.start", "Mixing batch started by Anil", {}, "T-1"),
      row("06:00", "mixing.save", "Saved mixing batch LOT-1 · 40 L", { key: "k1", item: "f1" }, "T-1"),
      row("07:00", "qc.approve", "SFG lot LOT-1 approved", { lot: "LOT-1" }),
    ],
    [["k1", save({ batches: 1, rm: [{ item: "r1", per: 40, lot: "RM-9", qty: 40 }] }, "LOT-1")]],
  ));
  assert.equal(w.made.length, 1);
  assert.deepEqual([w.made[0].name, w.made[0].qty, w.made[0].unit, w.made[0].lot, w.made[0].status], ["NC Thinner", 40, "L", "LOT-1", "Approved"]);
  assert.deepEqual(w.made[0].used, [{ name: "Toluene", lot: "RM-9", qty: "40 L" }]);
  assert.deepEqual(w.made[0].times.map((t) => t[0]), ["Started", "Saved", "Approved"]);
  assert.deepEqual(w.other, [], "nothing is left over");
});

test("filling and packing give their counts and the lots they came from", () => {
  const w = historyWork(facts(
    [row("08:00", "filling.save", "Saved filling", { key: "k2" }, "T-2"), row("09:00", "packing.save", "Saved packing", { key: "k3" }, "T-3")],
    [
      ["k2", save({ sku: "g1:1", sfg: "LOT-1", filled: 30, rej: 2, rejR: "Leaking" }, "FG-1")],
      ["k3", save({ box: "b1", boxes: 2, fg: [{ lot: "FG-1" }] }, "PB-1", [["Full batches ready", "1"]])],
    ],
  ));
  const [pack, fill] = w.made;
  assert.deepEqual([fill.name, fill.qty, fill.unit, fill.used], ["Nano Thinner 1 L", 28, "cans", [{ name: "Base liquid", lot: "LOT-1", qty: "30 L" }]]);
  assert.deepEqual([pack.qty, pack.unit, pack.lot], [2, "boxes", "FG-1"]);
  assert.ok(pack.facts.some(([k, v]) => k === "Cans used" && v === "24"));
  assert.equal(firstTab(w), "filling");
  assert.deepEqual(tabTotal(w, "filling"), ["Total filled", "28 cans"]);
  assert.equal(tabCount(w, "mixing"), 0);
});

test("boxes are counted per order; one taken off is not counted, and that is listed", () => {
  const w = historyWork(facts([
    row("10:00", "dispatch.box", "BX-1 with sticker DS-1 (order 10, 1 of 2) loaded on Mannath", { order: 10, sticker: "DS-1" }),
    /* An older line carries no box beside it: the code is the sentence's first word. */
    row("10:01", "dispatch.box", "BX-2 loaded for ORD-10 · allocate", { order: 10 }),
    row("10:02", "dispatch.box", "BX-3 loaded on Mannath", { order: 10, box: "BX-3" }),
    row("10:03", "dispatch.unbox", "BX-2 taken off Mannath"),
  ]));
  assert.equal(w.orders.length, 1);
  assert.deepEqual(w.orders[0].boxes.map((b) => [b.code, b.sticker]), [["BX-1", "DS-1"], ["BX-3", null]]);
  assert.equal(w.orders[0].transporter, "Mannath transport");
  assert.deepEqual(w.other.map((x) => x.text), ["BX-2 taken off Mannath"]);
  assert.deepEqual(tabTotal(w, "transport"), ["Boxes loaded", "2 boxes"]);
});

test("a line with no card is never dropped, and signing in is not work", () => {
  const w = historyWork(facts([
    row("04:00", "sign-in", "Signed in · PIN"),
    row("05:00", "task.start", "Mixing batch started by Anil", {}, "T-9"),
    row("06:00", "qc.approve", "SFG lot SOMEBODY approved", { lot: "SOMEBODY" }),
    row("06:30", "qc.reject", "SFG lot LOT-X rejected", { lot: "LOT-X" }),
    row("07:00", "stockCheck", "Toluene counted"),
    row("08:00", "mixing.save", "Saved mixing batch with nothing stored", { key: "missing" }, "T-9"),
  ]));
  assert.equal(w.made.length, 0);
  assert.deepEqual(w.other.map((x) => x.text), [
    "Saved mixing batch with nothing stored",
    "Toluene counted",
    "SFG lot LOT-X rejected",
    "SFG lot SOMEBODY approved",
    "Mixing batch started by Anil",
  ]);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { advanceRecovered, fnfTotals, settleBlockers, type FnfLine } from "./exit";

const L = (key: string, kind: FnfLine["kind"], rupees: number): FnfLine => ({ key, label: key, kind, paise: rupees * 100 });

test("net is payable less recovered; shown lines never come off it", () => {
  const t = fnfTotals([L("salary", "pay", 18000), L("leave", "pay", 6240), L("advance", "recover", 6000), L("notice", "shown", 3167), L("damage", "shown", 1500)]);
  assert.deepEqual(t, { payablePaise: 2424000, recoveredPaise: 600000, shownPaise: 466700, netPaise: 1824000, capped: false });
});

test("recoveries stop at what is payable: a leaver is never asked to pay in", () => {
  const lines = [L("salary", "pay", 5000), L("advance", "recover", 25000)];
  const t = fnfTotals(lines);
  assert.equal(t.netPaise, 0);
  assert.equal(t.capped, true);
  assert.equal(advanceRecovered(lines), 500000, "only what was there to recover is recorded against the advance");
});

test("settling waits for every clearance item, company things from the register, and a statement", () => {
  assert.deepEqual(settleBlockers({ clearance: {}, lines: null, assetsOut: 1 }), [
    "1 company thing is still with them",
    "id card returned",
    "work handed over",
    "no dues with accounts",
    "the statement is not prepared",
  ]);
  const done = { by: "u", at: "2026-12-16" };
  assert.deepEqual(settleBlockers({ clearance: { idCard: done, handover: done, accounts: done }, lines: [], assetsOut: 0 }), []);
});

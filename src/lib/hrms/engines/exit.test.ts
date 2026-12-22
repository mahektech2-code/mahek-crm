import { test } from "node:test";
import assert from "node:assert/strict";
import { advanceRecovered, damageLine, exitStage, fnfTotals, noticeServed, regularPayMonth, settleBlockers, undertakingLeft, unservedNoticePaise, type FnfLine } from "./exit";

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
    "attendance & leave final",
    "no dues with accounts",
    "the statement is not prepared",
  ]);
  const done = { by: "u", at: "2026-12-16" };
  assert.deepEqual(settleBlockers({ clearance: { idCard: done, handover: done, attendance: done, accounts: done }, lines: [], assetsOut: 0 }), []);
  /* Management approves between HR and accounts; an undecided damage holds it too. */
  assert.deepEqual(settleBlockers({ clearance: { idCard: done, handover: done, attendance: done, accounts: done }, lines: [damageLine(150000, undefined)], assetsOut: 0, approved: false }), [
    "the damage is not decided",
    "management has not approved the statement",
  ]);
});

test("damage is shown until decided; only a signed deduction comes off the net", () => {
  const pay = L("salary", "pay", 10000);
  assert.equal(fnfTotals([pay, damageLine(150000, undefined)]).netPaise, 1000000);
  assert.equal(fnfTotals([pay, damageLine(150000, "waive")]).netPaise, 1000000);
  assert.equal(fnfTotals([pay, damageLine(150000, "insurance")]).netPaise, 1000000);
  assert.equal(fnfTotals([pay, damageLine(150000, "deduct")]).netPaise, 850000);
});

test("notice served, what the unserved days come to, and the regular pay month", () => {
  assert.equal(noticeServed("2026-11-05", "2026-11-30"), 25);
  assert.deepEqual(unservedNoticePaise({ monthlyPaise: 1900000, daysInMonth: 30, noticeDays: 30, served: 25 }), { days: 5, paise: 316667 });
  assert.deepEqual(unservedNoticePaise({ monthlyPaise: 1900000, daysInMonth: 30, noticeDays: null, served: 25 }), { days: 0, paise: 0 });
  assert.equal(regularPayMonth("2026-11-30"), "2026-12");
  assert.equal(regularPayMonth("2026-12-31"), "2027-01");
});

test("an undertaking's balance, and where an exit stands", () => {
  assert.equal(undertakingLeft({ paise: 420000, dueOn: "2027-01-31", receipts: [{ on: "2027-01-05", paise: 100000, by: "u" }] }), 320000);
  assert.equal(undertakingLeft(null), 0);
  const base = { status: "Notice", today: "2026-12-16", noticeOn: "2026-12-03", lastDay: "2027-01-02", noticeDays: 30, prepared: false, approved: false, sentBack: false, acknowledged: false };
  assert.equal(exitStage(base).label, "serving notice, day 14 of 30");
  assert.equal(exitStage({ ...base, prepared: true }).label, "With Management");
  assert.equal(exitStage({ ...base, prepared: true, approved: true }).label, "With accounts");
  assert.equal(exitStage({ ...base, status: "Settled", acknowledged: true }).label, "Settled");
});

test("a leaver is not settled while an ERP cash advance is open, and the sentence names it", () => {
  const base = { clearance: {}, lines: null, assetsOut: 0 };
  assert.ok(!settleBlockers(base).some((b) => /ERP/.test(b)));
  const open = settleBlockers({ ...base, cashOpen: [{ label: "ADV-12", paise: 250000 }] });
  assert.ok(open.some((b) => /ERP cash advance ADV-12 is still open \(₹2500\.00 not yet accounted for\)/.test(b)), open.join(" | "));
});

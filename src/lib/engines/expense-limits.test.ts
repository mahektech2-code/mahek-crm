import { test } from "node:test";
import assert from "node:assert/strict";
import { addMonths, extraNeeded, limitIn, limitLedger, requestExtra, routeApproval, usageOf, type LimitRevision } from "./expense-limits";

const rev = (amountPaise: number | null, effectiveFrom: string, over: Partial<LimitRevision> = {}): LimitRevision => ({ amountPaise, carryForward: false, carryMonths: 1, effectiveFrom, setAt: 1, ...over });
const used = (o: Record<string, number>) => new Map(Object.entries(o));
const at = (l: ReturnType<typeof limitLedger>, m: string) => l.find((x) => x.month === m)!;

test("months add across a year", () => {
  assert.equal(addMonths("2026-11", 3), "2027-02");
  assert.equal(addMonths("2027-01", -1), "2026-12");
});

test("AC-25: an expense uses the month's allowance as soon as it is entered", () => {
  const l = limitLedger([rev(5_000_000, "2026-12")], used({ "2026-12": 1_000_000 }), "2026-12");
  assert.equal(at(l, "2026-12").availablePaise, 4_000_000);
});

test("AC-22: ₹4,000 left and ₹5,000 spent asks approval for ₹1,000 only", () => {
  assert.equal(extraNeeded(400_000, 500_000), 100_000);
  assert.equal(extraNeeded(-200_000, 500_000), 500_000, "already past: the whole of it");
  assert.equal(extraNeeded(600_000, 500_000), 0);
});

test("AC-28 / Example A: carry forward on — ₹3,000 unused makes next month ₹13,000", () => {
  const l = limitLedger([rev(1_000_000, "2026-11", { carryForward: true })], used({ "2026-11": 700_000 }), "2026-12");
  assert.equal(at(l, "2026-11").carriedOutPaise, 300_000);
  assert.equal(at(l, "2026-12").effectivePaise, 1_300_000);
});

test("AC-29: carry forward off carries nothing; a carried amount past its months expires", () => {
  assert.equal(at(limitLedger([rev(1_000_000, "2026-11")], used({ "2026-11": 700_000 }), "2026-12"), "2026-12").effectivePaise, 1_000_000);
  const l = limitLedger([rev(1_000_000, "2026-10", { carryForward: true, carryMonths: 1 })], used({ "2026-10": 700_000, "2026-11": 1_300_000 }), "2026-12");
  assert.equal(at(l, "2026-11").effectivePaise, 1_300_000);
  /* Nov used exactly the ₹3,000 lot and its own ₹10,000: nothing to carry into Dec. */
  assert.equal(at(l, "2026-12").effectivePaise, 1_000_000);
  const idle = limitLedger([rev(1_000_000, "2026-10", { carryForward: true, carryMonths: 1 })], used({ "2026-10": 700_000 }), "2026-12");
  assert.equal(at(idle, "2026-12").expiredPaise, 300_000, "October's ₹3,000 was good for November only");
  assert.equal(at(idle, "2026-12").carryInPaise, 1_000_000, "November's own unused ₹10,000 is still good");
  const extended = limitLedger([rev(1_000_000, "2026-10", { carryForward: true, carryMonths: 1 })], used({ "2026-10": 700_000 }), "2026-12", new Map([["2026-10", "2026-12"]]));
  assert.equal(at(extended, "2026-12").carryInPaise, 1_300_000, "an Admin's extension keeps it");
});

test("AC-30 / Example B: the old ₹5,000 goes first, then the new month's", () => {
  const l = limitLedger([rev(1_000_000, "2026-11", { carryForward: true, carryMonths: 3 })], used({ "2026-11": 500_000, "2026-12": 700_000 }), "2026-12");
  const dec = at(l, "2026-12");
  assert.equal(dec.effectivePaise, 1_500_000);
  assert.equal(dec.availablePaise, 800_000);
  assert.deepEqual(dec.lots.map((x) => [x.from, x.leftPaise]), [["2026-12", 800_000]], "November's lot is used up, December's ₹8,000 carries on");
});

test("AC-31 / Example C: an approved ₹3,000 over takes ₹3,000 off next month, and is not counted as next month's spending", () => {
  const l = limitLedger([rev(1_000_000, "2026-11", { carryForward: true, carryMonths: 3 })], used({ "2026-11": 500_000, "2026-12": 1_800_000 }), "2027-01");
  assert.equal(at(l, "2026-12").deficitOutPaise, 300_000);
  const jan = at(l, "2027-01");
  assert.deepEqual([jan.effectivePaise, jan.usedPaise], [700_000, 0]);
});

test("AC-32 / Example D: a ₹12,000 deficit against a ₹10,000 month leaves ₹2,000 for the next", () => {
  const l = limitLedger([rev(1_000_000, "2026-11")], used({ "2026-11": 2_200_000 }), "2027-01");
  assert.equal(at(l, "2026-12").effectivePaise, -200_000);
  assert.equal(at(l, "2026-12").deficitOutPaise, 200_000);
  assert.equal(at(l, "2027-01").effectivePaise, 800_000);
});

test("AC-33: a revision mid-month applies to that month, and the history stays", () => {
  const revs = [rev(1_000_000, "2026-11"), rev(1_500_000, "2026-12", { setAt: 2 })];
  assert.equal(limitIn(revs, "2026-11")!.amountPaise, 1_000_000);
  assert.equal(limitIn(revs, "2026-12")!.amountPaise, 1_500_000);
  assert.equal(limitIn([...revs, rev(1_200_000, "2026-12", { setAt: 3 })], "2026-12")!.amountPaise, 1_200_000, "set twice in one month: the later");
  assert.equal(limitIn(revs, "2026-10"), null);
});

test("no limit is not a limit of zero, and a month with none carries nothing", () => {
  const l = limitLedger([rev(1_000_000, "2026-10", { carryForward: true, carryMonths: 6 }), rev(null, "2026-11", { setAt: 2 }), rev(1_000_000, "2026-12", { setAt: 3 })], used({ "2026-10": 100_000, "2026-11": 9_000_000 }), "2026-12");
  assert.equal(at(l, "2026-11").limited, false);
  assert.equal(at(l, "2026-12").effectivePaise, 1_000_000);
  assert.equal(at(limitLedger([rev(0, "2026-12")], used({}), "2026-12"), "2026-12").availablePaise, 0, "zero is a limit");
});

test("AC-26 / AC-27: a claim counts at what was accepted; cancelled counts nothing", () => {
  assert.equal(usageOf({ status: "submitted", paidBy: "employee", amountPaise: 1_000_000, acceptedPaise: 800_000 }), 800_000);
  assert.equal(usageOf({ status: "submitted", paidBy: "employee", amountPaise: 1_000_000, acceptedPaise: null }), 1_000_000);
  assert.equal(usageOf({ status: "cancelled", paidBy: "bank", amountPaise: 1_000_000, acceptedPaise: null }), 0);
});

test("AC-23: past both a category and the department's limit, one request for the larger extra", () => {
  assert.equal(requestExtra([{ scope: "a", limitPaise: 0, usedPaise: 0, availablePaise: 0, extraPaise: 100_000 }, { scope: "b", limitPaise: 0, usedPaise: 0, availablePaise: 0, extraPaise: 250_000 }]), 250_000);
});

test("approvals go up the org chart, and nobody approves their own", () => {
  const base = { requesterId: "u1", adminApproverIds: ["acc", "adm"], extraPaise: 100_000, managerCapPaise: 0 };
  assert.deepEqual(routeApproval({ ...base, managerId: "m1" }), { route: "manager", approverIds: ["m1"], why: "Their manager on the org chart." });
  assert.equal(routeApproval({ ...base, managerId: null }).route, "admin", "nobody above: Admin");
  assert.deepEqual(routeApproval({ ...base, managerId: "adm" }).approverIds, ["acc", "adm"], "reports straight to Admin: either one");
  assert.equal(routeApproval({ ...base, managerId: "m1", managerCapPaise: 50_000 }).route, "admin", "more than the manager may approve");
  assert.deepEqual(routeApproval({ ...base, requesterId: "acc", managerId: null }).approverIds, ["adm"], "never their own");
});

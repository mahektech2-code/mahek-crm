import { test } from "node:test";
import assert from "node:assert/strict";
import { attendanceFactor, bonusAmount, cycleStepRefusal, eligibility, serviceMonths, serviceShare, windowMonths } from "./bonus";

/* The Diwali bonus (HRMS PRD §9): one month's gross, prorated by service, times an
   attendance factor. Synthetic figures only. */

test("service is whole months completed by Diwali", () => {
  assert.equal(serviceMonths("2025-11-12", "2026-11-12"), 12);
  assert.equal(serviceMonths("2025-11-13", "2026-11-12"), 11, "the day has not come round");
  assert.equal(serviceMonths("2026-10-12", "2026-11-12"), 1);
  assert.equal(serviceMonths("2026-11-01", "2026-11-12"), 0);
  assert.equal(serviceMonths("2026-12-01", "2026-11-12"), 0, "joined after Diwali");
  assert.equal(serviceMonths(null, "2026-11-12"), 0);
});

test("who the scheme can include: not sales, not leavers, at least a month", () => {
  const base = { joined: "2025-01-01", diwali: "2026-11-12", sales: false, active: true, leavingOn: null };
  assert.deepEqual(eligibility(base), { eligible: true, months: 22 });
  assert.match(eligibility({ ...base, sales: true }).eligible === false ? (eligibility({ ...base, sales: true }) as { reason: string }).reason : "", /Sales staff/);
  assert.equal(eligibility({ ...base, active: false }).eligible, false);
  assert.equal(eligibility({ ...base, leavingOn: "2026-11-01" }).eligible, false, "leaves before Diwali");
  assert.equal(eligibility({ ...base, leavingOn: "2026-11-12" }).eligible, true, "leaving on the day is not before it");
  assert.equal(eligibility({ ...base, joined: "2026-11-05" }).eligible, false, "under a month");
  assert.equal(eligibility({ ...base, joined: "2026-10-12" }).eligible, true, "exactly a month");
});

test("the share of a year: 12 months 100, 6 months 50, 3 months 25, never above 100", () => {
  assert.equal(serviceShare(12), 100);
  assert.equal(serviceShare(6), 50);
  assert.equal(serviceShare(3), 25);
  assert.equal(serviceShare(1), 8.3);
  assert.equal(serviceShare(40), 100);
  assert.equal(serviceShare(-2), 0);
});

test("the attendance factor is paid days over the days there were, held at 100", () => {
  assert.equal(attendanceFactor([{ paidDays: 30, days: 30 }, { paidDays: 28, days: 31 }]), Math.round(((58 / 61) * 100) * 10) / 10);
  assert.equal(attendanceFactor([{ paidDays: 31, days: 30 }]), 100, "extra is not extra credit");
  assert.equal(attendanceFactor([]), 0);
  assert.equal(attendanceFactor([{ paidDays: 15, days: 30 }]), 50);
});

test("the award is a month's gross × service × attendance, in paise", () => {
  assert.equal(bonusAmount({ salaryPaise: 2000000, months: 12, factorPct: 100 }), 2000000);
  assert.equal(bonusAmount({ salaryPaise: 2000000, months: 6, factorPct: 100 }), 1000000);
  assert.equal(bonusAmount({ salaryPaise: 2000000, months: 3, factorPct: 100 }), 500000);
  assert.equal(bonusAmount({ salaryPaise: 2000000, months: 12, factorPct: 90 }), 1800000);
  assert.equal(bonusAmount({ salaryPaise: 2000000, months: 6, factorPct: 80 }), 800000);
  assert.equal(bonusAmount({ salaryPaise: 2000000, months: 24, factorPct: 100 }), 2000000, "not more than a month for long service");
  assert.equal(bonusAmount({ salaryPaise: 2000000, months: 0, factorPct: 100 }), 0, "under a month earns none");
  assert.equal(bonusAmount({ salaryPaise: 0, months: 12, factorPct: 100 }), 0);
  assert.equal(bonusAmount({ salaryPaise: 2000000, months: 12, factorPct: 140 }), 2000000, "the factor is held at 100");
});

test("the window is the months before Diwali's month, no earlier than the joining month", () => {
  assert.deepEqual(windowMonths("2026-11-12", 3, null), ["2026-08", "2026-09", "2026-10"]);
  assert.deepEqual(windowMonths("2026-01-20", 2, null), ["2025-11", "2025-12"]);
  assert.deepEqual(windowMonths("2026-11-12", 12, "2026-09-15"), ["2026-09", "2026-10"]);
  assert.deepEqual(windowMonths("2026-11-12", 12, "2026-11-01"), []);
});

test("HR prepares, the Owner approves, accounts pays — three different people, in order", () => {
  const c = (status: "draft" | "awaiting_owner" | "approved" | "paid", over = {}) => ({ status, preparedById: "hr", approvedById: null as string | null, ...over });
  assert.equal(cycleStepRefusal(c("draft"), "select", "x"), null);
  assert.ok(cycleStepRefusal(c("awaiting_owner"), "select", "hr"), "the list is fixed once it is sent");
  assert.equal(cycleStepRefusal(c("draft"), "submit", "hr"), null);
  assert.ok(cycleStepRefusal(c("draft"), "submit", "other"), "whoever prepared it sends it");
  assert.match(cycleStepRefusal(c("draft"), "approve", "owner") ?? "", /sends the list for approval first/);
  assert.match(cycleStepRefusal(c("awaiting_owner"), "approve", "hr") ?? "", /You prepared/);
  assert.equal(cycleStepRefusal(c("awaiting_owner"), "approve", "owner"), null);
  assert.match(cycleStepRefusal(c("approved", { approvedById: "owner" }), "pay", "owner") ?? "", /You approved/);
  assert.equal(cycleStepRefusal(c("approved", { approvedById: "owner" }), "pay", "accts"), null);
  assert.match(cycleStepRefusal(c("awaiting_owner"), "pay", "accts") ?? "", /approves the cycle before/);
  assert.match(cycleStepRefusal(c("paid"), "pay", "accts") ?? "", /already paid/);
});

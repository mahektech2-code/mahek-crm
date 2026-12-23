import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig, checkConsistency } from "../config/registry";
import { addDays, type BusinessDate } from "../business-date";
import { reorderFor, resolveCustomerStatus, type StatusInput } from "./customer-status";
import { buildQueue, type QueueCandidate } from "./queue";
import { DISPLAY_STATUSES, STATUS_TONE, closedDisplayStatus, toDisplayStatus } from "../customer-status";
import { customerStatusLabel } from "../format";

const C = defaultConfig();
const TODAY = "2026-12-20" as BusinessDate;

const base: StatusInput = {
  status: "active",
  kind: "customer",
  thirdParty: false,
  lastInvoicedOrderDate: null,
  cycleDays: 20,
  cycleIsDefault: false,
  predictability: "predictable",
};
const at = (daysAgo: number, over: Partial<StatusInput> = {}) =>
  resolveCustomerStatus({ ...base, lastInvoicedOrderDate: addDays(TODAY, -daysAgo), ...over }, TODAY, C);

describe("the one customer status resolver (requirement 13.1)", () => {
  test("the requirement's example: Predictable, 20-day cycle - Active before 30, At Risk from 30, Inactive from 40", () => {
    assert.equal(at(29).word, "Active");
    assert.equal(at(30).word, "At Risk");
    assert.equal(at(39).word, "At Risk");
    assert.equal(at(40).word, "Inactive");
    assert.equal(at(40).stored, "inactive");
    assert.equal(at(30).stored, "active", "At Risk is a display word only; the stored enum stays active");
  });

  test("Variable 175/250 and Unpredictable 200/300 of a 20-day cycle", () => {
    assert.equal(at(34, { predictability: "variable" }).word, "Active");
    assert.equal(at(35, { predictability: "variable" }).word, "At Risk");
    assert.equal(at(49, { predictability: "variable" }).word, "At Risk");
    assert.equal(at(50, { predictability: "variable" }).word, "Inactive");
    assert.equal(at(39, { predictability: "unpredictable" }).word, "Active");
    assert.equal(at(40, { predictability: "unpredictable" }).word, "At Risk");
    assert.equal(at(59, { predictability: "unpredictable" }).word, "At Risk");
    assert.equal(at(60, { predictability: "unpredictable" }).word, "Inactive");
  });

  test("the percentages are Admin settings, not constants", () => {
    const tuned = { ...C, "customerStatus.atRiskPct.predictable": 120, "customerStatus.inactivePct.predictable": 150 };
    const r = resolveCustomerStatus({ ...base, lastInvoicedOrderDate: addDays(TODAY, -24) }, TODAY, tuned);
    assert.equal(r.word, "At Risk");
    assert.equal(r.atRiskFromDays, 24);
    assert.equal(r.inactiveFromDays, 30);
  });

  test("a measured cycle with no predictability label yet uses the Variable row (and says so)", () => {
    const r = at(36, { predictability: null });
    assert.equal(r.word, "At Risk");
    assert.equal(r.basis, "variable-default");
    assert.equal(at(34, { predictability: null }).word, "Active");
  });

  test("not enough history is plain Active, never At Risk or Inactive", () => {
    assert.equal(at(500, { cycleIsDefault: true }).word, "Active");
    assert.equal(at(500, { cycleIsDefault: true }).reason, "not-enough-history");
    assert.equal(resolveCustomerStatus({ ...base, lastInvoicedOrderDate: null }, TODAY, C).word, "Active");
    assert.equal(at(500, { cycleDays: 0 }).word, "Active");
  });

  test("third-party shops and leads get no automatic status", () => {
    assert.equal(at(500, { thirdParty: true }).word, "Active");
    assert.equal(at(500, { kind: "lead" }).word, "Active");
  });

  test("Lost, Deactivated and Dead are never overwritten by the automatic part", () => {
    assert.equal(at(1, { status: "lost" }).word, "Lost");
    assert.equal(at(1, { status: "deactivated" }).word, "Deactivated");
    assert.equal(at(1, { status: "dead" }).word, "Dead");
    assert.equal(at(500, { status: "dead" }).stored, "dead");
  });

  test("a new invoiced order restores Active (the clock is the last invoiced order)", () => {
    assert.equal(at(45).word, "Inactive");
    assert.equal(at(0, { status: "inactive" }).word, "Active");
    assert.equal(at(0, { status: "inactive" }).stored, "active");
  });

  test("the six defaults are consistent (At Risk starts before Inactive) and consistency refuses a bad pair", () => {
    assert.deepEqual(checkConsistency(C), []);
    const bad = checkConsistency({ ...C, "customerStatus.atRiskPct.variable": 300 });
    assert.ok(bad.some((p) => /Customer status \(variable\)/.test(p)), bad.join("|"));
  });
});

describe("one vocabulary: words, order, tones, legacy mapping", () => {
  test("six words in the approved order; Deactivated / Dead / Lost are never green", () => {
    assert.deepEqual([...DISPLAY_STATUSES], ["Active", "At Risk", "Inactive", "Lost", "Deactivated", "Dead"]);
    assert.equal(STATUS_TONE.Active, "success");
    for (const w of ["Lost", "Deactivated", "Dead"] as const) assert.notEqual(STATUS_TONE[w], "success");
  });

  test("legacy labels map without changing meaning", () => {
    assert.equal(toDisplayStatus("Dormant"), "Inactive");
    assert.equal(toDisplayStatus("Closed"), "Deactivated");
    assert.equal(toDisplayStatus("At risk"), "At Risk");
    assert.equal(toDisplayStatus("New"), null, "New is a relationship stage, not a status");
    assert.equal(toDisplayStatus("Slow payer"), null, "Slow payer is a flag, not a status");
  });

  test("customerStatusLabel: closed wins, third-party is Active, stored inactive is Inactive, the cache adds At Risk", () => {
    assert.equal(customerStatusLabel({ status: "lost", statusWord: "At Risk" }), "Lost");
    assert.equal(customerStatusLabel({ status: "active", statusWord: "At Risk" }), "At Risk");
    assert.equal(customerStatusLabel({ status: "active", statusWord: "At Risk", thirdParty: true }), "Active");
    assert.equal(customerStatusLabel({ status: "inactive", statusWord: null }), "Inactive");
    assert.equal(customerStatusLabel({ status: "active", slowPayer: true, lastOrderDate: null }), "Active", "never 'New' or 'Slow payer'");
    assert.equal(closedDisplayStatus("active"), null);
  });
});

describe("the reorder date is the Call Log's own rule", () => {
  const last = "2026-11-01" as BusinessDate;
  const input = { status: "active", kind: "customer", thirdParty: false, lastOrderDate: last, cycleDays: 30, cycleIsDefault: false };

  test("due on last order + cycle, overdue a whole cycle later; default cycle, third-party and closed say nothing", () => {
    assert.equal(reorderFor(input, "2026-11-30" as BusinessDate).state, null);
    assert.equal(reorderFor(input, "2026-11-30" as BusinessDate).dueOn, "2026-12-01");
    assert.equal(reorderFor(input, "2026-12-01" as BusinessDate).state, "due");
    assert.equal(reorderFor(input, "2026-12-30" as BusinessDate).state, "due");
    assert.equal(reorderFor(input, "2026-12-31" as BusinessDate).state, "overdue");
    assert.deepEqual(reorderFor({ ...input, cycleIsDefault: true }, TODAY), { dueOn: null, state: null });
    assert.deepEqual(reorderFor({ ...input, thirdParty: true }, TODAY), { dueOn: null, state: null });
    assert.deepEqual(reorderFor({ ...input, status: "dead" }, TODAY), { dueOn: null, state: null });
  });

  test("agrees with the web Call Log (buildQueue) on every day from the order to three cycles after", () => {
    const cand = (lastOrderDate: string): QueueCandidate =>
      ({
        customerId: "c1", name: "T", ownerId: "u1", lastOrderDate, cycleDays: 30, cycleIsDefault: false, cycleConfidence: 50,
        typicalOrderPaise: 0, lastContactDate: lastOrderDate, createdDate: "2025-01-01", reminders: [], lastConfirmedWhatsappDate: null,
        activeInOrderSystem: false, thirdParty: false, calledToday: false, doNotContact: false, skippedTodayReason: null,
        lastAnsweredOutcome: null, lastAnsweredDate: null, noAnswerCount: 0, lastNoAnswerAt: null, openOrderStatus: null,
        paymentCallDue: null, outstanding: 0, targetGap: 0,
      }) as QueueCandidate;
    for (let since = 0; since <= 95; since++) {
      const today = addDays(last, since);
      const kinds = buildQueue([cand(last)], today, C).entries.flatMap((e) => e.reasons.map((r) => r.kind));
      const webDue = kinds.includes("orderDue") && since >= 30;
      const webOverdue = kinds.includes("orderOverdueFullCycle") || kinds.includes("orderLongOverdue");
      const mine = reorderFor(input, today).state;
      assert.equal(mine === "overdue", webOverdue, `day ${since}: overdue`);
      assert.equal(mine === "due", webDue && !webOverdue, `day ${since}: due`);
    }
  });
});

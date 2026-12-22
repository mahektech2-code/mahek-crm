import { addDays, daysBetween, type BusinessDate } from "../business-date";
import type { Config } from "../config/registry";
import { closedDisplayStatus, type DisplayStatus } from "../customer-status";
import type { BuyingPredictability } from "./buying-predictability";

/* ---------------------------------------------------------------------------
 * THE ONE CUSTOMER STATUS RESOLVER (requirement 13.1, 13.2, 13.6).
 *
 * Active / At Risk / Inactive are calculated here and nowhere else; Lost,
 * Deactivated and Dead are decisions this function never reads past. The web
 * list, the record, the handset payload, the command centre and every report
 * read the word this returns (through the `customers.status_word` cache), so
 * no surface keeps a rule of its own.
 *
 * WHO IT APPLIES TO: a Direct customer (not a lead, not third-party) with enough
 * history - a MEASURED cycle and at least one INVOICED order. Anybody else is
 * plain "Active" with reason `not-enough-history` (never At Risk / Inactive).
 *
 * THE CLOCK runs from the last INVOICED order. A pending, uninvoiced, cancelled,
 * duplicate or fully returned order is not an invoiced order, so it neither
 * restores Active nor moves the clock. (The Call Log's quieting still reads the
 * last PLACED order, which is a different question and is not touched here.)
 *
 * THE LINES: percent of the customer's representative buying cycle, by the
 * buying-predictability label (150/200 Predictable, 175/250 Variable, 200/300
 * Unpredictable by default; Admin settings `customerStatus.*`). At Risk starts AT the line, as does Inactive: a
 * Predictable 20-day cycle is Active up to day 29, At Risk from day 30, Inactive
 * from day 40.
 *
 * NO LABEL YET BUT A MEASURED CYCLE (fewer than the predictability minimum of
 * invoiced orders): the Variable row is used - the middle line, claiming
 * neither steadiness nor chaos nobody has measured. Reported as a question.
 *
 * Pure: configuration and the date come in as arguments.
 * ------------------------------------------------------------------------- */

export type StatusResolverConfig = Pick<
  Config,
  | "customerStatus.atRiskPct.predictable"
  | "customerStatus.inactivePct.predictable"
  | "customerStatus.atRiskPct.variable"
  | "customerStatus.inactivePct.variable"
  | "customerStatus.atRiskPct.unpredictable"
  | "customerStatus.inactivePct.unpredictable"
>;

export type StatusInput = {
  /** The stored enum value. */
  status: string;
  kind: string;
  thirdParty: boolean;
  /** The last successful INVOICED order's Kolkata day; null = none. */
  lastInvoicedOrderDate: BusinessDate | null;
  cycleDays: number;
  cycleIsDefault: boolean;
  predictability: BuyingPredictability | null;
};

export type StatusResolution = {
  word: DisplayStatus;
  /** What the stored `customers.status` column should hold for this word. */
  stored: "active" | "inactive" | "deactivated" | "lost" | "dead";
  reason: "closed" | "not-direct" | "not-enough-history" | "calculated";
  daysSinceInvoice: number | null;
  atRiskFromDays: number | null;
  inactiveFromDays: number | null;
  /** Which row of the table was used. */
  basis: BuyingPredictability | "variable-default" | null;
};

export function thresholdPcts(
  label: BuyingPredictability | null,
  config: StatusResolverConfig,
): { atRisk: number; inactive: number; basis: BuyingPredictability | "variable-default" } {
  const row = label ?? "variable";
  return {
    atRisk: config[`customerStatus.atRiskPct.${row}`],
    inactive: config[`customerStatus.inactivePct.${row}`],
    basis: label ?? "variable-default",
  };
}

const none = {
  daysSinceInvoice: null,
  atRiskFromDays: null,
  inactiveFromDays: null,
  basis: null,
} as const;

export function resolveCustomerStatus(
  c: StatusInput,
  today: BusinessDate,
  config: StatusResolverConfig,
): StatusResolution {
  const closed = closedDisplayStatus(c.status);
  if (closed) {
    return { word: closed, stored: c.status as StatusResolution["stored"], reason: "closed", ...none };
  }
  if (c.thirdParty || c.kind !== "customer") {
    return { word: "Active", stored: "active", reason: "not-direct", ...none };
  }
  if (c.cycleIsDefault || c.cycleDays <= 0 || !c.lastInvoicedOrderDate) {
    return { word: "Active", stored: "active", reason: "not-enough-history", ...none };
  }
  const t = thresholdPcts(c.predictability, config);
  const atRiskFromDays = Math.round((c.cycleDays * t.atRisk) / 100);
  const inactiveFromDays = Math.round((c.cycleDays * t.inactive) / 100);
  const since = daysBetween(c.lastInvoicedOrderDate, today);
  const word: DisplayStatus = since >= inactiveFromDays ? "Inactive" : since >= atRiskFromDays ? "At Risk" : "Active";
  return {
    word,
    stored: word === "Inactive" ? "inactive" : "active",
    reason: "calculated",
    daysSinceInvoice: since,
    atRiskFromDays,
    inactiveFromDays,
    basis: t.basis,
  };
}

/* ------------------------------------------------------------ reorder date */

/**
 * WHEN A CUSTOMER IS DUE TO REORDER - the Call Log's own rule, said once.
 *
 * Due on the day the last PLACED order plus the measured cycle falls; "overdue"
 * from a whole cycle later (the Call Log's `orderOverdueFullCycle`: cycles
 * missed >= 1, which is 2x the cycle since the order - the figure the handset
 * used to compute for itself). A default cycle is a guess, a third-party shop
 * has no cycle and a closed account is not chased for orders, so all three
 * answer nothing.
 */
export type ReorderState = "due" | "overdue" | null;

export type ReorderInput = {
  status: string;
  kind: string;
  thirdParty: boolean;
  lastOrderDate: BusinessDate | null;
  cycleDays: number;
  cycleIsDefault: boolean;
};

export function reorderFor(
  c: ReorderInput,
  today: BusinessDate,
): { dueOn: BusinessDate | null; state: ReorderState } {
  if (c.thirdParty || c.kind !== "customer" || closedDisplayStatus(c.status)) return { dueOn: null, state: null };
  if (!c.lastOrderDate || c.cycleIsDefault || c.cycleDays <= 0) return { dueOn: null, state: null };
  const dueOn = addDays(c.lastOrderDate, c.cycleDays);
  const past = daysBetween(dueOn, today);
  if (past < 0) return { dueOn, state: null };
  return { dueOn, state: past >= c.cycleDays ? "overdue" : "due" };
}

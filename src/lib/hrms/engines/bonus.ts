/* ---------------------------------------------------------------------------
 * THE DIWALI BONUS (HRMS PRD §9) — the company's DISCRETIONARY annual scheme.
 *
 * Management selects who gets it. Sales staff are not in this scheme. Somebody
 * needs at least a month's service by Diwali, and somebody who leaves before
 * Diwali is left out. For a full year of service the reference amount is one
 * month's fixed gross; with less service it is prorated — 12 months 100%, 6
 * months 50%, 3 months 25%, that is, months of service over twelve — and it is
 * then multiplied by an attendance factor. NOT by the total performance score:
 * the factor answers "did they turn up", nothing else.
 *
 * STATUTORY BONUS IS NOT THIS. The PRD keeps the two on separate ledger lines
 * because law, not the company, decides who is owed it and how much; it is not
 * built yet, and an award here is `kind = 'diwali'` for exactly that reason.
 *
 * PURE: no I/O.
 * ------------------------------------------------------------------------- */

export const MIN_SERVICE_MONTHS = 1;
export const FULL_YEAR_MONTHS = 12;

/** Whole months completed from the joining date to `on` (a month counts once its day has come round). */
export function serviceMonths(joined: string | null, on: string): number {
  if (!joined || !/^\d{4}-\d{2}-\d{2}$/.test(joined) || joined > on) return 0;
  const [jy, jm, jd] = joined.split("-").map(Number);
  const [oy, om, od] = on.split("-").map(Number);
  let months = (oy - jy) * 12 + (om - jm);
  if (od < jd) months -= 1;
  return Math.max(0, months);
}

export type Eligibility = { eligible: true; months: number } | { eligible: false; months: number; reason: string };

/** Who the scheme can include, before management chooses among them. */
export function eligibility(x: { joined: string | null; diwali: string; sales: boolean; active: boolean; leavingOn: string | null }): Eligibility {
  const months = serviceMonths(x.joined, x.diwali);
  if (x.sales) return { eligible: false, months, reason: "Sales staff are not in the discretionary scheme" };
  if (!x.active) return { eligible: false, months, reason: "No longer employed" };
  if (x.leavingOn && x.leavingOn < x.diwali) return { eligible: false, months, reason: "Leaves before Diwali" };
  if (months < MIN_SERVICE_MONTHS) return { eligible: false, months, reason: `Less than ${MIN_SERVICE_MONTHS} month of service by Diwali` };
  return { eligible: true, months };
}

/** Service as a share of a year, 0–100: 12 months 100, 6 months 50, 3 months 25. Beyond a year it stays 100. */
export const serviceShare = (months: number): number => Math.round((Math.min(Math.max(months, 0), FULL_YEAR_MONTHS) / FULL_YEAR_MONTHS) * 1000) / 10;

/**
 * The attendance factor, 0–100: paid days over the days there were, across the
 * months of service in the window. Each month is what payroll counted — full
 * days, half days as half, official holidays and paid leave — over its calendar
 * days (from the joining day, for the month somebody joined in). Held at 100:
 * a month with more paid days than days is not extra credit.
 */
export function attendanceFactor(months: { paidDays: number; days: number }[]): number {
  const days = months.reduce((a, m) => a + Math.max(0, m.days), 0);
  if (!days) return 0;
  const paid = months.reduce((a, m) => a + Math.max(0, Math.min(m.paidDays, m.days)), 0);
  return Math.round(Math.min(100, (paid / days) * 100) * 10) / 10;
}

/** The award, in paise: one month's gross × service share × attendance factor. */
export function bonusAmount(x: { salaryPaise: number; months: number; factorPct: number }): number {
  if (x.salaryPaise <= 0 || x.months < MIN_SERVICE_MONTHS) return 0;
  return Math.round((x.salaryPaise * serviceShare(x.months) * Math.min(100, Math.max(0, x.factorPct))) / 10000);
}

/** The `n` calendar months ("YYYY-MM") ending the month before `on`, oldest first, none earlier than `from`. */
export function windowMonths(on: string, n: number, from: string | null): string[] {
  const out: string[] = [];
  let [y, m] = on.split("-").map(Number);
  for (let i = 0; i < n; i++) {
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
    const k = `${y}-${String(m).padStart(2, "0")}`;
    if (from && k < from.slice(0, 7)) break;
    out.unshift(k);
  }
  return out;
}

/* --------------------------------------------------------------- the people */

export type CycleStatus = "draft" | "awaiting_owner" | "approved" | "paid";
export type CycleStep = "build" | "select" | "submit" | "approve" | "sendBack" | "pay";
export type CyclePeople = { status: CycleStatus; preparedById: string; approvedById: string | null };

/**
 * Why this person may not take this step on this bonus cycle, or null.
 *  - build / select / submit: HR, while it is a draft, and whoever prepared it submits it.
 *  - approve: the Owner, never whoever prepared it.
 *  - sendBack: the Owner, back to a draft.
 *  - pay: accounts, never whoever approved it, and only once it is approved.
 */
export function cycleStepRefusal(c: CyclePeople, step: CycleStep, userId: string): string | null {
  const s = c.status;
  const word = { draft: "a draft", awaiting_owner: "waiting for the Owner", approved: "approved", paid: "paid" }[s];
  switch (step) {
    case "build":
    case "select":
      return s === "draft" ? null : `The list is fixed once it is sent for approval. This cycle is ${word}.`;
    case "submit":
      if (s !== "draft") return `Only a draft is sent for approval. This cycle is ${word}.`;
      if (c.preparedById !== userId) return "Whoever prepared this cycle sends it for approval.";
      return null;
    case "approve":
      if (s !== "awaiting_owner") return s === "draft" ? "HR sends the list for approval first." : `This cycle is already ${word}.`;
      if (c.preparedById === userId) return "You prepared this cycle, so somebody else approves it.";
      return null;
    case "sendBack":
      return s === "awaiting_owner" ? null : `Only a cycle waiting for the Owner is sent back. This one is ${word}.`;
    case "pay":
      if (s !== "approved") return s === "paid" ? "This cycle is already paid." : "The Owner approves the cycle before it is paid.";
      if (c.approvedById === userId) return "You approved this cycle, so somebody else pays it.";
      return null;
  }
}

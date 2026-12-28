/* ---------------------------------------------------------------------------
 * A leaver's full and final settlement (PRD §14, Dec 2026).
 *
 * The statement is lines: what is PAID to them, what is RECOVERED from them,
 * and what is only SHOWN. Shown lines are recoveries the PRD sends for legal
 * review before anybody deducts them — notice-period recovery and training
 * cost — so they are written down where the leaver and accounts can see them
 * and never come off the net. A recovery larger than what is payable is
 * capped: a settlement never asks a leaver to pay in, it stops at nothing.
 *
 * The clearance list is what must be true before the money moves. Company
 * things are checked against the asset register, not ticked by hand.
 *
 * PURE.
 * ------------------------------------------------------------------------- */

export type FnfKind = "pay" | "recover" | "shown";
/**
 * `decision` is for damage or loss only: until HR decides — deduct (with the
 * person's written authorisation), waive, or claim insurance — the line is
 * SHOWN, never deducted. Only "deduct" moves it into the recoveries.
 */
export type FnfLine = { key: string; label: string; paise: number; kind: FnfKind; note?: string; decision?: DamageDecision };

export const DAMAGE_DECISIONS = ["deduct", "waive", "insurance"] as const;
export type DamageDecision = (typeof DAMAGE_DECISIONS)[number];

/** The damage line as its decision leaves it. */
export function damageLine(paise: number, decision: DamageDecision | undefined, note?: string): FnfLine {
  const base = { key: "damage", label: "Damage or loss", paise: Math.max(0, paise) };
  if (decision === "deduct") return { ...base, kind: "recover", decision, note: note || "written authorisation on file" };
  if (decision === "waive") return { ...base, kind: "shown", decision, note: note || "waived" };
  if (decision === "insurance") return { ...base, kind: "shown", decision, note: note || "insurance claim" };
  return { ...base, kind: "shown", note: note || "needs a decision and authorisation" };
}

export const CLEARANCE = [
  { key: "assets", label: "Company things returned" },
  { key: "idCard", label: "ID card returned" },
  { key: "handover", label: "Work handed over" },
  { key: "attendance", label: "Attendance & leave final" },
  { key: "accounts", label: "No dues with accounts" },
] as const;
export type ClearanceKey = (typeof CLEARANCE)[number]["key"];
/** `to` is whom the work was handed over to. */
export type Clearance = Partial<Record<ClearanceKey, { by: string; at: string; to?: string } | null>>;

export const EXIT_KINDS = ["Resigned", "Asked to leave", "Absconding", "Retired", "Other"] as const;
export const EXIT_STATUSES = ["Notice", "Settled", "Cancelled"] as const;

export type FnfTotals = { payablePaise: number; recoveredPaise: number; shownPaise: number; netPaise: number; capped: boolean };

/** Payable less recovered, never below zero; shown lines stay out of it. */
export function fnfTotals(lines: FnfLine[]): FnfTotals {
  const sum = (k: FnfKind) => lines.filter((l) => l.kind === k).reduce((a, l) => a + Math.max(0, l.paise), 0);
  const payablePaise = sum("pay");
  const asked = sum("recover");
  const recoveredPaise = Math.min(asked, payablePaise);
  return { payablePaise, recoveredPaise, shownPaise: sum("shown"), netPaise: payablePaise - recoveredPaise, capped: asked > payablePaise };
}

/**
 * How much of the advance the settlement actually recovers once recoveries
 * are capped at what is payable: the advance comes first, because it is the
 * one recovery the employee agreed to in writing when they took it.
 */
export function advanceRecovered(lines: FnfLine[]): number {
  const payable = lines.filter((l) => l.kind === "pay").reduce((a, l) => a + Math.max(0, l.paise), 0);
  const adv = lines.filter((l) => l.kind === "recover" && l.key === "advance").reduce((a, l) => a + Math.max(0, l.paise), 0);
  return Math.min(adv, payable);
}

/**
 * What still stands between the statement and paying it, in words; empty when
 * it may be settled. `approved` is management's approval: absent (undefined)
 * it is not asked about, for the readers that only want the clearance.
 */
export function settleBlockers(x: { clearance: Clearance; lines: FnfLine[] | null; assetsOut: number; approved?: boolean; cashOpen?: { label: string; paise: number; kind?: "advance" | "hand" }[] }): string[] {
  const out: string[] = [];
  /* Company cash the ERP handed them, not yet accounted for: a leaver is not settled with it unexplained. */
  for (const c of x.cashOpen ?? []) out.push(c.kind === "hand" ? `₹${(c.paise / 100).toFixed(2)} of company cash is still in their name on Petty Cash` : `the ERP cash advance ${c.label} is still open${c.paise > 0 ? ` (₹${(c.paise / 100).toFixed(2)} not yet accounted for)` : ""}`);
  if (x.assetsOut > 0) out.push(`${x.assetsOut} company thing${x.assetsOut === 1 ? " is" : "s are"} still with them`);
  for (const c of CLEARANCE) if (c.key !== "assets" && !x.clearance[c.key]) out.push(c.label.toLowerCase());
  if (!x.lines) out.push("the statement is not prepared");
  else if (x.lines.some((l) => l.key === "damage" && l.paise > 0 && !l.decision)) out.push("the damage is not decided");
  if (x.lines && x.approved === false) out.push("management has not approved the statement");
  return out;
}

/** Days of notice served: from the day it was given to the last working day. */
export function noticeServed(noticeOn: string, lastDay: string): number {
  const d = (s: string) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  return Math.max(0, Math.round((d(lastDay) - d(noticeOn)) / 86400000));
}

/**
 * What the unserved notice comes to at the month's gross — a figure SHOWN on
 * the statement, never deducted (it waits for legal review). Zero when the
 * notice owed is not recorded or was served.
 */
export function unservedNoticePaise(x: { monthlyPaise: number | null; daysInMonth: number; noticeDays: number | null; served: number }): { days: number; paise: number } {
  if (!x.noticeDays || !x.monthlyPaise || x.daysInMonth <= 0) return { days: 0, paise: 0 };
  const days = Math.max(0, x.noticeDays - x.served);
  return { days, paise: Math.round((x.monthlyPaise * days) / x.daysInMonth) };
}

/** The salary run a settlement is paid with when nobody brings it forward: the month after the last day's. */
export function regularPayMonth(lastDay: string): string {
  const [y, m] = lastDay.slice(0, 7).split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

/** A shortfall the leaver promised in writing to pay: what, by when, and what has come in. */
export type Undertaking = { paise: number; dueOn: string; receipts: { on: string; paise: number; by: string }[] };

export function undertakingLeft(u: Undertaking | null | undefined): number {
  if (!u) return 0;
  return Math.max(0, u.paise - u.receipts.reduce((a, r) => a + r.paise, 0));
}

/** Where an exit is, in the canvas's words. */
export function exitStage(x: {
  status: string;
  today: string;
  noticeOn: string;
  lastDay: string;
  noticeDays: number | null;
  prepared: boolean;
  approved: boolean;
  sentBack: boolean;
  acknowledged: boolean;
}): { label: string; tone: "brand" | "info" | "warn" | "success" | "muted" } {
  if (x.status === "Cancelled") return { label: "Cancelled · they stay on", tone: "muted" };
  if (x.status === "Settled") return x.acknowledged ? { label: "Settled", tone: "success" } : { label: "Paid · acknowledgement awaited", tone: "success" };
  if (x.sentBack) return { label: "Sent back to HR", tone: "warn" };
  if (x.approved) return { label: "With accounts", tone: "info" };
  if (x.prepared) return { label: "With Management", tone: "info" };
  if (x.today <= x.lastDay) {
    const day = noticeServed(x.noticeOn, x.today) + 1;
    const of = x.noticeDays ?? noticeServed(x.noticeOn, x.lastDay) + 1;
    return { label: `serving notice, day ${Math.min(day, of)} of ${of}`, tone: "muted" };
  }
  return { label: "Clearance under way", tone: "warn" };
}


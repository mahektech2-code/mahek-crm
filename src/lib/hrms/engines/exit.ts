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
export type FnfLine = { key: string; label: string; paise: number; kind: FnfKind; note?: string };

export const CLEARANCE = [
  { key: "assets", label: "Company things returned" },
  { key: "idCard", label: "ID card returned" },
  { key: "handover", label: "Work handed over" },
  { key: "accounts", label: "No dues with accounts" },
] as const;
export type ClearanceKey = (typeof CLEARANCE)[number]["key"];
export type Clearance = Partial<Record<ClearanceKey, { by: string; at: string } | null>>;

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

/** What still stands between the statement and paying it, in words; empty when it may be settled. */
export function settleBlockers(x: { clearance: Clearance; lines: FnfLine[] | null; assetsOut: number }): string[] {
  const out: string[] = [];
  if (x.assetsOut > 0) out.push(`${x.assetsOut} company thing${x.assetsOut === 1 ? " is" : "s are"} still with them`);
  for (const c of CLEARANCE) if (c.key !== "assets" && !x.clearance[c.key]) out.push(c.label.toLowerCase());
  if (!x.lines) out.push("the statement is not prepared");
  return out;
}

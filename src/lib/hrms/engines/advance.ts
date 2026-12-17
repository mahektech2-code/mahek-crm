/* ---------------------------------------------------------------------------
 * How much salary advance a person may ask for (PRD §10.4, Dec 2026).
 *
 * The limit is a multiple of the monthly salary HR holds for the person, and
 * the multiple grows with how long they have worked here: none in the first
 * six months, one month's salary after six, two after twelve — configuration
 * (`hrms.advance.capTiers`), not constants. It covers EVERYTHING owed at once:
 * what earlier advances still have to be recovered, what is already asked for
 * and not yet decided, and this request. So a person whose old balance is
 * above the limit — the limit is new; the balances are not — may not take a
 * new advance until salaries have brought it under, and is told exactly that,
 * not "over the limit".
 *
 * PURE: no clock, no database. Months of service are counted from the
 * joining date to the date asked about, whole months only.
 * ------------------------------------------------------------------------- */

export type AdvanceTier = { fromMonths: number; times: number };

/** Whole months from `joined` to `on`, both "YYYY-MM-DD". A day short of the anniversary is not yet a month. */
export function monthsOfService(joined: string | null, on: string): number | null {
  if (!joined || !/^\d{4}-\d{2}-\d{2}$/.test(joined) || joined > on) return joined && joined > on ? 0 : null;
  const [jy, jm, jd] = joined.split("-").map(Number);
  const [y, m, d] = on.split("-").map(Number);
  let months = (y - jy) * 12 + (m - jm);
  if (d < jd) months -= 1;
  return Math.max(0, months);
}

/** The multiple of salary the tiers give at this many months: the highest tier reached. */
export function capMultiple(months: number, tiers: AdvanceTier[]): number {
  let times = 0;
  for (const t of [...tiers].sort((a, b) => a.fromMonths - b.fromMonths)) if (months >= t.fromMonths) times = t.times;
  return Math.max(0, times);
}

export type AdvanceVerdict =
  | { kind: "no_salary"; capPaise: 0; roomPaise: 0 }
  | { kind: "no_joining_date"; capPaise: 0; roomPaise: 0 }
  | { kind: "too_new"; capPaise: 0; roomPaise: 0; eligibleAfterMonths: number }
  | { kind: "old_balance"; capPaise: number; roomPaise: 0 }
  | { kind: "over"; capPaise: number; roomPaise: number }
  | { kind: "ok"; capPaise: number; roomPaise: number };

/**
 * What the person may take now. `owedPaise` is what earlier advances still
 * have to recover; `pendingPaise` what they have asked for that nobody has
 * paid or turned down. `amountPaise` is this request (0 to ask only "how much
 * is left").
 */
export function advanceVerdict(x: {
  joined: string | null;
  on: string;
  monthlyPaise: number | null;
  owedPaise: number;
  pendingPaise: number;
  amountPaise: number;
  tiers: AdvanceTier[];
}): AdvanceVerdict {
  if (!x.monthlyPaise || x.monthlyPaise <= 0) return { kind: "no_salary", capPaise: 0, roomPaise: 0 };
  const months = monthsOfService(x.joined, x.on);
  if (months == null) return { kind: "no_joining_date", capPaise: 0, roomPaise: 0 };
  const times = capMultiple(months, x.tiers);
  if (times <= 0) {
    const next = [...x.tiers].filter((t) => t.times > 0).sort((a, b) => a.fromMonths - b.fromMonths)[0];
    return { kind: "too_new", capPaise: 0, roomPaise: 0, eligibleAfterMonths: next?.fromMonths ?? 0 };
  }
  const capPaise = Math.round(x.monthlyPaise * times);
  const room = capPaise - Math.max(0, x.owedPaise) - Math.max(0, x.pendingPaise);
  if (room <= 0) return { kind: "old_balance", capPaise, roomPaise: 0 };
  if (x.amountPaise > room) return { kind: "over", capPaise, roomPaise: room };
  return { kind: "ok", capPaise, roomPaise: room };
}

/** The verdict as one sentence for the person asking. `money` formats paise. */
export function verdictLine(v: AdvanceVerdict, money: (p: number) => string): string {
  switch (v.kind) {
    case "no_salary":
      return "HR has no monthly salary on your record yet, so the advance limit can’t be worked out. Ask HR to add it.";
    case "no_joining_date":
      return "HR has no joining date on your record yet, so the advance limit can’t be worked out. Ask HR to add it.";
    case "too_new":
      return `Advances open after ${v.eligibleAfterMonths} months of service.`;
    case "old_balance":
      return `What you still owe on earlier advances is at or above your limit of ${money(v.capPaise)}. A new advance opens once salaries bring it under.`;
    case "over":
      return `That is more than you can take now. Up to ${money(v.roomPaise)} is left of your ${money(v.capPaise)} limit.`;
    case "ok":
      return `Within your limit: up to ${money(v.roomPaise)} is left of ${money(v.capPaise)}.`;
  }
}

/** The stages an advance request moves through, in order. */
export const ADVANCE_STAGES = ["Requested", "Verified", "Approved", "Paid"] as const;
/** Returned: HR sent it back to the person to change and ask again. */
export const ADVANCE_CLOSED = ["Paid", "Declined", "Withdrawn", "Returned"] as const;
export type AdvanceStatus = (typeof ADVANCE_STAGES)[number] | "Declined" | "Withdrawn" | "Returned";

/** Still waiting on somebody — counted against the limit as already asked for. */
export const advanceOpen = (status: string) => status === "Requested" || status === "Verified" || status === "Approved";

/** The monthly recovery a request asks for, rounded up to the rupee so the months cover it. */
export function monthlyRecovery(amountPaise: number, months: number): number {
  if (months <= 0) return amountPaise;
  return Math.ceil(amountPaise / months / 100) * 100;
}

/* ---------------------------------------------------------------------------
 * THE ADVANCES DESK (Dec 2026 canvas). The cap calculator HR clicks through
 * before verifying, and the monthly EMI the balance is recovered at.
 * ------------------------------------------------------------------------- */

/** One band of service the tiers make: "Under 6 mo" (no advance), "6–12 mo" (1×), "12 mo +" (2×). */
export type TierBand = { fromMonths: number; toMonths: number | null; times: number; label: string; rule: string };

export function tierBands(tiers: AdvanceTier[]): TierBand[] {
  const sorted = [...tiers].sort((a, b) => a.fromMonths - b.fromMonths);
  const steps = !sorted.length || sorted[0].fromMonths > 0 ? [{ fromMonths: 0, times: 0 }, ...sorted] : sorted;
  return steps.map((t, i) => {
    const next = steps[i + 1]?.fromMonths ?? null;
    const label = next == null ? `${t.fromMonths} mo +` : t.fromMonths === 0 ? `Under ${next} mo` : `${t.fromMonths}–${next} mo`;
    const rule =
      t.times <= 0
        ? t.fromMonths === 0 && next != null
          ? `No advance in the first ${next} months`
          : "No advance at this service"
        : `Up to ${t.times === 1 ? "1 month’s" : `${t.times} months’`} gross`;
    return { fromMonths: t.fromMonths, toMonths: next, times: Math.max(0, t.times), label, rule };
  });
}

/** The band a number of months of service falls in. */
export function bandIndex(months: number, bands: TierBand[]): number {
  let at = 0;
  bands.forEach((b, i) => {
    if (months >= b.fromMonths) at = i;
  });
  return at;
}

export type CapCheck =
  | { kind: "not_eligible"; capPaise: 0; roomPaise: 0 }
  | { kind: "old_balance"; capPaise: number; roomPaise: 0 }
  | { kind: "over"; capPaise: number; roomPaise: number; overPaise: number }
  | { kind: "ok"; capPaise: number; roomPaise: number };

/**
 * The calculator's verdict on figures HR may be trying out: a cap, what is
 * already outstanding, and the amount to sanction. The same arithmetic as
 * `advanceVerdict`, without the dates, so a "what if" on the desk and the
 * check when it is verified cannot disagree.
 */
export function capCheck(x: { capPaise: number; outstandingPaise: number; amountPaise: number }): CapCheck {
  if (x.capPaise <= 0) return { kind: "not_eligible", capPaise: 0, roomPaise: 0 };
  const room = x.capPaise - Math.max(0, x.outstandingPaise);
  if (room <= 0) return { kind: "old_balance", capPaise: x.capPaise, roomPaise: 0 };
  if (x.amountPaise > room) return { kind: "over", capPaise: x.capPaise, roomPaise: room, overPaise: x.amountPaise - room };
  return { kind: "ok", capPaise: x.capPaise, roomPaise: room };
}

/** Months an EMI takes to clear a balance; null with no EMI. */
export function monthsToClear(balancePaise: number, emiPaise: number): number | null {
  if (emiPaise <= 0) return null;
  return Math.max(0, Math.ceil(balancePaise / emiPaise));
}

/** A change to the EMI from a salary month on: a new EMI, or a pause until a month. */
export type EmiPlan = { id: string; fromMonth: string; emiPaise: number; paused: boolean; untilMonth: string | null; reason: string; at: number };

/**
 * The EMI in force for a salary month: the latest change from that month or
 * before, where a pause that has ended gives way to whatever was in force
 * before it. Null when no EMI was ever set — the salary then defaults to the
 * whole balance, the rule before EMIs existed.
 */
export function emiFor(plans: EmiPlan[], month: string): EmiPlan | null {
  const live = plans.filter((p) => p.fromMonth <= month).sort((a, b) => b.fromMonth.localeCompare(a.fromMonth) || b.at - a.at);
  for (const p of live) {
    if (!p.paused) return p;
    if (!p.untilMonth || month <= p.untilMonth) return p;
  }
  return null;
}

/** What a salary for `month` recovers by default: the EMI in force (nothing while paused), never more than is owed; the whole balance with no EMI. */
export function defaultDeduction(plans: EmiPlan[], month: string, outstandingPaise: number): number {
  const owed = Math.max(0, outstandingPaise);
  const p = emiFor(plans, month);
  if (!p) return owed;
  return p.paused ? 0 : Math.min(owed, p.emiPaise);
}

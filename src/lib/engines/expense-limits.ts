/* ---------------------------------------------------------------------------
 * MONTHLY SPENDING LIMITS, AND WHO APPROVES GOING PAST ONE — pure.
 * docs/agents/expenses.md, "Limits and approvals".
 *
 * A limit is the Admin's operational allowance for one department, for one
 * main expense category or (category null) for the department as a whole. It
 * is NOT Accounts' financial budget: going past a budget is a reporting fact,
 * going past a limit needs somebody's approval.
 *
 * The ledger is worked out from the beginning every time it is read, from the
 * limit's revisions and what was spent month by month. A correction to an old
 * month therefore restates every month after it, and there is no stored
 * balance to drift away from the expenses.
 * ------------------------------------------------------------------------- */

/** "YYYY-MM". */
export type Month = string;

export const monthOf = (date: string): Month => date.slice(0, 7);
export function addMonths(m: Month, n: number): Month {
  const [y, mm] = m.split("-").map(Number);
  const i = y * 12 + (mm - 1) + n;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
}
export const firstDay = (m: Month) => `${m}-01`;
export function monthLabel(m: Month): string {
  const [y, mm] = m.split("-").map(Number);
  return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mm - 1]} ${y}`;
}

/** One setting of a limit, from a month on. A later one replaces it from its own month. */
export type LimitRevision = {
  /** Null: explicitly no limit — never the same as a limit of zero. */
  amountPaise: number | null;
  carryForward: boolean;
  /** How many months an unused amount stays usable after the month it was left in. */
  carryMonths: number;
  effectiveFrom: Month;
  /** When it was set: two settings for the same month, the later one wins. */
  setAt: number;
};

/** The setting in force in a month. Null: nobody set one (no limit). */
export function limitIn(revs: readonly LimitRevision[], m: Month): LimitRevision | null {
  let best: LimitRevision | null = null;
  for (const r of revs) {
    if (r.effectiveFrom > m) continue;
    if (!best || r.effectiveFrom > best.effectiveFrom || (r.effectiveFrom === best.effectiveFrom && r.setAt > best.setAt)) best = r;
  }
  return best;
}

export type CarryLot = { from: Month; amountPaise: number; leftPaise: number; expires: Month };

export type MonthLedger = {
  month: Month;
  /** False: no limit this month. Nothing carries into or out of such a month. */
  limited: boolean;
  basePaise: number;
  /** Unused amounts from earlier months still valid at the start of this one. */
  carryInPaise: number;
  /** What earlier months spent past their allowance, taken off this one. */
  deficitInPaise: number;
  /** Base + carried in − deficit. May be negative. */
  effectivePaise: number;
  usedPaise: number;
  /** Effective − used. Negative: past the limit by that much. */
  availablePaise: number;
  /** Carried amounts whose time ran out at the start of this month. */
  expiredPaise: number;
  /** Left unused at the end, kept for later months (carry forward on). */
  carriedOutPaise: number;
  /** Spent past everything, taken off next month. */
  deficitOutPaise: number;
  /** Valid carried amounts after this month, oldest first. */
  lots: CarryLot[];
};

/**
 * Month by month from the limit's first month to `upTo`.
 *
 * Oldest first: a deficit, then what was spent, is taken from the oldest
 * carried amount still valid, then the newer ones, then this month's base. A
 * carried amount keeps the expiry it was given in the month it was left over
 * — carrying again never renews it — unless an extension says otherwise. What
 * is spent past all of it becomes next month's deficit, which never expires.
 */
export function limitLedger(
  revs: readonly LimitRevision[],
  usedByMonth: ReadonlyMap<Month, number>,
  upTo: Month,
  /** An Admin's extension of a carried amount, by the month it was left over in. */
  extendedTo: ReadonlyMap<Month, Month> = new Map(),
): MonthLedger[] {
  if (!revs.length) return [];
  const start = revs.reduce((a, r) => (r.effectiveFrom < a ? r.effectiveFrom : a), revs[0].effectiveFrom);
  const out: MonthLedger[] = [];
  let lots: CarryLot[] = [];
  let deficit = 0;
  for (let m = start; m <= upTo; m = addMonths(m, 1)) {
    const used = usedByMonth.get(m) ?? 0;
    const rev = limitIn(revs, m);
    if (!rev || rev.amountPaise === null) {
      out.push({ month: m, limited: false, basePaise: 0, carryInPaise: 0, deficitInPaise: 0, effectivePaise: 0, usedPaise: used, availablePaise: 0, expiredPaise: 0, carriedOutPaise: 0, deficitOutPaise: 0, lots: [] });
      lots = [];
      deficit = 0;
      continue;
    }
    const valid = lots.filter((l) => l.expires >= m);
    const expired = lots.filter((l) => l.expires < m).reduce((s, l) => s + l.leftPaise, 0);
    const carryIn = valid.reduce((s, l) => s + l.leftPaise, 0);
    const base = rev.amountPaise;
    let toTake = deficit + used;
    const after: CarryLot[] = [];
    for (const l of valid) {
      const take = Math.min(l.leftPaise, toTake);
      toTake -= take;
      if (l.leftPaise - take > 0) after.push({ ...l, leftPaise: l.leftPaise - take });
    }
    const fromBase = Math.min(base, toTake);
    toTake -= fromBase;
    const baseLeft = base - fromBase;
    let carriedOut = 0;
    if (rev.carryForward && baseLeft > 0) {
      carriedOut = baseLeft;
      after.push({ from: m, amountPaise: baseLeft, leftPaise: baseLeft, expires: extendedTo.get(m) ?? addMonths(m, Math.max(1, rev.carryMonths)) });
    }
    /* An extension given to an amount carried earlier. */
    for (const l of after) {
      const ext = extendedTo.get(l.from);
      if (ext && ext > l.expires) l.expires = ext;
    }
    const effective = base + carryIn - deficit;
    out.push({
      month: m,
      limited: true,
      basePaise: base,
      carryInPaise: carryIn,
      deficitInPaise: deficit,
      effectivePaise: effective,
      usedPaise: used,
      availablePaise: effective - used,
      expiredPaise: expired,
      carriedOutPaise: carriedOut,
      deficitOutPaise: toTake,
      lots: after,
    });
    lots = after;
    deficit = toTake;
  }
  return out;
}

/** What of a new expense goes past what is available, and needs approving. */
export const extraNeeded = (availablePaise: number, amountPaise: number) => Math.max(0, amountPaise - Math.max(0, availablePaise));

/** How much of an expense counts against a limit: a claim Accounts accepted counts at what they accepted; a cancelled one at nothing. */
export function usageOf(e: { status: string; paidBy: string; amountPaise: number; acceptedPaise: number | null }): number {
  if (e.status === "cancelled") return 0;
  if (e.paidBy === "employee" && e.acceptedPaise !== null) return e.acceptedPaise;
  return e.amountPaise;
}

export type Breach = {
  /** "Logistics · Travel" or "Logistics, all categories". */
  scope: string;
  limitPaise: number;
  usedPaise: number;
  availablePaise: number;
  extraPaise: number;
};

/** One request for every limit an expense goes past: it asks for the largest of the extras. */
export const requestExtra = (breaches: readonly Breach[]) => breaches.reduce((m, b) => Math.max(m, b.extraPaise), 0);

export type Route = { route: "manager" | "admin"; approverIds: string[]; why: string };

/**
 * WHO APPROVES, from the org chart (PRD §3, §7.2). The person's own manager —
 * unless there is none, the manager is themselves one of the Admin-level
 * approvers (then any of those will do: one approval, never two), or the
 * extra is above what a manager may approve. Nobody approves their own.
 */
export function routeApproval(x: {
  requesterId: string;
  managerId: string | null | undefined;
  /** Accounts who set expense rules, and platform administrators. */
  adminApproverIds: readonly string[];
  extraPaise: number;
  /** 0: a manager may approve any amount. */
  managerCapPaise: number;
}): Route {
  const admins = [...new Set(x.adminApproverIds)].filter((id) => id !== x.requesterId);
  const toAdmin = (why: string): Route => ({ route: "admin", approverIds: admins, why });
  if (!x.managerId || x.managerId === x.requesterId) return toAdmin("Nobody is above them on the org chart.");
  if (x.adminApproverIds.includes(x.managerId)) return toAdmin("They report to Accounts or Admin.");
  if (x.managerCapPaise > 0 && x.extraPaise > x.managerCapPaise) return toAdmin("More than a manager may approve.");
  return { route: "manager", approverIds: [x.managerId], why: "Their manager on the org chart." };
}

export const APPROVAL_STATES = {
  pending: "Waiting for approval",
  approved: "Approved",
  rejected: "Refused",
  correction: "Sent back to correct",
  superseded: "Replaced by a newer request",
  withdrawn: "Withdrawn",
} as const;
export type ApprovalState = keyof typeof APPROVAL_STATES;

/** What a limit says on the screen, never "₹0" for "no limit". */
export function limitWords(r: Pick<LimitRevision, "amountPaise" | "carryForward" | "carryMonths"> | null, money: (p: number) => string): string {
  if (!r) return "Not set";
  if (r.amountPaise === null) return "No limit";
  return `${money(r.amountPaise)} a month${r.carryForward ? `, unused kept ${r.carryMonths} month${r.carryMonths === 1 ? "" : "s"}` : ""}`;
}

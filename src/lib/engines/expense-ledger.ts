/**
 * THE EXPENSE LEDGER — one salesman's money, line by line, and what was paid.
 *
 * Every figure on the Expenses ledger is DERIVED here from two lists: the
 * expense lines (`mbos_expenses`, read through `lib/expense-money-sql.ts`) and
 * the reimbursements actually handed over (`mbos_expense_payouts`). Nothing is
 * stored beside them, so nothing can disagree with them.
 *
 * EVERY MONTH SETTLES ON ITS OWN. A line belongs to the month of the day the
 * money was spent, whenever it was decided or paid. A payment records which
 * month it settles (`mbos_expense_payout_months`), and money for one month
 * never reduces another: not what is owed, and not an excess either, which
 * stays on its own month as an advance.
 *
 * A PAYOUT IS PAID AGAINST A MONTH'S BALANCE, never against one bill. Which
 * lines of that month it covered is worked out OLDEST FIRST on every read, so
 * the per-line "paid / part paid / unpaid" is a reading of the month's balance
 * rather than a second record of it.
 *
 * Pure, like every engine: no I/O, no clock.
 */
import { endOfMonth } from "@/lib/business-date";

export type LedgerLineState =
  | "allowance"
  | "pending"
  | "approved"
  | "partially_approved"
  | "rejected";

export type LedgerLine = {
  id: string;
  /** `YYYY-MM-DD` — the day the money was spent. */
  day: string;
  /** Tie-break inside a day: when it was logged. Any sortable text. */
  loggedAt: string | null;
  allowance: boolean;
  state: LedgerLineState;
  /** What he asked for (or, on an allowance, what it is worth). */
  claimedPaise: number;
  /** What the policy allows on it; null where the day has not been priced. */
  eligiblePaise: number | null;
  /** What the manager allowed, where it was decided. */
  approvedAmountPaise: number | null;
};

export type LedgerPayout = {
  id: string;
  /** `YYYY-MM-DD`. */
  paidOn: string;
  amountPaise: number;
  /** A voided payout is shown and never counted. */
  voided: boolean;
  /** The months it settles. Together they are the whole of `amountPaise`. */
  months: MonthShare[];
};

export type MonthShare = {
  /** `YYYY-MM`. */
  month: string;
  amountPaise: number;
};

/** Inclusive `YYYY-MM-DD` bounds; null is all time. */
export type LedgerPeriod = { from: string; to: string } | null;

export const monthOfDay = (day: string): string => day.slice(0, 7);

/** Every day of the month is inside the period. */
export function coversMonth(p: LedgerPeriod, month: string): boolean {
  return !p || (p.from <= `${month}-01` && p.to >= endOfMonth(month));
}

/** Some day of the month is inside the period. */
export function touchesMonth(p: LedgerPeriod, month: string): boolean {
  return !p || (p.from <= endOfMonth(month) && p.to >= `${month}-01`);
}

const dayInside = (p: LedgerPeriod, day: string) =>
  !p || (day >= p.from && day <= p.to);

/** What the line is worth to him once decided — 0 while waiting or refused. */
export function payablePaise(l: LedgerLine): number {
  if (l.allowance) return l.claimedPaise;
  if (l.state === "approved") return l.approvedAmountPaise ?? l.claimedPaise;
  if (l.state === "partially_approved") return l.approvedAmountPaise ?? 0;
  return 0;
}

/**
 * What was asked for and NOT allowed: the whole of a refused line, the cut on
 * a part-approved one. Never negative — a flat hotel rate can pay more than
 * the bill, and that is not a negative refusal.
 */
export function disallowedPaise(l: LedgerLine): number {
  if (l.allowance || l.state === "pending") return 0;
  if (l.state === "rejected") return l.claimedPaise;
  return Math.max(0, l.claimedPaise - payablePaise(l));
}

export type Eligibility =
  /** Earned by the work log; the policy computed it. */
  | "allowance"
  /** The day has not been worked out against the policy yet. */
  | "unpriced"
  /** The policy allows nothing on it. */
  | "not_eligible"
  /** The policy allows some of it. */
  | "over_policy"
  /** The policy allows all of it. */
  | "within";

/** The policy's own verdict on a line — before any person decided anything. */
export function eligibilityOf(l: LedgerLine): Eligibility {
  if (l.allowance) return "allowance";
  if (l.eligiblePaise === null) return "unpriced";
  if (l.eligiblePaise <= 0 && l.claimedPaise > 0) return "not_eligible";
  if (l.eligiblePaise < l.claimedPaise) return "over_policy";
  return "within";
}

function lineOrder(a: LedgerLine, b: LedgerLine): number {
  if (a.day !== b.day) return a.day < b.day ? -1 : 1;
  const x = a.loggedAt ?? "";
  const y = b.loggedAt ?? "";
  if (x !== y) return x < y ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export type PayStatus = "paid" | "part_paid" | "unpaid" | "nothing_to_pay";

export type Allocation = {
  /** How much of each payable line its own month's payments have covered. */
  paidByLine: Map<string, number>;
  /** Paid beyond what is payable, month by month. Never carried across. */
  advanceByMonth: Map<string, number>;
};

/** What the counted payouts put against each month. */
export function paidByMonth(payouts: LedgerPayout[]): Map<string, number> {
  const months = new Map<string, number>();
  for (const p of payouts) {
    if (p.voided) continue;
    for (const s of p.months)
      months.set(s.month, (months.get(s.month) ?? 0) + s.amountPaise);
  }
  return months;
}

/** Spread each month's payments over that month's payable lines, oldest first. */
export function allocatePayouts(
  lines: LedgerLine[],
  payouts: LedgerPayout[],
): Allocation {
  const left = paidByMonth(payouts);
  const paidByLine = new Map<string, number>();
  for (const l of [...lines].sort(lineOrder)) {
    const owed = payablePaise(l);
    if (owed <= 0) continue;
    const month = monthOfDay(l.day);
    const available = left.get(month) ?? 0;
    const take = Math.min(owed, available);
    paidByLine.set(l.id, take);
    if (take) left.set(month, available - take);
  }
  return {
    paidByLine,
    advanceByMonth: new Map([...left].filter(([, n]) => n > 0)),
  };
}

export function payStatusOf(l: LedgerLine, alloc: Allocation): PayStatus {
  const owed = payablePaise(l);
  if (owed <= 0) return "nothing_to_pay";
  const paid = alloc.paidByLine.get(l.id) ?? 0;
  if (paid >= owed) return "paid";
  return paid > 0 ? "part_paid" : "unpaid";
}

export type LedgerTotals = {
  /** Expenses he logged — allowances not included. */
  claimedPaise: number;
  claimedCount: number;
  /** Logged expenses allowed, at the amount allowed. */
  approvedPaise: number;
  approvedCount: number;
  partCount: number;
  /** Asked for and not allowed: refusals plus the cuts on part approvals. */
  disallowedPaise: number;
  refusedPaise: number;
  refusedCount: number;
  /** Logged and nobody has decided yet. */
  pendingPaise: number;
  pendingCount: number;
  /** Logged expenses the policy allows nothing on. */
  notEligibleCount: number;
  /** Logged expenses over what the policy allows, by how much in total. */
  overPolicyPaise: number;
  overPolicyCount: number;
  /** Earned by the work log. */
  allowancePaise: number;
  allowanceCount: number;
  /** Approved + allowances: what he is owed in all. */
  payablePaise: number;
  /** Paid against the period's own lines, whenever it was handed over. */
  paidPaise: number;
  /** Owed on the period's lines and not yet paid. */
  duePaise: number;
  /** Paid beyond what a month is owed; stays on that month. */
  advancePaise: number;
};

/**
 * The figures for one period. Give it EVERY line and payout he has and say
 * which period: it never narrows by the day a payment was made, because what
 * a payment counts towards is the month it settles.
 *
 * `paid` and `due` are read line by line, so a day or a week shows only what
 * belongs to the expenses dated in it. A whole month inside the period also
 * counts its excess, so a month view shows everything paid against it. A
 * range or all time adds the months up and never nets one against another.
 */
export function ledgerTotals(
  allLines: LedgerLine[],
  payouts: LedgerPayout[],
  period: LedgerPeriod = null,
): LedgerTotals {
  const alloc = allocatePayouts(allLines, payouts);
  const lines = allLines.filter((l) => dayInside(period, l.day));
  const t: LedgerTotals = {
    claimedPaise: 0,
    claimedCount: 0,
    approvedPaise: 0,
    approvedCount: 0,
    partCount: 0,
    disallowedPaise: 0,
    refusedPaise: 0,
    refusedCount: 0,
    pendingPaise: 0,
    pendingCount: 0,
    notEligibleCount: 0,
    overPolicyPaise: 0,
    overPolicyCount: 0,
    allowancePaise: 0,
    allowanceCount: 0,
    payablePaise: 0,
    paidPaise: 0,
    duePaise: 0,
    advancePaise: 0,
  };
  for (const l of lines) {
    const owed = payablePaise(l);
    const paid = alloc.paidByLine.get(l.id) ?? 0;
    t.payablePaise += owed;
    t.paidPaise += paid;
    t.duePaise += owed - paid;
    if (l.allowance) {
      t.allowancePaise += l.claimedPaise;
      t.allowanceCount += 1;
      continue;
    }
    t.claimedPaise += l.claimedPaise;
    t.claimedCount += 1;
    t.disallowedPaise += disallowedPaise(l);
    const e = eligibilityOf(l);
    if (e === "not_eligible") t.notEligibleCount += 1;
    if (e === "over_policy") {
      t.overPolicyCount += 1;
      t.overPolicyPaise += l.claimedPaise - (l.eligiblePaise ?? 0);
    }
    if (l.state === "pending") {
      t.pendingPaise += l.claimedPaise;
      t.pendingCount += 1;
    } else if (l.state === "rejected") {
      t.refusedPaise += l.claimedPaise;
      t.refusedCount += 1;
    } else {
      t.approvedPaise += payablePaise(l);
      t.approvedCount += 1;
      if (l.state === "partially_approved") t.partCount += 1;
    }
  }
  for (const [month, extra] of alloc.advanceByMonth) {
    if (!coversMonth(period, month)) continue;
    t.advancePaise += extra;
    t.paidPaise += extra;
  }
  return t;
}

export type StatementEntry =
  | {
      kind: "line";
      month: string;
      day: string;
      line: LedgerLine;
      creditPaise: number;
      balancePaise: number;
    }
  | {
      kind: "payout";
      month: string;
      day: string;
      payout: LedgerPayout;
      /** The part of the payment that settles this month. */
      sharePaise: number;
      debitPaise: number;
      balancePaise: number;
    };

/**
 * The statement, month by month: each month's lines and the payments that
 * settle it, in date order, with what that month is still owed after each. THE
 * BALANCE STARTS AGAIN EVERY MONTH. A payment appears in each month it
 * settles, for that month's share, under the day it was actually made. A line
 * counts at what it is PAYABLE — a waiting or refused line moves nothing, and
 * is still listed so the statement explains itself. On one day lines come
 * before payments. A voided payment is listed and moves nothing.
 */
export function statement(
  lines: LedgerLine[],
  payouts: LedgerPayout[],
): StatementEntry[] {
  type Item = {
    month: string;
    day: string;
    rank: number;
    key: string;
    line?: LedgerLine;
    payout?: LedgerPayout;
    share?: number;
  };
  const items: Item[] = [
    ...lines.map((l) => ({
      month: monthOfDay(l.day),
      day: l.day,
      rank: 0,
      key: `${l.loggedAt ?? ""}|${l.id}`,
      line: l,
    })),
    ...payouts.flatMap((p) =>
      p.months.map((m) => ({
        month: m.month,
        day: p.paidOn,
        rank: 1,
        key: p.id,
        payout: p,
        share: m.amountPaise,
      })),
    ),
  ];
  const by = <T extends string | number>(a: T, b: T) =>
    a < b ? -1 : a > b ? 1 : 0;
  items.sort(
    (a, b) =>
      by(a.month, b.month) ||
      by(a.day, b.day) ||
      by(a.rank, b.rank) ||
      by(a.key, b.key),
  );
  let balance = 0;
  let month = "";
  return items.map((it) => {
    if (it.month !== month) {
      month = it.month;
      balance = 0;
    }
    if (it.line) {
      const credit = payablePaise(it.line);
      balance += credit;
      return {
        kind: "line",
        month,
        day: it.day,
        line: it.line,
        creditPaise: credit,
        balancePaise: balance,
      };
    }
    const p = it.payout!;
    const debit = p.voided ? 0 : it.share!;
    balance -= debit;
    return {
      kind: "payout",
      month,
      day: it.day,
      payout: p,
      sharePaise: it.share!,
      debitPaise: debit,
      balancePaise: balance,
    };
  });
}

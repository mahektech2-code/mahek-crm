/* ---------------------------------------------------------------------------
 * REGULAR BILLS — pure. Rent, electricity, internet: what Tally shows being
 * paid every month, what it usually comes to, and whether this month's has
 * been paid. See "Regular bills" in docs/agents/expenses.md.
 * ------------------------------------------------------------------------- */

export type BillPayment = { date: string; amountPaise: number };
export type MonthOf = { month: string; paise: number; count: number };
export type RegularState = "paid" | "higher" | "short" | "late" | "due";

export type RegularBill = {
  /** Oldest first, the current month last. */
  months: MonthOf[];
  /** What a month usually comes to. Null: it varies too much to say. */
  usualPaise: number | null;
  /** How many payments a month usually has. */
  usualCount: number;
  /** The last day of the month it is usually paid by. Null: it varies. */
  byDay: number | null;
  state: RegularState;
  /** `short` only: how many of the usual payments have not been made. */
  missing: number;
};

export type RegularRules = { higherPercent: number; graceDays: number; maxPerMonth: number };

const addMonths = (month: string, n: number) => {
  const d = new Date(`${month}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
};
/** The last `n` months, the current one last. */
export const lastMonths = (today: string, n: number) => Array.from({ length: n }, (_, i) => addMonths(today.slice(0, 7), i - n + 1));
const mid = (ns: number[]) => [...ns].sort((a, b) => a - b)[Math.floor(ns.length / 2)];

/** Paid in each of the three months before this one, a few times at most. */
export function repeatsMonthly(payments: BillPayment[], today: string, maxPerMonth: number): boolean {
  return lastMonths(today, 4).slice(0, 3).every((m) => {
    const n = payments.filter((p) => p.date.startsWith(m)).length;
    return n > 0 && n <= maxPerMonth;
  });
}

/** `said`: what Accounts said when they added it, which wins over what the months show. */
export function readRegular(payments: BillPayment[], today: string, rules: RegularRules, said: { usualPaise?: number | null; byDay?: number | null } = {}): RegularBill {
  const months = lastMonths(today, 4).map((month) => {
    const of = payments.filter((p) => p.date.startsWith(month));
    return { month, paise: of.reduce((a, p) => a + p.amountPaise, 0), count: of.length };
  });
  const before = months.slice(0, 3).filter((m) => m.count > 0);
  const now = months[3];
  const middle = before.length ? mid(before.map((m) => m.paise)) : null;
  const steady = middle !== null && before.length >= 2 && before.every((m) => Math.abs(m.paise - middle) * 100 <= middle * rules.higherPercent);
  const usualPaise = said.usualPaise ?? (steady ? middle : null);
  const usualCount = before.length ? Math.min(...before.map((m) => m.count)) : 1;
  const lastDay = before.length ? Math.max(...before.map((m) => Math.max(...payments.filter((p) => p.date.startsWith(m.month)).map((p) => Number(p.date.slice(8, 10)))))) : null;
  const deadline = said.byDay ?? lastDay;
  const past = deadline !== null && Number(today.slice(8, 10)) > deadline + rules.graceDays;
  /* Several bills in one ledger are only counted short where the count itself is steady. */
  const counts = before.length >= 2 && before.every((m) => m.count === usualCount);
  const missing = counts && usualPaise !== null && now.paise < usualPaise ? Math.max(0, usualCount - now.count) : 0;
  const state: RegularState =
    now.count === 0 ? (past ? "late" : "due") : usualPaise !== null && (now.paise - usualPaise) * 100 > usualPaise * rules.higherPercent ? "higher" : missing && past ? "short" : "paid";
  return { months, usualPaise, usualCount, byDay: said.byDay ?? (usualPaise !== null ? lastDay : null), state, missing: state === "short" ? missing : 0 };
}

export const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;

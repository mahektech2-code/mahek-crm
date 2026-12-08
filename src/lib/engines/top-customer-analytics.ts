/* ---------------------------------------------------------------------------
 * The figures behind the CRM's Top customers tab. PURE: bills and the business
 * date go in, numbers come out.
 *
 * Months are `YYYY-MM`, money is paise, and sales are BILLS by bill date.
 * The current month is only ever compared with the same calendar days of an
 * earlier month — eight days against thirty would show everybody collapsing.
 * ------------------------------------------------------------------------- */

import { addMonths } from "../business-date";

/** One day's bills for one customer. */
export type BillDay = { date: string; value: number; bills: number };

export type MonthFigure = { month: string; value: number; bills: number };

/** A month's total, optionally only up to a day of the month (31 = whole). */
export function monthFigure(days: BillDay[], month: string, uptoDay = 31): MonthFigure {
  let value = 0;
  let bills = 0;
  for (const d of days) {
    if (d.date.slice(0, 7) !== month || Number(d.date.slice(8, 10)) > uptoDay) continue;
    value += d.value;
    bills += d.bills;
  }
  return { month, value, bills };
}

/** Percentage change, or null where there is nothing to compare against. */
export function changePercent(current: number, previous: number): number | null {
  return previous > 0 ? ((current - previous) / previous) * 100 : null;
}

/** Twelve months ending with `month`, oldest first. */
export function trend(days: BillDay[], month: string, uptoDay: number): MonthFigure[] {
  return Array.from({ length: 12 }, (_, i) => {
    const m = addMonths(month, i - 11);
    return monthFigure(days, m, m === month ? uptoDay : 31);
  });
}

/**
 * Averages over completed months ending at `lastMonth`: up to twelve, counting
 * from the customer's first bill, zero months included.
 */
export function averages(days: BillDay[], lastMonth: string) {
  const first = days.reduce<string | null>((a, d) => (a === null || d.date < a ? d.date : a), null);
  let months = 0;
  let value = 0;
  let bills = 0;
  for (let i = 0; i < 12 && first !== null; i++) {
    const m = addMonths(lastMonth, -i);
    if (m < first.slice(0, 7)) break;
    const f = monthFigure(days, m);
    months++;
    value += f.value;
    bills += f.bills;
  }
  const enough = months >= 3;
  return {
    months,
    bills,
    avgBill: bills >= 3 ? Math.round(value / bills) : null,
    avgMonth: enough ? Math.round(value / months) : null,
    billsPerMonth: enough ? bills / months : null,
  };
}

/** Fewer bills than this this month and a projection is not offered. */
export const MIN_BILLS_TO_PROJECT = 3;
export const MIN_DAYS_TO_PROJECT = 3;

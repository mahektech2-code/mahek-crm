/* ---------------------------------------------------------------------------
 * A DAY SOMEBODY WORKED WHILE ON APPROVED LEAVE ("LW"). HR decides what
 * happens to that leave. PURE and client-safe: the register's buttons and the
 * server read the same words.
 *
 * Two of the choices GIVE LEAVE BACK (cancelled for the day, or cut to half a
 * day). The leave request is never edited: `withLeaveReturned` takes the
 * returned days off on the way to payroll, balances and the register.
 * ------------------------------------------------------------------------- */

export const LEAVE_DAY_CHOICES = ["cancel_leave", "half_leave", "comp_off", "extra_pay", "none"] as const;
export type LeaveDayChoice = (typeof LEAVE_DAY_CHOICES)[number];

export const LEAVE_DAY_WORDS: Record<LeaveDayChoice, string> = {
  cancel_leave: "Leave cancelled for this day",
  half_leave: "Changed to half-day leave",
  comp_off: "Leave kept, comp-off given",
  extra_pay: "Leave kept, extra-day pay",
  none: "Leave kept, no compensation",
};

export const isLeaveDayChoice = (v: unknown): v is LeaveDayChoice => (LEAVE_DAY_CHOICES as readonly unknown[]).includes(v);

/** Days of leave a choice gives back. */
export const daysReturned = (c: string): number => (c === "cancel_leave" ? 1 : c === "half_leave" ? 0.5 : 0);

/** One day of one leave request that was given back. */
export type ReturnedDay = { employeeId: string; date: string; leaveRef: string; choice: string };

/**
 * The requests with their returned days taken off. Unpaid days go back first,
 * so a person who worked is never left worse paid than they were. `returned`
 * lists the dates that are no longer full days of leave.
 */
export function withLeaveReturned<T extends { id: string; days: number; paid: number | null; unpaid: number | null }>(
  leave: T[],
  returns: ReturnedDay[],
): (T & { returned?: string[] })[] {
  if (!returns.length) return leave;
  const round = (n: number) => Math.round(n * 100) / 100;
  return leave.map((r) => {
    const mine = returns.filter((x) => x.leaveRef === r.id && daysReturned(x.choice) > 0);
    if (!mine.length) return r;
    const back = mine.reduce((a, x) => a + daysReturned(x.choice), 0);
    const fromUnpaid = Math.min(Number(r.unpaid ?? 0), back);
    return {
      ...r,
      days: round(Math.max(0, Number(r.days) - back)),
      unpaid: r.unpaid == null ? null : round(Number(r.unpaid) - fromUnpaid),
      paid: r.paid == null ? null : round(Math.max(0, Number(r.paid) - (back - fromUnpaid))),
      returned: mine.map((x) => x.date),
    };
  });
}

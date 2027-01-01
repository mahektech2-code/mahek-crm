/* ---------------------------------------------------------------------------
 * A person's weekly off — PURE. The record keeps every change with the date it
 * applies from, so a new day moves nothing before that date. Nothing recorded
 * means "not set": working hours and the holiday calendar decide, as before.
 * ------------------------------------------------------------------------- */
import { addDaysISO, weekdayOf } from "../time";

export type WeeklyOffPeriod = { from: string; days: string[] };
export type WeeklyOffHistory = WeeklyOffPeriod[] | null | undefined;

/** Monday first, as the form offers them. */
export const OFF_DAY_CHOICES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** The weekdays off on a date, or null where none had been set by then. */
export function weeklyOffOn(history: WeeklyOffHistory, date: string): string[] | null {
  let found: WeeklyOffPeriod | null = null;
  for (const p of history ?? []) if (p.from <= date && (!found || p.from >= found.from)) found = p;
  return found ? found.days : null;
}

/** Whether a date is a working day: the weekly off where set, else the hours. */
export function worksOn(history: WeeklyOffHistory, date: string, hasTimings: boolean, hasRow: boolean): boolean {
  const off = weeklyOffOn(history, date);
  return off ? !off.includes(weekdayOf(date)) : !hasTimings || hasRow;
}

/** Whether somebody's own working hours (not a filled-in day) cover a date. */
export function hoursCover(timings: Map<string, { filled?: boolean }>, employeeId: string, date: string): boolean {
  const row = timings.get(`${employeeId}|${weekdayOf(date)}`);
  return !!row && !row.filled;
}

const sameDays = (a: string[], b: string[]) => a.length === b.length && a.every((d) => b.includes(d));

/** The history with `days` applying from `from`; later entries are replaced. */
export function withWeeklyOff(history: WeeklyOffHistory, from: string, days: string[]): WeeklyOffPeriod[] {
  const kept = (history ?? []).filter((p) => p.from < from).sort((a, b) => a.from.localeCompare(b.from));
  const ordered = OFF_DAY_CHOICES.filter((d) => days.includes(d));
  const last = kept.at(-1);
  return last && sameDays(last.days, ordered) ? kept : [...kept, { from, days: ordered }];
}

/** Every weekly-off date between two dates, inclusive. */
export function weeklyOffDates(history: WeeklyOffHistory, from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDaysISO(d, 1)) if (weeklyOffOn(history, d)?.includes(weekdayOf(d))) out.push(d);
  return out;
}

/* ---------------------------------------------------------------------------
 * THE TOUR SCHEDULER'S RULES. Pure.
 * ------------------------------------------------------------------------- */

import { addDays, type BusinessDate } from "../business-date";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export type Span = { from: string; to: string; label: string };

/** What stands in the way of these dates, in words. Any of them blocks the save. */
export function clashesWith(from: string, to: string, items: readonly Span[]): string[] {
  return items.filter((i) => i.from <= to && i.to >= from).map((i) => i.label);
}

/* A date box reports every keystroke, so a year arrives as 0002, then 0020,
   then 0202 before it is 2026. Those are not dates yet. */
const WHOLE = /^20\d{2}-\d{2}-\d{2}$/;

/** The dates of a tour, at most `limit` of them. None while a date is half typed. */
export function tourDates(from: string, to: string, limit = 62): string[] {
  const out: string[] = [];
  if (!WHOLE.test(from) || !WHOLE.test(to)) return out;
  for (let d = from; d <= to && out.length < limit; d = addDays(d as BusinessDate, 1)) out.push(d);
  return out;
}

/**
 * Why a tour HR is adding AFTER the fact may not be saved, or null. It has to be
 * over, he must have come back after he left, and no longer ago than allowed.
 */
export function pastTourRefusal(a: {
  from: string;
  to: string;
  leftAt: string;
  backAt: string;
  today: string;
  withinDays: number;
}): string | null {
  if (!DAY.test(a.from) || !DAY.test(a.to) || a.to < a.from) return "Check the dates.";
  if (!TIME.test(a.leftAt) || !TIME.test(a.backAt)) return "Give the time he left home and the time he came back.";
  if (a.from === a.to && a.backAt <= a.leftAt) return "He cannot have come back before he left.";
  if (a.to >= a.today) return "A past tour must have ended before today.";
  const oldest = addDays(a.today as BusinessDate, -a.withinDays);
  if (a.to < oldest) return `Too old. A past tour can be added up to ${a.withinDays} days after he came back (${oldest} or later).`;
  return null;
}

/** Modes whose money comes from a distance or a fare, so a day with no record needs one typed. */
export function needsTravelAmount(mode: string): boolean {
  return mode === "own_bike" || mode === "own_car" || mode === "public_transport";
}

import { localMinutesSince } from "@/lib/business-date";

/* ---------------------------------------------------------------------------
 * ONE TOUR, ONE DATE: from when to when was he away — PURE, no I/O.
 *
 * Attendance says when he was on duty; it does not say when he was away. A
 * salesman on tour punches out in the evening and is still out, so on a tour
 * date the meal rules are fed the trip's own times instead of the punches.
 *
 *   departure date   from the start time to midnight
 *   every date between  the whole day
 *   return date      midnight to the return time
 *
 * A tour still open is counted only up to `now`, so a meal is never paid before
 * its time, and never past the last date the tour was approved for.
 * ------------------------------------------------------------------------- */

export type TourDayClock = { departedMinutes: number; returnedMinutes: number };

export function tourDayClock(args: {
  day: string;
  startedAt: Date | string;
  endedAt: Date | string | null;
  /** The last date the tour was approved for. */
  endDate: string;
  now: Date;
}): TourDayClock | null {
  if (args.day > args.endDate) return null;
  const on = args.day as Parameters<typeof localMinutesSince>[0];
  const start = localMinutesSince(on, args.startedAt);
  const end = localMinutesSince(on, args.endedAt ?? args.now);
  if (start === null || end === null) return null;
  const from = Math.max(0, start);
  const to = Math.min(24 * 60, end);
  return to > from ? { departedMinutes: from, returnedMinutes: to } : null;
}

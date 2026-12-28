import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { APP_TIMEZONE, addDays, calendarDate, type BusinessDate } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import { tourDayClock, type TourDayClock } from "@/lib/engines/tour-days";
import { today } from "@/lib/recompute";
import { tourApprovedSql } from "./tour-service";

/* ---------------------------------------------------------------------------
 * THE TRIP'S ACTUAL TIMES, as the expense engine needs them.
 *
 * `mbos_tours.start_date`/`end_date` are the PLAN. `started_at`/`ended_at` are
 * when he really left and came back, and only where they are recorded — and the
 * date is on or after `mbos.expenses.tourMealsFrom` — do they replace the punch
 * times for meals. Blank switches the rule off, so no earlier day is repriced.
 * ------------------------------------------------------------------------- */

export async function tourMealsFrom(): Promise<string | null> {
  return (await getConfig())["mbos.expenses.tourMealsFrom"] || null;
}

type TripRow = { tourId: string; startedAt: string; endedAt: string | null; endDate: string };

/** His approved trip covering this date, with the away-times for it. */
export async function tripClockFor(
  userId: string,
  day: string,
  now: Date = new Date(),
): Promise<(TourDayClock & { tourId: string }) | null> {
  const from = await tourMealsFrom();
  if (!from || day < from) return null;
  const rows = await db.execute<TripRow>(sql`
    select t.id as "tourId", t.started_at as "startedAt", t.ended_at as "endedAt",
           coalesce(t.ended_on, t.end_date)::text as "endDate"
      from mbos_tours t
     where t.user_id = ${userId}
       and t.started_at is not null
       and (t.started_at at time zone ${APP_TIMEZONE})::date <= ${day}::date
       and t.end_date >= ${day}::date
       and ${tourApprovedSql(sql`t.id`)}
     order by t.started_at desc
  `);
  for (const t of rows) {
    const clock = tourDayClock({ day, startedAt: t.startedAt, endedAt: t.endedAt, endDate: t.endDate, now });
    if (clock) return { ...clock, tourId: t.tourId };
  }
  return null;
}

/** Every date in `[since, today]` that some recorded trip covers. */
export async function tripDaysSince(since: string): Promise<{ userId: string; day: string }[]> {
  const from = await tourMealsFrom();
  if (!from) return [];
  const floor = since > from ? since : from;
  const now = await today();
  const rows = await db.execute<{ userId: string } & TripRow>(sql`
    select t.user_id as "userId", t.id as "tourId", t.started_at as "startedAt",
           t.ended_at as "endedAt", coalesce(t.ended_on, t.end_date)::text as "endDate"
      from mbos_tours t
     where t.started_at is not null
       and t.end_date >= ${floor}::date
       and ${tourApprovedSql(sql`t.id`)}
  `);
  return rows.flatMap((t) =>
    tripDates(t.startedAt, t.endedAt, t.endDate, floor, now).map((day) => ({ userId: t.userId, day })),
  );
}

/** The dates a trip touches, clipped to `[floor, today]` and the approved end. */
export function tripDates(
  startedAt: string | Date,
  endedAt: string | Date | null,
  endDate: string,
  floor: string,
  todayIs: string,
): string[] {
  const first = calendarDate(new Date(startedAt));
  const back = endedAt ? calendarDate(new Date(endedAt)) : todayIs;
  const last = [back, endDate, todayIs].sort()[0]!;
  const days: string[] = [];
  for (let d = first > floor ? first : floor; d <= last; d = addDays(d as BusinessDate, 1)) days.push(d);
  return days;
}

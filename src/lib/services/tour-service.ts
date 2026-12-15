import "server-only";
import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";

/* ---------------------------------------------------------------------------
 * OUTSTATION TOURS — the one reading of "is he on an approved tour".
 *
 * `mbos_tours` carries no status: a tour is approved because its latest
 * approval row says so (see `mbos_approvals` in schema.ts). An approved tour
 * that has not ended covers `start_date .. coalesce(ended_on, end_date)`; on
 * those days his working day may stay open to `mbos.attendance.tourMaxDayHours`
 * and being away from base is expected. Every place that asks — the positions
 * route, the Journeys screens, the handset's payload — asks through here, so
 * the rule cannot be spelled twice. docs/agents/app-ids-and-journeys.md,
 * OUTSTATION TOURS.
 * ------------------------------------------------------------------------- */

/** The latest approval state of a tour, as text: `pending`, `approved`, … */
export function tourStateSql(tourId: SQL): SQL {
  return sql`(select ap.state::text from mbos_approvals ap
               where ap.subject_id = ${tourId} and ap.type = 'tour'
               order by ap.step_index desc, ap.updated_at desc limit 1)`;
}

/** True where the tour's latest decision is a yes (in full or in part). */
export function tourApprovedSql(tourId: SQL): SQL {
  return sql`coalesce(${tourStateSql(tourId)} in ('approved', 'partially_approved'), false)`;
}

/**
 * The advance APPROVED, in paise, or null until somebody approves: the
 * approval's amount, or — approved without one — what was asked.
 */
export function tourAdvanceSql(tourId: SQL, estimatedCostPaise: SQL): SQL {
  return sql`(select case
                 when ap.state::text = 'partially_approved' then ap.approved_amount_paise
                 when ap.state::text = 'approved' then coalesce(ap.approved_amount_paise, ${estimatedCostPaise})
                 else null end
               from mbos_approvals ap
              where ap.subject_id = ${tourId} and ap.type = 'tour'
              order by ap.step_index desc, ap.updated_at desc limit 1)::bigint`;
}

/** The last day a tour covers: the day he came home, or the planned end. */
export function tourLastDaySql(alias: string): SQL {
  return sql.raw(`coalesce(${alias}.ended_on, ${alias}.end_date)`);
}

/**
 * Which of these days an APPROVED, not-ended tour of his covers. One query for
 * any number of days — the positions route asks it for every open session in
 * a batch.
 */
export async function approvedTourDays(userId: string, days: readonly string[]): Promise<Set<string>> {
  const wanted = [...new Set(days.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))];
  if (!wanted.length) return new Set();
  const rows = await db.execute<{ day: string }>(sql`
    select d.day::text as day
      from unnest(${`{${wanted.join(",")}}`}::date[]) as d(day)
     where exists (
       select 1 from mbos_tours t
        where t.user_id = ${userId}
          and t.start_date <= d.day
          and ${tourLastDaySql("t")} >= d.day
          and ${tourApprovedSql(sql`t.id`)}
     )
  `);
  return new Set((rows as unknown as { day: string }[]).map((r) => r.day));
}

/** Is he on an approved tour on this day. */
export async function isOnApprovedTour(userId: string, day: string): Promise<boolean> {
  return (await approvedTourDays(userId, [day])).has(day);
}

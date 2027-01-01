import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { getConfig } from "@/lib/config/store";
import type { Policy, TourTimings } from "@/lib/engines/expense-policy";
import { policyOn } from "@/lib/engines/expense-policy";
import { tourTimings } from "@/lib/engines/tour-settlement";
import { policyOfSet, policySetForUser, setRulesOn } from "./expense-policy-set-service";
import { tourApprovedSql, tourLastDaySql } from "./tour-service";

/* ---------------------------------------------------------------------------
 * WHICH TOURS RUN UNDER THE TOUR EXPENSE RULES.
 *
 * `mbos.tours.rulesFrom` is the switch: an approved tour STARTING on or after
 * it is priced by the tour rules, its money is tagged to the tour and settled
 * by Accounts rather than paid with the month. Blank switches the rules off,
 * and nothing before the date is ever repriced.
 * ------------------------------------------------------------------------- */

export async function tourRulesFrom(): Promise<string | null> {
  return (await getConfig())["mbos.tours.rulesFrom"] || null;
}

export async function commonTourTimings(): Promise<TourTimings | null> {
  const c = await getConfig();
  return tourTimings({
    breakfastLeftBefore: c["mbos.tours.breakfastLeftBefore"],
    lunchLeftBefore: c["mbos.tours.lunchLeftBefore"],
    dinnerLeftBefore: c["mbos.tours.dinnerLeftBefore"],
    breakfastBackAt: c["mbos.tours.breakfastBackAt"],
    lunchBackAt: c["mbos.tours.lunchBackAt"],
    dinnerBackAfter: c["mbos.tours.dinnerBackAfter"],
  });
}

export type RuledTour = { tourId: string; policySetId: string | null };

/** The tour-rules tour covering this date, if there is one. */
export async function ruledTourFor(userId: string, day: string): Promise<RuledTour | null> {
  const from = await tourRulesFrom();
  if (!from) return null;
  const [row] = await db.execute<RuledTour>(sql`
    select t.id as "tourId", t.policy_set_id as "policySetId"
      from mbos_tours t
     where t.user_id = ${userId}
       and t.cancelled_at is null
       and t.start_date >= ${from}::date
       and t.start_date <= ${day}::date
       and ${tourLastDaySql("t")} >= ${day}::date
       and ${tourApprovedSql(sql`t.id`)}
     order by t.start_date desc, t.id
     limit 1
  `);
  return row ?? null;
}

/**
 * The policy a tour date is priced on: the policy set the tour was first priced
 * under, with its rules as they stood on that date.
 */
export async function tourPolicy(tour: RuledTour, userId: string, day: string): Promise<Policy | null> {
  let setId = tour.policySetId;
  if (!setId) {
    setId = (await policySetForUser(userId)).id;
    await db.execute(
      sql`update mbos_tours set policy_set_id = ${setId} where id = ${tour.tourId} and policy_set_id is null`,
    );
  }
  const set = await setRulesOn(setId, day);
  return policyOn([policyOfSet(set ?? (await policySetForUser(userId)))], day);
}

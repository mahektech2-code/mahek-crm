import "server-only";
import { sql } from "drizzle-orm";
import { holidayAppliesSql } from "@/lib/holiday-sql";
import { db } from "@/db";
import { APP_TIMEZONE } from "../business-date";
import { managerScope, onlyMine } from "./sales-service";
import { placeNameSql } from "./place-filter-service";
import { planCityList } from "@/lib/journey-cities";
import { tourAdvanceSql, tourLastDaySql, tourStateSql } from "./tour-service";
import { hometownsOf } from "./hometown-service";
import { policyForUserOn } from "./expense-policy-service";
import { MEALS, ruleFor } from "@/lib/engines/expense-policy";
import { tourDates, type TourNight } from "@/lib/tour-runs";

const IST = sql.raw(`at time zone '${APP_TIMEZONE}'`);

/* ---------------------------------------------------------------------------
 * EVERYTHING AROUND A PLANNED DAY that is not the plan itself.
 *
 * Journeys & visits draws one salesman's days as a calendar, and a calendar
 * that shows only the route is one that lies by omission: a blank Tuesday is a
 * day nobody planned, a day he was on approved leave, a public holiday or a
 * day he punched in and worked anyway, and those are four different
 * conversations. These reads are the other three, plus the day's history and
 * the team-wide summary the overview tab is drawn from.
 *
 * Every read is narrowed by `managerScope`, the same narrowing every other
 * Sales Dashboard list goes through.
 * ------------------------------------------------------------------------- */

export type CalendarAttendance = {
  day: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  withinGeofence: boolean | null;
  workedSeconds: number | null;
  /** Closed by the nightly job rather than by him. */
  autoCheckedOut: boolean;
};

export type CalendarLeave = {
  id: string;
  fromDate: string;
  toDate: string;
  leaveType: string;
  halfDay: boolean;
  reason: string | null;
  /** `pending`, `approved`, `rejected`, or `cancelled`. */
  state: string;
};

export type CalendarTour = {
  id: string;
  startDate: string;
  endDate: string;
  cities: string[];
  purpose: string | null;
  state: string;
};

export type CalendarHoliday = { onDate: string; name: string };

export type CalendarFacts = {
  attendance: CalendarAttendance[];
  leave: CalendarLeave[];
  tours: CalendarTour[];
  holidays: CalendarHoliday[];
};

/** Punch-ins, leave, tours and holidays for one salesman over a window. */
export async function calendarFacts(
  userId: string,
  from: string,
  to: string,
): Promise<CalendarFacts> {
  const scope = await managerScope();
  const mine = onlyMine(scope, "x.user_id");

  const [attendance, leave, tours, holidays] = await Promise.all([
    db.execute(sql`
      select x.day::text as day, x.auto_checked_out as "autoCheckedOut", x.check_in_at as "checkInAt", x.check_out_at as "checkOutAt",
             x.within_geofence as "withinGeofence", x.worked_seconds as "workedSeconds"
        from mbos_attendance_days x
       where x.user_id = ${userId} and x.day between ${from}::date and ${to}::date ${mine}
       order by x.day
    `),
    db.execute(sql`
      select x.id, x.from_date::text as "fromDate", x.to_date::text as "toDate",
             x.leave_type::text as "leaveType", x.half_day as "halfDay", x.reason,
             case when x.cancelled_at is not null then 'cancelled'
                  else coalesce((select ap.state::text from mbos_approvals ap
                                  where ap.subject_id = x.id and ap.type = 'leave'
                                  order by ap.requested_at desc limit 1), 'pending') end as state
        from mbos_leave_requests x
       where x.user_id = ${userId}
         and x.from_date <= ${to}::date and x.to_date >= ${from}::date ${mine}
       order by x.from_date
    `),
    db.execute(sql`
      select x.id, x.start_date::text as "startDate", x.end_date::text as "endDate",
             x.cities, x.purpose,
             coalesce((select ap.state::text from mbos_approvals ap
                        where ap.subject_id = x.id and ap.type = 'tour'
                        order by ap.requested_at desc limit 1), 'pending') as state
        from mbos_tours x
       where x.user_id = ${userId}
         and x.start_date <= ${to}::date and x.end_date >= ${from}::date ${mine}
       order by x.start_date
    `),
    db.execute(sql`
      select h.on_date::text as "onDate", h.name
        from mbos_holidays h
       where h.on_date between ${from}::date and ${to}::date
         and ${holidayAppliesSql("h", sql`${userId}`)}
       order by h.on_date
    `),
  ]);

  return {
    attendance: attendance as unknown as CalendarAttendance[],
    leave: leave as unknown as CalendarLeave[],
    tours: tours as unknown as CalendarTour[],
    holidays: holidays as unknown as CalendarHoliday[],
  };
}

/* ------------------------------------------------------------ the history */

export type JourneyEvent = {
  id: string;
  at: string;
  action: string;
  actorName: string | null;
  /** The plan it names, or null for an office act covering a run of days. */
  planId: string | null;
  /** For a run-of-days act: the first and last day it covered. */
  from: string | null;
  to: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
};

/**
 * What was said about these days, oldest first.
 *
 * A plan row holds only the LATEST answer — a fresh proposal clears the last
 * refusal — so the conversation lives in the audit log: his answers from the
 * handset, the office taking his counter-city or proposing again, and the two
 * run-of-days acts (proposing a period, arranging shops from the office),
 * which are filed against the salesman with the dates they covered.
 */
export async function journeyHistory(
  userId: string,
  planIds: string[],
  from: string,
  to: string,
): Promise<JourneyEvent[]> {
  const scope = await managerScope();
  const ids = planIds.length ? planIds : ["-"];
  const rows = await db.execute(sql`
    select a.id, a.at, a.action, u.name as "actorName",
           case when a.entity_id = ${userId} then null else a.entity_id end as "planId",
           a.after_state->>'from' as "from", a.after_state->>'to' as "to",
           a.before_state as "before", a.after_state as "after"
      from audit_log a
      left join users u on u.id = a.actor_id
     where a.entity_type = 'mbos_journey_plan'
       and (
         a.entity_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
         or (a.entity_id = ${userId}
             and a.action in ('mbos.journey.propose', 'mbos.journey.period')
             and coalesce(a.after_state->>'from', '') <= ${to}
             and coalesce(a.after_state->>'to', a.after_state->>'from', '') >= ${from})
       )
       and exists (select 1 from users me where me.id = ${userId} ${onlyMine(scope, "me.id")})
     order by a.at asc
     limit 600
  `);
  return rows as unknown as JourneyEvent[];
}

/* -------------------------------------------------------- the team summary */

export type TeamPlanDay = {
  userId: string;
  planDate: string;
  dayState: "proposed" | "refused" | "agreed" | "planned";
  city: string | null;
  /** Every city the day names, primary first — `[city]` for a day with one. */
  cities: string[];
  /** The stops' cities, most shops first — see `dayWhere`. */
  shopCities: string[];
  selfPlanned: boolean;
  refusalReason: string | null;
  counterCity: string | null;
  planId: string;
  stops: number;
  visited: number;
  skipped: number;
};

export type TeamVisitDay = {
  userId: string;
  day: string;
  visits: number;
  offPlan: number;
  unverified: number;
};

export type TeamLeaveDay = {
  userId: string;
  fromDate: string;
  toDate: string;
  state: string;
};

export type TeamJourneySummary = {
  plans: TeamPlanDay[];
  visits: TeamVisitDay[];
  leave: TeamLeaveDay[];
  holidays: CalendarHoliday[];
  /** Tours touching the window, refused ones included (the screen decides). */
  tours: TourSummary[];
};

/**
 * Every salesman's days over a window, light enough for a team table: one row
 * per planned day with its stop counts, one per visited day with its visit
 * counts. Never the stops themselves — those are the calendar's.
 */
export async function teamJourneySummary(
  from: string,
  to: string,
): Promise<TeamJourneySummary> {
  const scope = await managerScope();
  const [plans, visits, leave, holidays, tours] = await Promise.all([
    db.execute(sql`
      select p.user_id as "userId", p.plan_date::text as "planDate",
             p.day_state::text as "dayState", p.city, p.cities, p.self_planned as "selfPlanned",
             p.refusal_reason as "refusalReason", p.counter_city as "counterCity",
             p.id as "planId",
             coalesce((
               select array_agg(x.city order by x.n desc, x.city)
                 from (select ${placeNameSql("c", "city", "city")} as city, count(*) as n
                         from mbos_journey_stops s2
                         join customers c on c.id = s2.customer_id
                        where s2.plan_id = p.id
                        group by 1) x
                where x.city is not null
             ), '{}') as "shopCities",
             count(s.id)::int as stops,
             count(s.id) filter (where s.status = 'visited')::int as visited,
             count(s.id) filter (where s.status = 'skipped')::int as skipped
        from mbos_journey_plans p
        left join mbos_journey_stops s on s.plan_id = p.id
       where p.plan_date between ${from}::date and ${to}::date
         ${onlyMine(scope, "p.user_id")}
       group by p.id
       order by p.plan_date
    `),
    db.execute(sql`
      select v.salesman_id as "userId",
             (v.check_in_at ${IST})::date::text as day,
             count(*)::int as visits,
             count(*) filter (where not v.was_planned)::int as "offPlan",
             count(*) filter (where not v.verified)::int as unverified
        from mbos_visits v
       where (v.check_in_at ${IST})::date between ${from}::date and ${to}::date
         ${onlyMine(scope, "v.salesman_id")}
       group by 1, 2
    `),
    db.execute(sql`
      select l.user_id as "userId", l.from_date::text as "fromDate", l.to_date::text as "toDate",
             coalesce((select ap.state::text from mbos_approvals ap
                        where ap.subject_id = l.id and ap.type = 'leave'
                        order by ap.requested_at desc limit 1), 'pending') as state
        from mbos_leave_requests l
       where l.cancelled_at is null
         and l.from_date <= ${to}::date and l.to_date >= ${from}::date
         ${onlyMine(scope, "l.user_id")}
    `),
    db.execute(sql`
      select h.on_date::text as "onDate", h.name from mbos_holidays h
       where h.on_date between ${from}::date and ${to}::date
    `),
    toursBetween(from, to),
  ]);
  return {
    plans: (plans as unknown as Array<Omit<TeamPlanDay, "cities"> & { cities: string[] | null }>).map((p) => ({
      ...p,
      cities: planCityList(p),
    })),
    visits: visits as unknown as TeamVisitDay[],
    leave: (leave as unknown as TeamLeaveDay[]).filter((l) => l.state !== "rejected"),
    holidays: holidays as unknown as CalendarHoliday[],
    tours,
  };
}

/* ------------------------------------------------------------ the tours */

export type TourSummary = {
  id: string;
  userId: string;
  userName: string;
  userInitials: string | null;
  startDate: string;
  endDate: string;
  /** The last day it covers: the day he came home, or the planned end. */
  lastDay: string;
  endedOn: string | null;
  cities: string[];
  nights: TourNight[];
  travelMode: string | null;
  /** The travel mode's label where the id names one. */
  travelModeLabel: string | null;
  purpose: string | null;
  /** When he actually left and came back, as "YYYY-MM-DDTHH:MM" in India; null = not recorded. */
  startedAt: string | null;
  endedAt: string | null;
  /** The advance ASKED (or offered, on a tour the office proposed). */
  estimatedCostPaise: number | null;
  /** `pending` | `approved` | `partially_approved` | `rejected`. */
  state: string;
  /** The advance APPROVED — null until somebody approves. */
  advancePaise: number | null;
  /** The latest approval behind it — what Review tour decides. */
  approvalId: string | null;
  requestedAt: string | null;
  proposedById: string | null;
};

/**
 * Every tour touching a window, one salesman's or the team's — narrowed by
 * `managerScope` like every other list here. The state and the advance are
 * `tour-service.ts`'s, the one reading of them.
 */
export async function toursBetween(from: string, to: string, userId?: string): Promise<TourSummary[]> {
  const scope = await managerScope();
  const rows = await db.execute(sql`
    select t.id, t.user_id as "userId", u.name as "userName", u.initials as "userInitials",
           t.start_date::text as "startDate", t.end_date::text as "endDate",
           ${tourLastDaySql("t")}::text as "lastDay", t.ended_on::text as "endedOn",
           t.cities, t.nights, t.travel_mode as "travelMode",
           (select m.label from mbos_travel_modes m
             where m.id = t.travel_mode or m.key = t.travel_mode limit 1) as "travelModeLabel",
           t.purpose, t.estimated_cost_paise::bigint as "estimatedCostPaise",
           to_char(t.started_at at time zone ${APP_TIMEZONE}, 'YYYY-MM-DD"T"HH24:MI') as "startedAt",
           to_char(t.ended_at at time zone ${APP_TIMEZONE}, 'YYYY-MM-DD"T"HH24:MI') as "endedAt",
           coalesce(${tourStateSql(sql`t.id`)}, 'pending') as state,
           ${tourAdvanceSql(sql`t.id`, sql`t.estimated_cost_paise`)} as "advancePaise",
           (select ap.id from mbos_approvals ap where ap.subject_id = t.id and ap.type = 'tour'
             order by ap.step_index desc, ap.updated_at desc limit 1) as "approvalId",
           (select ap.requested_at from mbos_approvals ap where ap.subject_id = t.id and ap.type = 'tour'
             order by ap.step_index desc, ap.updated_at desc limit 1) as "requestedAt",
           t.proposed_by_id as "proposedById"
      from mbos_tours t
      join users u on u.id = t.user_id
     where t.start_date <= ${to}::date and t.end_date >= ${from}::date
       ${userId ? sql`and t.user_id = ${userId}` : sql``}
       ${onlyMine(scope, "t.user_id")}
     order by t.start_date, u.name
  `);
  return (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
    ...(r as unknown as TourSummary),
    estimatedCostPaise: r.estimatedCostPaise == null ? null : Number(r.estimatedCostPaise),
    advancePaise: r.advancePaise == null ? null : Number(r.advancePaise),
    requestedAt: r.requestedAt == null ? null : new Date(r.requestedAt as string).toISOString(),
    cities: (r.cities as string[] | null) ?? [],
    nights: (r.nights as TourNight[] | null) ?? [],
  }));
}

/** His hometowns' names — what the away-run detection reads. */
export async function hometownNames(userId: string): Promise<string[]> {
  return (await hometownsOf(userId)).map((h) => h.city).filter((c): c is string => Boolean(c?.trim()));
}

export type TourRates = { hotelPerNightPaise: number | null; dailyPaise: number | null };

/**
 * What the expense policy pays him a night and a day, for an advance: the
 * hotel ceiling and the three meals. Null where no policy is in force — the
 * manager types the advance instead.
 */
export async function tourPolicyRates(userId: string, onDate: string, city: string | null): Promise<TourRates | null> {
  const { policy, subject } = await policyForUserOn(userId, onDate, city);
  if (!policy) return null;
  const lodging = ruleFor(policy, "lodging", subject);
  const meals = MEALS.map((meal) => ruleFor(policy, "meal_rate", subject, (r) => r.meal === meal)?.amountPaise ?? null);
  const priced = meals.filter((m): m is number => m != null);
  return {
    hotelPerNightPaise: lodging?.maxPerNightPaise ?? null,
    dailyPaise: priced.length ? priced.reduce((a, b) => a + b, 0) : null,
  };
}

export type TourReviewDay = {
  date: string;
  /** The plan's cities that day, else the tour's own city for it. */
  cities: string[];
  /** Where he sleeps — a town, or null for the last night (home). */
  night: string | null;
  /** Shops picked on the plan that day. */
  shops: number;
};

export type TourReview = {
  tour: TourSummary;
  approvalState: string;
  reason: string | null;
  days: TourReviewDay[];
  shops: number;
  /** Of the shops picked, how many he has not visited in 60 days. */
  staleShops: number;
  rates: TourRates | null;
};

/**
 * One tour request opened for a decision: its days against his plan — the
 * city each day names and the shops he picked — and what the policy would pay.
 * Null where the approval is not a tour, or not in the viewer's team (the
 * tour read is narrowed by `managerScope`).
 */
export async function tourReview(approvalId: string): Promise<TourReview | null> {
  const [ap] = (await db.execute(sql`
    select ap.subject_id as "tourId", ap.state::text as state, ap.reason, t.user_id as "userId",
           t.start_date::text as "startDate", t.end_date::text as "endDate"
      from mbos_approvals ap
      join mbos_tours t on t.id = ap.subject_id
     where ap.id = ${approvalId} and ap.type = 'tour'
  `)) as unknown as Array<{ tourId: string; state: string; reason: string | null; userId: string; startDate: string; endDate: string }>;
  if (!ap) return null;
  const tour = (await toursBetween(ap.startDate, ap.endDate, ap.userId)).find((t) => t.id === ap.tourId);
  if (!tour) return null;

  const plans = (await db.execute(sql`
    select p.plan_date::text as date, p.city, p.cities,
           count(s.id)::int as shops,
           count(s.id) filter (where not exists (
             select 1 from mbos_visits v
              where v.customer_id = s.customer_id
                and v.check_in_at >= now() - interval '60 days'))::int as stale
      from mbos_journey_plans p
      left join mbos_journey_stops s on s.plan_id = p.id
     where p.user_id = ${tour.userId}
       and p.plan_date between ${tour.startDate}::date and ${tour.endDate}::date
     group by p.id
  `)) as unknown as Array<{ date: string; city: string | null; cities: string[] | null; shops: number; stale: number }>;
  const byDate = new Map(plans.map((p) => [p.date, p]));

  const dates = tourDates(tour.startDate, tour.endDate);
  const nights = new Map(tour.nights.map((n) => [n.date, n.city]));
  const days: TourReviewDay[] = dates.map((date, i) => {
    const p = byDate.get(date);
    const cities = p ? planCityList({ city: p.city, cities: p.cities }) : [];
    const fallback = tour.cities[Math.min(i, Math.max(0, tour.cities.length - 1))];
    return {
      date,
      cities: cities.length ? cities : fallback ? [fallback] : [],
      night: i === dates.length - 1 ? null : (nights.get(date) ?? null),
      shops: p?.shops ?? 0,
    };
  });

  return {
    tour,
    approvalState: ap.state,
    reason: ap.reason,
    days,
    shops: plans.reduce((n, p) => n + p.shops, 0),
    staleShops: plans.reduce((n, p) => n + p.stale, 0),
    rates: await tourPolicyRates(tour.userId, tour.startDate, tour.cities[0] ?? null),
  };
}

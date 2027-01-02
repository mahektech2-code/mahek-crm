import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import {
  appAccess,
  attachments,
  auditLog,
  hrmsHolidays,
  hrmsLeaveRequests,
  mbosApprovals,
  mbosExpenses,
  mbosTours,
  users,
} from "@/db/schema";
import { addDays, calendarDate, type BusinessDate } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import { computeDay } from "@/lib/engines/expense-policy";
import { tourDayClock } from "@/lib/engines/tour-days";
import { clashesWith, needsTravelAmount, pastTourRefusal, tourDates, type Span } from "@/lib/engines/tour-schedule";
import { notifyEvent } from "@/lib/notify-event";
import { today } from "@/lib/recompute";
import { err, ok, type Result } from "@/lib/result";
import { policyForDate, resolveSubject } from "@/lib/services/expense-policy-service";
import { ensureDay, travelModes } from "@/lib/services/expense-service";
import { refreshDayMoney, refreshTripDays } from "@/lib/services/expense-submit-service";
import { commonTourTimings, tourRulesFrom } from "@/lib/services/tour-rules-service";
import { tourLastDaySql, tourStateSql } from "@/lib/services/tour-service";
import { tourMealsFrom, tripDates, tripPricingFrom } from "@/lib/services/tour-trip-service";
import { holidayApplies } from "../engines/leave";
import { allPeople } from "./people";

/* ---------------------------------------------------------------------------
 * HR SCHEDULES A SALESMAN'S TOUR.
 *
 * The same `mbos_tours` row and `approved` approval the Sales Dashboard writes,
 * so the handset, the long tour day and the meal rules need nothing new. HR is
 * who approves it, by making it — including one added after the trip.
 *
 * A past tour writes the times he left and came back, and the expense engine
 * works the meals out from them as for any other day. What HR types (a fare, a
 * hotel bill) is an ordinary expense line, filed already approved, with a proof.
 * ------------------------------------------------------------------------- */

const id = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const MAX_DAYS = 31;

export type TourStatus = "Scheduled" | "On tour" | "Completed" | "Waiting approval" | "Rejected" | "Cancelled" | "Declined";

export type TourListRow = {
  id: string;
  userId: string;
  name: string;
  from: string;
  to: string;
  cities: string[];
  nights: { date: string; city: string }[];
  travelMode: string | null;
  advancePaise: number | null;
  purpose: string | null;
  status: TourStatus;
  note: string | null;
  past: boolean;
  started: boolean;
};

export type SchedulerData = {
  tours: TourListRow[];
  salesmen: { id: string; name: string }[];
  cities: string[];
  modes: { key: string; name: string }[];
  today: string;
  pastDays: number;
};

export type TourInput = {
  userId: string;
  from: string;
  to: string;
  cities: string[];
  nights: { date: string; city: string }[];
  travelMode: string | null;
  advancePaise: number | null;
  purpose: string;
};

export type PastInput = TourInput & {
  leftAt: string;
  backAt: string;
  lateReason: string;
  /** What HR types for one day: a fare or KM money, and a hotel bill. */
  extras: { date: string; travelPaise: number | null; travelProofId: string | null; hotelPaise: number | null; hotelProofId: string | null }[];
};

export type PreviewDay = {
  date: string;
  night: string | null;
  mealsPaise: number;
  mealsWhat: string;
  /** Food already on the day, which is not paid a second time. */
  alreadyPaise: number;
  km: number;
  travelOnRecordPaise: number;
  needsAmount: boolean;
};

export type Preview = { days: PreviewDay[]; mealsOff: boolean; monthPaid: boolean };

async function salesmenList(): Promise<{ id: string; name: string; employeeId: string | null }[]> {
  return db
    .select({ id: users.id, name: users.name, employeeId: users.employeeId })
    .from(appAccess)
    .innerJoin(users, eq(users.id, appAccess.userId))
    .where(and(eq(appAccess.app, "field"), eq(users.active, true)))
    .orderBy(asc(users.name));
}

export async function schedulerData(): Promise<SchedulerData> {
  const todayIs = await today();
  const since = addDays(todayIs as BusinessDate, -180);
  const [rows, salesmen, cityRows, modeRows, config] = await Promise.all([
    db.execute<{
      id: string;
      userId: string;
      name: string;
      from: string;
      to: string;
      lastDay: string;
      cities: string[];
      nights: { date: string; city: string }[];
      travelMode: string | null;
      advancePaise: string | null;
      purpose: string | null;
      state: string | null;
      cancelled: boolean;
      declined: boolean;
      cancelReason: string | null;
      started: boolean;
      ended: boolean;
      past: boolean;
    }>(sql`
      select t.id, t.user_id as "userId", u.name, t.start_date::text as "from", t.end_date::text as "to",
             ${tourLastDaySql("t")}::text as "lastDay", t.cities, t.nights, t.travel_mode as "travelMode",
             t.estimated_cost_paise as "advancePaise", t.purpose, ${tourStateSql(sql`t.id`)} as state,
             t.cancelled_at is not null as cancelled,
             coalesce(t.cancelled_by_id = t.user_id, false) as declined,
             t.cancel_reason as "cancelReason",
             t.started_at is not null as started, t.ended_at is not null as ended,
             t.times_set_by_id is not null and t.times_set_by_id = t.proposed_by_id as past
        from mbos_tours t join users u on u.id = t.user_id
       where t.end_date >= ${since}::date
       order by t.start_date desc, t.id desc
       limit 300
    `),
    salesmenList(),
    db.execute<{ name: string }>(sql`select distinct name from places where kind = 'city' order by name limit 3000`),
    travelModes(),
    getConfig(),
  ]);

  const tours: TourListRow[] = rows.map((r) => {
    const approved = r.state === "approved" || r.state === "partially_approved";
    const status: TourStatus = r.cancelled
      ? r.declined
        ? "Declined"
        : "Cancelled"
      : r.state === "rejected"
        ? "Rejected"
        : !approved
          ? "Waiting approval"
          : r.ended || r.lastDay < todayIs
            ? "Completed"
            : r.started
              ? "On tour"
              : "Scheduled";
    return {
      id: r.id,
      userId: r.userId,
      name: r.name,
      from: r.from,
      to: r.to,
      cities: r.cities ?? [],
      nights: r.nights ?? [],
      travelMode: r.travelMode,
      advancePaise: r.advancePaise === null ? null : Number(r.advancePaise),
      purpose: r.purpose,
      status,
      note: r.cancelled ? r.cancelReason : r.past ? "Added after the trip" : null,
      past: r.past,
      started: r.started,
    };
  });

  /* Where the place master has not been built, the book's own towns. */
  let cities = cityRows.map((c) => c.name);
  if (!cities.length) {
    const book = await db.execute<{ city: string }>(
      sql`select distinct trim(city) as city from customers where coalesce(trim(city), '') <> '' and city not like '%,%' order by 1 limit 3000`,
    );
    cities = book.map((c) => c.city);
  }

  return {
    tours,
    salesmen: salesmen.map(({ id: userId, name }) => ({ id: userId, name })),
    cities,
    modes: modeRows.filter((m) => m.scope !== "leg").map((m) => ({ key: m.key, name: m.label })),
    today: todayIs,
    pastDays: config["mbos.tours.pastEntryDays"],
  };
}

/** Another tour, approved leave, or a holiday on any of these dates. Weekly offs do not count. */
export async function tourClashes(userId: string, from: string, to: string, excludeTourId: string | null): Promise<string[]> {
  const [who] = await db.select({ employeeId: users.employeeId }).from(users).where(eq(users.id, userId)).limit(1);
  const items: Span[] = [];

  const tours = await db.execute<{ from: string; to: string }>(sql`
    select t.start_date::text as "from", ${tourLastDaySql("t")}::text as "to"
      from mbos_tours t
     where t.user_id = ${userId}
       and t.id <> ${excludeTourId ?? ""}
       and t.cancelled_at is null
       and coalesce(${tourStateSql(sql`t.id`)}, 'pending') <> 'rejected'
       and t.start_date <= ${to}::date and ${tourLastDaySql("t")} >= ${from}::date
  `);
  items.push(...tours.map((t) => ({ ...t, label: `Another tour, ${t.from} to ${t.to}` })));

  const fieldLeave = await db.execute<{ from: string; to: string }>(sql`
    select l.from_date::text as "from", l.to_date::text as "to"
      from mbos_leave_requests l
     where l.user_id = ${userId} and l.cancelled_at is null
       and l.from_date <= ${to}::date and l.to_date >= ${from}::date
       and (select ap.state::text from mbos_approvals ap
             where ap.subject_type = 'leave' and ap.subject_id = l.id
             order by ap.step_index desc, ap.updated_at desc limit 1) in ('approved', 'partially_approved')
  `);
  items.push(...fieldLeave.map((l) => ({ ...l, label: `Approved leave, ${l.from} to ${l.to}` })));

  const fieldHolidays = await db.execute<{ day: string; name: string }>(sql`
    select on_date::text as day, name from mbos_holidays
     where level = 'company' and category <> 'Weekly' and on_date between ${from}::date and ${to}::date
  `);
  items.push(...fieldHolidays.map((h) => ({ from: h.day, to: h.day, label: `Holiday on ${h.day}: ${h.name}` })));

  if (who?.employeeId) {
    const employeeId = who.employeeId;
    const leave = await db
      .select({ from: hrmsLeaveRequests.startDate, to: hrmsLeaveRequests.endDate })
      .from(hrmsLeaveRequests)
      .where(and(eq(hrmsLeaveRequests.employeeId, employeeId), eq(hrmsLeaveRequests.status, "Approved")));
    items.push(...leave.map((l) => ({ ...l, label: `Approved leave, ${l.from} to ${l.to}` })));
    const office = (await allPeople()).find((p) => p.id === employeeId)?.office ?? null;
    const holidays = await db.select().from(hrmsHolidays);
    items.push(
      ...holidays
        .filter((h) => h.category !== "Weekly" && holidayApplies(h, employeeId, office))
        .map((h) => ({ from: h.date, to: h.date, label: `Holiday on ${h.date}: ${h.name}` })),
    );
  }

  return [...new Set(clashesWith(from, to, items))];
}

/** The checks every save makes, past or future. Returns the salesman's name. */
async function check(actorId: string, p: TourInput, excludeTourId: string | null): Promise<Result<{ name: string; dates: string[] }>> {
  if (!p.cities.length) return err("Pick at least one city.", "validation");
  if (!p.purpose.trim()) return err("Say why.", "validation");
  if (p.to < p.from) return err("That tour ends before it starts.", "validation");
  const dates = tourDates(p.from, p.to, MAX_DAYS + 1);
  if (!dates.length) return err("Check the dates.", "validation");
  if (dates.length > MAX_DAYS) return err(`A tour covers up to ${MAX_DAYS} days at a time.`, "validation");
  if (p.userId === actorId) return err("Somebody else has to schedule your own tour.", "not_permitted");
  const salesman = (await salesmenList()).find((s) => s.id === p.userId);
  if (!salesman) return err("Pick a salesman who uses the Salesman App.", "validation");
  const clashes = await tourClashes(p.userId, p.from, p.to, excludeTourId);
  if (clashes.length) return err(`These dates cannot be used. ${clashes.join(". ")}.`, "conflict");
  return ok({ name: salesman.name, dates });
}

async function tellSalesman(
  key: "sales.tour.set" | "sales.tour.changed",
  actorId: string,
  userId: string,
  tourId: string,
  title: string,
  body: string,
) {
  const where = { href: null, mbosHref: `/journey?tour=${tourId}` };
  await notifyEvent(key, {
    message: { title, body, ...where },
    to: { salesman: { userId, title, body, ...where } } as never,
    actorId,
  }).catch((e) => console.error("tour notification failed", e));
}

const summary = (p: TourInput) => `${p.cities.join(", ")}, ${p.from} to ${p.to}.`;
const nightsInside = (p: TourInput) => p.nights.filter((n) => n.city.trim() && n.date >= p.from && n.date < p.to);

export async function scheduleTour(actorId: string, p: TourInput): Promise<Result<{ tourId: string }>> {
  const checked = await check(actorId, p, null);
  if (!checked.ok) return checked;
  if (p.to < (await today())) return err("Those dates have passed. Use Add past tour.", "validation");
  const tourId = id("mbos_tour");
  await db.transaction(async (tx) => {
    await tx.insert(mbosTours).values({
      id: tourId,
      userId: p.userId,
      startDate: p.from,
      endDate: p.to,
      cities: p.cities,
      purpose: p.purpose.trim(),
      estimatedCostPaise: p.advancePaise,
      nights: nightsInside(p),
      travelMode: p.travelMode,
      proposedById: actorId,
      createdById: actorId,
      updatedById: actorId,
    });
    await tx.insert(mbosApprovals).values(approvedRow("tour", tourId, p.userId, actorId, p.advancePaise, "Scheduled by HR."));
    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId,
      action: "hrms.tour.schedule",
      entityType: "mbos_tour",
      entityId: tourId,
      afterState: { ...p } as never,
    });
  });
  await tellSalesman("sales.tour.set", actorId, p.userId, tourId, "Tour scheduled", summary(p));
  return ok({ tourId }, "Tour scheduled. The salesman is told in the Salesman App.");
}

function approvedRow(
  kind: "tour" | "expense",
  subjectId: string,
  userId: string,
  actorId: string,
  amountPaise: number | null,
  reason: string,
): typeof mbosApprovals.$inferInsert {
  return {
    id: id("mbos_approval"),
    type: kind === "tour" ? "tour" : "expense_claim",
    requestedByUserId: userId,
    subjectType: kind,
    subjectId,
    reason,
    approverUserId: actorId,
    state: "approved",
    decidedAt: new Date(),
    approvedAmountPaise: amountPaise,
    createdById: actorId,
    updatedById: actorId,
  };
}

async function approvedTour(tourId: string) {
  const [tour] = await db.select().from(mbosTours).where(eq(mbosTours.id, tourId)).limit(1);
  return tour ?? null;
}

export async function editTour(actorId: string, tourId: string, p: TourInput): Promise<Result<null>> {
  const tour = await approvedTour(tourId);
  if (!tour) return err("That tour no longer exists.", "not_found");
  if (tour.cancelledAt) return err("That tour was cancelled.", "conflict");
  if (tour.endedAt) return err("That tour has ended, so it cannot be changed.", "conflict");
  if (p.userId !== tour.userId) return err("To give it to someone else, cancel this tour and schedule a new one.", "validation");
  if (tour.startedAt && p.from !== tour.startDate) return err("It has already started, so the first day cannot change.", "validation");
  if (p.to < (await today())) return err("The last day cannot be in the past.", "validation");
  const checked = await check(actorId, p, tourId);
  if (!checked.ok) return checked;
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(mbosTours)
      .set({
        startDate: p.from,
        endDate: p.to,
        cities: p.cities,
        purpose: p.purpose.trim(),
        estimatedCostPaise: p.advancePaise,
        nights: nightsInside(p),
        travelMode: p.travelMode,
        updatedAt: now,
        updatedById: actorId,
      })
      .where(eq(mbosTours.id, tourId));
    await tx
      .update(mbosApprovals)
      .set({ approvedAmountPaise: p.advancePaise, updatedAt: now, updatedById: actorId })
      .where(and(eq(mbosApprovals.subjectType, "tour"), eq(mbosApprovals.subjectId, tourId), eq(mbosApprovals.state, "approved")));
    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId,
      action: "hrms.tour.edit",
      entityType: "mbos_tour",
      entityId: tourId,
      beforeState: { from: tour.startDate, to: tour.endDate, cities: tour.cities } as never,
      afterState: { ...p } as never,
    });
  });
  await tellSalesman("sales.tour.changed", actorId, tour.userId, tourId, "Tour changed", summary(p));
  return ok(null, "Saved. The salesman is told in the Salesman App.");
}

/** Mark a tour called off, by HR or by the salesman. The tour stops counting everywhere. */
async function callOff(tourId: string, byId: string, reason: string, note: string) {
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(mbosTours)
      .set({ cancelledAt: now, cancelledById: byId, cancelReason: reason, updatedAt: now, updatedById: byId })
      .where(eq(mbosTours.id, tourId));
    await tx
      .update(mbosApprovals)
      .set({ state: "rejected", decisionNote: note, updatedAt: now, updatedById: byId })
      .where(and(eq(mbosApprovals.subjectType, "tour"), eq(mbosApprovals.subjectId, tourId)));
    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId: byId,
      action: "hrms.tour.cancel",
      entityType: "mbos_tour",
      entityId: tourId,
      afterState: { reason } as never,
    });
  });
}

export async function declineTour(tourId: string, userId: string, reason: string): Promise<void> {
  await callOff(tourId, userId, reason, `Declined by the salesman: ${reason}`);
}

export async function cancelTour(actorId: string, tourId: string, reason: string): Promise<Result<null>> {
  if (!reason.trim()) return err("Write the reason.", "validation");
  const tour = await approvedTour(tourId);
  if (!tour) return err("That tour no longer exists.", "not_found");
  if (tour.cancelledAt) return err("It is already cancelled.", "conflict");
  if (tour.userId === actorId) return err("Somebody else has to cancel your own tour.", "not_permitted");
  const past = tour.timesSetById !== null && tour.timesSetById === tour.proposedById;
  if (tour.endedAt && !past) return err("That tour has ended, so it cannot be cancelled.", "conflict");

  await callOff(tourId, actorId, reason.trim(), `Cancelled by HR: ${reason.trim()}`);

  /* The fares and bills HR added with a past tour go with it. Money already
     paid stays paid: the month's balance is worked out from what is owed. */
  const lines = await db
    .select({ id: mbosExpenses.id, day: mbosExpenses.expenseDate })
    .from(mbosExpenses)
    .where(and(eq(mbosExpenses.sourceType, "manual"), eq(mbosExpenses.sourceId, tourId)));
  if (lines.length) {
    await db
      .update(mbosApprovals)
      .set({ state: "rejected", decisionNote: "The tour was cancelled.", updatedAt: new Date(), updatedById: actorId })
      .where(and(eq(mbosApprovals.subjectType, "expense"), inArray(mbosApprovals.subjectId, lines.map((l) => l.id))));
  }
  const days = new Set(lines.map((l) => String(l.day)));
  const from = await tripPricingFrom();
  if (from && tour.startedAt) {
    for (const d of tripDates(tour.startedAt, tour.endedAt, tour.endDate, from, await today())) days.add(d);
  }
  for (const day of days) await refreshDayMoney(tour.userId, day).catch((e) => console.error("tour day not repriced", day, e));

  await tellSalesman("sales.tour.changed", actorId, tour.userId, tourId, "Tour cancelled", `${tour.startDate} to ${tour.endDate}. ${reason.trim()}`);
  return ok(null, "Tour cancelled.");
}

const instant = (day: string, time: string) => new Date(`${day}T${time}:00+05:30`);

/** Day by day, what this past tour would add. Writes nothing. */
export async function previewPastTour(actorId: string, p: PastInput): Promise<Result<Preview>> {
  const config = await getConfig();
  const todayIs = await today();
  const refusal = pastTourRefusal({
    from: p.from,
    to: p.to,
    leftAt: p.leftAt,
    backAt: p.backAt,
    today: todayIs,
    withinDays: config["mbos.tours.pastEntryDays"],
  });
  if (refusal) return err(refusal, "validation");
  if (!p.travelMode) return err("Pick how he travelled, the money depends on it.", "validation");
  if (!p.lateReason.trim()) return err("Say why it is being added late.", "validation");
  const checked = await check(actorId, p, null);
  if (!checked.ok) return checked;
  const { dates } = checked.data;

  const startedAt = instant(p.from, p.leftAt);
  const endedAt = instant(p.to, p.backAt);
  const rulesFrom = await tourRulesFrom();
  const timings = rulesFrom && p.from >= rulesFrom ? await commonTourTimings() : null;
  const mealsFrom = timings ? p.from : await tourMealsFrom();
  const nights = new Map(nightsInside(p).map((n) => [n.date, n.city]));

  const [recorded, food, paid] = await Promise.all([
    db.execute<{ day: string; metres: string; paise: string }>(sql`
      select d.day::text as day,
             coalesce(sum(l.chosen_metres), 0) as metres,
             coalesce(sum(e.amount_paise), 0) as paise
        from mbos_expense_days d
        join mbos_travel_legs l on l.expense_day_id = d.id
        left join mbos_expenses e on e.source_type = 'travel_leg' and e.source_id = l.id
       where d.user_id = ${p.userId} and d.day between ${p.from}::date and ${p.to}::date
       group by d.day
    `),
    db.execute<{ day: string; paise: string }>(sql`
      select expense_date::text as day, coalesce(sum(amount_paise), 0) as paise
        from mbos_expenses
       where user_id = ${p.userId} and source_type = 'expense_day' and category = 'food'
         and expense_date between ${p.from}::date and ${p.to}::date
       group by expense_date
    `),
    db.execute<{ n: string }>(sql`
      select count(*) as n from mbos_expense_payout_months m
        join mbos_expense_payouts x on x.id = m.payout_id
       where x.user_id = ${p.userId} and x.voided_at is null
         and m.month between date_trunc('month', ${p.from}::date)::date and ${p.to}::date
    `),
  ]);

  const subject = await resolveSubject(p.userId, p.cities[0] ?? null);
  const days: PreviewDay[] = [];
  for (const date of dates) {
    const clock = tourDayClock({ day: date, startedAt, endedAt, endDate: p.to, now: endedAt });
    const off = !mealsFrom || date < mealsFrom;
    const policy = !off && clock ? await policyForDate(date, p.userId) : null;
    const computed =
      policy && clock
        ? computeDay(policy, subject, {
            day: date,
            clock: { departedMinutes: clock.departedMinutes, returnedMinutes: clock.returnedMinutes, arrivedAtDestinationMinutes: null },
            departedFromHometown: true,
            tour: timings,
            stayedInHotel: false,
            overnight: nights.has(date),
            legs: [],
            lines: [],
          })
        : null;
    const already = Number(food.find((f) => f.day === date)?.paise ?? 0);
    const onRecord = recorded.find((r) => r.day === date);
    const metres = Number(onRecord?.metres ?? 0);
    days.push({
      date,
      night: nights.get(date) ?? null,
      mealsPaise: computed?.foodPaise ?? already,
      mealsWhat: computed ? computed.meals.filter((m) => m.earned).map((m) => m.meal).join(", ") || "none" : "from punch times",
      alreadyPaise: already,
      km: Math.round(metres / 100) / 10,
      travelOnRecordPaise: Number(onRecord?.paise ?? 0),
      needsAmount: needsTravelAmount(p.travelMode) && metres <= 0,
    });
  }
  return ok({ days, mealsOff: !mealsFrom || p.from < mealsFrom, monthPaid: Number(paid[0]?.n ?? 0) > 0 });
}

export async function savePastTour(actorId: string, p: PastInput): Promise<Result<{ tourId: string }>> {
  const previewed = await previewPastTour(actorId, p);
  if (!previewed.ok) return previewed;

  const extras = new Map(p.extras.map((x) => [x.date, x]));
  const lines: { date: string; kind: "local_transport" | "lodging"; paise: number; proofId: string }[] = [];
  for (const d of previewed.data.days) {
    const x = extras.get(d.date);
    if (d.needsAmount && (x?.travelPaise === null || x?.travelPaise === undefined)) {
      return err(`${d.date} has no meter or GPS record. Enter the fare or KM money, or 0 if there was none.`, "validation");
    }
    for (const [kind, paise, proofId] of [
      ["local_transport", x?.travelPaise, x?.travelProofId],
      ["lodging", x?.hotelPaise, x?.hotelProofId],
    ] as const) {
      if (!paise) continue;
      if (paise < 0 || !Number.isInteger(paise)) return err("Check the amounts.", "validation");
      if (!proofId) return err(`Attach a proof for every amount you enter (${d.date}).`, "validation");
      lines.push({ date: d.date, kind, paise, proofId });
    }
  }
  const proofIds = [...new Set(lines.map((l) => l.proofId))];
  if (proofIds.length !== lines.length) return err("Attach a separate proof to each amount.", "validation");
  if (proofIds.length) {
    const mine = await db
      .select({ id: attachments.id })
      .from(attachments)
      .where(and(inArray(attachments.id, proofIds), eq(attachments.uploadedById, actorId), isNull(attachments.parentId)));
    if (mine.length !== proofIds.length) return err("A proof file did not upload. Attach it again.", "validation");
  }

  const rulesFrom = await tourRulesFrom();
  /* Under the tour rules a bill typed here is still decided on the tour's own
     page, where the night halt, the cap and duplicates are checked. */
  const underRules = !!rulesFrom && p.from >= rulesFrom;
  const tourId = id("mbos_tour");
  const startedAt = instant(p.from, p.leftAt);
  const endedAt = instant(p.to, p.backAt);
  const now = new Date();
  const expenseDays = new Map<string, string>();
  for (const l of lines) expenseDays.set(l.date, await ensureDay(p.userId, l.date, null));

  await db.transaction(async (tx) => {
    await tx.insert(mbosTours).values({
      id: tourId,
      userId: p.userId,
      startDate: p.from,
      endDate: p.to,
      endedOn: calendarDate(endedAt),
      startedAt,
      endedAt,
      timesSetById: actorId,
      timesSetAt: now,
      cities: p.cities,
      purpose: p.purpose.trim(),
      notes: `Added late: ${p.lateReason.trim()}`,
      estimatedCostPaise: p.advancePaise,
      nights: nightsInside(p),
      travelMode: p.travelMode,
      proposedById: actorId,
      createdById: actorId,
      updatedById: actorId,
    });
    await tx.insert(mbosApprovals).values(approvedRow("tour", tourId, p.userId, actorId, p.advancePaise, `Added late by HR: ${p.lateReason.trim()}`));
    for (const l of lines) {
      const expenseId = id("mbexp");
      await tx.insert(mbosExpenses).values({
        id: expenseId,
        userId: p.userId,
        category: l.kind === "lodging" ? "lodging" : "travel",
        kind: l.kind,
        amountPaise: l.paise,
        expenseDate: l.date,
        remarks: "Added by HR with a past tour",
        billPhotoId: l.proofId,
        sourceType: "manual",
        sourceId: tourId,
        expenseDayId: expenseDays.get(l.date)!,
        createdById: actorId,
        updatedById: actorId,
      });
      await tx
        .update(attachments)
        .set({ parentType: "mbos_expense", parentId: expenseId, updatedAt: now })
        .where(eq(attachments.id, l.proofId));
      if (!underRules) {
        await tx.insert(mbosApprovals).values(approvedRow("expense", expenseId, p.userId, actorId, l.paise, "Entered by HR with a past tour."));
      }
    }
    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId,
      action: "hrms.tour.add_past",
      entityType: "mbos_tour",
      entityId: tourId,
      afterState: { ...p } as never,
    });
  });

  /* Never fails the save: the nightly pass reaches the same dates. */
  const from = await tripPricingFrom();
  if (from) {
    await refreshTripDays(tripDates(startedAt, endedAt, p.to, from, await today()).map((day) => ({ userId: p.userId, day })));
  }
  for (const day of expenseDays.keys()) await refreshDayMoney(p.userId, day).catch((e) => console.error("tour day not priced", day, e));

  await tellSalesman("sales.tour.set", actorId, p.userId, tourId, "A past tour was added", summary(p));
  return ok({ tourId }, "Past tour saved.");
}


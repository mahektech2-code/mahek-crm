import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  auditLog,
  mbosApprovals,
  mbosExpenses,
  mbosTourAdvances,
  mbosTourNights,
  mbosTourPayments,
  mbosTours,
} from "@/db/schema";
import { addDays, calendarDate, type BusinessDate } from "@/lib/business-date";
import {
  duplicateStayRefusal,
  hotelRefusal,
  tourBalance,
  type NightHaltType,
  type StayClaim,
} from "@/lib/engines/tour-settlement";
import { expenseStateSql } from "@/lib/expense-money-sql";
import { notifyEvent } from "@/lib/notify-event";
import { today } from "@/lib/recompute";
import { err, fieldErr, ok, type Result } from "@/lib/result";
import { refreshDayMoney, refreshTripDays } from "./expense-submit-service";
import { tourMoneyRows } from "./tour-money-service";
import { tourApprovedSql } from "./tour-service";

/* ---------------------------------------------------------------------------
 * THE OUTSTATION TOUR'S MONEY, written.
 *
 * HR sets the times, approves each claim and then the tour's whole claim, and
 * approves advances. Accounts pays. The salesman asks. Who may call what is the
 * action's to check; what is refused here is refused to everybody: deciding
 * your own money, a claim that breaks the night-halt or duplicate rules, and a
 * payment beyond what is owed.
 * ------------------------------------------------------------------------- */

const id = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;
const OWN = "Somebody else has to decide your own tour.";

async function tourById(tourId: string) {
  const [tour] = await db.select().from(mbosTours).where(eq(mbosTours.id, tourId)).limit(1);
  return tour ?? null;
}

async function audit(
  actorId: string,
  action: string,
  tourId: string,
  after: Record<string, unknown>,
  before?: Record<string, unknown>,
  ex: Pick<typeof db, "insert"> = db,
) {
  await ex.insert(auditLog).values({
    id: id("aud"),
    actorId,
    action,
    entityType: "mbos_tour",
    entityId: tourId,
    beforeState: (before ?? null) as never,
    afterState: after as never,
  });
}

async function tell(actorId: string, userId: string, tourId: string, title: string, body: string) {
  const where = { href: null, mbosHref: `/journey?tour=${tourId}` };
  await notifyEvent("sales.tour.changed", {
    message: { title, body, ...where },
    to: { salesman: { userId, title, body, ...where } } as never,
    actorId,
  }).catch((e) => console.error("tour notification failed", e));
}

function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < 62; d = addDays(d as BusinessDate, 1)) out.push(d);
  return out;
}

/* ------------------------------------------------------------ the times */

export type TourTimesInput = {
  tourId: string;
  startedAt: Date;
  /** Null where he has not come back yet. */
  endedAt: Date | null;
  reason: string;
};

/**
 * HR sets or corrects when a tour started and ended, past, present or ahead,
 * and every date either version touched is priced again. Money already paid
 * stays paid: the balance moves and the next settlement carries the difference.
 */
export async function setTourTimes(actorId: string, p: TourTimesInput): Promise<Result<null>> {
  const reason = p.reason.trim();
  if (!reason) return err("Write why the times are being set.", "validation");
  const tour = await tourById(p.tourId);
  if (!tour) return err("That tour no longer exists.", "not_found");
  if (tour.cancelledAt) return err("That tour was cancelled.", "conflict");
  if (tour.userId === actorId) return err(OWN, "not_permitted");
  if (p.endedAt && p.endedAt <= p.startedAt) return err("It has to end after it starts.", "validation");

  const from = calendarDate(p.startedAt);
  const back = p.endedAt ? calendarDate(p.endedAt) : null;
  const end = back ?? (tour.endDate > from ? tour.endDate : from);
  if (datesBetween(from, end).length > 31) return err("A tour covers up to 31 days.", "validation");

  const [clash] = await db.execute<{ from: string; to: string }>(sql`
    select t.start_date::text as "from", coalesce(t.ended_on, t.end_date)::text as "to"
      from mbos_tours t
     where t.user_id = ${tour.userId} and t.id <> ${tour.id} and t.cancelled_at is null
       and t.start_date <= ${end}::date
       and coalesce(t.ended_on, t.end_date) >= ${from}::date
       and ${tourApprovedSql(sql`t.id`)}
     limit 1
  `);
  if (clash) return err(`He already has a tour from ${clash.from} to ${clash.to}.`, "conflict");

  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(mbosTours)
      .set({
        startedAt: p.startedAt,
        endedAt: p.endedAt,
        startDate: from,
        /* Null again once the start is back on the date that was asked for. */
        askedStartDate: from === (tour.askedStartDate ?? tour.startDate) ? null : (tour.askedStartDate ?? tour.startDate),
        endDate: end,
        endedOn: back,
        timesSetById: actorId,
        timesSetAt: now,
        updatedAt: now,
        updatedById: actorId,
      })
      .where(eq(mbosTours.id, tour.id));
    await audit(
      actorId,
      "hrms.tour.times",
      tour.id,
      { startedAt: p.startedAt.toISOString(), endedAt: p.endedAt?.toISOString() ?? null, reason },
      { startedAt: tour.startedAt?.toISOString() ?? null, endedAt: tour.endedAt?.toISOString() ?? null },
      tx,
    );
  });

  const todayIs = await today();
  const dates = new Set([...datesBetween(tour.startDate, tour.endedOn ?? tour.endDate), ...datesBetween(from, end)]);
  await refreshTripDays([...dates].filter((d) => d <= todayIs).map((day) => ({ userId: tour.userId, day })));

  await tell(actorId, tour.userId, tour.id, "Tour times updated", reason);
  return ok(null, "Saved. The tour's expenses have been worked out again.");
}

/* ------------------------------------------------------------ the nights */

export type NightInput = {
  tourId: string;
  night: string;
  type: NightHaltType;
  hotelName?: string | null;
  city?: string | null;
  /** HR's alone: a hotel paid on an "other accommodation" night. */
  exceptionReason?: string | null;
};

export async function setTourNight(actorId: string, p: NightInput, asHr: boolean): Promise<Result<null>> {
  const tour = await tourById(p.tourId);
  if (!tour || tour.cancelledAt) return err("That tour no longer exists.", "not_found");
  if (!asHr && tour.userId !== actorId) return err("That is not your tour.", "not_permitted");
  if (p.night < tour.startDate || p.night >= (tour.endedOn ?? tour.endDate)) {
    return err("That is not a night of this tour.", "validation");
  }
  const exception = asHr && p.type === "other" ? p.exceptionReason?.trim() || null : null;
  if (exception && tour.userId === actorId) return err(OWN, "not_permitted");
  const row = {
    type: p.type,
    hotelName: p.type === "hotel" ? p.hotelName?.trim() || null : null,
    city: p.city?.trim() || null,
    exceptionReason: exception,
    exceptionById: exception ? actorId : null,
    setById: actorId,
    setAt: new Date(),
  };
  await db
    .insert(mbosTourNights)
    .values({ id: id("mbos_night"), tourId: tour.id, night: p.night, ...row })
    .onConflictDoUpdate({
      target: [mbosTourNights.tourId, mbosTourNights.night],
      /* The handset restating a night keeps HR's exception on it. */
      set: asHr ? row : { type: row.type, hotelName: row.hotelName, city: row.city, setById: row.setById, setAt: row.setAt },
    });
  await audit(actorId, "hrms.tour.night", tour.id, { night: p.night, type: p.type, exception });
  return ok(null, "Night saved.");
}

export async function tourNights(tourId: string) {
  return db.select().from(mbosTourNights).where(eq(mbosTourNights.tourId, tourId)).orderBy(mbosTourNights.night);
}

/* ------------------------------------------------------------ the claims */

export type ClaimDecision = {
  expenseId: string;
  decision: "approved" | "partially_approved" | "rejected";
  approvedAmountPaise?: number;
  note?: string;
  /** Passes a duplicate hotel or fresh-up, with why. */
  exceptionReason?: string;
};

/** HR answers one logged expense on a tour. */
export async function decideTourClaim(actorId: string, p: ClaimDecision): Promise<Result<null>> {
  const [line] = await db
    .select()
    .from(mbosExpenses)
    .where(eq(mbosExpenses.id, p.expenseId))
    .limit(1);
  if (!line?.settlementTourId) return err("That is not a tour expense.", "not_found");
  if (line.sourceType === "travel_leg" || line.sourceType === "expense_day") {
    return err("This is an allowance worked out from the tour. There is nothing to approve.", "conflict");
  }
  if (line.userId === actorId) return err(OWN, "not_permitted");
  const note = p.note?.trim() ?? "";
  const kind = line.kind ?? line.category;

  let approved: number | null = null;
  let decision = p.decision;
  if (decision !== "rejected") {
    let amount = decision === "partially_approved" ? (p.approvedAmountPaise ?? 0) : line.amountPaise;
    if (!Number.isInteger(amount) || amount <= 0) return err("Say how much you are allowing.", "validation");

    if (kind === "lodging" || kind === "fresh_up") {
      const stay = String(line.expenseDate);
      if (kind === "lodging") {
        const refusal = hotelRefusal(
          stay,
          (await tourNights(line.settlementTourId)).map((x) => ({
            night: x.night,
            type: x.type as NightHaltType,
            exceptionReason: x.exceptionReason,
          })),
        );
        if (refusal) return err(refusal, "validation");
      }
      const others = await db.execute<StayClaim>(sql`
        select e.id, coalesce(e.kind, e.category::text) as kind, e.expense_date::text as date,
               ${expenseStateSql("e")} in ('approved', 'partially_approved') as approved
          from mbos_expenses e
         where e.user_id = ${line.userId} and e.expense_date = ${stay}::date
           and e.superseded_by_id is null
           and coalesce(e.kind, e.category::text) in ('lodging', 'fresh_up')
      `);
      const duplicate = duplicateStayRefusal(
        { id: line.id, kind, date: stay, approved: false },
        others as unknown as StayClaim[],
      );
      if (duplicate && !p.exceptionReason?.trim()) return fieldErr("exceptionReason", duplicate);

      /* Actual expense, never above the cap. */
      if (line.eligiblePaise === null) return err("The policy has no cap for this yet, so it cannot be priced.", "conflict");
      amount = Math.min(amount, line.eligiblePaise);
      if (amount <= 0) return err("The policy allows nothing on this claim.", "conflict");
    }
    approved = Math.min(amount, line.amountPaise);
    decision = approved < line.amountPaise ? "partially_approved" : "approved";
  }
  if (p.decision !== "approved" && !note) return err("Say why.", "validation");

  const now = new Date();
  const values = {
    state: decision,
    approverUserId: actorId,
    decidedAt: now,
    decisionNote: note || (decision === "partially_approved" ? "Paid up to the policy's cap." : null),
    approvedAmountPaise: approved,
    updatedAt: now,
    updatedById: actorId,
  };
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: mbosApprovals.id })
      .from(mbosApprovals)
      .where(and(eq(mbosApprovals.subjectType, "expense"), eq(mbosApprovals.subjectId, line.id)))
      .orderBy(sql`${mbosApprovals.stepIndex} desc, ${mbosApprovals.requestedAt} desc`)
      .limit(1);
    if (existing) {
      await tx.update(mbosApprovals).set(values).where(eq(mbosApprovals.id, existing.id));
    } else {
      await tx.insert(mbosApprovals).values({
        id: id("mbos_approval"),
        type: "expense_claim",
        requestedByUserId: line.userId,
        subjectType: "expense",
        subjectId: line.id,
        createdById: actorId,
        ...values,
      });
    }
    if (p.exceptionReason?.trim()) {
      await tx
        .update(mbosExpenses)
        .set({ stayExceptionReason: p.exceptionReason.trim(), stayExceptionById: actorId })
        .where(eq(mbosExpenses.id, line.id));
    }
    await audit(
      actorId,
      "hrms.tour.claim_decision",
      line.settlementTourId!,
      { expenseId: line.id, decision, approved, note, exception: p.exceptionReason?.trim() ?? null },
      undefined,
      tx,
    );
  });
  await tell(
    actorId,
    line.userId,
    line.settlementTourId,
    decision === "rejected" ? "Tour expense rejected" : "Tour expense approved",
    `${rupees(line.amountPaise)} on ${line.expenseDate}${approved !== null && approved < line.amountPaise ? `, allowed ${rupees(approved)}` : ""}${note ? `. ${note}` : ""}`,
  );
  return ok(null, "Saved.");
}

/** HR's final yes on a finished tour. Accounts settles only after it. */
export async function approveTourClaim(actorId: string, tourId: string): Promise<Result<null>> {
  const tour = await tourById(tourId);
  if (!tour || tour.cancelledAt) return err("That tour no longer exists.", "not_found");
  if (tour.userId === actorId) return err(OWN, "not_permitted");
  if (!tour.endedAt) return err("Set when the tour ended first.", "conflict");
  /* Price it once more, so what is approved is what the records say now. */
  for (const day of datesBetween(tour.startDate, tour.endedOn ?? tour.endDate)) {
    if (day <= (await today())) await refreshDayMoney(tour.userId, day);
  }
  const [money] = await tourMoneyRows({ tourId });
  if (money?.pendingCount) {
    return err(`${money.pendingCount} claim${money.pendingCount > 1 ? "s are" : " is"} still waiting. Decide them first.`, "conflict");
  }
  const total = money?.expensePaise ?? 0;
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(mbosTours)
      .set({ claimApprovedAt: now, claimApprovedById: actorId, claimApprovedPaise: total, updatedAt: now, updatedById: actorId })
      .where(eq(mbosTours.id, tourId));
    await audit(actorId, "hrms.tour.claim_approve", tourId, { totalPaise: total }, { totalPaise: tour.claimApprovedPaise }, tx);
  });
  await tell(actorId, tour.userId, tourId, "Tour claim approved", `${rupees(total)} for ${tour.startDate} to ${tour.endDate}.`);
  return ok(null, "Approved. Accounts can settle it.");
}

/* ------------------------------------------------------------ advances */

export async function requestTourAdvance(
  userId: string,
  p: { tourId: string; amountPaise: number; reason?: string | null; id?: string },
): Promise<Result<{ advanceId: string }>> {
  if (!Number.isInteger(p.amountPaise) || p.amountPaise <= 0) return err("Enter the amount.", "validation");
  const tour = await tourById(p.tourId);
  if (!tour || tour.cancelledAt || tour.userId !== userId) return err("That tour no longer exists.", "not_found");
  if (tour.claimApprovedAt) return err("This tour is already settled.", "conflict");
  const advanceId = p.id ?? id("mbos_adv");
  await db
    .insert(mbosTourAdvances)
    .values({ id: advanceId, tourId: tour.id, userId, requestedPaise: p.amountPaise, reason: p.reason?.trim() || null })
    .onConflictDoNothing();
  await audit(userId, "sales.tour.advance_request", tour.id, { advanceId, paise: p.amountPaise });
  return ok({ advanceId }, "Advance requested.");
}

export async function decideTourAdvance(
  actorId: string,
  p: { advanceId: string; approve: boolean; amountPaise?: number; note?: string },
): Promise<Result<null>> {
  const [advance] = await db.select().from(mbosTourAdvances).where(eq(mbosTourAdvances.id, p.advanceId)).limit(1);
  if (!advance) return err("That request no longer exists.", "not_found");
  if (advance.userId === actorId) return err(OWN, "not_permitted");
  if (advance.status !== "requested") return err("It has already been decided.", "conflict");
  const note = p.note?.trim() ?? "";
  if (!p.approve && !note) return err("Say why.", "validation");
  const amount = p.approve ? (p.amountPaise ?? advance.requestedPaise) : null;
  if (amount !== null && (!Number.isInteger(amount) || amount <= 0)) return err("Enter the amount.", "validation");
  const now = new Date();
  const updated = await db
    .update(mbosTourAdvances)
    .set({ status: p.approve ? "approved" : "rejected", approvedPaise: amount, decidedById: actorId, decidedAt: now, decisionNote: note || null })
    .where(and(eq(mbosTourAdvances.id, advance.id), eq(mbosTourAdvances.status, "requested")))
    .returning({ id: mbosTourAdvances.id });
  if (!updated.length) return err("It has already been decided.", "conflict");
  await audit(actorId, "hrms.tour.advance_decision", advance.tourId, { advanceId: advance.id, approve: p.approve, amount, note });
  await tell(
    actorId,
    advance.userId,
    advance.tourId,
    p.approve ? "Advance approved" : "Advance not approved",
    p.approve ? `${rupees(amount!)}. Accounts will pay it.` : note,
  );
  return ok(null, p.approve ? "Approved. Accounts can pay it." : "Refused.");
}

/* ------------------------------------------------------------ payments */

export type TourPaymentInput = {
  tourId: string;
  kind: "advance" | "settlement";
  advanceId?: string | null;
  amountPaise: number;
  paidOn: string;
  mode: "gpay" | "bank";
  reference: string;
  note?: string | null;
};

/**
 * Money that left the company for a tour. Held under a lock per salesman so two
 * desks cannot both pay the same rupee; the bank reference may be used once.
 */
export async function recordTourPayment(actorId: string, p: TourPaymentInput): Promise<Result<null>> {
  if (!Number.isInteger(p.amountPaise) || p.amountPaise <= 0) return err("Enter the amount.", "validation");
  const reference = p.reference.trim();
  if (!reference) return fieldErr("reference", "Enter the UPI or bank reference.");
  if (p.paidOn > (await today())) return err("The payment date cannot be in the future.", "validation");
  const tour = await tourById(p.tourId);
  if (!tour) return err("That tour no longer exists.", "not_found");
  if (tour.userId === actorId) return err("Somebody else has to record your own payment.", "not_permitted");

  const result = await db.transaction(async (tx): Promise<Result<null>> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"tour-payment:" + tour.userId}))`);
    const [used] = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from mbos_tour_payments
       where voided_at is null and mode = ${p.mode} and lower(reference) = lower(${reference})
    `);
    if (used?.n) return fieldErr("reference", "A payment with this reference is already recorded.");

    if (p.kind === "advance") {
      const [advance] = await tx.execute<{ approved: number; paid: number }>(sql`
        select a.approved_paise::bigint as approved,
               coalesce((select sum(x.amount_paise) from mbos_tour_payments x
                          where x.advance_id = a.id and x.voided_at is null), 0)::bigint as paid
          from mbos_tour_advances a
         where a.id = ${p.advanceId ?? ""} and a.tour_id = ${tour.id} and a.status = 'approved'
      `);
      if (!advance) return err("Pick an approved advance.", "validation");
      const left = Number(advance.approved) - Number(advance.paid);
      if (p.amountPaise > left) return err(`Only ${rupees(Math.max(0, left))} of that advance is left to pay.`, "validation");
    } else {
      if (!tour.claimApprovedAt) return err("HR has not approved this tour's claim yet.", "conflict");
      const all = await tourMoneyRows({ userId: tour.userId }, tx);
      const { payablePaise } = tourBalance(all);
      const own = all.find((t) => t.tourId === tour.id);
      const due = Math.max(0, Math.min(payablePaise, (own?.expensePaise ?? 0) - (own?.paidPaise ?? 0)));
      if (p.amountPaise > due) return err(`Only ${rupees(due)} is due on this tour after advances.`, "validation");
    }

    await tx.insert(mbosTourPayments).values({
      id: id("mbos_tpay"),
      userId: tour.userId,
      tourId: tour.id,
      advanceId: p.kind === "advance" ? p.advanceId : null,
      kind: p.kind,
      amountPaise: p.amountPaise,
      paidOn: p.paidOn,
      mode: p.mode,
      reference,
      note: p.note?.trim() || null,
      recordedById: actorId,
    });
    await audit(actorId, "accounts.tour.payment", tour.id, { ...p }, undefined, tx);
    return ok(null, "Payment recorded.");
  });

  if (result.ok) {
    await tell(actorId, tour.userId, tour.id, "Tour payment made", `${rupees(p.amountPaise)} by ${p.mode === "gpay" ? "GPay" : "bank transfer"}, ref ${reference}.`);
  }
  return result;
}

export async function voidTourPayment(actorId: string, paymentId: string, reason: string): Promise<Result<null>> {
  if (!reason.trim()) return err("Write the reason.", "validation");
  const now = new Date();
  const [row] = await db
    .update(mbosTourPayments)
    .set({ voidedAt: now, voidedById: actorId, voidReason: reason.trim() })
    .where(and(eq(mbosTourPayments.id, paymentId), sql`${mbosTourPayments.voidedAt} is null`))
    .returning();
  if (!row) return err("That payment was already cancelled.", "conflict");
  await audit(actorId, "accounts.tour.payment_void", row.tourId, { paymentId, reason });
  return ok(null, "Payment cancelled. It no longer counts.");
}

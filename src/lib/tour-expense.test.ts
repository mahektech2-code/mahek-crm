/**
 * THE OUTSTATION TOUR'S MONEY, end to end: HR's times price the food, claims
 * follow the night-halt, cap and duplicate rules, advances and settlement are
 * paid once, and a correction after payment moves the balance.
 *
 *   npm run test:integration
 *
 * Needs mahekone_test; `npm run test:db` creates it.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, appSettings, mbosApprovals, mbosExpenses, mbosTours, users } from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { addDays, type BusinessDate } from "@/lib/business-date";
import { STANDARD_POLICY } from "@/lib/expense-policy-standard";
import { today } from "@/lib/recompute";
import { ensureDay } from "@/lib/services/expense-service";
import { refreshDayMoney } from "@/lib/services/expense-submit-service";
import { expenseLines } from "@/lib/services/expense-claims-service";
import {
  approveTourClaim,
  decideTourAdvance,
  decideTourClaim,
  recordTourPayment,
  requestTourAdvance,
  setTourNight,
  setTourTimes,
} from "@/lib/services/tour-claim-service";
import { tourLedgers, tourMoneyRows } from "@/lib/services/tour-money-service";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let salesman: typeof users.$inferSelect;
let hr: typeof users.$inferSelect;
let now: BusinessDate;

const day = (n: number) => addDays(now, n) as string;
const at = (d: string, time: string) => new Date(`${d}T${time}:00+05:30`);
const meal = (m: "breakfast" | "lunch" | "dinner") =>
  STANDARD_POLICY.rules.find((r) => r.kind === "meal_rate" && r.meal === m)!;
const rate = (m: "breakfast" | "lunch" | "dinner") => (meal(m) as { amountPaise: number }).amountPaise;

async function makeUser(name: string, app: "field" | "hrms") {
  const [row] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase()}-${randomUUID().slice(0, 4)}@test.local`,
      phone: testPhone(),
      passwordHash: "x",
      role: "associate",
      initials: name.slice(0, 2).toUpperCase(),
    })
    .returning();
  await db.insert(appAccess).values({ id: id("acc"), userId: row.id, app, role: "associate" });
  return row;
}

async function approvedTour(from: string, to: string) {
  const tourId = id("mbos_tour");
  await db.insert(mbosTours).values({ id: tourId, userId: salesman.id, startDate: from, endDate: to, cities: ["Wardha"] });
  await db.insert(mbosApprovals).values({
    id: id("mbos_approval"),
    type: "tour",
    requestedByUserId: salesman.id,
    subjectType: "tour",
    subjectId: tourId,
    state: "approved",
    approverUserId: hr.id,
    decidedAt: new Date(),
  });
  return tourId;
}

async function logExpense(date: string, kind: "lodging" | "fresh_up", paise: number) {
  const expenseId = id("mbexp");
  const expenseDayId = await ensureDay(salesman.id, date, null);
  await db.insert(mbosExpenses).values({
    id: expenseId,
    userId: salesman.id,
    category: "lodging",
    kind,
    amountPaise: paise,
    expenseDate: date,
    expenseDayId,
    sourceType: "manual",
  });
  await refreshDayMoney(salesman.id, date);
  return expenseId;
}

const line = async (expenseId: string) =>
  (await db.select().from(mbosExpenses).where(eq(mbosExpenses.id, expenseId)))[0]!;

before(async () => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Integration tests must run against mahekone_test.");
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table
      mbos_tour_payments, mbos_tour_advances, mbos_tour_nights,
      mbos_tours, mbos_approvals, mbos_attendance_days, notifications, audit_log, app_access,
      sessions, users, app_settings, expense_policy_assignments, mbos_expenses, mbos_expense_days,
      mbos_travel_legs
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  salesman = await makeUser("Mahesh", "field");
  hr = await makeUser("Sarthika", "hrms");
  setTestUser(hr);
  now = (await today()) as BusinessDate;
  await db.update(appSettings).set({ value: day(-60) }).where(eq(appSettings.key, "mbos.tours.rulesFrom"));
  invalidateConfig();
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("HR's times price the food, which belongs to the tour and not to the month", async () => {
  const tourId = await approvedTour(day(-5), day(-4));
  const set = await setTourTimes(hr.id, { tourId, startedAt: at(day(-5), "07:00"), endedAt: at(day(-4), "14:00"), reason: "As he reported" });
  assert.ok(set.ok, JSON.stringify(set));

  const [money] = await tourMoneyRows({ tourId });
  assert.equal(money?.foodPaise, rate("breakfast") * 2 + rate("lunch") * 2 + rate("dinner"));
  assert.equal((await expenseLines({})).length, 0, "no tour line reaches the monthly list");

  const own = await setTourTimes(salesman.id, { tourId, startedAt: at(day(-5), "01:00"), endedAt: null, reason: "x" });
  assert.equal(own.ok, false, "nobody sets their own tour");
});

test("a hotel needs a hotel night, is paid up to the cap, and blocks a fresh-up that day", async () => {
  const tourId = await approvedTour(day(-5), day(-3));
  await setTourTimes(hr.id, { tourId, startedAt: at(day(-5), "07:00"), endedAt: at(day(-3), "14:00"), reason: "x" });
  const hotel = await logExpense(day(-5), "lodging", 500_000);
  const fresh = await logExpense(day(-5), "fresh_up", 20_000);
  assert.equal((await line(hotel)).settlementTourId, tourId);

  await setTourNight(salesman.id, { tourId, night: day(-5), type: "train" }, false);
  const onTrain = await decideTourClaim(hr.id, { expenseId: hotel, decision: "approved" });
  assert.equal(onTrain.ok, false);

  await setTourNight(salesman.id, { tourId, night: day(-5), type: "hotel" }, false);
  const paid = await decideTourClaim(hr.id, { expenseId: hotel, decision: "approved" });
  assert.ok(paid.ok, JSON.stringify(paid));
  const [money] = await tourMoneyRows({ tourId });
  assert.equal(money?.hotelPaise, (await line(hotel)).eligiblePaise, "actual, never above the cap");

  const clash = await decideTourClaim(hr.id, { expenseId: fresh, decision: "approved" });
  assert.equal(clash.ok, false);
  const excepted = await decideTourClaim(hr.id, { expenseId: fresh, decision: "approved", exceptionReason: "Early check-out" });
  assert.ok(excepted.ok, JSON.stringify(excepted));
});

test("advance, settlement, no double payment, and a correction carries forward", async () => {
  const tourId = await approvedTour(day(-5), day(-4));
  await setTourTimes(hr.id, { tourId, startedAt: at(day(-5), "07:00"), endedAt: at(day(-4), "14:00"), reason: "x" });
  const food = (await tourMoneyRows({ tourId }))[0]!.expensePaise;

  const asked = await requestTourAdvance(salesman.id, { tourId, amountPaise: food - 10_000, id: "adv_1" });
  assert.ok(asked.ok);
  await requestTourAdvance(salesman.id, { tourId, amountPaise: food - 10_000, id: "adv_1" });
  const own = await decideTourAdvance(salesman.id, { advanceId: "adv_1", approve: true });
  assert.equal(own.ok, false);
  assert.ok((await decideTourAdvance(hr.id, { advanceId: "adv_1", approve: true })).ok);

  const pay = { tourId, kind: "advance" as const, advanceId: "adv_1", amountPaise: food - 10_000, paidOn: day(0), mode: "gpay" as const, reference: "UPI1" };
  assert.ok((await recordTourPayment(hr.id, pay)).ok);
  assert.equal((await recordTourPayment(hr.id, pay)).ok, false, "the same reference twice");
  assert.equal((await recordTourPayment(hr.id, { ...pay, reference: "UPI2" })).ok, false, "past the advance");

  const early = await recordTourPayment(hr.id, { ...pay, kind: "settlement", advanceId: null, amountPaise: 10_000, reference: "UPI3" });
  assert.equal(early.ok, false, "not before HR approves");
  assert.ok((await approveTourClaim(hr.id, tourId)).ok);
  const over = await recordTourPayment(hr.id, { ...pay, kind: "settlement", advanceId: null, amountPaise: 10_001, reference: "UPI4" });
  assert.equal(over.ok, false);
  assert.ok((await recordTourPayment(hr.id, { ...pay, kind: "settlement", advanceId: null, amountPaise: 10_000, reference: "UPI5" })).ok);

  /* Back an hour before lunch: the second day's lunch goes. */
  await setTourTimes(hr.id, { tourId, startedAt: at(day(-5), "07:00"), endedAt: at(day(-4), "12:00"), reason: "Train ran early" });
  const [ledger] = await tourLedgers(salesman.id);
  assert.equal(ledger!.balance.carryForwardPaise, rate("lunch"));
  assert.equal(ledger!.tours[0]!.changedAfterApproval, true);
  const lines = await db
    .select()
    .from(mbosExpenses)
    .where(and(eq(mbosExpenses.userId, salesman.id), eq(mbosExpenses.settlementTourId, tourId)));
  assert.ok(lines.length > 0);
});

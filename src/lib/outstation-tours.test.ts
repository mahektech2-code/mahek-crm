/**
 * OUTSTATION TOURS, end to end.
 *
 *   npm run test:integration
 *
 * A tour asked for from the handset with its nights, approved on the Sales
 * Dashboard for a different advance, read back on the bootstrap and the delta;
 * "back home, tour over" from the handset; a run of away days proposed as one
 * tour from the office; and a tour day's punch-out stored on the attendance
 * row. Real payloads through `ingestSyncBatch`, real `decideApproval` and
 * `proposeTour`, real `buildBootstrap`/`buildPull` — every link is a place the
 * tour could be silently lost.
 *
 * Needs mahekone_test; `npm run test:db` creates it.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, appSettings, expensePolicyAssignments, expensePolicySets, mbosAttendanceDays, mbosDevices, mbosTours, notifications, users } from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { decideApproval, proposeTour, setTourTripTimes } from "@/lib/actions/sales";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import { buildBootstrap, buildPull, type MbosPrincipal } from "@/lib/services/mbos-service";
import { approvedTourDays, isOnApprovedTour } from "@/lib/services/tour-service";
import { teamJourneySummary, tourReview } from "@/lib/services/journey-service";
import type { SyncItem } from "@/lib/mbos/types";
import { testPhone } from "@/lib/test-phone";
import { calendarDate } from "@/lib/business-date";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let salesman: typeof users.$inferSelect;
let other: typeof users.$inferSelect;
let manager: typeof users.$inferSelect;
let principal: MbosPrincipal;

function item(over: Partial<SyncItem> & Pick<SyncItem, "entityType">): SyncItem {
  const entityId = over.entityId ?? id("mbos_tour");
  return {
    queueId: id("q"),
    entityId,
    op: "create",
    idempotencyKey: `${entityId}:${over.op ?? "create"}:${randomUUID()}`,
    clientCreatedAt: Date.now(),
    payload: {},
    location: null,
    ...over,
  } as SyncItem;
}

async function makeUser(name: string, role: "associate" | "admin", app: "field" | "sales") {
  const [row] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase()}-${randomUUID().slice(0, 4)}@test.local`,
      phone: testPhone(),
      passwordHash: "x",
      role,
      initials: name.slice(0, 2).toUpperCase(),
    })
    .returning();
  await db.insert(appAccess).values({ id: id("acc"), userId: row.id, app, role });
  return row;
}

function principalFor(user: typeof users.$inferSelect): MbosPrincipal {
  return {
    user,
    deviceId: "probe-device",
    role: "associate",
    scope: { kind: "own", userIds: [user.id] },
  } as MbosPrincipal;
}

/** A handset tour request: the tour and the approval that asks about it. */
async function askForTour(tourId: string, approvalId: string) {
  return ingestSyncBatch(principal, [
    item({
      entityType: "tour",
      entityId: tourId,
      payload: {
        startDate: "2026-12-16",
        endDate: "2026-12-18",
        cities: ["Wardha", "Amravati"],
        purpose: "New dealers in Amravati",
        estimatedCostPaise: 400_000,
        /* As the handset's TEXT column holds it. */
        nights: JSON.stringify([
          { date: "2026-12-16", city: "Amravati" },
          { date: "2026-12-17", city: "Amravati" },
        ]),
        travelMode: "bus",
      },
    }),
    item({
      entityType: "approval",
      entityId: approvalId,
      dependsOn: [tourId],
      payload: { type: "tour", subjectType: "tour", subjectId: tourId, reason: "New dealers in Amravati" },
    }),
  ]);
}

type TourRow = {
  id: string;
  state: string;
  nights: string;
  travelMode: string | null;
  endedOn: string | null;
  advancePaise: number | string | null;
};

before(async () => {
  assert.match(
    process.env.DATABASE_URL ?? "",
    /mahekone_test/,
    "Integration tests must run against mahekone_test. Run `npm run test:db` first.",
  );
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table
      mbos_tours, mbos_approvals, mbos_attendance_days, mbos_devices,
      notifications, audit_log, app_access, sessions, users, app_settings,
      expense_policy_assignments, mbos_expenses, mbos_expense_days, mbos_travel_legs
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();

  salesman = await makeUser("Mahesh", "associate", "field");
  other = await makeUser("Ravi", "associate", "field");
  manager = await makeUser("Vikram", "admin", "sales");
  await db.update(users).set({ reportsToId: manager.id }).where(eq(users.id, salesman.id));
  await db
    .insert(mbosDevices)
    .values({ id: id("dev"), userId: salesman.id, deviceId: "probe-device", active: true });
  principal = principalFor({ ...salesman, reportsToId: manager.id });
  setTestUser(manager);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("a tour asked for with its nights, approved for less, carries the nights and the advance down", async () => {
  const tourId = id("mbos_tour");
  const approvalId = id("mbos_approval");
  const results = await askForTour(tourId, approvalId);
  for (const r of results) assert.equal(r.status, "accepted", JSON.stringify(r));

  const [stored] = await db.select().from(mbosTours).where(eq(mbosTours.id, tourId));
  assert.deepEqual(stored.nights, [
    { date: "2026-12-16", city: "Amravati" },
    { date: "2026-12-17", city: "Amravati" },
  ]);
  assert.equal(stored.travelMode, "bus");

  /* Pending: no advance yet, and not a tour day. */
  const before = await buildBootstrap(principal);
  const pending = (before.myTours as TourRow[]).find((t) => t.id === tourId);
  assert.ok(pending, "the tour did not come down on the bootstrap");
  assert.equal(pending.state, "Pending");
  assert.equal(pending.advancePaise, null, "an advance was sent before anybody approved one");
  assert.equal(await isOnApprovedTour(salesman.id, "2026-12-17"), false);

  /* The Review tour panel reads it, and the Team tab counts it. */
  const review = await tourReview(approvalId);
  assert.ok(review, "Review tour could not open the request");
  assert.equal(review.days.length, 3);
  assert.equal(review.days[2].night, null, "the last night is home");
  const team = await teamJourneySummary("2026-12-10", "2026-12-24");
  assert.equal(team.tours.find((t) => t.id === tourId)?.state, "pending");

  const decided = await decideApproval({
    approvalId,
    decision: "partially_approved",
    approvedAmountPaise: 385_000,
    note: "Advance ₹3,850 of the ₹4,000 asked.",
  });
  assert.ok(decided.ok, JSON.stringify(decided));

  const boot = await buildBootstrap(principal);
  const row = (boot.myTours as TourRow[]).find((t) => t.id === tourId);
  assert.ok(row);
  assert.equal(row.state, "Approved");
  assert.equal(Number(row.advancePaise), 385_000);
  assert.equal(row.travelMode, "bus");
  assert.deepEqual(JSON.parse(row.nights), stored.nights, "nights must reach the handset as its TEXT column holds them");
  assert.equal(row.endedOn, null);

  /* An approved tour covers its days, and only its days. */
  assert.deepEqual(
    [...(await approvedTourDays(salesman.id, ["2026-12-15", "2026-12-16", "2026-12-18", "2026-12-19"]))].sort(),
    ["2026-12-16", "2026-12-18"],
  );
});

test("back home, tour over: his own tour ends early, idempotently, and his manager is told", async () => {
  const tourId = id("mbos_tour");
  const approvalId = id("mbos_approval");
  await askForTour(tourId, approvalId);
  assert.ok((await decideApproval({ approvalId, decision: "approved" })).ok);
  const boot = await buildBootstrap(principal);

  const end = () =>
    ingestSyncBatch(principal, [item({ entityType: "tour", entityId: tourId, op: "update", payload: { endedOn: "2026-12-17" } })]);
  const [first] = await end();
  assert.equal(first.status, "accepted", JSON.stringify(first));
  const [again] = await end();
  assert.equal(again.status, "accepted", "the same answer twice must be accepted, not refused");

  const [stored] = await db.select().from(mbosTours).where(eq(mbosTours.id, tourId));
  assert.equal(stored.endedOn, "2026-12-17");
  assert.equal(await isOnApprovedTour(salesman.id, "2026-12-17"), true);
  assert.equal(await isOnApprovedTour(salesman.id, "2026-12-18"), false, "the tour still covered a day after he came home");

  const told = await db.select().from(notifications).where(eq(notifications.userId, manager.id));
  assert.equal(told.filter((n) => n.title === "Back home from a tour").length, 1, "told twice, or not at all");

  /* The delta carries the end to a phone already signed in. */
  const delta = await buildPull(principal, boot.cursor);
  const row = ((delta.myTours ?? []) as TourRow[]).find((t) => t.id === tourId);
  assert.ok(row, "ending the tour did not put it on the delta");
  assert.equal(row.endedOn, "2026-12-17");

  /* Somebody else's tour is not his to end. */
  const [refused] = await ingestSyncBatch(principalFor(other), [
    item({ entityType: "tour", entityId: tourId, op: "update", payload: { endedOn: "2026-12-16" } }),
  ]);
  assert.equal(refused.status, "rejected", JSON.stringify(refused));
  const [still] = await db.select().from(mbosTours).where(eq(mbosTours.id, tourId));
  assert.equal(still.endedOn, "2026-12-17");
});

test("a run proposed as a tour from the office is approved as it is made and reaches his phone", async () => {
  const boot = await buildBootstrap(principal);
  const result = await proposeTour({
    salesmanId: salesman.id,
    startDate: "2026-12-16",
    endDate: "2026-12-18",
    cities: ["Wardha", "Amravati"],
    nights: [
      { date: "2026-12-16", city: "Amravati" },
      { date: "2026-12-17", city: "Amravati" },
    ],
    advancePaise: 385_000,
  });
  assert.ok(result.ok, JSON.stringify(result));
  const { tourId, approvalId } = result.data!;

  const [stored] = await db.select().from(mbosTours).where(eq(mbosTours.id, tourId));
  assert.equal(stored.proposedById, manager.id);
  assert.equal(await isOnApprovedTour(salesman.id, "2026-12-17"), true);

  /* The delta: the tour itself, and the approval that says it is approved. */
  const delta = await buildPull(principal, boot.cursor);
  const row = ((delta.myTours ?? []) as TourRow[]).find((t) => t.id === tourId);
  assert.ok(row, "an office-proposed tour never reached the phone");
  assert.equal(row.state, "Approved");
  assert.equal(Number(row.advancePaise), 385_000);
  assert.ok(
    (delta.approvals as Array<{ id: string; state: string }>).some((a) => a.id === approvalId && a.state === "approved"),
    "the approval did not travel on his approvals channel",
  );
  assert.ok(!("proposedById" in row), "proposedById is not part of the wire");

  /* And the bootstrap carries it too. */
  const fresh = await buildBootstrap(principal);
  assert.ok((fresh.myTours as TourRow[]).some((t) => t.id === tourId));

  /* A second tour over the same days is refused. */
  const twice = await proposeTour({
    salesmanId: salesman.id,
    startDate: "2026-12-17",
    endDate: "2026-12-19",
    cities: ["Amravati"],
  });
  assert.equal(twice.ok, false);

  /* A tour day's punch-out is stored with the day. */
  const [att] = await ingestSyncBatch(principal, [
    item({
      entityType: "attendance",
      entityId: id("mbos_att"),
      payload: {
        day: "2026-12-16",
        checkInAt: Date.parse("2026-12-16T09:00:00+05:30"),
        checkOutAt: Date.parse("2026-12-16T21:00:00+05:30"),
        dayEnd: "night_halt",
        nightHaltCity: "Amravati",
        tourId,
      },
    }),
  ]);
  assert.equal(att.status, "accepted", JSON.stringify(att));
  const [day] = await db.select().from(mbosAttendanceDays).where(eq(mbosAttendanceDays.userId, salesman.id));
  assert.equal(day.dayEnd, "night_halt");
  assert.equal(day.nightHaltCity, "Amravati");
  assert.equal(day.tourId, tourId);
});

/* START TOUR AND END TOUR from the phone: meals follow those two instants,
   with no punch on any of the dates. */
test("meals are paid from the start and end of the tour, not from punches", async () => {
  const ago = (n: number) => calendarDate(new Date(Date.now() - n * 86_400_000));
  const [d1, d2, d3] = [ago(3), ago(2), ago(1)];
  const at = (day: string, time: string) => Date.parse(`${day}T${time}:00+05:30`);

  await db.update(appSettings).set({ value: d1 }).where(eq(appSettings.key, "mbos.expenses.tourMealsFrom"));
  invalidateConfig();

  const ANY = { grade: null, cityClass: null };
  const meal = (m: string, amountPaise: number, from: number) => [
    { ...ANY, kind: "meal_rate", meal: m, amountPaise },
    {
      ...ANY,
      kind: "meal_entitlement",
      meal: m,
      windowFromMinutes: from * 60,
      windowToMinutes: (from + 1) * 60,
      returnedAfterMinutes: null,
      minAwayMinutes: null,
      awayFromHometownOnly: true,
    },
  ];
  const setId = id("xpol");
  await db.insert(expensePolicySets).values({
    id: setId,
    name: `Tour test ${setId}`,
    rules: [...meal("breakfast", 10_000, 7), ...meal("lunch", 20_000, 13), ...meal("dinner", 25_000, 20)],
  });
  await db.insert(expensePolicyAssignments).values({ userId: salesman.id, setId });

  const tourId = id("mbos_tour");
  const approvalId = id("mbos_approval");
  await ingestSyncBatch(principal, [
    item({ entityType: "tour", entityId: tourId, payload: { startDate: d1, endDate: d3, cities: ["Sambalpur"] } }),
    item({
      entityType: "approval",
      entityId: approvalId,
      dependsOn: [tourId],
      payload: { type: "tour", subjectType: "tour", subjectId: tourId, reason: "Dealers" },
    }),
  ]);
  const decided = await decideApproval({ approvalId, decision: "approved", approvedAmountPaise: 0, note: "ok" });
  assert.ok(decided.ok, JSON.stringify(decided));

  const send = async (payload: Record<string, unknown>) => {
    const [r] = await ingestSyncBatch(principal, [item({ entityType: "tour", entityId: tourId, op: "update", payload })]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
  };
  await send({ startedAt: at(d1, "19:30") });
  await send({ endedAt: at(d3, "05:00"), endedOn: d3 });

  const food = await db.execute<{ day: string; paise: number }>(sql`
    select expense_date::text as day, sum(amount_paise)::int as paise
      from mbos_expenses
     where user_id = ${salesman.id} and source_type = 'expense_day' and category = 'food'
       and amount_paise > 0
     group by 1 order by 1
  `);
  assert.deepEqual([...food].map((r) => [r.day, r.paise]), [[d1, 25_000], [d2, 55_000]]);

  /* A time a manager wrote is not undone by a phone catching up late. */
  await db.update(mbosTours).set({ timesSetById: manager.id }).where(eq(mbosTours.id, tourId));
  await send({ endedAt: at(d3, "22:00"), endedOn: d3 });
  const [row] = await db.select().from(mbosTours).where(eq(mbosTours.id, tourId));
  assert.equal(row.endedAt?.getTime(), at(d3, "05:00"));
});

/* He asked from one day and left the next: the tour starts when he did. */
test("the tour's start date follows the departure the office records", async () => {
  const tourId = id("mbos_tour");
  const approvalId = id("mbos_approval");
  await askForTour(tourId, approvalId);
  const decided = await decideApproval({ approvalId, decision: "approved", approvedAmountPaise: 0, note: "ok" });
  assert.ok(decided.ok, JSON.stringify(decided));

  const read = async () => (await db.select().from(mbosTours).where(eq(mbosTours.id, tourId)))[0]!;
  /* A time that has not happened is refused, so move the tour into the past. */
  const past = (n: number) => calendarDate(new Date(Date.now() - n * 86_400_000));
  const [first, second] = [past(3), past(2)];
  await db.update(mbosTours).set({ startDate: first, endDate: past(1) }).where(eq(mbosTours.id, tourId));
  setTestUser(manager);
  const set = async (startedAt: string) => {
    const r = await setTourTripTimes({ tourId, startedAt, endedAt: "" });
    assert.ok(r.ok, JSON.stringify(r));
    return read();
  };

  let row = await set(`${second}T07:00`);
  assert.deepEqual([row.startDate, row.askedStartDate], [second, first]);
  row = await set(`${first}T18:00`);
  assert.deepEqual([row.startDate, row.askedStartDate], [first, null], "a wrong entry can be put right");
  await set(`${second}T07:00`);
  row = await set("");
  assert.deepEqual([row.startDate, row.askedStartDate], [first, null], "clearing puts the asked date back");
});

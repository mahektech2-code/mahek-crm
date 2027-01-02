/**
 * HR'S TOUR SCHEDULER, end to end.
 *
 *   npm run test:integration
 *
 * Scheduled, seen on the handset, changed, cancelled and declined; and a tour
 * added after the trip, with the fare HR types and its proof.
 *
 * Needs mahekone_test; `npm run test:db` creates it.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  appSettings,
  attachments,
  mbosApprovals,
  mbosDevices,
  mbosExpenses,
  mbosTours,
  notifications,
  users,
} from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import { addDays, type BusinessDate } from "@/lib/business-date";
import { cancelTour, editTour, previewPastTour, savePastTour, scheduleTour, schedulerData } from "@/lib/hrms/services/tour-scheduler";
import { today } from "@/lib/recompute";
import { buildBootstrap, type MbosPrincipal } from "@/lib/services/mbos-service";
import { approvedTourDays } from "@/lib/services/tour-service";
import type { SyncItem } from "@/lib/mbos/types";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let salesman: typeof users.$inferSelect;
let hr: typeof users.$inferSelect;
let principal: MbosPrincipal;
let now: BusinessDate;

const day = (n: number) => addDays(now, n) as string;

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

const tour = (from: string, to: string) => ({
  userId: salesman.id,
  from,
  to,
  cities: ["Wardha"],
  nights: from === to ? [] : [{ date: from, city: "Wardha" }],
  travelMode: "own_bike",
  advancePaise: 100_000,
  purpose: "Dealers",
});

type Row = { id: string; state: string; startDate: string; advancePaise: number | string | null };
const onPhone = async (tourId: string) => ((await buildBootstrap(principal)).myTours as Row[]).find((t) => t.id === tourId);
const told = async () => (await db.select().from(notifications).where(eq(notifications.userId, salesman.id)).orderBy(notifications.createdAt)).map((n) => n.title);

before(async () => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Integration tests must run against mahekone_test.");
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table
      mbos_tours, mbos_approvals, mbos_attendance_days, mbos_devices, attachments,
      notifications, audit_log, app_access, sessions, users, app_settings,
      expense_policy_assignments, mbos_expenses, mbos_expense_days, mbos_travel_legs
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  salesman = await makeUser("Mahesh", "field");
  hr = await makeUser("Sarthika", "hrms");
  await db.insert(mbosDevices).values({ id: id("dev"), userId: salesman.id, deviceId: "probe-device", active: true });
  principal = { user: salesman, deviceId: "probe-device", role: "associate", scope: { kind: "own", userIds: [salesman.id] } } as MbosPrincipal;
  setTestUser(hr);
  now = (await today()) as BusinessDate;
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("a scheduled tour reaches the phone approved, with its notification, and blocks a second one", async () => {
  const made = await scheduleTour(hr.id, tour(day(0), day(1)));
  assert.ok(made.ok, JSON.stringify(made));
  const row = await onPhone(made.data.tourId);
  assert.equal(row?.state, "Approved");
  assert.equal(Number(row?.advancePaise), 100_000);
  assert.ok((await told()).includes("Tour scheduled"));
  const [n] = await db.select().from(notifications).where(eq(notifications.userId, salesman.id));
  assert.equal(n.mbosHref, `/journey?tour=${made.data.tourId}`);

  const again = await scheduleTour(hr.id, tour(day(1), day(2)));
  assert.equal(again.ok, false);
  assert.match(again.ok ? "" : again.error, /Another tour/);

  const listed = await schedulerData();
  assert.equal(listed.tours.find((t) => t.id === made.data.tourId)?.status, "Scheduled");
});

test("an edit and then a cancel reach the phone, and a late Start is swallowed", async () => {
  const made = await scheduleTour(hr.id, tour(day(2), day(3)));
  assert.ok(made.ok, JSON.stringify(made));
  const tourId = made.data.tourId;

  const edited = await editTour(hr.id, tourId, { ...tour(day(4), day(5)), advancePaise: 50_000 });
  assert.ok(edited.ok, JSON.stringify(edited));
  let row = await onPhone(tourId);
  assert.equal(row?.startDate, day(4));
  assert.equal(Number(row?.advancePaise), 50_000);

  const cancelled = await cancelTour(hr.id, tourId, "Plan changed");
  assert.ok(cancelled.ok, JSON.stringify(cancelled));
  row = await onPhone(tourId);
  assert.equal(row?.state, "Cancelled");
  assert.deepEqual(await told(), ["Tour scheduled", "Tour changed", "Tour cancelled"].filter(Boolean));

  const [late] = await ingestSyncBatch(principal, [
    {
      queueId: id("q"),
      entityType: "tour",
      entityId: tourId,
      op: "update",
      idempotencyKey: id("key"),
      clientCreatedAt: Date.now(),
      payload: { startedAt: Date.now() },
    } as SyncItem,
  ]);
  assert.equal(late.status, "accepted", JSON.stringify(late));
  const [stored] = await db.select().from(mbosTours).where(eq(mbosTours.id, tourId));
  assert.equal(stored.startedAt, null, "a cancelled tour must not start");

  const replaced = await scheduleTour(hr.id, tour(day(4), day(5)));
  assert.ok(replaced.ok, "a cancelled tour must not block its dates");
});

test("an old phone's 'cannot go' cancels nothing, and HR is told why", async () => {
  const made = await scheduleTour(hr.id, tour(day(2), day(2)));
  assert.ok(made.ok, JSON.stringify(made));
  const [result] = await ingestSyncBatch(principal, [
    {
      queueId: id("q"),
      entityType: "tour",
      entityId: made.data.tourId,
      op: "update",
      idempotencyKey: id("key"),
      clientCreatedAt: Date.now(),
      payload: { state: "Declined", decisionNote: "Not well", declinedReason: "Not well" },
    } as SyncItem,
  ]);
  assert.equal(result.status, "accepted", JSON.stringify(result));
  assert.notEqual((await onPhone(made.data.tourId))?.state, "Declined", "only HR ends a tour");
  assert.notEqual((await schedulerData()).tours.find((t) => t.id === made.data.tourId)?.status, "Declined");
  const toHr = await db.select().from(notifications).where(eq(notifications.userId, hr.id));
  assert.ok(toHr.some((n) => n.title === "A salesman says they cannot go on a tour"), "HR was not told");
});

test("a past tour needs amounts and proof where nothing was recorded, and pays what HR types", async () => {
  await db.update(appSettings).set({ value: day(-30) }).where(eq(appSettings.key, "mbos.expenses.tourMealsFrom"));
  invalidateConfig();

  const base = { ...tour(day(-4), day(-3)), leftAt: "07:00", backAt: "22:00", lateReason: "Forgot", extras: [] as never[] };

  const old = await previewPastTour(hr.id, { ...base, from: day(-30), to: day(-29) });
  assert.equal(old.ok, false, "older than 15 days must be refused");

  const preview = await previewPastTour(hr.id, base);
  assert.ok(preview.ok, JSON.stringify(preview));
  assert.equal(preview.data.days.length, 2);
  assert.ok(preview.data.days.every((d) => d.needsAmount));

  const missing = await savePastTour(hr.id, base);
  assert.equal(missing.ok, false, "a day with no record must not save without an amount");

  const proofId = id("att");
  await db.insert(attachments).values({
    id: proofId,
    uploadedById: hr.id,
    filename: "ticket.jpg",
    storedRef: proofId,
    status: "available",
    contentType: "image/jpeg",
    sizeBytes: 10,
  } as typeof attachments.$inferInsert);
  const extras = [
    { date: day(-4), travelPaise: 30_000, travelProofId: proofId, hotelPaise: null, hotelProofId: null },
    { date: day(-3), travelPaise: 0, travelProofId: null, hotelPaise: null, hotelProofId: null },
  ];
  const noProof = await savePastTour(hr.id, { ...base, extras: [{ ...extras[0], travelProofId: null }, extras[1]] });
  assert.equal(noProof.ok, false, "a typed amount needs a proof");

  const saved = await savePastTour(hr.id, { ...base, extras });
  assert.ok(saved.ok, JSON.stringify(saved));
  const [stored] = await db.select().from(mbosTours).where(eq(mbosTours.id, saved.data.tourId));
  assert.ok(stored.startedAt && stored.endedAt);
  assert.deepEqual([...(await approvedTourDays(salesman.id, [day(-5), day(-4), day(-3), day(-2)]))].sort(), [day(-4), day(-3)]);

  const lines = await db.select().from(mbosExpenses).where(eq(mbosExpenses.userId, salesman.id));
  const fare = lines.find((l) => l.sourceType === "manual");
  assert.equal(Number(fare?.amountPaise), 30_000);
  console.log("lines", lines.map((l) => `${l.expenseDate} ${l.category} ${l.sourceType} ${l.amountPaise}`));
  const [file] = await db.select().from(attachments).where(eq(attachments.id, proofId));
  assert.equal(file.parentId, fare?.id);

  const cancelled = await cancelTour(hr.id, saved.data.tourId, "Entered twice");
  assert.ok(cancelled.ok, JSON.stringify(cancelled));
  const approvals = await db.select().from(mbosApprovals).where(eq(mbosApprovals.subjectId, fare!.id));
  assert.equal(approvals[0].state, "rejected");
  const after = await db.select().from(mbosExpenses).where(eq(mbosExpenses.userId, salesman.id));
  console.log("after cancel", after.map((l) => `${l.expenseDate} ${l.category} ${l.sourceType} ${l.amountPaise}`));
});

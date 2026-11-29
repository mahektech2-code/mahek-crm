import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  customers,
  mbosAttendanceDays,
  mbosDevices,
  mbosHolidays,
  mbosHomePins,
  mbosJourneyPlans,
  mbosJourneyStops,
  mbosPositions,
  users,
} from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { recomputeHomeTime } from "@/lib/services/home-time-service";
import { recomputeAttendanceVerdicts } from "@/lib/services/attendance-verdict-service";
import { changedAtFor, EVERYBODY, nudgeHandsets } from "@/lib/mbos/nudge";

/* ---------------------------------------------------------------------------
 * HOME TIME, END TO END: a punched-in day, its trail and an approved pin in
 * the real tables, through `recomputeHomeTime` and the verdict rebuild, read
 * back off the attendance row. The rule itself is pinned by
 * `engines/home-time.test.ts`; this pins the WIRING — which pin is in effect,
 * the clock correction, leave and holidays, the near-home exemptions, the
 * manager's restore and the hours the payslip reads.
 * docs/agents/home-time-and-field-integrity.md.
 * ------------------------------------------------------------------------- */

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const DAY = "2026-10-08";
const at = (hhmm: string, day = DAY) => new Date(`${day}T${hhmm}:00+05:30`);
const HOME = { lat: 21.1, lng: 79.0 };
const M_PER_DEG = 111_195;

let salesman: typeof users.$inferSelect;
let manager: typeof users.$inferSelect;

before(async () => {
  assert.match(
    process.env.DATABASE_URL ?? "",
    /mahekone_test/,
    "Integration tests must run against mahekone_test. Run `npm run test:db` first.",
  );
});

after(async () => {
  await db.$client.end();
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table
      mbos_positions, mbos_attendance_days, mbos_home_pins, mbos_devices,
      mbos_journey_stops, mbos_journey_plans, mbos_holidays, mbos_sync_marks, mbos_home_events,
      app_access, customers, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  setTestUser(null);
  [salesman] = await db
    .insert(users)
    .values({ id: id("usr"), name: "Mahesh Patil", email: "mahesh@test.local", phone: "9820011007", passwordHash: "x", role: "associate", initials: "MP" })
    .returning();
  [manager] = await db
    .insert(users)
    .values({ id: id("usr"), name: "Vikram", email: "vikram@test.local", phone: "9820011006", passwordHash: "x", role: "manager", initials: "VK" })
    .returning();
  await db.insert(appAccess).values({ id: id("acc"), userId: salesman.id, app: "field" });
});

async function approvedPin(decidedAt = at("08:00", "2026-10-01")) {
  await db.insert(mbosHomePins).values({
    id: id("hpin"),
    userId: salesman.id,
    lat: HOME.lat,
    lng: HOME.lng,
    source: "manager",
    status: "approved",
    proposedAt: decidedAt,
    proposedById: manager.id,
    decidedAt,
    decidedById: manager.id,
  });
}

async function punchedDay(inAt: Date, outAt: Date | null, skewMs = 0) {
  const dayId = id("att");
  await db.insert(mbosAttendanceDays).values({
    id: dayId,
    userId: salesman.id,
    day: DAY,
    checkInAt: new Date(inAt.getTime() + skewMs),
    checkOutAt: outAt ? new Date(outAt.getTime() + skewMs) : null,
    sessions: [{ inAt: inAt.getTime() + skewMs, outAt: outAt ? outAt.getTime() + skewMs : null }],
  });
  return dayId;
}

/** A reading a minute from `from` to `to`, `northM` metres north of home. */
async function stay(from: string, to: string, northM: number, skewMs = 0) {
  const rows = [];
  for (let t = at(from).getTime(); t <= at(to).getTime(); t += 60_000) {
    const stamp = new Date(t + skewMs);
    const lat = HOME.lat + northM / M_PER_DEG;
    rows.push({ id: `${stamp.toISOString()}|${lat}|${HOME.lng}`, userId: salesman.id, at: stamp, lat, lng: HOME.lng, accuracyM: 10 });
  }
  await db.insert(mbosPositions).values(rows).onConflictDoNothing();
}

async function measure() {
  await recomputeHomeTime({ from: DAY, to: DAY });
  await recomputeAttendanceVerdicts({ from: DAY, to: DAY });
  const [row] = await db.select().from(mbosAttendanceDays).where(eq(mbosAttendanceDays.userId, salesman.id));
  return row;
}

describe("home time, wired", () => {
  test("a morning and an evening at home come off the hours", async () => {
    await approvedPin();
    await punchedDay(at("09:00"), at("18:30"));
    await stay("09:00", "10:42", 20);
    await stay("10:43", "18:10", 8000);
    await stay("18:11", "18:30", 20);

    const row = await measure();
    assert.equal(row.homeMeasured, "measured");
    assert.equal(row.homeLeftAt?.getTime(), at("10:43").getTime());
    assert.equal(row.homeBackAt?.getTime(), at("18:11").getTime());
    /* 103 min at the start less 15, 19 at the end less 15. */
    assert.equal(row.homeDeductSeconds, (88 + 4) * 60);
    assert.equal(row.workedSeconds, (9 * 60 + 30 - 92) * 60);
    assert.equal(row.status, "half_day");
    assert.equal(row.nearHome, "went_out");
  });

  test("an open day the trail shows ended at home is closed at the minute he got back", async () => {
    await approvedPin();
    await punchedDay(at("09:00"), null);
    await stay("09:00", "09:10", 20);
    await stay("09:11", "18:10", 8000);
    await stay("18:11", "19:30", 20);

    const row = await measure();
    assert.equal(row.homeClosedAt?.getTime(), at("18:11").getTime());
    /* 09:00 to 18:11 is 551 min; nothing comes off the morning, inside the grace. */
    assert.equal(row.workedSeconds, 551 * 60);
    assert.equal(row.status, "present");
  });

  test("a day before any pin was approved is not measured and loses nothing", async () => {
    await approvedPin(at("08:00", "2026-10-20"));
    await punchedDay(at("09:00"), at("18:00"));
    await stay("09:00", "11:00", 20);

    const row = await measure();
    assert.equal(row.homeMeasured, "no_pin");
    assert.equal(row.homeDeductSeconds, null);
    assert.equal(row.workedSeconds, 9 * 3600);
  });

  test("a holiday carries no home time and no flag", async () => {
    await approvedPin();
    await db.insert(mbosHolidays).values({ id: id("hol"), onDate: DAY, name: "Dussehra", level: "company" });
    await punchedDay(at("09:00"), at("13:00"));
    await stay("09:00", "13:00", 20);

    const row = await measure();
    assert.equal(row.homeMeasured, "leave_or_holiday");
    assert.equal(row.homeDeductSeconds, null);
    assert.equal(row.nearHome, null);
    assert.equal(row.workedSeconds, 4 * 3600);
  });

  test("riding round the neighbourhood is flagged, and a beat near home excuses it", async () => {
    await approvedPin();
    await punchedDay(at("09:00"), at("17:00"));
    await stay("09:00", "09:05", 20);
    await stay("09:06", "16:55", 1800);
    await stay("16:56", "17:00", 20);

    let row = await measure();
    assert.equal(row.nearHome, "stayed_near");

    /* His planned shops for the day all sit 1.5 km from home. */
    const [plan] = await db
      .insert(mbosJourneyPlans)
      .values({ id: id("jp"), userId: salesman.id, planDate: DAY })
      .returning();
    for (let i = 0; i < 3; i++) {
      const [shop] = await db
        .insert(customers)
        .values({
          id: id("cus"),
          name: `Shop ${i}`,
          phone: `98200220${i}0`,
          city: "Nagpur",
          kind: "customer",
          ownerId: salesman.id,
          gpsLat: HOME.lat + 1500 / M_PER_DEG,
          gpsLng: HOME.lng,
        } as never)
        .returning();
      await db.insert(mbosJourneyStops).values({ id: id("js"), planId: plan.id, customerId: shop.id, sequence: i + 1 });
    }
    row = await measure();
    assert.equal(row.nearHome, "exempt_beat");
  });

  test("a salesman set to 0 km is never flagged for staying near home", async () => {
    await approvedPin();
    await db.update(users).set({ mbosNearHomeKm: 0 }).where(eq(users.id, salesman.id));
    await punchedDay(at("09:00"), at("17:00"));
    await stay("09:00", "17:00", 1800);
    const row = await measure();
    assert.equal(row.nearHome, "exempt_person");
  });

  test("a manager's restore puts the hours back, and taking it back deducts again", async () => {
    await approvedPin();
    const dayId = await punchedDay(at("09:00"), at("18:00"));
    await stay("09:00", "10:42", 20);
    await stay("10:43", "18:00", 8000);
    let row = await measure();
    assert.equal(row.status, "half_day");

    await db
      .update(mbosAttendanceDays)
      .set({ homeRestoredAt: new Date(), homeRestoredById: manager.id, homeRestoreReason: "On calls with dealers before leaving" })
      .where(eq(mbosAttendanceDays.id, dayId));
    row = await measure();
    assert.equal(row.workedSeconds, 9 * 3600);
    assert.equal(row.status, "present");
    /* The figure stays on the day: the restore is a decision, not an erasure. */
    assert.equal(row.homeDeductSeconds, 88 * 60);
  });

  test("a phone an hour fast is corrected and its day says so", async () => {
    const HOUR = 3_600_000;
    await approvedPin();
    await db.insert(mbosDevices).values({
      id: id("dev"),
      userId: salesman.id,
      deviceId: id("did"),
      clockSkewMs: HOUR,
      clockSkewAt: new Date(),
    });
    await punchedDay(at("09:00"), at("18:00"), HOUR);
    await stay("09:00", "10:00", 20, HOUR);
    await stay("10:01", "18:00", 8000, HOUR);

    const row = await measure();
    assert.equal(row.clockSkewMs, HOUR);
    /* Stored on the office's clock: he left at 10:01 real time. */
    assert.equal(row.homeLeftAt?.getTime(), at("10:01").getTime());
    assert.equal(row.homeDeductSeconds, (61 - 15) * 60);
  });

  test("a second run writes nothing", async () => {
    await approvedPin();
    await punchedDay(at("09:00"), at("18:00"));
    await stay("09:00", "10:00", 20);
    await stay("10:01", "18:00", 8000);
    await recomputeHomeTime({ from: DAY, to: DAY });
    const again = await recomputeHomeTime({ from: DAY, to: DAY });
    assert.equal(again.written, 0);
  });

  test("readings the phone marked as fake are left out, and counted", async () => {
    await approvedPin();
    await punchedDay(at("09:00"), at("18:00"));
    /* Really at home all morning; a fake-location app says he left at 09:05. */
    await stay("09:00", "11:00", 20);
    const fakes = [];
    for (let m = 5; m <= 120; m += 5) {
      const stamp = new Date(at("09:00").getTime() + m * 60_000 + 30_000);
      const lat = HOME.lat + 9000 / M_PER_DEG;
      fakes.push({ id: `fake|${stamp.toISOString()}`, userId: salesman.id, at: stamp, lat, lng: HOME.lng, accuracyM: 5, mocked: true });
    }
    await db.insert(mbosPositions).values(fakes);
    await stay("11:01", "18:00", 8000);

    const row = await measure();
    assert.equal(row.mockFixes, fakes.length);
    assert.equal(row.mockLocationAt?.getTime(), fakes[0].at.getTime());
    /* Home time is read from the real readings only: he left at 11:01. */
    assert.equal(row.homeLeftAt?.getTime(), at("11:01").getTime());
  });
});

describe("live refresh marks", () => {
  test("a nudge is what the ping reads, for that person and for everybody", async () => {
    assert.equal(await changedAtFor(salesman.id), 0);
    await nudgeHandsets([salesman.id], "test", { push: false });
    const mine = await changedAtFor(salesman.id);
    assert.ok(mine > 0);
    assert.equal(await changedAtFor(manager.id), 0);
    await new Promise((r) => setTimeout(r, 20));
    await nudgeHandsets(EVERYBODY, "settings", { push: false });
    assert.ok((await changedAtFor(manager.id)) > 0);
    assert.ok((await changedAtFor(salesman.id)) >= mine);
  });
});

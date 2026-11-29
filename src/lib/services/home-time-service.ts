import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { getConfig } from "@/lib/config/store";
import { APP_TIMEZONE } from "@/lib/business-date";
import { metresBetween } from "@/lib/geo";
import { homeTime, nearHomeVerdict, readingFacts, type HomeFix, type HomeSession } from "@/lib/engines/home-time";
import { approvedLeaveSql, holidaySql } from "./attendance-verdict-service";

/* ---------------------------------------------------------------------------
 * HOME TIME, WIRED: the trail of each punched-in day read against the pin.
 *
 * `lib/engines/home-time.ts` is the rule; this reads the rows it needs and
 * writes back what it found. Every column it writes is a DERIVED CACHE — run
 * it again and it says the same thing — except that it never touches the
 * three `home_restored_*` columns, which are a manager's decision, and never
 * touches `sessions`, which are the handset's.
 *
 * WHICH PIN. The pin IN EFFECT on the day: the latest one approved before the
 * day ended. A pin approved today does not reach back into last week, because
 * a man was never told his mornings were measured before he had a pin — and a
 * day before any pin is `no_pin`, measured as nothing and deducting nothing.
 *
 * WHICH CLOCK. The sessions and the readings are both stamped by the phone, so
 * they agree with each other whatever its clock says. Only "now" comes from
 * here, so it is moved ONTO the phone's clock before the engine sees it, and
 * every instant the engine returns is moved back OFF it before it is stored.
 * The correction is applied only when the error is past
 * `mbos.attendance.clockSkewFlagSeconds` — below that it is network latency,
 * not a wrong clock — and the day then carries the error it was corrected by,
 * which is what flags it.
 *
 * LEAVE AND HOLIDAY. A day covered by approved leave or a holiday is
 * `leave_or_holiday`: nothing deducted, nothing flagged, nothing closed.
 *
 * Old builds are measured exactly like new ones: everything here is read from
 * positions every build has uploaded since the trail shipped. A day is
 * `no_trail` only where not one usable reading arrived.
 *
 * docs/agents/home-time-and-field-integrity.md.
 * ------------------------------------------------------------------------- */

type DayRow = {
  id: string;
  userId: string;
  day: string;
  sessions: { inAt: number; outAt: number | null }[] | null;
  checkInAt: string | null;
  checkOutAt: string | null;
  onLeaveOrHoliday: boolean;
  pinId: string | null;
  pinLat: number | null;
  pinLng: number | null;
  personKm: number | null;
  skewMs: number | null;
};

export type HomeTimeRebuild = { read: number; written: number; measured: number };

/**
 * Re-measure every punched-in day in the window (business dates, both ends
 * counted), optionally for one person.
 */
export async function recomputeHomeTime(
  window: { from: string; to: string },
  opts: { userId?: string } = {},
): Promise<HomeTimeRebuild> {
  const config = await getConfig();
  const settings = {
    radiusM: config["mbos.attendance.homeRadiusM"],
    graceMs: config["mbos.attendance.homeGraceMinutes"] * 60_000,
    autoCloseMs: config["mbos.attendance.homeAutoPunchOutMinutes"] * 60_000,
    maxGapMs: config["mbos.attendance.homeMaxGapMinutes"] * 60_000,
    leaveConfirm: config["mbos.attendance.homeLeaveConfirmFixes"],
    maxAccuracyM: config["mbos.location.gpsAccuracyThresholdM"],
  };
  const companyKm = config["mbos.attendance.nearHomeKm"];
  const minBeyondMs = config["mbos.attendance.nearHomeMinMinutesBeyond"] * 60_000;
  const beatShare = config["mbos.attendance.nearHomeBeatShare"];
  const skewFlagMs = config["mbos.attendance.clockSkewFlagSeconds"] * 1000;

  const who = opts.userId ? sql`and d.user_id = ${opts.userId}` : sql``;
  const rows = (await db.execute<DayRow>(sql`
    select d.id,
           d.user_id as "userId",
           d.day::text as day,
           d.sessions,
           d.check_in_at as "checkInAt",
           d.check_out_at as "checkOutAt",
           (${approvedLeaveSql("d")} or ${holidaySql("d")}) as "onLeaveOrHoliday",
           pin.id as "pinId",
           pin.lat as "pinLat",
           pin.lng as "pinLng",
           u.mbos_near_home_km as "personKm",
           dev.clock_skew_ms as "skewMs"
      from mbos_attendance_days d
      join users u on u.id = d.user_id
      left join lateral (
        select p.id, p.lat, p.lng
          from mbos_home_pins p
         where p.user_id = d.user_id
           and p.status in ('approved', 'replaced')
           and p.decided_at < ((d.day + 1)::timestamp at time zone ${APP_TIMEZONE})
         order by p.decided_at desc
         limit 1
      ) pin on true
      left join lateral (
        select v.clock_skew_ms
          from mbos_devices v
         where v.user_id = d.user_id
           and v.active
           and v.clock_skew_at is not null
         order by v.clock_skew_at desc
         limit 1
      ) dev on true
     where d.day between ${window.from}::date and ${window.to}::date
       and d.check_in_at is not null
       ${who}
     order by d.day
  `)) as unknown as DayRow[];

  let written = 0;
  let measured = 0;
  const serverNow = Date.now();

  for (const row of rows) {
    const sessions = sessionsOf(row);
    const skew = row.skewMs != null && Math.abs(row.skewMs) > skewFlagMs ? row.skewMs : 0;

    if (row.onLeaveOrHoliday || row.pinId == null || row.pinLat == null || row.pinLng == null) {
      written += await write(row.id, {
        homePinId: row.pinId,
        homeMeasured: row.onLeaveOrHoliday ? "leave_or_holiday" : "no_pin",
        clockSkewMs: skew || null,
      });
      continue;
    }

    const home = { lat: row.pinLat, lng: row.pinLng };
    const personKm = row.personKm ?? companyKm;
    const nearHomeM = Math.max(0, personKm) * 1000;
    const nowPhone = serverNow + skew;

    const first = Math.min(...sessions.map((s) => s.inAt));
    const last = Math.max(...sessions.map((s) => s.outAt ?? nowPhone));
    const fixes = await fixesBetween(row.userId, first - 60_000, last + 60_000);

    const facts = readingFacts(fixes, settings.maxGapMs);
    const homeEvents = await homeEventsBetween(row.userId, first - 60_000, last + 60_000);
    const result = homeTime({
      sessions,
      /* A reading the phone marked as FAKE proves nothing about where he was. */
      fixes: fixes.filter((f) => f.mocked !== true),
      home,
      nowMs: nowPhone,
      settings: { ...settings, nearHomeM },
    });
    if (result.measured) measured++;

    const [planned, visitsNear] = await Promise.all([
      plannedStopsNear(row.userId, row.day, home, nearHomeM),
      visitsNearHome(row.userId, row.day, home, nearHomeM),
    ]);
    const verdict = nearHomeVerdict({
      measured: result.measured,
      nearHomeM,
      furthestM: result.furthestM,
      beyondNearMs: result.beyondNearMs,
      minBeyondMs,
      plannedStops: planned.total,
      plannedStopsNear: planned.near,
      beatShare,
    });

    /* Back onto the office's clock. */
    const off = (t: number | null) => (t == null ? null : new Date(t - skew));
    written += await write(row.id, {
      homePinId: row.pinId,
      homeMeasured: result.measured ? "measured" : "no_trail",
      homeLeftAt: off(result.leftAt),
      homeBackAt: off(result.backAt),
      homeClosedAt: off(result.closedAt),
      homeStartSeconds: seconds(result.startMs),
      homeEndSeconds: seconds(result.endMs),
      homeDeductSeconds: seconds(result.deductMs),
      homeGapSeconds: seconds(result.gapMs),
      furthestFromHomeM: result.measured ? result.furthestM : null,
      beyondNearHomeSeconds: result.measured ? seconds(result.beyondNearMs) : null,
      nearHome: verdict,
      nearHomeVisits: verdict === "stayed_near" ? visitsNear : null,
      clockSkewMs: skew || null,
      mockFixes: facts.mockFixes,
      mockLocationAt: off(facts.mockAt),
      stillSeconds: facts.stillMs == null ? null : seconds(facts.stillMs),
      vehicleSeconds: facts.vehicleMs == null ? null : seconds(facts.vehicleMs),
      homeEvents,
    });
  }

  return { read: rows.length, written, measured };
}

function sessionsOf(row: DayRow): HomeSession[] {
  const stored = (row.sessions ?? []).filter((s) => typeof s?.inAt === "number");
  if (stored.length) return stored.map((s) => ({ inAt: s.inAt, outAt: s.outAt ?? null }));
  /* A row an older handset wrote carries only the two marks. */
  const inAt = row.checkInAt ? new Date(row.checkInAt).getTime() : null;
  if (inAt == null) return [];
  return [{ inAt, outAt: row.checkOutAt ? new Date(row.checkOutAt).getTime() : null }];
}

type StoredFix = HomeFix & { mocked: boolean | null; activity: string | null };

async function fixesBetween(userId: string, fromMs: number, toMs: number): Promise<StoredFix[]> {
  const rows = (await db.execute<{ at: string; lat: number; lng: number; accuracyM: number | null; mocked: boolean | null; activity: string | null }>(sql`
    select p.at, p.lat, p.lng, p.accuracy_m as "accuracyM", p.mocked, p.activity
      from mbos_positions p
     where p.user_id = ${userId}
       and p.at between ${new Date(fromMs).toISOString()}::timestamptz and ${new Date(toMs).toISOString()}::timestamptz
     order by p.at
  `)) as unknown as { at: string; lat: number; lng: number; accuracyM: number | null; mocked: boolean | null; activity: string | null }[];
  return rows.map((r) => ({
    at: new Date(r.at).getTime(),
    lat: r.lat,
    lng: r.lng,
    accuracyM: r.accuracyM,
    mocked: r.mocked,
    activity: r.activity,
  }));
}


/** The day's planned stops whose shop has a pin, and how many sit inside the circle. */
async function plannedStopsNear(
  userId: string,
  day: string,
  home: { lat: number; lng: number },
  nearHomeM: number,
): Promise<{ total: number; near: number }> {
  if (nearHomeM <= 0) return { total: 0, near: 0 };
  const rows = (await db.execute<{ lat: number; lng: number }>(sql`
    select c.gps_lat as lat, c.gps_lng as lng
      from mbos_journey_plans jp
      join mbos_journey_stops js on js.plan_id = jp.id
      join customers c on c.id = js.customer_id
     where jp.user_id = ${userId}
       and jp.plan_date = ${day}::date
       and c.gps_lat is not null
       and c.gps_lng is not null
  `)) as unknown as { lat: number; lng: number }[];
  const near = rows.filter((r) => metresBetween(home.lat, home.lng, r.lat, r.lng) <= nearHomeM).length;
  return { total: rows.length, near };
}

/** Visits checked in that day from inside the near-home circle. */
async function visitsNearHome(
  userId: string,
  day: string,
  home: { lat: number; lng: number },
  nearHomeM: number,
): Promise<number> {
  if (nearHomeM <= 0) return 0;
  const rows = (await db.execute<{ lat: number; lng: number }>(sql`
    select v.check_in_lat as lat, v.check_in_lng as lng
      from mbos_visits v
     where v.salesman_id = ${userId}
       and (v.check_in_at at time zone ${APP_TIMEZONE})::date = ${day}::date
       and v.check_in_lat is not null
       and v.check_in_lng is not null
  `)) as unknown as { lat: number; lng: number }[];
  return rows.filter((r) => metresBetween(home.lat, home.lng, r.lat, r.lng) <= nearHomeM).length;
}

function seconds(ms: number): number {
  return Math.round(ms / 1000);
}

/** Geofence crossings of the home circle the OS reported in the window, or null where none ever were. */
async function homeEventsBetween(userId: string, fromMs: number, toMs: number): Promise<number | null> {
  const rows = (await db.execute<{ n: number }>(sql`
    select count(*)::int as n from mbos_home_events e
     where e.user_id = ${userId}
       and e.at between ${new Date(fromMs).toISOString()}::timestamptz and ${new Date(toMs).toISOString()}::timestamptz
  `)) as unknown as { n: number }[];
  const n = rows[0]?.n ?? 0;
  return n > 0 ? n : null;
}

type HomeColumns = {
  homePinId: string | null;
  homeMeasured: string;
  homeLeftAt?: Date | null;
  homeBackAt?: Date | null;
  homeClosedAt?: Date | null;
  homeStartSeconds?: number | null;
  homeEndSeconds?: number | null;
  homeDeductSeconds?: number | null;
  homeGapSeconds?: number | null;
  furthestFromHomeM?: number | null;
  beyondNearHomeSeconds?: number | null;
  nearHome?: string | null;
  nearHomeVisits?: number | null;
  clockSkewMs: number | null;
  mockFixes?: number | null;
  mockLocationAt?: Date | null;
  stillSeconds?: number | null;
  vehicleSeconds?: number | null;
  homeEvents?: number | null;
};

/**
 * One day's columns, written only where something moved — the comparison is
 * the output, never the inputs, for the reason the verdict service gives. A
 * key left out is written as NULL: an unmeasured day must not keep the
 * figures of a measurement that no longer applies.
 */
async function write(id: string, c: HomeColumns): Promise<number> {
  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
  const updated = await db.execute<{ id: string }>(sql`
    update mbos_attendance_days d set
      home_pin_id = ${c.homePinId}::text,
      home_measured = ${c.homeMeasured}::text,
      home_left_at = ${iso(c.homeLeftAt)}::timestamptz,
      home_back_at = ${iso(c.homeBackAt)}::timestamptz,
      home_closed_at = ${iso(c.homeClosedAt)}::timestamptz,
      home_start_seconds = ${c.homeStartSeconds ?? null}::int,
      home_end_seconds = ${c.homeEndSeconds ?? null}::int,
      home_deduct_seconds = ${c.homeDeductSeconds ?? null}::int,
      home_gap_seconds = ${c.homeGapSeconds ?? null}::int,
      furthest_from_home_m = ${c.furthestFromHomeM ?? null}::int,
      beyond_near_home_seconds = ${c.beyondNearHomeSeconds ?? null}::int,
      near_home = ${c.nearHome ?? null}::text,
      near_home_visits = ${c.nearHomeVisits ?? null}::int,
      clock_skew_ms = ${c.clockSkewMs}::int,
      mock_fixes = ${c.mockFixes ?? null}::int,
      mock_location_at = ${iso(c.mockLocationAt)}::timestamptz,
      still_seconds = ${c.stillSeconds ?? null}::int,
      vehicle_seconds = ${c.vehicleSeconds ?? null}::int,
      home_events = ${c.homeEvents ?? null}::int,
      home_computed_at = now()
     where d.id = ${id}
       and (d.home_pin_id is distinct from ${c.homePinId}::text
         or d.home_measured is distinct from ${c.homeMeasured}::text
         or d.home_left_at is distinct from ${iso(c.homeLeftAt)}::timestamptz
         or d.home_back_at is distinct from ${iso(c.homeBackAt)}::timestamptz
         or d.home_closed_at is distinct from ${iso(c.homeClosedAt)}::timestamptz
         or d.home_start_seconds is distinct from ${c.homeStartSeconds ?? null}::int
         or d.home_end_seconds is distinct from ${c.homeEndSeconds ?? null}::int
         or d.home_deduct_seconds is distinct from ${c.homeDeductSeconds ?? null}::int
         or d.home_gap_seconds is distinct from ${c.homeGapSeconds ?? null}::int
         or d.furthest_from_home_m is distinct from ${c.furthestFromHomeM ?? null}::int
         or d.beyond_near_home_seconds is distinct from ${c.beyondNearHomeSeconds ?? null}::int
         or d.near_home is distinct from ${c.nearHome ?? null}::text
         or d.near_home_visits is distinct from ${c.nearHomeVisits ?? null}::int
         or d.clock_skew_ms is distinct from ${c.clockSkewMs}::int
         or d.mock_fixes is distinct from ${c.mockFixes ?? null}::int
         or d.mock_location_at is distinct from ${iso(c.mockLocationAt)}::timestamptz
         or d.still_seconds is distinct from ${c.stillSeconds ?? null}::int
         or d.vehicle_seconds is distinct from ${c.vehicleSeconds ?? null}::int
         or d.home_events is distinct from ${c.homeEvents ?? null}::int)
    returning d.id
  `);
  return updated.length;
}

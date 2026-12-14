import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { APP_TIMEZONE } from "../business-date";
import { placeNameSql } from "./place-filter-service";
import { shopNameSql } from "./shop-name-sql";
import { roadLegsForPairs } from "./ola-distance-service";
import { splitTrailIntoTrips } from "../engines/trail-trips";
import { compareToOla, tripMotion, type OlaComparison, type SpeedingSpell, type TripMode } from "../engines/trip-motion";
import type { PhoneReading } from "../engines/phone-day";
import { pairKey } from "../road-legs";
import {
  lastKnownPositions,
  trackForDay,
  visitsBetween,
  type LastKnown,
  type TrackPoint,
  type VisitRow,
} from "./sales-service";

/* ---------------------------------------------------------------------------
 * EVERYTHING ONE SALESMAN DID ON ONE DAY, for the page Today and the Live map
 * open in a new tab (`/sales/live/[id]`).
 *
 * Every read here is one the Sales Dashboard already makes for the whole team,
 * asked of one person — the visits are `visitsBetween`, the trail is
 * `trackForDay`, the pin is `lastKnownPositions` — so a figure on this page and
 * the same figure on the team's screens cannot disagree.
 *
 * SCOPE IS ASKED ONCE, ON THE SUBJECT. `lastKnownPositions` is already narrowed
 * to this manager's team; a salesman who is not in it answers null, and the
 * page says so rather than showing somebody else's day.
 * ------------------------------------------------------------------------- */

const IST_DAY = sql.raw(`at time zone '${APP_TIMEZONE}'`);

export type DayAttendance = {
  sessions: { inAt: string | null; outAt: string | null }[];
  checkInAt: Date | null;
  checkOutAt: Date | null;
  checkInAddress: string | null;
  checkOutAddress: string | null;
  withinGeofence: boolean | null;
  geofenceDistanceM: number | null;
  regularisationReason: string | null;
  autoCheckedOut: boolean;
  status: string | null;
  workedSeconds: number | null;
  /** How he said he was travelling at the punch-in, and the meter either end. */
  vehicle: string | null;
  odometerStartKm: number | null;
  odometerEndKm: number | null;
};

export type DayPlan = {
  city: string | null;
  dayState: string | null;
  stops: {
    customerId: string;
    customerName: string;
    customerKind: string;
    thirdParty: boolean;
    sequence: number | null;
    status: string;
    actualVisitAt: Date | null;
    skipReason: string | null;
  }[];
};

export type DayOrder = {
  id: string;
  at: Date;
  customerId: string | null;
  customerName: string | null;
  totalPaise: number;
  status: string;
  lines: number;
  visitId: string | null;
};

export type DayPayment = {
  id: string;
  at: Date;
  customerId: string | null;
  customerName: string | null;
  amountPaise: number;
  mode: string | null;
  status: string;
  visitId: string | null;
};

/** Every other act the handset recorded, with the facts each kind carries. */
export type DayAct = {
  entityType: string;
  entityId: string;
  at: Date;
  lat: number | null;
  lng: number | null;
  noFixReason: string | null;
  customerId: string | null;
  customerName: string | null;
  customerKind: string | null;
  /** One line about it — the sample's product, the complaint's category, the task's title. */
  detail: string | null;
  status: string | null;
  /** The lead itself, on a `lead` act — drawn as a card, the way a visit is. */
  lead: DayLead | null;
};

/**
 * A lead he raised or worked, as the record reads NOW — a shop he walked into
 * and captured has no visit row, so this is all the day can say about it.
 */
export type DayLead = {
  /** Raised that day, rather than one he already had and changed. */
  isNew: boolean;
  stage: string | null;
  city: string | null;
  contactPerson: string | null;
  phone: string | null;
  requirement: string | null;
  monthlyLitres: number | null;
  competitor: string | null;
  notes: string | null;
  nextFollowUpDate: string | null;
  /** The shop front photographed at capture — `mbos_lead` attachments. */
  photoIds: string[];
};

export type SalesmanDayDetail = {
  person: LastKnown;
  attendance: DayAttendance | null;
  plan: DayPlan | null;
  visits: VisitRow[];
  orders: DayOrder[];
  payments: DayPayment[];
  acts: DayAct[];
  trail: TrackPoint[];
  /** What the phone itself was doing, minute by minute — `mbos_phone_readings`. */
  readings: PhoneReading[];
};

export async function salesmanDay(salesmanId: string, day: string): Promise<SalesmanDayDetail | null> {
  const team = await lastKnownPositions(day);
  const person = team.find((r) => r.salesmanId === salesmanId);
  if (!person) return null;

  const [attendance, plan, visits, orders, payments, acts, trail, readings] = await Promise.all([
    attendanceOf(salesmanId, day),
    planOf(salesmanId, day),
    visitsBetween({ from: day, to: day, salesmanId }),
    ordersOf(salesmanId, day),
    paymentsOf(salesmanId, day),
    actsOf(salesmanId, day),
    trackForDay(salesmanId, day),
    readingsOf(salesmanId, day),
  ]);

  return { person, attendance, plan, visits, orders, payments, acts, trail, readings };
}

async function attendanceOf(userId: string, day: string): Promise<DayAttendance | null> {
  const [row] = (await db.execute(sql`
    select coalesce(d.sessions, '[]'::jsonb) as sessions,
           d.check_in_at as "checkInAt", d.check_out_at as "checkOutAt",
           d.check_in_address as "checkInAddress", d.check_out_address as "checkOutAddress",
           d.within_geofence as "withinGeofence", d.geofence_distance_m as "geofenceDistanceM",
           d.regularisation_reason as "regularisationReason",
           coalesce(d.auto_checked_out, false) as "autoCheckedOut",
           d.status::text as status, d.worked_seconds as "workedSeconds",
           (select coalesce(m.label, l.mode_key)
              from mbos_travel_legs l
              left join mbos_travel_modes m on m.key = l.mode_key
             where l.user_id = d.user_id and l.origin = 'session'
               and (l.started_at ${IST_DAY})::date = d.day
             order by l.started_at asc limit 1) as vehicle,
           (select l.odometer_start_km from mbos_travel_legs l
             where l.user_id = d.user_id and l.origin = 'session'
               and (l.started_at ${IST_DAY})::date = d.day
             order by l.started_at asc limit 1) as "odometerStartKm",
           (select l.odometer_end_km from mbos_travel_legs l
             where l.user_id = d.user_id and l.origin = 'session'
               and (l.started_at ${IST_DAY})::date = d.day
             order by l.started_at desc limit 1) as "odometerEndKm"
      from mbos_attendance_days d
     where d.user_id = ${userId} and d.day = ${day}::date
  `)) as unknown as DayAttendance[];
  if (!row) return null;
  /* Raw `db.execute` hands timestamps back as strings — see `trackForDay`. */
  return {
    ...row,
    checkInAt: row.checkInAt ? new Date(row.checkInAt) : null,
    checkOutAt: row.checkOutAt ? new Date(row.checkOutAt) : null,
    sessions: normaliseSessions(row.sessions),
  };
}

/** The handset stores instants as epoch milliseconds; older rows as text. */
function normaliseSessions(raw: unknown): DayAttendance["sessions"] {
  if (!Array.isArray(raw)) return [];
  const iso = (v: unknown) =>
    v == null ? null : typeof v === "number" ? new Date(v).toISOString() : String(v);
  return raw.map((s: { inAt?: unknown; outAt?: unknown }) => ({ inAt: iso(s?.inAt), outAt: iso(s?.outAt) }));
}

async function planOf(userId: string, day: string): Promise<DayPlan | null> {
  const [plan] = (await db.execute<{ id: string; city: string | null; dayState: string | null }>(sql`
    select p.id, p.city, p.day_state::text as "dayState"
      from mbos_journey_plans p
     where p.user_id = ${userId} and p.plan_date = ${day}::date
     limit 1
  `)) as unknown as { id: string; city: string | null; dayState: string | null }[];
  if (!plan) return null;
  const stops = (await db.execute(sql`
    select s.customer_id as "customerId", ${shopNameSql("c")} as "customerName", c.kind::text as "customerKind",
           c.third_party as "thirdParty", s.sequence, s.status::text as status,
           s.actual_visit_at as "actualVisitAt", s.skip_reason as "skipReason"
      from mbos_journey_stops s
      join customers c on c.id = s.customer_id
     where s.plan_id = ${plan.id}
     order by s.sequence asc nulls last, ${shopNameSql("c")} asc
  `)) as unknown as DayPlan["stops"];
  return {
    city: plan.city,
    dayState: plan.dayState,
    stops: stops.map((s) => ({ ...s, actualVisitAt: s.actualVisitAt ? new Date(s.actualVisitAt) : null })),
  };
}

async function ordersOf(userId: string, day: string): Promise<DayOrder[]> {
  const rows = (await db.execute(sql`
    select o.id, o.ordered_at as at, o.customer_id as "customerId", ${shopNameSql("c")} as "customerName",
           o.total_amount as "totalPaise", o.status::text as status,
           coalesce(jsonb_array_length(case when jsonb_typeof(o.line_items) = 'array' then o.line_items end), 0)::int as lines,
           o.visit_id as "visitId"
      from orders o
      left join customers c on c.id = o.customer_id
     where o.created_by_id = ${userId} and o.source = 'mbos'
       and (o.ordered_at ${IST_DAY})::date = ${day}::date
     order by o.ordered_at asc
  `)) as unknown as DayOrder[];
  return rows.map((r) => ({ ...r, at: new Date(r.at), totalPaise: Number(r.totalPaise ?? 0) }));
}

async function paymentsOf(userId: string, day: string): Promise<DayPayment[]> {
  const rows = (await db.execute(sql`
    select r.id, r.created_at as at, r.customer_id as "customerId", ${shopNameSql("c")} as "customerName",
           r.amount as "amountPaise", r.mode, r.status::text as status, r.visit_id as "visitId"
      from payment_receipts r
      left join customers c on c.id = r.customer_id
     where r.reported_by_id = ${userId} and r.source = 'mbos'
       and r.received_at = ${day}::date
     order by r.created_at asc
  `)) as unknown as DayPayment[];
  return rows.map((r) => ({ ...r, at: new Date(r.at), amountPaise: Number(r.amountPaise ?? 0) }));
}

/**
 * Every other act, off `mbos_activity_locations` — the one place every write
 * the handset makes is recorded with where it was made. Orders and payments
 * are read off their own tables above, so they are left out here; so are
 * visits and the punch, which the page has in full.
 */
async function actsOf(userId: string, day: string): Promise<DayAct[]> {
  const rows = (await db.execute(sql`
    select a.entity_type as "entityType", a.entity_id as "entityId",
           coalesce(a.captured_at, a.created_at) as at,
           a.lat, a.lng, a.reason as "noFixReason",
           coalesce(lc.id, sc.id, cc.id, tc.id) as "customerId",
           coalesce(${shopNameSql("lc")}, ${shopNameSql("sc")}, ${shopNameSql("cc")}, ${shopNameSql("tc")}) as "customerName",
           coalesce(lc.kind, sc.kind, cc.kind, tc.kind)::text as "customerKind",
           case a.entity_type
             when 'sample' then concat_ws(' · ', p.name,
                                case when s.quantity_cans is not null then s.quantity_cans || ' cans' end)
             when 'complaint' then concat_ws(' · ', replace(cm.category::text, '_', ' '), left(cm.description, 140))
             when 'task' then t.title
           end as detail,
           case a.entity_type
             when 'sample' then s.state::text
             when 'complaint' then cm.status::text
             when 'task' then t.status::text
           end as status,
           case when a.entity_type = 'lead' and lc.id is not null then jsonb_build_object(
             'isNew', (lc.created_at ${IST_DAY})::date = ${day}::date,
             'stage', lc.lead_stage::text,
             'city', ${placeNameSql("lc", "city", "city")},
             'contactPerson', coalesce(lc.contact_person, case when lc.company_name is not null then lc.name end),
             'phone', lc.phone,
             'requirement', lc.lead_requirement,
             'monthlyLitres', lc.lead_monthly_volume_litres,
             'competitor', lc.lead_competitor,
             'notes', lc.lead_notes,
             'nextFollowUpDate', lc.lead_next_follow_up_date::text,
             'photoIds', coalesce((
               select jsonb_agg(f.id order by f.uploaded_at desc)
                 from attachments f
                where f.parent_type = 'mbos_lead' and f.parent_id = lc.id and f.status = 'available'
             ), '[]'::jsonb)
           ) end as lead
      from mbos_activity_locations a
      left join customers lc on a.entity_type in ('lead', 'customer') and lc.id = a.entity_id
      left join mbos_samples s on a.entity_type = 'sample' and s.id = a.entity_id
      left join products p on p.id = s.product_id
      left join customers sc on sc.id = s.customer_id
      left join complaints cm on a.entity_type = 'complaint' and cm.id = a.entity_id
      left join customers cc on cc.id = cm.customer_id
      left join mbos_tasks t on a.entity_type = 'task' and t.id = a.entity_id
      left join customers tc on tc.id = t.customer_id
     where a.user_id = ${userId}
       and (coalesce(a.captured_at, a.created_at) ${IST_DAY})::date = ${day}::date
       and a.entity_type not in ('visit', 'order', 'payment', 'attendance')
     order by coalesce(a.captured_at, a.created_at) asc
     limit 500
  `)) as unknown as DayAct[];
  return rows.map((r) => ({ ...r, at: new Date(r.at) }));
}

/**
 * The phone's readings for the day, oldest first.
 *
 * Scoped by the caller: `salesmanDay` has already answered null for anybody
 * outside the manager's team before this runs, so it is never reached for
 * somebody else's day.
 */
async function readingsOf(userId: string, day: string): Promise<PhoneReading[]> {
  const rows = (await db.execute(sql`
    select r.at, r.received_at as "receivedAt", r.battery_percent as "batteryPercent",
           r.battery_charging as "batteryCharging", r.network, r.cell_gen as "cellGen",
           r.signal_level as "signalLevel", r.carrier, r.ringer, r.dnd
      from mbos_phone_readings r
     where r.user_id = ${userId}
       and (r.at ${IST_DAY})::date = ${day}::date
     order by r.at asc
     limit 5000
  `)) as unknown as (Omit<PhoneReading, "at" | "receivedAt"> & { at: string; receivedAt: string | null })[];
  /* Raw `db.execute` hands timestamps back as strings — see `trackForDay`. */
  return rows.map((r) => ({ ...r, at: new Date(r.at), receivedAt: r.receivedAt ? new Date(r.receivedAt) : null }));
}

/** One trip of the day, as the timeline and the trip window describe it. */
export type TripFact = {
  index: number;
  startAt: Date;
  endAt: Date;
  metres: number;
  from: { lat: number; lng: number };
  to: { lat: number; lng: number };
  mode: TripMode;
  vehicleMinutes: number;
  footMinutes: number;
  stillMinutes: number;
  avgKmh: number | null;
  topKmh: number | null;
  topAt: Date | null;
  speeding: SpeedingSpell[];
  /** Ola's time for the same two ends. Null: on foot, over the request budget, or Ola had no answer. */
  ola: OlaComparison | null;
};

export type TripFactOptions = {
  gapMetres: number;
  dwellRadiusMetres: number;
  tripBreakMinutes: number;
  speedLimitKmh: number;
  speedingMinSeconds: number;
  maxAccuracyM: number;
  slowerMinMinutes: number;
  slowerPercent: number;
  olaBudget: number;
};

/**
 * Every trip of the day, with how it was travelled and Ola's time beside it.
 *
 * The trips are `splitTrailIntoTrips` with the map's own thresholds — the same
 * function the timeline and the map use — so a trip here and a trip there are
 * the same stretch of road. Ola is asked only about trips made by vehicle: its
 * time for a walk is a driving time, and comparing a walk with it says nothing.
 */
export async function tripFactsForDay(trail: TrackPoint[], o: TripFactOptions): Promise<TripFact[]> {
  /* The SAME trail the timeline splits, shop check-ins included, so the trips
     here line up with the trips it lists. */
  const trips = splitTrailIntoTrips(trail, {
    gapMetres: o.gapMetres,
    dwellRadiusMetres: o.dwellRadiusMetres,
    tripBreakMinutes: o.tripBreakMinutes,
  });
  const facts = trips.map((t) => {
    const motion = tripMotion(t.points, {
      speedLimitKmh: o.speedLimitKmh,
      speedingMinSeconds: o.speedingMinSeconds,
      maxAccuracyM: o.maxAccuracyM,
    });
    const first = t.points[0]!;
    const last = t.points[t.points.length - 1]!;
    return {
      index: t.index,
      startAt: t.startAt,
      endAt: t.endAt,
      metres: t.metres,
      from: { lat: first.lat, lng: first.lng },
      to: { lat: last.lat, lng: last.lng },
      mode: motion.mode,
      vehicleMinutes: motion.vehicleMinutes,
      footMinutes: motion.footMinutes,
      stillMinutes: motion.stillMinutes,
      avgKmh: motion.avgKmh,
      topKmh: motion.topKmh,
      topAt: motion.topAt,
      speeding: motion.speeding,
      ola: null as OlaComparison | null,
    };
  });

  const byVehicle = facts.filter((f) => f.mode === "vehicle");
  if (byVehicle.length && o.olaBudget > 0) {
    try {
      const legs = await roadLegsForPairs(
        byVehicle.map((f) => ({ from: f.from, to: f.to })),
        o.olaBudget,
      );
      for (const f of byVehicle) {
        const leg = legs.get(pairKey(f.from, f.to));
        if (!leg) continue;
        f.ola = compareToOla(
          { seconds: (f.endAt.getTime() - f.startAt.getTime()) / 1000, metres: f.metres },
          leg,
          { minMinutes: o.slowerMinMinutes, percent: o.slowerPercent },
        );
      }
    } catch (error) {
      /* Ola is a yardstick beside the day, never a reason the day cannot be shown. */
      console.error("salesman day: Ola trip times not read", error);
    }
  }
  return facts;
}

import { all, getKv, one, setKv } from '../db';
import { getConfig } from './config';
import { isoDate } from '../lib/format';
import {
  addDays,
  dayHoursLimit,
  daysBetween,
  settle,
  tourOn,
  type ActiveTour,
  type TourRowFacts,
} from '../engines/tour';

/**
 * OUTSTATION TOURS — the half that reads the phone.
 *
 * Imports the database and configuration and nothing else at the top, because
 * the trail recorder and `arrival.ts` ask `maxDayHoursFor` and neither may
 * drag the outbox in with it. The one write here (`endTourEarly`) loads the
 * write path when it runs. The rule itself is `engines/tour.ts`.
 */

export type { ActiveTour } from '../engines/tour';

const TOUR_COLUMNS =
  'id, startDate, endDate, endedOn, state, cities, nights, advancePaise, estimatedCostPaise, travelMode';

/**
 * THE tour covering `day` — approved, not ended before it — or null. Every
 * screen asks this, and so does the hour limit, so a tour Home draws is the
 * tour the tracker honours.
 */
export async function activeTourOn(day: string): Promise<ActiveTour | null> {
  try {
    const rows = await all<TourRowFacts>(
      `SELECT ${TOUR_COLUMNS} FROM tours WHERE state = 'Approved' AND startDate <= ? AND endDate >= ?`,
      [day, day],
    );
    return tourOn(rows, day);
  } catch {
    /* A phone whose schema predates the columns proves no tour. */
    return null;
  }
}

/**
 * How many hours the session opened at `inAt` may stay open: the tour's
 * ceiling when it was opened on a tour day, the ordinary one otherwise.
 * `currentRow`, the trail recorder and the arrival all ask this one function.
 */
export async function maxDayHoursFor(inAt: number | null): Promise<number> {
  const serviceHours = await getConfig<number>('mbos.location.serviceMaxDayHours', 16);
  if (inAt == null) return Math.max(1, serviceHours);
  const tourHours = await getConfig<number>('mbos.attendance.tourMaxDayHours', 30);
  const onTour = (await activeTourOn(isoDate(new Date(inAt)))) != null;
  return dayHoursLimit({ onTour, serviceHours, tourHours });
}

/**
 * "Back home, tour over" before the last planned day. The office keeps
 * `ended_on`; the phone writes its own copy at once, so the tour stops
 * covering tomorrow even with no signal. Paperwork, so no location.
 */
export async function endTourEarly(tourId: string, day: string): Promise<void> {
  const { updateAndQueue } = await import('./write');
  await updateAndQueue({
    table: 'tours',
    entityType: 'tour',
    id: tourId,
    patch: { endedOn: day },
    location: false,
  });
}

/* ------------------------------------------------ travelling overnight */

/**
 * "Travelling overnight" is NOT a punch-out: the day stays open on the bus and
 * he closes it when he gets there. One at a time, so a kv record — and it is a
 * record and not state, because Android reaps this app on a night bus.
 */
export type Overnight = {
  tourId: string;
  /** The open session it belongs to; a different session means it is stale. */
  sessionInAt: number;
  from: string | null;
  to: string | null;
  at: number;
};

const OVERNIGHT_KEY = 'tour.overnight';

export async function startOvernight(value: Overnight): Promise<void> {
  await setKv(OVERNIGHT_KEY, JSON.stringify(value));
}

export async function clearOvernight(): Promise<void> {
  await setKv(OVERNIGHT_KEY, '');
}

/**
 * The overnight in progress, for the session still open — or null. A record
 * left from a session that has since closed (he punched out some other way)
 * is rubbed out rather than restored.
 */
export async function travellingOvernight(openSessionInAt: number | null): Promise<Overnight | null> {
  const raw = await getKv(OVERNIGHT_KEY).catch(() => null);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Overnight;
    if (openSessionInAt != null && v.sessionInAt === openSessionInAt) return v;
  } catch {
    /* fall through */
  }
  await clearOvernight().catch(() => {});
  return null;
}

/* ------------------------------------------------------ what Home draws */

export type LastNight = { city: string | null; punchedOutAt: number | null; dayEnd: string | null };

/** How yesterday on this tour ended, off his own attendance row. */
export async function lastNightOn(userId: string, day: string): Promise<LastNight | null> {
  const row = await one<{ dayEnd: string | null; nightHaltCity: string | null; checkOutAt: number | null }>(
    'SELECT dayEnd, nightHaltCity, checkOutAt FROM attendance_days WHERE userId = ? AND day = ?',
    [userId, addDays(day, -1)],
  ).catch(() => null);
  if (!row) return null;
  return { city: row.nightHaltCity, punchedOutAt: row.checkOutAt, dayEnd: row.dayEnd };
}

/** How today's day ended, where it already did — for the closed day's strip. */
export async function dayEndOn(userId: string, day: string): Promise<{ dayEnd: string | null; city: string | null } | null> {
  const row = await one<{ dayEnd: string | null; nightHaltCity: string | null }>(
    'SELECT dayEnd, nightHaltCity FROM attendance_days WHERE userId = ? AND day = ?',
    [userId, day],
  ).catch(() => null);
  return row ? { dayEnd: row.dayEnd, city: row.nightHaltCity } : null;
}

/** What he has logged on the tour's dates, in paise. Refused claims are not spending. */
export async function spentOnTour(userId: string, from: string, to: string): Promise<number> {
  const row = await one<{ total: number | null }>(
    `SELECT SUM(amountPaise) AS total FROM expenses
      WHERE userId = ? AND spentOn >= ? AND spentOn <= ? AND state <> 'Rejected'`,
    [userId, from, to],
  ).catch(() => null);
  return row?.total ?? 0;
}

export type TourSummary = {
  from: string;
  to: string;
  days: number;
  nights: number;
  workedMinutes: number;
  visits: number;
  orderValuePaise: number;
  /** Spent, grouped the way the bills read. */
  lines: { label: string; paise: number }[];
  spentPaise: number;
  advancePaise: number | null;
  settlement: ReturnType<typeof settle>;
  cities: string[];
};

const LINE_LABEL: Record<string, string> = {
  lodging: 'Hotels',
  travel: 'Fares',
  food: 'Food',
  other: 'Other',
};

/**
 * "Tour over": days, nights, his work, and the advance against what he
 * logged on the tour's dates. Read once, after a Back home punch-out.
 */
export async function tourSummary(userId: string, tour: ActiveTour, to: string): Promise<TourSummary> {
  const from = tour.startDate;
  const [worked, visits, lines, nightsRow] = await Promise.all([
    one<{ m: number | null }>(
      'SELECT SUM(workedMinutes) AS m FROM attendance_days WHERE userId = ? AND day >= ? AND day <= ?',
      [userId, from, to],
    ),
    one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM visits WHERE userId = ? AND COALESCE(checkInAt, clientCreatedAt) >= ?`,
      [userId, localMidnight(from)],
    ),
    all<{ category: string; allowance: number | null; total: number }>(
      `SELECT category, allowance, SUM(amountPaise) AS total FROM expenses
        WHERE userId = ? AND spentOn >= ? AND spentOn <= ? AND state <> 'Rejected'
        GROUP BY category, allowance ORDER BY total DESC`,
      [userId, from, to],
    ),
    one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM attendance_days WHERE userId = ? AND day >= ? AND day <= ? AND dayEnd IN ('night_halt','overnight')`,
      [userId, from, to],
    ),
  ]);
  const { ordersToday } = await import('./orders');
  const orders = await ordersToday(userId, localMidnight(from));

  const grouped = new Map<string, number>();
  for (const l of lines) {
    const label = l.allowance ? 'Allowances' : LINE_LABEL[l.category] ?? 'Other';
    grouped.set(label, (grouped.get(label) ?? 0) + (l.total ?? 0));
  }
  const spentPaise = [...grouped.values()].reduce((a, b) => a + b, 0);

  return {
    from,
    to,
    days: daysBetween(from, to) + 1,
    nights: nightsRow?.n ?? 0,
    workedMinutes: worked?.m ?? 0,
    visits: visits?.n ?? 0,
    orderValuePaise: orders.valuePaise,
    lines: [...grouped.entries()].map(([label, paise]) => ({ label, paise })),
    spentPaise,
    advancePaise: tour.advancePaise,
    settlement: settle(spentPaise, tour.advancePaise),
    cities: tour.cities,
  };
}

/** Local midnight of a `YYYY-MM-DD`, as epoch ms. */
function localMidnight(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

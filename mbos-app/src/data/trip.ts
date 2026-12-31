import { all, getKv, one, setKv } from '../db';
import { getConfig } from './config';
import { readHomePin } from './home-pin';
import { haversineMetres } from '../engines/geo';
import { watchTrip, type TripWatchState } from '../engines/trip-home';
import { isoDate } from '../lib/format';

/* ---------------------------------------------------------------------------
 * START TOUR / END TOUR, the phone's half.
 *
 * Separate from punching in and out on purpose: the punch is duty hours, this
 * is when he left and when he came back, and meals are worked out from it at
 * the office. The writes load `write.ts` when they run, as `data/tour.ts`
 * does, so the trail recorder can ask a question without dragging the outbox in.
 * ------------------------------------------------------------------------- */

export type Trip = {
  id: string;
  startDate: string;
  endDate: string;
  /** JSON list of towns. */
  cities: string;
  travelMode: string | null;
  state: string;
  startedAt: number | null;
  endedAt: number | null;
  endedOn: string | null;
};

const COLUMNS = 'id, startDate, endDate, cities, travelMode, state, startedAt, endedAt, endedOn';

export const townsOf = (t: Trip): string => {
  try {
    const list = JSON.parse(t.cities) as string[];
    return list.filter(Boolean).join(', ');
  } catch {
    return '';
  }
};

/** A started tour that has not ended. A week past its last date it is stale. */
export async function openTrip(): Promise<Trip | null> {
  const rows = await all<Trip>(
    `SELECT ${COLUMNS} FROM tours
      WHERE startedAt IS NOT NULL AND endedAt IS NULL AND endedOn IS NULL
        AND state NOT IN ('Rejected','Withdrawn','Cancelled','Declined') AND endDate >= ?
      ORDER BY startedAt DESC`,
    [isoDate(new Date(Date.now() - 7 * 86_400_000))],
  ).catch(() => []);
  return rows[0] ?? null;
}

/** An approved tour covering today that he has not started. */
export async function startableTrip(): Promise<Trip | null> {
  const today = isoDate(new Date());
  return one<Trip>(
    `SELECT ${COLUMNS} FROM tours
      WHERE state = 'Approved' AND startedAt IS NULL AND endedOn IS NULL
        AND startDate <= ? AND endDate >= ?
      ORDER BY startDate`,
    [today, today],
  ).catch(() => null);
}

export async function startTrip(tourId: string): Promise<void> {
  const { updateAndQueue } = await import('./write');
  await updateAndQueue({ table: 'tours', entityType: 'tour', id: tourId, patch: { startedAt: Date.now() } });
}

/** "I cannot go", before it has started. HR, who scheduled it, is told why. */
export async function declineTrip(tourId: string, reason: string): Promise<void> {
  const { updateAndQueue } = await import('./write');
  await updateAndQueue({
    table: 'tours',
    entityType: 'tour',
    id: tourId,
    patch: { state: 'Declined', decisionNote: reason },
    payloadExtras: { declinedReason: reason },
    location: false,
  });
}

export async function endTrip(tourId: string, at: number, byApp = false): Promise<void> {
  const { updateAndQueue } = await import('./write');
  await updateAndQueue({
    table: 'tours',
    entityType: 'tour',
    id: tourId,
    patch: { endedAt: at, endedOn: isoDate(new Date(at)) },
    payloadExtras: { endedByApp: byApp },
    /* A corrected time is typed later, somewhere else; it says nothing about where. */
    location: !byApp,
  });
}

/* ------------------------------------------------ ended by seeing him home */

export type AutoEnd = { tourId: string; at: number };

const WATCH_KEY = 'trip.watch';
const AUTO_KEY = 'trip.autoEnded';

export async function readAutoEnd(): Promise<AutoEnd | null> {
  const raw = await getKv(AUTO_KEY).catch(() => null);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AutoEnd;
  } catch {
    return null;
  }
}

export async function clearAutoEnd(): Promise<void> {
  await setKv(AUTO_KEY, '');
}

/** Metres from the approved home pin past which he is out of town. */
async function awayMetres(): Promise<number> {
  return (await getConfig<number>('mbos.tours.awayKm', 25)) * 1000;
}

/** Judge one reading. Returns the tour it ended, for the caller to say so. */
export async function watchTripHome(
  reading: { lat: number; lng: number; accuracyM: number | null; at: number; mocked?: boolean | null } | null,
): Promise<AutoEnd | null> {
  if (!reading) return null;
  const trip = await openTrip();
  if (!trip || trip.startedAt == null) return null;
  const pin = (await readHomePin()).approved;
  if (!pin) return null;

  let previous: TripWatchState | null = null;
  try {
    const raw = await getKv(WATCH_KEY);
    previous = raw ? (JSON.parse(raw) as TripWatchState) : null;
  } catch {
    previous = null;
  }
  const { state, backAt } = watchTrip({
    state: previous,
    tourId: trip.id,
    startedAt: trip.startedAt,
    home: pin,
    reading,
    homeRadiusM: await getConfig<number>('mbos.attendance.homeRadiusM', 150),
    awayM: await awayMetres(),
    maxAccuracyM: await getConfig<number>('mbos.location.gpsAccuracyThresholdM', 100),
  });
  await setKv(WATCH_KEY, JSON.stringify(state));
  if (backAt == null) return null;
  await endTrip(trip.id, backAt, true);
  const ended = { tourId: trip.id, at: backAt };
  await setKv(AUTO_KEY, JSON.stringify(ended));
  return ended;
}

/** Punched in out of town with no tour today: worth one question. */
export async function looksOnTour(fix: { lat: number; lng: number } | null): Promise<boolean> {
  if (!fix) return false;
  const pin = (await readHomePin()).approved;
  if (!pin) return false;
  if (haversineMetres(fix, pin) <= (await awayMetres())) return false;
  return !(await openTrip()) && !(await startableTrip());
}

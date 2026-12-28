import { haversineMetres } from './geo';

/* ---------------------------------------------------------------------------
 * HAS A STARTED TOUR COME HOME.
 *
 * A salesman who forgets End tour is ended by the app, but only after it has
 * seen him out of town and then inside his home circle. Without the first half,
 * pressing Start tour at his own door would end the tour in the same minute.
 *
 * The same reading rule as home-watch: a fake, unaccuracied or too-wide fix
 * proves nothing, and "away" must hold after the fix's own accuracy is taken
 * off. Pure: the caller keeps the state.
 * ------------------------------------------------------------------------- */

export type TripWatchState = { tourId: string; wentAway: boolean };

export function watchTrip(f: {
  state: TripWatchState | null;
  tourId: string;
  startedAt: number;
  home: { lat: number; lng: number };
  reading: { lat: number; lng: number; accuracyM: number | null; at: number; mocked?: boolean | null } | null;
  homeRadiusM: number;
  awayM: number;
  maxAccuracyM: number;
}): { state: TripWatchState; backAt: number | null } {
  const state: TripWatchState =
    f.state && f.state.tourId === f.tourId ? { ...f.state } : { tourId: f.tourId, wentAway: false };
  const r = f.reading;
  if (!r || r.mocked || r.at <= f.startedAt || r.accuracyM == null || !(r.accuracyM <= f.maxAccuracyM)) {
    return { state, backAt: null };
  }
  const d = haversineMetres(r, f.home);
  if (d - r.accuracyM > f.awayM) state.wentAway = true;
  else if (state.wentAway && d <= f.homeRadiusM) return { state, backAt: r.at };
  return { state, backAt: null };
}

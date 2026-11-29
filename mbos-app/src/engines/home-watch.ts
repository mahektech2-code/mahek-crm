import { haversineMetres } from './geo';

/* ---------------------------------------------------------------------------
 * HOME WATCH: the phone's own half of home time.
 *
 * The office measures home time from the trail after the fact
 * (`lib/engines/home-time.ts` on the server). This is what the phone does in
 * the moment, from each reading as it arrives:
 *
 *   - `not-left`  once, when he is still at home `notLeftMs` after punching
 *                 in: "your day starts when you set off";
 *   - `back-home` once, when he came back home and has been there `backMs`:
 *                 "you are home, punch out";
 *   - `close`     when he has been back home `autoCloseMs` and is still
 *                 punched in: the day is closed at the minute he got back.
 *
 * THE SAME READING RULE AS THE OFFICE: home only inside the circle, away only
 * outside it even after the reading's own accuracy is taken off, a reading
 * with no accuracy or one wider than the threshold ignored, and leaving only
 * after `leaveConfirm` away readings in a row. Two rules for one fact would
 * let the phone close a day the office then says never came home.
 *
 * A READING MARKED AS FAKE (`mocked`) PROVES NOTHING and is ignored here too.
 *
 * NEVER CLOSED while a shop visit is open — a shop next door to his house is a
 * visit, not a man at home — and never before he has LEFT: a man who has not
 * set off may be about to, and closing his day under him would cost the whole
 * afternoon. A man on the road is never at home, so never closed.
 *
 * Pure: the caller keeps the state between readings (in `kv`) and does the
 * notifying and the closing. docs/agents/home-time-and-field-integrity.md.
 * ------------------------------------------------------------------------- */

export type WatchSettings = {
  radiusM: number;
  maxAccuracyM: number;
  leaveConfirm: number;
  /** 0 sends no such reminder. */
  notLeftMs: number;
  /** 0 sends no such reminder. */
  backMs: number;
  autoCloseMs: number;
};

export type WatchState = {
  /** The punched-in stretch this state is about; a new one starts afresh. */
  sessionInAt: number;
  /** Away readings in a row, not yet enough to call it leaving. */
  awayRun: number;
  /** He has left home this stretch. */
  left: boolean;
  /** Since when he has been at home, unbroken, or null while away. */
  homeSince: number | null;
  notLeftAsked: boolean;
  backAsked: boolean;
  closed: boolean;
};

export type WatchReading = { lat: number; lng: number; accuracyM: number | null; at: number; mocked?: boolean | null };

export type WatchAction =
  | { kind: 'not-left'; sinceAt: number }
  | { kind: 'back-home'; backAt: number; closesAt: number }
  | { kind: 'close'; closeAt: number };

export function freshState(sessionInAt: number): WatchState {
  return { sessionInAt, awayRun: 0, left: false, homeSince: sessionInAt, notLeftAsked: false, backAsked: false, closed: false };
}

export function watchHome(f: {
  state: WatchState | null;
  sessionInAt: number;
  home: { lat: number; lng: number };
  reading: WatchReading | null;
  nowMs: number;
  visitOpen: boolean;
  settings: WatchSettings;
}): { state: WatchState; actions: WatchAction[] } {
  const s = f.settings;
  let st: WatchState = f.state && f.state.sessionInAt === f.sessionInAt ? { ...f.state } : freshState(f.sessionInAt);
  if (st.closed) return { state: st, actions: [] };

  const r = f.reading;
  if (r && r.at >= f.sessionInAt && !r.mocked && r.accuracyM != null && Number.isFinite(r.accuracyM) && r.accuracyM <= s.maxAccuracyM) {
    const d = haversineMetres(r, f.home);
    if (d <= s.radiusM) {
      st.awayRun = 0;
      if (st.homeSince == null) st.homeSince = r.at;
    } else if (d - r.accuracyM > s.radiusM) {
      st.awayRun += 1;
      if (st.awayRun >= Math.max(1, s.leaveConfirm)) {
        st = { ...st, left: true, homeSince: null, backAsked: false };
      }
    }
  }

  const actions: WatchAction[] = [];
  if (!st.left) {
    if (s.notLeftMs > 0 && !st.notLeftAsked && st.homeSince != null && f.nowMs - f.sessionInAt >= s.notLeftMs) {
      st.notLeftAsked = true;
      actions.push({ kind: 'not-left', sinceAt: f.sessionInAt });
    }
    return { state: st, actions };
  }

  if (st.homeSince != null) {
    const backAt = st.homeSince;
    const home = f.nowMs - backAt;
    if (!f.visitOpen && home >= s.autoCloseMs) {
      st.closed = true;
      actions.push({ kind: 'close', closeAt: backAt });
    } else if (s.backMs > 0 && !st.backAsked && home >= s.backMs) {
      st.backAsked = true;
      actions.push({ kind: 'back-home', backAt, closesAt: backAt + s.autoCloseMs });
    }
  }
  return { state: st, actions };
}

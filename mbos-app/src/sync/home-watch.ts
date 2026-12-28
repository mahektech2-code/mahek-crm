import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import { getKv, setKv } from '../db';
import { getConfig } from '../data/config';
import { currentSession } from '../data/session';
import { closeDayAtHome, currentRow, openSession, sessionsOf } from '../data/attendance';
import { readArrival } from '../data/arrival';
import { readHomePin } from '../data/home-pin';
import { watchTripHome } from '../data/trip';
import { watchHome, type WatchReading, type WatchState } from '../engines/home-watch';
import { ensureVisitReminderChannel, VISIT_REMINDER_CHANNEL } from '../native/push';
import { hhmm } from '../lib/format';

/* ---------------------------------------------------------------------------
 * HOME WATCH, WIRED: every reading that reaches JavaScript, judged against
 * his approved home pin while he is punched in.
 *
 * Called from the same two places `left-shop.ts` is — the background
 * location task on each delivery, and every sync tick with the phone's last
 * known position — so it works with the app closed as far as the trail does.
 * The rule is `engines/home-watch.ts`, pure and tested; this keeps its state
 * in `kv` (it must survive Android reaping the app), posts the two reminders
 * and does the one close.
 *
 * The office measures the same day from the trail independently, so a phone
 * that never ran this — switched off at home, an old build — is still
 * counted to the minute he got home. This is the half that TELLS him.
 *
 * It never throws: it runs inside the trail and the sync loop.
 * docs/agents/home-time-and-field-integrity.md.
 * ------------------------------------------------------------------------- */

const STATE = 'homeWatch.state';
let busy = false;

export async function watchForHome(reading: WatchReading | null): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const session = await currentSession();
    if (!session) return;
    /* A started tour is watched whether or not he is punched in. */
    const ended = await watchTripHome(reading);
    if (ended) {
      await say(
        'Your tour was ended',
        `You were seen at home at ${clock(ended.at)}. If you reached at another time, open the app and correct it.`,
        'tour-ended',
      );
    }
    const pin = (await readHomePin()).approved;
    if (!pin) return;
    const row = await currentRow(session.user.id);
    const open = openSession(sessionsOf(row));
    if (!row || !open) return;

    const [radiusM, maxAccuracyM, leaveConfirm, notLeftMin, backMin, autoCloseMin] = await Promise.all([
      getConfig<number>('mbos.attendance.homeRadiusM', 150),
      getConfig<number>('mbos.location.gpsAccuracyThresholdM', 100),
      getConfig<number>('mbos.attendance.homeLeaveConfirmFixes', 2),
      getConfig<number>('mbos.attendance.homeNotLeftNudgeMinutes', 30),
      getConfig<number>('mbos.attendance.homeBackNudgeMinutes', 15),
      getConfig<number>('mbos.attendance.homeAutoPunchOutMinutes', 60),
    ]);
    const arrival = await readArrival();

    let previous: WatchState | null = null;
    try {
      const raw = await getKv(STATE);
      previous = raw ? (JSON.parse(raw) as WatchState) : null;
    } catch {
      previous = null;
    }

    const { state, actions } = watchHome({
      state: previous,
      sessionInAt: open.inAt,
      home: { lat: pin.lat, lng: pin.lng },
      reading,
      nowMs: Date.now(),
      visitOpen: arrival?.checkedInAt != null && arrival.leftShopAt == null,
      settings: {
        radiusM,
        maxAccuracyM,
        leaveConfirm,
        notLeftMs: notLeftMin * 60_000,
        backMs: backMin * 60_000,
        autoCloseMs: autoCloseMin * 60_000,
      },
    });
    /* Written BEFORE anything is sent, so a second hook racing this one finds
       the reminder already marked and stays quiet. */
    await setKv(STATE, JSON.stringify(state));

    for (const action of actions) {
      if (action.kind === 'not-left') {
        await say(
          'You have not left home yet',
          `You punched in at ${clock(action.sinceAt)}. Time at home is not counted. Your day starts when you set off.`,
          'home-not-left',
        );
      } else if (action.kind === 'back-home') {
        await say(
          'You are home, punch out',
          `You got home at ${clock(action.backAt)}, so your day is counted to ${clock(action.backAt)}. If you are still punched in at ${clock(action.closesAt)}, the app will close your day.`,
          'home-back',
        );
      } else if (action.kind === 'close') {
        const closed = await closeDayAtHome(session.user.id, action.closeAt);
        if (closed.ok) {
          await say(
            `Your day was closed at ${clock(action.closeAt)}`,
            `You were home for ${autoCloseMin} minutes. Counted ${hours(closed.workedMinutes)}. If you were still working, ask for the day to be corrected.`,
            'home-closed',
          );
        }
      }
    }
  } catch {
    /* See the header. */
  } finally {
    busy = false;
  }
}

/** The same question of the phone's last known position, from the sync tick. */
export async function checkHomeFromLastKnown(): Promise<void> {
  try {
    const last = await Location.getLastKnownPositionAsync({ maxAge: 5 * 60_000 });
    await watchForHome(
      last
        ? {
            lat: last.coords.latitude,
            lng: last.coords.longitude,
            accuracyM: last.coords.accuracy ?? null,
            at: last.timestamp,
            mocked: last.mocked ?? null,
          }
        : null,
    );
  } catch {
    /* No permission, no provider: the timers still run off the clock. */
    await watchForHome(null);
  }
}

async function say(title: string, body: string, kind: string): Promise<void> {
  await ensureVisitReminderChannel();
  await Notifications.scheduleNotificationAsync({
    content: {
      title,
      body,
      sound: 'default',
      priority: Notifications.AndroidNotificationPriority.MAX,
      data: { href: '/home', kind },
    },
    trigger: { channelId: VISIT_REMINDER_CHANNEL },
  });
}

function clock(at: number): string {
  return hhmm(at);
}

function hours(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

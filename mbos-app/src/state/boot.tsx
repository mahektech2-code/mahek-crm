import React from 'react';
import { AppState, Pressable, Text, View } from 'react-native';
import { getKv, openDb, resetHandle, setKv } from '../db';
import { recoverInterrupted, sweepOrphans } from '../sync/queue';
import { startBackgroundSync, stopBackgroundSync, syncNow } from '../sync/engine';
import { registerBackgroundSync, unregisterBackgroundSync } from '../sync/background-sync-task';
import { startLiveRefresh, stopLiveRefresh } from '../sync/live-refresh';
import * as trail from '../sync/trail';
import { currentSession, sessionOpen, setSessionOpen, type Session } from '../data/session';
import { loadFeedbackPrefs } from '../data/feedback-prefs';
import { primeSounds } from '../components/ui/feedback';
import { autoCloseMissedCheckouts, dayState, runningSince } from '../data/attendance';
import { syncPunchOutReminders } from '../native/punch-out-reminder';
import { closeOpenVisits } from '../data/visits';
import { closeStaleLegs, closeStaleSessions } from '../data/travel';
import { escalateOverdue } from '../data/tasks';
import { getConfig } from '../data/config';
import { registerForPush } from '../native/push';
import { fetchUpdateQuietly } from '../native/refresh';
import { noteIfUpdated, offerUpdateIfCalm } from '../native/update-moment';
import { restoreArrival, restoreOffPlanReason } from './store';
import { color as C } from '../theme/tokens';
import { bootFailureAdvice, nextBootStep, type BootFailureKind } from '../engines/boot-failure';
import { quarantineDatabase } from '../db/quarantine';
import { recordError } from '../native/crash-log';
import * as api from '../sync/api';

/**
 * Starting up.
 *
 * The order matters. The database opens and migrates first, then anything left
 * `syncing` when the app was last killed is put back in the queue, and only
 * then does the background loop start. Skipping the recovery step is how an
 * item gets stranded in flight forever after one force-quit.
 */

type Boot = {
  ready: boolean;
  session: Session | null;
  setSession: (s: Session | null) => void;
  /** This launch found the phone's storage damaged and started it fresh, so
      the salesman is at sign-in without having signed out. The sign-in screen
      says why. */
  repairedStorage: boolean;
};

const BootContext = React.createContext<Boot>({ ready: false, session: null, setSession: () => {}, repairedStorage: false });

export function useBoot() {
  return React.useContext(BootContext);
}

export function BootProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = React.useState(false);
  const [session, setSession] = React.useState<Session | null>(null);
  /*
   * A STORE THAT WILL NOT OPEN IS SAID, not shown as a white screen.
   *
   * The start-up ran as an async block with no catch: a migration that threw
   * after an update, or a recovery step that failed, left `ready` false for
   * ever. The splash had already been hidden by the fonts and the sign-in
   * screen draws nothing until `ready`, so the salesman saw a blank white
   * phone with nothing on it to tell him to restart, or anybody why.
   */
  const [failure, setFailure] = React.useState<{ message: string; kind: BootFailureKind } | null>(null);
  const [attempt, setAttempt] = React.useState(0);
  /*
   * AND IT REPAIRS WHAT IT CAN, then tells the office. See
   * `engines/boot-failure.ts` for which failure gets which repair. These two
   * belong to the launch, not to a render: how many automatic retries have
   * been spent, and whether a damaged store has already been moved aside.
   */
  const autoRetries = React.useRef(0);
  const quarantined = React.useRef(false);
  const [repairedStorage, setRepairedStorage] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    (async () => {
      await openDb();
      await recoverInterrupted();
      /* A record a crash left saved but never queued says so, rather than
         reading "Not sent yet" for ever. Never blocks boot. */
      await sweepOrphans().catch(() => 0);
      /* The vibration and sound switches, read before the first screen so the
         first tap of the day is felt the way he set it. Never blocks boot. */
      await loadFeedbackPrefs().then(primeSounds).catch(() => {});

      const existing = await currentSession();
      if (cancelled) return;
      setSession(existing);
      setFailure(null);
      setReady(true);
      autoRetries.current = 0;
      if (quarantined.current) {
        /* The fresh store's own crash log carries the repair to the office on
           the first sync, beside the report sent at the moment it happened. */
        void recordError('boot', new Error('Start-up: the phone storage was damaged; it was moved aside and started fresh.'));
      }

      if (existing) {
        await rememberWhoThisIs(existing);
        onSessionStarted(existing);
      } else {
        /* A sign-out with no signal left the push token on the server. */
        void import('../native/push').then((m) => m.releasePendingPushToken()).catch(() => undefined);
      }
    })().catch(async (e: unknown) => {
      if (cancelled) return;
      const message = e instanceof Error && e.message ? e.message : 'The phone storage did not open.';
      const step = nextBootStep(message, autoRetries.current, quarantined.current);
      void reportBootFailure(message, step.action);

      if (step.action === 'retry') {
        autoRetries.current += 1;
        timer = setTimeout(() => {
          resetHandle();
          setAttempt((n) => n + 1);
        }, step.afterMs);
        return;
      }
      if (step.action === 'quarantine') {
        quarantined.current = true;
        try {
          await quarantineDatabase();
        } catch (moveError) {
          if (cancelled) return;
          const why = moveError instanceof Error ? moveError.message : String(moveError);
          void reportBootFailure(`Moving the damaged storage aside failed: ${why}`, 'show');
          setFailure({ message, kind: 'damaged' });
          return;
        }
        if (cancelled) return;
        setRepairedStorage(true);
        autoRetries.current = 0;
        setAttempt((n) => n + 1);
        return;
      }
      setFailure({ message, kind: step.kind });
    });

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      stopBackgroundSync();
    };
  }, [attempt]);

  /*
   * The other half of noticing a permission granted mid-session: this is a
   * COLD start, when the process was never killed and `trail.start()`'s own
   * retry-on-every-call never got a second call to make. The OS routinely
   * kills a backgrounded app to reclaim memory, and a salesman who grants
   * "Allow all the time" from Settings and switches back is, from the app's
   * side, exactly that — a fresh process, with no memory of this morning's
   * check-in, arriving at a foreground resume rather than a launch icon.
   * `trail.start()` is cheap to call and answers "is there more to do" for
   * itself, so this fires on every resume rather than trying to guess which
   * ones matter.
   */
  React.useEffect(() => {
    if (!session) return;
    const userId = session.user.id;
    /* Android rarely cold-starts an app somebody uses all day — it resumes it.
       So a resume after a long absence asks for an update too; what it finds
       is applied on the next cold start, never under his thumb. */
    let backgroundedAt: number | null = null;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') backgroundedAt = Date.now();
      if (state === 'active') {
        /* Never for nobody: a resume after sign-out must not reopen tracking. */
        if (!sessionOpen()) return;
        void resumeTrailIfDayOpen(userId);
        /* Back on screen: whatever the office changed while he was away is
           fetched now, not at the next minute's tick. */
        void syncNow();
        if (backgroundedAt != null && Date.now() - backgroundedAt >= 30 * 60_000) {
          void fetchUpdateQuietly().then((ota) => offerUpdateIfCalm(userId, ota, { force: true }));
        } else {
          /* A short resume still looks — at most every ten minutes — so a
             "later" that ran out is asked again by somebody who never leaves
             the app for half an hour. */
          void offerUpdateIfCalm(userId);
        }
        backgroundedAt = null;
      }
    });
    return () => sub.remove();
  }, [session]);

  const value = React.useMemo<Boot>(
    () => ({
      ready,
      session,
      repairedStorage,
      setSession: (s) => {
        setSession(s);
        if (s) {
          onSessionStarted(s);
        } else {
          setSessionOpen(false);
          stopBackgroundSync();
          stopLiveRefresh();
          void unregisterBackgroundSync();
        }
      },
    }),
    [ready, session, repairedStorage],
  );

  if (failure) {
    return (
      <View style={{ flex: 1, backgroundColor: C.surface, justifyContent: 'center', padding: 24 }}>
        <Text style={{ fontSize: 20, fontWeight: '600', color: C.ink }}>Mahek MBOS could not open</Text>
        <Text style={{ fontSize: 15, lineHeight: 22, color: C.body, marginTop: 10 }}>
          {bootFailureAdvice(failure.kind)}
        </Text>
        <Text style={{ fontSize: 13, lineHeight: 19, color: C.body, marginTop: 10 }}>
          The storage on this phone did not open: {failure.message}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            /* A press is a fresh start: the automatic retries are his again. */
            autoRetries.current = 0;
            resetHandle();
            setFailure(null);
            setAttempt((n) => n + 1);
          }}
          style={{ marginTop: 20, minHeight: 52, borderRadius: 12, backgroundColor: C.primary, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ fontSize: 16, fontWeight: '600', color: C.surface }}>Try again</Text>
        </Pressable>
      </View>
    );
  }

  return <BootContext.Provider value={value}>{children}</BootContext.Provider>;
}

/**
 * EVERYTHING A SESSION STARTS, in one place for both ways one begins.
 *
 * A cold start with a stored session ran the full list; a fresh sign-in ran
 * three of the eight. So a salesman who reinstalled mid-day was signed in on a
 * running day with no trail until he backgrounded and reopened the app, and
 * the overnight housekeeping never ran for a same-day sign-in at all.
 */
function onSessionStarted(s: Session): void {
  setSessionOpen(true);
  startBackgroundSync();
  void registerBackgroundSync();
  void startLiveRefresh();
  void runDayBoundaryWork(s.user.id).then(() => resumeTrailIfDayOpen(s.user.id));
  /* Half-finished work put back on the screen that took it. An off-plan
     reason is typed on the route screen and spent by a visit two screens
     later, and this app is reaped between the two routinely — restoring it
     here is what stops the sentence being lost in silence. It expires itself
     at the day boundary; see `restoreOffPlanReason`. */
  void restoreOffPlanReason();
  /* The shop he arrived at and did not go into. Same shape, same reason. */
  void restoreArrival();
  void registerForPush();
  /* Behind the app, never in front of it: the salesman is already looking at
     his day while this downloads. See `fetchUpdateQuietly`. Then, only at a
     safe moment, the sheet — see `native/update-moment.ts`. */
  void noteIfUpdated();
  void fetchUpdateQuietly().then((ota) => offerUpdateIfCalm(s.user.id, ota, { force: true }));
}

/**
 * A phone signed in before the last-user record existed has no record of who
 * it belongs to, so the first sign-in after the update could not tell a
 * colleague from its owner. The session it already holds answers that.
 */
async function rememberWhoThisIs(s: Session): Promise<void> {
  try {
    if (await getKv('mbos.lastUser')) return;
    await setKv('mbos.lastUser', JSON.stringify({ userId: s.user.id, mobile: s.user.phone ?? '', name: s.user.name }));
  } catch {
    /* The next sign-in writes it anyway. */
  }
}

/**
 * Start the trail if today's attendance is still open, and leave it alone
 * otherwise. `trail.start()` already refuses to run outside a check-in
 * implicitly — nothing calls it from here unless `dayState` says the day is
 * running — because a resume or a cold start happening after check-out must
 * not be the thing that reopens tracking.
 */
async function resumeTrailIfDayOpen(userId: string): Promise<void> {
  try {
    const state = await dayState(userId);
    if (state.running) void trail.start();
  } catch {
    /* Nothing to resume if the day's own state cannot be read; the next
       resume tries again. */
  }
}

/**
 * The tidying the brief schedules nightly, run when the app opens instead.
 *
 * There is no reliable background execution on a handset that spends the night
 * switched off in somebody's bag, so these run on the next launch. Every one of
 * them is idempotent, which is what makes running them at an unpredictable
 * moment safe: closing an already-closed visit changes nothing.
 */
async function runDayBoundaryWork(userId: string): Promise<void> {
  try {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    /* NOTHING PUNCHES HIM OUT BUT HIM. A salesman who punched in at ten last
       night to travel between cities is still working after midnight, so the
       boundary is the start of the stretch he is still on where that is
       earlier: his punch-in session, the journey he is on and the visit he is
       in are all left running. Only what is older than that is tidied. */
    const since = await runningSince(userId);
    const boundary = since != null ? Math.min(startOfToday.getTime(), since) : startOfToday.getTime();

    await closeOpenVisits(boundary);
    /* A journey nobody arrived at, closed for the same reason a visit nobody
       checked out of is. Nothing else ever ends a leg, so one left open
       overnight was read as this morning's — see `openLegOf`. */
    await closeStaleLegs(userId, boundary);
    /* And the session he punched in on and never out of. Nothing closes one
       but a punch-out, so a phone switched off on Friday evening would greet
       its owner on Monday still on Friday's meter reading. */
    await closeStaleSessions(userId, boundary);
    await autoCloseMissedCheckouts(userId);
    /* On every open, because Android may drop a scheduled alarm across a
       reboot or an app update, and because a day closed overnight above must
       not leave last night's reminders standing. */
    await syncPunchOutReminders(userId);
    /* `mbos.tasks.escalationHours`, which is the PUBLISHED key. This read
       `mbos.tasks.escalateAfterHours` — the same question, one word apart, and
       a spelling no office could ever set — so the handset marked a task
       escalated on a compiled 24 while the server's own hourly pass ran on
       whatever the registry said. Two clocks on one rule, and the phone's was
       the one the salesman saw. */
    await escalateOverdue(await getConfig<number>('mbos.tasks.escalationHours', 24));
  } catch {
    /* Housekeeping must never stop the app opening. Whatever failed here will
       be retried on the next launch, and none of it is the salesman's problem. */
  }
}

/**
 * TELL THE OFFICE AT THE MOMENT IT HAPPENS, without the database.
 *
 * The crash log is kept in the store that just failed and is sent by the sync
 * that will not start, so a start-up failure is posted straight to
 * `/api/mbos/errors`. Everything it needs — the token, the device id — lives
 * in the keychain, not in `mbos.db`. The server files `boot` errors in the
 * office's error loop beside every other one. A phone that is offline, or was
 * never signed in, simply cannot say; the "Try again" press says again.
 *
 * Once per message and step a launch, so an automatic retry does not send the
 * same line three times.
 */
const reported = new Set<string>();

async function reportBootFailure(message: string, step: string): Promise<void> {
  const key = `${step}|${message}`;
  if (reported.has(key)) return;
  reported.add(key);
  /* A plain fetch, not `api.request`: on a lapsed token that one refreshes
     and then marks the session lost — in `kv`, which reopens the very store
     this is about, possibly while it is being moved aside. Unanswered here
     means only that the report waits for the next press. */
  try {
    const token = await api.accessToken();
    if (!token) throw new Error('not signed in');
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 15_000);
    const res = await fetch(`${api.BASE}/api/mbos/errors`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-mbos-device': await api.deviceId(),
        'x-mbos-app-version': api.versionHeader(),
      },
      body: JSON.stringify({
        errors: [
          {
            id: `boot-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
            kind: 'boot',
            message: `Start-up (${step}): ${message}`.slice(0, 2000),
            stack: null,
            screen: 'start-up',
            at: Date.now(),
          },
        ],
      }),
    }).finally(() => clearTimeout(deadline));
    if (!res.ok) throw new Error(`status ${res.status}`);
  } catch {
    /* Let a later press try again. */
    reported.delete(key);
  }
}

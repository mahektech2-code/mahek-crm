import { AppState } from 'react-native';
import { isRunningInExpoGo } from 'expo';
import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import { getConfig } from '../data/config';
import { getKv, setKv } from '../db';
import * as api from './api';
import { syncNow, whenPulled } from './engine';

/* ---------------------------------------------------------------------------
 * LIVE REFRESH: what the office changes reaches the phone in seconds.
 *
 * The phone used to pull once a minute while open, and as rarely as Android
 * allowed with the app closed, so a manager's approval or a reassigned shop
 * appeared whenever it next happened to ask. Three ways in now, all ending in
 * the same `syncNow`, which is already guarded against running twice:
 *
 *   1. A SILENT PUSH (`data.kind === 'sync'`) from `nudgeHandsets` on the
 *      server. With the app closed Android hands it to the background
 *      notification task below; open, the received-listener does it.
 *   2. Any ordinary notification received while the app is open — the office
 *      only notifies about something that changed.
 *   3. While the app is on screen, `/api/mbos/ping` every
 *      `mbos.sync.pingEverySeconds`: one row read, and a pull only when the
 *      office's mark is newer than this phone's last pull.
 *
 * Coming back to the app refreshes too (`boot.tsx`), so the screen he returns
 * to is never the one he left an hour ago.
 *
 * It never throws: a refresh that could not be hurried still comes on the
 * minute's tick. docs/agents/home-time-and-field-integrity.md.
 * ------------------------------------------------------------------------- */

const PUSH_TASK = 'mbos-push-refresh';
/* The last pull on the OFFICE's clock, so it compares with the office's mark
   whatever this phone's clock says. */
const PULLED_SERVER_AT = 'liveRefresh.pulledServerAt';

let offsetMs = 0;

TaskManager.defineTask(PUSH_TASK, async ({ data }: { data?: unknown }) => {
  try {
    if (isSyncPush(data)) await syncNow();
  } catch {
    /* See the header. */
  }
});

function isSyncPush(data: unknown): boolean {
  /* The task is handed either the message or `{ notification }`, and the data
     either as an object or as the FCM string — read all three. */
  const seen = JSON.stringify(data ?? '');
  return seen.includes('"kind":"sync"') || seen.includes('\\"kind\\":\\"sync\\"');
}

let started = false;
let pingTimer: ReturnType<typeof setInterval> | null = null;

export async function startLiveRefresh(): Promise<void> {
  if (started) return;
  started = true;

  if (!isRunningInExpoGo()) {
    await Notifications.registerTaskAsync(PUSH_TASK).catch(() => undefined);
  }

  Notifications.addNotificationReceivedListener(() => {
    void syncNow();
  });

  whenPulled(() => {
    void setKv(PULLED_SERVER_AT, String(Date.now() + offsetMs));
  });

  const everySeconds = await getConfig<number>('mbos.sync.pingEverySeconds', 15);
  if (everySeconds > 0) {
    pingTimer = setInterval(() => void pingOnce(), Math.max(5, everySeconds) * 1000);
  }
}

export function stopLiveRefresh(): void {
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = null;
  started = false;
}

let pinging = false;
async function pingOnce(): Promise<void> {
  if (pinging || AppState.currentState !== 'active') return;
  pinging = true;
  try {
    const answer = await api.ping();
    if (!answer) return;
    offsetMs = answer.serverTime - Date.now();
    const pulled = Number((await getKv(PULLED_SERVER_AT)) ?? 0);
    if (answer.changedAt > pulled) await syncNow();
  } finally {
    pinging = false;
  }
}

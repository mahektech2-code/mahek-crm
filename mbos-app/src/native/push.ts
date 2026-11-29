import { Linking, Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { AndroidImportance } from 'expo-notifications';
import Constants from 'expo-constants';
import * as Device from 'expo-device';
import { registerPushToken, releasePushToken, deviceId } from '../sync/api';
import { getConfig } from '../data/config';
import { getKv, setKv } from '../db';
import { PhoneSetup } from '../../modules/phone-setup';
import { bannerCanShow } from '../state/push-banner';

/**
 * Reaching a handset that is not open.
 *
 * Everything MahekOne decides — an order approved, an order refused, a target
 * published, a task escalated, a book moved — is written as a notification the
 * app reads on its next pull. That is the record. This is the part that gets
 * it in front of somebody who is not looking at the app, which for a decision
 * made at four in the afternoon is the difference between acting on it today
 * and reading it tomorrow morning.
 */

export type PushReadiness =
  | { ok: true }
  /** Every way it can fail, named, because a screen has to say which. */
  | { ok: false; reason: 'permission' | 'not-configured' | 'unsupported'; why: string };

/**
 * The Expo project the token is minted against.
 *
 * Read from the SYNCED CONFIGURATION first and from `app.json` only as a
 * fallback. That order is the point: a value baked into the bundle needs a new
 * APK on every handset to change, and this app has already learned how
 * expensive that is — the API base is inlined at build time and a build made
 * against the wrong one is a broken binary rather than a wrong setting.
 * Putting the project id in configuration means push can be switched on for
 * the whole field team from a screen, and only the Firebase half of the setup
 * — which is genuinely native — still needs a build.
 */
async function projectId(): Promise<string> {
  const fromConfig = (await getConfig<string>('mbos.push.expoProjectId', '')) ?? '';
  if (fromConfig.trim()) return fromConfig.trim();

  const fromBundle = (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)
    ?.eas?.projectId;
  return (fromBundle ?? '').trim();
}

/**
 * Android takes its importance from the CHANNEL and from nowhere else.
 *
 * A message naming no channel lands in a default one created by the OS at low
 * importance, where it makes no sound, shows no heads-up banner, and is
 * indistinguishable from a push that never arrived — however high the
 * `priority` on the message claims to be. This is the single most common
 * reason Android push "does not work", and it is invisible: the send succeeds,
 * the receipt says delivered, and the phone stays silent.
 *
 * Two channels, because the server sends on two. The quiet one exists so a
 * push inside quiet hours can arrive without waking anybody — it is delivered
 * immediately and shown silently, rather than held back until morning.
 *
 * Safe to call repeatedly: creating a channel that exists updates it.
 */
/**
 * The channel for "you walked out without checking out". Its own channel, and
 * at MAX, because it is the one notification here that is about something he
 * is doing right now and can still fix in a tap — it has to be heard over
 * traffic, and on Android only a channel's importance decides whether it
 * pops up over the screen and sounds. Its own also means a salesman who
 * silences decisions and tasks does not silence this with them.
 */
export const VISIT_REMINDER_CHANNEL = 'visit-reminders';

export async function ensureVisitReminderChannel(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync(VISIT_REMINDER_CHANNEL, {
    name: 'Check-out reminders',
    importance: AndroidImportance.MAX,
    sound: 'default',
    vibrationPattern: [0, 400, 200, 400, 200, 400],
    enableVibrate: true,
  });
}

async function ensureChannels(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await ensureVisitReminderChannel();
  await Notifications.setNotificationChannelAsync('default', {
    name: 'Decisions and tasks',
    importance: AndroidImportance.HIGH,
    sound: 'default',
    vibrationPattern: [0, 250, 250, 250],
  });
  await Notifications.setNotificationChannelAsync('quiet', {
    name: 'Overnight',
    /* Shown, listed, never sounded. `LOW` is what keeps it out of a heads-up
       banner at two in the morning while still putting it on the phone. */
    importance: AndroidImportance.LOW,
    sound: null,
    vibrationPattern: null,
  });
  /* Never allowed to stop registration: a ROM that refuses a channel with a
     custom sound still has to get a push token, or it gets no push at all. */
  await ensureSoundChannels().catch(() => {});
}

/**
 * THE TWO CHANNELS WITH SOUNDS OF THEIR OWN, from 1.16.0.
 *
 * `default` played the phone's stock notification sound for everything, so a
 * refused order and a new document sounded like a WhatsApp message and like
 * each other. A decision about his work now has its own three-note sound and a
 * double buzz; an update has a softer chime and one. Two channels rather than
 * one with per-message sounds, because on Android the CHANNEL owns the sound —
 * and because a channel is what a person can silence in the phone's own
 * settings, so a salesman can mute updates without muting refusals.
 *
 * Which one a push lands on is the SERVER's choice (`channelFor` in
 * `src/lib/mbos/push-rules.ts`), and it sends these names only to 1.16.0 and
 * later. Older builds go on receiving `default`, which they have.
 *
 * NOT CREATED WITHOUT THE SOUND FILES IN THE APK. An Android channel's sound
 * is fixed the moment the channel exists and cannot be changed afterwards. This
 * JavaScript also reaches older APKs over the air, and a channel created there
 * — where `res/raw` has no `mbos_alert` — would be created silent and STAY
 * silent after the phone was upgraded. The sounds and the ringer query arrive
 * in the same APK, so the query is the test for both. The ids carry a `-v1` so
 * the day a sound changes, a new id is a new channel rather than a silent
 * no-op.
 */
export const DECISIONS_CHANNEL = 'decisions-v1';
export const UPDATES_CHANNEL = 'updates-v1';

async function ensureSoundChannels(): Promise<void> {
  if (!hasNativeSounds()) return;
  await Notifications.setNotificationChannelAsync(DECISIONS_CHANNEL, {
    name: 'Approvals and refusals',
    description: 'Orders, payments and requests the office has decided on.',
    importance: AndroidImportance.HIGH,
    sound: 'mbos_alert.wav',
    vibrationPattern: [0, 140, 90, 140],
    enableVibrate: true,
  });
  await Notifications.setNotificationChannelAsync(UPDATES_CHANNEL, {
    name: 'Tasks and updates',
    description: 'New tasks, targets, documents and changes to your book.',
    importance: AndroidImportance.HIGH,
    sound: 'mbos_update.wav',
    vibrationPattern: [0, 220],
    enableVibrate: true,
  });
}

/** Whether this APK carries the notification sounds — see `ensureSoundChannels`. */
function hasNativeSounds(): boolean {
  return Platform.OS === 'android' && typeof PhoneSetup?.ringerMode === 'function';
}

/**
 * Where push stands, WITHOUT asking for anything.
 *
 * Separate from `registerForPush` because that one prompts, and a screen that
 * raises the OS permission dialog merely by being opened is a screen people
 * learn to avoid. This only reads: it is safe to call on every render of the
 * profile.
 */
export async function pushStatus(): Promise<PushReadiness> {
  try {
    /* `Device.isDevice`, never `Constants.isDevice`: expo-constants removed that
       property in SDK 50, so it read `undefined` and every real handset was
       told it had no push service. The index signature on Constants hid it. */
    if (!Device.isDevice) {
      return { ok: false, reason: 'unsupported', why: 'A simulator has no push service.' };
    }
    if (!(await projectId())) {
      return {
        ok: false,
        reason: 'not-configured',
        why: 'The office has not finished setting up notifications. Nothing is lost. Messages wait in the app.',
      };
    }
    type PermissionState = { granted: boolean };
    const existing = (await Notifications.getPermissionsAsync()) as unknown as PermissionState;
    if (!existing.granted) {
      return {
        ok: false,
        reason: 'permission',
        why: 'Notifications are off for MBOS on this phone.',
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'unsupported', why: 'This phone cannot get notifications.' };
  }
}

/**
 * Asking for a place to push to.
 *
 * Called on every sign-in and on every open with a session already there —
 * idempotent, because Expo hands back the same token most of the time and
 * asking again costs nothing.
 *
 * It returns WHY it could not, rather than only failing quietly. The silence
 * was the problem: nine handsets registered zero tokens between them and
 * nothing on any screen, on the phone or in the office, could say whether that
 * was a refused permission, a missing project id, or a push service that had
 * never been asked. `Profile` prints this now.
 */
/**
 * Whether THIS phone holds a push token the office can send to.
 *
 * Read by the handset's own punch-out reminder, which exists only because push
 * reached no phone when it was written: once a token is registered the
 * office's notification does the job, and leaving the local one on would buzz
 * him twice at six. Written on every registration, either way, so a phone that
 * loses its permission goes back to the local reminder on its next open.
 */
export const PUSH_REGISTERED_KEY = 'push.registered';

export async function hasPushToken(): Promise<boolean> {
  try {
    return (await getKv(PUSH_REGISTERED_KEY)) === '1';
  } catch {
    return false;
  }
}

export async function registerForPush(): Promise<PushReadiness> {
  const result = await registerForPushOnce();
  try {
    await setKv(PUSH_REGISTERED_KEY, result.ok ? '1' : '');
  } catch {
    /* A flag that could not be written leaves the local reminder on, which is
       the safe side: two buzzes beat none. */
  }
  return result;
}

async function registerForPushOnce(): Promise<PushReadiness> {
  try {
    await ensureChannels();

    if (!Device.isDevice) {
      return {
        ok: false,
        reason: 'unsupported',
        why: 'A simulator has no push service to register with.',
      };
    }

    /* `NotificationPermissionsStatus` extends a `PermissionResponse` its own
       package re-exports in a way `skipLibCheck` cannot fully resolve here —
       `granted` is real on the object at runtime, just not on the inferred
       type, so this reads it past that rather than fighting the library's
       own types. */
    type PermissionState = { granted: boolean };
    const existing = (await Notifications.getPermissionsAsync()) as unknown as PermissionState;
    let granted = existing.granted;
    if (!granted) {
      const asked = (await Notifications.requestPermissionsAsync()) as unknown as PermissionState;
      granted = asked.granted;
    }
    if (!granted) {
      return {
        ok: false,
        reason: 'permission',
        why: 'Notifications are off for MBOS. Turn them on in your phone Settings.',
      };
    }

    const id = await projectId();
    if (!id) {
      return {
        ok: false,
        reason: 'not-configured',
        why: 'The office has not finished setting up notifications. Nothing is lost. Messages are waiting in the app.',
      };
    }

    const { data } = await Notifications.getExpoPushTokenAsync({ projectId: id });
    await registerPushToken(data);
    /* Remembered so a sign-out with no signal can still have it cleared
       later — see `clearPushToken`. */
    await setKv(PUSH_TOKEN_KEY, data).catch(() => undefined);
    await setKv(PUSH_RELEASE_KEY, '').catch(() => undefined);
    return { ok: true };
  } catch {
    /* A push service that will not answer is not the salesman's problem and
       must never stop the app opening. The in-app notification still lands on
       the next sync; only the buzz is missed. */
    return {
      ok: false,
      reason: 'unsupported',
      why: 'This phone could not be set up for notifications. Messages still come in the app.',
    };
  }
}

/**
 * "Turn on" on the pop-up. Android asks only so many times: past that the dialog
 * never appears and only the phone's settings can change the answer, so that is
 * where this goes rather than a button that visibly does nothing.
 */
export async function turnOnNotifications(): Promise<PushReadiness> {
  try {
    const now = (await Notifications.getPermissionsAsync()) as unknown as { granted: boolean; canAskAgain?: boolean };
    if (!now.granted && now.canAskAgain === false) {
      await Linking.openSettings();
      return { ok: false, reason: 'permission', why: 'Turn on notifications for MBOS in your phone Settings.' };
    }
  } catch {
    /* Falls through to the ordinary ask, which reports its own failure. */
  }
  return registerForPush();
}

const PUSH_TOKEN_KEY = 'push.token';
const PUSH_RELEASE_KEY = 'push.releasePending';

/**
 * Called on sign-out, so a released handset stops being pushed to.
 *
 * WITHOUT SIGNAL THE REQUEST NEVER WENT, and the server went on pushing the
 * last person's orders and refusals to a phone nobody was signed in to — for
 * as long as it took somebody to sign in again. So the token is kept aside and
 * released by `releasePendingPushToken` the next time the app opens with
 * nobody signed in and signal to send it; and the server drops it anyway the
 * moment a different person signs in on this phone.
 */
export async function clearPushToken(): Promise<void> {
  try {
    await registerPushToken(null);
    await setKv(PUSH_RELEASE_KEY, '').catch(() => undefined);
  } catch {
    const token = await getKv(PUSH_TOKEN_KEY).catch(() => null);
    if (token) await setKv(PUSH_RELEASE_KEY, token).catch(() => undefined);
  }
}

/** A token a signed-out phone still owes the server — sent with no session. */
export async function releasePendingPushToken(): Promise<void> {
  const token = await getKv(PUSH_RELEASE_KEY).catch(() => null);
  if (!token) return;
  try {
    await releasePushToken(await deviceId(), token);
    await setKv(PUSH_RELEASE_KEY, '');
  } catch {
    /* Still no signal; the next open tries again. */
  }
}

/**
 * Where a tap should land.
 *
 * The server sends an MBOS route in `data.href` where it knows one — `/tasks`
 * for a task, `/rejections` for a refused order — and null where it does not.
 * Null is the honest answer rather than a guess: a wrong deep link drops
 * somebody on a screen that has nothing to do with what they tapped, which is
 * worse than the notifications list, where the message is definitely there.
 */
export function routeForNotification(data: unknown): string {
  const href = (data as { href?: unknown } | undefined)?.href;
  return typeof href === 'string' && href.startsWith('/') ? href : '/notifications';
}

/**
 * How a push is shown while the app is open in the foreground.
 *
 * Expo's default is to say nothing on iOS unless a handler says otherwise —
 * a salesman looking at the screen when a decision lands should still see it.
 */
Notifications.setNotificationHandler({
  /**
   * WHILE THE APP IS ON SCREEN, MBOS SHOWS ITS OWN BANNER instead of the
   * system's (`components/shell/PushBanner.tsx`). The system heads-up drops a
   * grey card over the header, covers the bell it is about, and plays the
   * stock sound at full notification volume a foot from somebody's face —
   * and tapping it goes through the OS rather than straight to the thing.
   * Ours drops from under the status bar in the app's own colours, buzzes,
   * and opens the item in one tap.
   *
   * Only when ours can actually be SEEN — mounted, the app unlocked, and no
   * sheet or camera open over it (see `state/push-banner.ts`). Otherwise the
   * system banner shows, because a push that nothing displayed is a push that
   * never arrived. It stays in the
   * notification LIST either way, so it can be found later.
   */
  handleNotification: async (n) => {
    /* A silent "the office changed something" push is for the sync loop and
       nobody's eyes: nothing is drawn, listed or played for it. */
    if ((n.request.content.data as { kind?: unknown } | null)?.kind === 'sync') {
      return { shouldShowBanner: false, shouldShowList: false, shouldPlaySound: false, shouldSetBadge: false };
    }
    const ours = bannerCanShow();
    return {
      shouldShowBanner: !ours,
      shouldShowList: true,
      shouldPlaySound: !ours,
      shouldSetBadge: false,
    };
  },
});

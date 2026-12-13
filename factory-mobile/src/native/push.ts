import { Platform } from "react-native";
import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { call } from "../api";
import { deviceId } from "../device";
import { startTask } from "../logic/job";
import { poll } from "../logic/session";
import { get, set } from "../state/store";

/**
 * THE PHONE RINGS FOR WORK (lib/factory/push-words.ts says for what).
 *
 * A courtesy, like the server's half: the job is on the list whether or not
 * the phone rang, so nothing here is ever an error on a screen. An app built
 * without Firebase, or a worker who said no to notifications, simply does not
 * ring.
 */

/** Android takes the sound and the banner from the channel. The server names this one; a change to it needs a new name in both. */
const CHANNEL = "work-v1";

const ringable = Platform.OS === "android" || Platform.OS === "ios";

if (ringable) {
  /* Shown over the app as well: somebody mid-job still wants to know a lot was rejected. */
  Notifications.setNotificationHandler({ handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false }) });
}

let registeredFor: string | null = null;

/** Ask once, and tell the office where this phone rings for the person signed in. */
export async function ringHere(): Promise<void> {
  const me = get().me?.key;
  if (!ringable || !me || registeredFor === me || !Device.isDevice) return;
  registeredFor = me;
  try {
    if (Platform.OS === "android") await Notifications.setNotificationChannelAsync(CHANNEL, { name: "Work", description: "New jobs, quality results and the supervisor's answers.", importance: Notifications.AndroidImportance.HIGH, sound: "default", vibrationPattern: [0, 250, 150, 250] });
    const had = (await Notifications.getPermissionsAsync()) as unknown as { granted: boolean; canAskAgain: boolean };
    const ok = had.granted || (had.canAskAgain && ((await Notifications.requestPermissionsAsync()) as unknown as { granted: boolean }).granted);
    const projectId = (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId;
    const token = ok && projectId ? (await Notifications.getExpoPushTokenAsync({ projectId })).data : null;
    if (get().me?.key !== me) return;
    await call("pushToken", deviceId(), token);
  } catch (e) {
    registeredFor = null; /* asked again the next time the app is opened */
    console.warn("[push] not set up", e);
  }
}

/** Signing out of a shared phone: it stops ringing for this person before anybody else picks it up. */
export async function ringNoMore(): Promise<void> {
  registeredFor = null;
  if (!ringable) return;
  try {
    await call("pushToken", deviceId(), null);
  } catch {
    /* No network: the next person to sign in here takes the phone's row over. */
  }
}

type Open = { task?: string; page?: string };

/** A tap opens what it was about, unless a job is in hand: work half entered is never covered. */
async function opened(r: Notifications.NotificationResponse | null) {
  const to = (r?.notification.request.content.data as { open?: Open } | undefined)?.open;
  if (!to || !get().me) return;
  await poll();
  const st = get();
  if (!st.me || st.flow || st.scan || st.result) return;
  if (to.task && !st.me.head && st.db?.tasks.some((t) => t.id === to.task && t.status === "ready")) return startTask(to.task);
  set({ sheet: null, route: to.page === "sync" ? "sync" : st.me.head ? "today" : "home" });
}

export function listenForTaps(): { remove: () => void } {
  if (!ringable) return { remove() {} };
  /* The tap that opened a closed app is answered once; left there, every later start would open the same job. */
  void Notifications.getLastNotificationResponseAsync().then((r) => {
    if (!r) return;
    void Notifications.clearLastNotificationResponseAsync();
    void opened(r);
  }).catch(() => {});
  const taps = Notifications.addNotificationResponseReceivedListener((r) => void opened(r));
  /* It rang while the app was open: the list on the screen should already show it. */
  const rang = Notifications.addNotificationReceivedListener(() => void poll());
  return { remove: () => { taps.remove(); rang.remove(); } };
}

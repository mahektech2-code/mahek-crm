import { PermissionsAndroid, Platform } from 'react-native';
import * as Application from 'expo-application';
import * as Device from 'expo-device';
import { getKv, setKv } from '../db';
import { getConfig } from '../data/config';
import { readHomePin } from '../data/home-pin';
import * as api from './api';
import {
  activityPermission,
  clearHomeFence,
  drainHomeEvents,
  forgetHomeEvents,
  integrityToken,
  nativeDeviceFacts,
  setHomeFence,
  startActivityWatch,
} from '../native/location-service';
import { todayIst } from '../lib/format';

/* ---------------------------------------------------------------------------
 * FIELD INTEGRITY, run on every sync — the phone's half of stage 4.
 *
 *   - THE HOME GEOFENCE is drawn around his approved pin whenever the pin or
 *     the radius changes, and taken away when there is no pin. The fence
 *     itself lives in the native service and survives the app being killed.
 *   - THE OS's CROSSINGS of it are sent to `/api/mbos/home-events` and
 *     forgotten only once the office names them as filed.
 *   - ONCE A DAY: what the phone can say about itself (Android id, maker,
 *     Android version, emulator or not, Developer options, the activity
 *     permission, the fence) and, where the office has it switched on, a
 *     Play Integrity verdict, verified by the office and never here.
 *
 * Every native call answers null on a build that predates it, so this ships
 * over the air before the APK and simply finds nothing to do. It never
 * throws: it rides the sync loop. docs/agents/home-time-and-field-integrity.md.
 * ------------------------------------------------------------------------- */

const FENCE_KEY = 'fieldIntegrity.fence';
const FACTS_DAY = 'fieldIntegrity.factsDay';
const INTEGRITY_DAY = 'fieldIntegrity.integrityDay';

let running = false;

export async function runFieldIntegrity(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const fence = await syncFence();
    await sendHomeEvents();
    const today = todayIst();
    if ((await getKv(FACTS_DAY)) !== today) {
      if (await sendFacts(fence)) await setKv(FACTS_DAY, today);
    }
    if ((await getKv(INTEGRITY_DAY)) !== today) {
      if (await checkIntegrity()) await setKv(INTEGRITY_DAY, today);
    }
  } catch {
    /* See the header. */
  } finally {
    running = false;
  }
}

async function syncFence(): Promise<string | null> {
  const pin = (await readHomePin()).approved;
  const radius = await getConfig<number>('mbos.attendance.homeRadiusM', 150);
  const want = pin ? `${pin.id}|${pin.lat}|${pin.lng}|${radius}` : '';
  const had = (await getKv(FENCE_KEY)) ?? '';
  if (!pin) {
    if (had) await clearHomeFence();
    await setKv(FENCE_KEY, '');
    return 'no_pin';
  }
  /* Redrawn when anything about it moved, and once a day anyway: a fence the
     OS dropped (a Play services update does) says nothing about it. */
  if (want === had && (await getKv(FACTS_DAY)) === todayIst()) return 'active';
  const state = await setHomeFence(pin.id, pin.lat, pin.lng, radius);
  if (state === 'active') await setKv(FENCE_KEY, want);
  return state;
}

async function sendHomeEvents(): Promise<void> {
  for (let pass = 0; pass < 5; pass++) {
    const events = await drainHomeEvents(200);
    if (!events.length) return;
    const filed = await api.postHomeEvents(events);
    if (!filed) return;
    await forgetHomeEvents(filed);
    if (filed.length < events.length) return;
  }
}

async function sendFacts(fence: string | null): Promise<boolean> {
  const native = await nativeDeviceFacts();
  let androidId: string | null = null;
  try {
    androidId = Application.getAndroidId();
  } catch {
    androidId = null;
  }
  return api.postDeviceFacts({
    androidId,
    manufacturer: Device.manufacturer ?? null,
    model: Device.modelName ?? null,
    osVersion: Device.osVersion ?? null,
    apiLevel: Device.platformApiLevel ?? null,
    isEmulator: Device.isDevice === false,
    devOptionsOn: native?.devOptionsOn ?? null,
    activityPermission: await activityPermission(),
    geofenceState: fence,
  });
}

async function checkIntegrity(): Promise<boolean> {
  const ask = await api.integrityNonce();
  /* Off at the office: nothing to do today, and that is done. */
  if (!ask) return true;
  const answer = await integrityToken(ask.nonce, ask.cloudProject);
  /* A build without the native call: try again on a later sync, after the APK. */
  if (!answer) return false;
  return api.postIntegrity(ask.nonce, answer.token, answer.error);
}

const ASKED_ACTIVITY = 'fieldIntegrity.askedActivity';

/**
 * ASKED ONCE, RIGHT AFTER A PUNCH-IN — the moment he has just tapped, so a
 * dialog is expected rather than sprung on him. "Physical activity" is what
 * Android calls it. Refusing costs nothing but the movement figures; the day
 * is never held up by it, and it is not asked again on this install.
 */
export async function askActivityPermissionOnce(): Promise<void> {
  try {
    if (Platform.OS !== 'android' || Number(Platform.Version) < 29) {
      await startActivityWatch();
      return;
    }
    const state = await activityPermission();
    if (state === null) return; // this build has no Activity Recognition yet
    if (state === 'granted') {
      await startActivityWatch();
      return;
    }
    if ((await getKv(ASKED_ACTIVITY)) === '1') return;
    await setKv(ASKED_ACTIVITY, '1');
    const answer = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACTIVITY_RECOGNITION, {
      title: 'Allow MBOS to see when you are moving',
      message:
        'MBOS uses your phone\'s motion sensor to tell when you are travelling and when you are still, only while your day is open. It does not use the camera or the microphone.',
      buttonPositive: 'Allow',
      buttonNegative: 'Not now',
    });
    if (answer === PermissionsAndroid.RESULTS.GRANTED) await startActivityWatch();
  } catch {
    /* Never in the way of the day. */
  }
}

import { requireOptionalNativeModule } from 'expo';

/**
 * The bridge, and nothing else.
 *
 * This file is the native module as it actually is: seven functions, any of
 * which can be absent. Everything a caller should touch — the never-reject
 * promises, the platform guard, the `null` that means "this build has nothing
 * to say" — lives one file over in `src/native/location-service.ts`. Two files
 * because the thing that can be missing and the thing that is guaranteed to
 * answer are different objects, and `sync/trail.ts` importing this one would
 * be importing the half that can be `null`.
 *
 * `requireOptionalNativeModule` rather than `requireNativeModule`, which
 * THROWS when the native half is not in the binary. That is not theoretical:
 * the module arrives in a new APK, sideloading has no staged rollout, and a
 * handset in somebody's pocket runs the build it has until a person installs
 * the next one. `trail.ts` runs at module scope on every start of the app —
 * throwing there would not degrade the trail, it would stop MBOS opening.
 *
 * ANDROID ONLY. `expo-module.config.json` declares no apple platform, so this
 * is `null` on iOS by construction rather than by a check somebody has to
 * remember to write. The trail's expo-location path is untouched and is what
 * an iOS handset would still run — there is no iOS field force today, and the
 * honest reason this is Android-only is that the bug it fixes is a specific
 * line in expo-location's Android consumer plus the OEM battery managers on
 * these specific phones.
 */

export type NativeFix = {
  id: string;
  /** Epoch milliseconds, as the PROVIDER stamped the reading. */
  at: number;
  lat: number;
  lng: number;
  accuracyM: number | null;
  /** Android's fake-location mark; absent from a build before 0384. */
  mocked?: boolean | null;
  /** Activity Recognition's state when it was taken; absent where unknown. */
  activity?: string | null;
  /** The provider's speed in m/s; absent from a build before the readings APK. */
  speedMps?: number | null;
};

/**
 * One reading of the phone itself — battery, network, signal, sound, Do Not
 * Disturb — taken by the service on its own cadence. The shape is the wire's,
 * `readings[]` on the positions post; see `engines/phone-conditions.ts`.
 */
export type NativeReading = {
  at: number;
  batteryPercent?: number;
  batteryCharging?: boolean;
  network?: 'wifi' | 'cellular' | 'none';
  cellGen?: '2G' | '3G' | '4G' | '5G';
  signalLevel?: number;
  carrier?: string;
  ringer?: 'normal' | 'vibrate' | 'silent';
  dnd?: boolean;
};

export type NativeServiceState = {
  running: boolean;
  wanted: boolean;
  /** Is the SERVICE the one posting positions? See `chooseSender`. */
  uploads: boolean;
  /** `-1` for "nothing to say" — never a duration. See the module's own note. */
  lastUploadAgoSeconds: number;
  /** `-1` for "nothing to say" — never a duration. See the module's own note. */
  lastFixAgoSeconds: number;
  buffered: number;
  startsToday: number;
  lastRefusalAgoSeconds: number;
  lastRefusal: string | null;
};

export type NativeLocationServiceModule = {
  start(
    askEverySeconds: number,
    keepEverySeconds: number,
    bufferCap: number,
    wantedForSeconds: number,
    watchdogMinutes: number,
    periodChanged: boolean,
    /** 0 means the service does not post at all and the app does. */
    uploadEverySeconds: number,
    retentionDays: number,
  ): Promise<boolean>;
  /**
   * The credential the service posts with, mirrored where a dead bundle cannot
   * be asked for it. All four empty is a sign-out.
   */
  credentials(
    baseUrl: string,
    deviceId: string,
    accessToken: string,
    refreshToken: string,
  ): Promise<boolean>;
  touch(wantedForSeconds: number): Promise<boolean>;
  stop(): Promise<boolean>;
  release(): Promise<boolean>;
  state(): Promise<NativeServiceState>;
  drain(limit: number): Promise<NativeFix[]>;
  forget(ids: string[]): Promise<boolean>;
  /*
   * FIELD INTEGRITY (0384). OPTIONAL, because a build from before them has
   * none of them and the JS that calls them ships over the air first: every
   * caller checks the function exists. docs/agents/home-time-and-field-integrity.md.
   */
  /** Draw the home geofence; answers `active`, `no_pin`, `no_permission` or `error`. */
  setHomeFence?(pinId: string, lat: number, lng: number, radiusM: number): Promise<string>;
  clearHomeFence?(): Promise<boolean>;
  drainHomeEvents?(limit: number): Promise<NativeHomeEvent[]>;
  forgetHomeEvents?(ids: string[]): Promise<boolean>;
  /** `granted` | `denied` | `unknown`. */
  activityPermission?(): Promise<string>;
  startActivityWatch?(): Promise<boolean>;
  deviceFacts?(): Promise<{ devOptionsOn: boolean | null }>;
  integrityToken?(nonce: string, cloudProject: number): Promise<{ token: string | null; error: string | null }>;
  /*
   * THE OUTBOX COURIER (Dec 2026). Optional for the same reason: the JS ships
   * over the air before the APK that carries `OutboxCourier.kt`.
   */
  /** What the app has not delivered, in the wire's shape, for the courier to send with the app shut. */
  setOutboxMirror?(json: string): Promise<boolean>;
  /** A sync pass is starting; the courier keeps clear. */
  noteAppSync?(): Promise<boolean>;
  /** Is the courier posting right now? */
  courierBusy?(): Promise<boolean>;
  /*
   * PHONE READINGS. OPTIONAL for the same reason as the four above: the JS
   * ships over the air before the APK, and a build without them simply has no
   * readings to drain. `setReadingEvery` is its own call rather than a ninth
   * argument on `start`, because Expo refuses a call whose argument count does
   * not match — an over-the-air bundle passing nine to an APK expecting eight
   * would stop the trail starting at all.
   */
  setReadingEvery?(seconds: number): Promise<boolean>;
  drainReadings?(limit: number): Promise<NativeReading[]>;
  /** The `at` of each reading that reached the office. */
  forgetReadings?(ats: number[]): Promise<boolean>;
};

/** A crossing of the home circle, as the OS reported it. */
export type NativeHomeEvent = {
  id: string;
  kind: 'enter' | 'exit' | 'dwell';
  at: number;
  lat: number | null;
  lng: number | null;
  accuracyM: number | null;
  pinId: string | null;
};

/** `null` on iOS, on web, and on any build that predates the module. */
export const LocationService =
  requireOptionalNativeModule<NativeLocationServiceModule>('MbosLocationService');

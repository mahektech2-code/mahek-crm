import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import {
  batteryPercent,
  connectionAnswer,
  permissionAnswer,
  type LocationPermission,
} from '../engines/device-state';
import {
  carrierFrom,
  cellGenFrom,
  dndFromFilter,
  networkFrom,
  ringerFrom,
  type CellGen,
  type Network,
  type Ringer,
} from '../engines/phone-conditions';

/**
 * ASKING THE PHONE ABOUT ITSELF.
 *
 * The office's team list used to draw "No fix today" for four completely
 * different situations — a refused permission, location switched off on the
 * device, no signal since breakfast, and a flat battery — so a manager had to
 * ring the salesman and ask him to read out his own settings screen. This is
 * the half of that fix that runs on the handset.
 *
 * IT RIDES CHANNELS THAT ARE ALREADY OPEN, and never opens one of its own.
 * The permission report fires when `trail.start()` discovers what the OS
 * actually granted; the battery goes up with the position batch, which is
 * already talking every few minutes while a day is open. A poller of its own
 * would spend the battery in order to report it.
 *
 * NOTHING HERE MAY THROW OR DELAY. Every reading is a courtesy on top of a
 * request that has its own job to do, so each is wrapped and a failure simply
 * omits that field — the same rule attachments follow, where a photograph
 * that would not upload never costs the call it belonged to.
 */

export type DeviceStateReport = {
  notificationPermission?: 'granted' | 'denied' | 'undetermined';
  locationPermission?: LocationPermission;
  locationServicesEnabled?: boolean;
  connectionType?: 'wifi' | 'cellular' | 'none' | 'unknown';
  batteryPercent?: number;
  batteryCharging?: boolean;
  /**
   * WHETHER THIS PHONE'S BATTERY MANAGER WILL LET MBOS KEEP RUNNING.
   *
   * The one fact that actually explains the vivo handsets, and the only one on
   * this list the office could not see. Everything else here answers "was the
   * app allowed to"; this answers "and did the phone let it". A salesman whose
   * permissions all read `always`, whose services are on, and whose tracker
   * stalls after two minutes is a phone reading `optimised` — and the cure is
   * two switches in his own settings rather than anything anybody can do from a
   * desk.
   *
   * TWO VALUES AND NOT THREE. `unknown` — iOS, web, an APK built before the
   * native module, a ROM that refuses to answer — is sent as ABSENCE, because
   * the server reads a missing key as "this build cannot say" and leaves the
   * column alone. Sending the word would make "we could not check" overwrite a
   * real answer a previous report gave for the same phone, which is exactly the
   * mistake `'unknown' IS NOT 'exempt'` in `native/phone-setup.ts` exists to
   * prevent, arriving from the other end.
   */
  batteryExemption?: 'exempt' | 'optimised';
  backgroundSyncRegistered?: boolean;
  /**
   * DURATIONS, not instants, and that is deliberate.
   *
   * The office stamps everything on its own clock because a phone's clock is
   * its owner's to set. These two are facts only this handset holds, so they
   * have to come from here — and seconds-ago survives a clock that is wrong
   * by hours, where an absolute instant would not.
   */
  /**
   * `null` means THIS HANDSET HAS NO SUCH MARK — the condition is over, or
   * never happened — and the server clears the column on it. Omitted still
   * means "I cannot say", which leaves the stored value alone. Those are
   * different facts and they used to arrive identically; see the note at the
   * `else if` that sets them.
   */
  backgroundSyncLastRunAgoSeconds?: number | null;
  trackerStalledAgoSeconds?: number | null;
  /**
   * Unsent fixes still on this phone. ZERO IS A REAL ANSWER and the common one
   * — the handset is clear — so unlike the two marks above, absence here means
   * only that this build cannot say, and is never read as nothing waiting.
   */
  queuedPositions?: number;
  /**
   * THE RECORD OUTBOX — orders, visits, payments saved and not yet with the
   * office. Rides this report as well as every sync, because the trail is
   * often the one request still getting through. See `outboxReport`.
   */
  outboxUnsent?: number;
  outboxOldestAgoSeconds?: number | null;
  outboxStuck?: number;
  /**
   * MBOS'S OWN LOCATION SERVICE, which is the answer to "why did this phone go
   * quiet" that nothing could give before.
   *
   * The office could see a trail with a hole in it and never what put it
   * there. These say it: whether the service is up at all, when it last took a
   * fix, when a batch of them was last ACCEPTED, how many it is still holding,
   * and how many times today it has had to be STARTED — which is the number
   * that names an OEM battery manager rather than describing its effects. One
   * start is a check-in; twenty is a phone killing the tracker twenty times.
   *
   * ABSENT MEANS THIS BUILD HAS NO SUCH SERVICE, which is every handset in the
   * field until somebody installs the next APK, and is never read as "not
   * running". `null` on the two durations means the mark has never been
   * written — the service has never started, the platform has never refused
   * one — and is a different fact from a large number.
   */
  locationServiceRunning?: boolean;
  locationServiceLastFixAgoSeconds?: number | null;
  /**
   * WHEN A BATCH WAS LAST ACCEPTED, which is a different question from whether
   * the recorder BELIEVES it is sending.
   *
   * `FixStore.uploads()` answers the second — a cadence is set, there is a
   * credential, the server has not refused it, the day is open and the service
   * is up. All five can be true of an uploader that is wedged: a post that
   * times out for ever against a proxy, a body the server keeps refusing for
   * a reason that is not auth. Nothing about that phone looks wrong. The
   * buffer climbs towards `serviceBufferCap` while JavaScript, reading
   * `uploads` as true, politely leaves the queue to the recorder — and the
   * office sees one number rising with nothing saying why.
   *
   * This is the only reading that can tell the two apart, because it is the
   * only one taken at the far end: the mark is written where the server said
   * yes. It rides the same device-state channel as everything else here and
   * opens nothing of its own.
   *
   * `null` means THIS RECORDER HAS NEVER HAD A BATCH ACCEPTED — the commonest
   * reason being that the office has turned its sending off entirely, which is
   * `serviceUploadEverySeconds` at zero and the app doing the posting. It is
   * never an accusation and the office draws no note on it, because there is
   * no age to print beside one.
   */
  locationServiceLastUploadAgoSeconds?: number | null;
  locationServiceBuffered?: number;
  locationServiceStartsToday?: number;
  /**
   * WHEN THE PLATFORM ITSELF REFUSED TO START IT, which is a completely
   * different support call from a battery manager killing a running service.
   *
   * Android 12 forbids starting a foreground service from the background
   * outside a short list of exempt moments, and a phone that has not been
   * given the battery exemption is refused there by design. Nothing is being
   * killed; the fix is one tap on the Sync screen rather than a trip through
   * an OEM settings tree, and the office can only tell the two apart if the
   * phone says which happened.
   */
  locationServiceRefusedAgoSeconds?: number | null;
  locationServiceRefusal?: string;
  /**
   * THE PHONE'S STATE NOW — sound, Do Not Disturb, and how it is connected.
   *
   * "Why did he not pick up" is the call a manager makes most, and the ringer
   * switch and Do Not Disturb are the two answers to it the office could not
   * see. The network trio says which cell he is on, which explains a trail
   * that is late rather than lost. Every one is OMITTED where it could not be
   * read — see `engines/phone-conditions.ts`.
   */
  ringerMode?: Ringer;
  dnd?: boolean;
  network?: Network;
  cellGen?: CellGen;
  /** 0-4. Only the native service can read it; the app never sends it. */
  signalLevel?: number;
  carrier?: string;
};

/**
 * What the OS says about location, both scopes and the device switch.
 *
 * `hasServicesEnabledAsync` is a different question from either permission —
 * a salesman can have granted MahekOne everything and still have the phone's
 * own location toggle off, commonly to save battery, and the symptom on the
 * map is identical while the fix is not.
 */
async function locationState(): Promise<Partial<DeviceStateReport>> {
  const out: Partial<DeviceStateReport> = {};
  try {
    const [fg, bg] = await Promise.all([
      Location.getForegroundPermissionsAsync(),
      Location.getBackgroundPermissionsAsync(),
    ]);
    out.locationPermission = permissionAnswer(
      fg.status as never,
      bg.status as never,
    );
  } catch {
    /* Left absent rather than guessed. The office reads a missing field as
       "this build did not say", which is the truth. */
  }
  try {
    out.locationServicesEnabled = await Location.hasServicesEnabledAsync();
  } catch {
    /* As above. */
  }
  return out;
}

/** What it is connected by, if netinfo will say. */
async function connectionState(): Promise<Partial<DeviceStateReport>> {
  try {
    const NetInfo = (await import('@react-native-community/netinfo')).default;
    const s = await NetInfo.fetch();
    const out: Partial<DeviceStateReport> = { connectionType: connectionAnswer(s.type, s.isConnected) };
    const network = networkFrom(s.type, s.isConnected);
    if (network) out.network = network;
    /* The cellular details exist only on a cellular state; reading them off
       anything else is undefined, which the folds turn into absence. */
    const details = (s.details ?? {}) as { cellularGeneration?: string | null; carrier?: string | null };
    const gen = network === 'cellular' ? cellGenFrom(details.cellularGeneration) : null;
    if (gen) out.cellGen = gen;
    const carrier = network === 'cellular' ? carrierFrom(details.carrier) : null;
    if (carrier) out.carrier = carrier;
    return out;
  } catch {
    return {};
  }
}

/**
 * The battery, where the platform will say.
 *
 * Imported lazily like netinfo above, so a build without the native module —
 * or a simulator that does not implement it — costs a caught import rather
 * than a screen that will not start.
 */
/**
 * Whether Android is exempting this app from battery optimisation.
 *
 * Its own reading rather than a line inside `batteryState`, because it must not
 * share a `try` with expo-battery: a simulator without the battery module would
 * otherwise take the exemption answer down with it, and the exemption is the
 * half that explains a dead trail. Lazy import for the same reason the two
 * above are — a build without the native module costs a caught import rather
 * than a screen that will not start.
 */
async function exemptionState(): Promise<Partial<DeviceStateReport>> {
  try {
    const { batteryExemption } = await import('../native/phone-setup');
    const answer = await batteryExemption();
    /* `unknown` is absence — see the note on the field. */
    return answer === 'unknown' ? {} : { batteryExemption: answer };
  } catch {
    return {};
  }
}

async function batteryState(): Promise<Partial<DeviceStateReport>> {
  try {
    const Battery = await import('expo-battery');
    const [level, state] = await Promise.all([
      Battery.getBatteryLevelAsync(),
      Battery.getBatteryStateAsync(),
    ]);
    const percent = batteryPercent(level);
    const out: Partial<DeviceStateReport> = {};
    if (percent !== null) out.batteryPercent = percent;
    /* CHARGING AND FULL ARE BOTH "on charge". 18% climbing needs no phone
       call, and the office draws it differently for exactly that reason. */
    if (state === Battery.BatteryState.CHARGING || state === Battery.BatteryState.FULL) {
      out.batteryCharging = true;
    } else if (state === Battery.BatteryState.UNPLUGGED) {
      out.batteryCharging = false;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Whether the background machinery is alive, as this phone understands it.
 *
 * Cheap — two reads of the local key-value store, no native call and no
 * radio — which is why it rides here rather than being asked for separately.
 */
async function backgroundState(): Promise<Partial<DeviceStateReport>> {
  try {
    const [{ backgroundSyncState }, { stalledAt }] = await Promise.all([
      import('./background-sync-task'),
      import('./trail'),
    ]);
    const [bg, stalled] = await Promise.all([backgroundSyncState(), stalledAt()]);
    const out: Partial<DeviceStateReport> = {};
    if (bg.registered !== null) out.backgroundSyncRegistered = bg.registered;
    const now = Date.now();
    /* A mark in the future is a clock that moved under us, and the honest
       answer to that is to say nothing rather than send a negative the office
       would have to decide what to do with. */
    if (bg.lastRunAt !== null && bg.lastRunAt <= now) {
      out.backgroundSyncLastRunAgoSeconds = Math.round((now - bg.lastRunAt) / 1000);
    } else if (bg.lastRunAt === null) {
      /* EXPLICIT NULL, and the distinction is the whole of the fix below. */
      out.backgroundSyncLastRunAgoSeconds = null;
    }
    /* HOW FAR BEHIND WE ARE, which is the question a manager is really asking
       — not "is he tracking" but "is his day going to reach me". Counted here
       rather than on the server because only the phone knows: the queue is
       local by design, which is what makes a lost connection cost nothing. */
    try {
      const { outboxReport } = await import('./queue');
      const { oldestAt: _oldest, ...outbox } = await outboxReport();
      Object.assign(out, outbox);
    } catch {
      /* Absent: the office reads it as "this build did not say". */
    }
    try {
      const { queueDepth } = await import('./trail');
      out.queuedPositions = await queueDepth();
    } catch {
      /* A count is worth nothing against a report failing to go at all. The
         field is left absent, which the server reads as "cannot say" rather
         than as a clear queue. */
    }
    /*
     * OUR OWN SERVICE, asked through the same two-file wrapper every caller
     * uses — so a build without the native half answers `null` here rather
     * than throwing, and a handset in somebody's pocket running the old APK
     * goes on reporting exactly what it always did.
     *
     * Every field is OMITTED rather than nulled where there is nothing to say.
     * That is the rule the wire already keeps in both directions: the server
     * reads an absent key as "leave the column alone", so a partial report from
     * an older build cannot wipe the richer answers a newer one gave for the
     * same phone.
     */
    try {
      const { ourServiceState } = await import('./trail');
      const svc = await ourServiceState();
      if (svc) {
        out.locationServiceRunning = svc.running;
        /* An explicit null is a CLEAR and an absent key is not — the same
           distinction the stall mark below turns on. The service has never
           taken a fix, and saying so is different from saying nothing. */
        out.locationServiceLastFixAgoSeconds = svc.lastFixAgoSeconds;
        /* Same shape, same reason: an explicit null says "I can report this
           and there is nothing to report", which is a recorder that has never
           had a batch taken — and it has to be able to CLEAR a stored mark,
           because a handset reinstalled or handed to somebody else starts
           again from nothing. */
        out.locationServiceLastUploadAgoSeconds = svc.lastUploadAgoSeconds;
        if (svc.buffered !== null) out.locationServiceBuffered = svc.buffered;
        if (svc.startsToday !== null) out.locationServiceStartsToday = svc.startsToday;
        out.locationServiceRefusedAgoSeconds = svc.lastRefusalAgoSeconds;
        if (svc.lastRefusal) out.locationServiceRefusal = svc.lastRefusal;
      }
    } catch {
      /* Left absent, which the office reads as "this build did not say". */
    }

    if (stalled !== null && stalled <= now) {
      out.trackerStalledAgoSeconds = Math.round((now - stalled) / 1000);
    } else if (stalled === null) {
      /*
       * "THERE IS NO STALL" IS AN ANSWER, AND IT COULD NOT BE GIVEN.
       *
       * The key used to be omitted here, and the server treats an omitted key
       * as "leave the column alone" — deliberately, so an old build posting
       * its one boolean cannot wipe the richer answers a newer one gave. That
       * rule collapses two different absences into one: "my build cannot
       * report this" and "this condition is over" both arrived as silence, and
       * only the first of them wants the old value kept.
       *
       * So a stall mark, once written, could never be cleared. It survived the
       * tracker recovering, it survived an uninstall — a handset that had just
       * been reinstalled and was fixing to three metres every three seconds
       * sent nothing for this field, and the office went on reading "his phone
       * stopped the tracker" from a timestamp belonging to a previous
       * installation. Two standing false alarms on a healthy phone, on the one
       * panel whose whole discipline is that a healthy phone says nothing.
       *
       * `null` is distinguishable from absent in JSON, so this is the one shape
       * that says it without taking the protection away: the server clears on
       * an explicit null and still keeps the column where the key never came.
       */
      out.trackerStalledAgoSeconds = null;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Whether the phone may ring, and whether Do Not Disturb is holding calls back.
 *
 * Each in its own try, because they are two native functions shipped in two
 * different APKs: `ringerMode` since 1.16.0 and `interruptionFilter` only from
 * the build after this one. An older build answers `unknown` for the missing
 * one, which the folds turn into absence — never into "ringing".
 */
async function soundState(): Promise<Partial<DeviceStateReport>> {
  const out: Partial<DeviceStateReport> = {};
  try {
    const { ringerMode, interruptionFilter } = await import('../native/phone-setup');
    try {
      const ringer = ringerFrom(await ringerMode());
      if (ringer) out.ringerMode = ringer;
    } catch {
      /* Absent. */
    }
    try {
      const dnd = dndFromFilter(await interruptionFilter());
      if (dnd !== null) out.dnd = dnd;
    } catch {
      /* Absent. */
    }
  } catch {
    /* The module itself would not load. Absent. */
  }
  return out;
}

/** Whether this phone lets MBOS notify, so the office can see who still has to say yes. */
async function notificationState(): Promise<Partial<DeviceStateReport>> {
  try {
    const { status } = (await Notifications.getPermissionsAsync()) as unknown as { status: string };
    return status === 'granted' || status === 'denied' || status === 'undetermined'
      ? { notificationPermission: status }
      : {};
  } catch {
    return {};
  }
}

/**
 * Everything the handset can currently say, gathered in parallel.
 *
 * Parallel because this sits in front of a request somebody is waiting on:
 * three sequential native round trips on a cheap Android handset is a delay
 * a salesman would feel on every position flush.
 */
export async function readDeviceState(): Promise<DeviceStateReport> {
  const parts = await Promise.all([
    locationState(),
    notificationState(),
    connectionState(),
    batteryState(),
    exemptionState(),
    backgroundState(),
    soundState(),
  ]);
  return Object.assign({}, ...parts) as DeviceStateReport;
}

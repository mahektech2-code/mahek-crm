/**
 * WHAT THE PHONE WAS LIKE, as the office stores it — PURE, no native calls.
 *
 * Battery, signal, sound and Do Not Disturb answer the questions a manager
 * actually rings a salesman about: why did he not pick up, why is there a hole
 * in his trail, why did the phone die at four. The readers that ask the
 * platform live in `sync/device-state.ts` and in the native service; this file
 * is the folding of their raw answers into the words the wire carries, so the
 * rules can be tested without a device.
 *
 * THE ONE RULE EVERY FUNCTION KEEPS: a reading that could not be taken is
 * `null` here and ABSENT on the wire — never a guess. "Could not tell" sent as
 * "off" or "no signal" would put a fact on the office's screen that nobody
 * established, and the server reads an absent key as "this build did not say".
 */

export type CellGen = '2G' | '3G' | '4G' | '5G';
export type Ringer = 'normal' | 'vibrate' | 'silent';
export type Network = 'wifi' | 'cellular' | 'none';

/** One reading, as the `readings` array on the positions post carries it. */
export type PhoneReading = {
  /** Epoch ms, when the PHONE read it — not when it was sent. */
  at: number;
  batteryPercent?: number;
  batteryCharging?: boolean;
  network?: Network;
  cellGen?: CellGen;
  signalLevel?: number;
  carrier?: string;
  ringer?: Ringer;
  dnd?: boolean;
};

/**
 * netinfo's `cellularGeneration` ("2g" … "5g") to the office's spelling.
 * Anything else — null on wifi, a new word from a future netinfo — is null.
 */
export function cellGenFrom(raw: string | null | undefined): CellGen | null {
  switch ((raw ?? '').toLowerCase()) {
    case '2g':
      return '2G';
    case '3g':
      return '3G';
    case '4g':
      return '4G';
    case '5g':
      return '5G';
    default:
      return null;
  }
}

/**
 * Android's interruption filter to "is Do Not Disturb on".
 *
 * `all` is the filter letting everything through, which is DND off; the three
 * stricter filters are DND on at some strength, and every one of them stops a
 * call ringing for somebody not on his priority list. `unknown` is null, never
 * false: an old APK without the native reader must not tell the office the
 * phone is ringing.
 */
export function dndFromFilter(filter: string | null | undefined): boolean | null {
  if (filter === 'all') return false;
  if (filter === 'priority' || filter === 'alarms' || filter === 'none') return true;
  return null;
}

/** The ringer mode, with `unknown` as null rather than the silence `feedback.ts` reads it as. */
export function ringerFrom(mode: string | null | undefined): Ringer | null {
  return mode === 'normal' || mode === 'vibrate' || mode === 'silent' ? mode : null;
}

/**
 * What it was connected by, folded to the three words a reading uses.
 *
 * `none` IS allowed in a reading, unlike in the old `connectionType`: a reading
 * is TAKEN on the phone and may be sent an hour later out of a buffer, so "no
 * connection at 14:02" is a fact the phone can honestly report afterwards. That
 * is the whole point of readings — "no signal 14:02–14:48" is otherwise a hole
 * nobody can explain.
 */
export function networkFrom(
  type: string | null | undefined,
  isConnected: boolean | null | undefined,
): Network | null {
  if (isConnected === false || type === 'none') return 'none';
  if (type === 'wifi') return 'wifi';
  if (type === 'cellular') return 'cellular';
  return null;
}

/** The operator's name, trimmed and bounded; blank is null. */
export function carrierFrom(raw: string | null | undefined): string | null {
  const s = (raw ?? '').trim().replace(/\s+/g, ' ');
  return s ? s.slice(0, 40) : null;
}

/**
 * A fix's speed in metres a second, or null.
 *
 * expo-location answers -1 where the provider has no speed, and NaN is not
 * unheard of; both are "could not say", which is null. A speed is a property
 * of the reading, like its accuracy, and never part of the fix's id.
 */
export function speedFrom(raw: number | null | undefined): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  /* 150 m/s is 540 km/h: past that it is a GPS glitch, not a motorbike. */
  if (raw > 150) return null;
  return Math.round(raw * 100) / 100;
}

/**
 * One reading from whatever the phone could say just now. Fields that came
 * back null are left OUT — see the file header.
 */
export function readingFrom(
  at: number,
  parts: {
    batteryPercent?: number | null;
    batteryCharging?: boolean | null;
    network?: Network | null;
    cellGen?: CellGen | null;
    signalLevel?: number | null;
    carrier?: string | null;
    ringer?: Ringer | null;
    dnd?: boolean | null;
  },
): PhoneReading {
  const r: PhoneReading = { at };
  if (typeof parts.batteryPercent === 'number' && parts.batteryPercent >= 0 && parts.batteryPercent <= 100) {
    r.batteryPercent = Math.round(parts.batteryPercent);
  }
  if (typeof parts.batteryCharging === 'boolean') r.batteryCharging = parts.batteryCharging;
  if (parts.network) r.network = parts.network;
  /* A generation on wifi or with no connection describes a cell the phone is
     not using, and would read on the office's strip as "on 4G" when it was
     not. Only a cellular reading carries one. */
  if (parts.cellGen && parts.network === 'cellular') r.cellGen = parts.cellGen;
  if (typeof parts.signalLevel === 'number' && parts.signalLevel >= 0 && parts.signalLevel <= 4) {
    r.signalLevel = Math.round(parts.signalLevel);
  }
  if (parts.carrier) r.carrier = parts.carrier;
  if (parts.ringer) r.ringer = parts.ringer;
  if (typeof parts.dnd === 'boolean') r.dnd = parts.dnd;
  return r;
}

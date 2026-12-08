/* ---------------------------------------------------------------------------
 * WHAT THE PHONE WAS DOING ALL DAY, from its minute-by-minute readings — PURE.
 *
 * The readings are facts about instants; a screen wants STRETCHES ("no signal
 * from 14:02 to 14:48", "silent for 1 h 25 min") and a short list of the
 * moments something changed. This turns one into the other, and nothing here
 * reads a clock or a database.
 *
 * A READING HOLDS UNTIL THE NEXT ONE, BUT NOT FOR EVER. The phone reads every
 * minute while he works; a reading two hours before the next one says nothing
 * about the two hours, and painting them in its colour would invent a fact.
 * `holdMs` is how long a reading is believed for, and past it the stretch is
 * `unknown` — drawn as nothing at all.
 *
 * NO SIGNAL IS A READING, NOT A SILENCE. A phone with no network cannot report
 * that it has none, so the phone records the reading and sends it later; the
 * office only ever learns about a dead zone afterwards, which is why a reading's
 * `receivedAt` is kept beside its `at` and the late ones are counted.
 * ------------------------------------------------------------------------- */

export type PhoneReading = {
  at: Date;
  receivedAt: Date | null;
  batteryPercent: number | null;
  batteryCharging: boolean | null;
  network: string | null;
  cellGen: string | null;
  signalLevel: number | null;
  carrier: string | null;
  ringer: string | null;
  dnd: boolean | null;
};

export type SignalClass = "good" | "weak" | "none" | "unknown";
export type SoundClass = "ring" | "silent" | "dnd" | "unknown";

export type Stretch<V extends string> = { startAt: Date; endAt: Date; value: V; minutes: number };

/** Wi-Fi, or a 3G-or-better cell with two bars or more, is good; 2G or one bar is weak. */
export function signalClass(r: PhoneReading): SignalClass {
  if (r.network === "none") return "none";
  if (r.network === "wifi") return "good";
  if (r.network === null && r.cellGen === null && r.signalLevel === null) return "unknown";
  if (r.cellGen === "2G") return "weak";
  if (r.signalLevel !== null && r.signalLevel <= 1) return "weak";
  return "good";
}

/** Do Not Disturb first — it holds calls whatever the ringer says. Vibrate is not a ring anybody hears across a shop. */
export function soundClass(r: PhoneReading): SoundClass {
  if (r.dnd === true) return "dnd";
  if (r.ringer === "silent" || r.ringer === "vibrate") return "silent";
  if (r.ringer === "normal") return "ring";
  return "unknown";
}

/**
 * Consecutive readings with the same class, as stretches.
 *
 * The last reading runs to `endMs` — now on an open day, the punch-out on a
 * closed one — and no reading runs past `holdMs`.
 */
export function stretches<V extends string>(
  readings: PhoneReading[],
  classify: (r: PhoneReading) => V,
  unknown: V,
  endMs: number,
  holdMs: number,
): Stretch<V>[] {
  const out: Stretch<V>[] = [];
  const push = (startMs: number, stopMs: number, value: V) => {
    if (stopMs <= startMs || value === unknown) return;
    const last = out[out.length - 1];
    if (last && last.value === value && last.endAt.getTime() === startMs) {
      last.endAt = new Date(stopMs);
      last.minutes = (stopMs - last.startAt.getTime()) / 60_000;
      return;
    }
    out.push({ startAt: new Date(startMs), endAt: new Date(stopMs), value, minutes: (stopMs - startMs) / 60_000 });
  };
  readings.forEach((r, i) => {
    const start = r.at.getTime();
    const next = readings[i + 1]?.at.getTime() ?? Math.max(start, endMs);
    push(start, Math.min(next, start + holdMs), classify(r));
  });
  return out;
}

export type ChargeSession = { startAt: Date; endAt: Date | null; fromPercent: number | null; toPercent: number | null };

export type PhoneDaySummary = {
  first: PhoneReading | null;
  last: PhoneReading | null;
  lowest: { percent: number; at: Date } | null;
  charges: ChargeSession[];
  signal: Stretch<SignalClass>[];
  sound: Stretch<SoundClass>[];
  noSignalMinutes: number;
  weakMinutes: number;
  silentMinutes: number;
  dndMinutes: number;
  carriers: string[];
  /** Readings that reached the office this long after they were taken — read with no signal. */
  late: number;
  /** When, at the last hour's rate, the battery reaches zero. Null: charging, rising, or too little to say. */
  emptyAt: Date | null;
};

/** A reading that arrived this long after it was taken was read offline. */
const LATE_MS = 2 * 60_000;
/** The battery forecast looks back this far, and needs this much of it. */
const DRAIN_WINDOW_MS = 60 * 60_000;
const DRAIN_MIN_SPAN_MS = 20 * 60_000;
/** Slower than this per hour is a phone that is not really draining — no forecast. */
const DRAIN_MIN_PER_HOUR = 1;

export function summarisePhoneDay(readings: PhoneReading[], endMs: number, holdMs: number): PhoneDaySummary {
  const sorted = [...readings].sort((a, b) => a.at.getTime() - b.at.getTime());
  const signal = stretches(sorted, signalClass, "unknown", endMs, holdMs);
  const sound = stretches(sorted, soundClass, "unknown", endMs, holdMs);
  const sum = <V extends string>(list: Stretch<V>[], v: V) =>
    list.filter((s) => s.value === v).reduce((n, s) => n + s.minutes, 0);

  let lowest: PhoneDaySummary["lowest"] = null;
  for (const r of sorted) {
    if (r.batteryPercent === null) continue;
    if (!lowest || r.batteryPercent < lowest.percent) lowest = { percent: r.batteryPercent, at: r.at };
  }

  const charges: ChargeSession[] = [];
  let open: ChargeSession | null = null;
  for (const r of sorted) {
    if (r.batteryCharging === true && !open) {
      open = { startAt: r.at, endAt: null, fromPercent: r.batteryPercent, toPercent: r.batteryPercent };
      charges.push(open);
    } else if (r.batteryCharging === true && open) {
      open.toPercent = r.batteryPercent ?? open.toPercent;
    } else if (r.batteryCharging === false && open) {
      open.endAt = r.at;
      open.toPercent = r.batteryPercent ?? open.toPercent;
      open = null;
    }
  }

  const carriers = [...new Set(sorted.map((r) => r.carrier).filter((c): c is string => !!c))];

  return {
    first: sorted[0] ?? null,
    last: sorted[sorted.length - 1] ?? null,
    lowest,
    charges,
    signal,
    sound,
    noSignalMinutes: sum(signal, "none"),
    weakMinutes: sum(signal, "weak"),
    silentMinutes: sum(sound, "silent"),
    dndMinutes: sum(sound, "dnd"),
    carriers,
    late: sorted.filter((r) => r.receivedAt && r.receivedAt.getTime() - r.at.getTime() > LATE_MS).length,
    emptyAt: batteryEmptyAt(sorted),
  };
}

/**
 * When the battery runs out at the last hour's rate.
 *
 * Only from readings taken OFF charge since the last charge ended — a phone
 * that was charging half an hour ago has no "rate" across that half hour — and
 * only with twenty minutes of them, because two readings a minute apart and
 * one per cent different forecast an empty phone by teatime.
 */
export function batteryEmptyAt(sorted: PhoneReading[]): Date | null {
  const last = [...sorted].reverse().find((r) => r.batteryPercent !== null);
  if (!last || last.batteryCharging === true || last.batteryPercent === null) return null;
  const lastMs = last.at.getTime();
  const window = sorted.filter(
    (r) => r.batteryPercent !== null && r.at.getTime() >= lastMs - DRAIN_WINDOW_MS && r.at.getTime() <= lastMs,
  );
  /* Start after the last charging reading in the window, if there is one. */
  const lastCharging = window.map((r) => r.batteryCharging === true).lastIndexOf(true);
  const off = window.slice(lastCharging + 1);
  const first = off[0];
  if (!first || first.batteryPercent === null) return null;
  const spanMs = lastMs - first.at.getTime();
  if (spanMs < DRAIN_MIN_SPAN_MS) return null;
  const perHour = ((first.batteryPercent - last.batteryPercent) / spanMs) * 3_600_000;
  if (perHour < DRAIN_MIN_PER_HOUR) return null;
  return new Date(lastMs + (last.batteryPercent / perHour) * 3_600_000);
}

export type ReadingField =
  | "batteryPercent"
  | "batteryCharging"
  | "network"
  | "cellGen"
  | "signalLevel"
  | "carrier"
  | "ringer"
  | "dnd";

const FIELDS: ReadingField[] = ["batteryCharging", "network", "cellGen", "signalLevel", "carrier", "ringer", "dnd"];

/**
 * The readings where something a manager cares about changed — plus the first
 * and the last — each with the fields that changed.
 *
 * The battery is NOT a reason on its own: it changes every few minutes and
 * would make every row a change. It is a reason when it crosses `lowPercent`.
 */
export function changedReadings(
  readings: PhoneReading[],
  lowPercent: number,
): { reading: PhoneReading; changed: ReadingField[] }[] {
  const sorted = [...readings].sort((a, b) => a.at.getTime() - b.at.getTime());
  return sorted.flatMap((r, i) => {
    const prev = sorted[i - 1];
    if (!prev) return [{ reading: r, changed: [] }];
    const changed = FIELDS.filter((f) => r[f] !== null && prev[f] !== null && r[f] !== prev[f]);
    const crossedLow =
      r.batteryPercent !== null &&
      prev.batteryPercent !== null &&
      (r.batteryPercent <= lowPercent) !== (prev.batteryPercent <= lowPercent);
    if (crossedLow) changed.unshift("batteryPercent");
    if (changed.length || i === sorted.length - 1) return [{ reading: r, changed }];
    return [];
  });
}

export type PhoneEvent =
  | { kind: "no_signal"; at: Date; endAt: Date | null; minutes: number }
  | { kind: "silent"; at: Date; endAt: Date | null; minutes: number }
  | { kind: "dnd"; at: Date; endAt: Date | null; minutes: number }
  | { kind: "charging"; at: Date; endAt: Date | null; fromPercent: number | null; toPercent: number | null }
  | { kind: "battery_low"; at: Date; percent: number };

/**
 * The phone's moments worth a line in the day's timeline.
 *
 * A stretch that runs to the end of the readings is still going (`endAt` null)
 * when the day is open — "Do Not Disturb on since 15:00, still on" — and ended
 * at its last reading when the day is closed. Short stretches are left out:
 * a minute on silent walking into a temple is not a finding.
 */
export function phoneEvents(
  summary: PhoneDaySummary,
  options: { lowPercent: number; minMinutes: number; dayOpen: boolean },
  readings: PhoneReading[],
): PhoneEvent[] {
  const lastMs = summary.last?.at.getTime() ?? 0;
  const still = (s: Stretch<string>) => options.dayOpen && s.endAt.getTime() >= lastMs;
  const out: PhoneEvent[] = [];
  for (const s of summary.signal) {
    if (s.value === "none" && s.minutes >= options.minMinutes) {
      out.push({ kind: "no_signal", at: s.startAt, endAt: still(s) ? null : s.endAt, minutes: s.minutes });
    }
  }
  for (const s of summary.sound) {
    if ((s.value === "silent" || s.value === "dnd") && s.minutes >= options.minMinutes) {
      out.push({ kind: s.value, at: s.startAt, endAt: still(s) ? null : s.endAt, minutes: s.minutes });
    }
  }
  for (const c of summary.charges) out.push({ kind: "charging", at: c.startAt, endAt: c.endAt, fromPercent: c.fromPercent, toPercent: c.toPercent });

  const sorted = [...readings].sort((a, b) => a.at.getTime() - b.at.getTime());
  sorted.forEach((r, i) => {
    const prev = sorted[i - 1];
    if (!prev || r.batteryPercent === null || prev.batteryPercent === null || r.batteryCharging === true) return;
    if (r.batteryPercent <= options.lowPercent && prev.batteryPercent > options.lowPercent) {
      out.push({ kind: "battery_low", at: r.at, percent: r.batteryPercent });
    }
  });
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

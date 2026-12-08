import { metresBetween } from "../geo";

/* ---------------------------------------------------------------------------
 * HOW ONE TRIP WAS TRAVELLED — by vehicle or on foot, how fast, where it went
 * over the limit, and whether it took far longer than Ola says the journey
 * takes. PURE: the trip's own fixes and the thresholds in, figures out.
 *
 * THE PHONE'S OWN SPEED FIRST. Android's `Location.getSpeed()` is Doppler off
 * the satellites and holds steady at a walking pace; distance over time between
 * two fixes each a few metres wrong does not — two fixes 3 seconds apart with
 * 15 m of error between them read 36 km/h for a man standing still. So a fix's
 * `speedMps` is believed when it has one, and the hop measurement is the
 * fallback for builds that do not send it, and only between two fixes both
 * accurate enough to measure with.
 *
 * SPEEDING IS A STRETCH, NOT A POINT. One fix over the limit is an overtake or
 * a GPS jump, and a flag raised for it teaches managers to ignore the flag. A
 * stretch counts only when it stays over `speedLimitKmh` for `speedingMinSeconds`,
 * and two runs a few seconds apart are one stretch — the dip between them is a
 * pothole, not a decision to slow down.
 *
 * HOW HE MOVED is the phone's own motion sensor (`activity`) where it said
 * something, checked against speed where it did not: nobody walks at 25 km/h,
 * and "still" with the trail moving at 40 is a sensor that has not caught up.
 * ------------------------------------------------------------------------- */

export type MotionPoint = {
  at: Date;
  lat: number;
  lng: number;
  accuracyM: number | null;
  /** The phone's own speed, metres a second. Null or absent: measure between fixes. */
  speedMps?: number | null;
  /** Activity Recognition's word for the moment: `in_vehicle`, `walking`, `still`… */
  activity?: string | null;
};

export type MotionOptions = {
  speedLimitKmh: number;
  speedingMinSeconds: number;
  /** A fix less sure than this is not measured between — `mbos.location.gpsAccuracyThresholdM`. */
  maxAccuracyM: number;
};

export type SpeedingSpell = {
  startAt: Date;
  endAt: Date;
  seconds: number;
  topKmh: number;
  avgKmh: number;
  /** Where the top speed was reached. */
  lat: number;
  lng: number;
};

export type TripMode = "vehicle" | "foot" | "unknown";

export type TripMotion = {
  mode: TripMode;
  vehicleMinutes: number;
  footMinutes: number;
  stillMinutes: number;
  /** Over the minutes he was actually moving, never over the whole trip. */
  avgKmh: number | null;
  topKmh: number | null;
  topAt: Date | null;
  speeding: SpeedingSpell[];
  /** One speed per fix, for the chart. Null where nothing could be said. */
  speeds: { at: Date; kmh: number | null }[];
};

/** Faster than this between two fixes is a GPS jump, not a ride. */
const IMPOSSIBLE_KMH = 200;
/** Two fixes closer in time than this are not measured between — the error dominates. */
const MIN_HOP_SECONDS = 2;
/** One hop longer than this is a gap, and is not counted as minutes of anything. */
const MAX_HOP_SECONDS = 180;
/** Two runs over the limit this close together are one stretch. */
const SPELL_JOIN_SECONDS = 15;
/** Above this on the trail, the motion sensor's "still" or "walking" has not caught up. */
const VEHICLE_KMH = 10;
/** Below this, standing about. */
const STILL_KMH = 1.5;

const kmh = (mps: number) => mps * 3.6;

/** The speed at each fix, km/h: the phone's own where it has one, else measured from the fix before. */
export function pointSpeeds(points: MotionPoint[], maxAccuracyM: number): (number | null)[] {
  return points.map((p, i) => {
    if (typeof p.speedMps === "number" && Number.isFinite(p.speedMps) && p.speedMps >= 0) {
      const v = kmh(p.speedMps);
      return v <= IMPOSSIBLE_KMH ? v : null;
    }
    const prev = points[i - 1];
    if (!prev) return null;
    const seconds = (p.at.getTime() - prev.at.getTime()) / 1000;
    if (seconds < MIN_HOP_SECONDS || seconds > MAX_HOP_SECONDS) return null;
    const sure = (a: number | null) => a !== null && a <= maxAccuracyM;
    if (!sure(p.accuracyM) || !sure(prev.accuracyM)) return null;
    const v = kmh(metresBetween(prev.lat, prev.lng, p.lat, p.lng) / seconds);
    return v <= IMPOSSIBLE_KMH ? v : null;
  });
}

/** What one hop was, from the motion sensor checked against the speed. */
export function hopMode(activity: string | null | undefined, speedKmh: number | null): "vehicle" | "foot" | "still" {
  if (speedKmh !== null && speedKmh >= VEHICLE_KMH) return "vehicle";
  if (activity === "in_vehicle" || activity === "on_bicycle") return "vehicle";
  if (activity === "walking" || activity === "running") return "foot";
  if (activity === "still") return speedKmh !== null && speedKmh >= STILL_KMH ? "foot" : "still";
  if (speedKmh === null) return "still";
  return speedKmh >= STILL_KMH ? "foot" : "still";
}

export function tripMotion(points: MotionPoint[], options: MotionOptions): TripMotion {
  const sorted = [...points].sort((a, b) => a.at.getTime() - b.at.getTime());
  const speeds = pointSpeeds(sorted, options.maxAccuracyM);

  let vehicleS = 0;
  let footS = 0;
  let stillS = 0;
  let movingMetres = 0;
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!;
    const b = sorted[i]!;
    const seconds = (b.at.getTime() - a.at.getTime()) / 1000;
    if (seconds <= 0 || seconds > MAX_HOP_SECONDS) continue;
    const mode = hopMode(b.activity, speeds[i] ?? null);
    if (mode === "vehicle") vehicleS += seconds;
    else if (mode === "foot") footS += seconds;
    else stillS += seconds;
    if (mode !== "still") movingMetres += metresBetween(a.lat, a.lng, b.lat, b.lng);
  }

  let topKmh: number | null = null;
  let topAt: Date | null = null;
  speeds.forEach((v, i) => {
    if (v !== null && (topKmh === null || v > topKmh)) {
      topKmh = v;
      topAt = sorted[i]!.at;
    }
  });

  const movingS = vehicleS + footS;
  const mode: TripMode = vehicleS > 0 && vehicleS >= footS ? "vehicle" : footS > 0 ? "foot" : "unknown";

  return {
    mode,
    vehicleMinutes: vehicleS / 60,
    footMinutes: footS / 60,
    stillMinutes: stillS / 60,
    avgKmh: movingS >= 30 ? kmh(movingMetres / movingS) : null,
    topKmh,
    topAt,
    speeding: speedingSpells(sorted, speeds, options),
    speeds: sorted.map((p, i) => ({ at: p.at, kmh: speeds[i] ?? null })),
  };
}

/** The stretches over the limit long enough to count — see the header. */
export function speedingSpells(
  points: MotionPoint[],
  speeds: (number | null)[],
  options: Pick<MotionOptions, "speedLimitKmh" | "speedingMinSeconds">,
): SpeedingSpell[] {
  const runs: { from: number; to: number }[] = [];
  for (let i = 0; i < points.length; i++) {
    const v = speeds[i];
    if (v === null || v === undefined || v <= options.speedLimitKmh) continue;
    const last = runs[runs.length - 1];
    if (last && (points[i]!.at.getTime() - points[last.to]!.at.getTime()) / 1000 <= SPELL_JOIN_SECONDS) {
      last.to = i;
    } else {
      runs.push({ from: i, to: i });
    }
  }

  return runs.flatMap(({ from, to }) => {
    const seconds = (points[to]!.at.getTime() - points[from]!.at.getTime()) / 1000;
    if (seconds < options.speedingMinSeconds) return [];
    let top = from;
    let sum = 0;
    let n = 0;
    for (let i = from; i <= to; i++) {
      const v = speeds[i];
      if (v === null || v === undefined) continue;
      sum += v;
      n += 1;
      if (v > (speeds[top] ?? -1)) top = i;
    }
    return [
      {
        startAt: points[from]!.at,
        endAt: points[to]!.at,
        seconds,
        topKmh: speeds[top] ?? 0,
        avgKmh: n ? sum / n : 0,
        lat: points[top]!.lat,
        lng: points[top]!.lng,
      },
    ];
  });
}

export type OlaComparison = {
  expectedSeconds: number;
  expectedMetres: number;
  extraSeconds: number;
  extraMetres: number;
  /** Long enough over Ola's time, by both measures, to be worth a manager's question. */
  slower: boolean;
};

/**
 * A trip against Ola's own time for the same two ends.
 *
 * BOTH thresholds must hold — minutes and per cent — so a 5-minute ride that
 * took 9 is not a finding and neither is a 3-hour drive 15 minutes behind. Ola
 * answers its fastest route at that hour: a yardstick, never proof of a detour,
 * and the screen says so in words.
 */
export function compareToOla(
  actual: { seconds: number; metres: number },
  expected: { seconds: number; metres: number },
  options: { minMinutes: number; percent: number },
): OlaComparison {
  const extraSeconds = actual.seconds - expected.seconds;
  return {
    expectedSeconds: expected.seconds,
    expectedMetres: expected.metres,
    extraSeconds,
    extraMetres: actual.metres - expected.metres,
    slower:
      expected.seconds > 0 &&
      extraSeconds >= options.minMinutes * 60 &&
      extraSeconds >= (expected.seconds * options.percent) / 100,
  };
}

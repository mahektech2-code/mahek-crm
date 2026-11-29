import { metresBetween } from "../geo";

/* ---------------------------------------------------------------------------
 * HOME TIME: how much of a punched-in day was spent at home.
 *
 * Salesmen were punching in at home and sitting there for an hour or two
 * before setting off, and leaving the day open after getting home in the
 * evening. The trail already records a reading every few seconds between the
 * punch-in and the punch-out; this reads it against the salesman's APPROVED
 * home pin and says, for each punched-in stretch:
 *
 *   - how long he was at home before he LEFT (the start stretch),
 *   - how long he was at home after he got BACK, before the stretch ended
 *     (the end stretch),
 *   - whether an open stretch has been at home long enough to be treated as
 *     closed at the minute he got back,
 *   - how far from home the day reached, and for how long it was past the
 *     near-home distance.
 *
 * WHAT A READING PROVES. A reading counts as HOME only when it lands inside the
 * home circle, and as AWAY only when it is outside it even after its own
 * stated accuracy is taken off. A reading with no accuracy, or one wider than
 * `maxAccuracyM`, proves nothing and is ignored — a phone inside a concrete
 * building can report a fix two hundred metres out, and that must never read
 * as leaving. Leaving needs `leaveConfirm` AWAY readings in a row; the time he
 * left is the first of them.
 *
 * SILENCE PROVES NOTHING EITHER. Two readings further apart than `maxGapMs` say
 * nothing about the time between them, so that time is counted as neither home
 * nor work: it is returned as `gapMs` for a manager to see, and it never
 * stretches a stay at home across it. That is the conservative direction for
 * the salesman — a deduction is only ever made for time the trail can show he
 * was at home.
 *
 * THE GRACE is taken off each stretch rather than being a cliff: sixteen
 * minutes at home with a fifteen-minute grace costs one minute, not sixteen.
 * A stretch that never left home at all gets one grace, not two.
 *
 * TIME. Every instant here is on ONE clock. The sessions and the readings are
 * both stamped by the phone, so they agree with each other whatever the
 * phone's clock says; the caller converts `nowMs` onto the phone's clock (and
 * the results back off it) using the measured clock error. See
 * `home-time-service.ts`.
 *
 * Pure: no clock, no database. docs/agents/home-time-and-field-integrity.md.
 * ------------------------------------------------------------------------- */

export type HomeFix = { at: number; lat: number; lng: number; accuracyM: number | null };

export type HomeSession = { inAt: number; outAt: number | null };

export type HomeSettings = {
  /** `mbos.attendance.homeRadiusM`. */
  radiusM: number;
  /** `mbos.attendance.homeGraceMinutes`, in ms. */
  graceMs: number;
  /** `mbos.attendance.homeAutoPunchOutMinutes`, in ms. */
  autoCloseMs: number;
  /** `mbos.attendance.homeMaxGapMinutes`, in ms. */
  maxGapMs: number;
  /** `mbos.attendance.homeLeaveConfirmFixes`. */
  leaveConfirm: number;
  /** `mbos.location.gpsAccuracyThresholdM` — a reading wider than this proves nothing. */
  maxAccuracyM: number;
  /** Near-home distance in metres; 0 means do not measure it. */
  nearHomeM: number;
};

export type HomeInput = {
  sessions: readonly HomeSession[];
  /** Any order; sorted here. Readings outside every session are ignored. */
  fixes: readonly HomeFix[];
  home: { lat: number; lng: number };
  /** The present, on the same clock as the sessions and readings. */
  nowMs: number;
  settings: HomeSettings;
};

export type SessionHome = {
  inAt: number;
  /** Where this stretch was measured to: the punch-out, or now. */
  endAt: number;
  /** False where not one usable reading fell inside the stretch. */
  measured: boolean;
  /** He was at home when the stretch began (the first reading proves it). */
  startedHome: boolean;
  /** First proof he left. Null where he never left, or began away. */
  leftAt: number | null;
  /** He came home and stayed until the stretch ended (or until now). */
  backAt: number | null;
  /** An open stretch the trail shows ended at home: read it as closed here. */
  closedAt: number | null;
  /** Proven time at home at the start, before the grace. */
  startMs: number;
  /** Proven time at home at the end, before the grace. */
  endMs: number;
  /** What comes off the hours for this stretch. */
  deductMs: number;
  /** Time inside the stretch the trail cannot account for. */
  gapMs: number;
};

export type HomeResult = {
  sessions: SessionHome[];
  /** False where no stretch had a single usable reading. */
  measured: boolean;
  /** The FIRST stretch's leaving, the morning one a manager asks about. */
  leftAt: number | null;
  /** The LAST stretch's return home. */
  backAt: number | null;
  /** The last stretch, open and treated as closed at home. */
  closedAt: number | null;
  startMs: number;
  endMs: number;
  deductMs: number;
  gapMs: number;
  /** Furthest any reading proves he was from home, accuracy taken off. */
  furthestM: number;
  /** Time between consecutive readings both proven past the near-home distance. */
  beyondNearMs: number;
};

type Place = "home" | "away";
type Known = { at: number; place: Place; awayM: number };

/** What one reading proves, or null where it proves nothing. */
export function placeOf(
  fix: HomeFix,
  home: { lat: number; lng: number },
  s: Pick<HomeSettings, "radiusM" | "maxAccuracyM">,
): { place: Place | null; awayM: number } | null {
  if (fix.accuracyM == null || !Number.isFinite(fix.accuracyM) || fix.accuracyM < 0) return null;
  if (fix.accuracyM > s.maxAccuracyM) return null;
  if (!Number.isFinite(fix.lat) || !Number.isFinite(fix.lng)) return null;
  const d = metresBetween(home.lat, home.lng, fix.lat, fix.lng);
  /* The nearest he could really be, given what the reading admits about itself. */
  const awayM = Math.max(0, d - fix.accuracyM);
  if (d <= s.radiusM) return { place: "home", awayM };
  if (awayM > s.radiusM) return { place: "away", awayM };
  /* Straddles the circle: it cannot say which side he is on. */
  return { place: null, awayM };
}

export function homeTime(input: HomeInput): HomeResult {
  const s = input.settings;
  const sorted = [...input.fixes].sort((a, b) => a.at - b.at);
  const sessions = [...input.sessions]
    .filter((x) => Number.isFinite(x.inAt))
    .sort((a, b) => a.inAt - b.inAt);

  let furthestM = 0;
  let beyondNearMs = 0;
  const out: SessionHome[] = [];

  for (const session of sessions) {
    const endAt = session.outAt ?? input.nowMs;
    if (!(endAt > session.inAt)) {
      out.push(emptySession(session.inAt, Math.max(endAt, session.inAt), false));
      continue;
    }

    const within = sorted.filter((f) => f.at >= session.inAt && f.at <= endAt);
    const known: Known[] = [];
    let previousForDistance: { at: number; awayM: number } | null = null;
    for (const fix of within) {
      const reading = placeOf(fix, input.home, s);
      if (!reading) continue;
      furthestM = Math.max(furthestM, reading.awayM);
      if (s.nearHomeM > 0) {
        if (
          previousForDistance &&
          previousForDistance.awayM > s.nearHomeM &&
          reading.awayM > s.nearHomeM &&
          fix.at - previousForDistance.at <= s.maxGapMs
        ) {
          beyondNearMs += fix.at - previousForDistance.at;
        }
        previousForDistance = { at: fix.at, awayM: reading.awayM };
      }
      if (reading.place) known.push({ at: fix.at, place: reading.place, awayM: reading.awayM });
    }

    out.push(measureSession(session, endAt, known, s));
  }

  const measuredSessions = out.filter((x) => x.measured);
  const first = measuredSessions[0] ?? null;
  const last = measuredSessions[measuredSessions.length - 1] ?? null;
  const lastSession = out[out.length - 1] ?? null;

  return {
    sessions: out,
    measured: measuredSessions.length > 0,
    leftAt: first?.leftAt ?? null,
    backAt: last?.backAt ?? null,
    closedAt: lastSession?.closedAt ?? null,
    startMs: sum(out, (x) => x.startMs),
    endMs: sum(out, (x) => x.endMs),
    deductMs: sum(out, (x) => x.deductMs),
    gapMs: sum(out, (x) => x.gapMs),
    furthestM: Math.round(furthestM),
    beyondNearMs,
  };
}

function measureSession(
  session: HomeSession,
  endAt: number,
  known: Known[],
  s: HomeSettings,
): SessionHome {
  const open = session.outAt == null;
  if (known.length === 0) {
    /* Not one reading proves anything: the whole stretch is unaccounted. */
    return { ...emptySession(session.inAt, endAt, false), gapMs: endAt - session.inAt };
  }

  let gapMs = 0;
  const first = known[0];
  const startedHome = first.place === "home";

  /* The first AWAY reading followed by enough AWAY readings to believe it. A
     run cut short by the end of the trail still counts if every reading left
     in it is away — a man who left and whose phone then died has left. */
  const need = Math.max(1, Math.floor(s.leaveConfirm));
  let leaveIndex = -1;
  for (let i = 0; i < known.length; i++) {
    if (known[i].place !== "away") continue;
    const run = known.slice(i, i + need);
    if (run.every((k) => k.place === "away")) {
      leaveIndex = i;
      break;
    }
  }

  /* ---- the start stretch: from the punch-in to the first proof of leaving */
  let startMs = 0;
  let leftAt: number | null = null;
  if (startedHome) {
    /* The punch-in itself is the opening point only where the first reading
       came soon enough after it to vouch for it. */
    const lead = first.at - session.inAt;
    if (lead <= s.maxGapMs) startMs += lead;
    else gapMs += lead;

    const stop = leaveIndex === -1 ? known.length - 1 : leaveIndex;
    for (let i = 1; i <= stop; i++) {
      const step = known[i].at - known[i - 1].at;
      /* A HOME reading after an AWAY one that never became a confirmed leave
         is still home time; the stray away reading is drift. */
      if (step <= s.maxGapMs) startMs += step;
      else gapMs += step;
    }
    if (leaveIndex !== -1) leftAt = known[leaveIndex].at;
  }

  /* Never left: the whole stretch is the start stretch, plus the tail to the
     end, and it gets ONE grace. */
  if (startedHome && leaveIndex === -1) {
    const tail = endAt - known[known.length - 1].at;
    if (tail <= s.maxGapMs) startMs += tail;
    else gapMs += tail;

    /* NOT closed, however long. The automatic close is for a man who came
       BACK; one who has not yet set off may be about to, and closing his day
       under him would cost the whole afternoon. The deduction already takes
       every minute past the grace. */
    void open;
    return {
      inAt: session.inAt,
      endAt,
      measured: true,
      startedHome: true,
      leftAt: null,
      backAt: null,
      closedAt: null,
      startMs,
      endMs: 0,
      deductMs: Math.max(0, startMs - s.graceMs),
      gapMs,
    };
  }

  /* ---- the end stretch: from the last return home to the end */
  let lastAway = -1;
  for (let i = known.length - 1; i >= 0; i--) {
    if (known[i].place === "away") {
      lastAway = i;
      break;
    }
  }
  /* He only came BACK if he had left: a man who began away and is now at home
     (punched in at a customer, then went home) came back as well. */
  const leftOrBeganAway = leftAt != null || !startedHome;
  let backAt: number | null = null;
  let endMs = 0;
  let closedAt: number | null = null;

  if (leftOrBeganAway && lastAway !== -1 && lastAway < known.length - 1) {
    backAt = known[lastAway + 1].at;
    for (let i = lastAway + 2; i < known.length; i++) {
      const step = known[i].at - known[i - 1].at;
      if (step <= s.maxGapMs) endMs += step;
      else gapMs += step;
    }
    const tail = endAt - known[known.length - 1].at;

    if (open && endAt - backAt >= s.autoCloseMs) {
      /* Home for the auto-close time and still punched in: the counted day
         ends at the minute he got back, so nothing after it is deducted —
         it is simply not part of the day. */
      closedAt = backAt;
      endMs = 0;
    } else if (tail <= s.maxGapMs) {
      endMs += tail;
    } else {
      gapMs += tail;
    }
  }

  /* Silence while away is reported too: it is the same unaccounted time. */
  const awayFrom = leftAt ?? (startedHome ? null : session.inAt);
  if (awayFrom != null) {
    const awayTo = backAt ?? endAt;
    const between = known.filter((k) => k.at >= awayFrom && k.at <= awayTo);
    for (let i = 1; i < between.length; i++) {
      const step = between[i].at - between[i - 1].at;
      if (step > s.maxGapMs) gapMs += step;
    }
    if (backAt == null && between.length) {
      const tail = endAt - between[between.length - 1].at;
      if (tail > s.maxGapMs) gapMs += tail;
    }
    if (!startedHome && known[0].at - session.inAt > s.maxGapMs) gapMs += known[0].at - session.inAt;
  }

  return {
    inAt: session.inAt,
    endAt,
    measured: true,
    startedHome,
    leftAt,
    backAt,
    closedAt,
    startMs,
    endMs,
    deductMs: Math.max(0, startMs - s.graceMs) + Math.max(0, endMs - s.graceMs),
    gapMs,
  };
}

function emptySession(inAt: number, endAt: number, measured: boolean): SessionHome {
  return {
    inAt,
    endAt,
    measured,
    startedHome: false,
    leftAt: null,
    backAt: null,
    closedAt: null,
    startMs: 0,
    endMs: 0,
    deductMs: 0,
    gapMs: 0,
  };
}

function sum<T>(xs: readonly T[], f: (x: T) => number): number {
  return xs.reduce((n, x) => n + f(x), 0);
}

/* ---------------------------------------------------------------------------
 * STAYED NEAR HOME — the second half of the rule.
 *
 * Leaving the 150 m circle is not the same as going to work: a man can ride
 * round his own neighbourhood all day. So a measured day must also reach the
 * near-home distance, and stay past it for a minimum time in total. It FLAGS
 * and never deducts — a manager decides — and two things excuse it:
 *
 *   - the PERSON: a per-salesman distance of 0, set on the Home pins screen
 *     for somebody whose beat really is his own neighbourhood;
 *   - the BEAT: on a day whose planned shops mostly sit inside the circle, he
 *     was doing exactly what he was sent to do.
 * ------------------------------------------------------------------------- */

export type NearHomeVerdict = "went_out" | "stayed_near" | "exempt_beat" | "exempt_person";

export function nearHomeVerdict(f: {
  measured: boolean;
  /** Effective distance in metres for this person; 0 is switched off for him. */
  nearHomeM: number;
  furthestM: number;
  beyondNearMs: number;
  minBeyondMs: number;
  /** Planned stops (with a pin) that day, and how many sit inside the circle. */
  plannedStops: number;
  plannedStopsNear: number;
  /** `mbos.attendance.nearHomeBeatShare`. */
  beatShare: number;
}): NearHomeVerdict | null {
  if (!f.measured) return null;
  if (f.nearHomeM <= 0) return "exempt_person";
  if (f.furthestM >= f.nearHomeM && f.beyondNearMs >= f.minBeyondMs) return "went_out";
  if (f.plannedStops > 0 && f.plannedStopsNear / f.plannedStops >= f.beatShare) return "exempt_beat";
  return "stayed_near";
}

/**
 * What the readings say beyond where he was: how many were marked FAKE by
 * the phone (and when the first was), and how long, between consecutive
 * readings no further apart than the gap limit, he was still or in a vehicle
 * by Activity Recognition. Pure over the list. Null where the phone never
 * said — an old build, or the permission refused — never zero.
 */
export function readingFacts(
  fixes: readonly { at: number; mocked: boolean | null; activity: string | null }[],
  maxGapMs: number,
): { mockFixes: number | null; mockAt: number | null; stillMs: number | null; vehicleMs: number | null } {
  const saidMock = fixes.some((f) => f.mocked != null);
  const mocks = fixes.filter((f) => f.mocked === true);
  const saidActivity = fixes.some((f) => f.activity != null);
  let still = 0;
  let vehicle = 0;
  for (let i = 1; i < fixes.length; i++) {
    const step = fixes[i].at - fixes[i - 1].at;
    if (step > maxGapMs) continue;
    if (fixes[i - 1].activity === "still") still += step;
    if (fixes[i - 1].activity === "in_vehicle" || fixes[i - 1].activity === "on_bicycle") vehicle += step;
  }
  return {
    mockFixes: saidMock ? mocks.length : null,
    mockAt: mocks.length ? Math.min(...mocks.map((m) => m.at)) : null,
    stillMs: saidActivity ? still : null,
    vehicleMs: saidActivity ? vehicle : null,
  };
}

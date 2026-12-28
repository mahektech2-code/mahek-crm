/* ---------------------------------------------------------------------------
 * Attendance rules (spec §6), PURE: the figures a day carries and the check-in
 * decision. Configuration and the clock come in as arguments.
 * ------------------------------------------------------------------------- */

import { hhmm, tmin } from "../time";

export type AttendanceCfg = {
  graceMinutes: number;
  fullDayPercent: number;
  qrGraceMinutes: number;
  qrFullDayPercent: number;
  /**
   * THE HOURS RULE (Nov 2026): minutes worked to be Present and to be a Half
   * day. When given — and the attendance service always gives them — a day is
   * judged on hours, the MBOS handset's rule, and the percentage above is not
   * read. A row can carry its own weekday's numbers, stamped at punch-in.
   */
  presentMin?: number;
  halfMin?: number;
};

export type AttendanceDay = {
  date: string;
  checkIn: string;
  checkOut: string | null;
  stoppageMin: number;
  officialIn: string | null;
  officialOut: string | null;
  targetMin: number | null;
  method: string;
  /** Stamped at punch-in from the weekday's timing; null = the settings. */
  presentMin?: number | null;
  halfMin?: number | null;
  /** week_off · holiday · leave: a day off somebody worked anyway. */
  offDay?: string | null;
  /** Grace time HR allowed, counted with the worked time for the verdict only. */
  graceMin?: number | null;
};

export type DayFigures = {
  /** Check-out − check-in, or null until checked out. */
  durationMin: number | null;
  /** Duration − unplanned stoppage (the source's Total Today Working Hour). */
  workedMin: number | null;
  /** Minutes after the official in-time (negative = early); null without a timing. */
  lateMin: number | null;
  /** (official in + grace) − check in: negative means late beyond the grace. */
  lateOrEarlyMin: number | null;
  lateBeyondGrace: boolean;
  lateTxt: string;
  /** Worked ÷ target, a whole percent. */
  pct: number | null;
  /**
   * Full Day / Half Day once checked out; "" before. On the hours rule a day
   * below the half-day hours is "Absent", and a day off worked anyway is
   * "Extra" — counted by no payroll figure.
   */
  workDay: "" | "Full Day" | "Half Day" | "Absent" | "Extra";
  /** Working (checked in, not yet out) / Present / No check-out. */
  current: "Working" | "Present" | "No check-out";
  /** Target − duration. */
  differenceMin: number | null;
};

/** "0:12:00", the source's duration spelling. */
export function hms(min: number): string {
  const a = Math.abs(Math.round(min));
  return `${Math.floor(a / 60)}:${String(a % 60).padStart(2, "0")}:00`;
}

/** The hours rule itself, on the minutes counted for the day (worked + grace). */
export function verdictOn(countedMin: number, presentMin: number, halfMin: number): "Full Day" | "Half Day" | "Absent" {
  return countedMin >= presentMin ? "Full Day" : countedMin >= halfMin ? "Half Day" : "Absent";
}

export function dayFigures(r: AttendanceDay, cfg: AttendanceCfg, today: string): DayFigures {
  const qr = r.method === "qr";
  const inM = tmin(r.checkIn);
  const outM = tmin(r.checkOut);
  const offIn = tmin(r.officialIn);
  const durationMin = inM != null && outM != null ? outM - inM : null;
  const workedMin = durationMin == null ? null : durationMin - (r.stoppageMin || 0);
  /* NO LATE, NO GRACE (Nov 2026). People punch in whenever they choose: a
     day is never marked late, and nothing downstream (the monthly report,
     performance, the payroll late-mark deduction) has a lateness to count.
     The fields stay, always empty, so every reader keeps working; the office
     start time is still shown where "Late 12 min" used to be. */
  const lateMin = null;
  const lateOrEarlyMin = null;
  const lateBeyondGrace = false;
  const target = r.targetMin ?? null;
  const pct = workedMin != null && target ? Math.round((workedMin * 100) / target) : null;
  /* Grace counts towards the verdict only: the hours worked, the percentage
     and the difference stay what the punches say. */
  const graceMin = r.graceMin ?? 0;
  const countedMin = workedMin == null ? null : workedMin + graceMin;
  const countedPct = countedMin != null && target ? Math.round((countedMin * 100) / target) : null;
  let workDay: DayFigures["workDay"] = "";
  const presentMin = r.presentMin ?? cfg.presentMin ?? null;
  const halfMin = r.halfMin ?? cfg.halfMin ?? null;
  if (workedMin != null && r.offDay) {
    workDay = "Extra";
  } else if (workedMin != null && presentMin != null) {
    workDay = verdictOn(workedMin + graceMin, presentMin, halfMin ?? 0);
  } else if (workedMin != null) {
    const full = qr ? (countedPct ?? 0) > cfg.qrFullDayPercent : (countedPct ?? 0) >= cfg.fullDayPercent;
    workDay = target ? (full ? "Full Day" : "Half Day") : "Full Day";
  }
  const current = r.checkOut ? "Present" : r.date === today ? "Working" : "No check-out";
  return {
    durationMin,
    workedMin,
    lateMin,
    lateOrEarlyMin,
    lateBeyondGrace,
    lateTxt: offIn != null ? `Office from ${hhmm(offIn)}` : "",
    pct,
    workDay,
    current,
    differenceMin: target != null && durationMin != null ? target - durationMin : null,
  };
}

/** "40 minutes", "1 hour 5 minutes" — a duration the way a sentence says it. */
function minutesWords(min: number): string {
  const a = Math.abs(Math.round(min));
  const h = Math.floor(a / 60);
  const m = a % 60;
  const part = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  return h ? (m ? `${part(h, "hour")} ${part(m, "minute")}` : part(h, "hour")) : part(m, "minute");
}

/**
 * The short remark on a day's timing (spec §6.1): how far inside or past the
 * grace period the check-in was. The source's motivational line is kept as a
 * feature, said plainly.
 */
export function timeRemark(f: DayFigures, name: string, method = "geo"): string {
  if (f.lateOrEarlyMin == null) return "";
  const d = minutesWords(f.lateOrEarlyMin);
  const who = name.trim().split(/\s+/)[0] ?? "";
  const to = who ? `, ${who}` : "";
  if (method === "qr") return f.lateBeyondGrace ? `${d} late today${to}.` : `On time, ${d} early — well done${to}.`;
  return f.lateBeyondGrace ? `${d} past the grace period today${to}.` : `On time, with ${d} to spare — well done${to}.`;
}

/* ------------------------------------------------------------ check-in */

export type CheckInInput = {
  alreadyToday: boolean;
  /** Null when the browser gave no position. */
  distanceM: number | null;
  officeHasPin: boolean;
  officeName: string;
  radiusM: number;
  /** Holds the attendance-all power (HR, admin): 9 km instead of the office radius. */
  privileged: boolean;
  privilegedRangeM: number;
  officialIn: string | null;
  now: string;
  graceMinutes: number;
  name: string;
};

export type CheckInRefusal = "already" | "denied" | "noPin" | "outside" | "late";

export type CheckInDecision = { ok: true } | { ok: false; reason: CheckInRefusal; message: string; detail: string };

/**
 * Whether a check-in stands (spec §6.2). The order matters: a second check-in
 * is refused before anything is measured, and a late arrival only after the
 * person is shown to be at the office.
 */
/**
 * Whether a punch-in stands. NOTHING BUT "ALREADY IN" REFUSES (Nov 2026).
 * Location is not a gate: a desktop has no GPS and the browser guesses from
 * the network, kilometres out, so a geofence refused people sitting in the
 * office. Lateness is not a gate either: with the workday lock on, refusing a
 * late punch-in locked that person out of every app for the day, and the
 * owner's rule is that people may punch in at any time. How late they were is
 * still worked out and shown on the day (`dayFigures`), never refused.
 */
export function decideCheckIn(x: CheckInInput): CheckInDecision {
  if (x.alreadyToday) return { ok: false, reason: "already", message: "You have already checked in today", detail: "Check out at the end of the day." };
  return { ok: true };
}

/** Whether a check-out stands: always, since location is not a gate. */
export function decideCheckOut(x: Omit<CheckInInput, "alreadyToday" | "officialIn" | "now" | "graceMinutes">): CheckInDecision {
  void x;
  return { ok: true };
}

/** A checked-out day's minutes from "HH:MM" pairs; null when either is missing or out is not after in. */
export function minutesBetween(a: string | null | undefined, b: string | null | undefined): number | null {
  const x = tmin(a);
  const y = tmin(b);
  return x == null || y == null || y <= x ? null : y - x;
}

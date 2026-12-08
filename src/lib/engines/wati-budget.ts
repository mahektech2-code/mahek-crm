/* ---------------------------------------------------------------------------
 * WATI'S API CALLS ARE A MONTHLY QUOTA, and these are the rules that spend it.
 *
 * The Growth plan allows a fixed number of calls a month (10,000, reset on the
 * 1st) and a few requests per ten seconds on each endpoint. In November 2026 an
 * hourly history read spent the month by the 17th, and every send after that —
 * sign-in codes included — was refused. So every call carries a PURPOSE, and a
 * purpose is either FOREGROUND (somebody is waiting on it, or a customer is:
 * sends, codes, a chat being opened) or BACKGROUND (a job filling in what it can).
 *
 *  - Foreground is never refused by us. Wati may still refuse it; that is
 *    Wati's answer to give, and refusing a code ourselves would be worse.
 *  - Background stops at its own monthly cap, and stops early once the month
 *    as a whole is past a share of the quota, so whatever is left is kept for
 *    the sends.
 *  - Each endpoint is kept under its published speed, and a 429 pauses that
 *    endpoint for as long as Wati asked.
 *
 * PURE: the clock and the counts are arguments, so it is tested without Wati
 * or a database. `services/wati-usage-service.ts` holds the state.
 * ------------------------------------------------------------------------- */

export const WATI_PURPOSES = [
  "send",
  "otp",
  "chat",
  "templates",
  "health",
  "media",
  "ticks",
  "backfill",
] as const;
export type WatiPurpose = (typeof WATI_PURPOSES)[number];

const BACKGROUND: ReadonlySet<WatiPurpose> = new Set(["ticks", "backfill"]);
export const isBackground = (p: WatiPurpose) => BACKGROUND.has(p);

export const PURPOSE_LABEL: Record<WatiPurpose, string> = {
  send: "Messages sent",
  otp: "Sign-in codes",
  chat: "Chats opened",
  templates: "Template lists",
  health: "Connection tests",
  media: "Files opened",
  ticks: "Delivery ticks",
  backfill: "Reply backfill",
};

/** The two speeds Wati publishes for what we call: history and contact reads, and sends. */
export type WatiLane = "read" | "send";
export const laneOf = (p: WatiPurpose): WatiLane => (p === "send" || p === "otp" ? "send" : "read");

export type BudgetConfig = {
  monthlyQuota: number;
  backgroundMonthlyCap: number;
  /** Background stops once the month as a whole has used this share of the quota. */
  backgroundStopPercent: number;
};

export type MonthUsage = { total: number; background: number };

export type Admission = { ok: true } | { ok: false; why: string };

/** May a call for this purpose go, given what the month has used? */
export function admit(purpose: WatiPurpose, used: MonthUsage, cfg: BudgetConfig): Admission {
  if (!isBackground(purpose)) return { ok: true };
  if (used.background >= cfg.backgroundMonthlyCap) {
    return { ok: false, why: `background reads are at this month's cap of ${cfg.backgroundMonthlyCap}` };
  }
  const stopAt = Math.floor((cfg.monthlyQuota * cfg.backgroundStopPercent) / 100);
  if (used.total >= stopAt) {
    return {
      ok: false,
      why: `the month has used ${used.total} of ${cfg.monthlyQuota} calls; the rest is kept for sending`,
    };
  }
  return { ok: true };
}

/**
 * How long to wait before the next call in a lane: zero if there is room in the
 * ten-second window and no pause is running. `recent` is the start times of the
 * lane's calls, any order; only the last window counts.
 */
export function waitBeforeCall(input: {
  now: number;
  recent: readonly number[];
  perTenSeconds: number;
  pausedUntil: number;
}): number {
  const WINDOW = 10_000;
  const pause = Math.max(0, input.pausedUntil - input.now);
  const inWindow = input.recent.filter((t) => t > input.now - WINDOW).sort((a, b) => a - b);
  const limit = Math.max(1, input.perTenSeconds);
  if (inWindow.length < limit) return pause;
  // The oldest call that has to fall out of the window before one more fits.
  const freeAt = inWindow[inWindow.length - limit]! + WINDOW;
  return Math.max(pause, freeAt - input.now);
}

/** Wati's Retry-After, in seconds or as a date; ten seconds when it gives none. */
export function pauseAfter429(retryAfter: string | null, now: number): number {
  const DEFAULT = 10_000;
  if (!retryAfter) return now + DEFAULT;
  const secs = Number(retryAfter);
  if (Number.isFinite(secs) && secs >= 0) return now + Math.min(secs, 300) * 1000;
  const at = Date.parse(retryAfter);
  if (Number.isFinite(at)) return Math.min(Math.max(at, now), now + 300_000);
  return now + DEFAULT;
}

/** "50,75,90" → [50, 75, 90]; anything unreadable is dropped. */
export function parsePercents(text: string): number[] {
  return [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0 && n <= 100),
    ),
  ].sort((a, b) => a - b);
}

/** The thresholds the month has crossed: the highest one is the alert worth sending. */
export function crossedThresholds(total: number, quota: number, percents: readonly number[]): number[] {
  if (quota <= 0) return [];
  return percents.filter((p) => total >= (quota * p) / 100);
}

/**
 * The day the quota runs out at this month's pace, or null when it will not
 * this month. `dayOfMonth` counts today as a day used.
 */
export function runOutDay(input: {
  total: number;
  quota: number;
  dayOfMonth: number;
  daysInMonth: number;
}): number | null {
  if (input.total >= input.quota) return input.dayOfMonth;
  if (input.total <= 0 || input.dayOfMonth <= 0) return null;
  const perDay = input.total / input.dayOfMonth;
  const day = Math.ceil(input.quota / perDay);
  return day <= input.daysInMonth ? day : null;
}

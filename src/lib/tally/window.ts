/* ---------------------------------------------------------------------------
 * WHEN TALLY IS READ. Pure: minutes and settings in, a yes or no out.
 *
 * The office PCs are on from about 10am to 5:30pm India time, so the
 * half-hourly cycle reads Tally only inside `tally.readFrom`–`tally.readUntil`.
 * Outside it nothing is asked and nothing is recorded: forty-odd "PCs off"
 * rows a night say nothing anybody needs. Read Tally now is not held to it.
 * See docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

/** "10:00", "9:30", "17:30" -> minutes since midnight; anything else -> null. */
export function parseClock(raw: string): number | null {
  const m = /^\s*(\d{1,2})[:.](\d{2})\s*$/.exec(raw);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export type ReadWindow = { from: number; until: number } | null;

/**
 * The window, or null when the settings do not make one (blank, unreadable,
 * or ending before it starts). No window means read every time: a mistyped
 * setting must never stop Tally being read without anybody noticing.
 */
export function readWindow(from: string, until: string): ReadWindow {
  const f = parseClock(from);
  const u = parseClock(until);
  if (f === null || u === null || u <= f) return null;
  return { from: f, until: u };
}

/** Is this minute of the India day inside the window? Both ends included. */
export function insideWindow(minuteOfDay: number, window: ReadWindow): boolean {
  if (!window) return true;
  return minuteOfDay >= window.from && minuteOfDay <= window.until;
}

export function clockText(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

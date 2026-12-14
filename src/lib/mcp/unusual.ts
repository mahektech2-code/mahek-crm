/* ---------------------------------------------------------------------------
 * WHAT COUNTS AS UNUSUAL AI-ASSISTANT USE — pure, so the thresholds are
 * pinned by a test. The hourly watch (`watch.ts`) reads the figures and tells
 * the platform admins once a day per person and kind.
 * ------------------------------------------------------------------------- */

export type PersonUse = {
  userId: string;
  person: string;
  /** Rows read today. */
  rowsToday: number;
  /** Their average rows a day over the previous 14 days that had any use. */
  rowsUsual: number;
  /** Refusals in the last hour — access, budgets, blocks. */
  refusedHour: number;
  /** Different customers opened one at a time in the last hour. */
  customersHour: number;
  /** Different addresses their connections came from in the last day. */
  ipsDay: number;
};

export type Unusual = { userId: string; person: string; kind: "volume" | "probing" | "sweep" | "places"; what: string };

export const UNUSUAL = {
  /** Today's rows as a multiple of their usual day, and the floor below which it is not worth a word. */
  volumeTimes: 5,
  volumeFloor: 500,
  refusedHour: 10,
  customersHour: 40,
  ipsDay: 4,
} as const;

export function detectUnusual(people: readonly PersonUse[], t = UNUSUAL): Unusual[] {
  const out: Unusual[] = [];
  for (const p of people) {
    if (p.rowsToday >= t.volumeFloor && p.rowsToday >= t.volumeTimes * Math.max(p.rowsUsual, 1)) {
      out.push({
        userId: p.userId,
        person: p.person,
        kind: "volume",
        what: p.rowsUsual > 0 ? `read ${p.rowsToday} rows today against a usual ${Math.round(p.rowsUsual)}` : `read ${p.rowsToday} rows today, on a first day of use`,
      });
    }
    if (p.refusedHour >= t.refusedHour) {
      out.push({ userId: p.userId, person: p.person, kind: "probing", what: `was refused ${p.refusedHour} times in the last hour — asking for what their access does not include` });
    }
    if (p.customersHour >= t.customersHour) {
      out.push({ userId: p.userId, person: p.person, kind: "sweep", what: `opened ${p.customersHour} different customers one by one in the last hour` });
    }
    if (p.ipsDay >= t.ipsDay) {
      out.push({ userId: p.userId, person: p.person, kind: "places", what: `was used from ${p.ipsDay} different internet addresses today` });
    }
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * GRACE TIME (Dec 2026): HR may allow extra time on one day — the office
 * closed early, the power failed — and it is counted with the time worked
 * when the day is judged. The punches and the worked hours are never changed.
 * PURE and client-safe: the dialog's preview and the server use one rule.
 * ------------------------------------------------------------------------- */

import { verdictOn } from "./engines/attendance";

/** A day as the preview needs it. */
export type GraceDay = {
  workedMin: number;
  /** Grace already on the day, which what is typed replaces. */
  graceMin: number;
  presentMin: number;
  halfMin: number;
};

/** What the Grace time dialog draws under its fields: the days it is about to change. */
export type GracePreview = { kind: "grace"; days: Record<string, GraceDay>; ids: string[] };

/** "45m", "2h", "2h 30m". */
export function graceSpan(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

/** The hours and minutes typed, as minutes. Null where either is not a whole number, or both are empty. */
export function typedMinutes(hours: string | undefined, mins: string | undefined): number | null {
  const n = (v: string | undefined) => (v?.trim() ? Number(v) : 0);
  const h = n(hours);
  const m = n(mins);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || m < 0) return null;
  return h * 60 + m;
}

export const verdictWith = (d: GraceDay, graceMin: number) => verdictOn(d.workedMin + graceMin, d.presentMin, d.halfMin);

/** The lines under the fields, for one day or many. Empty until a time is typed. */
export function gracePreviewLines(p: GracePreview, minutes: number | null): string[] {
  const days = p.ids.map((id) => p.days[id]).filter((d): d is GraceDay => !!d);
  if (!days.length || !minutes) return [];
  if (days.length === 1) {
    const d = days[0];
    return [
      `${verdictWith(d, d.graceMin)} → ${verdictWith(d, minutes)}`,
      `Worked ${graceSpan(d.workedMin)} + grace ${graceSpan(minutes)} = counted ${graceSpan(d.workedMin + minutes)}`,
    ];
  }
  const changed = days.filter((d) => verdictWith(d, d.graceMin) !== verdictWith(d, minutes)).length;
  const full = days.filter((d) => verdictWith(d, minutes) === "Full Day").length;
  const half = days.filter((d) => verdictWith(d, minutes) === "Half Day").length;
  return [`${changed} of ${days.length} days change`, `After this: ${full} Full Day, ${half} Half Day, ${days.length - full - half} Absent`];
}

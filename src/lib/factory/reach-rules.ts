/* ---------------------------------------------------------------------------
 * REACHED TRANSPORTER, THE RULE — shared by the phone and the server.
 *
 * A loader standing at a transporter's godown marks the bills that went there
 * as reached. The phone's position is compared with the transporter's godown
 * pins: inside the radius of one of them is "you are there"; further than
 * that from every one is "you are not there yet"; no pin anywhere is "this
 * spot becomes the pin". A position less sure than the limit is not compared
 * at all — "120 m away, give or take 400" proves nothing.
 *
 * The phone judges first so the loader sees the answer at once; the server
 * judges again with the same function and its own copy of the pins and the
 * settings, so a phone holding a stale list, or lying, changes nothing.
 *
 * Pure: no I/O, no clock. The phone imports this file (native-imports.test.ts).
 * ------------------------------------------------------------------------- */

export type GeoFix = { lat: number; lng: number; accuracyM: number };
export type ReachPin = { id: string; label: string; lat: number; lng: number };
export type ReachLimits = { radiusM: number; accuracyM: number; pinAccuracyM: number };

export const REACH_DEFAULTS: ReachLimits = { radiusM: 500, accuracyM: 100, pinAccuracyM: 50 };

export type ReachJudgement =
  /** The position is not sure enough to compare with anything yet. */
  | { kind: "weak"; accuracyM: number; needM: number }
  /** No godown of this transporter carries a pin: this spot can become one. */
  | { kind: "noPin" }
  /** Within the radius of `pin`, the nearest. */
  | { kind: "inside"; pin: ReachPin; distanceM: number }
  /** Further than the radius from every pin; `pin` is the nearest. */
  | { kind: "outside"; pin: ReachPin; distanceM: number };

const R = 6_371_008.8;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle metres between two points. Good to well under a metre at a godown's scale. */
export function metresBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A latitude and longitude that can be a place on Earth, and an accuracy that is a distance. Null island (0, 0) is a phone that has not read anything. */
export function validFix(f: unknown): f is GeoFix {
  const x = f as GeoFix | null;
  return (
    !!x &&
    Number.isFinite(x.lat) &&
    Number.isFinite(x.lng) &&
    Number.isFinite(x.accuracyM) &&
    Math.abs(x.lat) <= 90 &&
    Math.abs(x.lng) <= 180 &&
    !(x.lat === 0 && x.lng === 0) &&
    x.accuracyM >= 0
  );
}

/** The settings, each kept inside a range that still means something. */
export function reachLimits(raw: Partial<Record<keyof ReachLimits, unknown>>): ReachLimits {
  const num = (v: unknown, d: number, lo: number, hi: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, n)) : d;
  };
  return {
    radiusM: num(raw.radiusM, REACH_DEFAULTS.radiusM, 50, 5000),
    accuracyM: num(raw.accuracyM, REACH_DEFAULTS.accuracyM, 10, 1000),
    pinAccuracyM: num(raw.pinAccuracyM, REACH_DEFAULTS.pinAccuracyM, 5, 500),
  };
}

/** Is the phone at one of these godowns? */
export function judgeReach(pins: ReachPin[], fix: GeoFix, limits: ReachLimits): ReachJudgement {
  const usable = pins.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
  if (!usable.length) return fix.accuracyM > limits.pinAccuracyM ? { kind: "weak", accuracyM: fix.accuracyM, needM: limits.pinAccuracyM } : { kind: "noPin" };
  if (fix.accuracyM > limits.accuracyM) return { kind: "weak", accuracyM: fix.accuracyM, needM: limits.accuracyM };
  let best = usable[0];
  let bestM = metresBetween(fix, best);
  for (const p of usable.slice(1)) {
    const m = metresBetween(fix, p);
    if (m < bestM) {
      best = p;
      bestM = m;
    }
  }
  const distanceM = Math.round(bestM);
  return distanceM <= limits.radiusM ? { kind: "inside", pin: best, distanceM } : { kind: "outside", pin: best, distanceM };
}

/** May this position become a godown's pin? */
export function pinProblem(fix: GeoFix, limits: ReachLimits): string | null {
  if (fix.accuracyM > limits.pinAccuracyM) return `GPS is ±${Math.round(fix.accuracyM)} m. It needs to be ±${limits.pinAccuracyM} m or better to save the godown's place. Step outside, stand still and wait a few seconds.`;
  return null;
}

/** "120 m", "2.4 km". */
export function distanceWords(m: number): string {
  if (!Number.isFinite(m)) return "—";
  if (m < 1000) return `${Math.max(0, Math.round(m))} m`;
  return `${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`;
}

/**
 * The transporters nearest first — the one the loader is standing at on top,
 * even with a hundred on the list. A transporter with no pin sorts after every
 * pinned one (its distance is unknown, not zero), then by how many bills wait.
 */
export function nearestFirst<T extends { bills: unknown[]; name: string }>(groups: T[], at: { lat: number; lng: number } | null, pinsOf: (g: T) => ReachPin[]): (T & { distanceM: number | null })[] {
  const withD = groups.map((g) => {
    const ds = at ? pinsOf(g).map((p) => metresBetween(at, p)) : [];
    return { ...g, distanceM: ds.length ? Math.round(Math.min(...ds)) : null };
  });
  return withD.sort((a, b) => {
    if (a.distanceM != null && b.distanceM != null) return a.distanceM - b.distanceM;
    if (a.distanceM != null) return -1;
    if (b.distanceM != null) return 1;
    return b.bills.length - a.bills.length || a.name.localeCompare(b.name);
  });
}

/** A transporter's godowns that carry a pin, as the rule reads them. */
export function pinsOfGodowns(godowns: { id: string; label: string; lat: number | null; lng: number | null }[]): ReachPin[] {
  return godowns.filter((d) => d.lat != null && d.lng != null).map((d) => ({ id: d.id, label: d.label, lat: d.lat!, lng: d.lng! }));
}

/** One transporter however it was typed: "HRL Cargo ", "hrl  cargo" and "HRL CARGO" are the same. */
export function transporterKeyOf(name: string | null | undefined): string {
  return String(name ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Does a search box's text match this transporter, one of its bills or customers? Words in any order. */
export function reachMatches(q: string, hay: string[]): boolean {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = hay.join(" ").toLowerCase();
  return words.every((w) => text.includes(w));
}

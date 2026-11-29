/**
 * MUST THIS APP BE UPDATED BEFORE IT IS USED?
 *
 * `mbos.app.minimumVersion` names the oldest app the office allows — set once
 * a build carrying something the day depends on (the home geofence, fake-GPS
 * detection) is published. Below it the app shows one full-screen "Update
 * MBOS" and nothing else.
 *
 * Compared on the NATIVE version (the APK's own "1.9.0"), never the
 * over-the-air bundle: what an update gate exists for is code only a new APK
 * carries. Leading dotted numbers only, so "1.9.0 (42)" reads as 1.9.0.
 * Anything it cannot read answers "no" — a gate that locked a phone because a
 * setting had a typo in it would be the office switching its own team off.
 *
 * Pure, so it is tested without a phone. The server's copy of the comparison
 * is `buildIsBehind` in `lib/handset-health.ts`; the two are kept to the same
 * rule by being small enough to read side by side.
 */
export function mustUpdate(installed: string | null | undefined, minimum: string | null | undefined): boolean {
  const mine = parts(installed);
  const floor = parts(minimum);
  if (!mine || !floor) return false;
  const width = Math.max(mine.length, floor.length);
  for (let i = 0; i < width; i++) {
    const a = mine[i] ?? 0;
    const b = floor[i] ?? 0;
    if (a !== b) return a < b;
  }
  return false;
}

function parts(v: string | null | undefined): number[] | null {
  const m = /^\s*v?(\d+(?:\.\d+)*)/.exec(v ?? '');
  return m ? m[1].split('.').map(Number) : null;
}

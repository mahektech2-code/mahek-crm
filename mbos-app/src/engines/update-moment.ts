import type { UpdateOffer } from './refresh';

/**
 * WHEN A NEW VERSION MAY PUT ITSELF IN FRONT OF HIM.
 *
 * Until November 2026 it never did: the Update now / Update later sheet came
 * up only from the refresh button, because Mahek had asked that nothing land
 * on a salesman mid-order (`native/refresh.ts`). That was right about the
 * moment and wrong about the result — a fix shipped as an APK reached the
 * handsets whose owner happened to press refresh, and nobody else, for weeks.
 *
 * So Mahek asked for the prompt to come by itself, on launch, recommended and
 * never forced, with "Remind me later" holding it off for at least six hours —
 * and, in the same breath, that it must never come while he is on the road.
 * This is that rule. Every condition below has to hold; any one of them failing
 * means WAIT, silently, for the next launch or resume, and the reason is
 * returned so a test (and the Sync screen) can say which one held it.
 *
 *   - There is something to offer.
 *   - He has not said "later" within the last few hours.
 *   - The office has started announcing it (a release can be uploaded at two
 *     and announced at seven), and this phone is in the share that gets it
 *     first.
 *   - He is not checked in at a shop — the shopkeeper is talking to him.
 *   - He is not on a journey: no travel leg open, and the last few minutes of
 *     fixes do not add up to a vehicle's speed.
 *   - Nothing is half done on screen (`reloadIsSafe`: Home, no sheet, no camera).
 *
 * Pure, like every engine here: the clock, the fixes and the settings are
 * arguments, so the whole of it is tested without a handset.
 */

export type Fix = { at: number; lat: number; lng: number };

export type MomentInput = {
  offer: UpdateOffer | null;
  now: number;
  /** Until when "Remind me later" holds the prompt off. Null: never said. */
  remindAt: number | null;
  /** When the office starts announcing this release. Null: already. */
  announceAt: number | null;
  /** Whether this phone is in the share of phones the release goes to first. */
  inRollout: boolean;
  atShop: boolean;
  journeyOpen: boolean;
  /** `reloadIsSafe()` — Home, nothing open, nothing half typed. */
  screenSafe: boolean;
  /** The phone's recent fixes, any order. */
  fixes: Fix[];
  /** At or above this, he is in a vehicle. */
  movingKmh: number;
};

export type MomentWait = 'nothing' | 'reminded' | 'not-yet' | 'not-in-rollout' | 'at-shop' | 'travelling' | 'moving' | 'busy';

export type Moment = { show: true } | { show: false; why: MomentWait };

/** How far back the fixes are read for speed. */
export const SPEED_WINDOW_MS = 5 * 60_000;
/** Fixes spanning less than this say nothing reliable about speed. */
const SPEED_MIN_SPAN_MS = 60_000;

function metresBetween(a: Fix, b: Fix): number {
  const R = 6_371_000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * How fast he has been going over the last few minutes, in km/h — or null when
 * the fixes cannot say (fewer than two, or bunched into under a minute).
 *
 * Measured along the fixes rather than first-to-last, so a ride round a block
 * still reads as a ride. GPS jitter adds a little distance at a standstill;
 * at the default threshold of 10 km/h that is noise far below the line.
 */
export function speedKmh(fixes: Fix[], now: number, windowMs = SPEED_WINDOW_MS): number | null {
  const recent = fixes.filter((f) => f.at <= now && now - f.at <= windowMs).sort((a, b) => a.at - b.at);
  if (recent.length < 2) return null;
  const span = recent[recent.length - 1].at - recent[0].at;
  if (span < SPEED_MIN_SPAN_MS) return null;
  let metres = 0;
  for (let i = 1; i < recent.length; i++) metres += metresBetween(recent[i - 1], recent[i]);
  return metres / 1000 / (span / 3_600_000);
}

export function updateMoment(i: MomentInput): Moment {
  if (!i.offer) return { show: false, why: 'nothing' };
  if (i.remindAt != null && i.now < i.remindAt) return { show: false, why: 'reminded' };
  if (i.announceAt != null && i.now < i.announceAt) return { show: false, why: 'not-yet' };
  if (!i.inRollout) return { show: false, why: 'not-in-rollout' };
  if (i.atShop) return { show: false, why: 'at-shop' };
  if (i.journeyOpen) return { show: false, why: 'travelling' };
  const kmh = speedKmh(i.fixes, i.now);
  if (kmh != null && kmh >= i.movingKmh) return { show: false, why: 'moving' };
  if (!i.screenSafe) return { show: false, why: 'busy' };
  return { show: true };
}

/** When a "Remind me later" pressed now lets the prompt back. Never under an hour. */
export function remindAtFrom(now: number, hours: number): number {
  const h = Number.isFinite(hours) ? Math.max(1, hours) : 6;
  return now + h * 3_600_000;
}

/**
 * Whether this person is in the first `pct` per cent of phones.
 *
 * Keyed on the user, not the phone and not the day, so the same people are
 * "first" for the whole of a rollout and raising the share only ever adds
 * people — nobody who was offered it is un-offered.
 */
export function inRollout(userId: string, pct: number): boolean {
  if (!Number.isFinite(pct) || pct >= 100) return true;
  if (pct <= 0) return false;
  let h = 2166136261;
  for (let i = 0; i < userId.length; i++) {
    h ^= userId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 100 < pct;
}

/**
 * What the office says about a release, when it is the release on offer.
 *
 * The office writes these against ONE version (`mbos.update.forVersion`), so
 * notes written for 1.20.0 are never shown beside an offer of 1.21.0, and the
 * announce time and rollout share only hold the release they were set for. An
 * over-the-air restart has no version a person sees, so it carries none.
 */
export type ReleasePlan = { notes: string[]; announceAt: number | null; rolloutPct: number };

export function releasePlan(
  offer: UpdateOffer | null,
  config: { forVersion: string; notes: string; announceAt: string; rolloutPct: number },
): ReleasePlan {
  const none: ReleasePlan = { notes: [], announceAt: null, rolloutPct: 100 };
  if (!offer || offer.kind !== 'install') return none;
  const forVersion = (config.forVersion ?? '').trim();
  if (!forVersion || forVersion !== offer.version) return none;
  const notes = String(config.notes ?? '')
    .split('\n')
    .map((l) => l.replace(/^[\s•*-]+/, '').trim())
    .filter(Boolean)
    .slice(0, 5);
  const at = Date.parse(String(config.announceAt ?? '').trim());
  return {
    notes,
    announceAt: Number.isFinite(at) ? at : null,
    rolloutPct: Number.isFinite(config.rolloutPct) ? config.rolloutPct : 100,
  };
}

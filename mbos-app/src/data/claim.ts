import { all, one } from '../db';
import { travelOnDay, type StandingClaim } from '../engines/claim-checks';
import { priceDay } from './travel';

/**
 * The handset reads behind "Claim a bill" (`app/claim.tsx`). The claim itself
 * is saved by `claimExpense` in `./requests` — the Expenses screen's own path —
 * so nothing here writes.
 */

/**
 * His own claims this handset holds, for "Not claimed before". Refused claims
 * are left out (a refused bill may honestly be claimed again, corrected), and
 * so are the office's allowances, which he never claimed.
 */
export async function standingClaims(): Promise<StandingClaim[]> {
  return all<StandingClaim>(
    `SELECT id, spentOn, amountPaise, billNumber FROM expenses
      WHERE allowance = 0 AND state <> 'Rejected'`,
  );
}

/**
 * The travel the app recorded on a day, and how far — see `travelOnDay`. The
 * kilometres are the policy engine's for that day where the phone holds a
 * policy, so the figure on this screen is the one the travel screen prices.
 */
export async function travelOn(userId: string, day: string): Promise<{ trip: boolean; km: number | null }> {
  const priced = await priceDay(userId, day);
  /* Legs are joined to the day by `expenseDayId`; a leg written before its day
     row existed carries only `day`, and is still travel on that day. */
  const loose = priced.day
    ? []
    : await all<Parameters<typeof travelOnDay>[0][number]>(
        `SELECT startedAt, endedAt, manualMetres, odometerStartKm, odometerEndKm, claimExcluded
           FROM travel_legs WHERE day = ?`,
        [day],
      );
  return travelOnDay([...priced.legs, ...loose], priced.computation?.totalMetres ?? null);
}

/**
 * The compressed copy of a queued photograph — what the media queue will
 * upload, and small enough to send up a weak link for reading. Null once it has
 * gone up and been cleared, and the caller falls back to the original.
 */
export async function queuedPhotoUri(mediaId: string): Promise<string | null> {
  const row = await one<{ localUri: string | null }>('SELECT localUri FROM media_queue WHERE id = ?', [mediaId]);
  return row?.localUri ?? null;
}

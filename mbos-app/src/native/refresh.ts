import { syncNow } from '../sync/engine';
import { checkForUpdate } from './update-check';
import { downloadUpdate, fetchUpdateInBackground } from './updates';
import { refreshVerdict, type RefreshVerdict } from '../engines/refresh';

/**
 * THE REFRESH BUTTON, wired: the three questions asked side by side.
 *
 * Side by side because none of them depends on another, and a salesman on 2G
 * waits for the slowest rather than the sum. None of them can throw — `syncNow`
 * answers why it did not run, the update checks answer `failed`/`current` — and
 * the `catch` arms below exist only so that stays true if one of them changes.
 * What to do with the answers is `engines/refresh.ts`.
 */
export async function refreshEverything(): Promise<RefreshVerdict> {
  const [sync, ota, apk] = await Promise.all([
    syncNow({ manual: true }).catch(() => ({
      ran: false,
      pushed: 0,
      accepted: 0,
      rejected: 0,
      pulled: 0,
      reason: 'Could not refresh now. Try again in a minute.',
    })),
    downloadUpdate().catch(() => 'failed' as const),
    checkForUpdate().catch(() => ({ kind: 'current' as const })),
  ]);
  return refreshVerdict({ sync, ota, apk });
}

/**
 * WITHOUT A PRESS — at launch, and on a resume after a long absence — an
 * over-the-air bundle is fetched, and nothing is put on the screen HERE.
 *
 * Whether the sheet then comes up is `native/update-moment.ts`'s question, and
 * its answer is "only at a safe moment": Mahek first asked for no automatic
 * prompt at all, because one landed mid-order, and then (November 2026) for
 * one on launch that never lands on the road, at a shop or on a half-filled
 * form. The status is returned so that check knows a bundle is waiting.
 */
export async function fetchUpdateQuietly(): Promise<'none' | 'ready' | 'applied' | 'off' | 'failed'> {
  return fetchUpdateInBackground().catch(() => 'failed' as const);
}

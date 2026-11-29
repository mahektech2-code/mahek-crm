import { getKv, setKv } from '../db';
import type { MomentWait } from '../engines/update-moment';

/**
 * WHAT THIS PHONE LAST DECIDED ABOUT THE UPDATE ON OFFER — kept on the phone,
 * and sent with every request as `x-mbos-update-state` so App releases can say
 * who has the new version, who said later (and how often), and what a phone is
 * waiting on. The server reads it in `src/lib/engines/update-standing.ts`;
 * the short keys are that file's, because this rides on every request.
 *
 * Its own module, with nothing heavier than the database under it, because
 * `sync/api.ts` reads it to build headers and `native/update-moment.ts` (which
 * imports the update check, which imports the API base) writes it — one file
 * holding both would be an import cycle through the request layer.
 */
export type UpdateState = {
  /** The version on offer, or "restart" for an over-the-air bundle. Null: nothing. */
  v: string | null;
  /** How many times he has said "Remind me later" to `v`. */
  later: number;
  /** Why the sheet was not shown at the last look. Null: it was. */
  wait: MomentWait | null;
  remindAt: number | null;
  shownAt: number | null;
};

const KEY = 'mbos.update.state';
const EMPTY: UpdateState = { v: null, later: 0, wait: null, remindAt: null, shownAt: null };

let state: UpdateState = EMPTY;
let loaded = false;

export async function loadUpdateState(): Promise<UpdateState> {
  if (loaded) return state;
  try {
    const raw = await getKv(KEY);
    if (raw) state = { ...EMPTY, ...(JSON.parse(raw) as Partial<UpdateState>) };
  } catch {
    /* A row that will not parse is a row to start again from. */
  }
  loaded = true;
  return state;
}

/**
 * Change it. Moving to a different version starts the count again — four
 * "later"s to 1.19 say nothing about 1.20.
 */
export async function patchUpdateState(patch: Partial<UpdateState>): Promise<UpdateState> {
  await loadUpdateState();
  const next = { ...state, ...patch };
  if (patch.v !== undefined && patch.v !== state.v && patch.later === undefined) {
    next.later = 0;
    next.remindAt = null;
  }
  state = next;
  await setKv(KEY, JSON.stringify(state)).catch(() => {});
  return state;
}

export async function resetUpdateState(): Promise<void> {
  state = EMPTY;
  loaded = true;
  await setKv(KEY, '').catch(() => {});
}

/** The header value, or null before there is anything to say. Never throws. */
export function updateStateHeader(): string | null {
  if (!loaded || state.v == null) return null;
  try {
    return encodeURIComponent(JSON.stringify(state));
  } catch {
    return null;
  }
}

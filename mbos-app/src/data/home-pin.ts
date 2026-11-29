import { getConfig } from './config';
import { getKv, newId, setKv } from '../db';
import { enqueue } from '../sync/queue';
import type { Fix } from '../native/location';

/**
 * HIS HOME PIN, as the office last said, and his proposal to set or move it.
 *
 * A working day runs from leaving home to getting back to it, so where home is
 * decides his hours. The phone may only PROPOSE: standing at home, he saves
 * the reading, it goes up as a `home_pin` item, and a manager approves it on
 * the Home pins screen. The office sends the answer back as
 * `mbos.me.homePin` on every pull — always, null included, because the config
 * table is upserted and a refusal has to overwrite the old answer.
 *
 * Until the pull carries the proposal as pending, the proposal is remembered
 * here, so the screen says "waiting for your manager" the moment he presses
 * the button rather than after the next sync.
 * docs/agents/home-time-and-field-integrity.md.
 */

export type HomePinState = {
  approved: { id: string; lat: number; lng: number; landmark: string | null; approvedAt: number } | null;
  pending: { id: string; proposedAt: number } | null;
  refused: { id: string; note: string | null; decidedAt: number } | null;
};

const LOCAL_PROPOSAL = 'mbos.homePin.proposedAt';

export async function readHomePin(): Promise<HomePinState & { proposedHere: number | null }> {
  const office = (await getConfig<HomePinState | null>('mbos.me.homePin', null)) ?? {
    approved: null,
    pending: null,
    refused: null,
  };
  const raw = await getKv(LOCAL_PROPOSAL);
  const proposedHere = raw ? Number(raw) : null;
  /* The office has answered something newer than what this phone proposed:
     its answer wins and the local note is forgotten. */
  const answeredAfter = Math.max(office.approved?.approvedAt ?? 0, office.refused?.decidedAt ?? 0, office.pending?.proposedAt ?? 0);
  return { ...office, proposedHere: proposedHere && proposedHere > answeredAfter ? proposedHere : null };
}

/** The most this screen will save, in metres, matching the office's own refusal. */
export async function homePinAccuracyLimit(): Promise<number> {
  return getConfig<number>('mbos.location.gpsAccuracyThresholdM', 100);
}

export async function proposeHomePin(fix: Fix, landmark: string): Promise<void> {
  const id = newId('home_pin');
  await enqueue({
    entityType: 'home_pin',
    entityId: id,
    op: 'create',
    payload: {
      lat: fix.lat,
      lng: fix.lng,
      accuracyM: fix.accuracyM,
      landmark: landmark.trim() || undefined,
    },
    /* Where he stood IS the payload; a second copy as the activity location
       would be the same two numbers twice. */
    location: false,
  });
  await setKv(LOCAL_PROPOSAL, String(Date.now()));
}

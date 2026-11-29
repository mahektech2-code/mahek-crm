import * as Application from 'expo-application';
import * as Updates from 'expo-updates';
import { all, getKv, setKv } from '../db';
import { getConfig } from '../data/config';
import { readArrival } from '../data/arrival';
import { openLegOf } from '../data/travel';
import { useStore, type JustUpdated } from '../state/store';
import { loadUpdateState, patchUpdateState, resetUpdateState } from './update-state';
import { hhmm } from '../lib/format';
import { checkForUpdate } from './update-check';
import { reloadIsSafe } from './reload-guard';
import { updateOffer, type RefreshOta, type UpdateOffer } from '../engines/refresh';
import { inRollout, releasePlan, remindAtFrom, SPEED_WINDOW_MS, updateMoment, type Fix, type MomentWait } from '../engines/update-moment';

/**
 * ASKING HIM TO UPDATE WITHOUT A PRESS — the impure half of
 * `engines/update-moment.ts`, which decides. This gathers what it needs to
 * decide with: the offer, his "later", the office's plan, whether he is at a
 * shop or on a journey, the last few minutes of fixes, and the screen.
 *
 * Called on a launch, on a resume, and a few seconds after a punch-out (the
 * best moment of the day: done, usually off the road, often on wifi). Never
 * throws and never blocks — an update is not worth a crash, and nothing here
 * is awaited by anything he is waiting on.
 */

const LAST_BUILD_KEY = 'mbos.update.lastBuild';
const JUST_UPDATED_KEY = 'mbos.update.justUpdated';

/** A resume within this of the last look does not look again. */
const RECHECK_MS = 10 * 60_000;
let lastLookAt = 0;
/** What the last over-the-air fetch said, for a resume that did not fetch. */
let lastOta = 'none';

/** What held it the last time, for the Sync screen and for a test on a phone. */
export let lastWait: MomentWait | null = null;

function otaOf(status: string): RefreshOta {
  return status === 'ready' ? 'ready' : status === 'off' ? 'off' : status === 'failed' ? 'failed' : 'none';
}

export async function offerUpdateIfCalm(
  userId: string,
  ota?: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  try {
    if (ota !== undefined) lastOta = ota;
    const now = Date.now();
    if (!opts.force && now - lastLookAt < RECHECK_MS) return;
    lastLookAt = now;

    /* `ota` is what `fetchUpdateInBackground` answered. A bundle downloaded on
       an earlier launch answers `ready` there too: it compares against the
       bundle RUNNING, and the fetch of one already on disk costs nothing. */
    const apk = await checkForUpdate();
    const bare = updateOffer(otaOf(lastOta), apk);

    const [forVersion, notes, announceAt, rolloutPct, movingKmh] = await Promise.all([
      getConfig<string>('mbos.update.forVersion', ''),
      getConfig<string>('mbos.update.notes', ''),
      getConfig<string>('mbos.update.announceAt', ''),
      getConfig<number>('mbos.update.rolloutPct', 100),
      getConfig<number>('mbos.update.movingKmh', 10),
    ]);
    const plan = releasePlan(bare, { forVersion, notes, announceAt, rolloutPct });
    const offer: UpdateOffer | null =
      bare && bare.kind === 'install' && plan.notes.length > 0 ? { ...bare, notes: plan.notes } : bare;

    /* The Home card offers it whatever the moment — tapping it is a choice he
       makes, so it may be made anywhere. Only the sheet waits. */
    useStore.setState({ waitingUpdate: offer });
    if (!offer) {
      lastWait = 'nothing';
      await patchUpdateState({ v: null, wait: null });
      return;
    }
    const offered = offer.kind === 'install' ? offer.version : 'restart';
    /* Already up — by the refresh button, or a look a moment ago. */
    if (useStore.getState().updateOffer) return;

    const [st, arrival, leg, fixes] = await Promise.all([
      loadUpdateState(),
      readArrival(),
      openLegOf(userId),
      all<Fix>('SELECT at, lat, lng FROM positions WHERE at >= ? ORDER BY at', [now - SPEED_WINDOW_MS]),
    ]);
    /* A "later" said to another version does not hold this one. */
    const remindAt = st.v === offered ? st.remindAt : null;

    const moment = updateMoment({
      offer,
      now,
      remindAt,
      announceAt: plan.announceAt,
      inRollout: inRollout(userId, plan.rolloutPct),
      atShop: arrival?.checkedInAt != null,
      journeyOpen: leg != null,
      screenSafe: reloadIsSafe(),
      fixes,
      movingKmh,
    });
    lastWait = moment.show ? null : moment.why;
    await patchUpdateState(
      moment.show ? { v: offered, wait: null, shownAt: now } : { v: offered, wait: moment.why },
    );
    if (moment.show) useStore.getState().offerUpdate(offer);
  } catch {
    /* No signal, a database still opening, a manifest that will not parse:
       the next launch or resume asks again. */
  }
}

/**
 * "Remind me later": hold the sheet off for the office's hours (six, by
 * Mahek's word) and say when it will come back, so "later" is a time and not
 * a shrug. The Home card stays, so he can still install whenever he likes.
 * Counted, so App releases can say who has said later four times.
 */
export async function remindLater(offer: UpdateOffer): Promise<void> {
  const hours = await getConfig<number>('mbos.update.remindAfterHours', 6).catch(() => 6);
  const at = remindAtFrom(Date.now(), hours);
  const offered = offer.kind === 'install' ? offer.version : 'restart';
  const st = await loadUpdateState();
  await patchUpdateState({
    v: offered,
    later: (st.v === offered ? st.later : 0) + 1,
    remindAt: at,
    wait: 'reminded',
  });
  const h = Math.max(1, Math.round(Number.isFinite(hours) ? hours : 6));
  useStore
    .getState()
    .notify(`We'll remind you again after ${h} ${h === 1 ? 'hour' : 'hours'}, at about ${hhmm(at)}.`, 'info', {
      label: 'Reminder set',
    });
}

/**
 * The first launch of a new version: the update took. An APK — a version he
 * can name — gets the "MBOS is up to date" card on Home, with the office's
 * notes when they were written for it, until he closes it. An over-the-air
 * bundle is smaller news and gets a notice. Without either, the only sign an
 * update happened is the sheet no longer appearing, which reads as nothing.
 */
export async function noteIfUpdated(): Promise<void> {
  try {
    await loadUpdateState();
    const version = Application.nativeApplicationVersion ?? '';
    const bundle = Updates.updateId ?? 'embedded';
    const now = `${version}|${bundle}`;
    const before = await getKv(LAST_BUILD_KEY);
    await setKv(LAST_BUILD_KEY, now);

    /* A card he has not closed yet comes back after a restart. */
    const pending = await getKv(JUST_UPDATED_KEY);
    if (pending) {
      try {
        useStore.setState({ justUpdated: JSON.parse(pending) as JustUpdated });
      } catch {
        await setKv(JUST_UPDATED_KEY, '');
      }
    }

    /* The first launch ever, or the first since this shipped: nothing to compare. */
    if (!before || before === now) return;
    /* A new version is a new question: an old "later" does not carry over. */
    await resetUpdateState();
    const [beforeVersion] = before.split('|');
    if (version && beforeVersion !== version) {
      const [forVersion, notes] = await Promise.all([
        getConfig<string>('mbos.update.forVersion', ''),
        getConfig<string>('mbos.update.notes', ''),
      ]);
      const plan = releasePlan({ kind: 'install', version, url: '' }, { forVersion, notes, announceAt: '', rolloutPct: 100 });
      const card: JustUpdated = { version, notes: plan.notes };
      await setKv(JUST_UPDATED_KEY, JSON.stringify(card));
      useStore.setState({ justUpdated: card });
    } else {
      useStore.getState().notify('MBOS has the latest fixes.', 'success', { label: 'Updated' });
    }
  } catch {
    /* Nothing to say is better than a crash at launch. */
  }
}

/** He closed the "up to date" card. */
export async function dismissJustUpdated(): Promise<void> {
  useStore.setState({ justUpdated: null });
  await setKv(JUST_UPDATED_KEY, '').catch(() => {});
}

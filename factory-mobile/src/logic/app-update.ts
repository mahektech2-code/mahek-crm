import { fetchFloor } from "./floor-sync";
import { UPDATE_SNOOZE } from "./constants";
import { call } from "../api";
import { checkForUpdate, downloadAndInstall } from "../updater";
import { flushQueue } from "./job";
import { get, set } from "../state/store";
import { kvGet, kvSet } from "../model";
import { promptDue, snoozeUntil } from "../update";
import { showToast } from "./floor";

/* ================================================================ refresh and update */

/**
 * Ask the release manifest. Where it names a newer build the popup is
 * raised — at once when somebody pressed refresh, otherwise only once Update
 * later's three hours are up. Answers whether a newer build exists.
 */
export async function checkUpdate(pressed = false): Promise<boolean> {
  const v = await checkForUpdate();
  if (v.kind !== "available") {
    set({ update: null });
    return false;
  }
  set({ update: { version: v.version, url: v.url } }, () => maybePrompt(pressed));
  return true;
}

/** Raise the popup if a newer build is known and it is due. Never over a job in hand unless somebody pressed refresh. */
export function maybePrompt(pressed = false) {
  const st = get();
  if (!st.update || st.updPop) return;
  const snoozed = Number(kvGet(UPDATE_SNOOZE));
  if (!promptDue(Date.now(), Number.isFinite(snoozed) && snoozed > 0 ? snoozed : null, pressed)) return;
  if (!pressed && (st.flow || st.scan || st.result)) return;
  set({ updPop: { progress: null, failed: false } });
}

export function updateLater() {
  kvSet(UPDATE_SNOOZE, String(snoozeUntil(Date.now())));
  set({ updPop: null });
  showToast("We will remind you in 3 hours.");
}

/** Download the new app here, with progress, then Android's installer opens over the app. */
export async function updateNow() {
  const u = get().update;
  if (!u) return;
  set({ updPop: { progress: 0, failed: false } });
  const r = await downloadAndInstall(u.url, (f) => set({ updPop: { progress: f, failed: false } }));
  set({ updPop: r === "installer" ? null : { progress: null, failed: true } });
}

/**
 * The refresh button: send what is waiting, fetch the latest from the
 * office, and ask whether a newer app is out — all at once.
 */
export async function refreshAll() {
  const st = get();
  if (st.refreshing) return;
  if (st.net === "offline") return showToast("No network. Your work is saved and will send by itself.", "warn");
  set({ refreshing: true });
  try {
    await flushQueue();
    const [r, newer] = await Promise.all([
      get().me ? fetchFloor().catch(() => null) : Promise.resolve(null),
      checkUpdate(true),
    ]);
    if (r && r.ok) set({ db: r.data });
    else if (r && r.error === "signedOut") return set({ me: null, db: null, signStep: "id" });
    if (!newer) showToast(r && r.ok ? "Up to date. The latest work from the office is on your phone." : "Could not refresh now. Try again in a minute.", r && r.ok ? "ok" : "warn");
  } finally {
    set({ refreshing: false });
  }
}

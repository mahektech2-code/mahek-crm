import { AppState, BackHandler } from "react-native";
import * as Speech from "expo-speech";
import { hhmm } from "@/lib/factory/time";
import { warmBeeps } from "../beep";
import { save, watchNet, type State } from "../model";
import { rt } from "../state/runtime";
import { get, set, useStore } from "../state/store";
import { checkUpdate, maybePrompt } from "./app-update";
import { onBack } from "./back";
import { DEV } from "./constants";
import { flushQueue } from "./job";
import { pumpOut } from "./lorry";
import { rtStop } from "./reach";
import { doScan } from "./scan";
import { poll, setNet } from "./session";

/** Whatever changed is on the phone's disk before the next thing happens. */
function persist(cur: State, prev: State) {
  const me = cur.me?.key ?? null;
  if (!me) return;
  if (prev.db !== cur.db && cur.db) save(me, "data", cur.db);
  if (prev.me !== cur.me) save(null, "me", cur.me);
  /* A sign-in swaps the person and their work in two steps: what the last person left in the store is never written under this one's name. */
  if (prev.me?.key !== me) return;
  if (prev.queue !== cur.queue) save(me, "queue", cur.queue);
  if (prev.drafts !== cur.drafts) save(me, "drafts", cur.drafts);
  if (prev.started !== cur.started) save(me, "started", cur.started);
  if (prev.results !== cur.results) save(me, "results", cur.results);
}

/** Starts everything that runs while the app is open; the answer stops it. */
export function start(): () => void {
  const un = useStore.subscribe(persist);
  warmBeeps();
  /* The browser preview has no camera: a development build lets a test hand the scanner a code. Never in a release. */
  if (DEV && typeof window !== "undefined") (window as unknown as { __factoryScan?: (c: string) => void }).__factoryScan = (c) => void doScan(c);
  rt.subs.push({ remove: un }, { remove: watchNet((n) => setNet(n)) });
  /* Back to the app after a call or a break: send what waited, fetch new work. */
  rt.subs.push(AppState.addEventListener("change", (a) => {
    if (a === "active") {
      set({ clock: hhmm(new Date()) });
      void flushQueue();
      void pumpOut();
      void poll();
      void checkUpdate();
    }
  }));
  rt.subs.push(BackHandler.addEventListener("hardwareBackPress", onBack));
  rt.ivs.push(setInterval(() => void flushQueue(), 30_000));
  /* Loading scans left on the phone — from a closed app, a dead battery, a day with no Wi-Fi — go by themselves. */
  rt.ivs.push(setInterval(() => void pumpOut(), 20_000));
  rt.ivs.push(setInterval(() => { const c = hhmm(new Date()); if (c !== get().clock) set({ clock: c }); }, 15_000));
  rt.ivs.push(setInterval(() => {
    const p = get().play;
    if (p && p.on) set({ play: { ...p, t: Math.min(p.t + 1, p.dur), on: p.t + 1 < p.dur } });
  }, 1000));
  /* New work reaches the phone without anybody pressing anything. */
  rt.ivs.push(setInterval(() => void poll(), 45_000));
  /* Signed in from yesterday: refresh the floor now, and send anything waiting. */
  if (get().me) void poll().then(() => { void flushQueue(); void pumpOut(); });
  /* A newer APK is asked about on opening, on every return to the app and
     every half hour; Update later's three hours are checked every minute. */
  void checkUpdate();
  rt.ivs.push(setInterval(() => void checkUpdate(), 30 * 60_000));
  rt.ivs.push(setInterval(() => maybePrompt(), 60_000));
  return stop;
}

function stop() {
  rtStop();
  rt.ivs.splice(0).forEach(clearInterval);
  clearTimeout(rt.tt);
  clearTimeout(rt.outTimer);
  clearInterval(rt.ot);
  rt.subs.splice(0).forEach((x) => x.remove());
  try {
    void Speech.stop();
  } catch {}
}

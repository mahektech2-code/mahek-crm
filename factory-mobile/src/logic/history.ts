import { call } from "../api";
import { get, set } from "../state/store";

/* ---------------------------------------------------------------- my history */
export async function openHistory(day: string | null = null) {
  const tab = get().hist?.tab;
  set({ route: "history", hist: { day, loading: true, err: null, got: get().hist?.got ?? null, tab } });
  try {
    const r = await call("history", day);
    if (get().route !== "history") return;
    const now = get().hist?.tab;
    set({ hist: r.ok ? { day: r.day, loading: false, err: null, got: r, tab: now } : { day, loading: false, err: r.error, got: get().hist?.got ?? null, tab: now } });
  } catch {
    set({ hist: { day, loading: false, err: "No network. Your history needs the network — check the Wi-Fi and try again.", got: get().hist?.got ?? null, tab: get().hist?.tab } });
  }
}

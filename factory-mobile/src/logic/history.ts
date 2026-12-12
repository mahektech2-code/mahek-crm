import { call } from "../api";
import { get, set } from "../state/store";

/* ---------------------------------------------------------------- my history */
export async function openHistory(day: string | null = null) {
  set({ route: "history", hist: { day, loading: true, err: null, got: get().hist?.got ?? null } });
  try {
    const r = await call("history", day);
    if (get().route !== "history") return;
    set({ hist: r.ok ? { day: r.day, loading: false, err: null, got: r } : { day, loading: false, err: r.error, got: get().hist?.got ?? null } });
  } catch {
    set({ hist: { day, loading: false, err: "No network. Your history needs the network — check the Wi-Fi and try again.", got: get().hist?.got ?? null } });
  }
}

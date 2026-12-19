import type { CheckStage } from "@/lib/factory/types";
import { NotReceived, trouble, call } from "../api";
import { type StockEntry, mintCheckKey } from "../model";
import { UNIT_WORD } from "./constants";
import { get, set } from "../state/store";
import { openKp } from "./job";
import { showToast } from "./floor";

/* ================================================================ stock check */
export function openStock() {
  const blank: StockEntry = { loading: true, err: null, godown: "", office: [], items: [], stages: ["rm", "sfg", "fg", "pack"], stage: "rm", search: "", pick: null, qty: null, bin: "", key: "", saving: false, saved: null, reason: "", reasonSaving: false, reasonSaved: false };
  set({ sheet: null, route: "stock", stock: blank }, () => void loadStock());
}

/** Merges onto the LATEST stock state: a list reload landing after Back must not put the old pick back. */
export function setStock(p: Partial<StockEntry>) {
  set((st) => (st.stock ? { stock: { ...st.stock, ...p } } : null));
}

export async function loadStock() {
  if (!get().stock) return;
  setStock({ loading: true, err: null });
  try {
    const r = await call("stockKit");
    if (r.ok) {
      const stages = r.stages ?? (["rm", "sfg", "fg", "pack"] as CheckStage[]);
      const cur = get().stock?.stage ?? "rm";
      setStock({ loading: false, godown: r.godown, office: r.office, items: r.items, stages, stage: stages.includes(cur) ? cur : (stages[0] ?? cur) });
    }
    else setStock({ loading: false, err: { title: r.title, text: r.text, fix: r.fix } });
  } catch (e) {
    setStock({ loading: false, err: trouble(e, { title: "No network", text: "The stock list could not be loaded.", fix: "Check the Wi-Fi and tap Try again. A stock check needs the network — your count is compared with the book the moment it arrives." }) });
    if (!(e instanceof NotReceived)) throw e;
  }
}

export function pickStock(pick: NonNullable<StockEntry["pick"]>) {
  setStock({ pick, qty: null, bin: "", key: mintCheckKey(), saving: false, saved: null, err: null, reason: "", reasonSaving: false, reasonSaved: false });
}

export function stockQty() {
  const s = get().stock;
  if (!s?.pick) return;
  const unit = s.pick.kind === "count" ? s.pick.task.unit : s.pick.item.unit;
  openKp({
    l: "How many " + UNIT_WORD[unit] + " did you count?", unit: UNIT_WORD[unit], v: s.qty, decimals: unit === "Ltr", allowZero: true, quick: [{ l: "None here", v: 0 }],
    set: (v) => setStock({ qty: v, err: null }),
  });
}

export async function saveStock() {
  const s = get().stock;
  if (!s?.pick || s.saving) return;
  if (s.qty == null) return stockQty();
  setStock({ saving: true, err: null });
  try {
    const r = s.pick.kind === "count"
      ? await call("countSave", { id: s.pick.task.id, qty: s.qty, bin: s.bin || null })
      : await call("stockCheck", { stage: s.pick.item.stage, itemId: s.pick.item.id, qty: s.qty, bin: s.bin || null, key: s.key });
    if (r.ok) {
      setStock({ saving: false, saved: r });
      showToast(r.matched ? "Saved · matches the book" : "Saved · does not match the book");
      return;
    }
    setStock({ saving: false, err: { title: r.title, text: r.text, fix: r.fix } });
  } catch (e) {
    setStock({ saving: false, err: trouble(e, { title: "No network", text: "The count is not saved yet.", fix: "Check the Wi-Fi and press Save again. It is safe — it will not be saved twice." }) });
    if (!(e instanceof NotReceived)) throw e;
  }
}

export async function saveStockReason() {
  const s = get().stock, sv = s?.saved;
  if (!s || !sv || !s.reason.trim() || s.reasonSaving) return;
  setStock({ reasonSaving: true });
  try {
    const r = await call("checkReason", sv.kind, sv.id, s.reason.trim());
    setStock({ reasonSaving: false, reasonSaved: r.ok });
    showToast(r.ok ? "Reason saved" : "The office has already looked at it");
  } catch (e) {
    setStock({ reasonSaving: false });
    showToast("No network — the reason is not saved yet");
    if (!(e instanceof NotReceived)) throw e;
  }
}

/** Back from a count to the list — reloading it, so what was just counted shows as done. */
export function stockBack() {
  const s = get().stock;
  if (s?.pick) {
    const reload = !!s.saved;
    setStock({ pick: null, saved: null, err: null });
    if (reload) void loadStock();
    return;
  }
  set({ route: "more", stock: null });
}

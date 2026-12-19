import type { QcLot } from "@/lib/factory/types";
import { NotReceived, trouble, call } from "../api";
import type { QcEntry } from "../model";
import { listHasMoved } from "../qc-asks";
import { get, set } from "../state/store";
import { showToast } from "./floor";

/* ================================================================ quality check */
export function openQc() {
  const blank: QcEntry = { loading: true, err: null, tests: [], waiting: [], decided: [], pick: null, results: {}, note: "", saving: false, saved: null };
  set({ sheet: null, route: "qc", qc: blank }, () => void loadQc());
}

/** Merges onto the LATEST quality-check state, like `setStock`. */
export function setQc(p: Partial<QcEntry>) {
  set((st) => (st.qc ? { qc: { ...st.qc, ...p } } : null));
}

export async function loadQc() {
  if (!get().qc) return;
  setQc({ loading: true, err: null });
  try {
    const r = await call("qcKit");
    if (r.ok) setQc({ loading: false, tests: r.tests, waiting: r.waiting, decided: r.decided });
    else setQc({ loading: false, err: { title: r.title, text: r.text, fix: r.fix } });
  } catch (e) {
    setQc({ loading: false, err: trouble(e, { title: "No network", text: "The lots could not be loaded.", fix: "Check the Wi-Fi and tap Try again. A quality decision needs the network — it is checked against the Testing list the moment it arrives." }) });
    if (!(e instanceof NotReceived)) throw e;
  }
}

/** A lot already decided opens with the answers it was decided on, so changing one test is one tap. */
export function pickQc(lot: QcLot) {
  setQc({ pick: lot, results: { ...lot.tests }, note: lot.status === "Rejected" ? (lot.note ?? "") : "", saving: false, saved: null, err: null });
}

export async function saveQc(verdict: "Approved" | "Rejected") {
  const s = get().qc;
  if (!s?.pick || s.saving) return;
  setQc({ saving: true, err: null });
  try {
    const r = await call("qcDecide", { lot: s.pick.lot, verdict, results: s.results, note: s.note.trim() || null });
    if (r.ok) {
      setQc({ saving: false, saved: { msg: r.msg, lot: r.lot } });
      showToast(r.msg);
      return;
    }
    setQc({ saving: false, err: { title: r.title, text: r.text, fix: r.fix } });
    if (listHasMoved(s.pick, s.tests, r.test)) void refreshPicked(s.pick.lot);
  } catch (e) {
    setQc({ saving: false, err: trouble(e, { title: "No network", text: "The decision is not saved yet.", fix: "Check the Wi-Fi and press the button again." }) });
    if (!(e instanceof NotReceived)) throw e;
  }
}

/** The office changed this product's Testing list while the lot was open: fetch it again, keeping the answers, the note and the refusal on screen. */
async function refreshPicked(lot: string) {
  try {
    const r = await call("qcKit");
    if (!r.ok || get().qc?.pick?.lot !== lot) return;
    const fresh = [...r.waiting, ...r.decided].find((l) => l.lot === lot);
    setQc({ tests: r.tests, waiting: r.waiting, decided: r.decided, ...(fresh ? { pick: fresh } : {}) });
  } catch (e) {
    if (!(e instanceof NotReceived)) throw e;
  }
}

/** Back from a lot to the list — reloading it, so a lot just decided moves down. */
export function qcBack() {
  const s = get().qc;
  if (s?.pick) {
    const reload = !!s.saved;
    setQc({ pick: null, saved: null, err: null });
    if (reload) void loadQc();
    return;
  }
  set({ route: "more", qc: null });
}

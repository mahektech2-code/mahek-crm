import type { RtGroup } from "@/lib/factory/types";
import { NotReceived, trouble, call } from "../api";
import type { RtEntry } from "../model";
import { get, set } from "../state/store";
import { rt } from "../state/runtime";
import { showToast } from "./floor";
import { watchFix } from "../geo";

export function openRt() {
  const blank: RtEntry = { loading: true, err: null, kit: null, q: "", fix: null, locErr: null, open: null, sel: [], pinGodown: null, pinLabel: "", sure: false, saving: false, refused: null, done: null, doneOf: null, asked: null, asking: false, note: "" };
  set({ sheet: null, route: "rt", rt: blank }, () => {
    void loadRt();
    rtLocate();
  });
}

/** Merges onto the LATEST reached-transporter state, like `setQc`. */
export function setRt(p: Partial<RtEntry>) {
  set((st) => (st.rt ? { rt: { ...st.rt, ...p } } : null));
}

/** Watch the position while the screen is open; every reading replaces the last (they sharpen). */
export function rtLocate() {
  rtStop();
  setRt({ locErr: null });
  rt.rtWatch = watchFix(
    (fix) => setRt({ fix, locErr: null }),
    (why) => setRt({ locErr: why }),
  );
}

export function rtStop() {
  rt.rtWatch?.();
  rt.rtWatch = null;
}

export async function loadRt() {
  if (!get().rt) return;
  setRt({ loading: true, err: null });
  try {
    const r = await call("reachKit");
    if (r.ok) setRt({ loading: false, kit: r });
    else setRt({ loading: false, err: { title: r.title, text: r.text, fix: r.fix } });
  } catch (e) {
    setRt({ loading: false, err: trouble(e, { title: "No network", text: "The bills could not be loaded.", fix: "Check the network and tap Try again. Marking reached needs the network — the office sees it the moment you press." }) });
    if (!(e instanceof NotReceived)) throw e;
  }
}

export function rtGroup(): RtGroup | null {
  const s = get().rt;
  if (!s?.open) return null;
  return s.kit?.groups.find((g) => g.key === s.open) ?? (s.done && s.doneOf?.key === s.open ? s.doneOf : null);
}

export function pickRt(g: RtGroup) {
  const unpinned = g.godowns.filter((x) => x.lat == null);
  setRt({ open: g.key, sel: g.bills.map((b) => b.id), pinGodown: unpinned.length ? unpinned[0].id : "new", pinLabel: "", sure: false, refused: null, done: null, doneOf: null, asked: null, asking: false, note: "" });
  if (!rt.rtWatch) rtLocate();
}

export function rtBack() {
  const s = get().rt;
  if (s?.done) {
    setRt({ open: null, done: null, doneOf: null, refused: null });
    if (!rt.rtWatch) rtLocate();
    return void loadRt();
  }
  if (s?.open) return setRt({ open: null, refused: null, asking: false });
  rtStop();
  set({ route: "more", rt: null });
}

export function rtToggle(id: string) {
  const s = get().rt;
  if (!s) return;
  setRt({ sel: s.sel.includes(id) ? s.sel.filter((x) => x !== id) : [...s.sel, id], refused: null });
}

export async function markRt(pin: boolean) {
  const s = get().rt, g = rtGroup();
  if (!s || !g || !s.fix || s.saving || !s.sel.length) return;
  setRt({ saving: true, refused: null });
  try {
    const r = await call("reachMark", {
      transporter: g.key,
      ids: s.sel,
      fix: s.fix,
      pin: pin ? { godownId: s.pinGodown === "new" ? null : s.pinGodown, label: s.pinLabel.trim() || null } : null,
    });
    if (r.ok) {
      rtStop();
      setRt({ saving: false, done: r, doneOf: g });
      showToast(r.msg);
      void loadRtQuiet();
      return;
    }
    setRt({ saving: false, refused: { title: r.title, text: r.text, fix: r.fix } });
  } catch (e) {
    setRt({ saving: false, refused: trouble(e, { title: "No network", text: "Nothing is marked yet.", fix: "Check the network and press again. Pressing twice never marks twice." }) });
    if (!(e instanceof NotReceived)) throw e;
  }
}

/** The list again behind the done screen, so the bills just marked are gone when the loader goes back. */
export async function loadRtQuiet() {
  try {
    const r = await call("reachKit");
    if (r.ok) setRt({ kit: r });
  } catch (e) {
    if (!(e instanceof NotReceived)) throw e;
  }
}

export async function askRt() {
  const s = get().rt, g = rtGroup();
  if (!s || !g || !s.fix || s.saving) return;
  setRt({ saving: true, refused: null });
  try {
    const r = await call("reachAsk", { transporter: g.key, ids: s.sel.length ? s.sel : g.bills.map((b) => b.id), fix: s.fix, note: s.note.trim() || null });
    if (r.ok) {
      const kit = s.kit ? { ...s.kit, groups: s.kit.groups.map((x) => (x.key === g.key ? { ...x, asked: { at: new Date().toISOString() } } : x)) } : null;
      setRt({ saving: false, asking: false, asked: r.msg, kit });
      showToast("Sent to the office");
      return;
    }
    setRt({ saving: false, refused: { title: r.title, text: r.text, fix: r.fix } });
  } catch (e) {
    setRt({ saving: false, refused: trouble(e, { title: "No network", text: "It is not sent yet.", fix: "Check the network and press again." }) });
    if (!(e instanceof NotReceived)) throw e;
  }
}

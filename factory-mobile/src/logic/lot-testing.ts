import * as ImagePicker from "expo-image-picker";
import type { LtLot } from "@/lib/factory/types";
import type { ReactNode } from "react";
import type { LtEntry } from "../model";
import { NotReceived, call, uploadPhoto } from "../api";
import { get, set } from "../state/store";
import { showToast } from "./floor";
import { shrinkPhoto } from "../camera";

/* ================================================================ lot testing
 * ERP → Purchase → Lot testing on the phone: the same queue, the same
 * evidence per test, saved and decided by the ERP's own handlers under the
 * person's own ERP access (lib/factory/lot-test.ts).
 */
export function openLot() {
  const blank: LtEntry = { loading: true, err: null, kit: null, tab: "toTest", pick: null, values: {}, local: {}, uploading: null, remark: "", saving: false, confirmFail: false, saved: null };
  set({ sheet: null, route: "lot", lt: blank }, () => void loadLt());
}

/** Merges onto the LATEST lot-testing state, like `setQc`. */
export function setLt(p: Partial<LtEntry>) {
  set((st) => (st.lt ? { lt: { ...st.lt, ...p } } : null));
}

export async function loadLt() {
  if (!get().lt) return;
  setLt({ loading: true, err: null });
  try {
    const r = await call("lotKit");
    if (r.ok) set((st) => (st.lt ? { lt: { ...st.lt, loading: false, kit: r, tab: st.lt.kit ? st.lt.tab : !r.toTest.length && r.toVerify.length ? "toVerify" : "toTest" } } : null));
    else setLt({ loading: false, err: { title: r.title, text: r.text, fix: r.fix } });
  } catch (e) {
    setLt({ loading: false, err: { title: "No network", text: "The lots could not be loaded.", fix: "Check the Wi-Fi and tap Try again. Lot testing needs the network — it is saved straight into the ERP." } });
    if (!(e instanceof NotReceived)) throw e;
  }
}

export function pickLt(lot: LtLot) {
  setLt({ pick: lot, values: { ...lot.values }, local: {}, uploading: null, remark: lot.bucket === "toTest" ? "" : (lot.remark ?? ""), saving: false, confirmFail: false, saved: null, err: null });
}

/** Changed since it was opened: Verify reads what is SAVED, so it waits for Save. */
export function ltDirty(): boolean {
  const s = get().lt;
  if (!s?.pick) return false;
  const a = s.pick.values, b = s.values;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if ((a[k] ?? "") !== (b[k] ?? "")) return true;
  return s.pick.bucket !== "toTest" && (s.pick.remark ?? "") !== s.remark;
}

export async function saveLt() {
  const s = get().lt;
  if (!s?.pick || s.saving || s.uploading) return;
  setLt({ saving: true, err: null });
  try {
    const r = await call("lotSave", { id: s.pick.id, bucket: s.pick.bucket, values: s.values, remark: s.remark.trim() || null });
    if (r.ok) {
      const first = s.pick.bucket === "toTest";
      setLt({ saving: false, saved: { title: first ? "Test saved" : "Evidence saved", msg: r.msg, tone: "ok" } });
      showToast(r.msg);
      return;
    }
    setLt({ saving: false, err: { title: r.title, text: r.text, fix: r.fix } });
  } catch (e) {
    setLt({ saving: false, err: { title: "No network", text: "The test is not saved yet.", fix: "Check the Wi-Fi and press Save again." } });
    if (!(e instanceof NotReceived)) throw e;
  }
}

export async function decideLt(verdict: "verify" | "unverify") {
  const s = get().lt;
  if (!s?.pick || s.saving) return;
  setLt({ saving: true, err: null, confirmFail: false });
  try {
    const r = await call("lotDecide", s.pick.id, verdict);
    if (r.ok) {
      setLt({ saving: false, saved: { title: verdict === "verify" ? "Verified" : "Not verified", msg: r.msg, tone: verdict === "verify" ? "ok" : "bad" } });
      showToast(r.msg);
      return;
    }
    setLt({ saving: false, err: { title: r.title, text: r.text, fix: r.fix } });
  } catch (e) {
    setLt({ saving: false, err: { title: "No network", text: "The decision is not saved yet.", fix: "Check the Wi-Fi and press the button again." } });
    if (!(e instanceof NotReceived)) throw e;
  }
}

/** Back from a lot to the list — reloading it, so a lot just saved moves on. */
export function ltBack() {
  const s = get().lt;
  if (s?.pick) {
    const reload = !!s.saved;
    setLt({ pick: null, saved: null, err: null, confirmFail: false });
    if (reload) void loadLt();
    return;
  }
  set({ route: "more", lt: null });
}

/** A test photo: the camera, shrunk, uploaded at once — Lot testing needs the network, so it is never kept for later. */
export async function ltPhoto(k: string) {
  const s = get().lt;
  if (!s?.pick || s.uploading) return;
  try {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) return showToast("Allow the camera for this app, then take the photo again.", "warn");
    const r = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 0.85, allowsEditing: false, exif: false });
    if (r.canceled || !r.assets?.[0]) return;
    const uri = await shrinkPhoto(r.assets[0].uri);
    set((st) => (st.lt ? { lt: { ...st.lt, uploading: k, err: null, local: { ...st.lt.local, [k]: uri } } } : null));
    const id = await uploadPhoto(uri, "test.jpg");
    set((st) => {
      if (!st.lt) return null;
      const values = { ...st.lt.values };
      const local = { ...st.lt.local };
      if (id) values[k] = id;
      else delete local[k];
      return { lt: { ...st.lt, uploading: null, values, local } };
    });
    if (!id) showToast("The photo was not taken in. Take it again.", "warn");
  } catch (e) {
    set((st) => (st.lt ? { lt: { ...st.lt, uploading: null, local: Object.fromEntries(Object.entries(st.lt.local).filter(([x]) => x !== k)) } } : null));
    showToast(e instanceof NotReceived ? "No network. Take the photo again when it is back." : "The camera did not open. Try again.", "warn");
  }
}

/** The web page's hidden camera input; the phone opens its camera directly. */
export function ltInputEl(): ReactNode {
  return null;
}

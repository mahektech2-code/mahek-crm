import * as ImagePicker from "expo-image-picker";
import { LR_PICK_MAX } from "@/lib/factory/types";
import type { LrEntry } from "../model";
import { NotReceived, trouble, type PhotoSend, call, sendPhoto } from "../api";
import { calendarDay, photoProblem } from "./constants";
import { get, set } from "../state/store";
import { showToast } from "./floor";
import { shrinkPhoto } from "../camera";

/* ================================================================ LRs */
export async function openLr() {
  const blank: LrEntry = {
    transporters: [], terms: ["Paid", "To pay", "TBB"], canRead: false, recent: [],
    photo: null, fileId: null, uploading: false, reading: false, readingId: null, read: {}, check: false, notes: [],
    f: { lrNo: null, lrDate: calendarDay(0), transporter: null, destination: null, packages: null, freightTerm: null, freightRupees: null },
    err: null, saving: false, saved: null,
    many: true, tray: [], batchBusy: false, batchMsg: null,
    kind: "lr", preview: null, sent: null,
  };
  set({ sheet: null, route: "lr", lr: blank });
  try {
    const k = await call("lrKit");
    const now = get().lr;
    if (!now) return;
    if (!k.ok) return set({ lr: { ...now, err: { title: k.title, text: k.text, fix: k.fix } } });
    set({ lr: { ...now, transporters: k.transporters, terms: k.terms, canRead: k.canRead, recent: k.recent } });
  } catch {
    const now = get().lr;
    if (now) set({ lr: { ...now, err: { title: "No network", text: "An LR needs the network to upload.", fix: "Check the Wi-Fi. You can still take the photo." } } });
  }
}

/* From the queued state, not this.state: an upload and its reading land in the same tick. */
export function setLr(fn: (l: LrEntry) => LrEntry) {
  set((s) => (s.lr ? { lr: fn(s.lr) } : null));
}

/* ---------------------------------------------------------------- many LRs at once
 * The floor brings back a stack of receipts, so the default is a tray of up
 * to LR_PICK_MAX photos: taken one after another or picked from the
 * gallery in one go, uploaded a few at a time, and stored as photo-only LRs
 * in one press. A photo that does not upload stays in the tray to be sent
 * again; nothing is lost to a weak network. Reading the numbers happens on
 * the server afterwards and never holds the upload up.
 * ------------------------------------------------------------------------- */
export function lrRoom(): number {
  return LR_PICK_MAX - (get().lr?.tray.length ?? 0);
}

export function lrAddToTray(uris: string[]) {
  if (!uris.length) return;
  setLr((l) => ({ ...l, batchMsg: null, err: null, tray: [...l.tray, ...uris.slice(0, LR_PICK_MAX - l.tray.length).map((uri) => ({ uri, fileId: null, state: "waiting" as const }))] }));
  if (uris.length > lrRoom()) showToast("Only " + LR_PICK_MAX + " photos fit in one upload. Upload these, then add the rest.", "warn");
}

export async function lrTrayCamera() {
  if (lrRoom() <= 0) return showToast("The tray is full — upload these " + LR_PICK_MAX + " first.", "warn");
  try {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) return showToast("Allow the camera for this app, then try again.", "warn");
    const r = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 0.85, allowsEditing: false, exif: false });
    if (r.canceled || !r.assets?.[0]) return;
    lrAddToTray([await shrinkPhoto(r.assets[0].uri, 2000)]);
  } catch {
    showToast("The camera did not open. Try again.", "warn");
  }
}

export async function lrTrayGallery() {
  const room = lrRoom();
  if (room <= 0) return showToast("The tray is full — upload these " + LR_PICK_MAX + " first.", "warn");
  try {
    const r = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], allowsMultipleSelection: true, selectionLimit: room, orderedSelection: true, quality: 0.85, exif: false });
    if (r.canceled || !r.assets?.length) return;
    const uris: string[] = [];
    for (const a of r.assets.slice(0, room)) uris.push(await shrinkPhoto(a.uri, 2000));
    lrAddToTray(uris);
  } catch {
    showToast("The gallery did not open. Try again.", "warn");
  }
}

export async function lrSendTray() {
  const l0 = get().lr;
  if (!l0 || l0.batchBusy || !l0.tray.length) return;
  setLr((l) => ({ ...l, batchBusy: true, err: null, batchMsg: null }));
  const mark = (uri: string, p: Partial<LrEntry["tray"][number]>) => setLr((l) => ({ ...l, tray: l.tray.map((t) => (t.uri === uri ? { ...t, ...p } : t)) }));
  /* Three at a time: quick on Wi-Fi, and a weak link is not asked for twenty at once. */
  const todo = l0.tray.filter((t) => !t.fileId);
  /* Kept here, not read back from state: React has not applied the last upload's update by the time the batch ends. */
  const got = l0.tray.filter((t) => t.fileId).map((t) => t.fileId!);
  let firstFail: Extract<PhotoSend, { ok: false }> | null = null;
  for (let i = 0; i < todo.length; i += 3) {
    await Promise.all(
      todo.slice(i, i + 3).map(async (t) => {
        mark(t.uri, { state: "uploading" });
        const sent = await sendPhoto(t.uri, "lr.jpg", "LR photo");
        if (sent.ok) {
          got.push(sent.id);
          mark(t.uri, { state: "up", fileId: sent.id });
        } else {
          firstFail ??= sent;
          mark(t.uri, { state: "failed" });
        }
      }),
    );
  }
  const ids = got;
  if (!ids.length) {
    const why = firstFail ?? { ok: false as const, kind: "network" as const, why: "" };
    return setLr((l) => ({ ...l, batchBusy: false, err: photoProblem(why, "Upload again") }));
  }
  try {
    const r = await call("saveLrPhotos", ids, l0.kind);
    if (!r.ok) return setLr((l) => ({ ...l, batchBusy: false, err: { title: r.title, text: r.text, fix: r.fix } }));
    /* What is stored leaves the tray; anything that did not upload stays, to be sent again. */
    const left = get().lr?.tray.filter((t) => !t.fileId || !ids.includes(t.fileId)) ?? [];
    setLr((l) => ({ ...l, batchBusy: false, recent: r.recent, batchMsg: left.length ? r.msg : null, sent: left.length ? null : { n: r.stored + r.already, kind: l.kind, msg: r.msg }, tray: l.tray.filter((t) => !t.fileId || !ids.includes(t.fileId)).map((t) => ({ ...t, state: "failed" as const })) }));
  } catch (e) {
    setLr((l) => ({ ...l, batchBusy: false, err: trouble(e, { title: "No network", text: "The photos are uploaded but not yet saved as LRs.", fix: "Press Upload again — nothing will be saved twice." }) }));
    if (!(e instanceof NotReceived)) throw e;
  }
}

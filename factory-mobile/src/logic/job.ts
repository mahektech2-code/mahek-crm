import * as ImagePicker from "expo-image-picker";
import { CANCEL_REASONS, downCheck, fifoCanLot, fillBoxOptions, fillBoxPlan, fillFromLot, fillStartQty, isLorryTask, lorryName, mixDeviation, mixMade, nf, packFromLot, packStartQty, recipeLines, recipeRm, stepsOf, taskName } from "@/lib/factory/rules";
import { type Draft, type FactoryData, OFFLINE_HOURS, SUBMISSION_VERSION, type Task, type Team } from "@/lib/factory/types";
import { APP_BUILD, call, uploadPhoto } from "../api";
import { type Flow, type KpSheet, type QItem, type ReasonSheet, type Res, dropPhoto, keepPhoto, keptPhoto, mintKey, readNet } from "../model";
import { type Msg, msg } from "./msg";
import { NEW_LORRY } from "./constants";
import { floor, nowText, personName, showToast, taskById, words } from "./floor";
import { get, set } from "../state/store";
import { pumpOut, refreshLorry, scansWaiting } from "./lorry";
import { refreshBoard } from "./boxes";
import { rt } from "../state/runtime";
import { setNet } from "./session";
import { shrinkPhoto } from "../camera";
import { taskArt } from "../screens/shared";

/* ================================================================ a job */

/**
 * Everything a filling asks is chosen before the job opens, or on "Is this
 * correct?": the tank the sheet names (or the one scanned), the count given,
 * and the oldest empty cans and boxes here. Only what is still empty is filled
 * in, so a job left half done by an older app, which had none of it, opens
 * complete.
 */
function fillingDefaults(t: Task, d: Draft) {
  const db = floor(), sku = d.sku ?? t.item ?? undefined;
  d.sku = sku;
  d.sfg ??= t.sfg && fillFromLot(get().me!, db, t.sfg)?.ok ? t.sfg : null;
  d.pm ??= sku ? fifoCanLot(db, db.sku[sku]?.pm) : null;
  d.filled ??= t.target ?? null;
  d.fbox ??= fillBoxOptions(db, sku)[0] ?? null;
  d.rej ??= 0;
  d.rejR ??= null;
  d.down ??= false;
}

export function startTask(id: string, preset?: Partial<Draft>) {
  const st = get();
  const t = taskById(id);
  if (!t) return;
  if (t.status === "blocked") return showToast(floor().orders[t.order!]?.blocked ?? "This order is not ready yet. Wait for the office.");
  /* A job opened again with something newly chosen — Start pressed again
     with another count — keeps what was done and takes the new choice. */
  const saved = st.drafts[id];
  let keep = saved && preset ? { ...saved, d: { ...saved.d, ...preset } } : saved;
  if (keep && t.proc === "filling") {
    const d = JSON.parse(JSON.stringify(keep.d)) as Draft;
    fillingDefaults(t, d);
    /* A tank or a count the worker has not seen is confirmed first, on "Is this correct?". An older app also had more steps than a filling has now. */
    keep = { ...keep, d, step: keep.d.sfg && keep.d.filled ? Math.min(keep.step, stepsOf(t).length - 1) : 0 };
  }
  if (keep) return set({ flow: { ...keep, task: { ...keep.task, ...t } } }, () => { if (stepsOf(t)[keep.step] === "load") void (isLorryTask(t) ? refreshLorry(t.item) : refreshBoard()); });
  const db = floor();
  const team = JSON.parse(JSON.stringify(t.team)) as Team;
  const d: Draft = { team, down: null, downR: null, downMin: null };
  if (t.proc === "mixing") Object.assign(d, { batches: t.batches ?? 1, rm: (db.sfg[t.item!]?.recipe ?? []).map((r) => ({ item: r[0], per: r[1], lot: null, qty: null })), out: null });
  if (t.proc === "packing") Object.assign(d, { box: t.item, fg: [], boxes: null });
  if (isLorryTask(t)) d.lorry = t.item;
  else if (t.proc === "dispatch") Object.assign(d, { loads: {}, checks: {}, photo: null, photoId: null });
  if (preset) Object.assign(d, preset);
  if (t.proc === "filling") fillingDefaults(t, d);
  set({ flow: { task: t, step: 0, d, key: mintKey(t.id) }, started: { ...st.started, [id]: 1 } });
}

export function setD(fn: (d: Draft) => void) {
  const f = get().flow;
  if (!f) return;
  const d = JSON.parse(JSON.stringify(f.d)) as Draft;
  fn(d);
  const flow = { ...f, d };
  set({ flow, drafts: { ...get().drafts, [f.task.id]: flow } });
}

export function openKp(cfg: Omit<KpSheet, "type" | "v"> & { v?: number | null }) {
  set({ sheet: { ...cfg, type: "kp", v: cfg.v != null ? String(cfg.v) : "" } });
}

export function downCheckMsg(d: Draft) {
  return downCheck(d);
}

export function reviewVM(f: Flow) {
  const t = f.task, d = f.d, db = floor(), T = words();
  const rv = { art: taskArt(t, 76), name: taskName(db, t), code: t.id, rows: [] as { l: string; v: string }[], warns: [] as Msg[], team: [] as { l: string; v: string }[], key: "" };
  const R = (l: string, v: string) => rv.rows.push({ l, v });
  if (t.proc === "mixing") {
    (d.rm ?? []).forEach((r) => R(db.rm[r.item].n + " · " + r.lot, nf(r.qty) + " L"));
    R("Batches", String(d.batches));
    R("Made", nf(mixMade(d)) + " L");
    if (mixDeviation(db, t, d).over) rv.warns.push(msg("This is more or less than normal. Your supervisor will check it.", "warn"));
    if ((d.rm ?? []).some((r) => r.manual)) rv.warns.push(msg("You picked a drum from photos. Your supervisor will check it.", "warn"));
  }
  if (t.proc === "filling") {
    const k = db.sku[d.sku!], u = k.kind === "drum" ? "drums" : "cans";
    R("Base liquid · " + d.sfg, nf((d.filled ?? 0) * k.l) + " L");
    if (k.pm) R("Empty " + u + " · " + (d.pm ?? "—"), nf(d.filled));
    R("Filled", nf(d.filled) + " " + u);
    /* Only a job from an older app still carries damaged cans. */
    if (d.rej) R("Damaged", nf(d.rej) + " · " + d.rejR);
    const plan = fillBoxPlan(db, d.fbox, d.filled ?? 0);
    if (plan) R("Empty boxes for packing" + (plan.lot ? " · " + plan.lot : ""), nf(plan.boxes));
    if (d.sku !== t.item) rv.warns.push(msg("Size changed from the task sheet (" + db.sku[t.item!].size + " → " + k.size + ").", "warn"));
    if (d.sfgManual || d.pmManual) rv.warns.push(msg("You picked a lot from photos. Your supervisor will check it.", "warn"));
  }
  if (t.proc === "packing") {
    const b = db.box[d.box!];
    (d.fg ?? []).forEach((g) => R("Filled cans · " + g.lot, nf(db.lots[g.lot]?.avail) + " available"));
    R("Boxes packed", nf(d.boxes));
    R("Cans used", nf((d.boxes ?? 0) * b.cpb));
    const total = (t.carry || 0) + (d.boxes ?? 0), rem = total % b.batch;
    R("Full batches", String(Math.floor(total / b.batch)));
    if (rem) rv.warns.push(msg(rem + " boxes wait for the next batch.", "warn"));
    if ((d.fg ?? []).some((g) => g.manual)) rv.warns.push(msg("You picked a pallet from photos. Your supervisor will check it.", "warn"));
  }
  if (isLorryTask(t)) {
    const l = db.lorries?.[t.item!];
    R("Transporter", lorryName(l?.name));
    R("Loaded", l ? nf(l.loaded) + " of " + nf(l.target) : "All of it");
    (l?.items ?? []).forEach((i) => R(i.label, nf(Math.min(i.loaded, i.target)) + " / " + nf(i.target) + " " + i.unit));
  } else if (t.proc === "dispatch") {
    const ord = db.orders[t.order!];
    R("Order", t.order + " · " + (ord?.cust ?? ""));
    Object.keys(d.loads ?? {}).forEach((k) => R("Loaded · " + k, String(d.loads![k])));
    R("Checks", "All done · photo " + d.photo);
    R("Truck", ord?.vehicle && ord.vehicle !== "—" ? ord.vehicle : (ord?.trans ?? "—"));
  }
  if (d.down) R("Machine stopped", d.downMin + " " + T.minutes + " · " + d.downR);
  const tm = d.team;
  rv.team = (
    (t.proc === "filling"
      ? [["Refill", tm.owner], ["Machine operator", tm.op], ["Helper", tm.helpers], ...(tm.ver ? [["Checked by", tm.ver]] : [])]
      : [["Responsible", tm.owner], ["Operator", tm.op], ["Helpers", tm.helpers], ["Checked by", tm.ver]]) as [string, string | string[] | null][]
  ).map(([l, v]) => ({ l, v: Array.isArray(v) ? (v.length ? v.map((x) => personName(x)).join(", ") : "None") : v ? personName(v) : "—" })).concat([{ l: "Saved by", v: get().me!.n }]);
  if (!tm.helpers.length) rv.warns.push(msg("No helper added. If someone helped you, add them in Team.", "info"));
  rv.key = "Tapping again is safe. This work is saved only once.";
  return rv;
}

export function readBack(f: Flow) {
  const rv = reviewVM(f);
  return rv.name + ". " + rv.rows.map((r) => r.l.split(" · ")[0] + ": " + r.v).join(". ") + ".";
}

/** Take a job off the list — one started by mistake or twice, or no longer wanted. The server asks `mayCancelTask` again. */
export function openCancel(t: Task) {
  const sheet: ReasonSheet = {
    type: "reason",
    title: "Cancel " + t.id + "?",
    sub: "It comes off the list for everybody. Nothing is taken from stock.",
    reasons: [...CANCEL_REASONS],
    okL: "Cancel job",
    danger: true,
    done: async (r) => {
      set({ busy: true });
      try {
        const res = await call("cancelTask", t.id, r);
        if (!res.ok) return showToast(res.error);
        const drafts = { ...get().drafts };
        delete drafts[t.id];
        set({ flow: null, sheet: null, db: res.data, drafts });
        showToast(t.id + " cancelled");
      } catch {
        showToast("No network. Try again when it is back.");
      } finally {
        set({ busy: false });
      }
    },
  };
  set({ sheet });
}

export function openReport(t: Task) {
  const sheet: ReasonSheet = {
    type: "reason",
    title: "What is wrong?",
    sub: "Your supervisor will get this now. Do not start the work.",
    reasons: ["Wrong product on the sheet", "Product is not here", "Machine is not working", "Material is missing"],
    done: async (r) => {
      set({ busy: true });
      try {
        const res = await call("reportProblem", t.id, r, taskName(floor(), t));
        if (!res.ok) return showToast(res.error);
        const drafts = { ...get().drafts };
        delete drafts[t.id];
        set({ flow: null, sheet: null, db: res.data, drafts });
        showToast("Sent to the Production Head");
      } catch {
        showToast("No network. Tell your supervisor in person.");
      } finally {
        set({ busy: false });
      }
    },
  };
  set({ sheet });
}

/* ================================================================ sending */

/** The submission a flow sends — today's shape, stamped with when it was finished. */
export function toSubmission(f: Flow, savedIso: string, extra: { queued?: boolean; toSupervisor?: boolean } = {}) {
  return { key: f.key, taskId: f.task.id, d: f.d, savedAt: savedIso, v: SUBMISSION_VERSION, build: APP_BUILD, ...extra };
}

/**
 * A photo taken with no network is still on the phone, keyed by the job.
 * Upload it before the job goes, so the job reaches the server complete.
 * Throws NotReceived if it cannot — the job then waits with its photo.
 */
export async function withPhoto(f: Flow): Promise<Flow> {
  if (f.task.proc !== "dispatch" || f.d.photoId || !f.d.photo) return f;
  const uri = await keptPhoto(f.key);
  if (!uri) return f;
  const id = await uploadPhoto(uri); // throws NotReceived: the job waits with its photo
  if (!id) return f; // a photo the server will not take is not a reason to lose the job
  void dropPhoto(f.key);
  return { ...f, d: { ...f.d, photoId: id } };
}

/** Puts a job in this phone's queue: kept, shown as waiting, and sent by itself. */
export function enqueue(f: Flow, savedIso: string) {
  const item: QItem = { key: f.key, flow: JSON.parse(JSON.stringify(f)), at: nowText(), savedIso, status: "pending" };
  const r: Res = { kind: "pending", key: f.key, task: f.task.id, proc: f.task.proc };
  const drafts = { ...get().drafts };
  delete drafts[f.task.id];
  set({ result: r, flow: null, sending: false, queue: get().queue.filter((q) => q.key !== f.key).concat([item]), drafts });
}

export async function submit(toSupervisor = false) {
  const st = get();
  let f = st.flow;
  if (!f) return;
  if (st.sending) return showToast("Already sending — please wait");
  if (st.results[f.key]) return set({ result: st.results[f.key] });
  /* A lorry is sent only once the office has every scan: a loading sent ahead of its boxes would be verified short. */
  if (isLorryTask(f.task)) {
    const left = scansWaiting(f.task.item);
    if (left) {
      void pumpOut();
      return showToast(left + (left === 1 ? " scan is" : " scans are") + " still on this phone. " + (st.net === "offline" ? "They go when there is network — send the loading after that." : "Sending them now — try again in a moment."), "warn");
    }
    if (f.task.id.startsWith(NEW_LORRY)) return showToast("Nothing is on this lorry yet.", "warn");
  }
  const savedIso = new Date().toISOString();
  if (st.net === "offline") return enqueue(f, savedIso);
  set({ sending: true, result: { kind: "sending", key: f.key } });
  try {
    f = await withPhoto(f);
    const { result: r, data } = await call("submit", toSubmission(f, savedIso, { toSupervisor }));
    /* "Not received" from the server's side — it is busy, or failed in a
       way that is nobody's fault on the floor. Keep it; it goes by itself. */
    if (r.kind === "retry") return enqueue(f, savedIso);
    const s2 = get();
    const results = { ...s2.results };
    const drafts = { ...s2.drafts };
    const finished = r.kind === "done" || r.kind === "held";
    if (finished) {
      results[f.key] = r;
      delete drafts[f.task.id];
    }
    set({ sending: false, result: r, results, drafts, flow: finished ? null : { ...f }, db: data ?? s2.db });
  } catch {
    /* No answer is not "not saved": the key makes sending again safe, so it
       waits on the phone and goes by itself (PRD §4, "no silent failure"). */
    setNet(readNet() === "offline" ? "offline" : "weak");
    enqueue(f, savedIso);
  }
}

/**
 * Sends what is waiting, oldest first. Nothing here ever shows an error:
 * a job the ERP now refuses comes back HELD — received, with the supervisor
 * — and anything not received simply stays and goes on the next pass.
 */
export async function flushQueue() {
  const st = get();
  const q = st.queue.filter((x) => x.status === "pending");
  const self = rt as unknown as { flushing?: boolean };
  if (!q.length || st.net === "offline" || !st.me || self.flushing) return;
  self.flushing = true;
  let sent = 0, held = 0;
  let data: FactoryData | null = null;
  try {
    for (const x of q) {
      try {
        const flow = await withPhoto(x.flow);
        const res = await call("submit", toSubmission(flow, x.savedIso ?? x.at, { queued: true }));
        if (res.result.kind === "retry") break;
        data = res.data ?? data;
        const at = nowText();
        const status: QItem["status"] = res.result.kind === "done" ? "done" : res.result.kind === "held" ? "held" : "failed";
        set({
          queue: get().queue.map((z) => (z.key === x.key ? { ...z, flow, status, doneAt: at, result: res.result } : z)),
          results: status === "done" || status === "held" ? { ...get().results, [x.key]: res.result } : get().results,
        });
        if (status === "done") sent++;
        if (status === "held") held++;
      } catch {
        break;
      }
    }
  } finally {
    self.flushing = false;
  }
  if (data) set({ db: data });
  if (sent || held) showToast((sent ? sent + " waiting job" + (sent > 1 ? "s" : "") + " saved in ERP" : "") + (sent && held ? " · " : "") + (held ? held + " sent to your supervisor" : ""));
  /* Finished jobs stay on the list for two days, then go — pending ones never do. */
  const cutoff = Date.now() - OFFLINE_HOURS * 3_600_000;
  const pruned = get().queue.filter((z) => z.status === "pending" || z.status === "failed" || !z.savedIso || Date.parse(z.savedIso) > cutoff);
  if (pruned.length !== get().queue.length) set({ queue: pruned });
  const r = get().result;
  if (r && r.kind === "pending" && get().queue.some((z) => z.key === r.key && z.status !== "pending")) set({ result: get().queue.find((z) => z.key === r.key)?.result ?? null });
}

/**
 * The truck photo is KEPT on the phone first and uploaded second. Taking
 * it never fails for want of a signal: with none, it waits as a file and
 * goes up just before its job does (`withPhoto`).
 */
export async function pickPhoto() {
  try {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) return showToast("Allow the camera for this app, then take the photo again.");
    const r = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 0.8, allowsEditing: false, exif: false });
    if (r.canceled || !r.assets?.[0]) return;
    await takePhoto(r.assets[0].uri);
  } catch {
    showToast("The camera did not open. Try again.");
  }
}

export async function takePhoto(raw: string) {
  const f = get().flow;
  if (!f) return;
  const uri = await shrinkPhoto(raw);
  const at = nowText();
  const kept = await keepPhoto(f.key, uri);
  if (get().net !== "offline") {
    try {
      const id = await uploadPhoto(uri);
      if (id) {
        void dropPhoto(f.key);
        setD((z) => { z.photo = at; z.photoId = id; });
        return showToast("Photo saved");
      }
    } catch {
      /* Falls through to keeping it on the phone. */
    }
  }
  if (!kept) return showToast("This phone is full. Free some space, then take the photo again.");
  setD((z) => { z.photo = at; z.photoId = null; });
  showToast("Photo kept on this phone. It will send with the job.");
}

/**
 * A mixing worker starting a batch himself: the base and how many batches,
 * nothing else. The server checks the recipe again and puts him in charge;
 * the job then opens straight into its batch sheet.
 */
/** The recipe editor, opened with what this job's first step shows — the batch sheet, or the worker's own recipe. */
export function openRecipe(lines: { item: string; per: number }[]) {
  set({ sheet: { type: "recipe", lines: lines.map((l) => ({ item: l.item, per: l.per })), adding: false, q: "" } });
}

/** Back to the ERP's batch sheet: the drums are asked for again from it. */
export function useBatchSheet(t: Task) {
  setD((z) => {
    z.rm = recipeRm(recipeLines(floor(), t, null));
    delete z.ownRecipe;
  });
  showToast("Back to the batch sheet");
}

/** From the scan card: the ERP's New FG filling questions — which product of this base, and how many. */
export function openFill(lot: string) {
  const db = floor(), me = get().me!;
  const f = fillFromLot(me, db, lot);
  if (!f || !f.ok) return;
  const sku = f.skus.length === 1 ? f.skus[0] : null;
  set({ scan: null, sheet: { type: "fill", lot, sku, qty: sku ? fillStartQty(db.sku[sku].l, f.lot.avail) : 1 } });
}

/** From the scan card: the ERP's New packing batch questions — which box of this product, and how many. */
export function openPack(lot: string) {
  const db = floor(), me = get().me!;
  const f = packFromLot(me, db, lot);
  if (!f || !f.ok) return;
  const box = f.boxes[0];
  set({ scan: null, sheet: { type: "pack", lot, box, qty: packStartQty(db.box[box].cpb, f.lot.avail) } });
}

import * as Speech from "expo-speech";
import { Linking } from "react-native";
import type { Lot } from "@/lib/factory/types";
import { type ScanMeta, type ScanPurpose, type ScanResult, addRmDrum, boxCode, fillFromLot, inDept, isLorryTask, lotGiven, lotName, lotUnit, myDepts, nf, resolveScan, rmPlan, stickerCode, taskCode, taskName, typedCode } from "@/lib/factory/rules";
import { type Flow, type TilesSheet, mintDrumKey } from "../model";
import { LANG_SPEECH } from "./constants";
import { type ScanMoment, scanTone } from "../scan-sound";
import { allocateLot, scanBoxLabel } from "./boxes";
import { beep } from "../beep";
import { buzz } from "../camera";
import { trouble, call } from "../api";
import { floor, myDept, myTasks, showToast } from "./floor";
import { get, set } from "../state/store";
import { lorryFindCode, lorryIntake, lorryScanCode, setLorry } from "./lorry";
import { lotArt } from "../screens/shared";
import { openFill, openKp, setD, startTask } from "./job";
import { poll, sendCode } from "./session";
import { rt } from "../state/runtime";

/* ================================================================ scanning */
export function openScan(purpose: ScanPurpose, meta?: ScanMeta) {
  rt.scanQ = [];
  set({ scan: { purpose, meta: meta || {}, res: null, torch: false }, cam: "wait" });
}

/** The labels a phone with no camera can tap — only where scanning cannot happen. */
export function scanLabels(): { code: string; what: string; good: boolean }[] {
  const st = get(), sc = st.scan!, f = st.flow, P = sc.purpose, m = sc.meta;
  const db = st.db;
  const out: { code: string; what: string; good: boolean }[] = [];
  if (!db) return out;
  const add = (code: string, what: string, good: unknown) => out.push({ code, what, good: !!good });
  const lots = Object.values(db.lots);
  if (P === "badge") return out;
  if (P === "drum") {
    lots.filter((x) => x.type === "rm").slice(0, 8).forEach((x) => add(x.code, (db.rm[x.item]?.n ?? x.item) + " drum", 1));
    return out;
  }
  if (P === "home") {
    const me = st.me!;
    myTasks().filter((t) => (me.head || inDept(me, myDept(), t.proc)) && t.status !== "done").slice(0, 4).forEach((t) => add(taskCode(t), taskName(db, t).slice(0, 22), 1));
    const anyLot = lots.find((x) => x.status === "ok" && x.loc === db.loc);
    if (anyLot) add(anyLot.code, "Lot label", 1);
    add("8901234567890", "Supplier barcode", 0);
    return out;
  }
  if (P === "rm" && m.item) {
    lots.filter((x) => x.type === "rm" && x.item === m.item).forEach((x) => add(x.code, db.rm[m.item!].n + (x.status === "used" ? " · empty" : x.loc !== db.loc ? " · " + x.loc : x.status === "hold" ? " · on hold" : ""), x.status === "ok" && x.loc === db.loc));
    const ol = lots.find((x) => x.type === "rm" && x.item !== m.item);
    if (ol) add(ol.code, db.rm[ol.item]?.n + " · wrong", 0);
    return out;
  }
  if (P === "fill") {
    lots.filter((x) => x.type === "sfg").forEach((x) => add(x.code, (db.sfg[x.item]?.short ?? "") + " base" + (x.status === "used" ? " · empty" : x.status === "hold" ? " · QC" : x.loc !== db.loc ? " · " + x.loc : ""), x.avail > 0 && x.status === "ok" && x.loc === db.loc));
    return out;
  }
  if (P === "sfg" && f?.d.sku) {
    const want = db.sku[f.d.sku].sfg;
    lots.filter((x) => x.type === "sfg").forEach((x) => add(x.code, (db.sfg[x.item]?.short ?? "") + " base" + (x.status === "used" ? " · empty" : x.item !== want ? " · wrong" : x.status === "hold" ? " · QC" : ""), x.item === want && x.avail > 0 && x.status === "ok"));
    return out;
  }
  if (P === "pm" && f?.d.sku) {
    const want = db.sku[f.d.sku].pm;
    lots.filter((x) => x.type === "pm").forEach((x) => add(x.code, (db.pm[x.item] ?? "").replace("Empty ", ""), x.item === want));
    return out;
  }
  if (P === "fg" && f?.d.box) {
    const want = db.box[f.d.box].sku;
    lots.filter((x) => x.type === "fg" && db.sku[x.item]?.kind === "can").forEach((x) => add(x.code, (db.sku[x.item].n ?? "").replace("Mahek ", "") + " " + db.sku[x.item].size, x.item === want));
    return out;
  }
  if (P === "load" && f?.task.order) {
    const o = db.orders[f.task.order];
    o?.lines.forEach((ln) => ln.alloc.forEach((a) => add(a[0], "On this order", 1)));
    lots.filter((x) => x.type === "pb" && !o?.lines.some((ln) => ln.alloc.some((a) => a[0] === x.code))).slice(0, 3).forEach((x) => add(x.code, x.status === "incomplete" ? "Next batch" : "Not on order", 0));
  }
  return out;
}

/** Every team but loading: a code typed off the label, read like a scan, judged like one. */
export function submitTypedBox() {
  const sc = get().scan;
  const raw = (sc?.typed ?? "").trim();
  if (!sc || !raw) return;
  const code = sc.purpose === "lr" ? raw : typedCode(raw, get().db);
  /* The text stays: a code the server refuses comes back to the box to fix, not to an empty one. */
  void doScan(code);
}

/** Loading: a code typed off the label, or sent by a gun into the Type box: read like a scan, judged like one. */
export function submitTyped(raw: string) {
  const sc = get().scan;
  raw = raw.trim();
  if (!sc || !raw) return;
  intake(sc.purpose === "lr" ? raw : typedCode(raw, get().db));
}

/**
 * Every scan arrives here — the camera, a scanning gun, a tapped test label.
 * LOADING TAKES THEM IN A LINE, in the order they were made. On a lorry the
 * whole line goes to the server as one call and is judged there in order, so
 * a loader faster than the Wi-Fi is never waiting on one label at a time;
 * anything else is read as it always was.
 */
export function intake(code: string) {
  const sc = get().scan;
  if (!sc) return;
  if (sc.purpose !== "load") return void doScan(code);
  /* A refused box is never scanned past: nothing counts until the loader has seen why. */
  if (halted()) {
    buzz("bad");
    beep("bad");
    return showToast("Not counted. Tap the card first, then scan it again.", "warn");
  }
  const f = get().flow;
  if (f && isLorryTask(f.task) && !rt.noBatch) return lorryIntake(code);
  rt.scanQ.push({ code, at: Date.now() });
  void pumpScans();
}

/** A scan changed the factory's data on the server: fetched a moment after loading pauses, never while a scan waits for it. */
export function refreshSoon() {
  clearTimeout(rt.staleTimer);
  rt.staleTimer = setTimeout(() => void poll(), 3000);
}

/** The loading scan screen is waiting on the loader: a refusal, a lorry to pick, an override, or how many to load from a lot. */
export function halted(): boolean {
  const st = get();
  return !!st.scan?.res || !!st.lorry.res || !!st.lorry.ask || !!st.lorry.pick || !!st.sheet;
}

export async function pumpScans() {
  if (rt.scanRunning) return;
  rt.scanRunning = true;
  try {
    while (rt.scanQ.length && get().scan?.purpose === "load" && !halted()) {
      /* A lorry's scans never come through here — they are judged on the phone (`lorryIntake`). An order's do, one at a time. */
      await doScan(rt.scanQ.shift()!.code);
      await new Promise<void>((done) => set({}, done));
      if (!halted()) continue;
      /* What came in behind it is not counted: the loader is told how many, to scan them again. */
      const dropped = rt.scanQ.length;
      rt.scanQ = [];
      alarm(dropped);
    }
  } finally {
    rt.scanRunning = false;
  }
}

/** A box that went on: a band over the camera and a short buzz. Nothing to tap — the next scan is taken at once. */
export function fed(tone: "ok" | "warn" | "bad", code: string, title: string, text: string) {
  const sc = get().scan;
  if (!sc) return;
  buzz(tone);
  set({ scan: { ...sc, res: null, typed: sc.typed != null ? "" : sc.typed, feed: { tone, code, title, text, at: Date.now() } } });
}

/** A refused loading scan: a long buzz and the reason said out loud, for a loader who is not looking at the phone. */
export function alarm(dropped: number) {
  const st = get(), sc = st.scan;
  if (sc && dropped) set({ scan: { ...sc, dropped } });
  const said = st.lorry.res?.tone === "bad" ? st.lorry.res.title : sc?.res && !sc.res.ok ? sc.res.title : null;
  if (!said) {
    if (dropped) showToast(dropped + (dropped === 1 ? " scan was" : " scans were") + " not counted. Scan " + (dropped === 1 ? "it" : "them") + " again after this.", "warn");
    return;
  }
  buzz("bad");
  try {
    void Speech.stop();
    Speech.speak(said, { language: LANG_SPEECH[st.lang], rate: 0.95 });
  } catch {
    /* No voice on this phone: the buzz and the red card still say it. */
  }
}

/** The loader has read the refusal: the camera and the gun count again. */
export function clearRefusal() {
  const sc = get().scan;
  setLorry({ res: null });
  if (sc) set({ scan: { ...sc, res: null, dropped: 0 } });
}

/** How far the loading has got, for the band over the camera. */
export function loadCount(): string {
  const st = get(), f = st.flow;
  if (f && isLorryTask(f.task)) {
    const l = st.lorry.board?.lorry;
    return l ? nf(l.loaded) + " of " + nf(l.target) + " loaded" : "";
  }
  const n = st.board?.boxes.length ?? 0;
  return n ? n + (n === 1 ? " box" : " boxes") + " on this order" : "";
}

/** Where the scan screen stands, for telling what a scan did to it. */
export function scanMoment(): ScanMoment {
  const st = get();
  return { open: !!st.scan, route: st.route, res: st.scan?.res, feed: st.scan?.feed, lorryRes: st.lorry.res, half: st.lorry.half };
}

/**
 * Every scan, read and then SOUNDED: the beep comes with the answer, from what
 * the answer changed. What the phone judges by itself is answered before
 * `readScan` first waits, so it is sounded there and then, ahead of the redraw.
 */
export async function doScan(code: string, manual?: boolean) {
  const before = scanMoment();
  const reading = readScan(code, manual);
  const now = scanTone(before, scanMoment());
  if (now) beep(now);
  try {
    await reading;
  } finally {
    const tone = now ? null : scanTone(before, scanMoment());
    if (tone) beep(tone);
  }
}

export async function readScan(code: string, manual?: boolean) {
  const st = get(), sc = st.scan;
  if (!sc || sc.res) return;
  if (st.lorry.res || st.lorry.pick || st.lorry.ask) return;
  if (sc.purpose === "load" && st.flow && isLorryTask(st.flow.task)) return lorryScanCode(code);
  const findable = boxCode(code) ?? stickerCode(code);
  if (sc.purpose === "home" && st.me?.dispatch && findable) return lorryFindCode(findable);
  if (sc.purpose === "lr") {
    const lr = st.lr;
    const no = code.trim().toUpperCase().slice(0, 40);
    if (lr) set({ lr: { ...lr, f: { ...lr.f, lrNo: no }, read: { ...lr.read, lrNo: false }, err: null } });
    set({ scan: null });
    return showToast("LR number " + no);
  }
  const box = boxCode(code);
  if (box && (sc.purpose === "load" || sc.purpose === "home")) return scanBoxLabel(box);
  if (sc.purpose === "load" && st.flow?.task.order && !lotGiven(floor(), st.flow.task.order, code)) return allocateLot(code, manual);
  if (sc.purpose === "drum") {
    beep("heard");
    try {
      const r = await call("drumLookup", code);
      if (r.ok) {
        set({ scan: null, route: "drum", drum: { lot: r.lot, limits: r.limits, kg: null, key: mintDrumKey(), ask: null, err: null, saving: false, saved: null } });
      } else {
        const seen = r.existing?.length ? " Recorded: " + r.existing.map((e) => e.label + (e.seq ? " (drum " + e.seq + ")" : "")).join(", ") + "." : "";
        set({ scan: { ...sc, res: { ok: false, code, title: r.title, text: r.text + seen, fix: r.fix } } });
      }
    } catch (e) {
      set({ scan: { ...sc, res: trouble(e, { ok: false, code, title: "No network", text: "We could not check this label.", fix: "Check the Wi-Fi, then scan again. Nothing was saved." }) } });
    }
    return;
  }
  if (sc.purpose === "badge") {
    beep("heard");
    try {
      const r = await call("findBadge", code);
      const res: ScanResult = r.ok
        ? { ok: true, code, kind: "emp", emp: r.who.key }
        : { ok: false, code, title: "This badge does not work", text: "This badge is old.", fix: "Ask HR for a new badge. Or type your mobile number." };
      if (r.ok) set({ pinFor: r.who });
      set({ scan: { ...sc, res } });
    } catch (e) {
      set({ scan: { ...sc, res: trouble(e, { ok: false, code, title: "No network", text: "We could not check the badge.", fix: "Check the Wi-Fi, or type your mobile number." }) } });
    }
    return;
  }
  const r = resolveScan(code, { db: floor(), purpose: sc.purpose, meta: sc.meta, area: st.me?.head ? "head" : st.me?.area, areas: st.me && !st.me.head ? myDepts(st.me) : undefined, task: st.flow?.task, d: st.flow?.d });
  /* Start a filling: a tank that can be filled from opens New filling at
     once — the lot card and its "Fill from this lot" are the long way round.
     One that cannot says why, in the words the lot card uses. */
  if (sc.purpose === "fill" && r.ok) {
    const fl = fillFromLot(st.me!, floor(), code);
    if (fl?.ok) return openFill(code);
    const why = fl ?? { title: "This is not a base-liquid tank", text: "We cannot fill from this label." };
    return set({ scan: { ...sc, res: { ok: false, code, title: why.title, text: why.text, fix: "Scan another tank, or ask your supervisor." } } });
  }
  set({ scan: { ...sc, res: { ...r, manual: !!manual } } });
}

export function acceptScan() {
  const st = get(), sc = st.scan!, r = sc.res!, P = sc.purpose, m = sc.meta;
  if (!r.ok) return;
  /* A box is counted the moment the server says so: on the lorry the scanner stays open for the next one. */
  if (r.kind === "box") return set({ scan: P === "load" ? { ...sc, res: null } : null });
  if (r.kind === "emp") {
    const who = st.pinFor;
    return set({ scan: null, pin: "", pinErr: "", signStep: who?.hasPin && !who.pinLocked ? "pin" : "otp", phone: who?.ph ?? "" }, () => {
      if (who && (!who.hasPin || who.pinLocked)) void sendCode(true);
    });
  }
  if (P === "home") {
    set({ scan: null });
    if (r.kind === "task") return startTask(r.task);
    if (r.kind === "info" || r.kind === "lot") {
      const x = floor().lots[r.lot];
      return showToast(lotName(floor(), x) + " · " + nf(x.avail) + " " + lotUnit(floor(), x) + " left");
    }
    return;
  }
  if (r.kind !== "lot") return;
  const f: Flow = { ...st.flow!, d: { ...st.flow!.d } };
  const d = f.d;
  const x = floor().lots[r.lot];
  const db = floor();
  if (P === "rm") {
    d.rm = (d.rm ?? []).map((q, i) => (i === m.idx ? { ...q, lot: r.lot, manual: !!r.manual } : q));
    set({ flow: f, scan: null }, () => rmKp(m.idx!));
    return;
  }
  if (P === "sfg") { d.sfg = r.lot; d.sfgManual = !!r.manual; }
  if (P === "pm") { d.pm = r.lot; d.pmManual = !!r.manual; }
  if (P === "fg") d.fg = (d.fg ?? []).concat([{ lot: r.lot, manual: !!r.manual }]);
  if (P === "load") {
    const a = db.orders[f.task.order!].lines.reduce<[string, number][]>((acc, ln) => acc.concat(ln.alloc), []).find((z) => z[0] === r.lot)!;
    d.loads = { ...(d.loads ?? {}), [r.lot]: null };
    if (r.manual) d.loadsManual = { ...(d.loadsManual ?? {}), [r.lot]: true };
    set({ flow: f, scan: null }, () =>
      openKp({
        l: "How many did you load from " + r.lot + "?", unit: lotUnit(db, x), v: null, max: a[1], maxL: "This order takes " + a[1] + " from this lot. Do not load more.",
        quick: [{ l: "All " + a[1], v: a[1] }],
        set: (v) => setD((dd) => { dd.loads = { ...(dd.loads ?? {}), [r.lot]: v }; }),
      }),
    );
    return;
  }
  set({ flow: f, scan: null });
}

/** How much of drum i was poured. The quick answer is what is still owed of
    this material, or all of the drum where the drum holds less — and taking
    a drum to empty with the sheet still short opens the next drum's row. */
export function rmKp(i: number) {
  const db = floor(), d = get().flow!.d, q = d.rm![i];
  const x = q.lot ? db.lots[q.lot] : undefined;
  const nm = db.rm[q.item]?.n ?? q.item;
  const p = rmPlan(d, i);
  const quick = x && x.avail < p.rest
    ? [{ l: "All of this drum · " + nf(x.avail) + " L", v: x.avail }]
    : p.rest > 0 ? [{ l: (p.others ? "The rest · " : "As on sheet · ") + nf(p.rest) + " L", v: p.rest }] : [];
  openKp({
    l: "How much " + nm + " did you pour?", unit: "L", v: q.qty, max: x ? x.avail : null, maxL: x ? "Only " + nf(x.avail) + " L in this lot" : "",
    quick,
    set: (v) => setD((z) => {
      z.rm = z.rm!.map((r, j) => (j === i ? { ...r, qty: v } : r));
      const after = rmPlan(z, i);
      if (x && v >= x.avail && after.poured < after.need && after.last) z.rm = addRmDrum(z.rm, i);
    }),
  });
}

export function manualPick() {
  const st = get(), sc = st.scan!, P = sc.purpose, db = floor(), f = st.flow!;
  const lots = Object.values(db.lots);
  let pool: Lot[] = [];
  if (P === "rm") pool = lots.filter((x) => x.type === "rm" && x.item === sc.meta.item && !(f.d.rm ?? []).some((r, i) => i !== sc.meta.idx && r.lot === x.code));
  if (P === "sfg") pool = lots.filter((x) => x.type === "sfg" && x.item === db.sku[f.d.sku!].sfg);
  if (P === "pm") pool = lots.filter((x) => x.type === "pm" && x.item === db.sku[f.d.sku!].pm);
  if (P === "fg") pool = lots.filter((x) => x.type === "fg" && x.item === db.box[f.d.box!].sku);
  if (P === "load") pool = db.orders[f.task.order!].lines.reduce<Lot[]>((a, ln) => a.concat(ln.alloc.map((z) => db.lots[z[0]]).filter(Boolean)), []);
  const sheet: TilesSheet = {
    type: "tiles",
    title: "Pick from photos",
    sub: "Use this only if the label is torn. Your supervisor will see this.",
    groups: [{ title: "Here at " + db.loc, cols: 2, items: pool.filter((x) => x.status === "ok" && x.loc === db.loc && x.avail > 0).map((x) => ({ l: x.code, sub: nf(x.avail) + " " + lotUnit(db, x) + " left", art: lotArt(x, 56), v: x.code })) }],
    pick: (v) => {
      set({ sheet: null });
      void doScan(v, true);
    },
  };
  set({ sheet });
}

/* ---------------------------------------------------------------- scan */

/** The camera's answer. No camera, or none allowed, opens straight in Type mode — once; "Scan instead" is not bounced back. */
export function camState(s: "live" | "none" | "denied") {
  set((st) => {
    const sc = st.scan;
    const toType = !!sc && (s === "none" || s === "denied") && sc.typed == null && !sc.camAsked;
    return { cam: s, scan: toType ? { ...sc!, typed: "" } : sc };
  });
}

/** Back to the camera from Type mode. The typed text is dropped; the camera is not offered Type mode again on its own. */
export function scanInstead(openSettings?: boolean) {
  const sc = get().scan;
  if (!sc) return;
  if (openSettings && get().cam === "denied") void Linking.openSettings().catch(() => undefined);
  set({ scan: { ...sc, typed: null, camAsked: true } });
}

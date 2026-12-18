import { AppState } from "react-native";
import { keepScans } from "../db/keep";
import { readScans } from "../db/rows";
import * as Speech from "expo-speech";
import type { FactoryData, LorryBatch, LorryBatchResult, LorryBoard, LorryHalf, Task, Team } from "@/lib/factory/types";
import { type LoadingPack, type LocalJudgement, applyLocal, bumpLorry, halfOf, judgeLorryScan, sayLocal, settle } from "@/lib/factory/lorry-judge";
import { hhmm } from "@/lib/factory/time";
import { isLorryTask } from "@/lib/factory/rules";
import { type Flow, LORRY0, type LorryOut, type LorryUi, type Missed, load, mintKey, save, scanId } from "../model";
import { LANG_SPEECH, LORRY_BATCH, NEW_LORRY } from "./constants";
import { NotReceived, trouble, call } from "../api";
import { beep } from "../beep";
import { buzz } from "../camera";
import { fed, refreshSoon } from "./scan";
import { floor, showToast, taskById } from "./floor";
import { get, set } from "../state/store";
import { rt } from "../state/runtime";
import { startTask } from "./job";

/* ================================================================ loading a lorry
 * The transport is chosen once, on Home, and never asked again. Tapping it
 * opens its loading straight away; the job is made on the server at the
 * first scan, so only looking starts nothing. Every scan goes to the server,
 * which picks the order the box goes onto and has the ERP Dispatch desk judge
 * it there (lib/factory/lorry.ts). The loader never sees an order.
 */
export function setLorry(p: Partial<LorryUi>) {
  set((st) => ({ lorry: { ...st.lorry, ...p } }));
}

/** The box or sticker now waiting for its other half — or none. */
export function setHalf(h: LorryHalf | null) {
  rt.held = h;
  if (!rt.scanRunning && !rt.scanQ.length) rt.packHeld = h?.code ?? null;
  setLorry({ half: h });
}

/** A board from the server: drawn, and the lorry's counts put back into the floor data the steps check. */
export function applyLorry(key: string, board: LorryBoard | null, data?: FactoryData | null) {
  packSoon(key);
  /* Scans still on the phone are not on the server's board: its boxes and overrides are drawn, the counts stay the phone's. */
  if (scansWaiting(key))
    return set((st) => (board ? { lorry: { ...st.lorry, board: { ...board, lorry: st.db?.lorries?.[key] ?? board.lorry } } } : null));
  set((st) => {
    const base = data ?? st.db;
    if (!base) return null;
    const lorries = { ...(base.lorries ?? {}) };
    if (board?.lorry) lorries[key] = board.lorry;
    else if (board) delete lorries[key];
    return { db: { ...base, lorries }, lorry: { ...st.lorry, board: board ?? st.lorry.board } };
  });
}

/** Opening a transport: its running job, or one the first scan makes. `thenScan` is a box already in hand. */
export function openLorry(key: string, thenScan?: string) {
  const st = get(), db = floor(), me = st.me!;
  const l = db.lorries?.[key];
  if (!l) return showToast("Nothing left for this transport. Pull down to refresh.", "warn");
  if (l.sent) return showToast("Loaded and sent. The office verifies it now.");
  const running = l.task ? taskById(l.task) : undefined;
  rt.held = null;
  if (rt.pack?.key !== key) rt.pack = packFromPhone(key);
  rt.packHeld = null;
  set({ lorry: { ...LORRY0, missed: load<Missed[]>(me.key, "lorry.missed", []) } });
  if (running) startTask(running.id);
  else {
    const crew = db.teams.dispatch ?? { owner: null, op: null, helpers: [], ver: null };
    const team: Team = { owner: me.key, op: crew.op && crew.op !== me.key ? crew.op : null, helpers: crew.helpers.filter((h) => h !== me.key), ver: crew.ver };
    const t: Task = { id: NEW_LORRY + key, proc: "dispatch", item: key, due: hhmm(new Date()), status: "ready", team };
    set({ flow: { task: t, step: 0, d: { team, down: null, downR: null, downMin: null, lorry: key }, key: mintKey("LORRY") } });
  }
  void refreshLorry(key);
  if (thenScan) set({ scan: { purpose: "load", meta: {}, res: null, torch: false }, cam: "wait" }, () => void lorryScanCode(thenScan));
}

/**
 * The pack this phone kept for a lorry, moved on by every scan of it still in
 * the outbox — so a lorry reopened offline is judged as it stands on the
 * phone, not as the office last saw it.
 */
export function packFromPhone(key: string): LoadingPack | null {
  const me = get().me?.key;
  if (!me) return null;
  let p = load<LoadingPack | null>(me, "pack." + key, null);
  if (!p || p.key !== key) return null;
  let held: string | null = null;
  try {
    for (const x of outbox()) {
      if (x.key !== key || !x.local) continue;
      const j = judgeLorryScan(p, x.code, x.held ?? held);
      p = applyLocal(p, j);
      held = j.held;
    }
  } catch {
    return null;
  }
  return p;
}

export async function refreshLorry(key?: string) {
  const k = key ?? get().flow?.task.item;
  if (!k) return;
  try {
    applyLorry(k, await call("lorryBoard", k));
  } catch (e) {
    if (!(e instanceof NotReceived)) throw e;
  }
}

/** The first scan made the lorry's job on the server: the screen carries on as that job. */
export function adoptLorryJob(id: string, data: FactoryData | null) {
  const f = get().flow;
  if (!f || !f.task.id.startsWith(NEW_LORRY)) return;
  const real = (data ?? floor()).tasks.find((x) => x.id === id);
  const task: Task = real ? { ...real, team: f.d.team } : { ...f.task, id };
  const flow: Flow = { ...f, task, key: mintKey(id) };
  set((st) => ({ flow, drafts: { ...st.drafts, [id]: flow }, started: { ...st.started, [id]: 1 } }));
}

/** A box or lot label on the lorry: the server picks the order and the desk judges it. */
export async function lorryScanCode(code: string) {
  if (rt.noBatch) return lorryScanOne(code);
  return lorryIntake(code);
}

/** How many of this lorry's scans are still on the phone. */
export function scansWaiting(key: string | undefined): number {
  return key ? outbox().filter((x) => x.key === key).length : 0;
}

/**
 * A label read on the lorry, OFFLINE FIRST: judged against the pack, its
 * answer sounded now, the scan put on disk, and the sender woken. A refusal
 * is said loudly and listed — it never stops the next scan.
 */
export function lorryIntake(code: string) {
  const f = get().flow;
  if (!f || !isLorryTask(f.task)) return;
  const key = f.task.item!;
  const before = rt.packHeld;
  const pack = rt.pack?.key === key ? rt.pack : null;
  let j: LocalJudgement | null = null, us = 0;
  if (pack) {
    try {
      const t0 = performance.now();
      j = judgeLorryScan(pack, code, before);
      us = Math.round((performance.now() - t0) * 1000);
      rt.pack = applyLocal(pack, j);
      rt.packSeq++;
    } catch {
      j = null;
    }
  }
  const item: LorryOut = { id: scanId(), key, code: j?.code || code.trim(), at: Date.now(), held: before, local: j && pack ? { result: j.result, line: j.line, why: j.why, us, packAt: pack.at } : null };
  setOutbox([...outbox(), item]);
  sayScan(item, j, pack);
  void pumpOut();
}

/**
 * The phone's answer, said: a band and a beep, a held half, or a refusal listed
 * and spoken. THE BEEP IS FIRST: the scan is already on the disk, and the
 * counts below are another write and a redraw the loader need not wait for.
 */
export function sayScan(item: LorryOut, j: LocalJudgement | null, pack: LoadingPack | null) {
  const s = sayLocal(j);
  const tone = j?.result === "half" || s.tone === "ok" ? "ok" : s.tone === "bad" ? "bad" : "warn";
  beep(tone);
  if (j) {
    rt.packHeld = j.held;
    rt.held = halfOf(j.held);
    setLorry({ half: rt.held });
  }
  if (j?.result === "accepted" && pack) bumpBoard(item.key, pack, j);
  if (j?.result === "half") {
    buzz("ok");
    const sc = get().scan;
    if (sc) set({ scan: { ...sc, res: null, typed: sc.typed != null ? "" : sc.typed, feed: undefined } });
    return;
  }
  if (s.tone === "bad") {
    const short = j?.why === "mismatch" ? (get().lorry.board?.lorry?.items ?? []).filter((i) => i.loaded < i.target).map((i) => ({ sku: i.sku, label: i.label })) : null;
    return missScan({ id: item.id, key: item.key, code: item.code, title: s.title, text: s.text, fix: s.fix, at: Date.now(), late: false, override: short?.length ? short : null }, true);
  }
  fed(tone, item.code, s.title, s.text);
}

/** A box the phone put on: the lorry's counts move now, on the screen and in the floor data the steps read. */
export function bumpBoard(key: string, pack: LoadingPack, j: LocalJudgement) {
  set((st) => {
    const b = st.lorry.board, base = st.db;
    const lorry = b?.lorry && b.lorry.key === key ? bumpLorry(b.lorry, pack, j) : null;
    const inDb = base?.lorries?.[key];
    return {
      lorry: lorry ? { ...st.lorry, board: { ...b!, lorry } } : st.lorry,
      db: base && inDb ? { ...base, lorries: { ...base.lorries, [key]: bumpLorry(inDb, pack, j) } } : base,
    };
  });
}

/** A scan that was not counted: listed for the loader, spoken, and buzzed long — and the next scan is taken at once. `beeped`: the caller has sounded it already. */
export function missScan(m: Missed, beeped = false) {
  const me = get().me?.key;
  set((st) => {
    const missed = [m, ...st.lorry.missed.filter((x) => x.id !== m.id)].slice(0, 100);
    if (me) save(me, "lorry.missed", missed);
    return { lorry: { ...st.lorry, missed } };
  });
  const here = get().scan?.purpose === "load" && get().flow?.task.item === m.key;
  if (here) fed("bad", m.code, m.title, m.text);
  else showToast((m.late ? "Not counted by the office: " : "Not counted: ") + m.code + " — " + m.title, "warn");
  /* Sent with the app put away: it is on the list for when the loader looks, and a phone in a pocket does not speak. */
  if (AppState.currentState === "background") return;
  buzz("bad");
  if (!beeped) beep("bad");
  try {
    void Speech.stop();
    Speech.speak((m.late ? "Office says: " : "") + m.title, { language: LANG_SPEECH[get().lang], rate: 0.95 });
  } catch {
    /* No voice on this phone: the buzz and the list still say it. */
  }
}

/** The loader has set those boxes aside: the list for this lorry is cleared. */
export function clearMissed(key: string) {
  const me = get().me?.key;
  set((st) => {
    const missed = st.lorry.missed.filter((x) => x.key !== key);
    if (me) save(me, "lorry.missed", missed.length ? missed : null);
    return { lorry: { ...st.lorry, missed, missedOpen: false } };
  });
}

/** The job a lorry's scans go to: the one this screen is on, else the one the floor data names. */
export function lorryTaskOf(key: string): string | null {
  const f = get().flow;
  if (f && f.task.item === key && !f.task.id.startsWith(NEW_LORRY)) return f.task.id;
  return get().db?.lorries?.[key]?.task ?? null;
}

/** Try the outbox again shortly: no network, or the server busy. */
export function outSoon(ms = 5000) {
  clearTimeout(rt.outTimer);
  rt.outTimer = setTimeout(() => void pumpOut(), ms);
}

/**
 * THE SENDER. One lorry at a time, oldest first, up to LORRY_BATCH in a call,
 * judged on the server in `follow` mode. A scan leaves the outbox only once
 * the server has answered it; anything else — no network, a timeout, being
 * signed out, the server failing to judge — stays and goes again.
 */
export async function pumpOut() {
  if (rt.outRunning || !get().me || !outbox().length) return;
  if (get().net === "offline") return outSoon(15_000);
  rt.outRunning = true;
  try {
    while (outbox().length && get().me) {
      const key = outbox()[0].key;
      const items = outbox().filter((x) => x.key === key).slice(0, LORRY_BATCH);
      let r: LorryBatch;
      try {
        r = await call("lorryScanBatch", key, lorryTaskOf(key), items[0].held, items.map((x) => ({ id: x.id, code: x.code, at: new Date(x.at).toISOString(), local: x.local, held: x.held })), [], { follow: true });
      } catch (e) {
        if (!(e instanceof NotReceived)) throw e;
        return outSoon();
      }
      const byId = new Map(items.map((x) => [x.id, x]));
      const done = new Set<string>();
      const retry = new Set<string>();
      for (const x of r.results) {
        /* Signed out, or the server could not judge it: not an answer — it goes again. */
        if (!x.ok && (x.title === "Please sign in again" || /could not (check|be read)/.test(x.text))) {
          const it = byId.get(x.id);
          if (it && (it.tries ?? 0) < 5) {
            retry.add(x.id);
            continue;
          }
        }
        done.add(x.id);
      }
      setOutbox(outbox().filter((x) => !done.has(x.id)).map((x) => (retry.has(x.id) ? { ...x, tries: (x.tries ?? 0) + 1 } : x)));
      if (r.task && /^T-/.test(r.task) && get().flow?.task.item === key) adoptLorryJob(r.task, r.data);
      for (const x of r.results) if (done.has(x.id)) settleScan(key, byId.get(x.id), x);
      /* Caught up on this lorry: the server's board is now the truth, and the pack is read again from it. */
      if (!scansWaiting(key)) applyLorry(key, r.board, r.data);
      if (!done.size) return outSoon(10_000);
    }
  } finally {
    rt.outRunning = false;
  }
}

/** The server's answer to a scan the loader has long moved past: quiet if it agrees, loud if it will not count it. */
export function settleScan(key: string, it: LorryOut | undefined, r: LorryBatchResult) {
  if (r.ok && r.stale) refreshSoon();
  const how = settle(it?.local?.result ?? null, r);
  if (how === "quiet") return;
  if (how === "counted") {
    if (r.ok && get().scan?.purpose === "load" && get().flow?.task.item === key) {
      fed(r.tone, r.code, r.title, r.message);
      beep(r.tone);
    }
    return;
  }
  const pair = r.ok;
  missScan({
    id: r.id, key, code: r.code, at: Date.now(), late: true,
    title: pair ? "Scan the box and its sticker again" : r.title,
    text: pair ? "The office could not finish this pair." : r.text,
    fix: pair ? "Scan both again." : r.fix,
    override: pair ? null : r.override,
  });
}

/** The lorry's loading pack, read again a moment after the lorry last changed — never mid-burst. */
export function packSoon(key: string) {
  if (rt.noPack) return;
  clearTimeout(rt.packTimer);
  rt.packTimer = setTimeout(() => void loadPack(key), 1500);
}

export async function loadPack(key: string) {
  if (get().flow?.task.item !== key) return;
  /* A pack read while scans are still on the phone would not carry them: wait until the office has them all. */
  if (rt.noPack || rt.scanRunning || rt.scanQ.length || scansWaiting(key)) return packSoon(key);
  const seq = rt.packSeq;
  try {
    const p = await call("lorryPack", key);
    /* A scan was judged while this was on its way: the pack it judged against is newer than this one. */
    if (seq !== rt.packSeq || get().flow?.task.item !== key || scansWaiting(key)) return;
    rt.pack = p;
    /* Kept on the phone: a lorry opened again with no signal is still judged here. */
    const who = get().me;
    if (p && who) save(who.key, "pack." + key, p);
    rt.packHeld = rt.held?.code ?? null;
  } catch (e) {
    if (e instanceof NotReceived && e.message === "unknown-op") rt.noPack = true;
  }
}

/** One label, one round trip — for a server that has no batch op yet. */
export async function lorryScanOne(code: string) {
  const st = get(), f = st.flow;
  if (!f || !isLorryTask(f.task) || st.lorry.busy) return;
  const key = f.task.item!;
  setLorry({ busy: true });
  beep("heard");
  try {
    const r = await call("lorryScan", key, code, f.task.id.startsWith(NEW_LORRY) ? null : f.task.id, rt.held?.code ?? null);
    applyLorry(key, r.board, r.ok ? r.data : null);
    if (r.task) adoptLorryJob(r.task, r.ok ? r.data : null);
    setLorry({ busy: false });
    /* The server says which half, if any, the next scan goes with. */
    setHalf(r.half ?? null);
    /* What went on is a band and a buzz; only a refusal stops the loader. */
    if (r.ok && r.stale) refreshSoon();
    if (r.ok && r.half) {
      buzz("ok");
      const sc = get().scan;
      if (sc) set({ scan: { ...sc, res: null, typed: sc.typed != null ? "" : sc.typed, feed: undefined } });
    } else if (r.ok) fed(r.tone, r.code, r.title, r.message);
    else if (r.repeat) fed("warn", r.code, "Already on — not counted again", r.text);
    else setLorry({ res: { tone: "bad", code: r.code, title: r.title, text: r.text, fix: r.fix, override: r.override } });
  } catch (e) {
    setLorry({ busy: false });
    if (!(e instanceof NotReceived)) throw e;
    setLorry({ res: trouble(e, { tone: "bad", code, title: "No network", text: "This label is not counted yet.", fix: "Check the Wi-Fi, then scan the same label again. It will not be counted twice." }) });
  }
}

/** A box scanned on Home: one lorry needs it — open that lorry with the box on; several — ask which. */
export async function lorryFindCode(code: string) {
  const sc = get().scan;
  if (!sc) return;
  const fail = (title: string, text: string, fix: string) => set({ scan: { ...sc, res: { ok: false, code, title, text, fix } } });
  beep("heard");
  try {
    const r = await call("lorryFind", code);
    if (!r.ok) return fail(r.title, r.text, r.fix);
    if (r.lorries.length === 1) {
      set({ scan: null });
      return openLorry(r.lorries[0].key, code);
    }
    setLorry({ pick: { code, name: r.name, lorries: r.lorries } });
  } catch (e) {
    if (!(e instanceof NotReceived)) throw e;
    fail("No network", "We could not check this box.", "Check the Wi-Fi, then scan it again.");
  }
}

export async function lorryUnloadBox(id: string) {
  const f = get().flow;
  if (!f || !isLorryTask(f.task)) return;
  try {
    const r = await call("lorryUnload", f.task.item!, id);
    applyLorry(f.task.item!, r.board);
    showToast(r.ok ? r.message : r.text, r.ok ? "ok" : "warn");
  } catch (e) {
    if (!(e instanceof NotReceived)) throw e;
    showToast("No network. Nothing was changed.", "warn");
  }
}

export async function lorryAsk() {
  const f = get().flow, a = get().lorry.ask;
  if (!f || !a || a.busy) return;
  if (!a.sku) return setLorry({ ask: { ...a, err: "Choose which item this box goes in place of." } });
  if (a.reason.trim().length < 10) return setLorry({ ask: { ...a, err: "Say why, in a sentence: who agreed, and what the customer was told." } });
  setLorry({ ask: { ...a, busy: true, err: "" } });
  try {
    const r = await call("lorryOverride", f.task.item!, a.code, a.sku, a.reason);
    if (!r.ok) return setLorry({ ask: { ...a, busy: false, err: r.error } });
    applyLorry(f.task.item!, r.board);
    setLorry({ ask: null, res: null });
    showToast(r.message);
  } catch (e) {
    if (!(e instanceof NotReceived)) throw e;
    setLorry({ ask: { ...a, busy: false, err: "No network. Try again." } });
  }
}

/** Approve at once; Decline asks for the note first, and the second press sends it. */
export async function lorryDecide(id: string, approve: boolean) {
  const f = get().flow, dec = get().lorry.decline;
  if (!f) return;
  const note = approve ? null : dec?.id === id ? dec.note : "";
  if (!approve && !note?.trim()) return setLorry({ decline: { id, note: note ?? "" } });
  try {
    const r = await call("lorryDecide", f.task.item!, id, approve, note);
    if (!r.ok) return showToast(r.error, "warn");
    applyLorry(f.task.item!, r.board);
    setLorry({ decline: null });
    showToast(r.message);
  } catch (e) {
    if (!(e instanceof NotReceived)) throw e;
    showToast("No network. Nothing was changed.", "warn");
  }
}

/** Whether any order on this lorry has dispatch stickers with ids: those load by box and sticker. */
export function lorryStickered(): boolean {
  return !!get().lorry.board?.stickers?.length;
}

/** The loading scans on this phone not yet with the office — every lorry, oldest first. */
export function outbox(): LorryOut[] {
  const me = get().me?.key ?? "";
  if (!rt.ob || rt.ob.me !== me) rt.ob = { me, items: me ? readScans(me) : [] };
  return rt.ob.items;
}
export function setOutbox(v: LorryOut[]) {
  const me = get().me?.key ?? "";
  const was = outbox();
  rt.ob = { me, items: v };
  if (me) keepScans(me, was, v);
}

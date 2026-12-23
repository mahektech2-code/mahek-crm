"use client";

import { Component, type CSSProperties, type ReactNode } from "react";
import { L, STEP_T, type Lang, type Words } from "@/lib/factory/i18n";
import {
  worksIn,
  myDepts,
  inDept,
  DEPT_TINT,
  activeDept,
  downCheck,
  addRmDrum,
  removeRmDrum,
  rmPlan,
  batchLitres,
  recipeLines,
  recipeProblem,
  recipeRm,
  jobStatus,
  lotName,
  lotUnit,
  mixDeviation,
  mayCancelTask,
  clampBatches,
  stepBatches,
  CANCEL_REASONS,
  mixMade,
  nf,
  resolveScan,
  startsOwnBatch,
  startsOwnFill,
  fillFromLot,
  fillStartQty,
  fillableLots,
  fifoCanLot,
  fillBoxOptions,
  fillBoxPlan,
  FILL_FROM_LOT_MAX,
  shortDay,
  skuPackLine,
  emptyPackHere,
  packFromLot,
  packNeeds,
  packStartQty,
  emptyBoxShort,
  PACK_FROM_LOT_MAX,
  stepCheck,
  taskCode,
  taskName,
  typedCode,
  taskTarget,
  boxCode,
  stickerCode,
  lotGiven,
  isLorryTask,
  isOrderLoad,
  lorryLeft,
  lorryName,
  stepsOf,
  type ScanMeta,
  type ScanPurpose,
  type ScanResult,
} from "@/lib/factory/rules";
import { CHECK_ITEMS, DOWN, MIX_BATCH_MAX, MIX_BATCH_MIN, MIX_BATCH_STEP, OFFLINE_HOURS, SUBMISSION_VERSION, type CheckStage, type CheckUnit, type QcLot, type Draft, type FactoryData, type LorryBoard, type LorryHalf, type Lot, type Proc, type ReqDept, type ReqItem, type ReqLine, type SubmitResult, HISTORY_DAYS, type HistoryKind, type HistoryItem, type HistoryMade, type HistoryOrder, type Task, type Team, type LtField, type LtLot } from "@/lib/factory/types";
import { clock12, clockText, dayLine, hhmm } from "@/lib/factory/time";
import { distanceWords, judgeReach, nearestFirst, pinsOfGodowns, reachMatches } from "@/lib/factory/reach-rules";
import type { RtGroup } from "@/lib/factory/types";
import { openDirections, watchFix, type GeoWatch } from "./geo";
import { addDays } from "@/lib/business-date";
import { boxesLoaded, EMPTY_TAB, firstTab, HISTORY_TABS, madeOn, tabCount, tabTotal, type HistoryTab } from "@/lib/factory/history-view";
import type { Me } from "@/lib/actions/factory";
import { trouble, call, NotReceived, PAGE_BUILD, watchBuild } from "./api";
import { art, ic, qr } from "./art";
import { avStyle, btn, card, initials, mono, msg, MsgBox, Pill, artWell, type Msg } from "./kit";
import { buzz, CameraScanner, GunInput, ScanField, shrinkPhoto } from "./camera";
import { dropPhoto, forget, keepPhoto, keptPhoto, load, mintKey, readNet, save, type Flow, type KpSheet, type Net, type PeopleSheet, type QItem, type ReasonSheet, type Res, type State, type TilesSheet, type Feed, mintDrumKey, type StockEntry, type QcEntry, type RtEntry, type LtEntry, mintCheckKey, type RecipeSheet, type FillSheet, type PackSheet, type ReqEntry, mintReqKey, type LorryUi, LORRY0 } from "./model";

/* ---------------------------------------------------------------------------
 * THE FACTORY APP — "Mahek Factory App" from the design, screen for screen.
 *
 * One task per screen, scan first, pictures before words, and nothing called
 * "Saved" until the server says so (PRD §4). The styles are the design's own
 * values, copied rather than approximated: this is a screen for somebody who
 * learns where a button is and stops reading, so moving one by a few pixels
 * between the design and the build is a regression, not a refinement.
 *
 * It is a class because the design is one — every handler reads the live
 * state the way the prototype's did, which is what kept the port faithful.
 * ------------------------------------------------------------------------- */

type Props = { initialMe: Me | null; initialData: FactoryData | null; dev: boolean };


/* Purchase requirement: each buying department, as the More row names it. */
const REQ_WORD: Record<ReqDept, string> = { mixing: "Mixing", filling: "Refilling", packing: "Packing" };

/* Stock check: how a unit and a kind of stock are said on the floor. */
const UNIT_WORD: Record<CheckUnit, string> = { Ltr: "litres", Pcs: "pieces", Cans: "cans", Boxes: "boxes" };
const UNIT_SHORT: Record<CheckUnit, string> = { Ltr: "L", Pcs: "pcs", Cans: "cans", Boxes: "boxes" };
const STAGE_WORD: Record<CheckStage, string> = { rm: "Raw material", sfg: "Semi-finished", fg: "Filled cans", pack: "Packed boxes" };
const MISMATCH_REASONS = ["Not entered yet", "Used in production", "Moved to another place", "Damaged or leaked", "Counted wrong before", "Not sure"];

const PC: Record<Proc, string> = { mixing: "flask", filling: "fill", packing: "box", dispatch: "truck" };
const LI: Record<Lang, number> = { en: 0, hi: 1, mr: 2 };
const LANG_SPEECH: Record<Lang, string> = { en: "en-IN", hi: "hi-IN", mr: "mr-IN" };
const boxesOn = (n: number) => n + (n === 1 ? " box" : " boxes") + " on this order";
const HELP: [string, string, string, string, string[]][] = [
  ["scan", "How to scan a label", "0:40", "qr", ["Hold the phone 20 cm from the label.", "Keep the QR inside the green box.", 'If it is torn, tap "Choose by photo".']],
  ["mixing", "Saving a mixing batch", "1:20", "flask", ["Scan each drum before you pour.", "Enter how many litres you poured.", "Read the tank gauge and enter litres made."]],
  ["filling", "Choosing the right can size", "0:50", "fill", ["Look at the task sheet for the size.", "Tap the same size picture.", "Scan the empty-can stack."]],
  ["packing", "Why some boxes wait", "0:45", "box", ["A batch is full at 50 boxes.", "Extra boxes wait.", "They wait for the next batch."]],
  ["dispatch", "Wrong lot warning", "0:35", "truck", ["Scan every pallet before loading.", "A red screen means stop.", "Load only the lots on the order."]],
  ["sync", "Waiting to send", "0:30", "clock", ["No network? Keep working.", "Your jobs wait on the phone.", "They send by themselves later."]],
];

/** A lorry opened before its first scan: the job is made on the server by that scan. */
const NEW_LORRY = "new-lorry:";

/* The Reached transporter screen scrolls in a flex column, where a fixed-height button is squeezed to its text (50 px became 23). */
const fixedBtn = (k: Parameters<typeof btn>[0], h?: number): CSSProperties => ({ ...btn(k, h), flexShrink: 0 });

export class FactoryApp extends Component<Props, State> {
  private ivs: number[] = [];
  private tt = 0;
  /* Loading scans waiting their turn: a gun scans faster than the server answers, and none may be lost to that. */
  private scanQ: string[] = [];
  /* The half of a box-and-sticker pair the next scan is sent with. Held here as well as in state: queued scans are sent back to back, before a render. */
  private held: LorryHalf | null = null;
  private scanRunning = false;
  private staleTimer: ReturnType<typeof setTimeout> | undefined;
  private ot = 0;
  private photoInput: HTMLInputElement | null = null;

  constructor(props: Props) {
    super(props);
    this.state = {
      lang: props.initialMe?.lang ?? "en",
      me: props.initialMe,
      db: props.initialData,
      signStep: "lang",
      phone: "",
      idErr: "",
      otp: "",
      otpErr: "",
      otpT: 0,
      otpTo: "",
      pinFor: null,
      pin: "",
      pinErr: "",
      newPin: "",
      newPin1: "",
      route: props.initialMe?.head ? "today" : "home",
      dept: null,
      scan: null,
      flow: null,
      result: null,
      sheet: null,
      net: "online",
      toast: "",
      toastTone: "ok",
      play: null,
      hf: "all",
      asg: null,
      started: {},
      drafts: {},
      results: {},
      queue: [],
      sending: false,
      busy: false,
      refreshing: false,
      lorry: LORRY0,
      clock: "",
      cam: "wait",
      drum: null,
      stock: null,
      qc: null,
      rt: null,
      lt: null,
      req: null,
      hist: null,
      newBuild: false,
    };
  }

  /* ================================================================ life */

  componentDidMount() {
    const lang = load<Lang | null>(null, "lang", null);
    /* OPENED WITH NO NETWORK: the page may be the service worker's copy from
       yesterday, so the person and the floor come from whichever is newer —
       what the page was rendered with, or what this phone last saved. */
    const cachedMe = load<Me | null>(null, "me", null);
    const me = this.state.me ?? (!navigator.onLine ? cachedMe : null);
    const cached = me ? load<FactoryData | null>(me.key, "data", null) : null;
    const db = this.state.db && cached ? (cached.at > this.state.db.at ? cached : this.state.db) : (this.state.db ?? cached);
    this.setState({
      clock: hhmm(new Date()),
      net: readNet(),
      signStep: lang ? "id" : "lang",
      lang: me?.lang ?? lang ?? "en",
      ...(me && db ? { me, db, route: me.head ? "today" : "home" } : null),
      ...(me ? this.restore(me.key) : null),
    } as Pick<State, "clock">, () => void this.flushQueue());
    watchBuild(() => this.setState({ newBuild: true }, () => this.maybeReload()));
    /* The app opens with no network because a service worker keeps its page
       and its scripts. Not in development, where it would serve yesterday's
       code to the person writing today's. */
    if ("serviceWorker" in navigator && (!this.props.dev || location.search.includes("sw=1")))
      navigator.serviceWorker.register("/factory-sw.js", { scope: "/factory" }).catch(() => {});
    this.ivs.push(window.setInterval(() => void this.flushQueue(), 30_000));
    document.addEventListener("visibilitychange", this.onVisible);
    this.ivs.push(window.setInterval(() => this.setState({ clock: hhmm(new Date()) }), 15_000));
    this.ivs.push(
      window.setInterval(() => {
        const p = this.state.play;
        if (p && p.on) this.setState({ play: { ...p, t: Math.min(p.t + 1, p.dur), on: p.t + 1 < p.dur } });
      }, 1000),
    );
    /* New work reaches the phone without anybody pressing anything. */
    this.ivs.push(window.setInterval(() => this.poll(), 45_000));
    window.addEventListener("online", this.onNet);
    window.addEventListener("offline", this.onNet);
    (navigator as unknown as { connection?: EventTarget }).connection?.addEventListener?.("change", this.onNet);
  }

  componentWillUnmount() {
    this.rtStop();
    this.ivs.forEach((i) => clearInterval(i));
    clearTimeout(this.tt);
    clearInterval(this.ot);
    window.removeEventListener("online", this.onNet);
    window.removeEventListener("offline", this.onNet);
    document.removeEventListener("visibilitychange", this.onVisible);
    try {
      window.speechSynthesis?.cancel();
    } catch {}
  }

  private restore(me: string) {
    return {
      queue: load<QItem[]>(me, "queue", []),
      drafts: load<Record<string, Flow>>(me, "drafts", {}),
      started: load<Record<string, 1>>(me, "started", {}),
      results: load<Record<string, SubmitResult>>(me, "results", {}),
      dept: load<Proc | null>(me, "dept", null),
    };
  }

  componentDidUpdate(_: Props, prev: State) {
    const me = this.state.me?.key ?? null;
    if (!me) return;
    if (prev.db !== this.state.db && this.state.db) save(me, "data", this.state.db);
    if (prev.me !== this.state.me) save(null, "me", this.state.me);
    if (this.state.newBuild && (prev.flow !== this.state.flow || prev.result !== this.state.result || prev.queue !== this.state.queue || prev.sheet !== this.state.sheet || prev.scan !== this.state.scan)) this.maybeReload();
    if (prev.queue !== this.state.queue) save(me, "queue", this.state.queue);
    if (prev.drafts !== this.state.drafts) save(me, "drafts", this.state.drafts);
    if (prev.started !== this.state.started) save(me, "started", this.state.started);
    if (prev.results !== this.state.results) save(me, "results", this.state.results);
  }

  private onNet = () => this.setNet(readNet());
  private onVisible = () => {
    if (document.visibilityState === "visible") void this.flushQueue();
  };

  /**
   * A newer build is live. Reload — but only when nothing is in somebody's
   * hands: no job open, no scan, no sheet, no result on screen, nothing
   * waiting to send. Anything half-done is in this phone's storage anyway;
   * waiting for a quiet moment is what keeps a reload from ever looking like
   * the app lost their place.
   */
  private maybeReload() {
    const st = this.state;
    if (!st.newBuild || st.flow || st.scan || st.sheet || st.result || st.sending || st.busy) return;
    if (st.queue.some((x) => x.status === "pending")) return;
    window.location.reload();
  }

  private setNet(n: Net) {
    this.setState({ net: n }, () => {
      if (n !== "offline") void this.flushQueue();
    });
  }

  /* WHO THEY ARE comes back on every refresh, not only at sign-in. A manager
     changing somebody from in charge to helper, adding a department or taking
     one away used to reach this phone only on the next sign-in: the server
     already refused what the old role could no longer do, while the screen
     went on drawing it. The language stays the one chosen on this phone. */
  private refreshed(cur: State, fresh: Me | undefined, data: FactoryData): Pick<State, "db"> | Pick<State, "db" | "me" | "route" | "sheet"> {
    const was = cur.me;
    if (!fresh || !was || fresh.key !== was.key) return { db: data };
    const me: Me = { ...fresh, lang: was.lang };
    const r = cur.route;
    /* A screen the new role does not have is left for the role's own start. */
    const headOnly = r === "today" || r === "review" || r === "teams" || r === "machines";
    const lost =
      (headOnly && !me.head) ||
      (r === "home" && me.head) ||
      (r === "drum" && me.drums === false) ||
      (r === "lr" && !me.dispatch) ||
      (r === "qc" && me.qc === false) ||
      (r === "rt" && !me.reach) ||
      (r === "lot" && !me.lots) ||
      (r === "req" && !me.reqs?.length);
    return lost ? { db: data, me, route: me.head ? "today" : "home", sheet: null } : { db: data, me, route: r, sheet: cur.sheet };
  }

  private async poll() {
    const st = this.state;
    if (!st.me || st.net === "offline" || st.sending || st.busy) return;
    if (st.queue.some((x) => x.status === "pending")) return void this.flushQueue();
    try {
      const r = await call("bootstrap");
      if (r.ok) this.setState((cur) => this.refreshed(cur, r.me, r.data));
      else if (r.error === "signedOut") this.setState({ me: null, db: null, signStep: "id" });
    } catch {
      this.setNet("offline");
    }
  }

  /**
   * The refresh button: send what is waiting and fetch the latest from the
   * office. The phone app also asks whether a newer APK is out; a page picks
   * up a new build by itself (`watchBuild`), so there is nothing to ask here.
   */
  private async refreshAll() {
    const st = this.state;
    if (st.refreshing) return;
    if (st.net === "offline") return this.toast("No network. Your work is saved and will send by itself.", "warn");
    this.setState({ refreshing: true });
    try {
      await this.flushQueue();
      const r = this.state.me ? await call("bootstrap").catch(() => null) : null;
      if (r && r.ok) this.setState({ db: r.data });
      else if (r && r.error === "signedOut") return this.setState({ me: null, db: null, signStep: "id" });
      this.toast(r && r.ok ? "Up to date. The latest work from the office is on your phone." : "Could not refresh now. Try again in a minute.", r && r.ok ? "ok" : "warn");
    } finally {
      this.setState({ refreshing: false });
    }
  }

  /* ================================================================ helpers */

  T(): Words {
    return L[this.state.lang];
  }
  li() {
    return LI[this.state.lang];
  }
  now() {
    return this.state.clock || hhmm(new Date());
  }
  db(): FactoryData {
    return this.state.db!;
  }
  av(key: string, s?: number): CSSProperties {
    const db = this.state.db;
    const i = db ? Object.keys(db.emp).indexOf(key) : 0;
    return avStyle(i < 0 ? key.length : i, s);
  }
  ini(key: string) {
    const e = this.state.db?.emp[key];
    return e ? initials(e.n) : "?";
  }
  name(key: string | null | undefined) {
    return key ? (this.state.db?.emp[key]?.n ?? "—") : "—";
  }

  /** `warn` for a refusal or an instruction — a tick there would read as done. */
  toast(t: string, tone: "ok" | "warn" = "ok") {
    clearTimeout(this.tt);
    this.setState({ toast: t, toastTone: tone });
    this.tt = window.setTimeout(() => this.setState({ toast: "" }), 3200);
  }

  speak(text: string) {
    try {
      const u = new window.SpeechSynthesisUtterance(text);
      u.lang = LANG_SPEECH[this.state.lang];
      u.rate = 0.92;
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(u);
      this.toast(this.T().listen + " · " + text.slice(0, 60) + (text.length > 60 ? "…" : ""));
    } catch {
      this.toast("Audio is not available on this phone");
    }
  }

  /** Today's work, with anything still waiting in this phone's queue shown as waiting. */
  /** The department the screen is showing, for somebody who works several; null is all of theirs. */
  dept(): Proc | null {
    const me = this.state.me;
    return me ? activeDept(me, this.state.dept) : null;
  }

  /** Switch the department the screens show. Remembered on this phone, per person. */
  pickDept(d: Proc | null) {
    const me = this.state.me!;
    save(me.key, "dept", d);
    /* No toast: the pill and the chips already say which work is showing. */
    this.setState({ dept: d, sheet: null, hf: "all" });
  }

  /** The department switch: a pill under the name for somebody who works more than one department. */
  deptPill(): ReactNode {
    const me = this.state.me!, T = this.T();
    if (myDepts(me).length < 2) return null;
    const d = this.dept();
    const tint = d ? DEPT_TINT[d] : ["#F1ECFF", "#3D14A8"];
    return (
      <button onClick={() => this.setState({ sheet: { type: "dept" } })} aria-label={T.whichWork} style={{ display: "inline-flex", alignItems: "center", gap: "6px", height: "28px", padding: "0 6px 0 10px", marginTop: "3px", borderRadius: "14px", border: "1.5px solid " + tint[1] + "33", background: tint[0], color: tint[1], fontSize: "13px", fontWeight: 700, cursor: "pointer", maxWidth: "100%" }}>
        {ic(d ? PC[d] : "list", 15)}
        <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{d ? (T as Record<string, string>)[d] : T.allWork}</span>
        {ic("chev", 16)}
      </button>
    );
  }

  /** The department chips across the top of a list: all of theirs, then each one with its open jobs. */
  deptChips(): ReactNode {
    const me = this.state.me!, T = this.T();
    const ds = myDepts(me);
    if (ds.length < 2) return null;
    const d = this.dept();
    const open = (p: Proc | null) => this.tasks().filter((t) => t.status !== "done" && inDept(me, p, t.proc)).length;
    const chip = (p: Proc | null) => {
      const on = d === p;
      const n = open(p);
      return (
        <button key={p ?? "all"} onClick={() => !on && this.pickDept(p)} aria-pressed={on} style={{ flex: "none", display: "flex", alignItems: "center", gap: "6px", height: "40px", padding: "0 14px", borderRadius: "20px", border: on ? "none" : "1px solid #DDE1E8", background: on ? "#6835FB" : "#FFFFFF", color: on ? "#FFFFFF" : "#3D4453", fontSize: "14px", fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap" }}>
          {ic(p ? PC[p] : "list", 17, on ? "#FFFFFF" : undefined)}
          {p ? (T as Record<string, string>)[p] : T.allWork}
          <span style={{ minWidth: "22px", height: "22px", padding: "0 6px", borderRadius: "11px", background: on ? "rgba(255,255,255,0.22)" : n ? "#F1ECFF" : "#F7F8FA", color: on ? "#FFFFFF" : n ? "#3D14A8" : "#6B7385", fontSize: "12px", lineHeight: "22px", textAlign: "center" }}>{n}</span>
        </button>
      );
    };
    return (
      <div role="tablist" aria-label={T.whichWork} style={{ display: "flex", flexWrap: "wrap", gap: "8px", padding: "2px 0 4px 0" }}>
        {chip(null)}
        {ds.map((p) => chip(p))}
      </div>
    );
  }

  tasks(): Task[] {
    const db = this.state.db;
    if (!db) return [];
    const waiting = new Set(this.state.queue.filter((x) => x.status === "pending").map((x) => x.flow.task.id));
    /* One-order loading jobs are an older page's; this page loads by lorry. */
    return db.tasks.filter((t) => !isOrderLoad(t)).map((t) => (waiting.has(t.id) && t.status !== "done" ? { ...t, status: "pending" } : t));
  }
  task(id: string) {
    return this.tasks().find((t) => t.id === id);
  }

  taskArt(t: Task, s: number) {
    const db = this.db();
    if (t.proc === "mixing") {
      const f = db.sfg[t.item!];
      return art("tank", f?.col, f?.short, s);
    }
    if (t.proc === "filling") {
      const k = db.sku[t.item!];
      return art(k?.kind ?? "can", k?.col, k?.tag, s);
    }
    if (t.proc === "packing") {
      const b = db.box[t.item!], k = b && db.sku[b.sku];
      return art("box", k?.col, b ? b.cpb + "×" + k?.tag : "", s);
    }
    return art("truck", "", "", s);
  }

  lotArt(x: Lot | undefined, s: number) {
    if (!x) return null;
    const db = this.db();
    if (x.type === "rm") return art("rm", db.rm[x.item]?.col, db.rm[x.item]?.code, s);
    if (x.type === "sfg") {
      const f = db.sfg[x.item];
      return art("tank", f?.col, f?.short, s);
    }
    if (x.type === "pm") {
      const nm = (db.pm[x.item] ?? "").toLowerCase();
      const k = Object.values(db.sku).find((z) => z.pm === x.item);
      return art(nm.includes("drum") || k?.kind === "drum" ? "drum" : "can", "#9BA3B2", k?.tag ?? "", s);
    }
    if (x.type === "fg") {
      const k = db.sku[x.item];
      return art(k?.kind ?? "can", k?.col, k?.tag, s);
    }
    const b = db.box[x.item], k = b && db.sku[b.sku];
    return art("box", k?.col, b ? b.cpb + "×" + k?.tag : "", s);
  }

  /* ================================================================ sign in */

  private signedIn(me: Me, data: FactoryData, toast?: string) {
    const chosen = load<Lang | null>(null, "lang", null) ?? this.state.lang;
    if (chosen !== me.lang) void call("setLang", chosen);
    this.setState({
      me: { ...me, lang: chosen },
      db: data,
      lang: chosen,
      pinFor: null,
      pin: "",
      otp: "",
      phone: "",
      signStep: "id",
      route: me.head ? "today" : "home",
      ...this.restore(me.key),
    }, () => {
      if (toast) this.toast(toast);
      void this.flushQueue();
    });
  }

  async idNext() {
    const T = this.T();
    const p = this.state.phone;
    if (p.length !== 10) return this.setState({ idErr: T.yourMobile });
    this.setState({ busy: true });
    try {
      const r = await call("findPhone", p);
      if (!r.ok) return this.setState({ idErr: r.error === "notFound" || r.error === "phone" ? T.notFound : r.error === "inactive" ? T.inactive : r.error });
      this.setState({ pinFor: r.who, pin: "", pinErr: "", signStep: r.who.hasPin && !r.who.pinLocked ? "pin" : "otp" }, () => {
        if (!r.who.hasPin || r.who.pinLocked) void this.sendCode(true);
      });
    } catch {
      this.setState({ idErr: "No network. Check the Wi-Fi and try again." });
    } finally {
      this.setState({ busy: false });
    }
  }

  async tryPin(q: string) {
    const T = this.T();
    if (q.length < 4) return this.setState({ pinErr: T.enterPin });
    const who = this.state.pinFor;
    if (!who || this.state.busy) return;
    this.setState({ busy: true });
    try {
      const r = await call("signInPin", who.key, q);
      if (!r.ok) {
        if (r.error === "noPin") return this.setState({ signStep: "otp" }, () => void this.sendCode(true));
        /* The third wrong PIN shuts it: only the SMS code gets them in now. */
        if (r.error === "pinLocked") return this.setState({ pin: "", pinErr: "", pinFor: { ...who, pinLocked: true }, signStep: "otp" }, () => void this.sendCode(true));
        return this.setState({ pin: "", pinErr: r.error === "wrongPin" ? T.wrongPin + (r.left ? " " + r.left + " " + T.triesLeft + "." : "") : r.error === "inactive" ? T.inactive : r.error });
      }
      this.signedIn(r.me, r.data);
    } catch {
      this.setState({ pinErr: "No network. Check the Wi-Fi and try again." });
    } finally {
      this.setState({ busy: false });
    }
  }

  async sendCode(first = false) {
    const who = this.state.pinFor;
    if (!who) return;
    if (!first && this.state.otpT > 0) return;
    this.setState({ otpT: 30, otp: "", otpErr: "", signStep: "otp" }, () => this.otpTick());
    try {
      const r = await call("sendCode", who.key);
      if (!r.ok) return this.setState({ otpErr: r.error, otpT: 0 });
      this.setState({ otpTo: r.sentTo });
      if (!first) this.toast("New code sent");
    } catch {
      this.setState({ otpErr: "No network. Check the Wi-Fi and try again.", otpT: 0 });
    }
  }

  otpTick() {
    clearInterval(this.ot);
    this.ot = window.setInterval(() => {
      const t = this.state.otpT - 1;
      this.setState({ otpT: Math.max(0, t) });
      if (t <= 0) clearInterval(this.ot);
    }, 1000);
  }

  async tryOtp(q: string) {
    if (q.length < 6) return this.setState({ otpErr: "Enter all 6 numbers from the SMS." });
    const who = this.state.pinFor;
    if (!who || this.state.busy) return;
    this.setState({ busy: true });
    try {
      const r = await call("verifyCode", who.key, q);
      if (!r.ok) return this.setState({ otp: "", otpErr: r.error || "Wrong code. Check the SMS and try again." });
      /* In, but with no PIN worth the name: choose one before anything else. */
      this.setState({ me: r.me, db: r.data, signStep: "newpin", newPin: "", newPin1: "", pinErr: "" });
    } catch {
      this.setState({ otpErr: "No network. Check the Wi-Fi and try again." });
    } finally {
      this.setState({ busy: false });
    }
  }

  async tryNewPin(q: string) {
    if (q.length < 4) return this.setState({ pinErr: "Use 4 numbers." });
    if (!this.state.newPin1) return this.setState({ newPin1: q, newPin: "", pinErr: "" });
    if (q !== this.state.newPin1) return this.setState({ newPin: "", newPin1: "", pinErr: "The two PINs are not the same. Start again." });
    this.setState({ busy: true });
    try {
      const r = await call("setPin", q);
      if (!r.ok) return this.setState({ newPin: "", newPin1: "", pinErr: r.error });
      this.signedIn(this.state.me!, this.state.db!, "Signed in · your new PIN is saved");
    } finally {
      this.setState({ busy: false });
    }
  }

  /**
   * A shared station phone: the next person must not see this one's floor.
   * What is still waiting to send is NOT dropped — it stays under this
   * person's name and goes the next time they sign in on this phone. Before
   * leaving, it is given one more chance to go now.
   */
  async signOut() {
    const me = this.state.me?.key;
    await this.flushQueue().catch(() => {});
    try {
      await call("signOut");
    } catch {}
    if (me) forget(me);
    try {
      navigator.serviceWorker?.controller?.postMessage("forget-pages");
    } catch {}
    this.setState({ me: null, db: null, sheet: null, route: "home", signStep: "id", flow: null, result: null, queue: [], drafts: {}, started: {}, results: {} });
  }

  /* ================================================================ scanning */

  openScan(purpose: ScanPurpose, meta?: ScanMeta) {
    this.scanQ = [];
    this.setState({ scan: { purpose, meta: meta || {}, res: null, torch: false }, cam: "wait" });
  }

  /** The labels a phone with no camera can tap — only where scanning cannot happen. */
  scanLabels(): { code: string; what: string; good: boolean }[] {
    const st = this.state, sc = st.scan!, f = st.flow, P = sc.purpose, m = sc.meta;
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
      this.tasks().filter((t) => (me.head || inDept(me, this.dept(), t.proc)) && t.status !== "done").slice(0, 4).forEach((t) => add(taskCode(t), taskName(db, t).slice(0, 22), 1));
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
  submitTypedBox() {
    const sc = this.state.scan;
    const raw = (sc?.typed ?? "").trim();
    if (!sc || !raw) return;
    const code = sc.purpose === "lr" ? raw : typedCode(raw, this.state.db);
    /* The text stays: a code the server refuses comes back to the box to fix, not to an empty one. */
    void this.doScan(code);
  }

  /** A code typed off the label, or sent by a gun into the Type box: read like a scan, judged like one. */
  submitTyped(raw: string) {
    const sc = this.state.scan;
    raw = raw.trim();
    if (!sc || !raw) return;
    this.intake(sc.purpose === "lr" ? raw : typedCode(raw, this.state.db));
  }

  /**
   * Every scan arrives here — the camera, a scanning gun, a tapped test label.
   * LOADING TAKES THEM IN A LINE and checks them one at a time, in the order
   * they were made; anything else is read as it always was.
   */
  intake(code: string) {
    const sc = this.state.scan;
    if (!sc) return;
    if (sc.purpose !== "load") return void this.doScan(code);
    /* A refused box is never scanned past: nothing counts until the loader has seen why. */
    if (this.halted()) {
      buzz("bad");
      return this.toast("Not counted. Tap the card first, then scan it again.", "warn");
    }
    this.scanQ.push(code);
    void this.pumpScans();
  }

  /** A scan changed the factory's data on the server: fetched a moment after loading pauses, never while a scan waits for it. */
  refreshSoon() {
    clearTimeout(this.staleTimer);
    this.staleTimer = setTimeout(() => void this.poll(), 3000);
  }

  /** The loading scan screen is waiting on the loader: a refusal, a lorry to pick, an override, or how many to load from a lot. */
  halted(): boolean {
    const st = this.state;
    return !!st.scan?.res || !!st.lorry.res || !!st.lorry.ask || !!st.lorry.pick || !!st.sheet;
  }

  async pumpScans() {
    if (this.scanRunning) return;
    this.scanRunning = true;
    try {
      while (this.scanQ.length && this.state.scan?.purpose === "load" && !this.halted()) {
        await this.doScan(this.scanQ.shift()!);
        await new Promise<void>((done) => this.setState({}, done));
        if (!this.halted()) continue;
        /* What came in behind it is not counted: the loader is told how many, to scan them again. */
        const dropped = this.scanQ.length;
        this.scanQ = [];
        this.alarm(dropped);
      }
    } finally {
      this.scanRunning = false;
    }
  }

  /** A box that went on: a band over the camera and a short buzz. Nothing to tap — the next scan is taken at once. */
  fed(tone: "ok" | "warn", code: string, title: string, text: string, count?: string) {
    const sc = this.state.scan;
    if (!sc) return;
    buzz(tone);
    this.setState({ scan: { ...sc, res: null, typed: sc.typed != null ? "" : sc.typed, feed: { tone, code, title, text, count, at: Date.now() } } });
  }

  /** A refused loading scan: a long buzz and the reason said out loud, for a loader who is not looking at the phone. */
  alarm(dropped: number) {
    const st = this.state, sc = st.scan;
    if (sc && dropped) this.setState({ scan: { ...sc, dropped } });
    const said = st.lorry.res?.tone === "bad" ? st.lorry.res.title : sc?.res && !sc.res.ok ? sc.res.title : null;
    if (!said) {
      if (dropped) this.toast(dropped + (dropped === 1 ? " scan was" : " scans were") + " not counted. Scan " + (dropped === 1 ? "it" : "them") + " again after this.", "warn");
      return;
    }
    buzz("bad");
    try {
      const u = new window.SpeechSynthesisUtterance(said);
      u.lang = LANG_SPEECH[st.lang];
      u.rate = 0.95;
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(u);
    } catch {
      /* No voice in this browser: the buzz and the red card still say it. */
    }
  }

  /** The loader has read the refusal: the camera and the gun count again. */
  clearRefusal() {
    const sc = this.state.scan;
    this.setLorry({ res: null });
    if (sc) this.setState({ scan: { ...sc, res: null, dropped: 0 } });
  }

  async doScan(code: string, manual?: boolean) {
    const st = this.state, sc = st.scan;
    if (!sc || sc.res) return;
    if (st.lorry.res || st.lorry.pick || st.lorry.ask) return;
    if (sc.purpose === "load" && st.flow && isLorryTask(st.flow.task)) return this.lorryScanCode(code);
    const findable = boxCode(code) ?? stickerCode(code);
    if (sc.purpose === "home" && st.me?.dispatch && findable) return this.lorryFindCode(findable);
    if (sc.purpose === "drum") {
      try {
        const r = await call("drumLookup", code);
        if (r.ok) {
          this.setState({ scan: null, route: "drum", drum: { lot: r.lot, limits: r.limits, kg: null, key: mintDrumKey(), ask: null, err: null, saving: false, saved: null } });
        } else {
          const seen = r.existing?.length ? " Recorded: " + r.existing.map((e) => e.label + (e.seq ? " (drum " + e.seq + ")" : "")).join(", ") + "." : "";
          this.setState({ scan: { ...sc, res: { ok: false, code, title: r.title, text: r.text + seen, fix: r.fix } } });
        }
      } catch (e) {
        this.setState({ scan: { ...sc, res: trouble(e, { ok: false, code, title: "No network", text: "We could not check this label.", fix: "Check the Wi-Fi, then scan again. Nothing was saved." }) } });
      }
      return;
    }
    if (sc.purpose === "badge") {
      try {
        const r = await call("findBadge", code);
        const res: ScanResult = r.ok
          ? { ok: true, code, kind: "emp", emp: r.who.key }
          : { ok: false, code, title: "This badge does not work", text: "This badge is old.", fix: "Ask HR for a new badge. Or type your mobile number." };
        if (r.ok) this.setState({ pinFor: r.who });
        this.setState({ scan: { ...sc, res } });
      } catch (e) {
        this.setState({ scan: { ...sc, res: trouble(e, { ok: false, code, title: "No network", text: "We could not check the badge.", fix: "Check the Wi-Fi, or type your mobile number." }) } });
      }
      return;
    }
    if (sc.purpose === "load" && st.flow?.task.order) {
      const order = st.flow.task.order, box = boxCode(code);
      if (box || !lotGiven(this.db(), order, code)) return this.scanOntoOrder(order, box ?? code, !!box, manual);
    }
    const r = resolveScan(code, { db: this.db(), purpose: sc.purpose, meta: sc.meta, area: st.me?.head ? "head" : st.me?.area, areas: st.me && !st.me.head ? myDepts(st.me) : undefined, task: st.flow?.task, d: st.flow?.d });
    /* Start a filling: a tank that can be filled from opens New filling at
       once — the lot card and its "Fill from this lot" are the long way round.
       One that cannot says why, in the words the lot card uses. */
    if (sc.purpose === "fill" && r.ok) {
      const fl = fillFromLot(st.me!, this.db(), code);
      if (fl?.ok) return this.openFill(code);
      const why = fl ?? { title: "This is not a base-liquid tank", text: "We cannot fill from this label." };
      return this.setState({ scan: { ...sc, res: { ok: false, code, title: why.title, text: why.text, fix: "Scan another tank, or ask your supervisor." } } });
    }
    this.setState({ scan: { ...sc, res: { ...r, manual: !!manual } } });
  }

  /**
   * A box label, or a lot label the order was not given: the ERP's dispatch
   * desk judges it and, where it is the right stock, allocates it to the
   * order there and then — the office does not give lots first any more. A
   * box is counted at once; a lot is then loaded like any lot the order carries.
   */
  async scanOntoOrder(order: string, code: string, box: boolean, manual?: boolean) {
    const sc = this.state.scan;
    if (!sc) return;
    const fail = (title: string, text: string, fix: string) => this.setState({ scan: { ...sc, res: { ok: false, code, title, text, fix } } });
    try {
      const r = await call("scanBox", order, code);
      if (!r.ok && r.repeat) return this.fed("warn", code, "Already loaded — not counted again", r.text, r.board ? boxesOn(r.board.boxes.length) : undefined);
      if (!r.ok) return fail(r.title, r.text, r.fix);
      const db = r.data ?? this.db();
      if (r.data) this.setState({ db: r.data });
      if (box) {
        /* The server's count of boxes per lot is what the order has loaded. */
        const given = new Set((db.orders[order]?.lines ?? []).flatMap((ln) => ln.alloc.map((a) => a[0])));
        this.setD((z) => {
          z.loads = { ...(z.loads ?? {}) };
          /* A scan that allocated its lot has not reached the phone's copy of the order yet: every lot with a box on the order is the order's. */
          for (const lot of Object.keys(r.board.perLot)) if (given.has(lot) || r.stale) z.loads[lot] = r.board.perLot[lot];
        });
        if (r.stale) this.refreshSoon();
        return this.fed("ok", code, "Box loaded", r.message, boxesOn(r.board.boxes.length));
      }
      const st = this.state;
      const res = resolveScan(code, { db, purpose: "load", meta: sc.meta, area: st.me?.head ? "head" : st.me?.area, areas: st.me && !st.me.head ? myDepts(st.me) : undefined, task: st.flow?.task, d: st.flow?.d });
      this.setState({ scan: { ...sc, res: { ...res, manual: !!manual } } });
    } catch (e) {
      if (!(e instanceof NotReceived)) throw e;
      fail("No network", "This label is not counted yet.", "Check the Wi-Fi, then scan the same label again. It will not be counted twice.");
    }
  }

  acceptScan() {
    const st = this.state, sc = st.scan!, r = sc.res!, P = sc.purpose, m = sc.meta;
    if (!r.ok) return;
    if (r.kind === "emp") {
      const who = st.pinFor;
      return this.setState({ scan: null, pin: "", pinErr: "", signStep: who?.hasPin && !who.pinLocked ? "pin" : "otp", phone: who?.ph ?? "" }, () => {
        if (who && (!who.hasPin || who.pinLocked)) void this.sendCode(true);
      });
    }
    if (P === "home") {
      this.setState({ scan: null });
      if (r.kind === "task") return this.startTask(r.task);
      if (r.kind === "info" || r.kind === "lot") {
        const x = this.db().lots[r.lot];
        return this.toast(lotName(this.db(), x) + " · " + nf(x.avail) + " " + lotUnit(this.db(), x) + " left");
      }
      return;
    }
    if (r.kind !== "lot") return;
    const f: Flow = { ...st.flow!, d: { ...st.flow!.d } };
    const d = f.d;
    const x = this.db().lots[r.lot];
    const db = this.db();
    if (P === "rm") {
      d.rm = (d.rm ?? []).map((q, i) => (i === m.idx ? { ...q, lot: r.lot, manual: !!r.manual } : q));
      this.setState({ flow: f, scan: null }, () => this.rmKp(m.idx!));
      return;
    }
    if (P === "sfg") { d.sfg = r.lot; d.sfgManual = !!r.manual; }
    if (P === "pm") { d.pm = r.lot; d.pmManual = !!r.manual; }
    if (P === "fg") d.fg = (d.fg ?? []).concat([{ lot: r.lot, manual: !!r.manual }]);
    if (P === "load") {
      const a = db.orders[f.task.order!].lines.reduce<[string, number][]>((acc, ln) => acc.concat(ln.alloc), []).find((z) => z[0] === r.lot)!;
      d.loads = { ...(d.loads ?? {}), [r.lot]: null };
      if (r.manual) d.loadsManual = { ...(d.loadsManual ?? {}), [r.lot]: true };
      this.setState({ flow: f, scan: null }, () =>
        this.openKp({
          l: "How many did you load from " + r.lot + "?", unit: lotUnit(db, x), v: null, max: a[1], maxL: "This order takes " + a[1] + " from this lot. Do not load more.",
          quick: [{ l: "All " + a[1], v: a[1] }],
          set: (v) => this.setD((dd) => { dd.loads = { ...(dd.loads ?? {}), [r.lot]: v }; }),
        }),
      );
      return;
    }
    this.setState({ flow: f, scan: null });
  }

  /* ================================================================ loading a lorry
   * The transport is chosen once, on Home, and never asked again. Tapping it
   * opens its loading straight away; the job is made on the server at the
   * first scan, so only looking starts nothing. Every scan goes to the server,
   * which picks the order the box goes onto and has the ERP Dispatch desk judge
   * it there (lib/factory/lorry.ts). The loader never sees an order.
   */

  /** The box or sticker now waiting for its other half — or none. */
  setHalf(h: LorryHalf | null) {
    this.held = h;
    this.setLorry({ half: h });
  }

  setLorry(p: Partial<LorryUi>) {
    this.setState((st) => ({ lorry: { ...st.lorry, ...p } }));
  }

  /** A board from the server: drawn, and the lorry's counts put back into the floor data the steps check. */
  applyLorry(key: string, board: LorryBoard | null, data?: FactoryData | null) {
    this.setState((st) => {
      const base = data ?? st.db;
      if (!base) return null;
      const lorries = { ...(base.lorries ?? {}) };
      if (board?.lorry) lorries[key] = board.lorry;
      else if (board) delete lorries[key];
      return { db: { ...base, lorries }, lorry: { ...st.lorry, board: board ?? st.lorry.board } };
    });
  }

  /** Opening a transport: its running job, or one the first scan makes. `thenScan` is a box already in hand. */
  openLorry(key: string, thenScan?: string) {
    const st = this.state, db = this.db(), me = st.me!;
    const l = db.lorries?.[key];
    if (!l) return this.toast("Nothing left for this transport. Pull down to refresh.", "warn");
    if (l.sent) return this.toast("Loaded and sent. The office verifies it now.");
    const running = l.task ? this.task(l.task) : undefined;
    this.held = null;
    this.setState({ lorry: { ...LORRY0 } });
    if (running) this.startTask(running.id);
    else {
      const crew = db.teams.dispatch ?? { owner: null, op: null, helpers: [], ver: null };
      const team: Team = { owner: me.key, op: crew.op && crew.op !== me.key ? crew.op : null, helpers: crew.helpers.filter((h) => h !== me.key), ver: crew.ver };
      const t: Task = { id: NEW_LORRY + key, proc: "dispatch", item: key, due: hhmm(new Date()), status: "ready", team };
      this.setState({ flow: { task: t, step: 0, d: { team, down: null, downR: null, downMin: null, lorry: key }, key: mintKey("LORRY") } });
    }
    void this.refreshLorry(key);
    if (thenScan) this.setState({ scan: { purpose: "load", meta: {}, res: null, torch: false }, cam: "wait" }, () => void this.lorryScanCode(thenScan));
  }

  async refreshLorry(key?: string) {
    const k = key ?? this.state.flow?.task.item;
    if (!k) return;
    try {
      this.applyLorry(k, await call("lorryBoard", k));
    } catch (e) {
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  /** The first scan made the lorry's job on the server: the screen carries on as that job. */
  adoptLorryJob(id: string, data: FactoryData | null) {
    const f = this.state.flow;
    if (!f || !f.task.id.startsWith(NEW_LORRY)) return;
    const real = (data ?? this.db()).tasks.find((x) => x.id === id);
    const task: Task = real ? { ...real, team: f.d.team } : { ...f.task, id };
    const flow: Flow = { ...f, task, key: mintKey(id) };
    this.setState((st) => ({ flow, drafts: { ...st.drafts, [id]: flow }, started: { ...st.started, [id]: 1 } }));
  }

  /** A box or lot label on the lorry: the server picks the order and the desk judges it. */
  async lorryScanCode(code: string) {
    const st = this.state, f = st.flow;
    if (!f || !isLorryTask(f.task) || st.lorry.busy) return;
    const key = f.task.item!;
    this.setLorry({ busy: true });
    try {
      const r = await call("lorryScan", key, code, f.task.id.startsWith(NEW_LORRY) ? null : f.task.id, this.held?.code ?? null);
      this.applyLorry(key, r.board, r.ok ? r.data : null);
      if (r.task) this.adoptLorryJob(r.task, r.ok ? r.data : null);
      this.setLorry({ busy: false });
      /* The server says which half, if any, the next scan goes with. */
      this.setHalf(r.half ?? null);
      /* What went on is a band and a buzz; only a refusal stops the loader. */
      const l = r.board?.lorry, count = l ? nf(l.loaded) + " of " + nf(l.target) + " loaded" : undefined;
      if (r.ok && r.stale) this.refreshSoon();
      if (r.ok && r.half) {
        buzz("ok");
        const sc = this.state.scan;
        if (sc) this.setState({ scan: { ...sc, res: null, typed: sc.typed != null ? "" : sc.typed, feed: undefined } });
      } else if (r.ok) this.fed(r.tone, r.code, r.title, r.message, count);
      else if (r.repeat) this.fed("warn", r.code, "Already on — not counted again", r.text, count);
      else this.setLorry({ res: { tone: "bad", code: r.code, title: r.title, text: r.text, fix: r.fix, override: r.override } });
    } catch (e) {
      this.setLorry({ busy: false });
      if (!(e instanceof NotReceived)) throw e;
      this.setLorry({ res: trouble(e, { tone: "bad", code, title: "No network", text: "This label is not counted yet.", fix: "Check the Wi-Fi, then scan the same label again. It will not be counted twice." }) });
    }
  }

  /** A box scanned on Home: one lorry needs it — open that lorry with the box on; several — ask which. */
  async lorryFindCode(code: string) {
    const sc = this.state.scan;
    if (!sc) return;
    const fail = (title: string, text: string, fix: string) => this.setState({ scan: { ...sc, res: { ok: false, code, title, text, fix } } });
    try {
      const r = await call("lorryFind", code);
      if (!r.ok) return fail(r.title, r.text, r.fix);
      if (r.lorries.length === 1) {
        this.setState({ scan: null });
        return this.openLorry(r.lorries[0].key, code);
      }
      this.setLorry({ pick: { code, name: r.name, lorries: r.lorries } });
    } catch (e) {
      if (!(e instanceof NotReceived)) throw e;
      fail("No network", "We could not check this box.", "Check the Wi-Fi, then scan it again.");
    }
  }

  async lorryUnloadBox(id: string) {
    const f = this.state.flow;
    if (!f || !isLorryTask(f.task)) return;
    try {
      const r = await call("lorryUnload", f.task.item!, id);
      this.applyLorry(f.task.item!, r.board);
      this.toast(r.ok ? r.message : r.text, r.ok ? "ok" : "warn");
    } catch (e) {
      if (!(e instanceof NotReceived)) throw e;
      this.toast("No network. Nothing was changed.", "warn");
    }
  }

  async lorryAsk() {
    const f = this.state.flow, a = this.state.lorry.ask;
    if (!f || !a || a.busy) return;
    if (!a.sku) return this.setLorry({ ask: { ...a, err: "Choose which item this box goes in place of." } });
    if (a.reason.trim().length < 10) return this.setLorry({ ask: { ...a, err: "Say why, in a sentence: who agreed, and what the customer was told." } });
    this.setLorry({ ask: { ...a, busy: true, err: "" } });
    try {
      const r = await call("lorryOverride", f.task.item!, a.code, a.sku, a.reason);
      if (!r.ok) return this.setLorry({ ask: { ...a, busy: false, err: r.error } });
      this.applyLorry(f.task.item!, r.board);
      this.setLorry({ ask: null, res: null });
      this.toast(r.message);
    } catch (e) {
      if (!(e instanceof NotReceived)) throw e;
      this.setLorry({ ask: { ...a, busy: false, err: "No network. Try again." } });
    }
  }

  /** Approve at once; Decline asks for the note first, and the second press sends it. */
  async lorryDecide(id: string, approve: boolean) {
    const f = this.state.flow, dec = this.state.lorry.decline;
    if (!f) return;
    const note = approve ? null : dec?.id === id ? dec.note : "";
    if (!approve && !note?.trim()) return this.setLorry({ decline: { id, note: note ?? "" } });
    try {
      const r = await call("lorryDecide", f.task.item!, id, approve, note);
      if (!r.ok) return this.toast(r.error, "warn");
      this.applyLorry(f.task.item!, r.board);
      this.setLorry({ decline: null });
      this.toast(r.message);
    } catch (e) {
      if (!(e instanceof NotReceived)) throw e;
      this.toast("No network. Nothing was changed.", "warn");
    }
  }

  /** Home: the transports with goods to load. The only place a transport is chosen. */
  renderLorries(): ReactNode {
    const db = this.db(), me = this.state.me!;
    if (!me.dispatch || !db.lorries || !inDept(me, this.dept(), "dispatch")) return null;
    const list = Object.values(db.lorries).sort((a, b) => Number(!!a.sent) - Number(!!b.sent) || b.late - a.late || (a.due ?? "9999").localeCompare(b.due ?? "9999") || lorryName(a.name).localeCompare(lorryName(b.name)));
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginTop: "4px" }}>
          <span style={{ fontSize: "20px", fontWeight: 700 }}>Transports to load</span>
          <span style={{ fontSize: "14px", color: "#6B7385" }}>{String(list.filter((l) => !l.sent).length)}</span>
        </div>
        {!list.length && <div style={{ background: "#FFFFFF", border: "1px solid #DDE1E8", borderRadius: "16px", padding: "22px 20px", textAlign: "center", fontSize: "16px", color: "#6B7385" }}>Nothing to load right now. Ready orders show here.</div>}
        {list.map((l) => {
          const who = l.loader ? (l.loader === me.key ? "you are loading" : this.name(l.loader) + " is loading") : "";
          const sub = l.sent ? "Loaded · waiting for the office" : [l.items.length + " item" + (l.items.length > 1 ? "s" : ""), nf(lorryLeft(l)) + " to load", l.late ? l.late + " late" : "", l.name ? "" : "ask the office", who].filter(Boolean).join(" · ");
          return (
            <button key={l.key} onClick={() => this.openLorry(l.key)} style={{ display: "flex", alignItems: "center", gap: "12px", width: "100%", padding: "14px", background: "#FFFFFF", border: "1px solid " + (l.late && !l.sent ? "#F6CFCF" : "#DDE1E8"), borderRadius: "18px", textAlign: "left", cursor: "pointer", opacity: l.sent ? 0.7 : 1 }}>
              <span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "14px", background: l.sent ? "#E9F5EE" : "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic(l.sent ? "check" : "truck", 28, l.sent ? "#1D7A45" : "#6835FB")}</span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "block", fontSize: "18px", lineHeight: "23px", fontWeight: 700, color: l.name ? "#1A1E28" : "#8A5C05" }}>{lorryName(l.name)}</span>
                <span style={{ display: "block", fontSize: "14px", lineHeight: "19px", color: l.late && !l.sent ? "#B3261E" : "#6B7385", marginTop: "2px" }}>{sub}</span>
              </span>
              <span style={{ fontSize: "17px", fontWeight: 700, whiteSpace: "nowrap" }}>{nf(l.loaded) + "/" + nf(l.target)}</span>
              {ic("chev", 22)}
            </button>
          );
        })}
      </div>
    );
  }

  /** The Load step of a lorry: one scan button, progress, and the items — every order's goods added up. */
  stepLorry(t: Task): ReactNode {
    const st = this.state, db = this.db(), l = db.lorries?.[t.item!], b = st.lorry.board;
    if (!l) return <MsgBox m={msg("Nothing left to load for this transport. The office may have sent it already.", "info")} />;
    const pct = Math.round((Math.min(l.loaded, l.target) / Math.max(1, l.target)) * 100);
    const pending = (b?.overrides ?? []).filter((o) => o.status === "Pending").length;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        <button onClick={() => this.openScan("load")} style={{ ...btn("p", 60), display: "flex", alignItems: "center", justifyContent: "center", gap: "10px" }}>{ic("qr", 26, "#FFFFFF")}{this.lorryStickered() ? "Scan box and sticker" : "Scan a box or lot label"}</button>
        {this.lorryStickered() && <MsgBox m={msg("Orders with QR dispatch stickers: scan each box and the dispatch sticker on it, either one first.", "info")} />}
        <div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: "8px" }}>
            <span style={{ fontSize: "16px", fontWeight: 700 }}>{nf(l.loaded) + " of " + nf(l.target) + " loaded"}</span>
            <span style={{ fontSize: "14px", color: "#6B7385" }}>{l.items.length + " item" + (l.items.length > 1 ? "s" : "")}</span>
          </div>
          <div style={{ height: "12px", borderRadius: "6px", background: "#EDEFF3", marginTop: "8px", overflow: "hidden" }}>
            <div style={{ height: "12px", width: pct + "%", borderRadius: "6px", background: l.loaded >= l.target ? "#1D7A45" : "#6835FB" }} />
          </div>
        </div>
        <div style={{ ...card, padding: "4px 14px" }}>
          {l.items.map((i, n) => {
            const done = i.loaded >= i.target;
            const sub = [done ? "All on" : i.byLot ? "No box labels: scan the lot label" : i.late ? "Late" : i.orders > 1 ? i.orders + " orders" : "", i.notBilled && !done ? "not billed yet" : ""].filter(Boolean).join(" · ");
            return (
              <div key={i.sku} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "12px 0", borderTop: n ? "1px solid #F3F4F7" : "none" }}>
                <span style={{ width: "28px", height: "28px", flex: "none", borderRadius: "50%", background: done ? "#E9F5EE" : "#F7F8FA", display: "flex", alignItems: "center", justifyContent: "center" }}>{done ? ic("check", 16, "#1D7A45") : null}</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: "block", fontSize: "16px", lineHeight: "21px", fontWeight: 700 }}>{i.label}</span>
                  {!!sub && <span style={{ display: "block", fontSize: "13px", lineHeight: "18px", marginTop: "2px", color: done ? "#1D7A45" : i.late ? "#B3261E" : "#6B7385" }}>{sub}</span>}
                </span>
                <span style={{ fontSize: "16px", fontWeight: 700, whiteSpace: "nowrap", color: done ? "#1D7A45" : "#1A1E28" }}>{nf(Math.min(i.loaded, i.target)) + " / " + nf(i.target) + " " + i.unit}</span>
              </div>
            );
          })}
        </div>
        {!!b?.stickers?.length && (
          <div style={{ ...card, padding: "4px 14px" }}>
            <div style={{ fontSize: "15px", fontWeight: 700, padding: "12px 0 6px 0" }}>Dispatch stickers</div>
            {b.stickers.map((x) => {
              const done = x.loaded >= x.total;
              const left = x.missing.length > 8 ? x.missing.slice(0, 8).join(", ") + " +" + (x.missing.length - 8) : x.missing.join(", ");
              return (
                <div key={x.orderNo} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "11px 0", borderTop: "1px solid #F3F4F7" }}>
                  <span style={{ width: "28px", height: "28px", flex: "none", borderRadius: "50%", background: done ? "#E9F5EE" : "#F7F8FA", display: "flex", alignItems: "center", justifyContent: "center" }}>{done ? ic("check", 16, "#1D7A45") : null}</span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: "block", fontSize: "16px", lineHeight: "21px", fontWeight: 700 }}>{"Order " + x.orderNo + (x.party ? " · " + x.party : "")}</span>
                    <span style={{ display: "block", fontSize: "13px", lineHeight: "18px", marginTop: "2px", color: done ? "#1D7A45" : "#8A5C05" }}>{done ? "Every sticker is on" : "Still off: " + left}</span>
                  </span>
                  <span style={{ fontSize: "16px", fontWeight: 700, whiteSpace: "nowrap", color: done ? "#1D7A45" : "#1A1E28" }}>{x.loaded + " / " + x.total}</span>
                </div>
              );
            })}
          </div>
        )}
        <button onClick={() => this.setLorry({ on: true })} style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%", minHeight: "56px", padding: "12px 14px", background: "#FFFFFF", border: "1px solid #DDE1E8", borderRadius: "16px", textAlign: "left", cursor: "pointer" }}>
          <span style={{ flex: 1, fontSize: "16px", fontWeight: 700 }}>{"On the lorry (" + (b?.boxes.length ?? 0) + ")"}</span>
          {pending > 0 && <span style={{ fontSize: "13px", fontWeight: 700, color: "#8A5C05" }}>{pending + " override" + (pending > 1 ? "s" : "") + " waiting"}</span>}
          {ic("chev", 22)}
        </button>
        {!!l.loader && l.loader !== st.me!.key && <MsgBox m={msg(this.name(l.loader) + " is loading this lorry too. Your scans add to the same job.", "info")} />}
      </div>
    );
  }

  /** The boxes on the lorry, with Take off, and the overrides — opened from the Load step, not a step of its own. */
  renderLorryOn(): ReactNode {
    const st = this.state, f = st.flow!, b = st.lorry.board, dec = st.lorry.decline;
    const close = () => this.setLorry({ on: false, decline: null });
    return (
      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", background: "#F7F8FA" }}>
        <div style={{ flex: "none", background: "#FFFFFF", borderBottom: "1px solid #EDEFF3", padding: "6px 12px 12px 12px", display: "flex", alignItems: "center", gap: "8px" }}>
          <button onClick={close} aria-label="Back" style={{ width: "48px", height: "48px", borderRadius: "50%", border: "none", background: "#F7F8FA", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "none" }}>{ic("back", 24)}</button>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{"Loading · " + taskName(this.db(), f.task)}</span>
            <span style={{ display: "block", fontSize: "20px", lineHeight: "26px", fontWeight: 700 }}>On the lorry</span>
          </span>
        </div>
        <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 20px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>
          <div style={{ ...card, padding: "4px 14px" }}>
            <div style={{ fontSize: "15px", fontWeight: 700, padding: "12px 0 6px 0" }}>{"Boxes (" + (b?.boxes.length ?? 0) + ")"}</div>
            {!b?.boxes.length && <div style={{ fontSize: "15px", color: "#6B7385", padding: "6px 0 14px 0" }}>Nothing scanned on yet.</div>}
            {(b?.boxes ?? []).map((x) => (
              <div key={x.id} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "10px 0", borderTop: "1px solid #F3F4F7" }}>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600 }}>{x.id}</span>
                  <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{x.sku + " · lot " + x.lot + (x.sticker ? " · sticker " + x.sticker : "")}</span>
                </span>
                <button onClick={() => void this.lorryUnloadBox(x.id)} style={{ height: "40px", padding: "0 14px", borderRadius: "20px", border: "none", background: "#FCECEC", color: "#B3261E", fontSize: "14px", fontWeight: 700, cursor: "pointer", flex: "none" }}>Take off</button>
              </div>
            ))}
          </div>
          <div style={{ ...card, padding: "4px 14px" }}>
            <div style={{ fontSize: "15px", fontWeight: 700, padding: "12px 0 6px 0" }}>Overrides</div>
            {!b?.overrides.length && <div style={{ fontSize: "15px", color: "#6B7385", padding: "6px 0 14px 0" }}>None asked for.</div>}
            {(b?.overrides ?? []).map((o) => {
              const can = !!b?.canDecide && o.status === "Pending" && !o.mine;
              const tone = o.status === "Approved" || o.status === "Used" ? "#1D7A45" : o.status === "Declined" ? "#B3261E" : "#8A5C05";
              return (
                <div key={o.id} style={{ padding: "10px 0", borderTop: "1px solid #F3F4F7" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <span style={{ flex: 1, minWidth: 0, ...mono, fontSize: "14px", fontWeight: 600 }}>{o.unit}</span>
                    <span style={{ fontSize: "13px", fontWeight: 700, color: tone }}>{o.status === "Pending" ? "Waiting" : o.status}</span>
                  </div>
                  <div style={{ fontSize: "14px", lineHeight: "20px", color: "#3D4453", marginTop: "2px" }}>{o.scanned + " in place of " + o.ordered}</div>
                  <div style={{ fontSize: "13px", lineHeight: "18px", color: "#6B7385", marginTop: "2px" }}>{"“" + o.reason + "” — " + (o.by ?? "—")}</div>
                  {o.status === "Approved" && <div style={{ fontSize: "13px", lineHeight: "18px", color: "#1D7A45", marginTop: "2px" }}>{"Approved" + (o.decidedBy ? " by " + o.decidedBy : "") + ". Scan the box again to put it on."}</div>}
                  {o.status === "Declined" && <div style={{ fontSize: "13px", lineHeight: "18px", color: "#B3261E", marginTop: "2px" }}>{"Declined" + (o.decidedBy ? " by " + o.decidedBy : "") + (o.note ? ": " + o.note : "")}</div>}
                  {o.status === "Pending" && o.mine && <div style={{ fontSize: "13px", lineHeight: "18px", color: "#6B7385", marginTop: "2px" }}>You asked for this one; somebody else decides it.</div>}
                  {can && dec?.id === o.id && <textarea value={dec.note} onChange={(e) => this.setLorry({ decline: { id: o.id, note: String(e.target.value).slice(0, 300) } })} placeholder="Why it is declined" aria-label="Why it is declined" rows={2} style={{ width: "100%", minHeight: "64px", boxSizing: "border-box", marginTop: "8px", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "10px 12px", fontSize: "16px", lineHeight: "22px", color: "#1A1E28", background: "#FFFFFF", fontFamily: "inherit" }} />}
                  {can && (
                    <div style={{ display: "flex", gap: "8px", marginTop: "8px" }}>
                      <button onClick={() => void this.lorryDecide(o.id, false)} style={{ ...btn("s", 46), flex: 1 }}>Decline</button>
                      <button onClick={() => void this.lorryDecide(o.id, true)} style={{ ...btn("p", 46), flex: 1 }}>Approve</button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <div style={{ flex: "none", background: "#FFFFFF", borderTop: "1px solid #EDEFF3", padding: "10px 16px 16px 16px" }}>
          <button onClick={close} style={btn("s", 56)}>Back to loading</button>
        </div>
      </div>
    );
  }

  /** The answer to a scan on the lorry, shown big over the camera. */
  /** The last box that went on, as a band over the camera: green on, amber already on. It stays until the next scan replaces it. */
  /** Whether any order on this lorry has dispatch stickers with ids: those load by box and sticker. */
  lorryStickered(): boolean {
    return !!this.state.lorry.board?.stickers?.length;
  }

  /**
   * Half a pair, over the camera: which of the two is read, which is wanted
   * next, and a way to drop it — the wrong box picked up is put down, not
   * forced through.
   */
  renderHalf(h: LorryHalf): ReactNode {
    const step = (on: boolean, done: boolean, label: string): ReactNode => (
      <span style={{ display: "flex", alignItems: "center", gap: "6px", padding: "5px 10px", borderRadius: "14px", fontSize: "14px", fontWeight: 700, background: done ? "rgba(255,255,255,0.22)" : on ? "#FFFFFF" : "rgba(255,255,255,0.10)", color: on && !done ? "#6835FB" : "#FFFFFF" }}>
        {done ? ic("check", 15, "#FFFFFF") : null}
        {label}
      </span>
    );
    const boxFirst = h.kind === "box";
    return (
      <div key={h.code} role="status" style={{ flex: "none", margin: "0 12px 4px 12px", borderRadius: "18px", background: "#6835FB", color: "#FFFFFF", padding: "12px 14px 14px 16px", position: "relative", zIndex: 2, animation: "fx-up 160ms cubic-bezier(0.2,0,0.2,1)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          {step(boxFirst, boxFirst, "Box")}
          <span style={{ opacity: 0.7, display: "flex" }}>{ic("chev", 16, "#FFFFFF")}</span>
          {step(!boxFirst, !boxFirst, "Dispatch sticker")}
          <span style={{ flex: 1 }} />
          <button onClick={() => this.setHalf(null)} style={{ height: "36px", padding: "0 14px", borderRadius: "18px", border: "1.5px solid rgba(255,255,255,0.5)", background: "transparent", color: "#FFFFFF", fontSize: "14px", fontWeight: 700, cursor: "pointer" }}>Cancel</button>
        </div>
        <div style={{ fontSize: "21px", lineHeight: "27px", fontWeight: 800, marginTop: "10px" }}>{h.says}</div>
        <div style={{ ...mono, fontSize: "14px", fontWeight: 600, marginTop: "2px", opacity: 0.85 }}>{(boxFirst ? "Box " : "Sticker ") + h.code}</div>
      </div>
    );
  }

  renderFeed(fd: Feed): ReactNode {
    const ok = fd.tone === "ok";
    return (
      <div key={fd.at} role="status" style={{ flex: "none", margin: "0 12px 4px 12px", borderRadius: "18px", overflow: "hidden", background: ok ? "#1D7A45" : "#B77B08", color: "#FFFFFF", padding: "12px 16px", position: "relative", zIndex: 2, animation: "fx-up 160ms cubic-bezier(0.2,0,0.2,1)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
          <span style={{ flex: 1, minWidth: 0, fontSize: "22px", lineHeight: "28px", fontWeight: 800 }}>{(ok ? "✓ " : "↺ ") + fd.title}</span>
          {!!fd.count && <span style={{ flex: "none", fontSize: "15px", fontWeight: 800, background: "rgba(255,255,255,0.18)", borderRadius: "12px", padding: "4px 10px" }}>{fd.count}</span>}
        </div>
        <div style={{ ...mono, fontSize: "14px", fontWeight: 600, marginTop: "2px", opacity: 0.9 }}>{fd.code}</div>
        <div style={{ fontSize: "15px", lineHeight: "21px", marginTop: "4px" }}>{fd.text}</div>
      </div>
    );
  }

  /** Scans that came in behind a refusal: said, so nobody believes they were counted. */
  droppedNote(n: number): ReactNode {
    return <div style={{ marginTop: "10px", padding: "12px 14px", borderRadius: "12px", background: "#FCECEC", color: "#B3261E", fontSize: "15px", lineHeight: "22px", fontWeight: 700 }}>{n + (n === 1 ? " scan after this one was" : " scans after this one were") + " not counted. Scan " + (n === 1 ? "it" : "them") + " again."}</div>;
  }

  renderLorryRes(): ReactNode {
    const r = this.state.lorry.res!;
    const col = r.tone === "ok" ? "#1D7A45" : r.tone === "warn" ? "#B77B08" : "#B3261E";
    const ov = r.override ?? [];
    return (
      <div style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, background: "rgba(14,16,22,0.55)", display: "flex", flexDirection: "column", justifyContent: "flex-end", zIndex: 6 }}>
        <div style={{ width: "100%", background: "#FFFFFF", color: "#1A1E28", borderRadius: "26px 26px 0 0", overflow: "hidden" }}>
          <div style={{ background: col, color: "#FFFFFF", padding: "14px 18px", fontSize: "20px", lineHeight: "26px", fontWeight: 800 }}>{(r.tone === "ok" ? "✓ " : r.tone === "warn" ? "↺ " : "✕ ") + r.title}</div>
          <div style={{ padding: "14px 18px 20px 18px" }}>
            <div style={{ ...mono, fontSize: "13px", color: "#6B7385" }}>{r.code}</div>
            <div style={{ fontSize: "17px", lineHeight: "24px", marginTop: "6px" }}>{r.text}</div>
            {!!r.fix && <div style={{ marginTop: "12px", padding: "12px 14px", borderRadius: "12px", background: "#F7F8FA", fontSize: "15px", lineHeight: "22px" }}><span style={{ fontWeight: 700 }}>What to do: </span>{r.fix}</div>}
            {!!this.state.scan?.dropped && this.droppedNote(this.state.scan.dropped)}
            <div style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
              {ov.length > 0 && <button onClick={() => this.setLorry({ ask: { code: r.code, items: ov, sku: ov.length === 1 ? ov[0].sku : null, reason: "", busy: false, err: "" } })} style={{ ...btn("s", 58), flex: 1 }}>Ask for an override</button>}
              <button onClick={() => this.clearRefusal()} style={{ ...btn("p", 58), flex: 1 }}>{r.tone === "bad" ? "OK, scan next" : "Scan next"}</button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  /** Asking for an override: which item still short on this lorry the box goes in place of, and why. */
  renderLorryAsk(): ReactNode {
    const a = this.state.lorry.ask!;
    return (
      <div style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, background: "rgba(14,16,22,0.55)", display: "flex", flexDirection: "column", justifyContent: "flex-end", zIndex: 7 }}>
        <div style={{ width: "100%", maxHeight: "92%", overflowY: "auto", background: "#FFFFFF", color: "#1A1E28", borderRadius: "26px 26px 0 0", padding: "18px 18px 20px 18px", display: "flex", flexDirection: "column", gap: "10px" }}>
          <div style={{ fontSize: "20px", lineHeight: "26px", fontWeight: 800 }}>Ask for an override</div>
          <div style={{ ...mono, fontSize: "13px", color: "#6B7385" }}>{a.code}</div>
          <div style={{ fontSize: "15px", fontWeight: 700 }}>In place of which item?</div>
          {a.items.map((i) => (
            <button key={i.sku} onClick={() => this.setLorry({ ask: { ...a, sku: i.sku, err: "" } })} style={{ display: "flex", alignItems: "center", width: "100%", minHeight: "52px", padding: "10px 12px", borderRadius: "14px", border: a.sku === i.sku ? "2px solid #6835FB" : "1px solid #DDE1E8", background: a.sku === i.sku ? "#F1ECFF" : "#FFFFFF", textAlign: "left", cursor: "pointer", fontSize: "16px", fontWeight: 600 }}>{i.label}</button>
          ))}
          <div style={{ fontSize: "15px", fontWeight: 700, marginTop: "4px" }}>Why must this box go?</div>
          <textarea value={a.reason} onChange={(e) => this.setLorry({ ask: { ...a, reason: String(e.target.value).slice(0, 500), err: "" } })} placeholder="Who agreed, and what the customer was told" aria-label="Why must this box go" rows={3} style={{ width: "100%", minHeight: "84px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "12px", fontSize: "17px", lineHeight: "23px", color: "#1A1E28", background: "#FFFFFF", fontFamily: "inherit" }} />
          {!!a.err && <div style={{ fontSize: "14px", lineHeight: "20px", color: "#B3261E", fontWeight: 600 }}>{a.err}</div>}
          <div style={{ display: "flex", gap: "10px", marginTop: "6px" }}>
            <button onClick={() => this.setLorry({ ask: null })} style={{ ...btn("s", 58), flex: 1 }}>Cancel</button>
            <button onClick={() => void this.lorryAsk()} style={{ ...btn(a.busy ? "off" : "p", 58), flex: 2 }}>{a.busy ? "Asking…" : "Request override"}</button>
          </div>
        </div>
      </div>
    );
  }

  /** A box scanned on Home that more than one lorry needs: the one time a transport is asked about again. */
  renderLorryPick(): ReactNode {
    const p = this.state.lorry.pick!;
    const go = (key: string) => {
      this.setLorry({ pick: null });
      this.setState({ scan: null });
      this.openLorry(key, p.code);
    };
    return (
      <div style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, background: "rgba(14,16,22,0.55)", display: "flex", flexDirection: "column", justifyContent: "flex-end", zIndex: 6 }}>
        <div style={{ width: "100%", background: "#FFFFFF", color: "#1A1E28", borderRadius: "26px 26px 0 0", padding: "18px 18px 20px 18px", display: "flex", flexDirection: "column", gap: "10px" }}>
          <span style={{ display: "flex" }}><Pill l="Found" bg="#E9F5EE" fg="#1D7A45" /></span>
          <div style={{ fontSize: "20px", lineHeight: "25px", fontWeight: 700 }}>{p.name}</div>
          <div style={{ ...mono, fontSize: "13px", color: "#6B7385" }}>{p.code}</div>
          <div style={{ fontSize: "15px", fontWeight: 700, marginTop: "4px" }}>Load onto</div>
          {p.lorries.map((l) => (
            <button key={l.key} onClick={() => go(l.key)} style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%", minHeight: "56px", padding: "10px 12px", borderRadius: "14px", border: "1px solid #DDE1E8", background: "#FFFFFF", textAlign: "left", cursor: "pointer" }}>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "block", fontSize: "16px", fontWeight: 700 }}>{lorryName(l.name)}</span>
                <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{"needs " + nf(l.need) + " more of this"}</span>
              </span>
              <span style={{ fontSize: "14px", fontWeight: 700, color: "#5223E0" }}>Load →</span>
            </button>
          ))}
          <button onClick={() => this.setLorry({ pick: null })} style={{ ...btn("s", 56), marginTop: "6px" }}>OK</button>
        </div>
      </div>
    );
  }

  /* ================================================================ quality check */

  openQc() {
    const blank: QcEntry = { loading: true, err: null, tests: [], waiting: [], decided: [], pick: null, results: {}, note: "", saving: false, saved: null };
    this.setState({ sheet: null, route: "qc", qc: blank }, () => void this.loadQc());
  }

  /** Merges onto the LATEST quality-check state, like `setStock`. */
  setQc(p: Partial<QcEntry>) {
    this.setState((st) => (st.qc ? { qc: { ...st.qc, ...p } } : null));
  }

  async loadQc() {
    if (!this.state.qc) return;
    this.setQc({ loading: true, err: null });
    try {
      const r = await call("qcKit");
      if (r.ok) this.setQc({ loading: false, tests: r.tests, waiting: r.waiting, decided: r.decided });
      else this.setQc({ loading: false, err: { title: r.title, text: r.text, fix: r.fix } });
    } catch (e) {
      this.setQc({ loading: false, err: trouble(e, { title: "No network", text: "The lots could not be loaded.", fix: "Check the Wi-Fi and tap Try again. A quality decision needs the network — it is checked against the Testing list the moment it arrives." }) });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  /** A lot already decided opens with the answers it was decided on, so changing one test is one tap. */
  pickQc(lot: QcLot) {
    this.setQc({ pick: lot, results: { ...lot.tests }, note: lot.status === "Rejected" ? (lot.note ?? "") : "", saving: false, saved: null, err: null });
  }

  async saveQc(verdict: "Approved" | "Rejected") {
    const s = this.state.qc;
    if (!s?.pick || s.saving) return;
    this.setQc({ saving: true, err: null });
    try {
      const r = await call("qcDecide", { lot: s.pick.lot, verdict, results: s.results, note: s.note.trim() || null });
      if (r.ok) {
        this.setQc({ saving: false, saved: { msg: r.msg, lot: r.lot } });
        this.toast(r.msg);
        return;
      }
      this.setQc({ saving: false, err: { title: r.title, text: r.text, fix: r.fix } });
    } catch (e) {
      this.setQc({ saving: false, err: trouble(e, { title: "No network", text: "The decision is not saved yet.", fix: "Check the Wi-Fi and press the button again." }) });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  /** Back from a lot to the list — reloading it, so a lot just decided moves down. */
  qcBack() {
    const s = this.state.qc;
    if (s?.pick) {
      const reload = !!s.saved;
      this.setQc({ pick: null, saved: null, err: null });
      if (reload) void this.loadQc();
      return;
    }
    this.setState({ route: "more", qc: null });
  }

  /* ================================================================ reached transporter
   * Logistics → To transporter, step 2, from the godown itself: pick the
   * transporter, the phone checks it is within reach of the godown's pin (or
   * saves the pin where there is none), and the bills are marked. The server
   * judges again with the same rule (lib/factory/reach-transporter.ts).
   */

  private rtWatch: GeoWatch | null = null;

  openRt() {
    const blank: RtEntry = { loading: true, err: null, kit: null, q: "", fix: null, locErr: null, open: null, sel: [], pinGodown: null, pinLabel: "", sure: false, saving: false, refused: null, done: null, doneOf: null, asked: null, asking: false, note: "" };
    this.setState({ sheet: null, route: "rt", rt: blank }, () => {
      void this.loadRt();
      this.rtLocate();
    });
  }

  /** Merges onto the LATEST reached-transporter state, like `setQc`. */
  setRt(p: Partial<RtEntry>) {
    this.setState((st) => (st.rt ? { rt: { ...st.rt, ...p } } : null));
  }

  /** Watch the position while the screen is open; every reading replaces the last (they sharpen). */
  rtLocate() {
    this.rtStop();
    this.setRt({ locErr: null });
    this.rtWatch = watchFix(
      (fix) => this.setRt({ fix, locErr: null }),
      (why) => this.setRt({ locErr: why }),
    );
  }

  rtStop() {
    this.rtWatch?.();
    this.rtWatch = null;
  }

  async loadRt() {
    if (!this.state.rt) return;
    this.setRt({ loading: true, err: null });
    try {
      const r = await call("reachKit");
      if (r.ok) this.setRt({ loading: false, kit: r });
      else this.setRt({ loading: false, err: { title: r.title, text: r.text, fix: r.fix } });
    } catch (e) {
      this.setRt({ loading: false, err: trouble(e, { title: "No network", text: "The bills could not be loaded.", fix: "Check the network and tap Try again. Marking reached needs the network — the office sees it the moment you press." }) });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  rtGroup(): RtGroup | null {
    const s = this.state.rt;
    if (!s?.open) return null;
    return s.kit?.groups.find((g) => g.key === s.open) ?? (s.done && s.doneOf?.key === s.open ? s.doneOf : null);
  }

  pickRt(g: RtGroup) {
    const unpinned = g.godowns.filter((x) => x.lat == null);
    this.setRt({ open: g.key, sel: g.bills.map((b) => b.id), pinGodown: unpinned.length ? unpinned[0].id : "new", pinLabel: "", sure: false, refused: null, done: null, doneOf: null, asked: null, asking: false, note: "" });
    if (!this.rtWatch) this.rtLocate();
  }

  rtBack() {
    const s = this.state.rt;
    if (s?.done) {
      this.setRt({ open: null, done: null, doneOf: null, refused: null });
      if (!this.rtWatch) this.rtLocate();
      return void this.loadRt();
    }
    if (s?.open) return this.setRt({ open: null, refused: null, asking: false });
    this.rtStop();
    this.setState({ route: "more", rt: null });
  }

  rtToggle(id: string) {
    const s = this.state.rt;
    if (!s) return;
    this.setRt({ sel: s.sel.includes(id) ? s.sel.filter((x) => x !== id) : [...s.sel, id], refused: null });
  }

  async markRt(pin: boolean) {
    const s = this.state.rt, g = this.rtGroup();
    if (!s || !g || !s.fix || s.saving || !s.sel.length) return;
    this.setRt({ saving: true, refused: null });
    try {
      const r = await call("reachMark", {
        transporter: g.key,
        ids: s.sel,
        fix: s.fix,
        pin: pin ? { godownId: s.pinGodown === "new" ? null : s.pinGodown, label: s.pinLabel.trim() || null } : null,
      });
      if (r.ok) {
        this.rtStop();
        this.setRt({ saving: false, done: r, doneOf: g });
        this.toast(r.msg);
        void this.loadRtQuiet();
        return;
      }
      this.setRt({ saving: false, refused: { title: r.title, text: r.text, fix: r.fix } });
    } catch (e) {
      this.setRt({ saving: false, refused: trouble(e, { title: "No network", text: "Nothing is marked yet.", fix: "Check the network and press again. Pressing twice never marks twice." }) });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  /** The list again behind the done screen, so the bills just marked are gone when the loader goes back. */
  async loadRtQuiet() {
    try {
      const r = await call("reachKit");
      if (r.ok) this.setRt({ kit: r });
    } catch (e) {
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  async askRt() {
    const s = this.state.rt, g = this.rtGroup();
    if (!s || !g || !s.fix || s.saving) return;
    this.setRt({ saving: true, refused: null });
    try {
      const r = await call("reachAsk", { transporter: g.key, ids: s.sel.length ? s.sel : g.bills.map((b) => b.id), fix: s.fix, note: s.note.trim() || null });
      if (r.ok) {
        const kit = s.kit ? { ...s.kit, groups: s.kit.groups.map((x) => (x.key === g.key ? { ...x, asked: { at: new Date().toISOString() } } : x)) } : null;
        this.setRt({ saving: false, asking: false, asked: r.msg, kit });
        this.toast("Sent to the office");
        return;
      }
      this.setRt({ saving: false, refused: { title: r.title, text: r.text, fix: r.fix } });
    } catch (e) {
      this.setRt({ saving: false, refused: trouble(e, { title: "No network", text: "It is not sent yet.", fix: "Check the network and press again." }) });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  /* ================================================================ lot testing
   * ERP → Purchase → Lot testing on the phone: the same queue, the same
   * evidence per test, saved and decided by the ERP's own handlers under the
   * person's own ERP access (lib/factory/lot-test.ts).
   */

  openLot() {
    const blank: LtEntry = { loading: true, err: null, kit: null, tab: "toTest", pick: null, values: {}, local: {}, uploading: null, remark: "", saving: false, confirmFail: false, saved: null };
    this.setState({ sheet: null, route: "lot", lt: blank }, () => void this.loadLt());
  }

  /** Merges onto the LATEST lot-testing state, like `setQc`. */
  setLt(p: Partial<LtEntry>) {
    this.setState((st) => (st.lt ? { lt: { ...st.lt, ...p } } : null));
  }

  async loadLt() {
    if (!this.state.lt) return;
    this.setLt({ loading: true, err: null });
    try {
      const r = await call("lotKit");
      if (r.ok) this.setState((st) => (st.lt ? { lt: { ...st.lt, loading: false, kit: r, tab: st.lt.kit ? st.lt.tab : !r.toTest.length && r.toVerify.length ? "toVerify" : "toTest" } } : null));
      else this.setLt({ loading: false, err: { title: r.title, text: r.text, fix: r.fix } });
    } catch (e) {
      this.setLt({ loading: false, err: trouble(e, { title: "No network", text: "The lots could not be loaded.", fix: "Check the Wi-Fi and tap Try again. Lot testing needs the network — it is saved straight into the ERP." }) });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  pickLt(lot: LtLot) {
    this.setLt({ pick: lot, values: { ...lot.values }, local: {}, uploading: null, remark: lot.bucket === "toTest" ? "" : (lot.remark ?? ""), saving: false, confirmFail: false, saved: null, err: null });
  }

  /** Changed since it was opened: Verify reads what is SAVED, so it waits for Save. */
  ltDirty(): boolean {
    const s = this.state.lt;
    if (!s?.pick) return false;
    const a = s.pick.values, b = s.values;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) if ((a[k] ?? "") !== (b[k] ?? "")) return true;
    return s.pick.bucket !== "toTest" && (s.pick.remark ?? "") !== s.remark;
  }

  async saveLt() {
    const s = this.state.lt;
    if (!s?.pick || s.saving || s.uploading) return;
    this.setLt({ saving: true, err: null });
    try {
      const r = await call("lotSave", { id: s.pick.id, bucket: s.pick.bucket, values: s.values, remark: s.remark.trim() || null });
      if (r.ok) {
        const first = s.pick.bucket === "toTest";
        this.setLt({ saving: false, saved: { title: first ? "Test saved" : "Evidence saved", msg: r.msg, tone: "ok" } });
        this.toast(r.msg);
        return;
      }
      this.setLt({ saving: false, err: { title: r.title, text: r.text, fix: r.fix } });
    } catch (e) {
      this.setLt({ saving: false, err: trouble(e, { title: "No network", text: "The test is not saved yet.", fix: "Check the Wi-Fi and press Save again." }) });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  async decideLt(verdict: "verify" | "unverify") {
    const s = this.state.lt;
    if (!s?.pick || s.saving) return;
    this.setLt({ saving: true, err: null, confirmFail: false });
    try {
      const r = await call("lotDecide", s.pick.id, verdict);
      if (r.ok) {
        this.setLt({ saving: false, saved: { title: verdict === "verify" ? "Verified" : "Not verified", msg: r.msg, tone: verdict === "verify" ? "ok" : "bad" } });
        this.toast(r.msg);
        return;
      }
      this.setLt({ saving: false, err: { title: r.title, text: r.text, fix: r.fix } });
    } catch (e) {
      this.setLt({ saving: false, err: trouble(e, { title: "No network", text: "The decision is not saved yet.", fix: "Check the Wi-Fi and press the button again." }) });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  /** Back from a lot to the list — reloading it, so a lot just saved moves on. */
  ltBack() {
    const s = this.state.lt;
    if (s?.pick) {
      const reload = !!s.saved;
      this.setLt({ pick: null, saved: null, err: null, confirmFail: false });
      if (reload) void this.loadLt();
      return;
    }
    this.setState({ route: "more", lt: null });
  }

  /** The field a photo is being taken for, and the hidden camera input it comes in through. */
  ltPhotoFor: string | null = null;
  ltInput: HTMLInputElement | null = null;

  ltInputEl(): ReactNode {
    return <input ref={(el) => { this.ltInput = el; }} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { void this.ltPhotoTaken(e.target.files?.[0]); e.target.value = ""; }} />;
  }

  /** A test photo: the camera, shrunk, uploaded at once — Lot testing needs the network, so it is never kept for later. */
  ltPhoto(k: string) {
    if (!this.state.lt?.pick || this.state.lt.uploading) return;
    this.ltPhotoFor = k;
    this.ltInput?.click();
  }

  async ltPhotoTaken(file: File | undefined) {
    const k = this.ltPhotoFor;
    if (!file || !k || !this.state.lt) return;
    const blob = await shrinkPhoto(file);
    const local = URL.createObjectURL(blob);
    this.setState((st) => (st.lt ? { lt: { ...st.lt, uploading: k, err: null, local: { ...st.lt.local, [k]: local } } } : null));
    let id: string | null = null;
    try {
      const body = new FormData();
      body.append("file", blob, "test.jpg");
      const r = await fetch("/api/factory/photo", { method: "POST", body });
      const j = (await r.json().catch(() => ({}))) as { id?: string; error?: string };
      if (r.ok && j.id) id = j.id;
      else this.toast(j.error ?? "The photo was not taken in. Take it again.", "warn");
    } catch {
      this.toast("No network. Take the photo again when it is back.", "warn");
    }
    this.setState((st) => {
      if (!st.lt) return null;
      const values = { ...st.lt.values };
      const kept = { ...st.lt.local };
      if (id) values[k] = id;
      else delete kept[k];
      return { lt: { ...st.lt, uploading: null, values, local: kept } };
    });
  }

  /** A test photo on screen: the one just taken, or one already on the test. */
  ltImg(k: string): ReactNode {
    const s = this.state.lt!;
    const src = s.local[k] ?? (s.values[k] ? "/api/factory/photo/" + s.values[k] : null);
    if (!src) return null;
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt="" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />;
  }

  renderLot(): ReactNode {
    const st = this.state, T = this.T(), s = st.lt;
    const fact = (l: string, v: string, tone?: string) => (
      <div key={l} style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "10px 0", borderBottom: "1px solid #EDEFF3" }}>
        <span style={{ fontSize: "15px", color: "#6B7385" }}>{l}</span>
        <span style={{ fontSize: "15px", fontWeight: 700, color: tone ?? "#1A1E28", textAlign: "right", flex: 1 }}>{v}</span>
      </div>
    );
    const errBox = (e: { title: string; text: string; fix: string }) => (
      <div style={{ padding: "14px", borderRadius: "14px", background: "#FCECEC" }}>
        <div style={{ fontSize: "17px", fontWeight: 700, color: "#B3261E" }}>{e.title}</div>
        <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}>{e.text}</div>
        <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}><span style={{ fontWeight: 700 }}>What to do: </span>{e.fix}</div>
      </div>
    );
    const round = { width: "44px", height: "44px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" } as CSSProperties;
    const head = (
      <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
        <button onClick={() => this.ltBack()} aria-label={T.back} style={round}>{ic("back", 22, "#5223E0")}</button>
        <span style={{ flex: 1 }}>
          <span style={{ display: "block", fontSize: "20px", fontWeight: 700 }}>Lot testing</span>
          <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>Chemical lots that came in, tested before use</span>
        </span>
        {!s?.pick && <button onClick={() => void this.loadLt()} aria-label="Refresh" style={round}>{ic("sync", 22, "#5223E0")}</button>}
      </div>
    );
    /* The page scrolls; the column inside it never shrinks its rows to fit. */
    const wrap = (kids: ReactNode) => (
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>{head}{kids}</div>
        {this.ltInputEl()}
      </div>
    );
    if (!s) return wrap(null);
    const kit = s.kit;
    const TONE: Record<LtLot["bucket"], { bg: string; fg: string; l: string }> = {
      toTest: { bg: "#FDF6E7", fg: "#8A5C05", l: "To test" },
      toVerify: { bg: "#E8F1FD", fg: "#1A5BB5", l: "To verify" },
      verified: { bg: "#E9F5EE", fg: "#1D7A45", l: "Verified" },
      failed: { bg: "#FCECEC", fg: "#B3261E", l: "Not verified" },
    };
    const tags = (tests: string[]) => <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>{tests.map((t) => <Pill key={t} l={t} bg="#EDEFF3" fg="#3D4453" />)}</div>;
    const p = s.pick;

    /* ---- the answer */
    if (p && s.saved) {
      const ok = s.saved.tone === "ok";
      const next = s.saved.title === "Test saved" || s.saved.title === "Evidence saved" ? "It waits for the verifier now. It cannot be used until it is verified." : ok ? "The lot is released. It is on the purchase register now." : "The lot stays held. The office will see it under Failed.";
      return wrap(
        <>
          <div style={{ ...card, padding: "16px", border: "2px solid " + (ok ? "#BFE3CC" : "#F6CFCF") }}>
            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "50%", background: ok ? "#E9F5EE" : "#FCECEC", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic(ok ? "check" : "alert", 28, ok ? "#1D7A45" : "#B3261E")}</span>
              <span style={{ flex: 1 }}>
                <span style={{ display: "block", fontSize: "22px", fontWeight: 700, color: ok ? "#1D7A45" : "#B3261E" }}>{s.saved.title}</span>
                <span style={{ display: "block", fontSize: "15px", color: "#6B7385" }}>{p.item + " · " + p.lot}</span>
              </span>
            </div>
            <div style={{ marginTop: "12px", fontSize: "15px", lineHeight: "21px", color: "#3D4453" }}>{s.saved.msg}</div>
            <div style={{ marginTop: "6px", fontSize: "14px", lineHeight: "20px", color: "#6B7385" }}>{next}</div>
          </div>
          <button onClick={() => this.ltBack()} style={btn("p", 58)}>Test the next lot</button>
        </>,
      );
    }

    /* ---- one lot */
    if (p && kit) {
      const tt = TONE[p.bucket];
      const may = p.bucket === "toTest" ? kit.canRecord : p.bucket !== "verified" && kit.canEdit;
      const dirty = this.ltDirty();
      const need = p.fields.filter((f) => f.req && !s.values[f.k]);
      const canSave = may && !s.saving && !s.uploading && (p.bucket === "toTest" ? !need.length : dirty);
      const photos = p.fields.filter((f) => f.t === "photo");
      const readings = p.fields.filter((f) => f.t !== "photo");
      const choice = (k: string, o: string) => {
        const on = s.values[k] === o;
        return (
          <button key={o} onClick={() => may && this.setLt({ values: { ...s.values, [k]: o }, err: null })} aria-label={o} aria-pressed={on} style={{ flex: 1, height: "48px", borderRadius: "12px", border: "2px solid " + (on ? "#6835FB" : "#DDE1E8"), background: on ? "#F7F4FF" : "#FFFFFF", color: on ? "#3D14A8" : "#3D4453", fontSize: "16px", fontWeight: 700, cursor: may ? "pointer" : "default", display: "flex", alignItems: "center", justifyContent: "center" }}>{o}</button>
        );
      };
      const reading = (f: LtField) =>
        f.t === "select" ? (
          <div key={f.k} style={{ ...card, padding: "12px 14px", display: "flex", flexDirection: "column", gap: "8px" }}>
            <span style={{ fontSize: "16px", fontWeight: 700 }}>{f.l + (f.req ? "" : " (optional)")}</span>
            <div style={{ display: "flex", gap: "8px" }}>{(f.opts ?? []).map((o) => choice(f.k, o))}</div>
          </div>
        ) : (
          this.fieldEl({
            l: f.l + (f.req ? "" : " (optional)"),
            v: s.values[f.k] ? Number(s.values[f.k]) : null,
            unit: "",
            open: () => may && this.openKp({ l: f.l, unit: "", v: s.values[f.k] ? Number(s.values[f.k]) : null, decimals: true, max: f.max ?? null, ...(f.max != null ? { maxL: "Between " + f.min + " and " + f.max + "." } : {}), set: (v) => this.setLt({ values: { ...s.values, [f.k]: String(v) }, err: null }) }),
            ...(f.min != null && f.max != null ? { sub: "Between " + f.min + " and " + f.max } : {}),
          })
        );
      const tile = (f: LtField) => {
        const has = !!(s.local[f.k] || s.values[f.k]);
        const busy = s.uploading === f.k;
        return (
          <div key={f.k} style={{ width: "48%", display: "flex", flexDirection: "column", gap: "6px" }}>
            <button onClick={() => may && void this.ltPhoto(f.k)} aria-label={(has ? "Retake " : "Take ") + f.l} style={{ width: "100%", height: "140px", borderRadius: "14px", overflow: "hidden", padding: "0", border: has ? "1px solid #E1E4EA" : "1.5px dashed " + (f.req ? "#B9A6FF" : "#C2C8D2"), background: has ? "#EDEFF3" : "#FFFFFF", cursor: may ? "pointer" : "default", display: "flex", alignItems: "center", justifyContent: "center", position: "relative" }}>
              {has ? this.ltImg(f.k) : <span style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "6px" }}>{ic("camera", 28, "#5223E0")}<span style={{ fontSize: "14px", fontWeight: 700, color: "#5223E0" }}>{may ? "Take photo" : "No photo"}</span></span>}
              {busy && <span style={{ position: "absolute", left: "0", right: "0", bottom: "0", padding: "4px 0", background: "rgba(26,30,40,0.6)", color: "#FFFFFF", fontSize: "12px", fontWeight: 700, textAlign: "center" }}>Sending…</span>}
            </button>
            <span style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453" }}>{f.l.replace(/ photo$/i, "")}{has && may && !busy ? <span style={{ fontWeight: 600, color: "#5223E0" }}>{" · tap to retake"}</span> : null}</span>
          </div>
        );
      };
      const inputStyle: CSSProperties = { width: "100%", height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", fontSize: "17px", color: "#1A1E28", background: "#FFFFFF" };
      const verifyBlock = !kit.canVerify ? kit.verifyWhy : dirty ? "Save the evidence first." : p.missing.length ? "Evidence missing: " + p.missing.join(", ") : "";
      return wrap(
        <>
          <div style={{ ...card, padding: "16px" }}>
            <span style={{ display: "block", fontSize: "21px", lineHeight: "26px", fontWeight: 700 }}>{p.item}</span>
            <span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#3D4453", marginTop: "2px" }}>{p.lot}</span>
            {fact("From", p.line)}
            {!!p.qty && fact("Quantity", p.qty)}
            {fact("Arrived", p.waiting ? p.waiting + " ago" : p.received.slice(0, 10), p.late ? "#B3261E" : undefined)}
            {fact("Now", tt.l, tt.fg)}
            {!!p.tester && fact("Tested by", p.tester + (p.date ? " · " + p.date : ""))}
          </div>
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
            <span style={{ fontSize: "18px", fontWeight: 700 }}>Tests</span>
            <span style={{ fontSize: "14px", color: "#6B7385" }}>{p.tests.length + (p.tests.length === 1 ? " test" : " tests")}</span>
          </div>
          {p.tests.length ? tags(p.tests) : <div style={{ ...card, padding: "16px", fontSize: "15px", lineHeight: "21px", color: "#6B7385" }}>This item has no tests on its Testing list. The office sets them in ERP → Masters → Raw materials.</div>}
          {photos.length > 0 && <span style={{ fontSize: "18px", fontWeight: 700 }}>Photos</span>}
          {photos.length > 0 && <div style={{ display: "flex", flexWrap: "wrap", gap: "12px 4%" }}>{photos.map(tile)}</div>}
          {readings.length > 0 && <span style={{ fontSize: "18px", fontWeight: 700 }}>Readings</span>}
          {readings.map(reading)}
          {may && (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <span style={{ fontSize: "15px", color: "#6B7385" }}>Remark (optional)</span>
              <input onFocus={(e) => this.revealField(e.currentTarget)} value={s.remark} onChange={(e) => this.setLt({ remark: String(e.target.value).slice(0, 1000), err: null })} maxLength={1000} placeholder="Anything the verifier should know" aria-label="Remark" style={inputStyle} />
            </div>
          )}
          {!may && !!p.remark && p.bucket !== "toTest" && <div style={{ ...card, padding: "12px 14px", fontSize: "15px", lineHeight: "21px", color: "#3D4453" }}><span style={{ color: "#6B7385" }}>Remark · </span>{p.remark}</div>}
          {p.bucket === "toTest" && may && need.length > 0 && <MsgBox m={msg("Still to record: " + need.map((f) => f.l.replace(/ photo$/i, " photo")).join(", ") + ".", "info")} />}
          {p.bucket === "toVerify" && p.missing.length > 0 && !dirty && <MsgBox m={msg("The verifier needs: " + p.missing.join(", ") + ".", "warn")} />}
          {!may && p.bucket !== "verified" && <MsgBox m={msg(p.bucket === "toTest" ? "Recording a test needs Lot testing in the ERP with Access." : "Changing the evidence needs Edit on Lot testing in the ERP.", "info")} />}
          {s.err && errBox(s.err)}
          {may && <button onClick={() => void this.saveLt()} style={btn(canSave ? (p.bucket === "toTest" ? "p" : "s") : "off", p.bucket === "toTest" ? 60 : 54)}>{s.saving ? "Saving…" : s.uploading ? "Wait for the photo…" : p.bucket === "toTest" ? "Save test — send to the verifier" : dirty ? "Save evidence" : "Nothing changed"}</button>}
          {(p.bucket === "toVerify" || p.bucket === "failed") && (
            <button onClick={() => !verifyBlock && void this.decideLt("verify")} style={btn(!verifyBlock && !s.saving ? "p" : "off", 60)}>{s.saving ? "Saving…" : "Verify — release the lot"}</button>
          )}
          {p.bucket === "verified" && kit.canVerify && !s.confirmFail && <button onClick={() => this.setLt({ confirmFail: true })} style={btn("s", 54)}>Mark not verified</button>}
          {p.bucket === "toVerify" && kit.canVerify && !s.confirmFail && <button onClick={() => this.setLt({ confirmFail: true })} style={btn("s", 54)}>Not verified</button>}
          {s.confirmFail && (
            <div style={{ ...card, padding: "14px", display: "flex", flexDirection: "column", gap: "10px", border: "2px solid #F6CFCF" }}>
              <span style={{ fontSize: "16px", lineHeight: "22px", fontWeight: 700 }}>{"Mark " + p.item + " (" + p.lot + ") not verified? It stays held and is not used."}</span>
              <div style={{ display: "flex", gap: "10px" }}>
                <button onClick={() => this.setLt({ confirmFail: false })} style={{ ...btn("s", 52), flex: 1 }}>Keep it</button>
                <button onClick={() => void this.decideLt("unverify")} style={{ ...btn("d", 52), flex: 1 }}>Not verified</button>
              </div>
            </div>
          )}
          {!kit.canVerify && p.bucket === "toVerify" && <div style={{ fontSize: "14px", lineHeight: "20px", color: "#6B7385", textAlign: "center" }}>{"Waiting for the verifier. " + kit.verifyWhy}</div>}
        </>,
      );
    }

    /* ---- the list */
    const row = (l: LtLot) => {
      const tt = TONE[l.bucket];
      return (
        <button key={l.bucket + l.id} onClick={() => this.pickLt(l)} style={{ ...card, padding: "14px 16px", display: "flex", flexDirection: "column", alignItems: "stretch", gap: "6px", textAlign: "left", cursor: "pointer" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <span style={{ fontSize: "17px", fontWeight: 700, flex: 1 }}>{l.item}</span>
            <span style={{ ...mono, fontSize: "13px", color: "#6B7385" }}>{l.lot}</span>
          </div>
          <span style={{ fontSize: "14px", color: "#3D4453" }}>{l.line + (l.qty ? " · " + l.qty : "")}</span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
            <Pill l={tt.l} bg={tt.bg} fg={tt.fg} />
            {l.waiting && <Pill l={"Waiting " + l.waiting} bg={l.late ? "#FCECEC" : "#EDEFF3"} fg={l.late ? "#B3261E" : "#3D4453"} />}
            {l.bucket === "toVerify" && l.missing.length > 0 && <Pill l="Evidence missing" bg="#FDF6E7" fg="#8A5C05" />}
            {l.tests.map((t) => <Pill key={t} l={t} bg="#F7F8FA" fg="#6B7385" />)}
          </div>
        </button>
      );
    };
    const lists = { toTest: kit?.toTest ?? [], toVerify: kit?.toVerify ?? [], decided: kit?.decided ?? [] };
    const tab = (t: LtEntry["tab"], l: string) => {
      const on = s.tab === t;
      return <button key={t} onClick={() => this.setLt({ tab: t })} aria-pressed={on} style={{ padding: "10px 14px", borderRadius: "18px", border: "none", background: on ? "#6835FB" : "#F1ECFF", color: on ? "#FFFFFF" : "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer", display: "flex", alignItems: "center", gap: "6px" }}>{l}<span style={{ padding: "0 6px", borderRadius: "10px", lineHeight: "20px", fontSize: "12px", background: on ? "rgba(255,255,255,0.25)" : "#FFFFFF" }}>{String(lists[t].length)}</span></button>;
    };
    const EMPTY: Record<LtEntry["tab"], string> = {
      toTest: "Nothing to test. Chemical lots come here as they are received.",
      toVerify: "Nothing waiting for the verifier.",
      decided: "No lot was decided in the last week.",
    };
    return wrap(
      <>
        {s.err && errBox(s.err)}
        {s.err && <button onClick={() => void this.loadLt()} style={btn("s", 54)}>Try again</button>}
        {s.loading && !kit && !s.err && <div style={{ fontSize: "15px", color: "#6B7385" }}>Loading…</div>}
        {kit && (
          <>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
              {tab("toTest", "To test")}
              {tab("toVerify", "To verify")}
              {tab("decided", "Done this week")}
            </div>
            {s.tab !== "decided" && lists[s.tab].length > 0 && <span style={{ fontSize: "13px", color: "#6B7385" }}>Every lot waiting, oldest first</span>}
            {lists[s.tab].length ? lists[s.tab].map(row) : <div style={{ ...card, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>{EMPTY[s.tab]}</div>}
          </>
        )}
      </>,
    );
  }

  /* ============================================================ purchase requirement
   * The in-charge asks the office to buy what the department needs: the item
   * and how much. Nothing is counted on the way — the purchase goes straight
   * to its method in the ERP (lib/factory/purchase.ts).
   */

  openReq() {
    const blank: ReqEntry = { loading: true, err: null, kit: null, view: "list", tab: "open", dept: null, q: "", lines: [], requiredBy: "", priority: "Medium", remarks: "", key: "", saving: false, saved: null, open: null, ask: null, expand: null, find: "" };
    this.setState({ sheet: null, route: "req", req: blank }, () => void this.loadReq());
  }

  /** Merges onto the LATEST requirement state, like `setQc`. */
  setReq(p: Partial<ReqEntry>) {
    this.setState((st) => (st.req ? { req: { ...st.req, ...p } } : null));
  }

  async loadReq() {
    if (!this.state.req) return;
    this.setReq({ loading: true, err: null });
    try {
      const r = await call("reqKit");
      if (r.ok) this.setState((st) => (st.req ? { req: { ...st.req, loading: false, kit: r, dept: st.req.dept ?? r.depts[0]?.key ?? null } } : null));
      else this.setReq({ loading: false, err: { title: r.title, text: r.text, fix: r.fix } });
    } catch (e) {
      this.setReq({ loading: false, err: trouble(e, { title: "No network", text: "The requirements could not be loaded.", fix: "Check the Wi-Fi and tap Try again. A requirement needs the network, so it is never raised twice." }) });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  /** A date `days` after the kit's today, as YYYY-MM-DD. */
  reqDay(days: number): string {
    const d = new Date((this.state.req?.kit?.today ?? "") + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + days);
    const two = (n: number) => (n < 10 ? "0" : "") + n;
    return d.getUTCFullYear() + "-" + two(d.getUTCMonth() + 1) + "-" + two(d.getUTCDate());
  }

  /** "Thu 16 Oct" for a YYYY-MM-DD; `short` drops the month: "Thu 16". */
  reqDayWords(iso: string | null, short?: boolean): string {
    if (!iso) return "";
    const d = new Date(iso + "T00:00:00Z");
    const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return DOW[d.getUTCDay()] + " " + d.getUTCDate() + (short ? "" : " " + MON[d.getUTCMonth()]);
  }

  startReq() {
    const s = this.state.req;
    if (!s?.kit) return;
    this.setReq({ view: "pick", lines: [], q: "", requiredBy: this.reqDay(2), priority: "Medium", remarks: "", key: mintReqKey(), saved: null, err: null, ask: null, dept: s.dept ?? s.kit.depts[0]?.key ?? null });
  }

  /** Tap Add (or an item already added): how much to buy. */
  askReqItem(it: ReqItem) {
    const have = this.state.req?.lines.find((l) => l.itemId === it.id);
    this.setReq({ ask: { itemId: it.id, need: have ? String(have.need) : "" } });
  }

  /** The quick amounts and the − / + step for how an item is bought. */
  reqQuick(it: ReqItem): { step: number; quick: number[]; hint: string } {
    if (it.buyUnit === "Pcs") return { step: 100, quick: [100, 250, 500, 1000], hint: "Shortcuts follow how this item is bought." };
    return { step: 200, quick: [200, 400, 600, 1000], hint: "Drum = 200 " + (it.buyUnit === "Kg" ? "kg" : "L") + ". Shortcuts follow how this item is bought." };
  }

  addReqLine() {
    const s = this.state.req, a = s?.ask;
    if (!s || !a) return;
    const need = Number(a.need);
    if (!Number.isFinite(need) || need <= 0) return this.toast("Enter how much to buy", "warn");
    const line = { itemId: a.itemId, need };
    const lines = s.lines.some((l) => l.itemId === a.itemId) ? s.lines.map((l) => (l.itemId === a.itemId ? line : l)) : s.lines.concat([line]);
    this.setReq({ lines, ask: null, err: null });
  }

  pickReqDay() {
    const days = Array.from({ length: 28 }, (_, i) => this.reqDay(i));
    this.setState({
      sheet: {
        type: "tiles", title: "Needed by", sub: "Pick the day the department needs it in hand.",
        groups: [{ cols: 4, items: days.map((d) => ({ l: this.reqDayWords(d, true), sub: this.reqDayWords(d).split(" ").pop(), v: d })) }],
        pick: (v) => { this.setState({ sheet: null }); this.setReq({ requiredBy: v }); },
      },
    });
  }

  async sendReq() {
    const s = this.state.req;
    if (!s?.dept || s.saving || !s.lines.length) return;
    this.setReq({ saving: true, err: null });
    try {
      const r = await call("reqRaise", { key: s.key, dept: s.dept, requiredBy: s.requiredBy, priority: s.priority, remarks: s.remarks.trim() || null, lines: s.lines });
      if (r.ok) {
        this.setReq({ saving: false, saved: r, view: "sent" });
        return;
      }
      this.setReq({ saving: false, err: { title: r.title, text: r.text, fix: r.fix } });
    } catch (e) {
      this.setReq({ saving: false, err: trouble(e, { title: "No network", text: "The requirement is not sent yet. It is still on this screen.", fix: "Check the Wi-Fi and press Raise requirement again — it will not be raised twice." }) });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  cancelReqLine(l: ReqLine) {
    this.setState({
      sheet: {
        type: "reason", title: "Cancel " + l.item + "?", sub: "The office stops buying it. Say why.", danger: true, okL: "Cancel item",
        reasons: ["Not needed any more", "Asked for by mistake", "Wrong quantity — raising a new one", "Found stock in another godown"],
        done: (reason) => void this.doCancelReq(l.id, reason),
      },
    });
  }

  async doCancelReq(id: string, reason: string) {
    this.setState({ sheet: null });
    try {
      const r = await call("reqCancel", id, reason);
      if (!r.ok) return this.toast(r.error, "warn");
      this.toast(r.msg);
      void this.loadReq();
    } catch (e) {
      this.toast("No network — nothing was cancelled", "warn");
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  reqBack() {
    const s = this.state.req;
    if (!s) return this.setState({ route: "more" });
    if (s.ask) return this.setReq({ ask: null });
    if (s.view === "send") return this.setReq({ view: "pick", err: null });
    if (s.view === "pick" && s.lines.length)
      return this.setState({ sheet: { type: "reason", title: "Leave this requirement?", sub: "The items you added are not sent.", reasons: ["Yes, leave it"], okL: "Leave", danger: true, done: () => this.setState({ sheet: null, req: { ...s, view: "list", lines: [] } }) } });
    if (s.view === "pick" || s.view === "detail") return this.setReq({ view: "list", open: null, err: null });
    if (s.view === "sent") return this.setReq({ view: "list", saved: null }), void this.loadReq();
    this.setState({ route: "more", req: null });
  }

  /** Keeps a field in view once the phone's keyboard has opened and the page has shrunk under it. */
  revealField(el: HTMLElement) {
    const go = () => el.scrollIntoView({ block: "center", behavior: "smooth" });
    window.setTimeout(go, 300);
    window.visualViewport?.addEventListener("resize", go, { once: true });
  }

  /** The new-requirement steps take the whole screen, as the design draws them: no header bar, no tabs. */
  reqFullScreen(): boolean {
    const s = this.state.req;
    return this.state.route === "req" && !!s && (s.view === "pick" || s.view === "send" || s.view === "sent" || s.view === "detail");
  }

  /** The sheet that adds one item: how much to buy. Nothing is counted first. */
  renderReqAsk(it: ReqItem): ReactNode {
    const s = this.state.req!, a = s.ask!;
    const round = { width: "40px", height: "40px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "none" } as CSSProperties;
    const bu = it.buyUnit === "Litre" ? "L" : it.buyUnit === "Kg" ? "kg" : "pcs";
    const purpleBtn = (on: boolean, l: string, run: () => void) => <button onClick={() => on && run()} style={btn(on ? "p" : "off", 58)}>{l}</button>;
    const q = this.reqQuick(it);
    const n = Number(a.need) || 0;
    const setNeed = (v: number) => this.setReq({ ask: { ...a, need: v > 0 ? String(Math.round(v * 1000) / 1000) : "" } });
    const sq: CSSProperties = { width: "60px", height: "60px", flex: "none", borderRadius: "14px", border: "none", background: "#F1ECFF", color: "#5223E0", fontSize: "30px", fontWeight: 700, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" };
    const body: ReactNode = (
      <>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: "21px", lineHeight: "27px", fontWeight: 700 }}>{it.name}</div>
            <div style={{ fontSize: "13px", fontWeight: 600, color: "#6B7385", marginTop: "4px" }}>{it.how}</div>
          </div>
          <button onClick={() => this.setReq({ ask: null })} aria-label="Close" style={round}>{ic("x", 20, "#5223E0")}</button>
        </div>
        {it.openReq && <MsgBox m={msg("Already asked for on " + it.openReq + ". Add it again only if the department needs more.", "info")} />}
        <div>
          <div style={{ fontSize: "15px", fontWeight: 700, marginBottom: "6px" }}>How much to buy?</div>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <button onClick={() => setNeed(Math.max(0, n - q.step))} aria-label="Less" style={sq}>−</button>
            <label style={{ flex: 1, minWidth: 0, height: "60px", borderRadius: "14px", border: "2px solid #6835FB", background: "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "center", gap: "6px", padding: "0 10px" }}>
              <input onFocus={(e) => this.revealField(e.currentTarget)} value={a.need} onChange={(e) => this.setReq({ ask: { ...a, need: String(e.target.value).replace(it.buyUnit === "Pcs" ? /[^\d]/g : /[^\d.]/g, "").slice(0, 8) } })} inputMode={it.buyUnit === "Pcs" ? "numeric" : "decimal"} placeholder="0" aria-label={"How much " + it.name + " to buy"} style={{ width: "100%", minWidth: 0, border: "none", outline: "none", background: "transparent", fontSize: "28px", fontWeight: 700, color: "#1A1E28", textAlign: "center" }} />
              <span style={{ fontSize: "17px", fontWeight: 600, color: "#6B7385", flex: "none" }}>{bu}</span>
            </label>
            <button onClick={() => setNeed(n + q.step)} aria-label="More" style={sq}>＋</button>
          </div>
        </div>
        <div style={{ display: "flex", gap: "8px" }}>
          {q.quick.map((v) => {
            const on = n === v;
            return <button key={v} onClick={() => setNeed(v)} style={{ flex: 1, padding: "10px 4px", borderRadius: "18px", border: "none", background: on ? "#6835FB" : "#F1ECFF", color: on ? "#FFFFFF" : "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer" }}>{nf(v) + " " + bu}</button>;
          })}
        </div>
        <div style={{ fontSize: "13px", color: "#6B7385" }}>{q.hint}</div>
        {purpleBtn(n > 0, "Add to requirement", () => this.addReqLine())}
      </>
    );
    return (
      <div onClick={() => this.setReq({ ask: null })} style={{ position: "absolute", inset: 0, background: "rgba(14,16,22,0.5)", zIndex: 40, display: "flex", alignItems: "flex-end" }}>
        <div onClick={(e) => e.stopPropagation()} role="dialog" className="fx-scroll" aria-label={it.name} style={{ width: "100%", maxHeight: "94%", overflowY: "auto", background: "#FFFFFF", borderRadius: "26px 26px 0 0", padding: "10px 20px 18px 20px", display: "flex", flexDirection: "column", gap: "14px", animation: "fx-up 200ms cubic-bezier(0.2,0,0.2,1)" }}>
          <div style={{ width: "44px", height: "5px", borderRadius: "3px", background: "#DDE1E8", alignSelf: "center", flex: "none" }} />
          {body}
        </div>
      </div>
    );
  }

  renderReq(): ReactNode {
    const st = this.state, T = this.T(), s = st.req;
    const round = { width: "44px", height: "44px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "none" } as CSSProperties;
    const errBox = (e: { title: string; text: string; fix: string }) => (
      <div style={{ padding: "14px", borderRadius: "14px", background: "#FCECEC" }}>
        <div style={{ fontSize: "17px", fontWeight: 700, color: "#B3261E" }}>{e.title}</div>
        <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}>{e.text}</div>
        <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}><span style={{ fontWeight: 700 }}>What to do: </span>{e.fix}</div>
      </div>
    );
    const kit = s?.kit ?? null;
    const deptLabel = (k: string | null) => kit?.depts.find((d) => d.key === k)?.label ?? "";
    const view = s?.view ?? "list";
    const titles: Record<ReqEntry["view"], [string, string]> = {
      list: ["Purchase requirements", (kit?.depts.map((d) => d.label).join(" · ") ?? "") + (kit ? " · " + kit.godown : "")],
      pick: ["New requirement", "Step 1 of 2 · What do you need?"],
      send: ["New requirement", "Step 2 of 2 · Check and send"],
      sent: ["", ""],
      detail: [s?.open ?? "", deptLabel(kit?.reqs.find((x) => x.no === s?.open)?.dept ?? null)],
    };
    const head = (
      <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
        <button onClick={() => this.reqBack()} aria-label={view === "pick" ? "Close" : T.back} style={round}>{ic(view === "pick" ? "x" : "back", 22, "#5223E0")}</button>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: "block", fontSize: "20px", fontWeight: 700, ...(view === "detail" ? mono : {}) }}>{titles[view][0]}</span>
          {!!titles[view][1] && <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{titles[view][1]}</span>}
        </span>
        {view === "list" && <button onClick={() => void this.loadReq()} aria-label="Refresh" style={round}>{ic("sync", 22, "#5223E0")}</button>}
      </div>
    );
    const wrap = (kids: ReactNode, foot?: ReactNode, overlay?: ReactNode, noHead?: boolean) => (
      <>
        <div className="fx-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 16px 16px", display: "flex", flexDirection: "column", gap: "10px" }}>{!noHead && head}{kids}</div>
        {foot && <div style={{ flex: "none", background: "#FFFFFF", borderTop: "1px solid #EDEFF3", padding: "12px 16px 16px 16px" }}>{foot}</div>}
        {overlay}
      </>
    );
    if (!s) return wrap(null);
    if (!kit) return wrap(<>{s.loading && <div style={{ fontSize: "15px", color: "#6B7385" }}>Loading…</div>}{s.err && errBox(s.err)}{s.err && <button onClick={() => void this.loadReq()} style={btn("s", 52)}>Try again</button>}</>);

    const unitW = (u: string) => (u === "Litre" ? "L" : u === "Kg" ? "kg" : "pcs");
    const qtyW = (n: number, u: string) => nf(n) + " " + unitW(u);
    const PRI: Record<string, { bg: string; fg: string; l: string }> = { Urgent: { bg: "#FCECEC", fg: "#B3261E", l: "Urgent" }, Medium: { bg: "#EDEFF3", fg: "#3D4453", l: "Medium" }, "For Stock": { bg: "#EDEFF3", fg: "#3D4453", l: "For stock" } };
    const tag = (l: string, bg: string, fg: string) => <Pill key={l} l={l} bg={bg} fg={fg} />;
    const stageTone = (l: ReqLine) =>
      l.step < 0 ? { bg: "#EDEFF3", fg: "#6B7385" } : l.step >= kit.steps.length ? { bg: "#E9F5EE", fg: "#1D7A45" } : l.step <= 1 ? { bg: "#FDF6E7", fg: "#8A5C05" } : l.step >= 3 ? { bg: "#E8F1FD", fg: "#1A5BB5" } : { bg: "#F1ECFF", fg: "#3D14A8" };
    const cardS = card;

    /* ---- the list */
    if (view === "list") {
      const f = s.find.trim().toLowerCase();
      const mine = kit.reqs.filter((r) => r.state === s.tab && (!f || r.no.toLowerCase().includes(f) || r.lines.some((l) => l.item.toLowerCase().includes(f))));
      const n = (t: ReqEntry["tab"]) => kit.reqs.filter((r) => r.state === t).length;
      const tab = (t: ReqEntry["tab"], l: string) => {
        const on = s.tab === t;
        return <button key={t} onClick={() => this.setReq({ tab: t })} aria-pressed={on} style={{ padding: "10px 14px", borderRadius: "18px", border: "none", background: on ? "#6835FB" : "#F1ECFF", color: on ? "#FFFFFF" : "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer", display: "flex", alignItems: "center", gap: "6px" }}>{l}<span style={{ padding: "0 6px", borderRadius: "10px", lineHeight: "20px", fontSize: "12px", background: on ? "rgba(255,255,255,0.25)" : "#FFFFFF" }}>{n(t)}</span></button>;
      };
      const bar = (lines: ReqLine[]) => {
        const live = lines.filter((l) => l.step >= 0);
        const min = live.length ? Math.min(...live.map((l) => l.step)) : -1;
        return (
          <div style={{ display: "flex", gap: "4px", marginTop: "12px" }}>
            {kit.steps.map((x, i) => <span key={x} style={{ flex: 1, height: "5px", borderRadius: "3px", background: min < 0 ? "#EDEFF3" : i < min ? "#6835FB" : i === min ? "#F0B43C" : "#EDEFF3" }} />)}
          </div>
        );
      };
      return wrap(
        <>
          <button onClick={() => this.startReq()} style={btn("p", 58)}>{ic("plus", 22, "#FFFFFF")}Raise a requirement</button>
          <label style={{ height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", background: "#FFFFFF", display: "flex", alignItems: "center", gap: "10px" }}>
            {ic("search", 18, "#9BA3B2")}
            <input onFocus={(e) => this.revealField(e.currentTarget)} value={s.find} onChange={(e) => this.setReq({ find: String(e.target.value).slice(0, 60) })} placeholder="Search by REQ number or item" aria-label="Search requirements" style={{ flex: 1, minWidth: 0, border: "none", outline: "none", background: "transparent", fontSize: "17px", color: "#1A1E28" }} />
          </label>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>{tab("open", "Open")}{tab("received", "Received")}{tab("cancelled", "Cancelled")}</div>
          {s.err && errBox(s.err)}
          {mine.length ? mine.map((r) => {
            const pr = PRI[r.priority];
            const shown = r.lines.slice(0, 3);
            const done = r.lines.filter((l) => l.step >= kit.steps.length).length;
            const live = r.lines.filter((l) => l.step >= 0).length;
            return (
              <button key={r.no} onClick={() => this.setReq({ view: "detail", open: r.no, expand: null })} style={{ ...cardS, padding: "14px", textAlign: "left", cursor: "pointer", display: "block", width: "100%" }}>
                <span style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                  <span style={{ ...mono, fontSize: "15px", fontWeight: 600, color: "#1A1E28" }}>{r.no}</span>
                  <span style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                    {kit.depts.length > 1 && tag(deptLabel(r.dept), "#F1ECFF", "#3D14A8")}
                    {tag(pr.l, pr.bg, pr.fg)}
                  </span>
                </span>
                <span style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "10px" }}>
                  {shown.map((l) => {
                    const t = stageTone(l);
                    return (
                      <span key={l.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                        <span style={{ fontSize: "15px", fontWeight: 700, color: "#1A1E28", flex: 1, minWidth: 0 }}>{l.item}<span style={{ fontWeight: 500, color: "#6B7385" }}>{" · " + qtyW(l.qty, l.unit)}</span></span>
                        {tag(l.stage, t.bg, t.fg)}
                      </span>
                    );
                  })}
                  {r.lines.length > 3 && <span style={{ fontSize: "13px", fontWeight: 700, color: "#5223E0" }}>{"+ " + (r.lines.length - 3) + " more"}</span>}
                </span>
                {r.state === "open" && bar(r.lines)}
                <span style={{ display: "flex", justifyContent: "space-between", gap: "8px", marginTop: "10px", fontSize: "13px", color: "#6B7385" }}>
                  <span>{(r.requiredBy ? "Needed by " + this.reqDayWords(r.requiredBy) : "Raised " + this.reqDayWords(r.date))}</span>
                  <span style={{ fontWeight: 700, color: done === live && live ? "#1D7A45" : "#3D4453" }}>{r.state === "cancelled" ? "Cancelled" : done + " of " + live + " received"}</span>
                </span>
              </button>
            );
          }) : !s.loading && <div style={{ ...cardS, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>{f ? "Nothing matches “" + s.find + "”." : s.tab === "open" ? "Nothing asked for yet. Tap Raise a requirement when the department needs something." : "None in the last 60 days."}</div>}
          {s.loading && <div style={{ fontSize: "15px", color: "#6B7385" }}>Loading…</div>}
        </>,
      );
    }

    /* ---- one requirement, item by item */
    if (view === "detail") {
      const r = kit.reqs.find((x) => x.no === s.open);
      if (!r) return wrap(<div style={{ ...cardS, padding: "20px", color: "#6B7385" }}>That requirement is no longer on the list.</div>);
      const pr = PRI[r.priority];
      const where = /godown/i.test(r.godown) ? r.godown : r.godown + " godown";
      const fact = (l: string, v: ReactNode, last?: boolean) => (
        <div key={l} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", padding: "11px 0", borderBottom: last ? "none" : "1px solid #EDEFF3" }}>
          <span style={{ fontSize: "15px", color: "#6B7385" }}>{l}</span>
          <span style={{ fontSize: "15px", fontWeight: 700, textAlign: "right" }}>{v}</span>
        </div>
      );
      const live = r.lines.filter((l) => l.step >= 0);
      const done = live.filter((l) => l.step >= kit.steps.length).length;
      return wrap(
        <>
          <div style={{ ...cardS, padding: "2px 16px" }}>
            {fact("Needed by", r.requiredBy ? this.reqDayWords(r.requiredBy) : "—")}
            {fact("How urgent", tag(pr.l, pr.bg, pr.fg))}
            {fact("Raised", this.reqDayWords(r.date) + (r.by ? " · " + r.by : ""))}
            {fact("Deliver to", where)}
            {fact("Progress", r.state === "cancelled" ? "Cancelled" : done + " of " + live.length + " received", !r.remarks)}
            {!!r.remarks && <div style={{ padding: "11px 0", fontSize: "15px", lineHeight: "21px", color: "#3D4453" }}><span style={{ color: "#6B7385" }}>Note · </span>{r.remarks}</div>}
          </div>
          {this.sectionLabel("Items · " + r.lines.length)}
          {r.lines.map((l) => {
            const t = stageTone(l);
            const open = s.expand === l.id;
            const cur = Math.min(Math.max(l.step, 0), kit.steps.length);
            const facts: [string, string][] = [];
            if (l.po) facts.push(["Purchase order", l.po + (l.vendor ? " · " + l.vendor : "")]);
            else if (l.vendor) facts.push(["Vendor", l.vendor]);
            if (l.received != null) facts.push(["Received", qtyW(l.received, l.unit) + " of " + qtyW(l.qty, l.unit)]);
            return (
              <div key={l.id} style={{ ...cardS, padding: "14px", display: "flex", flexDirection: "column", gap: "10px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: "block", fontSize: "17px", fontWeight: 700 }}>{l.item}</span>
                    <span style={{ display: "block", fontSize: "14px", color: "#6B7385", marginTop: "2px" }}>{"Need " + qtyW(l.qty, l.unit)}</span>
                  </span>
                  {tag(l.stage, t.bg, t.fg)}
                </div>
                {l.step >= 0 && (
                  <div style={{ display: "flex", gap: "4px" }}>
                    {kit.steps.map((x, i) => <span key={x} style={{ flex: 1, height: "6px", borderRadius: "3px", background: i < cur ? "#1D7A45" : i === cur ? "#F0B43C" : "#EDEFF3" }} />)}
                  </div>
                )}
                <div style={{ fontSize: "14px", lineHeight: "20px", color: "#3D4453" }}>{l.next}</div>
                {!!facts.length && (
                  <div style={{ borderTop: "1px solid #EDEFF3" }}>
                    {facts.map(([a, b], i) => (
                      <div key={a} style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "9px 0", borderBottom: i < facts.length - 1 ? "1px solid #EDEFF3" : "none", fontSize: "14px" }}>
                        <span style={{ color: "#6B7385" }}>{a}</span><span style={{ fontWeight: 700, textAlign: "right" }}>{b}</span>
                      </div>
                    ))}
                  </div>
                )}
                {l.step >= 0 && (
                  <button onClick={() => this.setReq({ expand: open ? null : l.id })} style={{ background: "none", border: "none", padding: 0, color: "#5223E0", fontSize: "14px", fontWeight: 700, cursor: "pointer", textAlign: "left" }}>{open ? "Hide the steps" : "Show every step"}</button>
                )}
                {open && (
                  <div style={{ display: "flex", flexDirection: "column" }}>
                    {kit.steps.map((x, i) => {
                      const isDone = i < l.step || l.step >= kit.steps.length, now = i === l.step;
                      return (
                        <div key={x} style={{ display: "flex", gap: "12px", alignItems: "stretch" }}>
                          <div style={{ width: "22px", display: "flex", flexDirection: "column", alignItems: "center" }}>
                            <span style={{ width: "14px", height: "14px", borderRadius: "50%", marginTop: "3px", flex: "none", background: isDone ? "#1D7A45" : now ? "#FFFFFF" : "#DDE1E8", border: now ? "3px solid #F0B43C" : "none", boxSizing: "border-box" }} />
                            {i < kit.steps.length - 1 && <span style={{ flex: 1, width: "2px", minHeight: "8px", margin: "2px 0", background: isDone ? "#1D7A45" : "#DDE1E8" }} />}
                          </div>
                          <span style={{ paddingBottom: "10px", fontSize: "15px", lineHeight: "20px", fontWeight: isDone || now ? 700 : 500, color: isDone || now ? "#1A1E28" : "#9BA3B2" }}>{x}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
                {l.cancel && (l.cancel.ok ? (
                  <button onClick={() => this.cancelReqLine(l)} style={{ ...btn("s", 52), color: "#B3261E", border: "1.5px solid #F6CFCF" }}>{"Cancel " + l.item + "…"}</button>
                ) : <div style={{ fontSize: "13px", color: "#6B7385", textAlign: "center" }}>{l.cancel.why}</div>)}
              </div>
            );
          })}
        </>,
      );
    }

    /* ---- the answer */
    if (view === "sent" && s.saved) {
      const sv = s.saved;
      return wrap(
        <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center", gap: "14px", padding: "8px" }}>
          <span style={{ width: "80px", height: "80px", borderRadius: "50%", background: "#E9F5EE", display: "flex", alignItems: "center", justifyContent: "center", alignSelf: "center" }}>{ic("check", 42, "#1D7A45")}</span>
          <div style={{ textAlign: "center" }}>
            <div style={{ fontSize: "26px", lineHeight: "32px", fontWeight: 700 }}>Requirement raised</div>
            <div style={{ ...mono, fontSize: "17px", color: "#3D4453", marginTop: "4px" }}>{sv.no + " · " + PRI[s.priority].l + " · by " + this.reqDayWords(s.requiredBy)}</div>
          </div>
          <div style={{ ...cardS, padding: "6px 16px" }}>
            <div style={{ fontSize: "12px", fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "#6B7385", padding: "8px 0 4px 0" }}>Items</div>
            {sv.lines.map((l, i) => (
              <div key={l.item} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", padding: "10px 0", borderBottom: i < sv.lines.length - 1 ? "1px solid #EDEFF3" : "none" }}>
                <span style={{ fontSize: "15px", fontWeight: 700 }}>{l.item}</span>
                <span style={{ fontSize: "15px", color: "#3D4453" }}>{qtyW(l.qty, l.unit)}</span>
              </div>
            ))}
          </div>
          <div style={{ ...cardS, padding: "14px 16px" }}>
            <div style={{ fontSize: "15px", fontWeight: 700, marginBottom: "6px" }}>What happens next</div>
            {sv.next.map((x) => <div key={x} style={{ fontSize: "14px", lineHeight: "21px", color: "#3D4453" }}>{x}</div>)}
          </div>
          <button onClick={() => this.reqBack()} style={btn("p", 58)}>Done</button>
        </div>,
        undefined,
        undefined,
        true,
      );
    }

    const dept = kit.depts.find((d) => d.key === s.dept) ?? kit.depts[0];
    const itemOf = (id: string) => dept?.items.find((i) => i.id === id);
    const what = s.dept === "filling" ? "cans and drums" : s.dept === "packing" ? "boxes and stationery" : "chemicals";

    /* ---- step 2: when, how urgent, and send */
    if (view === "send") {
      const days: [string, number][] = [["Tomorrow", 1], ["In 2 days", 2], ["In a week", 7]];
      const preset = days.some(([, d]) => this.reqDay(d) === s.requiredBy);
      const seg = (on: boolean, danger?: boolean): CSSProperties => ({ flex: 1, minWidth: 0, height: "52px", borderRadius: "12px", border: "2px solid " + (on ? (danger ? "#B3261E" : "#6835FB") : "#DDE1E8"), background: on ? (danger ? "#FCECEC" : "#F7F4FF") : "#FFFFFF", color: on ? (danger ? "#B3261E" : "#3D14A8") : "#3D4453", fontSize: "16px", fontWeight: 700, cursor: "pointer", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", lineHeight: "19px" });
      const small = { fontSize: "11px", fontWeight: 600, color: "#6B7385" } as CSSProperties;
      const lbl = (t: string) => <div style={{ fontSize: "14px", color: "#6B7385", marginBottom: "6px" }}>{t}</div>;
      const where = /godown/i.test(kit.godown) ? kit.godown : kit.godown + " godown";
      return wrap(
        <>
          <div style={{ ...cardS, padding: "2px 14px" }}>
            <div style={{ display: "flex", padding: "10px 0", borderBottom: "1px solid #EDEFF3", fontSize: "12px", fontWeight: 700, letterSpacing: "0.05em", textTransform: "uppercase", color: "#6B7385" }}>
              <span style={{ flex: 1 }}>Item</span><span style={{ width: "90px", textAlign: "right" }}>Need</span>
            </div>
            {s.lines.map((l, i) => {
              const it = itemOf(l.itemId);
              return (
                <div key={l.itemId} style={{ display: "flex", padding: "11px 0", borderBottom: i < s.lines.length - 1 ? "1px solid #EDEFF3" : "none", fontSize: "15px" }}>
                  <span style={{ flex: 1, fontWeight: 700 }}>{it?.name ?? ""}</span>
                  <span style={{ width: "90px", textAlign: "right", fontWeight: 700 }}>{qtyW(l.need, it?.buyUnit ?? "")}</span>
                </div>
              );
            })}
          </div>
          <div>{lbl("Needed by")}
            <div style={{ display: "flex", gap: "6px" }}>
              {days.map(([l, d]) => {
                const v = this.reqDay(d);
                return <button key={l} onClick={() => this.setReq({ requiredBy: v })} style={seg(s.requiredBy === v)}>{l}<span style={small}>{this.reqDayWords(v, true)}</span></button>;
              })}
              <button onClick={() => this.pickReqDay()} style={seg(!preset)}>{preset ? "📅" : this.reqDayWords(s.requiredBy, true)}<span style={small}>{preset ? "Pick" : "Picked"}</span></button>
            </div>
          </div>
          <div>{lbl("How urgent?")}
            <div style={{ display: "flex", gap: "6px" }}>
              {(["Urgent", "Medium", "For Stock"] as const).map((p) => <button key={p} onClick={() => this.setReq({ priority: p })} style={seg(s.priority === p, p === "Urgent")}>{PRI[p].l}</button>)}
            </div>
          </div>
          <div>{lbl("Deliver to")}
            <div style={{ ...cardS, borderRadius: "14px", padding: "12px 14px", display: "flex", justifyContent: "space-between", alignItems: "center" }}><span style={{ fontSize: "16px", fontWeight: 700 }}>{where}</span><span style={{ fontSize: "14px", color: "#6B7385" }}>where you work</span></div>
          </div>
          <div>{lbl("Note for the office (optional)")}
            <textarea onFocus={(e) => this.revealField(e.currentTarget)} value={s.remarks} onChange={(e) => this.setReq({ remarks: String(e.target.value).slice(0, 1000) })} placeholder="What it is for, or anything the buyer should know" aria-label="Note for the office" rows={3} style={{ width: "100%", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "12px", fontSize: "17px", lineHeight: "23px", color: "#1A1E28", background: "#FFFFFF", resize: "none", fontFamily: "inherit" }} />
          </div>
          {s.err && errBox(s.err)}
        </>,
        <button onClick={() => void this.sendReq()} style={btn(s.saving ? "off" : "p", 58)}>{s.saving ? "Sending…" : "Raise requirement"}</button>,
      );
    }

    /* ---- step 1: pick the items and how much */
    const q = s.q.trim().toLowerCase();
    const items = (dept?.items ?? []).filter((i) => !q || i.name.toLowerCase().includes(q));
    const chosen = new Set(s.lines.map((l) => l.itemId));
    const row = (it: ReqItem) => {
      const l = s.lines.find((x) => x.itemId === it.id);
      return (
        <div key={it.id} style={{ ...cardS, padding: "12px 14px", display: "flex", alignItems: "center", gap: "12px", border: l ? "2px solid #6835FB" : cardS.border }}>
          <button onClick={() => this.askReqItem(it)} style={{ flex: 1, minWidth: 0, textAlign: "left", background: "none", border: "none", padding: 0, cursor: "pointer" }}>
            <span style={{ display: "block", fontSize: "16px", fontWeight: 700, color: "#1A1E28" }}>{it.name}</span>
            {l ? (
              <span style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "6px" }}>
                {tag("✓ Need " + qtyW(l.need, it.buyUnit), "#F1ECFF", "#3D14A8")}
              </span>
            ) : (
              <span style={{ display: "block", fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>
                {it.how}
                {it.openReq && <span style={{ color: "#3D14A8", fontWeight: 700 }}>{" · already on " + it.openReq}</span>}
              </span>
            )}
          </button>
          {l ? (
            <button onClick={() => this.setReq({ lines: s.lines.filter((x) => x.itemId !== it.id) })} style={{ background: "none", border: "none", color: "#B3261E", fontSize: "14px", fontWeight: 700, cursor: "pointer", flex: "none" }}>Remove</button>
          ) : (
            <button onClick={() => this.askReqItem(it)} style={{ height: "40px", padding: "0 16px", borderRadius: "12px", border: "1.5px solid #DDE1E8", background: "#FFFFFF", color: "#5223E0", fontSize: "15px", fontWeight: 700, cursor: "pointer", flex: "none", display: "flex", alignItems: "center", gap: "4px" }}>{ic("plus", 16, "#5223E0")}Add</button>
          )}
        </div>
      );
    };
    const sec = (l: string) => this.sectionLabel(l);
    const onList = items.filter((i) => chosen.has(i.id));
    const recent = items.filter((i) => !chosen.has(i.id) && i.recent);
    const rest = items.filter((i) => !chosen.has(i.id) && !i.recent);
    const asking = s.ask ? itemOf(s.ask.itemId) : null;
    const n = s.lines.length;
    return wrap(
      <>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "flex-end" }}>
          {kit.depts.map((d) => {
            const on = d.key === dept?.key;
            return <button key={d.key} onClick={() => !on && (n ? this.toast("Send or remove the items first — a requirement is for one department", "warn") : this.setReq({ dept: d.key }))} aria-pressed={on} style={{ padding: "10px 14px", borderRadius: "18px", border: "none", background: on ? "#6835FB" : "#F1ECFF", color: on ? "#FFFFFF" : "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer" }}>{d.label}</button>;
          })}
        </div>
        <label style={{ height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", background: "#FFFFFF", display: "flex", alignItems: "center", gap: "10px" }}>
          {ic("search", 18, "#9BA3B2")}
          <input onFocus={(e) => this.revealField(e.currentTarget)} value={s.q} onChange={(e) => this.setReq({ q: String(e.target.value).slice(0, 60) })} placeholder={"Search " + what} aria-label={"Search " + what} style={{ flex: 1, minWidth: 0, border: "none", outline: "none", background: "transparent", fontSize: "17px", color: "#1A1E28" }} />
        </label>
        {!!onList.length && sec("On this requirement · " + onList.length)}
        {onList.map(row)}
        {!!recent.length && sec("Asked for recently")}
        {recent.map(row)}
        {!!rest.length && sec("All " + what)}
        {rest.map(row)}
        {!items.length && <div style={{ ...cardS, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>{q ? "Nothing matches “" + s.q + "”." : "No " + what + " for " + (dept?.label ?? "this department") + ". The office adds them in ERP → Masters → Raw materials."}</div>}
      </>,
      <button onClick={() => n && this.setReq({ view: "send", err: null })} style={btn(n ? "p" : "off", 58)}>{n ? "Next · " + n + " item" + (n > 1 ? "s" : "") : "Next · add an item first"}</button>,
      asking ? this.renderReqAsk(asking) : null,
    );
  }

  renderQc(): ReactNode {
    const st = this.state, T = this.T(), s = st.qc;
    const fact = (l: string, v: string, tone?: string) => (
      <div key={l} style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "10px 0", borderBottom: "1px solid #EDEFF3" }}>
        <span style={{ fontSize: "15px", color: "#6B7385" }}>{l}</span>
        <span style={{ fontSize: "15px", fontWeight: 700, color: tone ?? "#1A1E28", textAlign: "right", flex: 1 }}>{v}</span>
      </div>
    );
    const errBox = (e: { title: string; text: string; fix: string }) => (
      <div style={{ padding: "14px", borderRadius: "14px", background: "#FCECEC" }}>
        <div style={{ fontSize: "17px", fontWeight: 700, color: "#B3261E" }}>{e.title}</div>
        <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}>{e.text}</div>
        <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}><span style={{ fontWeight: 700 }}>What to do: </span>{e.fix}</div>
      </div>
    );
    const round = { width: "44px", height: "44px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" } as CSSProperties;
    const head = (
      <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
        <button onClick={() => this.qcBack()} aria-label={T.back} style={round}>{ic("back", 22, "#5223E0")}</button>
        <span style={{ flex: 1 }}>
          <span style={{ display: "block", fontSize: "20px", fontWeight: 700 }}>Quality check</span>
          <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>Base liquid lots, tested before filling</span>
        </span>
        {!s?.pick && <button onClick={() => void this.loadQc()} aria-label="Refresh" style={round}>{ic("sync", 22, "#5223E0")}</button>}
      </div>
    );
    const wrap = (kids: ReactNode) => <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "14px" }}>{head}{kids}</div>;
    if (!s) return wrap(null);
    const tone = (v: QcLot["status"]) => (v === "Approved" ? { bg: "#E9F5EE", fg: "#1D7A45" } : v === "Rejected" ? { bg: "#FCECEC", fg: "#B3261E" } : { bg: "#FDF6E7", fg: "#8A5C05" });
    const word = (v: QcLot["status"]) => (v === "Pending" ? "Waiting for QC" : v);
    const p = s.pick;

    /* ---- the answer */
    if (p && s.saved) {
      const sv = s.saved.lot, ok = sv.status === "Approved";
      return wrap(
        <>
          <div style={{ ...card, padding: "16px", border: "2px solid " + (ok ? "#BFE3CC" : "#F6CFCF") }}>
            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "50%", background: ok ? "#E9F5EE" : "#FCECEC", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic(ok ? "check" : "alert", 28, ok ? "#1D7A45" : "#B3261E")}</span>
              <span style={{ flex: 1 }}>
                <span style={{ display: "block", fontSize: "22px", fontWeight: 700, color: ok ? "#1D7A45" : "#B3261E" }}>{ok ? "Approved" : "Rejected"}</span>
                <span style={{ display: "block", fontSize: "15px", color: "#6B7385" }}>{sv.lot + " · " + sv.product}</span>
              </span>
            </div>
            {Object.entries(sv.tests).map(([t, r]) => fact(t, r, r === "Pass" ? "#1D7A45" : "#B3261E"))}
            {!!sv.note && fact("Note", sv.note)}
            <div style={{ marginTop: "10px", fontSize: "14px", lineHeight: "20px", color: "#3D4453" }}>{ok ? "The filling team can use it now." : "It cannot be filled. The mixing team will see why."}</div>
          </div>
          <button onClick={() => this.qcBack()} style={btn("p", 58)}>Check the next lot</button>
        </>,
      );
    }

    /* ---- deciding one lot */
    if (p) {
      const tt = tone(p.status);
      const asks = s.pick?.asks ?? s.tests;
      const answered = asks.filter((t) => s.results[t]).length;
      const allPass = asks.every((t) => s.results[t] === "Pass");
      const anyFail = asks.some((t) => s.results[t] === "Fail");
      const canApprove = allPass && !s.saving && p.status !== "Approved";
      const canReject = !!s.note.trim() && !s.saving && p.status !== "Rejected";
      const inputStyle: CSSProperties = { width: "100%", height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", fontSize: "17px", color: "#1A1E28", background: "#FFFFFF" };
      const choice = (t: string, r: "Pass" | "Fail") => {
        const on = s.results[t] === r, good = r === "Pass";
        return (
          <button key={r} onClick={() => this.setQc({ results: { ...s.results, [t]: r }, err: null })} aria-label={t + " " + r} style={{ flex: 1, height: "48px", borderRadius: "12px", border: "2px solid " + (on ? (good ? "#1D7A45" : "#B3261E") : "#DDE1E8"), background: on ? (good ? "#E9F5EE" : "#FCECEC") : "#FFFFFF", color: on ? (good ? "#1D7A45" : "#B3261E") : "#3D4453", fontSize: "16px", fontWeight: 700, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>{r}</button>
        );
      };
      return wrap(
        <>
          <div style={{ ...card, padding: "16px" }}>
            <span style={{ display: "block", fontSize: "21px", lineHeight: "26px", fontWeight: 700 }}>{p.product}</span>
            <span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#3D4453", marginTop: "2px" }}>{p.lot}</span>
            {fact("Made", p.made)}
            {fact("In stock", nf(p.litres) + " L · " + p.godown)}
            {fact("Now", word(p.status), tt.fg)}
            {p.status !== "Pending" && !!p.by && fact("Decided by", p.by)}
          </div>
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
            <span style={{ fontSize: "18px", fontWeight: 700 }}>Tests</span>
            <span style={{ fontSize: "14px", color: "#6B7385" }}>{answered + " of " + asks.length + " answered"}</span>
          </div>
          {asks.length ? asks.map((t) => (
            <div key={t} style={{ ...card, padding: "12px 14px", display: "flex", flexDirection: "column", gap: "8px" }}>
              <span style={{ fontSize: "16px", fontWeight: 700 }}>{t}</span>
              <div style={{ display: "flex", gap: "8px" }}>{choice(t, "Pass")}{choice(t, "Fail")}</div>
            </div>
          )) : <div style={{ ...card, padding: "16px", fontSize: "15px", lineHeight: "21px", color: "#6B7385" }}>No tests are on the Testing list. The office sets them in ERP → Settings → Reference lists.</div>}
          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <span style={{ fontSize: "15px", color: "#6B7385" }}>{anyFail ? "Why it failed (needed to reject)" : "Note (optional — needed to reject)"}</span>
            <input value={s.note} onChange={(e) => this.setQc({ note: String(e.target.value).slice(0, 500), err: null })} maxLength={500} placeholder={anyFail ? "What was wrong with it" : "Anything the next person should know"} aria-label="Note" style={inputStyle} />
          </div>
          {s.err && errBox(s.err)}
          {anyFail && <div style={{ fontSize: "14px", lineHeight: "20px", color: "#B3261E" }}>A lot that fails a test is rejected, not approved.</div>}
          <button onClick={() => void this.saveQc("Approved")} style={btn(canApprove ? "p" : "off", 60)}>{s.saving ? "Saving…" : p.status === "Approved" ? "Already approved" : allPass ? "Approve — it may be filled" : "Approve (every test must pass)"}</button>
          <button onClick={() => void this.saveQc("Rejected")} style={btn(canReject ? "s" : "off", 54)}>{p.status === "Rejected" ? "Already rejected" : "Reject"}</button>
        </>,
      );
    }

    /* ---- the list */
    const row = (l: QcLot) => {
      const tt = tone(l.status);
      return (
        <button key={l.lot} onClick={() => this.pickQc(l)} style={{ ...card, padding: "14px 16px", display: "flex", flexDirection: "column", alignItems: "stretch", gap: "6px", textAlign: "left", cursor: "pointer" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <span style={{ fontSize: "17px", fontWeight: 700, flex: 1 }}>{l.product}</span>
            <span style={{ ...mono, fontSize: "13px", color: "#6B7385" }}>{l.lot}</span>
          </div>
          <span style={{ fontSize: "14px", color: "#3D4453" }}>{"Made " + l.made + " · " + nf(l.litres) + " L · " + l.godown}</span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}><Pill l={word(l.status)} bg={tt.bg} fg={tt.fg} /></div>
        </button>
      );
    };
    return wrap(
      <>
        {s.err && errBox(s.err)}
        {s.err && <button onClick={() => void this.loadQc()} style={btn("s", 54)}>Try again</button>}
        {s.loading && !s.waiting.length && !s.err && <div style={{ fontSize: "15px", color: "#6B7385" }}>Loading…</div>}
        {!s.loading && !s.err && (
          <>
            <span style={{ fontSize: "18px", fontWeight: 700 }}>{"Waiting for QC" + (s.waiting.length ? " · " + s.waiting.length : "")}</span>
            {s.waiting.length ? s.waiting.map(row) : <div style={{ ...card, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>Nothing is waiting. Every base liquid in stock has been checked.</div>}
            {s.decided.length > 0 && <span style={{ fontSize: "18px", fontWeight: 700 }}>Decided this week</span>}
            {s.decided.map(row)}
          </>
        )}
      </>,
    );
  }

  /* ================================================================ stock check */

  openStock() {
    const blank: StockEntry = { loading: true, err: null, godown: "", office: [], items: [], stages: ["rm", "sfg", "fg", "pack"], stage: "rm", search: "", pick: null, qty: null, bin: "", key: "", saving: false, saved: null, reason: "", reasonSaving: false, reasonSaved: false };
    this.setState({ sheet: null, route: "stock", stock: blank }, () => void this.loadStock());
  }

  /** Merges onto the LATEST stock state: a list reload landing after Back must not put the old pick back. */
  setStock(p: Partial<StockEntry>) {
    this.setState((st) => (st.stock ? { stock: { ...st.stock, ...p } } : null));
  }

  async loadStock() {
    if (!this.state.stock) return;
    this.setStock({ loading: true, err: null });
    try {
      const r = await call("stockKit");
      if (r.ok) {
        const stages = r.stages ?? (["rm", "sfg", "fg", "pack"] as CheckStage[]);
        const cur = this.state.stock?.stage ?? "rm";
        this.setStock({ loading: false, godown: r.godown, office: r.office, items: r.items, stages, stage: stages.includes(cur) ? cur : (stages[0] ?? cur) });
      }
      else this.setStock({ loading: false, err: { title: r.title, text: r.text, fix: r.fix } });
    } catch (e) {
      this.setStock({ loading: false, err: trouble(e, { title: "No network", text: "The stock list could not be loaded.", fix: "Check the Wi-Fi and tap Try again. A stock check needs the network — your count is compared with the book the moment it arrives." }) });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  pickStock(pick: NonNullable<StockEntry["pick"]>) {
    this.setStock({ pick, qty: null, bin: "", key: mintCheckKey(), saving: false, saved: null, err: null, reason: "", reasonSaving: false, reasonSaved: false });
  }

  stockQty() {
    const s = this.state.stock;
    if (!s?.pick) return;
    const unit = s.pick.kind === "count" ? s.pick.task.unit : s.pick.item.unit;
    this.openKp({
      l: "How many " + UNIT_WORD[unit] + " did you count?", unit: UNIT_WORD[unit], v: s.qty, decimals: unit === "Ltr", allowZero: true, quick: [{ l: "None here", v: 0 }],
      set: (v) => this.setStock({ qty: v, err: null }),
    });
  }

  async saveStock() {
    const s = this.state.stock;
    if (!s?.pick || s.saving) return;
    if (s.qty == null) return this.stockQty();
    this.setStock({ saving: true, err: null });
    try {
      const r = s.pick.kind === "count"
        ? await call("countSave", { id: s.pick.task.id, qty: s.qty, bin: s.bin || null })
        : await call("stockCheck", { stage: s.pick.item.stage, itemId: s.pick.item.id, qty: s.qty, bin: s.bin || null, key: s.key });
      if (r.ok) {
        this.setStock({ saving: false, saved: r });
        this.toast(r.matched ? "Saved · matches the book" : "Saved · does not match the book");
        return;
      }
      this.setStock({ saving: false, err: { title: r.title, text: r.text, fix: r.fix } });
    } catch (e) {
      this.setStock({ saving: false, err: trouble(e, { title: "No network", text: "The count is not saved yet.", fix: "Check the Wi-Fi and press Save again. It is safe — it will not be saved twice." }) });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  async saveStockReason() {
    const s = this.state.stock, sv = s?.saved;
    if (!s || !sv || !s.reason.trim() || s.reasonSaving) return;
    this.setStock({ reasonSaving: true });
    try {
      const r = await call("checkReason", sv.kind, sv.id, s.reason.trim());
      this.setStock({ reasonSaving: false, reasonSaved: r.ok });
      this.toast(r.ok ? "Reason saved" : "The office has already looked at it");
    } catch (e) {
      this.setStock({ reasonSaving: false });
      this.toast("No network — the reason is not saved yet");
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  /** Back from a count to the list — reloading it, so what was just counted shows as done. */
  stockBack() {
    const s = this.state.stock;
    if (s?.pick) {
      const reload = !!s.saved;
      this.setStock({ pick: null, saved: null, err: null });
      if (reload) void this.loadStock();
      return;
    }
    this.setState({ route: "more", stock: null });
  }

  renderStock(): ReactNode {
    const st = this.state, T = this.T(), s = st.stock;
    const fact = (l: string, v: string, tone?: string) => (
      <div key={l} style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "10px 0", borderBottom: "1px solid #EDEFF3" }}>
        <span style={{ fontSize: "15px", color: "#6B7385" }}>{l}</span>
        <span style={{ fontSize: "15px", fontWeight: 700, color: tone ?? "#1A1E28", textAlign: "right", flex: 1 }}>{v}</span>
      </div>
    );
    const errBox = (e: { title: string; text: string; fix: string }) => (
      <div style={{ padding: "14px", borderRadius: "14px", background: "#FCECEC" }}>
        <div style={{ fontSize: "17px", fontWeight: 700, color: "#B3261E" }}>{e.title}</div>
        <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}>{e.text}</div>
        <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}><span style={{ fontWeight: 700 }}>What to do: </span>{e.fix}</div>
      </div>
    );
    const round = { width: "44px", height: "44px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" } as CSSProperties;
    const head = (
      <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
        <button onClick={() => this.stockBack()} aria-label={T.back} style={round}>{ic("back", 22, "#5223E0")}</button>
        <span style={{ flex: 1 }}>
          <span style={{ display: "block", fontSize: "20px", fontWeight: 700 }}>Stock check</span>
          {!!s?.godown && <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{s.godown}</span>}
        </span>
        {!s?.pick && <button onClick={() => void this.loadStock()} aria-label="Refresh" style={round}>{ic("sync", 22, "#5223E0")}</button>}
      </div>
    );
    const wrap = (kids: ReactNode) => <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "14px" }}>{head}{kids}</div>;
    if (!s) return wrap(null);
    const inputStyle: CSSProperties = { width: "100%", height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", fontSize: "17px", color: "#1A1E28", background: "#FFFFFF" };
    const p = s.pick;

    /* ---- the answer: matched, or a mismatch and an optional reason */
    if (p && s.saved) {
      const sv = s.saved, u = UNIT_SHORT[sv.unit];
      const ok = sv.matched;
      const diff = sv.difference == null ? null : (sv.difference > 0 ? "+" : "") + nf(sv.difference) + " " + u;
      return wrap(
        <>
          <div style={{ ...card, padding: "16px", border: "2px solid " + (ok ? "#BFE3CC" : "#F6CFCF") }}>
            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "50%", background: ok ? "#E9F5EE" : "#FCECEC", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic(ok ? "check" : "alert", 28, ok ? "#1D7A45" : "#B3261E")}</span>
              <span style={{ flex: 1 }}>
                <span style={{ display: "block", fontSize: "22px", fontWeight: 700, color: ok ? "#1D7A45" : "#B3261E" }}>{ok ? "Matches the book" : "Does not match the book"}</span>
                <span style={{ display: "block", fontSize: "15px", color: "#6B7385" }}>{(sv.no ? sv.no + " · " : "") + sv.item}</span>
              </span>
            </div>
            {fact("You counted", nf(sv.qty) + " " + u)}
            {sv.book != null && fact("The book says", nf(sv.book) + " " + u)}
            {!ok && diff && fact("Difference", diff + (sv.difference! > 0 ? " more on the shelf" : " short on the shelf"), "#B3261E")}
            {sv.kind === "count" && <div style={{ marginTop: "10px", fontSize: "14px", lineHeight: "20px", color: "#3D4453" }}>{sv.message}</div>}
          </div>
          {!ok && (
            <div style={{ ...card, padding: "16px", display: "flex", flexDirection: "column", gap: "10px" }}>
              <span style={{ fontSize: "17px", fontWeight: 700 }}>Why might it differ? <span style={{ fontWeight: 400, color: "#6B7385" }}>(optional)</span></span>
              <span style={{ fontSize: "14px", color: "#6B7385" }}>The office has been told either way. A reason helps them find it faster.</span>
              {s.reasonSaved ? (
                <div style={{ padding: "12px", borderRadius: "12px", background: "#E9F5EE", color: "#1D7A45", fontSize: "15px" }}>{"Reason saved: " + s.reason}</div>
              ) : (
                <>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                    {MISMATCH_REASONS.map((r) => (
                      <button key={r} onClick={() => this.setStock({ reason: r })} style={{ padding: "8px 12px", borderRadius: "16px", border: "1.5px solid " + (s.reason === r ? "#6835FB" : "#DDE1E8"), background: s.reason === r ? "#F1ECFF" : "#FFFFFF", fontSize: "14px", color: "#1A1E28", cursor: "pointer" }}>{r}</button>
                    ))}
                  </div>
                  <input value={s.reason} onChange={(e) => this.setStock({ reason: String(e.target.value).slice(0, 300) })} maxLength={300} placeholder="Or say it in your words" aria-label="Why it might differ" style={inputStyle} />
                  <button onClick={() => void this.saveStockReason()} style={btn(!s.reason.trim() || s.reasonSaving ? "off" : "p", 54)}>{s.reasonSaving ? "Saving…" : "Save reason"}</button>
                </>
              )}
            </div>
          )}
          <button onClick={() => this.stockBack()} style={btn(ok || s.reasonSaved ? "p" : "s", 58)}>Check the next item</button>
        </>,
      );
    }

    /* ---- counting one item */
    if (p) {
      const name = p.kind === "count" ? p.task.item : p.item.name;
      const unit = p.kind === "count" ? p.task.unit : p.item.unit;
      const blocked = p.kind === "count" ? p.task.blocked : null;
      return wrap(
        <>
          <div style={{ ...card, padding: "16px" }}>
            <span style={{ display: "block", fontSize: "21px", lineHeight: "26px", fontWeight: 700 }}>{name}</span>
            {p.kind === "count" && <span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#3D4453", marginTop: "2px" }}>{p.task.no + " · asked by the office"}</span>}
            {fact("Kind", p.kind === "count" ? STAGE_WORD.rm : STAGE_WORD[p.item.stage])}
            {fact("Godown", p.kind === "count" ? p.task.godown : s.godown)}
            {fact("Count in", UNIT_WORD[unit])}
            {p.kind === "count" && fact("Why", p.task.reason)}
            {p.kind === "count" && p.task.recount && fact("Recount", "Somebody else's count differed from the book", "#8A5C05")}
          </div>
          {blocked ? errBox({ title: "Not yours to count", text: blocked, fix: "Leave it for somebody else." }) : (
            <>
              <div style={{ fontSize: "14px", lineHeight: "20px", color: "#6B7385" }}>Count every drum, can or box of it here. The book figure is shown only after you save.</div>
              <button onClick={() => this.stockQty()} style={{ ...card, padding: "16px", display: "flex", alignItems: "center", justifyContent: "space-between", border: "2px solid " + (s.qty == null ? "#6835FB" : "#DDE1E8"), cursor: "pointer", textAlign: "left" }}>
                <span>
                  <span style={{ display: "block", fontSize: "15px", color: "#6B7385" }}>What you counted</span>
                  <span style={{ display: "block", fontSize: "13px", color: "#9BA3B2", marginTop: "2px" }}>Zero if there is none</span>
                </span>
                <span style={{ fontSize: s.qty == null ? "18px" : "30px", fontWeight: 700, color: s.qty == null ? "#6835FB" : "#1A1E28", textAlign: "right" }}>{s.qty == null ? "Tap to enter" : nf(s.qty) + " " + UNIT_SHORT[unit]}</span>
              </button>
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <span style={{ fontSize: "15px", color: "#6B7385" }}>Where (optional)</span>
                <input value={s.bin} onChange={(e) => this.setStock({ bin: String(e.target.value).slice(0, 120) })} maxLength={120} placeholder="Bay, rack or bin" aria-label="Where" style={inputStyle} />
              </div>
              {s.err && errBox(s.err)}
              <button onClick={() => void this.saveStock()} style={btn(s.qty == null || s.saving ? "off" : "p", 60)}>{s.saving ? "Saving…" : "Save count"}</button>
            </>
          )}
        </>,
      );
    }

    /* ---- the list */
    const q = s.search.trim().toLowerCase();
    const ofStage = s.items.filter((i) => i.stage === s.stage);
    const shown = ofStage.filter((i) => !q || i.name.toLowerCase().includes(q));
    const hereN = ofStage.filter((i) => i.here).length;
    const doneN = ofStage.filter((i) => i.here && i.checkedToday).length;
    const misN = s.items.filter((i) => i.checkedToday && !i.checkedToday.matched).length;
    return wrap(
      <>
        {s.err && errBox(s.err)}
        {s.err && <button onClick={() => void this.loadStock()} style={btn("s", 54)}>Try again</button>}
        {misN > 0 && (
          <div style={{ padding: "12px 14px", borderRadius: "14px", background: "#FCECEC", display: "flex", alignItems: "center", gap: "10px" }}>
            {ic("alert", 22, "#B3261E")}
            <span style={{ flex: 1, fontSize: "15px", color: "#B3261E", fontWeight: 600 }}>{misN + (misN === 1 ? " item does" : " items do") + " not match the book today. The office has been told."}</span>
          </div>
        )}
        {s.office.length > 0 && (
          <>
            <span style={{ fontSize: "18px", fontWeight: 700 }}>Asked by the office</span>
            {s.office.map((t) => (
              <button key={t.id} onClick={() => this.pickStock({ kind: "count", task: t })} style={{ ...card, padding: "14px 16px", display: "flex", flexDirection: "column", alignItems: "stretch", gap: "6px", textAlign: "left", cursor: "pointer", border: "1px solid " + (t.overdue ? "#F6CFCF" : "#DDE1E8"), opacity: t.blocked ? 0.6 : 1 }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <span style={{ fontSize: "17px", fontWeight: 700, flex: 1 }}>{t.item}</span>
                  <span style={{ ...mono, fontSize: "13px", color: "#6B7385" }}>{t.no}</span>
                </div>
                <span style={{ fontSize: "14px", color: "#3D4453" }}>{t.godown + " · " + (t.overdue ? "overdue since " : "due ") + clock12(t.due)}</span>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  <Pill l={t.kind} bg="#EDEFF3" fg="#3D4453" />
                  {t.recount && <Pill l="Recount" bg="#FDF6E7" fg="#8A5C05" />}
                  {t.overdue && <Pill l="Overdue" bg="#FCECEC" fg="#B3261E" />}
                </div>
                {t.blocked && <span style={{ fontSize: "13px", color: "#8A5C05" }}>{t.blocked}</span>}
              </button>
            ))}
          </>
        )}
        <span style={{ fontSize: "18px", fontWeight: 700 }}>Check your stock</span>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
          {s.stages.length > 1 && s.stages.map((k) => (
            <button key={k} onClick={() => this.setStock({ stage: k })} style={{ padding: "10px 14px", borderRadius: "18px", border: "none", background: s.stage === k ? "#6835FB" : "#F1ECFF", color: s.stage === k ? "#FFFFFF" : "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer" }}>{STAGE_WORD[k]}</button>
          ))}
        </div>
        <input value={s.search} onChange={(e) => this.setStock({ search: String(e.target.value).slice(0, 60) })} placeholder="Search by name" aria-label="Search" style={inputStyle} />
        {hereN > 0 && <span style={{ fontSize: "14px", color: "#6B7385" }}>{doneN + " of " + hereN + " on the book here checked today"}</span>}
        {s.loading && !s.items.length && <div style={{ ...card, padding: "28px 20px", textAlign: "center", fontSize: "16px", color: "#6B7385" }}>Loading the stock…</div>}
        {!s.loading && !shown.length && <div style={{ ...card, padding: "28px 20px", textAlign: "center", fontSize: "16px", color: "#6B7385" }}>{q ? "Nothing by that name." : s.stages.length ? "Nothing of this kind yet." : "Your department has no stock to check here."}</div>}
        {shown.slice(0, 200).map((i) => {
          const c = i.checkedToday;
          return (
            <button key={i.stage + i.id} onClick={() => this.pickStock({ kind: "check", item: i })} style={{ ...card, minHeight: "64px", padding: "12px 14px", display: "flex", alignItems: "center", gap: "10px", textAlign: "left", cursor: "pointer", border: "1px solid " + (c && !c.matched ? "#F6CFCF" : "#DDE1E8") }}>
              <span style={{ flex: 1 }}>
                <span style={{ display: "block", fontSize: "16px", fontWeight: 600 }}>{i.name}</span>
                <span style={{ display: "block", fontSize: "13px", color: c ? (c.matched ? "#1D7A45" : "#B3261E") : "#6B7385" }}>
                  {c ? (c.matched ? "Checked today · matched" : "Checked today · does not match") + " · " + c.by : "Count in " + UNIT_WORD[i.unit] + (i.here ? "" : " · none on the book here")}
                </span>
              </span>
              {c ? ic(c.matched ? "check" : "alert", 22, c.matched ? "#1D7A45" : "#B3261E") : ic("chev", 22)}
            </button>
          );
        })}
        {shown.length > 200 && <span style={{ fontSize: "14px", color: "#6B7385", textAlign: "center" }}>{"Showing 200 of " + shown.length + " — search to find the rest."}</span>}
      </>,
    );
  }

  /* ================================================================ empty drums */

  openDrum() {
    this.setState({ sheet: null, route: "drum", drum: null }, () => this.openScan("drum"));
  }

  drumWeight() {
    const d = this.state.drum;
    if (!d) return;
    this.openKp({
      l: "Weight of the empty drum", unit: "kg", v: d.kg, decimals: true,
      set: (v) => this.setState({ drum: { ...d, kg: v, err: null, ask: null } }),
    });
  }

  async saveDrum(different?: boolean) {
    const d = this.state.drum;
    if (!d || d.saving) return;
    if (d.kg == null) return this.drumWeight();
    this.setState({ drum: { ...d, saving: true, err: null } });
    try {
      const r = await call("emptyDrum", { code: d.lot.code, kg: d.kg, key: d.key, different: !!different });
      const now = this.state.drum ?? d;
      if (r.ok) {
        this.setState({ drum: { ...now, saving: false, saved: r.drum, ask: null } });
        this.toast(r.drum.label + " saved · " + r.drum.statusLabel);
        return;
      }
      if (r.kind === "confirm") return this.setState({ drum: { ...now, saving: false, ask: r.text } });
      this.setState({ drum: { ...now, saving: false, err: { title: r.title, text: r.text, fix: r.fix } } });
    } catch (e) {
      const now = this.state.drum ?? d;
      this.setState({ drum: { ...now, saving: false, err: trouble(e, { title: "No network", text: "The drum is not saved yet.", fix: "Check the Wi-Fi and press Save again. It is safe — the drum will not be counted twice." }) } });
      if (!(e instanceof NotReceived)) throw e;
    }
  }

  renderDrum(): ReactNode {
    const st = this.state, T = this.T(), d = st.drum;
    const fact = (l: string, v: string, tone?: string) => (
      <div key={l} style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "10px 0", borderBottom: "1px solid #EDEFF3" }}>
        <span style={{ fontSize: "15px", color: "#6B7385" }}>{l}</span>
        <span style={{ fontSize: "15px", fontWeight: 700, color: tone ?? "#1A1E28", textAlign: "right" }}>{v}</span>
      </div>
    );
    const scanBtn = (l: string) => (
      <button onClick={() => this.openScan("drum")} style={{ background: "#6835FB", border: "none", borderRadius: "20px", padding: "18px 20px", color: "#FFFFFF", display: "flex", alignItems: "center", gap: "16px", textAlign: "left", cursor: "pointer", minHeight: "104px" }}>
        <span style={{ width: "68px", height: "68px", flex: "none", borderRadius: "18px", background: "rgba(255,255,255,0.14)", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("qr", 40, "#FFFFFF")}</span>
        <span style={{ flex: 1 }}>
          <span style={{ display: "block", fontSize: "22px", lineHeight: "28px", fontWeight: 700 }}>{l}</span>
          <span style={{ display: "block", fontSize: "15px", color: "#DDD2FF", marginTop: "4px" }}>Scan it while the label can still be read</span>
        </span>
      </button>
    );
    const head = (
      <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
        <button onClick={() => this.setState({ route: "more", drum: null })} aria-label={T.back} style={{ width: "44px", height: "44px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>{ic("back", 22, "#5223E0")}</button>
        <span style={{ fontSize: "20px", fontWeight: 700 }}>Empty drum entry</span>
      </div>
    );
    if (!d) {
      return (
        <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "14px" }}>
          {head}
          {scanBtn("Scan the empty drum")}
          <div style={{ ...card, padding: "14px", fontSize: "15px", lineHeight: "22px", color: "#3D4453" }}>
            When a drum is completely empty: scan its GRN label, weigh the empty drum, enter the weight and save. The GRN, supplier, material and lot come from the label. If the label is torn, keep the drum aside and tell the Production Head.
          </div>
        </div>
      );
    }
    const l = d.lot, sv = d.saved;
    const ownTone = l.ownership === "returnable" ? "#2B5CBF" : l.ownership === "mahek" ? "#1D7A45" : "#8A5C05";
    if (sv) {
      const varTxt = sv.varianceKg == null ? "No declared weight on the GRN" : (sv.varianceKg > 0 ? "+" : "") + nf(sv.varianceKg) + " kg";
      return (
        <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "14px" }}>
          {head}
          <div style={{ ...card, padding: "16px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "50%", background: "#E9F5EE", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("check", 28, "#1D7A45")}</span>
              <span style={{ flex: 1 }}>
                <span style={{ display: "block", fontSize: "22px", fontWeight: 700 }}>{sv.label + " saved"}</span>
                <span style={{ display: "block", fontSize: "15px", color: "#6B7385" }}>{sv.statusLabel}</span>
              </span>
            </div>
            {fact("Material", sv.material)}
            {fact("Lot", sv.lotNo + (sv.seq ? " · drum " + sv.seq + (sv.drums ? " of " + sv.drums : "") : ""))}
            {fact("Supplier", sv.supplier)}
            {fact("Empty weight", nf(sv.actualKg) + " kg")}
            {fact("Against the GRN", varTxt)}
            {sv.reviewReason && <div style={{ marginTop: "10px", padding: "12px", borderRadius: "12px", background: "#FDF6E7", color: "#8A5C05", fontSize: "15px", lineHeight: "21px" }}>{"The Production Head will check it: " + sv.reviewReason + "."}</div>}
          </div>
          {scanBtn("Scan the next drum")}
        </div>
      );
    }
    return (
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "14px" }}>
        {head}
        <div style={{ ...card, padding: "16px" }}>
          <span style={{ display: "block", fontSize: "21px", lineHeight: "26px", fontWeight: 700 }}>{l.material}</span>
          <span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#3D4453", marginTop: "2px" }}>{l.lotNo}</span>
          {fact("Supplier", l.supplier)}
          {fact("GRN", "PR " + l.pr)}
          {fact("This drum", "Drum " + l.nextSeq + (l.drums ? " of " + l.drums : ""))}
          {fact("Belongs to", l.ownershipLabel, ownTone)}
          {fact("Declared empty weight", l.declaredKg == null ? "Not on the GRN" : nf(l.declaredKg) + " kg")}
        </div>
        <button onClick={() => this.drumWeight()} style={{ ...card, padding: "16px", display: "flex", alignItems: "center", justifyContent: "space-between", border: "2px solid " + (d.kg == null ? "#6835FB" : "#DDE1E8"), cursor: "pointer", textAlign: "left" }}>
          <span>
            <span style={{ display: "block", fontSize: "15px", color: "#6B7385" }}>Weight of the empty drum</span>
            <span style={{ display: "block", fontSize: "13px", color: "#9BA3B2", marginTop: "2px" }}>{"Usually " + nf(d.limits.minKg) + "–" + nf(d.limits.maxKg) + " kg"}</span>
          </span>
          <span style={{ fontSize: d.kg == null ? "18px" : "30px", fontWeight: 700, color: d.kg == null ? "#6835FB" : "#1A1E28", textAlign: "right" }}>{d.kg == null ? "Tap to enter" : nf(d.kg) + " kg"}</span>
        </button>
        {d.ask && (
          <div style={{ padding: "14px", borderRadius: "14px", background: "#FDF6E7", border: "1px solid #F9E9C4" }}>
            <div style={{ fontSize: "16px", lineHeight: "23px", color: "#8A5C05", fontWeight: 600 }}>{d.ask}</div>
            <div style={{ display: "flex", gap: "10px", marginTop: "12px" }}>
              <button onClick={() => this.setState({ drum: null })} style={{ ...btn("s", 54), flex: 1 }}>No, same drum</button>
              <button onClick={() => void this.saveDrum(true)} style={{ ...btn("p", 54), flex: 1 }}>Yes, a different drum</button>
            </div>
          </div>
        )}
        {d.err && (
          <div style={{ padding: "14px", borderRadius: "14px", background: "#FCECEC" }}>
            <div style={{ fontSize: "17px", fontWeight: 700, color: "#B3261E" }}>{d.err.title}</div>
            <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}>{d.err.text}</div>
            <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}><span style={{ fontWeight: 700 }}>What to do: </span>{d.err.fix}</div>
          </div>
        )}
        {!d.ask && (
          <div style={{ display: "flex", gap: "10px" }}>
            <button onClick={() => this.openScan("drum")} style={{ ...btn("s", 58), flex: 1 }}>{T.scanAgain}</button>
            <button onClick={() => void this.saveDrum()} style={{ ...btn(d.kg == null || d.saving ? "off" : "p", 58), flex: 2 }}>{d.saving ? "Saving…" : "Save empty drum"}</button>
          </div>
        )}
      </div>
    );
  }

  /** How much of drum i was poured. The quick answer is what is still owed of
      this material, or all of the drum where the drum holds less — and taking
      a drum to empty with the sheet still short opens the next drum's row. */
  rmKp(i: number) {
    const db = this.db(), d = this.state.flow!.d, q = d.rm![i];
    const x = q.lot ? db.lots[q.lot] : undefined;
    const nm = db.rm[q.item]?.n ?? q.item;
    const p = rmPlan(d, i);
    const quick = x && x.avail < p.rest
      ? [{ l: "All of this drum · " + nf(x.avail) + " L", v: x.avail }]
      : p.rest > 0 ? [{ l: (p.others ? "The rest · " : "As on sheet · ") + nf(p.rest) + " L", v: p.rest }] : [];
    this.openKp({
      l: "How much " + nm + " did you pour?", unit: "L", v: q.qty, max: x ? x.avail : null, maxL: x ? "Only " + nf(x.avail) + " L in this lot" : "",
      quick,
      set: (v) => this.setD((z) => {
        z.rm = z.rm!.map((r, j) => (j === i ? { ...r, qty: v } : r));
        const after = rmPlan(z, i);
        if (x && v >= x.avail && after.poured < after.need && after.last) z.rm = addRmDrum(z.rm, i);
      }),
    });
  }

  manualPick() {
    const st = this.state, sc = st.scan!, P = sc.purpose, db = this.db(), f = st.flow!;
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
      groups: [{ title: "Here at " + db.loc, cols: 2, items: pool.filter((x) => x.status === "ok" && x.loc === db.loc && x.avail > 0).map((x) => ({ l: x.code, sub: nf(x.avail) + " " + lotUnit(db, x) + " left", art: this.lotArt(x, 56), v: x.code })) }],
      pick: (v) => {
        this.setState({ sheet: null });
        void this.doScan(v, true);
      },
    };
    this.setState({ sheet });
  }

  /* ================================================================ a job */

  startTask(id: string, preset?: Partial<Draft>) {
    const st = this.state;
    const t = this.task(id);
    if (!t) return;
    if (t.status === "blocked") return this.toast(this.db().orders[t.order!]?.blocked ?? "This order is not ready yet. Wait for the office.");
    /* A job opened again with something newly chosen — Start pressed again
       with another count — keeps what was done and takes the new choice. */
    const saved = st.drafts[id];
    const keep = saved && preset ? { ...saved, d: { ...saved.d, ...preset } } : saved;
    if (keep) return this.setState({ flow: { ...keep, task: { ...keep.task, ...t } } });
    const db = this.db();
    const team = JSON.parse(JSON.stringify(t.team)) as Team;
    const d: Draft = { team, down: null, downR: null, downMin: null };
    if (t.proc === "mixing") Object.assign(d, { batches: t.batches ?? 1, rm: (db.sfg[t.item!]?.recipe ?? []).map((r) => ({ item: r[0], per: r[1], lot: null, qty: null })), out: null });
    if (t.proc === "filling") {
      /* Everything a filling asks is chosen before the job opens, or on "Is
         this correct?": the tank the sheet names (or the one scanned), the
         count given, and the oldest empty cans and boxes here — nothing on the
         floor to scan for those. The machine-stop and damaged questions went
         with the count step. */
      const sheetLot = t.sfg && fillFromLot(this.state.me!, db, t.sfg)?.ok ? t.sfg : null;
      Object.assign(d, { sku: t.item, sfg: sheetLot, pm: fifoCanLot(db, db.sku[t.item!]?.pm), filled: t.target ?? null, fbox: fillBoxOptions(db, t.item)[0] ?? null, rej: 0, rejR: null, down: false });
    }
    if (t.proc === "packing") Object.assign(d, { box: t.item, fg: [], boxes: null });
    if (isLorryTask(t)) d.lorry = t.item;
    else if (t.proc === "dispatch") Object.assign(d, { loads: {}, checks: {}, photo: null, photoId: null });
    if (preset) Object.assign(d, preset);
    this.setState({ flow: { task: t, step: 0, d, key: mintKey(t.id) }, started: { ...st.started, [id]: 1 } });
  }

  setD(fn: (d: Draft) => void) {
    const f = this.state.flow;
    if (!f) return;
    const d = JSON.parse(JSON.stringify(f.d)) as Draft;
    fn(d);
    const flow = { ...f, d };
    this.setState({ flow, drafts: { ...this.state.drafts, [f.task.id]: flow } });
  }

  openKp(cfg: Omit<KpSheet, "type" | "v"> & { v?: number | null }) {
    this.setState({ sheet: { ...cfg, type: "kp", v: cfg.v != null ? String(cfg.v) : "" } });
  }

  downCheckMsg(d: Draft) {
    return downCheck(d);
  }

  reviewVM(f: Flow) {
    const t = f.task, d = f.d, db = this.db(), T = this.T();
    const rv = { art: this.taskArt(t, 76), name: taskName(db, t), code: t.id, rows: [] as { l: string; v: string }[], warns: [] as Msg[], team: [] as { l: string; v: string }[], key: "" };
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
      /* Only a draft from an older page still carries damaged cans. */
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
    ).map(([l, v]) => ({ l, v: Array.isArray(v) ? (v.length ? v.map((x) => this.name(x)).join(", ") : "None") : v ? this.name(v) : "—" })).concat([{ l: "Saved by", v: this.state.me!.n }]);
    if (!tm.helpers.length) rv.warns.push(msg("No helper added. If someone helped you, add them in Team.", "info"));
    rv.key = "Tapping again is safe. This work is saved only once.";
    return rv;
  }

  readBack(f: Flow) {
    const rv = this.reviewVM(f);
    return rv.name + ". " + rv.rows.map((r) => r.l.split(" · ")[0] + ": " + r.v).join(". ") + ".";
  }

  /** Take a job off the list — one started by mistake or twice, or no longer wanted. The server asks `mayCancelTask` again. */
  openCancel(t: Task) {
    const sheet: ReasonSheet = {
      type: "reason",
      title: "Cancel " + t.id + "?",
      sub: "It comes off the list for everybody. Nothing is taken from stock.",
      reasons: [...CANCEL_REASONS],
      okL: "Cancel job",
      danger: true,
      done: async (r) => {
        this.setState({ busy: true });
        try {
          const res = await call("cancelTask", t.id, r);
          if (!res.ok) return this.toast(res.error);
          const drafts = { ...this.state.drafts };
          delete drafts[t.id];
          this.setState({ flow: null, sheet: null, db: res.data, drafts });
          this.toast(t.id + " cancelled");
        } catch {
          this.toast("No network. Try again when it is back.");
        } finally {
          this.setState({ busy: false });
        }
      },
    };
    this.setState({ sheet });
  }

  openReport(t: Task) {
    const sheet: ReasonSheet = {
      type: "reason",
      title: "What is wrong?",
      sub: "Your supervisor will get this now. Do not start the work.",
      reasons: ["Wrong product on the sheet", "Product is not here", "Machine is not working", "Material is missing"],
      done: async (r) => {
        this.setState({ busy: true });
        try {
          const res = await call("reportProblem", t.id, r, taskName(this.db(), t));
          if (!res.ok) return this.toast(res.error);
          const drafts = { ...this.state.drafts };
          delete drafts[t.id];
          this.setState({ flow: null, sheet: null, db: res.data, drafts });
          this.toast("Sent to the Production Head");
        } catch {
          this.toast("No network. Tell your supervisor in person.");
        } finally {
          this.setState({ busy: false });
        }
      },
    };
    this.setState({ sheet });
  }

  /* ================================================================ sending */

  /** The submission a flow sends — today's shape, stamped with when it was finished. */
  private toSubmission(f: Flow, savedIso: string, extra: { queued?: boolean; toSupervisor?: boolean } = {}) {
    return { key: f.key, taskId: f.task.id, d: f.d, savedAt: savedIso, v: SUBMISSION_VERSION, build: PAGE_BUILD, ...extra };
  }

  /**
   * A photo taken with no network is still on the phone, keyed by the job.
   * Upload it before the job goes, so the job reaches the server complete.
   * Throws NotReceived if it cannot — the job then waits with its photo.
   */
  private async withPhoto(f: Flow): Promise<Flow> {
    if (f.task.proc !== "dispatch" || f.d.photoId || !f.d.photo) return f;
    const blob = await keptPhoto(f.key);
    if (!blob) return f;
    const body = new FormData();
    body.append("file", blob, "truck.jpg");
    let r: Response;
    try {
      r = await fetch("/api/factory/photo", { method: "POST", body });
    } catch {
      throw new NotReceived("photo");
    }
    if (r.status >= 500) throw new NotReceived("photo");
    const j = (await r.json().catch(() => ({}))) as { id?: string };
    if (!j.id) return f; // a photo the server will not take is not a reason to lose the job
    void dropPhoto(f.key);
    return { ...f, d: { ...f.d, photoId: j.id } };
  }

  /** Puts a job in this phone's queue: kept, shown as waiting, and sent by itself. */
  private enqueue(f: Flow, savedIso: string) {
    const item: QItem = { key: f.key, flow: JSON.parse(JSON.stringify(f)), at: this.now(), savedIso, status: "pending" };
    const r: Res = { kind: "pending", key: f.key, task: f.task.id, proc: f.task.proc };
    const drafts = { ...this.state.drafts };
    delete drafts[f.task.id];
    this.setState({ result: r, flow: null, sending: false, queue: this.state.queue.filter((q) => q.key !== f.key).concat([item]), drafts });
  }

  async submit(toSupervisor = false) {
    const st = this.state;
    let f = st.flow;
    if (!f) return;
    if (st.sending) return this.toast("Already sending — please wait");
    if (st.results[f.key]) return this.setState({ result: st.results[f.key] });
    const savedIso = new Date().toISOString();
    if (st.net === "offline" || !navigator.onLine) return this.enqueue(f, savedIso);
    this.setState({ sending: true, result: { kind: "sending", key: f.key } });
    try {
      f = await this.withPhoto(f);
      const { result: r, data } = await call("submit", this.toSubmission(f, savedIso, { toSupervisor }));
      /* "Not received" from the server's side — it is busy, or failed in a
         way that is nobody's fault on the floor. Keep it; it goes by itself. */
      if (r.kind === "retry") return this.enqueue(f, savedIso);
      const s2 = this.state;
      const results = { ...s2.results };
      const drafts = { ...s2.drafts };
      const finished = r.kind === "done" || r.kind === "held";
      if (finished) {
        results[f.key] = r;
        delete drafts[f.task.id];
      }
      this.setState({ sending: false, result: r, results, drafts, flow: finished ? null : { ...f }, db: data ?? s2.db });
    } catch {
      /* No answer is not "not saved": the key makes sending again safe, so it
         waits on the phone and goes by itself (PRD §4, "no silent failure"). */
      this.setNet(readNet() === "offline" ? "offline" : "weak");
      this.enqueue(f, savedIso);
    }
  }

  /**
   * Sends what is waiting, oldest first. Nothing here ever shows an error:
   * a job the ERP now refuses comes back HELD — received, with the supervisor
   * — and anything not received simply stays and goes on the next pass.
   */
  async flushQueue() {
    const st = this.state;
    const q = st.queue.filter((x) => x.status === "pending");
    const self = this as unknown as { flushing?: boolean };
    if (!q.length || st.net === "offline" || !st.me || self.flushing) return;
    self.flushing = true;
    let sent = 0, held = 0;
    let data: FactoryData | null = null;
    try {
      for (const x of q) {
        try {
          const flow = await this.withPhoto(x.flow);
          const res = await call("submit", this.toSubmission(flow, x.savedIso ?? x.at, { queued: true }));
          if (res.result.kind === "retry") break;
          data = res.data ?? data;
          const at = this.now();
          const status: QItem["status"] = res.result.kind === "done" ? "done" : res.result.kind === "held" ? "held" : "failed";
          this.setState({
            queue: this.state.queue.map((z) => (z.key === x.key ? { ...z, flow, status, doneAt: at, result: res.result } : z)),
            results: status === "done" || status === "held" ? { ...this.state.results, [x.key]: res.result } : this.state.results,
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
    if (data) this.setState({ db: data });
    if (sent || held) this.toast((sent ? sent + " waiting job" + (sent > 1 ? "s" : "") + " saved in ERP" : "") + (sent && held ? " · " : "") + (held ? held + " sent to your supervisor" : ""));
    /* Finished jobs stay on the list for two days, then go — pending ones never do. */
    const cutoff = Date.now() - OFFLINE_HOURS * 3_600_000;
    const pruned = this.state.queue.filter((z) => z.status === "pending" || z.status === "failed" || !z.savedIso || Date.parse(z.savedIso) > cutoff);
    if (pruned.length !== this.state.queue.length) this.setState({ queue: pruned });
    const r = this.state.result;
    if (r && r.kind === "pending" && this.state.queue.some((z) => z.key === r.key && z.status !== "pending")) this.setState({ result: this.state.queue.find((z) => z.key === r.key)?.result ?? null });
    this.maybeReload();
  }

  /* ================================================================ the head */

  decide(it: FactoryData["review"][number], act: string, i: number) {
    const reasons = i
      ? ["Count again on the floor", "Wrong lot or product", "Not enough information", "Other — I will call the team"]
      : ["Checked on the floor — correct", "Raw material was different", "Machine issue, already fixed", "Agreed with the team"];
    const ask = (helpers?: string[]) =>
      this.setState({
        sheet: {
          type: "reason",
          title: act,
          sub: it.title + " · " + it.task + ". Your reason is saved in the history.",
          reasons,
          okL: act,
          danger: !!i && /Reject|Decline|re-check/.test(act),
          done: async (r) => {
            this.setState({ busy: true });
            try {
              const res = await call("decide", it.id, act, i, r, helpers);
              if (!res.ok) return this.toast(res.error);
              this.setState({ sheet: null, db: res.data });
              this.toast(act + " · saved in history");
            } catch {
              this.toast("No network. Try again when it is back.");
            } finally {
              this.setState({ busy: false });
            }
          },
        },
      });
    /* "Add helper" names the helper first — a decision with nobody in it would close the item and fix nothing. */
    if (it.kind === "attribution" && i === 0) {
      const t = this.task(it.task);
      return this.setState({ sheet: { type: "people", role: "helpers", multi: true, sel: [], area: t?.proc ?? "", onDone: (sel) => (sel.length ? ask(sel) : this.toast("Choose who helped")) } });
    }
    ask();
  }

  async headCall(p: Promise<{ ok: true; data: FactoryData; msg: string } | { ok: false; error: string }>, then?: (data: FactoryData) => void) {
    this.setState({ busy: true });
    try {
      const r = await p;
      if (!r.ok) return this.toast(r.error);
      this.setState({ db: r.data });
      then?.(r.data);
      if (r.msg) this.toast(r.msg);
    } catch {
      this.toast("No network. Try again when it is back.");
    } finally {
      this.setState({ busy: false });
    }
  }

  /**
   * The truck photo is KEPT on the phone first and uploaded second. Taking
   * it never fails for want of a signal: with none, it waits in IndexedDB and
   * goes up just before its job does (`withPhoto`).
   */
  async takePhoto(file: File | undefined) {
    const f = this.state.flow;
    if (!file || !f) return;
    const blob = await shrinkPhoto(file);
    const at = this.now();
    const kept = await keepPhoto(f.key, blob);
    if (this.state.net !== "offline" && navigator.onLine) {
      try {
        const body = new FormData();
        body.append("file", blob, "truck.jpg");
        const r = await fetch("/api/factory/photo", { method: "POST", body });
        const j = (await r.json().catch(() => ({}))) as { id?: string };
        if (r.ok && j.id) {
          void dropPhoto(f.key);
          this.setD((z) => { z.photo = at; z.photoId = j.id!; });
          return this.toast("Photo saved");
        }
      } catch {
        /* Falls through to keeping it on the phone. */
      }
    }
    if (!kept) return this.toast("This phone is full. Free some space, then take the photo again.");
    this.setD((z) => { z.photo = at; z.photoId = null; });
    this.toast("Photo kept on this phone. It will send with the job.");
  }


  /* ================================================================ render */

  render() {
    const st = this.state, me = st.me, head = !!me?.head;
    const dark = !!st.scan;
    const isScan = !!st.scan;
    const signing = (!me || st.signStep === "newpin") && !isScan;
    const isResult = !isScan && !!st.result && !!me && !signing;
    const isFlow = !isScan && !st.result && !!st.flow && !!me && !signing;
    const shell = !!me && !signing && !isScan && !isResult && !isFlow;
    const R = shell ? st.route : "";
    const sbStyle: CSSProperties = { height: "30px", flex: "none", display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 24px", fontSize: "13px", fontWeight: 700, color: dark ? "#FFFFFF" : "#1A1E28", background: st.scan ? "#0E1016" : "#FFFFFF" };
    return (
      <div className="fx-stage">
        <div className="fx-phone">
          <div className="fx-sb" style={sbStyle}>
            <span>{clock12(st.clock)}</span>
            <span style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              {ic(st.net === "offline" ? "wifioff" : "wifi", 14)}
              <span style={{ width: "22px", height: "11px", border: "1.5px solid currentColor", borderRadius: "3px", padding: "1px", display: "flex" }}>
                <span style={{ width: "70%", background: "currentColor", borderRadius: "1px" }} />
              </span>
            </span>
          </div>

          {signing && this.renderSignin()}
          {shell && !this.reqFullScreen() && this.renderBar(head)}
          {shell && !head && R === "home" && this.renderHome()}
          {isScan && this.renderScan()}
          {isFlow && this.renderFlow()}
          {isResult && this.renderResult()}
          {shell && R === "sync" && this.renderSync()}
          {shell && R === "help" && this.renderHelp()}
          {shell && R === "more" && this.renderMore()}
          {shell && R === "settings" && this.renderSettings()}
          {shell && R === "drum" && this.renderDrum()}
          {shell && R === "stock" && this.renderStock()}
          {shell && R === "qc" && this.renderQc()}
          {shell && R === "rt" && this.renderRt()}
          {shell && R === "lot" && this.renderLot()}
          {shell && R === "req" && this.renderReq()}
          {shell && R === "history" && this.renderHistory()}
          {shell && head && R === "today" && this.renderToday()}
          {shell && head && R === "review" && this.renderReview()}
          {shell && head && R === "teams" && this.renderTeams()}
          {shell && head && R === "machines" && this.renderMachines()}
          {shell && !this.reqFullScreen() && this.renderNav(head)}

          {st.sheet && me && this.renderSheet()}
          {st.toast && (
            <div role="status" style={{ position: "absolute", left: "16px", right: "16px", bottom: st.flow ? "132px" : "92px", zIndex: 60, display: "flex", alignItems: "center", gap: "10px", background: st.toastTone === "warn" ? "#8A5C05" : "#3D14A8", color: "#FFFFFF", borderRadius: "14px", padding: "14px 16px", fontSize: "15px", lineHeight: "20px", boxShadow: "0 8px 24px rgba(26,30,40,0.25)", animation: "fx-up 150ms cubic-bezier(0.2,0,0.2,1)" }}>
              <span style={{ width: "24px", height: "24px", borderRadius: "50%", background: st.toastTone === "warn" ? "rgba(255,231,168,0.25)" : "rgba(198,255,52,0.2)", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{st.toastTone === "warn" ? ic("alert", 15, "#FFE7A8") : ic("check", 15, "#C6FF34")}</span>
              <span style={{ flex: 1 }}>{st.toast}</span>
            </div>
          )}
          <input ref={(el) => { this.photoInput = el; }} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { void this.takePhoto(e.target.files?.[0]); e.target.value = ""; }} />
        </div>
      </div>
    );
  }

  /* ---------------------------------------------------------------- sign in */

  renderSignin(): ReactNode {
    const st = this.state, T = this.T();
    const step = st.signStep;
    const LG: [Lang, string, string, string][] = [["en", "English", "A", "Default"], ["hi", "हिन्दी", "हि", "Hindi"], ["mr", "मराठी", "म", "Marathi"]];
    const p = st.phone;
    const ok10 = p.length === 10;
    const who = st.pinFor;
    const pinBox = (err: boolean, top: string): CSSProperties => ({ width: "100%", marginTop: top, height: "64px", padding: "0 16px", borderRadius: "14px", border: "1.5px solid " + (err ? "#B3261E" : "#C2C8D2"), background: "#FFFFFF", fontSize: "28px", fontWeight: 700, letterSpacing: "0.5em", color: "#1A1E28", outline: "none" });
    const head = (
      <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
        <span style={avStyle(who ? who.key.length : 0, 52)}>{who?.ini ?? "?"}</span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: "block", fontSize: "18px", fontWeight: 700 }}>{who?.n}</span>
          <span style={{ display: "block", fontSize: "14px", color: "#6B7385" }}>{who?.ph ? "+91 " + who.ph.slice(0, 5) + " " + who.ph.slice(5) : ""}</span>
        </span>
        <button onClick={() => this.setState({ pinFor: null, pin: "", signStep: "id" })} style={{ height: "40px", padding: "0 4px", border: "none", background: "transparent", color: "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer" }}>{T.change}</button>
      </div>
    );
    return (
      <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, background: "#FFFFFF" }}>
        <div style={{ flex: "none", display: "flex", alignItems: "center", gap: "8px", padding: "20px 24px 0 24px" }}>
          <span style={{ width: "22px", height: "22px", background: "#6835FB", borderRadius: "6px", display: "flex", alignItems: "center", justifyContent: "center" }}><span style={{ width: "8px", height: "8px", background: "#C6FF34", borderRadius: "2px" }} /></span>
          <span style={{ fontSize: "15px", fontWeight: 700, letterSpacing: "0.02em", color: "#1A1E28" }}>MAHEK ONE</span>
          <span style={{ fontSize: "15px", color: "#6B7385" }}>Factory</span>
        </div>

        {step === "lang" && (
          <div style={{ flex: 1, display: "flex", flexDirection: "column", padding: "24px 20px 20px 20px", minHeight: 0 }}>
            <div style={{ fontSize: "26px", lineHeight: "32px", fontWeight: 700 }}>Choose your language</div>
            <div style={{ fontSize: "17px", color: "#6B7385", marginTop: "4px" }}>भाषा चुनें · भाषा निवडा</div>
            <div style={{ display: "flex", flexDirection: "column", gap: "12px", marginTop: "22px" }}>
              {LG.map(([k, l, sh, sub]) => {
                const on = st.lang === k;
                return (
                  <button key={k} onClick={() => this.setState({ lang: k })} style={{ display: "flex", alignItems: "center", gap: "14px", width: "100%", height: "84px", padding: "0 16px", borderRadius: "18px", border: on ? "3px solid #6835FB" : "1.5px solid #DDE1E8", background: on ? "#F7F4FF" : "#FFFFFF", cursor: "pointer" }}>
                    <span style={{ width: "52px", height: "52px", borderRadius: "14px", background: on ? "#6835FB" : "#F1ECFF", color: on ? "#FFFFFF" : "#5223E0", fontSize: "24px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{sh}</span>
                    <span style={{ flex: 1, textAlign: "left" }}>
                      <span style={{ display: "block", fontSize: "22px", fontWeight: 700 }}>{l}</span>
                      <span style={{ display: "block", fontSize: "14px", color: "#6B7385" }}>{sub}</span>
                    </span>
                    <span style={{ width: "24px", height: "24px", borderRadius: "50%", flex: "none", border: on ? "7px solid #6835FB" : "2px solid #C2C8D2", background: "#FFFFFF" }} />
                  </button>
                );
              })}
            </div>
            <button onClick={() => { save(null, "lang", st.lang); this.setState({ signStep: "id" }); }} style={{ ...btn("p", 62), marginTop: "auto" }}>{T.next}</button>
          </div>
        )}

        {step === "id" && (
          <div style={{ flex: 1, display: "flex", flexDirection: "column", padding: "56px 24px 24px 24px", minHeight: 0 }}>
            <div style={{ fontSize: "30px", lineHeight: "36px", fontWeight: 700, color: "#1A1E28" }}>{T.signIn}</div>
            <div style={{ fontSize: "16px", lineHeight: "23px", color: "#6B7385", marginTop: "6px" }}>{T.yourMobile}</div>
            <label style={{ display: "flex", alignItems: "center", gap: "12px", height: "64px", marginTop: "28px", padding: "0 16px", borderRadius: "14px", border: "1.5px solid " + (st.idErr ? "#B3261E" : "#C2C8D2"), background: "#FFFFFF" }}>
              <span style={{ fontSize: "18px", fontWeight: 600, color: "#6B7385" }}>+91</span>
              <span style={{ width: "1px", height: "28px", background: "#DDE1E8" }} />
              <input value={p} onChange={(e) => this.setState({ phone: String(e.target.value).replace(/\D/g, "").slice(0, 10), idErr: "" })} onKeyDown={(e) => e.key === "Enter" && void this.idNext()} inputMode="numeric" autoComplete="tel" maxLength={10} placeholder="98502 20231" aria-label={T.yourMobile} style={{ flex: 1, minWidth: 0, height: "100%", border: "none", outline: "none", background: "transparent", fontSize: "24px", fontWeight: 600, letterSpacing: "0.03em", color: "#1A1E28" }} />
            </label>
            {st.idErr && <div style={{ fontSize: "15px", lineHeight: "21px", color: "#B3261E", fontWeight: 600, marginTop: "10px" }}>{st.idErr}</div>}
            <button onClick={() => void this.idNext()} style={{ ...btn(ok10 && !st.busy ? "p" : "off", 58), marginTop: "16px" }}>{st.busy ? T.sending : T.cont}</button>
            <button onClick={() => this.openScan("badge")} style={{ height: "48px", marginTop: "8px", border: "none", background: "transparent", color: "#5223E0", fontSize: "16px", fontWeight: 600, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: "pointer" }}>{ic("badge", 24)}{T.scanBadge}</button>
            <button onClick={() => this.setState({ signStep: "lang" })} style={{ marginTop: "auto", height: "40px", border: "none", background: "transparent", color: "#6B7385", fontSize: "14px", fontWeight: 600, display: "flex", alignItems: "center", justifyContent: "center", gap: "6px", cursor: "pointer" }}>{ic("globe", 18)}{T.language} · {LG.find((x) => x[0] === st.lang)?.[1]}</button>
          </div>
        )}

        {step === "otp" && (
          <div style={{ flex: 1, display: "flex", flexDirection: "column", padding: "28px 24px 20px 24px", minHeight: 0 }}>
            <button onClick={() => this.setState({ signStep: who?.hasPin && !who.pinLocked ? "pin" : "id", otpErr: "" })} style={{ alignSelf: "flex-start", height: "40px", padding: "0 8px 0 0", border: "none", background: "transparent", color: "#5223E0", fontSize: "15px", fontWeight: 600, display: "flex", alignItems: "center", gap: "4px", cursor: "pointer" }}>{ic("back", 24)}{T.back}</button>
            <div style={{ fontSize: "26px", lineHeight: "32px", fontWeight: 700, marginTop: "20px" }}>{T.smsCode}</div>
            {who?.pinLocked && <div style={{ fontSize: "15px", lineHeight: "21px", fontWeight: 600, color: "#B3261E", background: "#FCEEEE", borderRadius: "12px", padding: "10px 12px", marginTop: "10px" }}>{T.pinLocked}</div>}
            <div style={{ fontSize: "16px", lineHeight: "23px", color: "#6B7385", marginTop: "6px" }}>
              {(st.otpTo ? "We sent a 6-digit code to " + st.otpTo + "." : "We are sending a 6-digit code to your phone.") + (who?.hasPin ? " You will set a new PIN after this." : " You will choose your PIN after this.")}
            </div>
            <input value={st.otp} onChange={(e) => { const q = String(e.target.value).replace(/\D/g, "").slice(0, 6); this.setState({ otp: q, otpErr: "" }); if (q.length === 6) void this.tryOtp(q); }} inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus placeholder="______" aria-label={T.smsCode} style={{ ...pinBox(!!st.otpErr, "24px"), letterSpacing: "0.4em" }} />
            {st.otpErr && <div style={{ fontSize: "15px", lineHeight: "21px", fontWeight: 600, color: "#B3261E", marginTop: "10px" }}>{st.otpErr}</div>}
            <button onClick={() => void this.tryOtp(st.otp)} style={{ ...btn(st.otp.length === 6 && !st.busy ? "p" : "off", 58), marginTop: "16px" }}>{T.cont}</button>
            <button onClick={() => void this.sendCode()} style={{ alignSelf: "center", marginTop: "8px", height: "44px", border: "none", background: "transparent", color: st.otpT > 0 ? "#9BA3B2" : "#5223E0", fontSize: "15px", fontWeight: 700, cursor: st.otpT > 0 ? "default" : "pointer" }}>{st.otpT > 0 ? T.resendIn + " 0:" + String(st.otpT).padStart(2, "0") : T.resend}</button>
          </div>
        )}

        {step === "pin" && (
          <div style={{ flex: 1, display: "flex", flexDirection: "column", padding: "28px 24px 20px 24px", minHeight: 0 }}>
            {head}
            <div style={{ fontSize: "26px", lineHeight: "32px", fontWeight: 700, marginTop: "32px" }}>{T.enterPin}</div>
            <input type="password" value={st.pin} onChange={(e) => { const q = String(e.target.value).replace(/\D/g, "").slice(0, 4); this.setState({ pin: q, pinErr: "" }); if (q.length === 4) void this.tryPin(q); }} inputMode="numeric" autoComplete="current-password" maxLength={4} autoFocus placeholder="••••" aria-label={T.enterPin} style={pinBox(!!st.pinErr, "18px")} />
            <div style={{ minHeight: "22px", marginTop: "10px", fontSize: "15px", fontWeight: 600, color: "#B3261E" }}>{st.pinErr}</div>
            <button onClick={() => void this.sendCode(true)} style={{ alignSelf: "flex-start", height: "40px", padding: 0, border: "none", background: "transparent", color: "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer" }}>{T.forgotPin}</button>
            <button onClick={() => void this.tryPin(st.pin)} style={{ ...btn(st.pin.length === 4 && !st.busy ? "p" : "off", 58), marginTop: "16px" }}>{T.signIn}</button>
            <div style={{ flex: 1 }} />
          </div>
        )}

        {step === "newpin" && (
          <div style={{ flex: 1, display: "flex", flexDirection: "column", padding: "28px 24px 20px 24px", minHeight: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <span style={avStyle(st.me ? st.me.key.length : 0, 52)}>{st.me?.ini}</span>
              <span style={{ flex: 1, minWidth: 0 }}><span style={{ display: "block", fontSize: "18px", fontWeight: 700 }}>{st.me?.n}</span></span>
            </div>
            <div style={{ fontSize: "26px", lineHeight: "32px", fontWeight: 700, marginTop: "32px" }}>{st.newPin1 ? "Type the same PIN again" : "Choose a new PIN"}</div>
            <div style={{ fontSize: "16px", lineHeight: "23px", color: "#6B7385", marginTop: "6px" }}>4 numbers. You will type it every time you sign in.</div>
            <input key={st.newPin1 ? "again" : "first"} type="password" value={st.newPin} onChange={(e) => { const q = String(e.target.value).replace(/\D/g, "").slice(0, 4); this.setState({ newPin: q, pinErr: "" }); if (q.length === 4) void this.tryNewPin(q); }} inputMode="numeric" autoComplete="new-password" maxLength={4} autoFocus placeholder="••••" aria-label="New PIN" style={pinBox(!!st.pinErr, "18px")} />
            <div style={{ minHeight: "22px", marginTop: "10px", fontSize: "15px", fontWeight: 600, color: "#B3261E" }}>{st.pinErr}</div>
            <button onClick={() => void this.tryNewPin(st.newPin)} style={{ ...btn(st.newPin.length === 4 && !st.busy ? "p" : "off", 58), marginTop: "16px" }}>{T.cont}</button>
            <div style={{ flex: 1 }} />
          </div>
        )}
      </div>
    );
  }

  /* ---------------------------------------------------------------- the shell */

  renderBar(head: boolean): ReactNode {
    const st = this.state, T = this.T(), me = st.me!, db = this.db();
    const q = st.queue.filter((x) => x.status === "pending").length;
    const n = st.net;
    const c = q ? ["#FDF6E7", "#8A5C05", "#B77B08"] : n === "offline" ? ["#F7F8FA", "#3D4453", "#6B7385"] : n === "weak" ? ["#FDF6E7", "#8A5C05", "#B77B08"] : ["#E9F5EE", "#1D7A45", "#1D7A45"];
    const areaWord = (T as Record<string, string>)[me.area] ?? "";
    /* Several departments: the pill under the name says which one the screens
       are showing, and opens the switch. */
    const multi = myDepts(me).length > 1;
    return (
      <div style={{ flex: "none", display: "flex", alignItems: "center", gap: "10px", padding: "8px 16px 10px 16px", background: "#FFFFFF", borderBottom: "1px solid #EDEFF3" }}>
        <button onClick={() => this.setState({ sheet: null, route: "settings" })} aria-label={T.settings} style={this.av(me.key, 44)}>{me.ini}</button>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: "block", fontSize: "17px", fontWeight: 700, lineHeight: "22px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{me.n + (multi || (head && !me.scope) ? "" : !areaWord ? "" : " · " + areaWord)}</span>
          {multi ? this.deptPill() : <span style={{ display: "block", fontSize: "13px", color: "#6B7385", lineHeight: "17px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{db.loc + " · " + db.shift}</span>}
        </span>
        <button onClick={() => void this.refreshAll()} aria-label="Refresh" style={{ width: "36px", height: "36px", borderRadius: "18px", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "none" }}>
          <span style={{ display: "flex", animation: st.refreshing ? "fx-spin 1.2s linear infinite" : "none" }}>{ic("sync", 20, "#5223E0")}</span>
        </button>
        <button onClick={() => this.setState({ route: "sync" })} style={{ height: "36px", padding: "0 12px", borderRadius: "18px", border: "none", background: c[0], color: c[1], fontSize: "13px", fontWeight: 700, display: "flex", alignItems: "center", gap: "6px", cursor: "pointer", whiteSpace: "nowrap", flex: "none" }}>
          <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: c[2], animation: q ? "fx-pulse 1.4s ease-in-out infinite" : "none" }} />
          {q ? q + " · " + T.pending : (T as Record<string, string>)[n]}
        </button>
      </div>
    );
  }

  renderNav(head: boolean): ReactNode {
    const st = this.state, T = this.T();
    const revN = st.db?.review.length ?? 0;
    const navW: [string, string, string][] = [["home", "home", T.home], ["more", "list", T.more], ["scan", "qr", T.scan], ["sync", "sync", T.sync], ["settings", "badge", T.settings]];
    const navH: [string, string, string][] = [["today", "list", T.today], ["review", "alert", T.review], ["scan", "qr", T.scan], ["teams", "people", T.teams], ["more", "chart", T.more]];
    const pendN = st.queue.filter((q) => q.status === "pending").length;
    /* A page reached from More or Settings keeps its tab lit. */
    const tabOf: Record<string, string> = { help: "settings", history: "more", stock: "more", qc: "more", lot: "more", req: "more", drum: "more", machines: head ? "more" : "machines", sync: head ? "more" : "sync" };
    return (
      <div style={{ flex: "none", height: "78px", background: "#FFFFFF", borderTop: "1px solid #EDEFF3", display: "flex", alignItems: "center", justifyContent: "space-around", padding: "0 6px 8px 6px" }}>
        {(head ? navH : navW).map(([k, icn, l]) => {
          const on = (tabOf[st.route] ?? st.route) === k;
          const isScan = k === "scan";
          return (
            <button key={k} onClick={() => (isScan ? this.openScan("home") : this.setState({ route: k }))} style={{ flex: 1, height: "70px", border: "none", background: "transparent", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "4px", color: on ? "#5223E0" : "#6B7385", cursor: "pointer" }}>
              <span style={isScan ? { width: "58px", height: "58px", marginTop: "-22px", borderRadius: "50%", background: "#6835FB", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: "0 6px 16px rgba(104,53,251,0.35)", position: "relative" } : { width: "48px", height: "30px", borderRadius: "15px", background: on ? "#F1ECFF" : "transparent", display: "flex", alignItems: "center", justifyContent: "center", position: "relative" }}>
                {ic(icn, isScan ? 28 : 24, isScan ? "#FFFFFF" : undefined)}
                {k === "sync" && pendN > 0 && <span style={{ position: "absolute", top: "-4px", right: "-8px", minWidth: "18px", height: "18px", padding: "0 5px", borderRadius: "9px", background: "#B77B08", color: "#FFFFFF", fontSize: "11px", fontWeight: 700, lineHeight: "18px", textAlign: "center" }}>{pendN}</span>}
                {k === "review" && revN > 0 && <span style={{ position: "absolute", top: "-4px", right: "-8px", minWidth: "18px", height: "18px", padding: "0 5px", borderRadius: "9px", background: "#B3261E", color: "#FFFFFF", fontSize: "11px", fontWeight: 700, lineHeight: "18px", textAlign: "center" }}>{revN}</span>}
              </span>
              <span style={{ fontSize: "12px", fontWeight: 600 }}>{l}</span>
            </button>
          );
        })}
      </div>
    );
  }

  /* ---------------------------------------------------------------- home */

  renderHome(): ReactNode {
    const st = this.state, T = this.T(), me = st.me!, db = this.db();
    const now = this.now();
    /* Every department of theirs, or the one picked at the top. */
    const d = this.dept();
    const mine = this.tasks().filter((t) => inDept(me, d, t.proc));
    /* A lorry's loading is on the Transports list, not here. */
    const open = mine.filter((t) => t.status !== "done" && !isLorryTask(t));
    const done = mine.filter((t) => t.status === "done");
    const q = st.queue.filter((x) => x.status === "pending").length;
    return (
      <div className="fx-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 16px 24px 16px", display: "flex", flexDirection: "column", gap: "14px" }}>
        {q > 0 && (
          <button onClick={() => this.setState({ route: "sync" })} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "12px 14px", border: "1px solid #F9E9C4", background: "#FDF6E7", borderRadius: "14px", color: "#8A5C05", fontSize: "15px", fontWeight: 600, textAlign: "left", cursor: "pointer" }}>
            {ic("clock", 22, "#8A5C05")}<span style={{ flex: 1 }}>{q + " " + T.waitingSend}</span>{ic("chev", 24)}
          </button>
        )}
        <button onClick={() => this.openScan("home")} style={{ background: "#6835FB", border: "none", borderRadius: "20px", padding: "18px 20px", color: "#FFFFFF", display: "flex", alignItems: "center", gap: "16px", textAlign: "left", cursor: "pointer", minHeight: "112px", boxShadow: "0 8px 20px rgba(104,53,251,0.28)" }}>
          <span style={{ width: "76px", height: "76px", flex: "none", borderRadius: "18px", background: "rgba(255,255,255,0.14)", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("qr", 44, "#FFFFFF")}</span>
          <span>
            <span style={{ display: "block", fontSize: "26px", lineHeight: "30px", fontWeight: 700 }}>{T.scanQR}</span>
            <span style={{ display: "block", fontSize: "15px", color: "#DDD2FF", marginTop: "4px" }}>{T.scanAny}</span>
          </span>
        </button>
        {startsOwnBatch(me) && (
          <button onClick={() => this.setState({ sheet: { type: "start" }, asg: this.defaultAsg("mixing") })} style={{ background: "#FFFFFF", border: "2px solid #6835FB", borderRadius: "20px", padding: "14px 18px", color: "#3D14A8", display: "flex", alignItems: "center", gap: "14px", textAlign: "left", cursor: "pointer", minHeight: "76px" }}>
            <span style={{ width: "48px", height: "48px", flex: "none", borderRadius: "14px", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("flask", 28, "#6835FB")}</span>
            <span style={{ flex: 1 }}>
              <span style={{ display: "block", fontSize: "19px", lineHeight: "24px", fontWeight: 700 }}>Start a mixing batch</span>
              <span style={{ display: "block", fontSize: "14px", color: "#6B7385", marginTop: "2px" }}>Pick the base. The recipe opens with it.</span>
            </span>
            {ic("chev", 24)}
          </button>
        )}
        {startsOwnFill(me) && (
          <button onClick={() => this.openScan("fill")} style={{ background: "#FFFFFF", border: "2px solid #6835FB", borderRadius: "20px", padding: "14px 18px", color: "#3D14A8", display: "flex", alignItems: "center", gap: "14px", textAlign: "left", cursor: "pointer", minHeight: "76px" }}>
            <span style={{ width: "48px", height: "48px", flex: "none", borderRadius: "14px", background: "#FDF6E7", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("fill", 28, "#8A5C05")}</span>
            <span style={{ flex: 1 }}>
              <span style={{ display: "block", fontSize: "19px", lineHeight: "24px", fontWeight: 700 }}>Start a filling</span>
              <span style={{ display: "block", fontSize: "14px", color: "#6B7385", marginTop: "2px" }}>Scan the tank. Then pick the product.</span>
            </span>
            {ic("chev", 24)}
          </button>
        )}
        {this.renderLorries()}
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginTop: "4px" }}>
          <span style={{ fontSize: "20px", fontWeight: 700 }}>{T.myTasks}</span>
          <span style={{ fontSize: "14px", color: "#6B7385" }}>{open.length + " / " + mine.length}</span>
        </div>
        {this.deptChips()}
        {!open.length && <div style={{ background: "#FFFFFF", border: "1px solid #DDE1E8", borderRadius: "16px", padding: "28px 20px", textAlign: "center", fontSize: "16px", color: "#6B7385" }}>You have no work right now. New work will show here.</div>}
        {!open.length && !me.head && myDepts(me).includes("packing") && <MsgBox m={msg("Scan a pallet of filled cans to start packing from it.", "info")} />}
        {open.map((t) => {
          const over = t.due < now && t.status === "ready";
          const blocked = t.status === "blocked";
          const held = t.status === "held";
          const pend = t.status === "pending" || held;
          const started = !!st.started[t.id];
          return (
            <div key={t.id} style={{ background: "#FFFFFF", border: "1px solid " + (over ? "#F6CFCF" : "#DDE1E8"), borderRadius: "20px", padding: "14px", boxShadow: over ? "inset 4px 0 0 #B3261E" : "none" }}>
              <div style={{ display: "flex", gap: "14px", alignItems: "center" }}>
                <span style={artWell(76, 16)}>{this.taskArt(t, 64)}</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "5px", height: "24px", padding: "0 9px", borderRadius: "12px", background: "#F1ECFF", color: "#3D14A8", fontSize: "12px", fontWeight: 700 }}>{ic(PC[t.proc], 15)}{(T as Record<string, string>)[t.proc] + " · " + t.id}</span>
                  <span style={{ display: "block", fontSize: "18px", lineHeight: "23px", fontWeight: 700, marginTop: "6px" }}>{taskName(db, t)}</span>
                  <span style={{ display: "block", fontSize: "15px", color: "#3D4453", marginTop: "2px" }}>{taskTarget(db, t)}</span>
                  <span style={{ display: "block", fontSize: "14px", fontWeight: over ? 700 : 500, color: over ? "#B3261E" : "#6B7385", marginTop: "2px" }}>{(over ? "Late · due at " : "Do by ") + clock12(t.due)}</span>
                </span>
              </div>
              {(blocked || pend) && <div style={{ marginTop: "12px", padding: "10px 12px", borderRadius: "12px", fontSize: "14px", lineHeight: "20px", background: blocked ? "#F7F8FA" : "#FDF6E7", color: blocked ? "#3D4453" : "#8A5C05" }}>{blocked ? db.orders[t.order!]?.blocked : held ? "With your supervisor. You do not need to do it again." : "Saved on this phone. It will send when the network comes back."}</div>}
              <button onClick={() => !blocked && !pend && this.startTask(t.id)} style={{ ...btn(blocked || pend ? "off" : "p", 56), marginTop: "12px" }}>{blocked ? "Waiting" : held ? "With supervisor" : pend ? T.pending : started ? T.cont : T.start}</button>
            </div>
          );
        })}
        {done.length > 0 && (
          <>
            <div style={{ fontSize: "15px", fontWeight: 600, color: "#6B7385", marginTop: "6px" }}>{T.done} · {done.length}</div>
            <div style={{ background: "#FFFFFF", border: "1px solid #DDE1E8", borderRadius: "16px", overflow: "hidden" }}>
              {done.map((t) => (
                <div key={t.id} style={{ display: "flex", alignItems: "center", gap: "12px", padding: "12px 14px", borderTop: "1px solid #F3F4F7" }}>
                  <span style={{ width: "32px", height: "32px", borderRadius: "50%", background: "#E9F5EE", color: "#1D7A45", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic("check", 18, "#1D7A45")}</span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: "block", fontSize: "15px", fontWeight: 600 }}>{taskName(db, t)}</span>
                    <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{t.id + " · " + nf(t.out?.good) + " " + (t.out?.unit ?? "") + (t.out?.rej ? " good · " + t.out.rej + " rejected" : "") + " · " + clock12(t.out?.at ?? "")}</span>
                  </span>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    );
  }

  /* ---------------------------------------------------------------- scan */

  /** The camera's answer. No camera, or none allowed, opens straight in Type mode — once; "Scan instead" is not bounced back. */
  camState(s: "live" | "none" | "denied") {
    this.setState((st) => {
      const sc = st.scan;
      const toType = !!sc && (s === "none" || s === "denied") && sc.typed == null && !sc.camAsked;
      return { cam: s, scan: toType ? { ...sc!, typed: "" } : sc };
    });
  }

  /** Back to the camera from Type mode. The typed text is dropped; the camera is not offered Type mode again on its own. A browser asks for the camera again when it mounts. */
  scanInstead() {
    const sc = this.state.scan;
    if (!sc) return;
    this.setState({ scan: { ...sc, typed: null, camAsked: true } });
  }

  /** Type mode: the camera is off, the box takes the whole screen and the keyboard opens on it. */
  renderTyping(labels: { code: string; what: string; good: boolean }[]): ReactNode {
    const st = this.state, T = this.T(), sc = st.scan!, P = sc.purpose, m = sc.meta, db = st.db;
    const rmName = m.item && db?.rm[m.item] ? db.rm[m.item].n : "";
    const what = { badge: "your company badge", home: "a task sheet, order, lot or box label", fill: "the base-liquid tank", rm: "the " + rmName + " drum", sfg: "the base-liquid tank", pm: "the empty-can stack", fg: "the filled-can pallet", load: "the box label going on the lorry", drum: "the GRN label on the empty drum", lr: "the LR receipt" }[P];
    const typed = sc.typed ?? "", ready = !!typed.trim();
    const noCam = st.cam === "none" || st.cam === "denied";
    const lr = P === "lr";
    /* A tank typed rather than scanned: the base liquid he can fill from here,
       oldest first, narrowed as he types — he picks it instead of copying the
       code letter by letter. In a job, only the base its product is made of. */
    const base = P === "sfg" && st.flow?.d.sku ? db?.sku[st.flow.d.sku]?.sfg : undefined;
    const tanks = (P === "fill" || P === "sfg") && db && st.me ? fillableLots(st.me, db, typed, base) : [];
    return (
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: "10px", padding: "14px 16px 18px 16px" }}>
        {noCam && <div style={{ padding: "10px 12px", borderRadius: "12px", background: "rgba(255,231,168,0.12)", color: "#FFE7A8", fontSize: "14px", lineHeight: "20px" }}>{st.cam === "denied" ? T.camOffType : T.noCamType}</div>}
        <div style={{ fontSize: "22px", lineHeight: "28px", fontWeight: 700 }}>{lr ? T.typeLr : T.typeTitle}</div>
        {!!what && <div style={{ fontSize: "15px", color: "#C2C8D2" }}>{T.lookingFor + ": " + what}</div>}
        {P !== "load" ? (
          <>
            <input value={typed} onChange={(e) => this.setState({ scan: { ...sc, typed: String(e.target.value).toUpperCase().slice(0, 60) } })} onKeyDown={(e) => e.key === "Enter" && this.submitTypedBox()} autoFocus autoComplete="off" aria-label={lr ? T.typeLr : T.typeCode} style={{ width: "100%", height: "64px", minHeight: "64px", boxSizing: "border-box", marginTop: "6px", borderRadius: "16px", border: "2px solid #C6FF34", background: "rgba(255,255,255,0.06)", color: "#FFFFFF", padding: "0 16px", ...mono, fontSize: "24px", fontWeight: 600, letterSpacing: "1px", outline: "none" }} />
            <div style={{ fontSize: "13px", lineHeight: "18px", color: "#9BA3B2" }}>{lr ? T.typeLrEg : T.typeEg}</div>
            <button onClick={() => this.submitTypedBox()} style={{ width: "100%", height: "56px", marginTop: "6px", border: "none", borderRadius: "14px", background: ready ? "#C6FF34" : "rgba(255,255,255,0.12)", color: ready ? "#0E1016" : "#9BA3B2", fontSize: "17px", fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: ready ? "pointer" : "default" }}>{ic("enterKey", 20, ready ? "#0E1016" : "#9BA3B2")}{lr ? T.checkLr : T.checkCode}</button>
          </>
        ) : (
        /* Loading: a scanning gun types here: the box keeps its own text, sends each code the moment the gun stops, and takes the focus back once a card is closed. */
        <ScanField
          key={sc.res || st.lorry.res ? "card" : "type"}
          label={lr ? T.typeLr : T.typeCode}
          onCode={(c) => this.submitTyped(c)}
          style={{ width: "100%", height: "64px", minHeight: "64px", boxSizing: "border-box", marginTop: "6px", borderRadius: "16px", border: "2px solid #C6FF34", background: "rgba(255,255,255,0.06)", color: "#FFFFFF", padding: "0 16px", ...mono, fontSize: "24px", fontWeight: 600, letterSpacing: "1px", outline: "none" }}
          hint=<div style={{ fontSize: "13px", lineHeight: "18px", color: "#9BA3B2" }}>{lr ? T.typeLrEg : T.typeEg}</div>
          button={(ready) => ({ style: { width: "100%", height: "56px", marginTop: "6px", border: "none", borderRadius: "14px", background: ready ? "#C6FF34" : "rgba(255,255,255,0.12)", color: ready ? "#0E1016" : "#9BA3B2", fontSize: "17px", fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: ready ? "pointer" : "default" }, content: <>{ic("enterKey", 20, ready ? "#0E1016" : "#9BA3B2")}{lr ? T.checkLr : T.checkCode}</> })}
        />
        )}
        {(P === "fill" || P === "sfg") && (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginTop: "6px" }}>
              <span style={{ fontSize: "15px", fontWeight: 700 }}>Base liquid you can fill from</span>
              <span style={{ fontSize: "13px", color: "#C2C8D2" }}>{tanks.length + (tanks.length === 1 ? " lot" : " lots")}</span>
            </div>
            {tanks.map((l) => this.lotPick(l, () => this.intake(l.code)))}
            {!tanks.length && <div style={{ fontSize: "14px", lineHeight: "20px", color: "#C2C8D2" }}>{typed.trim() ? "No base liquid here matches " + typed.trim() + "." : "No base liquid here is ready to fill. Ask your supervisor."}</div>}
          </>
        )}
        <button onClick={() => this.scanInstead()} style={{ width: "100%", height: "54px", border: "1.5px solid rgba(255,255,255,0.28)", background: "transparent", borderRadius: "14px", color: "#FFFFFF", fontSize: "16px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: "pointer" }}>{ic(st.cam === "denied" ? "camOn" : "scanFrame", 22, "#FFFFFF")}{st.cam === "denied" ? T.camOn : T.scanInstead}</button>
        {labels.length > 0 && (
          <>
            <div style={{ fontSize: "12px", fontWeight: 600, color: "#9BA3B2", marginTop: "6px" }}>{T.testLabels}</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
              {labels.map((b) => (
                <button key={b.code} onClick={() => this.intake(b.code)} style={{ padding: "8px 12px", borderRadius: "12px", border: "1px solid " + (b.good ? "rgba(198,255,52,0.45)" : "rgba(255,255,255,0.2)"), background: "rgba(255,255,255,0.06)", color: "#FFFFFF", textAlign: "left", cursor: "pointer" }}>
                  <span style={{ display: "block", ...mono, fontSize: "13px", fontWeight: 600 }}>{b.code}</span>
                  <span style={{ display: "block", fontSize: "11px", opacity: 0.75, marginTop: "1px" }}>{b.what}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    );
  }

  renderScan(): ReactNode {
    const st = this.state, T = this.T(), sc = st.scan!, f = st.flow, m = sc.meta, P = sc.purpose, r = sc.res;
    const typing = sc.typed != null;
    const db = st.db;
    const rmName = m.item && db?.rm[m.item] ? db.rm[m.item].n : "";
    const title = { badge: T.scanBadge, home: T.scanQR, fill: "Base liquid", rm: rmName, sfg: "Base liquid", pm: "Empty cans", fg: "Filled cans", load: f ? (f.task.order ?? taskName(this.db(), f.task)) : "", drum: "Empty drum", lr: "LR number" }[P] || T.scanQR;
    const hint = { badge: "Show your company badge", home: "Scan a task sheet, order or lot label", fill: "Scan the base-liquid tank you fill from", rm: "Scan the " + rmName + " drum", sfg: "Scan the base-liquid tank", pm: "Scan the empty-can stack", fg: "Scan the filled-can pallet", load: this.lorryStickered() ? "Scan each box and its dispatch sticker" : "Scan each box as it goes on", drum: "Scan the GRN label on the empty drum", lr: "Scan the barcode printed on the LR" }[P];
    const hasManual = ["rm", "sfg", "pm", "fg", "load"].indexOf(P) > -1 && !(P === "load" && f && isLorryTask(f.task));
    const noCam = st.cam === "none" || st.cam === "denied";
    const labels = noCam && (this.props.dev || st.cam === "none") ? this.scanLabels() : [];
    const corner = (pos: CSSProperties, b: string, rad: string): ReactNode => <span style={{ position: "absolute", width: "44px", height: "44px", ...pos, [b.split("|")[0]]: "5px solid #C6FF34", [b.split("|")[1]]: "5px solid #C6FF34", borderRadius: rad } as CSSProperties} />;
    return (
      <div style={{ flex: 1, minHeight: 0, background: "#0E1016", color: "#FFFFFF", display: "flex", flexDirection: "column", position: "relative" }}>
        {!r && !typing && <CameraScanner torch={sc.torch} paused={!!r || !!st.sheet || !!st.lorry.res || !!st.lorry.pick || !!st.lorry.ask} onCode={(c) => this.intake(c)} onState={(s) => this.camState(s)} />}
        {P === "load" && !typing && !st.lorry.ask && <GunInput onCode={(c) => this.intake(c)} />}
        <div style={{ flex: "none", display: "flex", alignItems: "center", gap: "10px", padding: "8px 12px", position: "relative" }}>
          <button onClick={() => this.setState({ scan: null })} aria-label="Close" style={{ width: "48px", height: "48px", borderRadius: "50%", border: "none", background: "rgba(255,255,255,0.12)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>{ic("x", 24, "#FFFFFF")}</button>
          <span style={{ flex: 1, fontSize: "17px", fontWeight: 700, textAlign: "center" }}>{title}</span>
          {typing ? <span style={{ width: "48px", height: "48px", flex: "none" }} /> : <button onClick={() => this.setState({ scan: { ...sc, torch: !sc.torch } })} aria-label="Torch" style={{ width: "48px", height: "48px", borderRadius: "50%", border: "none", background: sc.torch ? "#C6FF34" : "rgba(255,255,255,0.12)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>{ic("torch", 23, "#FFFFFF")}</button>}
        </div>
        {P === "load" && (st.lorry.half ? this.renderHalf(st.lorry.half) : !!sc.feed && this.renderFeed(sc.feed))}
        {typing ? this.renderTyping(labels) : (
          <>
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "0 24px", position: "relative" }}>
          <div style={{ position: "relative", width: "240px", height: "240px", borderRadius: "24px", background: sc.torch ? "rgba(198,255,52,0.10)" : "rgba(255,255,255,0.03)" }}>
            {corner({ left: 0, top: 0 }, "borderLeft|borderTop", "20px 0 0 0")}
            {corner({ right: 0, top: 0 }, "borderRight|borderTop", "0 20px 0 0")}
            {corner({ left: 0, bottom: 0 }, "borderLeft|borderBottom", "0 0 0 20px")}
            {corner({ right: 0, bottom: 0 }, "borderRight|borderBottom", "0 0 20px 0")}
            <span style={{ position: "absolute", left: "14px", right: "14px", height: "3px", borderRadius: "2px", background: "#C6FF34", boxShadow: "0 0 14px #C6FF34", animation: "fx-scan 2.4s ease-in-out infinite" }} />
          </div>
          <div style={{ fontSize: "20px", lineHeight: "26px", fontWeight: 700, marginTop: "22px", textAlign: "center" }}>{hint}</div>
          <div style={{ fontSize: "15px", color: "#C2C8D2", marginTop: "4px", textAlign: "center" }}>{st.cam === "denied" ? "The camera is off. Allow the camera for this app, or type the code." : T.scanHint}</div>
        </div>
          <div style={{ flex: "none", background: "#1A1E28", borderRadius: "22px 22px 0 0", padding: "14px 16px 18px 16px", position: "relative" }}>
            {labels.length > 0 && (
              <>
                <div style={{ fontSize: "12px", fontWeight: 600, color: "#9BA3B2" }}>{T.testLabels}</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "10px", maxHeight: "150px", overflowY: "auto" }}>
                  {labels.map((b) => (
                    <button key={b.code} onClick={() => this.intake(b.code)} style={{ padding: "8px 12px", borderRadius: "12px", border: "1px solid " + (b.good ? "rgba(198,255,52,0.45)" : "rgba(255,255,255,0.2)"), background: "rgba(255,255,255,0.06)", color: "#FFFFFF", textAlign: "left", cursor: "pointer" }}>
                      <span style={{ display: "block", ...mono, fontSize: "13px", fontWeight: 600 }}>{b.code}</span>
                      <span style={{ display: "block", fontSize: "11px", opacity: 0.75, marginTop: "1px" }}>{b.what}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
            <button onClick={() => this.setState({ scan: { ...sc, typed: "" } })} style={{ width: "100%", height: "54px", marginTop: labels.length ? "12px" : 0, border: "1.5px solid rgba(255,255,255,0.28)", background: "transparent", borderRadius: "14px", color: "#FFFFFF", fontSize: "16px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: "pointer" }}>{ic("typeField", 23, "#FFFFFF")}{P === "lr" ? T.typeLr : T.typeCode}</button>
            {hasManual && <button onClick={() => this.manualPick()} style={{ width: "100%", height: "54px", marginTop: "10px", border: "1.5px solid rgba(255,255,255,0.28)", background: "transparent", borderRadius: "14px", color: "#FFFFFF", fontSize: "16px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: "pointer" }}>{ic("picture", 22, "#FFFFFF")}{T.noLabel}</button>}
          </div>
          </>
        )}
        {r && (
          <div style={{ position: "absolute", inset: 0, background: "rgba(14,16,22,0.55)", display: "flex", alignItems: "flex-end", zIndex: 5 }}>
            <div style={{ width: "100%", background: "#FFFFFF", color: "#1A1E28", borderRadius: "26px 26px 0 0", padding: "18px 18px 20px 18px", animation: "fx-up 200ms cubic-bezier(0.2,0,0.2,1)" }}>
              {r.ok ? this.renderScanOk(r as Extract<ScanResult, { ok: true }> & { manual?: boolean }) : (
                <div>
                  <div style={{ display: "flex", gap: "12px", alignItems: "flex-start" }}>
                    <span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "50%", background: "#FCECEC", color: "#B3261E", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("alertRound", 30, "#B3261E")}</span>
                    <span style={{ flex: 1 }}>
                      <span style={{ display: "block", fontSize: "20px", lineHeight: "25px", fontWeight: 700, color: "#B3261E" }}>{r.title}</span>
                      <span style={{ display: "block", ...mono, fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>{r.code}</span>
                    </span>
                  </div>
                  <div style={{ fontSize: "16px", lineHeight: "23px", color: "#1A1E28", marginTop: "12px" }}>{r.text}</div>
                  <div style={{ marginTop: "12px", padding: "12px 14px", borderRadius: "12px", background: "#F7F8FA", fontSize: "15px", lineHeight: "22px", color: "#1A1E28" }}><span style={{ fontWeight: 700 }}>What to do: </span>{r.fix}</div>
                  {!!sc.dropped && this.droppedNote(sc.dropped)}
                  <div style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
                    <button onClick={() => this.speak(r.title + ". " + r.fix)} aria-label={T.listen} style={{ ...btn("s", 58), width: "64px", flex: "none" }}>{ic("speaker", 20)}</button>
                    <button onClick={() => (P === "load" ? this.clearRefusal() : this.setState({ scan: { ...sc, res: null } }))} style={{ ...btn("p", 58), flex: 2 }}>{P === "load" ? "OK, scan next" : P === "fill" ? "Scan another tank" : typing ? T.retry : T.scanAgain}</button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
              {st.lorry.res && this.renderLorryRes()}
        {st.lorry.ask && this.renderLorryAsk()}
        {st.lorry.pick && this.renderLorryPick()}
      </div>
    );
  }

  renderScanOk(r: Extract<ScanResult, { ok: true }> & { manual?: boolean }): ReactNode {
    const st = this.state, T = this.T(), sc = st.scan!, P = sc.purpose;
    let artEl: ReactNode = null, name = "", code = r.code, facts: { l: string; v: string }[] = [], acceptL = T.yes;
    let fill: ReturnType<typeof fillFromLot> = null;
    let pack: ReturnType<typeof packFromLot> = null;
    if (r.kind === "emp") {
      const who = st.pinFor;
      artEl = <span style={avStyle(who ? who.key.length : 0, 80)}>{who?.ini}</span>;
      name = who?.n ?? "";
      facts = [{ l: "Employee ID", v: r.code }, { l: "Work", v: "Factory" }];
      acceptL = "Yes, this is me";
    } else if (r.kind === "task") {
      const t = this.task(r.task)!;
      artEl = this.taskArt(t, 80);
      name = taskName(this.db(), t);
      code = t.id;
      facts = [{ l: "Work", v: (T as Record<string, string>)[t.proc] }, { l: "Target", v: taskTarget(this.db(), t).split(" · ")[0] }];
      acceptL = T.start;
    } else {
      const x = this.db().lots[r.lot];
      artEl = this.lotArt(x, 80);
      name = lotName(this.db(), x);
      facts = [{ l: "Available", v: nf(x.avail) + " " + lotUnit(this.db(), x) }, { l: "Where", v: x.loc.replace(" Plant", "") }];
      acceptL = P === "home" ? T.ok : T.yes;
      if (P === "home" && x.type === "sfg") {
        facts.push({ l: "QC", v: x.status === "hold" ? "Pending" : x.status === "used" ? "Used up" : "Approved" }, { l: "Made", v: shortDay(x.made) });
        fill = fillFromLot(st.me!, this.db(), r.lot);
      }
      if (P === "home" && x.type === "fg") {
        facts.push({ l: "Filled", v: shortDay(x.made) }, { l: "Boxed as", v: skuPackLine(this.db(), x.item) || "—" });
        pack = packFromLot(st.me!, this.db(), r.lot);
      }
    }
    /* What the card offers after a Home scan: a filling from an SFG tank, a packing from a pallet of filled cans. */
    const go = fill ? { r: fill, l: "Fill from this lot →", open: () => this.openFill(r.code) } : pack ? { r: pack, l: "Pack from this lot →", open: () => this.openPack(r.code) } : null;
    return (
      <div>
        <div style={{ display: "flex", gap: "14px", alignItems: "center" }}>
          <span style={artWell(96, 18)}>{artEl}</span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", height: "24px", padding: "0 10px", borderRadius: "12px", background: "#E9F5EE", color: "#1D7A45", fontSize: "13px", fontWeight: 700 }}>{ic("check", 14, "#1D7A45")}{T.found}</span>
            <span style={{ display: "block", fontSize: "20px", lineHeight: "25px", fontWeight: 700, marginTop: "6px" }}>{name}</span>
            <span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#3D4453", marginTop: "2px" }}>{code}</span>
          </span>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", marginTop: "14px" }}>
          {facts.map((f) => (
            <div key={f.l} style={{ background: "#F7F8FA", borderRadius: "12px", padding: "10px 12px" }}>
              <div style={{ fontSize: "12px", color: "#6B7385" }}>{f.l}</div>
              <div style={{ fontSize: "18px", fontWeight: 700, marginTop: "2px", color: f.l === "QC" ? (f.v === "Approved" ? "#1D7A45" : "#B3261E") : undefined }}>{f.v}</div>
            </div>
          ))}
        </div>
        {r.manual && <div style={{ marginTop: "12px", padding: "10px 12px", borderRadius: "12px", background: "#FDF6E7", color: "#8A5C05", fontSize: "14px", lineHeight: "20px", fontWeight: 600 }}>{T.manualWarn}</div>}
        {go && !go.r.ok && go.r.show && (
          <div style={{ marginTop: "12px", padding: "10px 12px", borderRadius: "12px", background: "#FDF6E7", color: "#8A5C05", fontSize: "14px", lineHeight: "20px" }}><b>{go.r.title}.</b> {go.r.text}</div>
        )}
        {go && (go.r.ok || go.r.show) ? (
          <div style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
            <button onClick={() => this.acceptScan()} style={{ ...btn(go.r.ok ? "s" : "p", 58), flex: 1 }}>{T.ok}</button>
            <button onClick={() => go.r.ok && go.open()} style={{ ...btn(go.r.ok ? "p" : "off", 58), flex: 2 }}>{go.l}</button>
          </div>
        ) : (
          <div style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
            <button onClick={() => this.setState({ scan: { ...sc, res: null } })} style={{ ...btn("s", 58), flex: 1 }}>{T.wrong}</button>
            <button onClick={() => this.acceptScan()} style={{ ...btn("p", 58), flex: 2 }}>{acceptL}</button>
          </div>
        )}
      </div>
    );
  }

  /* ---------------------------------------------------------------- the job */

  renderFlow(): ReactNode {
    const st = this.state, T = this.T(), f = st.flow!, t = f.task, d = f.d, db = this.db();
    if (st.lorry.on && isLorryTask(t)) return this.renderLorryOn();
    const steps = stepsOf(t);
    /* A draft saved on an older page can sit past the last step a job has now. */
    const at = Math.min(f.step, steps.length - 1);
    const key = steps[at];
    const li = this.li();
    const stepTitle = (t.proc === "filling" && key === "identify" ? STEP_T.fillok : STEP_T[key])[li];
    const block = stepCheck(db, t, d, key);
    const back = () => {
      if (at === 0) {
        if (t.id.startsWith(NEW_LORRY)) return this.setState({ flow: null });
        this.setState({ flow: null, drafts: { ...st.drafts, [t.id]: f } });
        this.toast("Saved on this phone. Tap Continue to come back.");
      } else this.setState({ flow: { ...f, step: at - 1 } });
    };
    const next = () => {
      if (block) return this.toast(block, "warn");
      if (key === "load" && t.id.startsWith(NEW_LORRY)) return this.toast("Scan a box or lot label first.", "warn");
      if (key === "review") return void this.submit();
      const flow = { ...f, step: at + 1 };
      this.setState({ flow, drafts: { ...st.drafts, [t.id]: flow } });
    };
    const say: Record<string, string> = {
      identify: taskName(db, t) + ". " + taskTarget(db, t),
      team: STEP_T.team[li],
      materials: STEP_T.materials[li] + ". " + (d.rm ?? []).map((r) => db.rm[r.item]?.n + " " + nf(r.per * (d.batches ?? 1)) + " L").join(", "),
    };
    if (t.proc === "filling") say.identify = stepTitle + " " + this.readBack(f);
    const listen = () => this.speak(key === "review" ? this.readBack(f) : say[key] || stepTitle);
    const nextL = key === "review" ? T.submit : key === "identify" ? T.yes : T.next;
    return (
      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", background: "#F7F8FA" }}>
        <div style={{ flex: "none", background: "#FFFFFF", borderBottom: "1px solid #EDEFF3", padding: "6px 12px 12px 12px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <button onClick={back} aria-label={T.back} style={{ width: "48px", height: "48px", borderRadius: "50%", border: "none", background: "#F7F8FA", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "none" }}>{ic("back", 24)}</button>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{(T as Record<string, string>)[t.proc] + " · " + (t.id.startsWith(NEW_LORRY) ? "Loading" : t.id)}</span>
              <span style={{ display: "block", fontSize: "16px", fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{taskName(db, t)}</span>
            </span>
            <button onClick={listen} style={{ height: "44px", padding: "0 14px", borderRadius: "22px", border: "1px solid #DDD2FF", background: "#F1ECFF", color: "#5223E0", fontSize: "15px", fontWeight: 700, display: "flex", gap: "6px", alignItems: "center", cursor: "pointer", flex: "none" }}>{ic("speaker", 20)}{T.listen}</button>
          </div>
          <div style={{ display: "flex", gap: "5px", marginTop: "12px" }}>
            {steps.map((k, i) => <span key={k} style={{ flex: 1, height: "6px", borderRadius: "3px", background: i < at ? "#1A1E28" : i === at ? "#6835FB" : "#DDE1E8" }} />)}
          </div>
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "8px", marginTop: "10px" }}>
            <span style={{ fontSize: "23px", lineHeight: "28px", fontWeight: 700 }}>{stepTitle}</span>
            <span style={{ fontSize: "13px", color: "#6B7385", whiteSpace: "nowrap" }}>{at + 1 + " / " + steps.length}</span>
          </div>
        </div>
        <div className="fx-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 20px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>
          {key === "identify" && this.stepIdentify(t, d)}
          {key === "team" && this.stepTeam(t, d)}
          {key === "review" && this.stepReview(f)}
          {key === "fbox" && this.stepFillBox(d)}
          {key !== "identify" && key !== "team" && key !== "review" && key !== "fbox" && (key === "load" && isLorryTask(t) ? this.stepLorry(t) : this.stepForm(key, t, d))}
        </div>
        <div style={{ flex: "none", background: "#FFFFFF", borderTop: "1px solid #EDEFF3", padding: "10px 16px 16px 16px" }}>
          {block && <div style={{ fontSize: "14px", lineHeight: "20px", color: "#8A5C05", fontWeight: 600, marginBottom: "8px", textAlign: "center" }}>{block}</div>}
          {key === "identify" ? (
            /* Both answers to "is this the right product?" sit together — the "no" was hidden in the scroll. */
            <div style={{ display: "flex", gap: "10px" }}>
              <button onClick={() => this.openReport(t)} style={{ ...btn("s", 62), flex: 1 }}>{T.wrong}</button>
              <button onClick={next} style={{ ...btn(block ? "off" : "p", 62), flex: 2 }}>{nextL}</button>
            </div>
          ) : (
            <button onClick={next} style={btn(block ? "off" : "p", 62)}>{key === "review" && st.sending ? T.sending : nextL}</button>
          )}
        </div>
      </div>
    );
  }

  stepIdentify(t: Task, d?: Draft): ReactNode {
    if (t.proc === "filling" && d) return this.stepFillConfirm(d);
    const T = this.T(), db = this.db();
    let chips: string[] = [], rows: { l: string; v: string; c: string }[] = [], rowsTitle = "";
    let own = false, mixLines: { item: string; per: number }[] = [];
    const recipeBtn: CSSProperties = { flex: 1, height: "46px", borderRadius: "12px", border: "1.5px solid #D9CCFF", background: "#FFFFFF", color: "#3D14A8", fontSize: "15px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "6px", cursor: "pointer" };
    if (t.proc === "mixing") {
      const sf = db.sfg[t.item!];
      const nb = d?.batches ?? t.batches ?? 1;
      own = !!d?.ownRecipe;
      mixLines = recipeLines(db, t, d);
      chips = [nb + " × " + nf(own ? batchLitres(mixLines) : sf.batch) + " L", "Due " + clock12(t.due)];
      rowsTitle = (own ? "Your recipe" : "Batch sheet") + " · for " + nb + " batch" + (nb > 1 ? "es" : "");
      rows = mixLines.map((r) => ({ l: db.rm[r.item]?.n ?? r.item, v: nf(r.per * nb) + " L", c: db.rm[r.item]?.col ?? "#3D4453" }));
    }
    if (t.proc === "filling") {
      const k = db.sku[t.item!];
      chips = [nf(t.target) + " " + (k.kind === "drum" ? "drums" : "cans"), k.size, "Due " + clock12(t.due)];
      rowsTitle = "What you need";
      rows = [{ l: "Base liquid", v: nf((t.target ?? 0) * k.l) + " L", c: db.sfg[k.sfg]?.col ?? "#2B5CBF" }, { l: db.pm[k.pm] ?? "Empty cans", v: nf(t.target), c: "#9BA3B2" }];
    }
    if (t.proc === "packing") {
      const b = db.box[t.item!], k = db.sku[b.sku];
      chips = [nf(t.target) + " boxes", b.cpb + " × " + k.size, "Due " + clock12(t.due)];
      rowsTitle = "What you need";
      rows = [{ l: "Filled cans", v: nf((t.target ?? 0) * b.cpb), c: k.col }, { l: "Box type", v: b.type, c: "#A88A55" }, { l: "One batch is", v: b.batch + " boxes", c: "#6835FB" }];
    }
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        <div style={{ ...card, padding: "20px", display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center" }}>
          <span style={artWell(168, 26)}>{this.taskArt(t, 140)}</span>
          <div style={{ fontSize: "23px", lineHeight: "28px", fontWeight: 700, marginTop: "14px" }}>{taskName(db, t)}</div>
          <div style={{ ...mono, fontSize: "14px", color: "#6B7385", marginTop: "4px" }}>{t.id + " · " + (db.sfg[t.item!]?.short ?? db.sku[t.item!]?.tag ?? (db.box[t.item!] ? db.box[t.item!].cpb + "×" + db.sku[db.box[t.item!].sku]?.tag : ""))}</div>
          <div style={{ display: "flex", gap: "8px", marginTop: "14px", flexWrap: "wrap", justifyContent: "center" }}>
            {chips.map((c) => <span key={c} style={{ background: "#F1ECFF", color: "#3D14A8", borderRadius: "16px", padding: "6px 14px", fontSize: "15px", fontWeight: 700 }}>{c}</span>)}
            {own && <span style={{ background: "#FDF6E7", color: "#8A5C05", borderRadius: "16px", padding: "6px 14px", fontSize: "15px", fontWeight: 700 }}>Own recipe</span>}
          </div>
        </div>
        {rows.length > 0 && (
          <div style={{ ...card, padding: "4px 16px" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", padding: "10px 0 4px 0" }}>
              <span style={{ fontSize: "13px", fontWeight: 600, color: "#6B7385" }}>{rowsTitle}</span>
              {own && <span style={{ fontSize: "12px", fontWeight: 700, color: "#8A5C05", background: "#FDF6E7", borderRadius: "8px", padding: "2px 8px" }}>changed</span>}
            </div>
            {rows.map((r) => (
              <div key={r.l} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "10px 0", borderTop: "1px solid #F3F4F7" }}>
                <span style={{ width: "12px", height: "12px", borderRadius: "3px", flex: "none", background: r.c }} />
                <span style={{ flex: 1, fontSize: "16px" }}>{r.l}</span>
                <span style={{ fontSize: "17px", fontWeight: 700 }}>{r.v}</span>
              </div>
            ))}
            {t.proc === "mixing" && d && (
              <div style={{ display: "flex", gap: "8px", padding: "4px 0 14px 0" }}>
                <button onClick={() => this.openRecipe(mixLines)} style={recipeBtn}>{ic("pen", 18, "#3D14A8")}{own ? "Change" : "Use my own recipe"}</button>
                {own && <button onClick={() => this.useBatchSheet(t)} style={recipeBtn}>{ic("sync", 18, "#3D14A8")}Batch sheet</button>}
              </div>
            )}
          </div>
        )}
        {/* The count lives here: the step that asked it ("How much was made") went in Oct 2026, and with it the only way to change it once a job was open. */}
        {t.proc === "mixing" && d && this.fieldEl({
          l: "Number of batches",
          v: d.batches ?? t.batches ?? 1,
          unit: (d.batches ?? t.batches ?? 1) > 1 ? "batches" : "batch",
          open: () => this.openKp({ l: "Number of batches", unit: "", v: d.batches ?? t.batches ?? 1, max: MIX_BATCH_MAX, decimals: true, set: (v) => this.setD((z) => { z.batches = clampBatches(v); }) }),
          step: true,
          minus: () => this.setD((z) => { z.batches = stepBatches(z.batches, -1); }),
          plus: () => this.setD((z) => { z.batches = stepBatches(z.batches, 1); }),
          sub: MIX_BATCH_MIN + " to " + MIX_BATCH_MAX + ", in steps of " + MIX_BATCH_STEP + ". The materials change with it.",
        })}
        {(t.proc === "filling" || t.proc === "packing") && d?.fromLot && <MsgBox m={msg("Started by you from " + d.fromLot + ".", "ok")} />}
        <div style={{ fontSize: "19px", fontWeight: 700, textAlign: "center", marginTop: "4px" }}>{T.isRight}</div>
        {d && this.state.me && mayCancelTask(this.state.me, t) && (
          <button onClick={() => this.openCancel(t)} style={{ alignSelf: "center", height: "44px", padding: "0 16px", border: "none", background: "transparent", color: "#B3261E", fontSize: "15px", fontWeight: 700, cursor: "pointer" }}>Cancel this job</button>
        )}
      </div>
    );
  }

  /** Rows on a white card, label left and figure right — the review's own look. */
  factRows(rows: { l: string; v: ReactNode; act?: { l: string; run: () => void } }[]): ReactNode {
    return (
      <div style={{ ...card, padding: "2px 16px" }}>
        {rows.map((r, i) => (
          <div key={r.l} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "12px 0", borderTop: i ? "1px solid #F3F4F7" : "none" }}>
            <span style={{ flex: 1, fontSize: "15px", color: "#3D4453" }}>{r.l}</span>
            <span style={{ fontSize: "17px", fontWeight: 700, textAlign: "right" }}>{r.v}</span>
            {r.act && <button onClick={r.act.run} style={{ height: "40px", padding: "0 4px", border: "none", background: "transparent", color: "#5223E0", fontSize: "15px", fontWeight: 700, cursor: "pointer", flex: "none" }}>{r.act.l}</button>}
          </div>
        ))}
      </div>
    );
  }

  /**
   * "Is this correct?" for a filling: everything chosen, on one card, before
   * the team is asked. A given task with no tank yet picks it here, oldest
   * first; the cans can still change; the empty cans are the oldest lot here,
   * shown and never scanned.
   */
  stepFillConfirm(d: Draft): ReactNode {
    const db = this.db(), me = this.state.me!;
    const k = d.sku ? db.sku[d.sku] : undefined;
    if (!k) return null;
    const unit = k.kind === "drum" ? "drums" : "cans";
    const lot = d.sfg ? db.lots[d.sfg] : undefined;
    const sf = db.sfg[k.sfg];
    const most = lot ? Math.max(1, Math.min(FILL_FROM_LOT_MAX, Math.floor(lot.avail / k.l))) : FILL_FROM_LOT_MAX;
    const setCans = (v: number) => this.setD((z) => { z.filled = Math.max(1, Math.min(most, Math.round(v))); });
    const lots = lot ? [] : fillableLots(me, db, "", k.sfg);
    const plan = fillBoxPlan(db, d.fbox, d.filled ?? 0);
    return (
      <>
        <div style={{ fontSize: "15px", lineHeight: "21px", color: "#3D4453" }}>Read it once. If anything is wrong, change it here or tap Back.</div>
        <div style={{ ...card, padding: "14px", display: "flex", gap: "14px", alignItems: "center" }}>
          <span style={artWell(72, 16)}>{art(k.kind, k.pm ? k.col : "#9BA3B2", k.tag, 56)}</span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: "19px", lineHeight: "24px", fontWeight: 700 }}>{k.n + " " + k.size}</span>
            <span style={{ display: "block", fontSize: "14px", color: "#6B7385", marginTop: "2px" }}>{nf(d.filled) + " " + unit}</span>
          </span>
        </div>
        {lot ? (
          this.factRows([
            { l: "Base liquid", v: sf?.n ?? lotName(db, lot) },
            { l: "Lot code", v: <span style={{ ...mono, fontSize: "15px" }}>{lot.code}</span>, act: { l: "Change", run: () => this.openScan("sfg") } },
            { l: "Base liquid used", v: nf((d.filled ?? 0) * k.l) + " of " + nf(lot.avail) + " L" },
            { l: "Can size", v: k.size },
          ])
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div style={{ fontSize: "15px", fontWeight: 700 }}>{"Pick the " + (sf?.short ?? "") + " base liquid"}</div>
            {lots.map((l) => this.lotPick(l, () => this.setD((z) => { z.sfg = l.code; z.sfgManual = false; })))}
            {!lots.length && <MsgBox m={msg("No " + (sf?.n ?? "base liquid") + " here is ready to fill. Ask your supervisor.", "warn")} />}
            <button onClick={() => this.openScan("sfg")} style={btn("s", 54)}>{ic("scanFrame", 22)}Scan the tank label</button>
          </div>
        )}
        {this.fieldEl({
          l: unit === "drums" ? "Drums to fill" : "Cans to fill",
          v: d.filled ?? null,
          unit,
          open: () => this.openKp({ l: "How many " + unit + "?", unit, v: d.filled, max: most, maxL: lot ? "This lot fills " + nf(most) + " " + unit + " at most." : undefined, set: setCans }),
          step: true,
          minus: () => setCans((d.filled ?? 1) - 1),
          plus: () => setCans((d.filled ?? 0) + 1),
        })}
        {k.pm && this.factRows([
          { l: "Empty " + unit, v: "Oldest first" },
          { l: "From lot", v: d.pm ? <span style={{ ...mono, fontSize: "15px" }}>{d.pm}</span> : "None here" },
        ])}
        {plan && plan.boxes > 0 && this.factRows([{ l: "Boxes for packing", v: nf(plan.boxes) + (plan.boxes === 1 ? " box of " : " boxes of ") + plan.cpb }])}
        {k.pm && <MsgBox m={msg("Empty " + unit + " have no label to scan. The app takes the oldest stock first.", "info")} />}
      </>
    );
  }

  /** One base-liquid lot to pick: name, code, where and when, and what is left. */
  lotPick(l: Lot, pick: () => void): ReactNode {
    const db = this.db(), sf = db.sfg[l.item];
    return (
      <button key={l.code} onClick={pick} style={{ display: "flex", alignItems: "center", gap: "12px", width: "100%", textAlign: "left", padding: "12px 14px", background: "#FFFFFF", border: "1px solid #DDE1E8", borderRadius: "16px", cursor: "pointer", color: "#1A1E28" }}>
        <span style={{ width: "10px", height: "40px", borderRadius: "5px", background: sf?.col ?? "#2B5CBF", flex: "none" }} />
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: "block", fontSize: "16px", fontWeight: 700 }}>{sf?.n ?? l.item}</span>
          <span style={{ display: "block", ...mono, fontSize: "13px", color: "#3D4453", marginTop: "2px" }}>{l.code}</span>
          {l.made && <span style={{ display: "block", fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>{"Made " + shortDay(l.made)}</span>}
        </span>
        <span style={{ textAlign: "right", flex: "none" }}>
          <span style={{ display: "block", fontSize: "18px", fontWeight: 700 }}>{nf(l.avail) + " L"}</span>
          <span style={{ display: "block", fontSize: "12px", color: "#6B7385" }}>available</span>
        </span>
      </button>
    );
  }

  /**
   * A filling's empty boxes for packing: the box the cans go into, how many
   * boxes that is (it follows the cans) and the oldest lot of that box here.
   * Nothing is typed or scanned. The ERP fill takes no boxes — packing draws
   * them, oldest first, which is why this lot is the one named.
   */
  stepFillBox(d: Draft): ReactNode {
    const db = this.db();
    const k = d.sku ? db.sku[d.sku] : undefined;
    if (!k) return null;
    const opts = fillBoxOptions(db, d.sku);
    if (!opts.length) return <MsgBox m={msg(k.kind === "drum" ? "Drums are not boxed. Nothing to do here — tap Next." : "This product is sold loose. No boxes are needed — tap Next.", "info")} />;
    const pick = d.fbox && opts.includes(d.fbox) ? d.fbox : opts[0];
    const plan = fillBoxPlan(db, pick, d.filled ?? 0)!;
    const b = db.box[pick];
    return (
      <>
        <div style={{ ...card, padding: "14px", display: "flex", gap: "14px", alignItems: "center" }}>
          <span style={artWell(64, 16)}>{art("box", k.col, b.cpb + "×" + k.tag, 48)}</span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>Box category</span>
            <span style={{ display: "block", fontSize: "18px", lineHeight: "23px", fontWeight: 700 }}>{k.n + " " + k.size}</span>
            <span style={{ display: "block", fontSize: "14px", color: "#3D4453", marginTop: "2px" }}>{"Box of " + b.cpb + " " + (k.kind === "drum" ? "drums" : "cans") + (b.type ? " · " + b.type : "")}</span>
          </span>
        </div>
        {opts.length > 1 && (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(" + Math.min(3, opts.length) + ",minmax(0,1fr))", gap: "8px" }}>
            {opts.map((o) => (
              <button key={o} onClick={() => this.setD((z) => { z.fbox = o; })} aria-pressed={o === pick} style={{ height: "54px", borderRadius: "14px", border: o === pick ? "3px solid #6835FB" : "1px solid #DDE1E8", background: o === pick ? "#F7F4FF" : "#FFFFFF", fontSize: "15px", fontWeight: 700, color: "#1A1E28", cursor: "pointer" }}>{db.box[o].cpb + " / box"}</button>
            ))}
          </div>
        )}
        <div style={{ ...card, padding: "14px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "8px" }}>
            <span style={{ fontSize: "15px", fontWeight: 700 }}>Number of boxes</span>
            <span style={{ fontSize: "13px", fontWeight: 600, color: "#1D7A45", background: "#E9F5EE", padding: "3px 10px", borderRadius: "12px" }}>Worked out</span>
          </div>
          <div style={{ display: "flex", alignItems: "baseline", gap: "8px", marginTop: "8px" }}>
            <span style={{ fontSize: "40px", lineHeight: "44px", fontWeight: 700 }}>{nf(plan.boxes)}</span>
            <span style={{ fontSize: "16px", color: "#3D4453" }}>boxes</span>
          </div>
          <div style={{ fontSize: "14px", lineHeight: "20px", color: "#6B7385", marginTop: "4px" }}>{nf(d.filled) + " ÷ " + plan.cpb + " per box" + (plan.loose ? ", " + nf(plan.loose) + " left over" : "") + ". It changes when the cans change."}</div>
        </div>
        {this.factRows([
          { l: "Box lot", v: plan.lot ? <span style={{ ...mono, fontSize: "15px" }}>{plan.lot}</span> : plan.have == null ? "Not counted" : "None here" },
          { l: "Picked by", v: "Oldest first" },
          ...(plan.lotLeft != null ? [{ l: "Boxes left in this lot", v: nf(plan.lotLeft) }] : []),
        ])}
        {plan.have != null && plan.need > plan.have
          ? <MsgBox m={msg("Only " + nf(plan.have) + " empty boxes here; packing needs " + nf(plan.need) + ". Tell your supervisor.", "warn")} />
          : <MsgBox m={msg("Empty boxes go first in, first out. Nothing to scan here.", "ok")} />}
      </>
    );
  }

  stepTeam(t: Task, d: Draft): ReactNode {
    const T = this.T(), me = this.state.me!;
    const pick = (role: PeopleSheet["role"], multi: boolean) =>
      this.setState({ sheet: { type: "people", role, multi, sel: multi ? (d.team.helpers || []).slice() : [d.team[role as "owner"]].filter(Boolean) as string[], area: t.proc } });
    /* A filling names who does what at the machine: the refill, the cap and inner, and the helpers — three roles, no "in charge". */
    const fill = t.proc === "filling";
    const G: [PeopleSheet["role"], string, boolean, boolean, string?][] = fill
      ? [["owner", "Refill", false, true, "Who is doing the refill"], ["op", "Machine operator", false, true, "Who fixes the cap and the inner"], ["helpers", "Helper", true, false, "Add one or more"]]
      : [["owner", "In charge", false, true], ["op", t.proc === "dispatch" ? "Lead loader" : "Machine operator", false, true], ["helpers", "Helpers", true, false], ["ver", "Checked by (optional)", false, false]];
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        {G.map(([k, l, multi, req, hint]) => {
          const ids = k === "helpers" ? d.team.helpers : ([d.team[k as "owner"]].filter(Boolean) as string[]);
          return (
            <button key={k} onClick={() => pick(k, multi)} style={{ background: "#FFFFFF", border: "1px solid " + (req && !ids.length ? "#F6CFCF" : "#DDE1E8"), borderRadius: "18px", padding: "14px", textAlign: "left", cursor: "pointer", display: "block", width: "100%" }}>
              <span style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span>
                  <span style={{ display: "block", fontSize: "14px", fontWeight: 700, color: "#3D4453" }}>{l}</span>
                  {hint && <span style={{ display: "block", fontSize: "13px", color: "#6B7385", marginTop: "1px" }}>{hint}</span>}
                </span>
                <span style={{ fontSize: "15px", fontWeight: 700, color: "#5223E0" }}>{T.change}</span>
              </span>
              <span style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "10px" }}>
                {ids.map((p) => (
                  <span key={p} style={{ display: "flex", alignItems: "center", gap: "8px", background: "#F7F8FA", borderRadius: "28px", padding: "4px 14px 4px 4px" }}>
                    <span style={this.av(p, 36)}>{this.ini(p)}</span>
                    <span style={{ fontSize: "16px", fontWeight: 600 }}>{this.name(p)}</span>
                  </span>
                ))}
                {!ids.length && <span style={{ fontSize: "15px", fontWeight: 600, color: req ? "#B3261E" : "#6B7385", padding: "8px 0" }}>{req ? "Required — tap to choose" : k === "helpers" ? "No helpers — tap to add" : "Nobody — tap to add"}</span>}
              </span>
            </button>
          );
        })}
        <div style={{ fontSize: "13px", lineHeight: "19px", color: "#6B7385", padding: "0 4px" }}>{"Saved by " + me.n + ". The work counts once for the whole team."}</div>
      </div>
    );
  }

  stepReview(f: Flow): ReactNode {
    const rv = this.reviewVM(f);
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        <div style={{ ...card, padding: "14px", display: "flex", gap: "14px", alignItems: "center" }}>
          <span style={artWell(84, 16)}>{rv.art}</span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: "19px", lineHeight: "24px", fontWeight: 700 }}>{rv.name}</span>
            <span style={{ display: "block", ...mono, fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>{rv.code}</span>
          </span>
        </div>
        <div style={{ ...card, padding: "2px 16px" }}>
          {rv.rows.map((r, i) => (
            <div key={i} style={{ display: "flex", alignItems: "baseline", gap: "10px", padding: "12px 0", borderTop: "1px solid #F3F4F7" }}>
              <span style={{ flex: 1, fontSize: "15px", color: "#3D4453" }}>{r.l}</span>
              <span style={{ fontSize: "18px", fontWeight: 700, textAlign: "right" }}>{r.v}</span>
            </div>
          ))}
        </div>
        <div style={{ ...card, padding: "2px 16px" }}>
          {rv.team.map((r) => (
            <div key={r.l} style={{ display: "flex", alignItems: "baseline", gap: "10px", padding: "11px 0", borderTop: "1px solid #F3F4F7" }}>
              <span style={{ flex: 1, fontSize: "14px", color: "#6B7385" }}>{r.l}</span>
              <span style={{ fontSize: "16px", fontWeight: 600, textAlign: "right" }}>{r.v}</span>
            </div>
          ))}
        </div>
        {rv.warns.map((m, i) => <MsgBox key={i} m={m} />)}
        <div style={{ fontSize: "12px", lineHeight: "17px", color: "#9BA3B2", textAlign: "center" }}>{rv.key}</div>
      </div>
    );
  }

  /* The form steps — materials, output, base liquid, can size, count, pallets, boxes, order, load, checks. */
  stepForm(key: string, t: Task, d: Draft): ReactNode {
    const T = this.T(), db = this.db();
    const info: { l: string; v: string; style?: CSSProperties }[] = [];
    const lines: { art: ReactNode; title: string; qty: string; lots: string }[] = [];
    const tiles: { title: string; cols: number; items: { l: string; sub?: string; art: ReactNode; pick: () => void; style: CSSProperties }[] }[] = [];
    const lots: LotRow[] = [];
    const fields: QField[] = [];
    const checks: { l: string; sub?: string; mark: ReactNode; flip: () => void; box: CSSProperties; style: CSSProperties }[] = [];
    const msgs: Msg[] = [];
    let sub = "", bar: { l: string; v: string; fill: CSSProperties } | null = null, down = false;
    const infoCard = (l: string, v: string, warn?: boolean) => ({ l, v, style: { background: warn ? "#FDF6E7" : "#FFFFFF", border: "1px solid #DDE1E8", borderRadius: "14px", padding: "10px 12px" } });

    if (key === "materials") {
      sub = "Scan each drum. Then type how much you poured. If a drum runs out, add another drum for the rest.";
      (d.rm ?? []).forEach((r, i) => {
        const x = r.lot ? db.lots[r.lot] : undefined;
        const p = rmPlan(d, i);
        const nm = db.rm[r.item]?.n ?? r.item;
        const err = x && (r.qty ?? 0) > x.avail ? "Only " + nf(x.avail) + " L left in this drum. Pour it all, then add another drum for the rest." : "";
        const short = p.last && p.poured < p.need ? p.need - p.poured : 0;
        const over = p.last && p.poured > p.need ? p.poured - p.need : 0;
        lots.push({
          art: art("rm", db.rm[r.item]?.col, db.rm[r.item]?.code, 52), name: nm + (r.extra ? " · next drum" : ""),
          need: r.extra ? "Still needed: " + nf(p.rest) + " L of " + nf(p.need) + " L" : (d.ownRecipe ? "Your recipe: " : "Sheet: ") + nf(p.need) + " L",
          lot: r.lot, manual: r.manual,
          scan: () => this.openScan("rm", { item: r.item, idx: i }), qtyL: T.used, qtyV: r.qty ? nf(r.qty) + " L" : "Tap to enter", qtyDone: !!r.qty, done: !!(x && r.qty && !err), err,
          qtyOpen: () => this.rmKp(i),
          note: x && !r.qty && x.avail < p.rest ? "This drum has only " + nf(x.avail) + " L. Pour it all — then add another drum for the other " + nf(p.rest - x.avail) + " L." : short && r.qty ? nf(p.poured) + " of " + nf(p.need) + " L poured — " + nf(Math.round(short * 1000) / 1000) + " L still needed." : over ? nf(Math.round(over * 1000) / 1000) + " L more than the sheet. Type less." : "",
          add: p.last && r.lot && p.poured < p.need ? () => this.setD((z) => { z.rm = addRmDrum(z.rm!, i); }) : undefined,
          remove: r.extra ? () => this.setD((z) => { z.rm = removeRmDrum(z.rm!, i); }) : undefined,
        });
      });
      down = true;
    }
    if (key === "output") {
      const sf = db.sfg[t.item!];
      const { exp, dev, over } = mixDeviation(db, t, d);
      const inp = (d.rm ?? []).reduce((a, r) => a + (r.qty || 0), 0);
      fields.push(
        { l: "Number of batches", v: d.batches ?? null, unit: (d.batches ?? 1) > 1 ? "batches" : "batch", open: () => this.openKp({ l: "Number of batches", unit: "", v: d.batches, max: MIX_BATCH_MAX, decimals: true, set: (v) => this.setD((z) => { z.batches = clampBatches(v); }) }), step: true, minus: () => this.setD((z) => { z.batches = stepBatches(z.batches, -1); }), plus: () => this.setD((z) => { z.batches = stepBatches(z.batches, 1); }) },
        { l: "Litres made", v: d.out ?? null, unit: "L", open: () => this.openKp({ l: "How many litres of " + sf.short + " base were made?", unit: "L", v: d.out, max: Math.min(Math.round(exp * 1.2), Math.max(inp, 1)), maxL: inp && exp * 1.2 > inp ? "More than you poured (" + nf(inp) + " L). Check the tank again." : "Too much. Check the tank again.", quick: [{ l: nf(exp) + " L", v: exp }], set: (v) => this.setD((z) => { z.out = v; }) }), sub: "Read the tank gauge after mixing." },
      );
      info.push(infoCard("Expected", nf(exp) + " L"), infoCard("Materials poured", nf(inp) + " L"), infoCard("Difference", d.out ? (dev >= 0 ? "+" : "") + dev.toFixed(1) + "%" : "—", over), infoCard("Allowed", "±" + sf.tol + "%"));
      if (over) msgs.push(msg("This is more or less than normal. You can send it. Your supervisor will check it.", "warn"));
      else if (d.out) msgs.push(msg("This is normal.", "ok"));
      down = true;
    }
    if (key === "fglot") {
      const b = db.box[d.box!], k = db.sku[b.sku];
      const kept = !!d.fromLot && (d.fg ?? []).some((g) => g.lot === d.fromLot);
      sub = kept ? "You scanned this pallet to start the job. Add another pallet if it runs short." : "Scan each pallet of filled " + k.size + " cans you pack from. You can add more than one.";
      (d.fg ?? []).forEach((g, i) =>
        lots.push(
          g.lot === d.fromLot
            ? { art: art("can", k.col, k.tag, 52), name: "Pallet " + (i + 1), need: k.n + " " + k.size, lot: g.lot, manual: g.manual, scan: () => { this.setD((z) => { z.fg!.splice(i, 1); }); this.openScan("fg"); }, done: true, swapL: "Scan a different pallet" }
            : { art: art("can", k.col, k.tag, 52), name: "Pallet " + (i + 1), need: k.n + " " + k.size, lot: g.lot, manual: g.manual, scan: () => this.setD((z) => { z.fg!.splice(i, 1); }), done: true },
        ),
      );
      lots.push({ art: art("can", "#C2C8D2", "+", 52), name: (d.fg ?? []).length ? "Add another pallet" : "First pallet", need: "Filled " + k.size + " cans", lot: null, scan: () => this.openScan("fg"), scanL: T.scanLabel });
      const have = (d.fg ?? []).reduce((a, g) => a + (db.lots[g.lot]?.avail ?? 0), 0);
      if ((d.fg ?? []).length) info.push(infoCard("Cans scanned", nf(have)), infoCard("Enough for", nf(Math.floor(have / b.cpb)) + " boxes"));
    }
    if (key === "boxes") {
      const b = db.box[d.box!];
      const have = (d.fg ?? []).reduce((a, g) => a + (db.lots[g.lot]?.avail ?? 0), 0);
      const prior = t.carry || 0;
      const total = prior + (d.boxes || 0);
      const full = Math.floor(total / b.batch), rem = total % b.batch;
      info.push(infoCard("Cans per box", String(b.cpb)), infoCard("Box type", b.type), infoCard("Cans available", nf(have)), infoCard("Cans needed", nf((d.boxes || 0) * b.cpb)));
      fields.push({ l: "Boxes packed", v: d.boxes ?? null, unit: "boxes", open: () => this.openKp({ l: "How many full boxes did you pack?", unit: "boxes", v: d.boxes, max: Math.floor(have / b.cpb), maxL: "Not enough filled cans scanned for that many", quick: [{ l: "Target " + nf(t.target), v: t.target ?? 0 }], set: (v) => this.setD((z) => { z.boxes = v; }) }), sub: "Count only full, sealed boxes." });
      bar = { l: "Next batch", v: rem + " / " + b.batch + " boxes", fill: { height: "12px", width: Math.round((rem / b.batch) * 100) + "%", background: rem ? "#B77B08" : "#1D7A45", borderRadius: "6px" } };
      if (prior) msgs.push(msg(prior + " boxes were packed before. They are added first.", "info"));
      if (d.boxes) {
        if (full) msgs.push(msg(full + " full batch" + (full > 1 ? "es" : "") + " of " + b.batch + " boxes are ready to sell.", "ok"));
        if (rem) msgs.push(msg(rem + " boxes wait for the next batch. They can be sold when it has " + b.batch + ".", "warn"));
      }
      down = true;
    }
    if (key === "order") {
      const ord = db.orders[t.order!];
      if (ord) {
        info.push(infoCard("Customer", ord.cust), infoCard("Town", ord.city), infoCard("Truck", ord.vehicle), infoCard("Transporter", ord.trans));
        ord.lines.forEach((ln) => {
          const b = db.box[ln.sku], k = db.sku[b ? b.sku : ln.sku];
          lines.push({ art: b ? art("box", k?.col, b.cpb + "×" + k?.tag, 56) : art(k?.kind ?? "can", k?.col, k?.tag, 56), title: ln.label, qty: nf(ln.qty) + " " + ln.unit, lots: ln.alloc.length ? ln.alloc.map((a) => a[0] + " × " + a[1]).join("   ") : "Lot found by scanning on the lorry" });
        });
        if (ord.blocked) msgs.push(msg(ord.blocked, "warn"));
      }
      msgs.push(msg("Load only the items shown here.", "info"));
    }
    if (key === "load") {
      const ord = db.orders[t.order!];
      let need = 0, got = 0;
      ord?.lines.forEach((ln) => {
        need += ln.qty;
        ln.alloc.forEach((a) => {
          const v = d.loads?.[a[0]];
          got += v || 0;
          const b = db.box[ln.sku], k = db.sku[b ? b.sku : ln.sku];
          lots.push({
            art: b ? art("box", k?.col, b.cpb + "×" + k?.tag, 52) : art(k?.kind ?? "can", k?.col, k?.tag, 52), name: a[0], need: "Load " + a[1] + " " + ln.unit + " · " + ln.label.split(" · ")[0],
            lot: v !== undefined ? a[0] : null, scan: () => this.openScan("load"), qtyL: "Loaded", qtyV: v != null ? v + " " + ln.unit : "Tap to enter", qtyDone: v === a[1], done: v === a[1],
            err: v != null && v !== a[1] ? (v > a[1] ? "Too many — the order takes " + a[1] : "Short by " + (a[1] - v) + ". Load " + a[1] + " or tell the dispatch head.") : "",
            qtyOpen: () => this.openKp({ l: "How many did you load from " + a[0] + "?", unit: ln.unit, v, max: a[1], maxL: "This order takes " + a[1] + " from this lot", quick: [{ l: "All " + a[1], v: a[1] }], set: (q) => this.setD((z) => { z.loads = { ...(z.loads ?? {}), [a[0]]: q }; }) }),
          });
        });
        /* No lot given yet is not a wait: the label the loader scans is what
           gives the order its lot (the ERP's dispatch desk allocates it). */
        const left = ln.qty - ln.alloc.reduce((a, z) => a + z[1], 0);
        if (left > 0) {
          const b = db.box[ln.sku], k = db.sku[b ? b.sku : ln.sku];
          lots.push({
            art: b ? art("box", k?.col, b.cpb + "×" + k?.tag, 52) : art(k?.kind ?? "can", k?.col, k?.tag, 52), name: ln.label.split(" · ")[0],
            need: nf(left) + " " + ln.unit + " still to find. Scan the " + (b ? "box label" : "lot label") + " of what goes on the lorry.",
            lot: null, scan: () => this.openScan("load"), scanL: b ? "Scan a box" : "Scan the lot label",
          });
        }
      });
      bar = { l: "Loaded", v: got + " / " + need, fill: { height: "12px", width: Math.round((got / Math.max(1, need)) * 100) + "%", background: got === need ? "#1D7A45" : "#6835FB", borderRadius: "6px" } };
    }
    if (key === "checklist") {
      CHECK_ITEMS.forEach(([k, l]) => {
        const on = !!d.checks?.[k];
        checks.push({ l, mark: on ? ic("check", 20, "#FFFFFF") : null, flip: () => this.setD((z) => { z.checks = { ...(z.checks ?? {}), [k]: !z.checks?.[k] }; }), box: { width: "32px", height: "32px", borderRadius: "10px", flex: "none", border: on ? "none" : "2px solid #C2C8D2", background: on ? "#1D7A45" : "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "center" }, style: { display: "flex", alignItems: "center", gap: "14px", width: "100%", minHeight: "64px", padding: "12px 14px", borderRadius: "16px", border: "1px solid " + (on ? "#BFE3CD" : "#DDE1E8"), background: "#FFFFFF", cursor: "pointer" } });
      });
      checks.push({
        l: d.photo ? "Photo taken · " + d.photo : "Take a photo of the loaded truck", sub: "The photo is kept as proof.", mark: ic("camera", 20, d.photo ? "#FFFFFF" : "#5223E0"),
        flip: () => (d.photo ? this.setD((z) => { z.photo = null; z.photoId = null; }) : this.photoInput?.click()),
        box: { width: "32px", height: "32px", borderRadius: "10px", flex: "none", background: d.photo ? "#1D7A45" : "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center" },
        style: { display: "flex", alignItems: "center", gap: "14px", width: "100%", minHeight: "64px", padding: "12px 14px", borderRadius: "16px", border: "1px solid " + (d.photo ? "#BFE3CD" : "#DDD2FF"), background: "#FFFFFF", cursor: "pointer" },
      });
      msgs.push(msg("This only says the truck is loaded right. The office will send the order.", "info"));
    }

    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        {sub && <div style={{ fontSize: "15px", lineHeight: "22px", color: "#3D4453" }}>{sub}</div>}
        {info.length > 0 && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
            {info.map((f) => (
              <div key={f.l} style={f.style}>
                <div style={{ fontSize: "12px", color: "#6B7385" }}>{f.l}</div>
                <div style={{ fontSize: "18px", lineHeight: "23px", fontWeight: 700, marginTop: "2px" }}>{f.v}</div>
              </div>
            ))}
          </div>
        )}
        {lines.map((ln, i) => (
          <div key={i} style={{ ...card, padding: "14px", display: "flex", gap: "12px", alignItems: "center" }}>
            <span style={artWell(60, 14)}>{ln.art}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: "block", fontSize: "16px", fontWeight: 700, lineHeight: "21px" }}>{ln.title}</span>
              <span style={{ display: "block", fontSize: "20px", fontWeight: 700, marginTop: "2px" }}>{ln.qty}</span>
              <span style={{ display: "block", ...mono, fontSize: "12px", color: "#6B7385", marginTop: "2px" }}>{ln.lots}</span>
            </span>
          </div>
        ))}
        {tiles.map((tg) => (
          <div key={tg.title}>
            <div style={{ fontSize: "15px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>{tg.title}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(" + tg.cols + ",minmax(0,1fr))", gap: "8px" }}>
              {tg.items.map((it) => (
                <button key={it.l} onClick={it.pick} style={it.style}>
                  {it.art && <span style={{ display: "flex", justifyContent: "center" }}>{it.art}</span>}
                  <span style={{ display: "block", fontSize: "15px", fontWeight: 700, marginTop: it.art ? "4px" : 0 }}>{it.l}</span>
                  {it.sub && <span style={{ display: "block", fontSize: "12px", color: "#6B7385" }}>{it.sub}</span>}
                </button>
              ))}
            </div>
          </div>
        ))}
        {lots.map((r, i) => this.lotRowEl(r, i))}
        {fields.map((f) => this.fieldEl(f))}
        {bar && (
          <div style={{ ...card, padding: "14px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "15px" }}>
              <span style={{ color: "#3D4453", fontWeight: 600 }}>{bar.l}</span>
              <span style={{ fontWeight: 700 }}>{bar.v}</span>
            </div>
            <div style={{ height: "12px", borderRadius: "6px", background: "#EDEFF3", marginTop: "10px", overflow: "hidden" }}><div style={bar.fill} /></div>
          </div>
        )}
        {checks.map((c, i) => (
          <button key={i} onClick={c.flip} style={c.style}>
            <span style={c.box}>{c.mark}</span>
            <span style={{ flex: 1, textAlign: "left" }}>
              <span style={{ display: "block", fontSize: "16px", fontWeight: 600, lineHeight: "21px" }}>{c.l}</span>
              {c.sub && <span style={{ display: "block", fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>{c.sub}</span>}
            </span>
          </button>
        ))}
        {down && this.downEl(d)}
        {msgs.map((m, i) => <MsgBox key={i} m={m} />)}
      </div>
    );
  }

  lotRowEl(o: LotRow, i: number): ReactNode {
    const T = this.T(), db = this.db();
    const x = o.lot ? db.lots[o.lot] : undefined;
    const scanned = !!o.lot;
    return (
      <div key={i} style={{ background: "#FFFFFF", border: "1px solid " + (o.err ? "#F6CFCF" : o.done ? "#BFE3CD" : "#DDE1E8"), borderRadius: "18px", padding: "14px" }}>
        <div style={{ display: "flex", gap: "12px", alignItems: "center" }}>
          <span style={artWell(58, 14)}>{o.art}</span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: "17px", lineHeight: "22px", fontWeight: 700 }}>{o.name}</span>
            <span style={{ display: "block", fontSize: "14px", color: "#6B7385", marginTop: "1px" }}>{o.need}</span>
          </span>
          {o.done && <span style={{ width: "34px", height: "34px", borderRadius: "50%", background: "#1D7A45", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic("check", 18, "#FFFFFF")}</span>}
        </div>
        {!scanned && <button onClick={o.scan} style={{ marginTop: "12px", width: "100%", height: "56px", border: "none", borderRadius: "14px", background: "#6835FB", color: "#FFFFFF", fontSize: "17px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: "pointer" }}>{ic("qr", 22)}{o.scanL || T.scanLabel}</button>}
        {scanned && (
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "12px", background: "#F7F8FA", borderRadius: "12px", padding: "8px 6px 8px 12px" }}>
              <span style={{ ...mono, fontSize: "14px", fontWeight: 600 }}>{o.lot}</span>
              {o.manual && <span style={{ fontSize: "11px", fontWeight: 700, color: "#8A5C05", background: "#FDF6E7", borderRadius: "8px", padding: "2px 6px" }}>By photo</span>}
              <span style={{ flex: 1, fontSize: "13px", color: "#6B7385", textAlign: "right" }}>{x ? nf(x.avail) + " " + lotUnit(db, x) + " left" : ""}</span>
              {o.swapL ? <span style={{ fontSize: "12px", fontWeight: 700, color: "#1D7A45", background: "#E9F5EE", borderRadius: "9px", padding: "2px 8px" }}>{"✓ Scanned"}</span> : <button onClick={o.scan} style={{ height: "36px", border: "none", background: "transparent", color: "#5223E0", fontSize: "14px", fontWeight: 700, cursor: "pointer", padding: "0 8px" }}>{T.change}</button>}
            </div>
            {o.swapL && <button onClick={o.scan} style={{ ...btn("s", 48), width: "100%", marginTop: "10px" }}>{o.swapL}</button>}
            {o.qtyOpen && (
              <button onClick={o.qtyOpen} style={{ width: "100%", marginTop: "10px", minHeight: "68px", borderRadius: "14px", border: "2px solid " + (o.err ? "#B3261E" : o.qtyDone ? "#C2C8D2" : "#6835FB"), background: o.qtyDone ? "#FFFFFF" : "#F7F4FF", display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 16px", cursor: "pointer" }}>
                <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{o.qtyL}</span>
                <span style={{ fontSize: "28px", fontWeight: 700, color: "#1A1E28" }}>{o.qtyV}</span>
              </button>
            )}
          </div>
        )}
        {o.err && <div style={{ marginTop: "10px", fontSize: "15px", lineHeight: "21px", fontWeight: 700, color: "#B3261E" }}>{o.err}</div>}
        {o.note && !o.err && <div style={{ marginTop: "10px", fontSize: "14px", lineHeight: "20px", fontWeight: 600, color: "#8A5C05", background: "#FDF6E7", borderRadius: "12px", padding: "8px 12px" }}>{o.note}</div>}
        {(o.add || o.remove) && (
          <div style={{ display: "flex", gap: "8px", marginTop: "10px" }}>
            {o.add && <button onClick={o.add} style={{ flex: 1, height: "52px", borderRadius: "14px", border: "2px solid #6835FB", background: "#F7F4FF", color: "#5223E0", fontSize: "16px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: "pointer" }}>{ic("plus", 20)}Add another drum</button>}
            {o.remove && <button onClick={o.remove} style={{ flex: o.add ? "none" : 1, height: "52px", padding: "0 16px", borderRadius: "14px", border: "1.5px solid #C2C8D2", background: "#FFFFFF", color: "#B3261E", fontSize: "15px", fontWeight: 700, cursor: "pointer" }}>Remove this drum</button>}
          </div>
        )}
      </div>
    );
  }

  fieldEl(f: QField): ReactNode {
    const has = f.v != null && f.v !== 0 ? true : f.v === 0 && f.l === "Bad / damaged";
    const sq = (onClick: (() => void) | undefined, icn: string, label: string) => (
      <button onClick={onClick} aria-label={label} style={{ width: "60px", borderRadius: "14px", border: "1.5px solid #C2C8D2", background: "#FFFFFF", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic(icn, 24)}</button>
    );
    return (
      <div key={f.l} style={{ ...card, padding: "14px" }}>
        <div style={{ fontSize: "16px", fontWeight: 700, color: "#3D4453" }}>{f.l}</div>
        <div style={{ display: "flex", alignItems: "stretch", gap: "10px", marginTop: "10px" }}>
          {f.step && sq(f.minus, "minus", "Less")}
          <button onClick={f.open} style={{ flex: 1, minHeight: "72px", borderRadius: "14px", border: "2px solid " + (f.err ? "#B3261E" : has ? "#C2C8D2" : "#6835FB"), background: has ? "#FFFFFF" : "#F7F4FF", display: "flex", alignItems: "baseline", justifyContent: "center", padding: "14px 8px", cursor: "pointer" }}>
            <span style={{ fontSize: "34px", fontWeight: 700, color: "#1A1E28" }}>{f.v == null ? "—" : nf(f.v)}</span>
            <span style={{ fontSize: "16px", color: "#6B7385", marginLeft: "6px" }}>{f.unit}</span>
          </button>
          {f.step && sq(f.plus, "plus", "More")}
        </div>
        {f.sub && <div style={{ fontSize: "14px", color: "#6B7385", marginTop: "8px" }}>{f.sub}</div>}
        {f.err && <div style={{ fontSize: "15px", lineHeight: "21px", color: "#B3261E", marginTop: "8px", fontWeight: 700 }}>{f.err}</div>}
      </div>
    );
  }

  downEl(d: Draft): ReactNode {
    const T = this.T();
    return (
      <div style={{ ...card, padding: "14px" }}>
        <div style={{ fontSize: "16px", fontWeight: 700, color: "#3D4453" }}>{T.stopped}</div>
        <div style={{ display: "flex", gap: "10px", marginTop: "10px" }}>
          <button onClick={() => this.setD((z) => { z.down = false; z.downR = null; z.downMin = null; })} style={{ ...btn(d.down === false ? "p" : "s", 54), flex: 1 }}>{T.noStop}</button>
          <button onClick={() => this.setD((z) => { z.down = true; })} style={{ ...btn(d.down ? "d" : "s", 54), flex: 1 }}>Yes, it stopped</button>
        </div>
        {d.down && (
          <div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: "8px", marginTop: "12px" }}>
              {DOWN.map(([l, icn]) => (
                <button key={l} onClick={() => this.setD((z) => { z.downR = l; })} style={{ height: "78px", borderRadius: "14px", border: d.downR === l ? "2px solid #B3261E" : "1px solid #DDE1E8", background: d.downR === l ? "#FCECEC" : "#FFFFFF", color: d.downR === l ? "#B3261E" : "#3D4453", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "6px", cursor: "pointer", padding: "4px" }}>
                  {ic(icn, 24)}<span style={{ fontSize: "13px", fontWeight: 700, lineHeight: "16px" }}>{l}</span>
                </button>
              ))}
            </div>
            <button onClick={() => this.openKp({ l: "How many minutes did it stop?", unit: T.minutes, v: d.downMin, max: 480, maxL: "More than one shift — ask the supervisor", quick: [{ l: "15", v: 15 }, { l: "30", v: 30 }, { l: "60", v: 60 }], set: (v) => this.setD((z) => { z.downMin = v; }) })} style={{ width: "100%", marginTop: "10px", height: "60px", borderRadius: "14px", border: "1.5px solid " + (d.downMin ? "#C2C8D2" : "#B77B08"), background: "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 16px", cursor: "pointer" }}>
              <span style={{ fontSize: "15px", color: "#3D4453", fontWeight: 600 }}>How long</span>
              <span style={{ fontSize: "24px", fontWeight: 700 }}>{d.downMin ? d.downMin + " " + T.minutes : "Tap to enter"}</span>
            </button>
          </div>
        )}
      </div>
    );
  }

  /* ---------------------------------------------------------------- result */

  renderResult(): ReactNode {
    const st = this.state, T = this.T(), r = st.result!;
    /* "failed" is amber, not red: it is never an error the worker is stuck
       with — it is one thing to check, with a way to finish either way. */
    const C2: Record<string, [string, string, string, string]> = { done: ["#E9F5EE", "#1D7A45", "check", T.completed], pending: ["#FDF6E7", "#8A5C05", "clock", T.pending], retry: ["#FDF6E7", "#8A5C05", "clock", T.pending], held: ["#FDF6E7", "#8A5C05", "people", "Sent to your supervisor"], failed: ["#FDF6E7", "#8A5C05", "alert", T.failed], sending: ["#F1ECFF", "#5223E0", "sync", T.sending] };
    const c = C2[r.kind];
    const next = () => this.setState({ result: null, flow: null });
    const home = { l: T.nextTask, run: next, style: btn("p", 60), icon: null as ReactNode };
    let text = "", title = c[3], rows: { l: string; v: string }[] = [], label: { code: string; name: string; meta: string } | null = null;
    type Act = { l: string; run: () => void; style: CSSProperties; icon: ReactNode };
    let acts: Act[] = [];
    if (r.kind === "sending") text = "Please wait. Do not close the app.";
    if (r.kind === "done") {
      text = r.msg + (r.replay ? " (It was already saved — nothing was sent twice.)" : "");
      rows = r.rows.map((q) => ({ l: q[0], v: q[1] }));
      label = r.label;
      const fl = st.flow;
      const again = fl && fl.task.proc === "filling" && fl.d.fromLot ? fl.d.fromLot : null;
      const again2 = fl && fl.task.proc === "packing" && fl.d.fromLot ? fl.d.fromLot : null;
      const more: Act[] = again && fillFromLot(st.me!, this.db(), again)?.ok
        ? [{ l: "Fill more from " + again, run: () => this.setState({ result: null, flow: null }, () => this.openFill(again)), style: btn("s", 56), icon: null }]
        : again2 && packFromLot(st.me!, this.db(), again2)?.ok
          ? [{ l: "Pack more from " + again2, run: () => this.setState({ result: null, flow: null }, () => this.openPack(again2)), style: btn("s", 56), icon: null }]
          : [];
      acts = ([] as Act[]).concat([home], more, [{ l: T.listen, run: () => this.speak(T.completed + ". " + r.msg), style: { ...btn("s", 48), border: "none", color: "#5223E0" }, icon: ic("speaker", 20) }]);
    }
    if (r.kind === "held") {
      text = r.text;
      title = r.title;
      rows = [{ l: "Job", v: r.task }, { l: "ID", v: r.key }];
      acts = [home, { l: T.listen, run: () => this.speak(r.title + ". " + r.text), style: { ...btn("s", 48), border: "none", color: "#5223E0" }, icon: ic("speaker", 20) }];
    }
    if (r.kind === "pending" || r.kind === "retry") {
      text = "Saved on this phone only. It will send by itself when the network comes back.";
      rows = [{ l: "Job", v: r.kind === "pending" ? r.task : st.flow?.task.id ?? "—" }, { l: "ID", v: r.key }];
      acts = [{ l: "See waiting jobs", run: () => this.setState({ result: null, route: "sync" }), style: btn("s", 56), icon: ic("sync", 22) }, home];
    }
    if (r.kind === "failed") {
      text = r.text;
      title = r.title;
      text = r.text.replace("Nothing was saved.", "Nothing is lost.") + " Fix it now, or send it to your supervisor.";
      rows = [{ l: "What to do", v: r.fix }];
      const f = st.flow;
      acts = [
        r.step && f
          ? { l: T.fixIt, run: () => this.setState({ result: null, flow: { ...f, step: Math.max(0, stepsOf(f.task).indexOf(r.step!)) } }), style: btn("p", 60), icon: null }
          : f
            ? { l: T.retry, run: () => void this.submit(), style: btn("p", 60), icon: ic("sync", 22, "#FFFFFF") }
            : home,
        /* The way to finish without fixing anything: the work is received,
           kept as it is, and the Production Head decides. */
        ...(f ? [{ l: "Send to supervisor", run: () => void this.submit(true), style: btn("s", 56), icon: ic("people", 22) } as Act] : []),
        { l: T.listen, run: () => this.speak(r.title + ". " + r.fix), style: { ...btn("s", 48), border: "none", color: "#5223E0" }, icon: ic("speaker", 20) },
      ];
    }
    return (
      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", background: "#FFFFFF" }}>
        <div className="fx-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "28px 20px 12px 20px", display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", gap: "10px" }}>
          <span style={{ width: "112px", height: "112px", borderRadius: "50%", background: c[0], display: "flex", alignItems: "center", justifyContent: "center", flex: "none", animation: r.kind === "sending" ? "fx-spin 1.2s linear infinite" : "none" }}>{ic(c[2], 56, c[1])}</span>
          <div style={{ fontSize: "28px", lineHeight: "34px", fontWeight: 700, color: c[1] }}>{title}</div>
          <div style={{ fontSize: "17px", lineHeight: "25px", color: "#3D4453", maxWidth: "320px" }}>{text}</div>
          {rows.length > 0 && (
            <div style={{ width: "100%", background: "#F7F8FA", borderRadius: "18px", padding: "2px 16px", marginTop: "6px", textAlign: "left" }}>
              {rows.map((q) => (
                <div key={q.l} style={{ display: "flex", alignItems: "baseline", gap: "10px", padding: "11px 0", borderTop: "1px solid #EDEFF3" }}>
                  <span style={{ flex: 1, fontSize: "15px", color: "#3D4453" }}>{q.l}</span>
                  <span style={{ fontSize: "17px", fontWeight: 700, textAlign: "right" }}>{q.v}</span>
                </div>
              ))}
            </div>
          )}
          {label && (
            <div style={{ width: "100%", border: "2px dashed #C2C8D2", borderRadius: "18px", padding: "14px", display: "flex", gap: "14px", alignItems: "center", textAlign: "left", marginTop: "4px" }}>
              <span style={{ padding: "6px", background: "#FFFFFF", border: "1px solid #DDE1E8", borderRadius: "8px", flex: "none" }}>{qr(label.code, 88)}</span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "block", fontSize: "11px", fontWeight: 700, letterSpacing: "0.06em", color: "#6B7385" }}>MAHEK ONE · LOT LABEL</span>
                <span style={{ display: "block", ...mono, fontSize: "15px", fontWeight: 600, marginTop: "4px" }}>{label.code}</span>
                <span style={{ display: "block", fontSize: "14px", marginTop: "2px" }}>{label.name}</span>
                <span style={{ display: "block", fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>{label.meta}</span>
              </span>
            </div>
          )}
        </div>
        <div style={{ flex: "none", padding: "12px 20px 18px 20px", display: "flex", flexDirection: "column", gap: "10px" }}>
          {acts.map((a) => <button key={a.l} onClick={a.run} style={a.style}>{a.icon}{a.l}</button>)}
        </div>
      </div>
    );
  }

  /* ---------------------------------------------------------------- sync + help */

  renderSync(): ReactNode {
    const st = this.state, T = this.T(), db = this.db();
    const q = st.queue;
    const pend = q.filter((x) => x.status === "pending");
    const n = st.net;
    const c: [string, string, string, string, string] = pend.length
      ? n === "offline" ? ["#FDF6E7", "#8A5C05", "wifioff", pend.length + " " + T.waitingSend, "No network. They will send by themselves when the network comes back."] : ["#F1ECFF", "#3D14A8", "sync", "Sending now", "The network is back."]
      : n === "offline" ? ["#F7F8FA", "#3D4453", "wifioff", T.offline, "You can keep working. New jobs will wait here until the network comes back."] : ["#E9F5EE", "#1D7A45", "check", T.allSaved, n === "weak" ? "The network is weak. Sending may take longer." : "Connected."];
    return (
      <div className="fx-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "12px" }}>
        <div style={{ display: "flex", gap: "14px", alignItems: "center", padding: "16px", borderRadius: "18px", background: c[0], color: c[1] }}>
          <span style={{ width: "56px", height: "56px", borderRadius: "50%", background: "rgba(255,255,255,0.7)", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic(c[2], 30, c[1])}</span>
          <span style={{ flex: 1 }}>
            <span style={{ display: "block", fontSize: "20px", fontWeight: 700 }}>{c[3]}</span>
            <span style={{ display: "block", fontSize: "15px", lineHeight: "21px", marginTop: "2px" }}>{c[4]}</span>
          </span>
        </div>
        {!q.length && <div style={{ fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center", padding: "6px 0" }}>Nothing is waiting to send.</div>}
        {q.slice().reverse().map((x) => {
          const t = x.flow.task;
          const badge = x.status === "done" ? ["#E9F5EE", "#1D7A45", T.completed] : x.status === "held" ? ["#FDF6E7", "#8A5C05", "With supervisor"] : x.status === "failed" ? ["#FDF6E7", "#8A5C05", "Check it"] : ["#FDF6E7", "#8A5C05", T.pending];
          /* How long it has waited, said plainly: past two days it goes to the supervisor rather than straight in. */
          const ageH = x.savedIso ? (Date.now() - Date.parse(x.savedIso)) / 3_600_000 : 0;
          const ageL = x.status === "pending" && ageH >= 1 ? " · waiting " + (ageH >= 24 ? Math.floor(ageH / 24) + " d " + Math.floor(ageH % 24) + " h" : Math.floor(ageH) + " h") + (ageH > OFFLINE_HOURS ? " — your supervisor will check it" : "") : "";
          return (
            <button key={x.key} onClick={() => x.status === "failed" && x.result && this.setState({ flow: x.flow, result: x.result, queue: st.queue.filter((z) => z.key !== x.key) })} style={{ ...card, padding: "14px", display: "flex", gap: "12px", alignItems: "center", width: "100%", textAlign: "left", cursor: x.status === "failed" ? "pointer" : "default" }}>
              <span style={artWell(56, 14)}>{this.taskArt(t, 48)}</span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "block", fontSize: "16px", fontWeight: 700 }}>{taskName(db, t)}</span>
                <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{t.id + " · saved on phone " + clock12(x.at) + ageL + (x.doneAt ? " · sent " + clock12(x.doneAt) : "") + " · " + x.key}</span>
              </span>
              <Pill l={badge[2]} bg={badge[0]} fg={badge[1]} />
            </button>
          );
        })}
        {pend.length > 0 && <button onClick={() => (st.net === "offline" ? this.toast("Still no network. They will send by themselves.") : void this.flushQueue())} style={btn("p", 56)}>{ic("sync", 22, "#FFFFFF")}{T.retry}</button>}
        <div style={{ fontSize: "14px", lineHeight: "20px", color: "#6B7385", padding: "0 4px" }}>Work waiting here is not saved yet. It will send by itself. It is sent only once, even if you tap many times.</div>
      </div>
    );
  }

  /* ================================================================ More and Settings
   * The name used to open one long sheet that mixed the day's work with the
   * phone's settings. WORK is the More tab — what somebody does on the floor
   * besides their tasks. SETTINGS is its own page — who they are, the
   * language, the PIN, help and signing out — opened from the bottom bar or
   * by tapping their name.
   * ------------------------------------------------------------------------- */

  menuRow(l: string, s: string, icn: string, run: () => void, tone?: "danger", badge?: number): ReactNode {
    const red = tone === "danger";
    return (
      <button key={l} onClick={run} style={{ display: "flex", alignItems: "center", gap: "14px", width: "100%", minHeight: "68px", padding: "12px 14px", borderRadius: "16px", border: "1px solid " + (red ? "#F6CFCF" : "#DDE1E8"), background: "#FFFFFF", cursor: "pointer" }}>
        <span style={{ width: "44px", height: "44px", borderRadius: "12px", background: red ? "#FCECEC" : "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic(icn, 22, red ? "#B3261E" : "#5223E0")}</span>
        <span style={{ flex: 1, minWidth: 0, textAlign: "left" }}>
          <span style={{ display: "block", fontSize: "17px", lineHeight: "22px", fontWeight: 700, color: red ? "#B3261E" : "#1A1E28" }}>{l}</span>
          {!!s && <span style={{ display: "block", fontSize: "14px", lineHeight: "19px", color: "#6B7385", marginTop: "2px" }}>{s}</span>}
        </span>
        {!!badge && <span style={{ minWidth: "26px", height: "26px", padding: "0 8px", borderRadius: "13px", background: "#FDF6E7", color: "#8A5C05", fontSize: "13px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{String(badge)}</span>}
        <span style={{ display: "flex", flex: "none" }}>{ic("chev", 22, "#9BA3B2")}</span>
      </button>
    );
  }

  pageHead(title: string, sub?: string, back?: () => void): ReactNode {
    const T = this.T();
    return (
      <div style={{ display: "flex", alignItems: "center", gap: "12px", minHeight: "48px" }}>
        {back && <button onClick={back} aria-label={T.back} style={{ width: "44px", height: "44px", borderRadius: "22px", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "none" }}>{ic("back", 22, "#5223E0")}</button>}
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: "block", fontSize: "24px", lineHeight: "30px", fontWeight: 700 }}>{title}</span>
          {!!sub && <span style={{ display: "block", fontSize: "14px", lineHeight: "19px", color: "#6B7385", marginTop: "2px" }}>{sub}</span>}
        </span>
      </div>
    );
  }

  sectionLabel(l: string): ReactNode {
    return <div style={{ fontSize: "13px", lineHeight: "18px", fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "#6B7385", marginTop: "6px" }}>{l}</div>;
  }

  /* ---------------------------------------------------------------- my history */

  async openHistory(day: string | null = null) {
    this.setState({ route: "history", hist: { day, loading: true, err: null, got: this.state.hist?.got ?? null, tab: this.state.hist?.tab } });
    try {
      const r = await call("history", day);
      if (this.state.route !== "history") return;
      const tab = this.state.hist?.tab;
      this.setState({ hist: r.ok ? { day: r.day, loading: false, err: null, got: r, tab } : { day, loading: false, err: r.error, got: this.state.hist?.got ?? null, tab } });
    } catch {
      this.setState({ hist: { day, loading: false, err: "No network. Your history needs the network — check the Wi-Fi and try again.", got: this.state.hist?.got ?? null, tab: this.state.hist?.tab } });
    }
  }

  renderHistory(): ReactNode {
    const st = this.state, T = this.T(), h = st.hist;
    const got = h?.got && h.got.ok ? h.got : null;
    const today = got?.today ?? null;
    const day = got?.day ?? h?.day ?? today;
    const pendN = st.queue.filter((q) => q.status === "pending").length;
    const ICON: Record<HistoryKind, string> = { in: "badge", job: "check", work: "list", load: "truck", stock: "chart", buy: "cart", problem: "alert" };
    const items = got?.items ?? [];
    const count = (k: HistoryKind) => items.filter((i) => i.kind === k).length;
    /* An older server sends only the lines, and they are listed as they always were. */
    const work = got?.work ?? null;
    const tab: HistoryTab = h?.tab ?? (work ? firstTab(work) : "mixing");
    const made = work && h?.open?.startsWith("m:") ? work.made.find((m) => "m:" + m.id === h.open) : undefined;
    const order = work && h?.open?.startsWith("o:") ? work.orders.find((o) => "o:" + o.order === h.open) : undefined;
    if (made || order) return this.renderHistoryCard(made, order);
    const sums = work ? [] : ([["job", "job sent", "jobs sent"], ["load", "loaded or unloaded", "loaded or unloaded"], ["stock", "count", "counts"], ["buy", "requirement", "requirements"], ["problem", "problem reported", "problems reported"]] as const)
      .map(([k, one, many]) => [count(k), one, many] as const).filter(([n]) => n > 0).map(([n, one, many]) => n + " " + (n === 1 ? one : many));
    const oldest = today ? addDays(today, -HISTORY_DAYS) : null;
    const canBack = !!day && !!oldest && day > oldest && !h?.loading;
    const canFwd = !!day && !!today && day < today && !h?.loading;
    const words = (d: string) => (d === today ? T.today : today && d === addDays(today, -1) ? "Yesterday" : dayLine(new Date(d + "T12:00:00Z")));
    const step = (n: number) => day && void this.openHistory(addDays(day, n));
    const [totalLabel, total] = work ? tabTotal(work, tab) : ["", ""];
    const time = (iso: string) => clock12(hhmm(new Date(iso)));
    const setHist = (p: { tab?: HistoryTab; open?: string }) => h && this.setState({ hist: { ...h, ...p } });
    const empty = (text: string) => <div style={{ ...card, padding: "20px", fontSize: "15px", color: "#6B7385", textAlign: "center" }}>{text}</div>;
    const press: CSSProperties = { ...card, cursor: "pointer", color: "#1A1E28", font: "inherit" };
    const line = (it: HistoryItem, i: number) => (
      <div key={it.at + i} style={{ ...card, padding: "12px 14px", display: "flex", alignItems: "flex-start", gap: "12px", opacity: h?.loading ? 0.5 : 1 }}>
        <span style={{ width: "40px", height: "40px", borderRadius: "12px", background: it.kind === "problem" ? "#FCECEC" : "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic(ICON[it.kind], 20, it.kind === "problem" ? "#B3261E" : "#5223E0")}</span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: "block", fontSize: "13px", lineHeight: "18px", fontWeight: 700, color: "#6B7385" }}>{time(it.at)}</span>
          <span style={{ display: "block", fontSize: "16px", lineHeight: "22px", color: "#1A1E28", marginTop: "2px" }}>{clockText(it.text)}</span>
        </span>
      </div>
    );
    const round = { width: "48px", height: "48px", borderRadius: "24px", border: "none", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" as const };
    return (
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 16px 24px 16px", display: "flex", flexDirection: "column", gap: "10px" }}>
        {this.pageHead("My history", "Everything you did in the app", () => this.setState({ route: "more", hist: null }))}
        <div style={{ ...card, padding: "8px", display: "flex", alignItems: "center", gap: "8px" }}>
          <button onClick={() => canBack && step(-1)} aria-label="Day before" style={{ ...round, background: canBack ? "#F1ECFF" : "#F3F4F6", cursor: canBack ? "pointer" : "default" }}>{ic("back", 22, canBack ? "#5223E0" : "#C2C8D2")}</button>
          <span style={{ flex: 1, minWidth: 0, textAlign: "center" }}>
            <span style={{ display: "block", fontSize: "19px", lineHeight: "24px", fontWeight: 700 }}>{day ? words(day) : T.today}</span>
            {!!day && day !== today && <span style={{ display: "block", fontSize: "13px", lineHeight: "18px", color: "#6B7385" }}>{dayLine(new Date(day + "T12:00:00Z"))}</span>}
          </span>
          <button onClick={() => canFwd && step(1)} aria-label="Next day" style={{ ...round, background: canFwd ? "#F1ECFF" : "#F3F4F6", cursor: canFwd ? "pointer" : "default" }}>{ic("chev", 22, canFwd ? "#5223E0" : "#C2C8D2")}</button>
        </div>
        {!!day && !!today && day !== today && <button onClick={() => void this.openHistory(null)} style={{ alignSelf: "center", height: "40px", border: "none", background: "transparent", color: "#5223E0", fontSize: "15px", fontWeight: 700, cursor: "pointer" }}>Back to today</button>}
        {day === today && pendN > 0 && (
          <button onClick={() => this.setState({ route: "sync" })} style={{ ...card, padding: "12px 14px", display: "flex", alignItems: "center", gap: "10px", background: "#FFF8E6", border: "1px solid #F3D9A4", textAlign: "left", cursor: "pointer", width: "100%" }}>
            {ic("sync", 22, "#8A5A00")}
            <span style={{ flex: 1, fontSize: "15px", lineHeight: "21px", fontWeight: 600, color: "#6B4500" }}>{pendN + (pendN === 1 ? " job is" : " jobs are") + " still on this phone. They show here once sent."}</span>
          </button>
        )}
        {h?.err && <div style={{ fontSize: "15px", lineHeight: "21px", fontWeight: 600, color: "#B3261E" }}>{h.err}</div>}
        {h?.loading && !items.length && <div style={{ ...card, padding: "20px", fontSize: "15px", color: "#6B7385", textAlign: "center" }}>Loading…</div>}
        {got && !h?.loading && !items.length && <div style={{ ...card, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>{day === today ? "Nothing yet today." : "You did nothing in the app on this day."}</div>}
        {!!sums.length && <div style={{ fontSize: "15px", lineHeight: "21px", fontWeight: 600, color: "#3D14A8", padding: "2px 4px" }}>{sums.join(" · ")}</div>}
        {!work && items.map(line)}
        {!!work && !!items.length && (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px", opacity: h?.loading ? 0.5 : 1 }}>
            <div role="tablist" style={{ display: "flex", gap: "6px" }}>
              {HISTORY_TABS.map(([t, l]) => {
                const on = t === tab;
                const fill = t === "transport" ? "#2B5CBF" : "#5223E0";
                return (
                  <button key={t} role="tab" aria-selected={on} onClick={() => setHist({ tab: t })} style={{ flex: 1, minWidth: 0, minHeight: "52px", borderRadius: "14px", border: "1px solid " + (on ? fill : "#DDE1E8"), background: on ? fill : "#FFFFFF", color: on ? "#FFFFFF" : "#3D4453", fontSize: "13px", fontWeight: 700, cursor: "pointer", padding: "4px 2px" }}>
                    <span style={{ display: "block" }}>{l}</span>
                    <span style={{ display: "block", fontSize: "12px", opacity: 0.85 }}>{tabCount(work, t)}</span>
                  </button>
                );
              })}
            </div>
            <div style={{ ...card, padding: "14px 16px", textAlign: "center" }}>
              <span style={{ display: "block", fontSize: "13px", lineHeight: "18px", fontWeight: 700, color: "#6B7385" }}>{totalLabel + (day === today ? " today" : "")}</span>
              <span style={{ display: "block", fontSize: "30px", lineHeight: "36px", fontWeight: 700, color: tab === "transport" ? "#2B5CBF" : "#5223E0" }}>{total}</span>
            </div>
            {tab === "transport" ? (
              boxesLoaded(work) ? work.orders.map((o) => (
                <button key={o.order} onClick={() => setHist({ open: "o:" + o.order })} style={{ ...press, padding: "14px", display: "flex", alignItems: "center", gap: "12px", textAlign: "left", width: "100%" }}>
                  <span style={{ width: "48px", height: "48px", borderRadius: "14px", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic("truck", 24, "#2B5CBF")}</span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: "block", fontSize: "16px", lineHeight: "22px", fontWeight: 700 }}>{o.transporter ?? "No transporter named"}</span>
                    <span style={{ display: "block", fontSize: "13px", lineHeight: "18px", color: "#6B7385" }}>{(o.city ? o.city + " · " : "") + "Order " + o.order}</span>
                    <span style={{ display: "block", fontSize: "13px", lineHeight: "18px", color: "#6B7385" }}>{time(o.from) === time(o.at) ? time(o.at) : time(o.from) + " – " + time(o.at)}</span>
                  </span>
                  <span style={{ fontSize: "18px", fontWeight: 700, color: "#2B5CBF", flex: "none" }}>{o.boxes.length + (o.boxes.length === 1 ? " box" : " boxes")}</span>
                </button>
              )) : empty(EMPTY_TAB.transport)
            ) : madeOn(work, tab).length ? (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "10px" }}>
                {madeOn(work, tab).map((m) => (
                  <button key={m.id} onClick={() => setHist({ open: "m:" + m.id })} style={{ ...press, padding: "14px 10px", display: "flex", flexDirection: "column", alignItems: "center", gap: "4px", textAlign: "center", overflowWrap: "anywhere" }}>
                    {art(m.proc === "mixing" ? "drum" : m.proc === "filling" ? "can" : "box", "#6835FB", "", 56)}
                    <span style={{ fontSize: "15px", lineHeight: "20px", fontWeight: 700 }}>{m.name}</span>
                    <span style={{ fontSize: "22px", lineHeight: "28px", fontWeight: 700, color: "#5223E0" }}>{nf(m.qty) + " " + m.unit}</span>
                    {!!m.lot && <span style={{ fontSize: "13px", lineHeight: "18px", color: "#6B7385" }}>{"Lot " + m.lot}</span>}
                    {!!m.status && <span style={{ fontSize: "13px", lineHeight: "18px", fontWeight: 700, color: m.status === "Approved" ? "#1D7A45" : m.status === "Rejected" ? "#B3261E" : "#8A5C05" }}>{m.status === "Approved" ? "✓ Approved" : m.status}</span>}
                    <span style={{ fontSize: "12px", lineHeight: "17px", color: "#6B7385" }}>{time(m.at)}</span>
                  </button>
                ))}
              </div>
            ) : empty(EMPTY_TAB[tab])}
            {!!work.other.length && <div style={{ fontSize: "16px", lineHeight: "22px", fontWeight: 700, padding: "2px 4px" }}>{day === today ? "Other work today" : "Other work"}</div>}
            {work.other.map(line)}
          </div>
        )}
        {got?.more && <div style={{ fontSize: "13px", lineHeight: "18px", color: "#6B7385", textAlign: "center" }}>{"Showing the latest " + items.length + ". Earlier ones from this day are not shown."}</div>}
      </div>
    );
  }

  /** One history card opened: everything the job or the order holds. */
  renderHistoryCard(made: HistoryMade | undefined, order: HistoryOrder | undefined): ReactNode {
    const h = this.state.hist!;
    const time = (iso: string) => clock12(hhmm(new Date(iso)));
    const title = made ? made.name : order!.transporter ?? "No transporter named";
    const sub = made ? (made.lot ? "Lot " + made.lot : "") : (order!.city ? order!.city + " · " : "") + "Order " + order!.order;
    const box: CSSProperties = { ...card, padding: "14px 16px", display: "flex", flexDirection: "column", gap: "10px" };
    const head: CSSProperties = { fontSize: "16px", lineHeight: "22px", fontWeight: 700 };
    const small: CSSProperties = { display: "block", fontSize: "13px", lineHeight: "18px", color: "#6B7385" };
    const row: CSSProperties = { display: "flex", alignItems: "center", gap: "12px", paddingTop: "10px", borderTop: "1px solid #EDEFF3" };
    const fact = (l: string, v: string) => (
      <div key={l} style={{ display: "flex", justifyContent: "space-between", gap: "12px", fontSize: "15px", lineHeight: "21px" }}>
        <span style={{ color: "#6B7385" }}>{l}</span>
        <span style={{ fontWeight: 700, textAlign: "right", overflowWrap: "anywhere" }}>{v}</span>
      </div>
    );
    return (
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 16px 24px 16px", display: "flex", flexDirection: "column", gap: "10px" }}>
        {this.pageHead(title, sub, () => this.setState({ hist: { ...h, open: null } }))}
        {made && (
          <>
            <div style={{ ...card, padding: "14px 16px", textAlign: "center" }}>
              <span style={{ display: "block", fontSize: "30px", lineHeight: "36px", fontWeight: 700, color: "#5223E0" }}>{nf(made.qty) + " " + made.unit}</span>
              {!!made.status && <span style={{ display: "block", fontSize: "14px", fontWeight: 700, color: made.status === "Approved" ? "#1D7A45" : made.status === "Rejected" ? "#B3261E" : "#8A5C05" }}>{made.status}</span>}
            </div>
            <div style={box}>{made.facts.map(([l, v]) => fact(l, v))}</div>
            {!!made.used.length && (
              <div style={box}>
                <span style={head}>What was used</span>
                {made.used.map((u, i) => (
                  <div key={i} style={row}>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: "block", fontSize: "15px", lineHeight: "21px", fontWeight: 600 }}>{u.name}</span>
                      <span style={small}>{"Lot " + u.lot}</span>
                    </span>
                    {!!u.qty && <span style={{ fontSize: "15px", fontWeight: 700 }}>{u.qty}</span>}
                  </div>
                ))}
              </div>
            )}
            <div style={box}>
              <span style={head}>Time</span>
              {made.times.map(([l, at]) => fact(l, time(at)))}
            </div>
          </>
        )}
        {order && (
          <div style={box}>
            <span style={head}>{order.boxes.length + (order.boxes.length === 1 ? " box loaded" : " boxes loaded")}</span>
            {order.boxes.map((b, i) => (
              <div key={b.code} style={row}>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: "block", fontSize: "15px", lineHeight: "21px", fontWeight: 600, overflowWrap: "anywhere" }}>{b.code}</span>
                  <span style={small}>{"Box " + (i + 1) + " of " + order.boxes.length + (b.sticker ? " · Sticker " + b.sticker : "")}</span>
                </span>
                <span style={{ fontSize: "13px", fontWeight: 700, color: "#6B7385" }}>{time(b.at)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  renderRt(): ReactNode {
    const st = this.state, T = this.T(), s = st.rt;
    const errBox = (e: { title: string; text: string; fix: string }) => (
      <div style={{ padding: "14px", borderRadius: "14px", background: "#FCECEC" }}>
        <div style={{ fontSize: "17px", fontWeight: 700, color: "#B3261E" }}>{e.title}</div>
        <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}>{e.text}</div>
        <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}><span style={{ fontWeight: 700 }}>What to do: </span>{e.fix}</div>
      </div>
    );
    const banner = (tone: "ok" | "bad" | "warn" | "info", icn: string, title: string, sub: string) => {
      const c = tone === "ok" ? ["#E9F5EE", "#1D7A45"] : tone === "bad" ? ["#FCECEC", "#B3261E"] : tone === "warn" ? ["#FDF6E7", "#8A5C05"] : ["#F1ECFF", "#5223E0"];
      return (
        <div style={{ ...card, padding: "14px", display: "flex", alignItems: "center", gap: "12px" }}>
          <span style={{ width: "44px", height: "44px", flex: "none", borderRadius: "50%", background: c[0], display: "flex", alignItems: "center", justifyContent: "center" }}>{ic(icn, 24, c[1])}</span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: "17px", lineHeight: "22px", fontWeight: 700, color: c[1] }}>{title}</span>
            <span style={{ display: "block", fontSize: "14px", lineHeight: "20px", color: "#3D4453", marginTop: "2px" }}>{sub}</span>
          </span>
        </div>
      );
    };
    const round = { width: "44px", height: "44px", flex: "none", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" } as CSSProperties;
    const g = this.rtGroup();
    const head = (
      <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
        <button onClick={() => this.rtBack()} aria-label={T.back} style={round}>{ic("back", 22, "#5223E0")}</button>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: "block", fontSize: "20px", fontWeight: 700 }}>{g ? g.name : "Reached transporter"}</span>
          <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{g ? (s?.done ? "Marked reached" : "At the transporter's godown") : "Bills on their way to a transporter"}</span>
        </span>
        {!g && <button onClick={() => { void this.loadRt(); this.rtLocate(); }} aria-label="Refresh" style={round}>{ic("sync", 22, "#5223E0")}</button>}
      </div>
    );
    const wrap = (kids: ReactNode) => <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "12px" }}>{head}{kids}</div>;
    if (!s) return wrap(null);
    if (s.err) return wrap(<>{errBox(s.err)}<button onClick={() => void this.loadRt()} style={fixedBtn("p", 56)}>Try again</button></>);
    if (!s.kit) return wrap(<div style={{ ...card, padding: "20px", fontSize: "15px", color: "#6B7385", textAlign: "center" }}>Loading the bills…</div>);
    const kit = s.kit;
    const plural = (n: number, w: string) => nf(n) + " " + w + (n === 1 ? "" : "s");
    const boxesOf = (x: RtGroup) => x.bills.reduce((a, b) => a + (b.boxes ?? 0), 0);

    /* ---- done */
    if (g && s.done) {
      const d = s.done;
      const next = nearestFirst(kit.groups.filter((x) => x.key !== g.key && x.bills.length), s.fix, (x) => pinsOfGodowns(x.godowns)).find((x) => x.distanceM != null) ?? null;
      return wrap(
        <>
          <div style={{ ...card, padding: "24px 16px", display: "flex", flexDirection: "column", alignItems: "center", gap: "8px", textAlign: "center", border: "2px solid #BFE3CC" }}>
            <span style={{ width: "72px", height: "72px", flex: "none", borderRadius: "50%", background: "#1D7A45", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("check", 38, "#FFFFFF")}</span>
            <span style={{ fontSize: "22px", lineHeight: "28px", fontWeight: 800 }}>{d.msg}</span>
            {d.distanceM != null && <span style={{ fontSize: "14px", fontWeight: 700, color: "#1D7A45", background: "#E9F5EE", borderRadius: "14px", padding: "4px 12px" }}>{"Verified at " + (d.godown ?? "the godown") + " · " + distanceWords(d.distanceM)}</span>}
            {d.pinned && <span style={{ fontSize: "14px", lineHeight: "20px", color: "#3D4453" }}>{"The godown's location is saved. Next time anyone marking here is checked against it."}</span>}
            {!d.marked && <span style={{ fontSize: "14px", lineHeight: "20px", color: "#3D4453" }}>Nothing more to do — they were marked before you.</span>}
          </div>
          {next && (
            <div style={{ ...card, padding: "14px", display: "flex", alignItems: "center", gap: "12px" }}>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "block", fontSize: "12px", fontWeight: 700, letterSpacing: "0.06em", color: "#6B7385" }}>NEXT NEAREST</span>
                <span style={{ display: "block", fontSize: "16px", fontWeight: 700, marginTop: "2px" }}>{next.name}</span>
                <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{distanceWords(next.distanceM!) + " · " + plural(next.bills.length, "bill")}</span>
              </span>
              <button onClick={() => this.pickRt(next)} style={{ ...fixedBtn("p", 48), width: "auto", padding: "0 18px", fontSize: "16px" }}>Go</button>
            </div>
          )}
          <button onClick={() => this.rtBack()} style={fixedBtn("s", 54)}>Back to the list</button>
        </>,
      );
    }

    /* ---- one transporter: the check */
    if (g) {
      const pins = pinsOfGodowns(g.godowns);
      const j = s.fix ? judgeReach(pins, s.fix, kit) : null;
      const noMaster = !g.transporterId;
      const unpinned = g.godowns.filter((d) => d.lat == null);
      const nSel = s.sel.length;
      let verdict: ReactNode;
      if (s.locErr) verdict = <>{banner("bad", "alert", "Location not found", s.locErr)}<button onClick={() => this.rtLocate()} style={fixedBtn("s", 50)}>Try again</button></>;
      else if (!s.fix) verdict = banner("info", "pin", "Finding where you are…", "Stand still for a few seconds. Outdoors or near the door works best.");
      else if (noMaster) verdict = banner("warn", "alert", "This transporter is not on the office's list", "It is typed on the bills but has no godown saved, so the phone cannot check you. Send it to the supervisor.");
      else if (j?.kind === "weak") verdict = banner("info", "pin", "Getting an exact fix · ±" + nf(j.accuracyM) + " m", "Needs ±" + j.needM + " m or better. Step outside and stand still.");
      else if (j?.kind === "inside") verdict = banner("ok", "check", "You're at the godown", j.pin.label + " · " + distanceWords(j.distanceM) + " from its pin · GPS ±" + nf(s.fix.accuracyM) + " m");
      else if (j?.kind === "outside") verdict = (
        <>
          {banner("bad", "pin", "You're " + distanceWords(j.distanceM) + " from the godown", "Bills can be marked reached only within " + kit.radiusM + " m of " + j.pin.label + ". Go closer and it updates by itself.")}
          <button onClick={() => openDirections(j.pin.lat, j.pin.lng)} style={fixedBtn("s", 50)}>{ic("route", 20)}Directions to the godown</button>
        </>
      );
      else verdict = banner("warn", "pin", "No location saved for this godown yet", "Stand at the godown gate and save this spot. Everyone after you is checked against it." + (s.fix ? " GPS ±" + nf(s.fix.accuracyM) + " m — good enough to save." : ""));
      const pinForm = !noMaster && j?.kind === "noPin";
      const chip = (id: string, l: string) => {
        const on = s.pinGodown === id;
        return <button key={id} onClick={() => this.setRt({ pinGodown: id })} style={{ height: "44px", padding: "0 14px", borderRadius: "12px", border: "2px solid " + (on ? "#6835FB" : "#DDE1E8"), background: on ? "#F1ECFF" : "#FFFFFF", color: on ? "#5223E0" : "#3D4453", fontSize: "15px", fontWeight: 700, cursor: "pointer" }}>{l}</button>;
      };
      const canMark = j?.kind === "inside" && nSel > 0 && !s.saving;
      const canPin = pinForm && s.sure && nSel > 0 && !s.saving;
      const askable = !!s.fix && !s.asked && (noMaster || j?.kind === "outside");
      return wrap(
        <>
          {verdict}
          {pinForm && (
            <div style={{ ...card, padding: "14px", display: "flex", flexDirection: "column", gap: "10px" }}>
              <span style={{ fontSize: "12px", fontWeight: 700, letterSpacing: "0.06em", color: "#6B7385" }}>WHICH GODOWN</span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                {unpinned.map((d) => chip(d.id, d.label))}
                {chip("new", unpinned.length ? "Another godown" : "Main godown")}
              </div>
              {s.pinGodown === "new" && unpinned.length > 0 && <input value={s.pinLabel} onChange={(e) => this.setRt({ pinLabel: String(e.target.value).slice(0, 80) })} maxLength={80} placeholder="Its name, e.g. Booking office" aria-label="Godown name" style={{ flex: "none", width: "100%", height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", fontSize: "17px", color: "#1A1E28", background: "#FFFFFF" }} />}
              <button onClick={() => this.setRt({ sure: !s.sure })} aria-label="I am standing at the godown" style={{ display: "flex", alignItems: "center", gap: "10px", padding: "10px 0", border: "none", background: "none", textAlign: "left", cursor: "pointer" }}>
                <span style={{ width: "26px", height: "26px", flex: "none", borderRadius: "8px", border: "2px solid " + (s.sure ? "#6835FB" : "#9BA3B2"), background: s.sure ? "#6835FB" : "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "center" }}>{s.sure && ic("check", 18, "#FFFFFF")}</span>
                <span style={{ flex: 1, fontSize: "15px", lineHeight: "21px", color: "#1A1E28" }}>{"I am standing at " + g.name + "'s godown"}</span>
              </button>
            </div>
          )}
          <div style={{ ...card, padding: "4px 14px" }}>
            <div style={{ display: "flex", alignItems: "center", padding: "10px 0", borderBottom: "1px solid #EDEFF3" }}>
              <span style={{ flex: 1, fontSize: "12px", fontWeight: 700, letterSpacing: "0.06em", color: "#6B7385" }}>{"BILLS HANDED OVER · " + nSel + " OF " + g.bills.length}</span>
              <button onClick={() => this.setRt({ sel: nSel === g.bills.length ? [] : g.bills.map((b) => b.id) })} style={{ border: "none", background: "none", color: "#5223E0", fontSize: "14px", fontWeight: 700, cursor: "pointer", minHeight: "36px" }}>{nSel === g.bills.length ? "None" : "All"}</button>
            </div>
            {g.bills.map((b, i) => {
              const on = s.sel.includes(b.id);
              return (
                <button key={b.id} onClick={() => this.rtToggle(b.id)} aria-label={"Tick " + (b.billNo ?? "order " + b.orderNo)} style={{ width: "100%", display: "flex", alignItems: "center", gap: "12px", padding: "10px 0", border: "none", borderBottom: i === g.bills.length - 1 ? "none" : "1px solid #EDEFF3", background: "none", textAlign: "left", cursor: "pointer" }}>
                  <span style={{ width: "26px", height: "26px", flex: "none", borderRadius: "8px", border: "2px solid " + (on ? "#6835FB" : "#9BA3B2"), background: on ? "#6835FB" : "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "center" }}>{on && ic("check", 18, "#FFFFFF")}</span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#5223E0" }}>{b.billNo ?? "Order " + b.orderNo}</span>
                    <span style={{ display: "block", fontSize: "14px", color: "#3D4453" }}>{b.party + (b.city ? " · " + b.city : "")}</span>
                  </span>
                  <span style={{ fontSize: "15px", fontWeight: 700, color: "#1A1E28" }}>{b.boxes == null ? "—" : nf(b.boxes) + (b.boxes === 1 ? " box" : " boxes")}</span>
                </button>
              );
            })}
          </div>
          {s.refused && errBox(s.refused)}
          {pinForm ? (
            <button onClick={() => void this.markRt(true)} style={fixedBtn(canPin ? "p" : "off", 60)}>{s.saving ? "Saving…" : !s.sure ? "Tick that you are at the godown" : "Save location & mark " + plural(nSel, "bill") + " reached"}</button>
          ) : (
            <button onClick={() => void this.markRt(false)} style={fixedBtn(canMark ? "g" : "off", 60)}>{s.saving ? "Saving…" : j?.kind === "inside" ? "Mark " + plural(nSel, "bill") + " reached" : !s.fix ? "Checking your location…" : "Mark reached (only at the godown)"}</button>
          )}
          {s.asked && banner("info", "check", "Sent to the office", s.asked)}
          {askable && !s.asking && (
            <div style={{ borderTop: "1px solid #DDE1E8", paddingTop: "12px", display: "flex", flexDirection: "column", gap: "8px" }}>
              <span style={{ fontSize: "15px", fontWeight: 700 }}>Standing at the godown but it says no?</span>
              <span style={{ fontSize: "14px", lineHeight: "20px", color: "#6B7385" }}>The saved location may be wrong, or this is a second godown. Send it to the office with where you are — they can move the pin and mark the bills.</span>
              <button onClick={() => this.setRt({ asking: true })} style={{ ...fixedBtn("s", 50), background: "#FDF6E7", color: "#8A5C05", border: "none" }}>Send to supervisor</button>
            </div>
          )}
          {askable && s.asking && (
            <div style={{ ...card, padding: "14px", display: "flex", flexDirection: "column", gap: "10px" }}>
              <span style={{ fontSize: "15px", fontWeight: 700 }}>Send to supervisor</span>
              <input value={s.note} onChange={(e) => this.setRt({ note: String(e.target.value).slice(0, 300) })} maxLength={300} placeholder="Anything to add (optional)" aria-label="Note for the office" style={{ flex: "none", width: "100%", height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", fontSize: "17px", color: "#1A1E28", background: "#FFFFFF" }} />
              <button onClick={() => void this.askRt()} style={fixedBtn(s.saving ? "off" : "p", 54)}>{s.saving ? "Sending…" : "Send with my location"}</button>
              <button onClick={() => this.setRt({ asking: false })} style={fixedBtn("s", 48)}>Cancel</button>
            </div>
          )}
        </>,
      );
    }

    /* ---- the list, nearest first */
    const all = nearestFirst(kit.groups, s.fix, (x) => pinsOfGodowns(x.godowns));
    const shown = all.filter((x) => reachMatches(s.q, [x.name, ...x.bills.flatMap((b) => [b.billNo ?? "", String(b.orderNo), b.party, b.city ?? ""])]));
    const here = shown.filter((x) => x.distanceM != null && x.distanceM <= kit.radiusM);
    const rest = shown.filter((x) => !here.includes(x));
    const LIMIT = 60;
    const row = (x: (typeof all)[number], near: boolean) => {
      const noPin = !!x.transporterId && !x.godowns.some((d) => d.lat != null);
      return (
        <button key={x.key} onClick={() => this.pickRt(x)} style={{ ...card, padding: "12px 14px", display: "flex", alignItems: "center", gap: "12px", textAlign: "left", cursor: "pointer", border: near ? "2px solid #1D7A45" : card.border }}>
          <span style={{ width: "58px", flex: "none", textAlign: "center" }}>
            <span style={{ display: "block", fontSize: "15px", fontWeight: 800, color: near ? "#1D7A45" : "#1A1E28" }}>{x.distanceM == null ? "—" : distanceWords(x.distanceM)}</span>
            <span style={{ display: "block", fontSize: "11px", fontWeight: 600, color: "#6B7385" }}>{x.distanceM == null ? "no pin" : "away"}</span>
          </span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: "16px", lineHeight: "21px", fontWeight: 700 }}>{x.name}</span>
            <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{plural(x.bills.length, "bill") + " · " + nf(boxesOf(x)) + " boxes"}</span>
          </span>
          {x.asked ? <Pill l="Sent to office" bg="#F1ECFF" fg="#5223E0" /> : noPin ? <Pill l="No pin" bg="#FDF6E7" fg="#8A5C05" /> : !x.transporterId ? <Pill l="Not on list" bg="#FDF6E7" fg="#8A5C05" /> : null}
        </button>
      );
    };
    const where = s.locErr ? (
      <div style={{ ...card, padding: "12px 14px", display: "flex", alignItems: "center", gap: "10px", background: "#FDF6E7", border: "none" }}>
        <span style={{ flex: 1, fontSize: "14px", lineHeight: "20px", color: "#8A5C05" }}>{s.locErr}</span>
        <button onClick={() => this.rtLocate()} style={{ ...fixedBtn("s", 40), width: "auto", padding: "0 12px", fontSize: "14px" }}>Try again</button>
      </div>
    ) : (
      <div style={{ fontSize: "13px", color: "#6B7385" }}>{(s.fix ? "Nearest first · GPS ±" + nf(s.fix.accuracyM) + " m" : "Finding where you are…") + " · " + plural(kit.groups.reduce((a, x) => a + x.bills.length, 0), "bill") + " · " + plural(kit.groups.length, "transporter")}</div>
    );
    return wrap(
      <>
        <div style={{ height: "48px", flex: "none", borderRadius: "14px", background: "#FFFFFF", border: "1.5px solid #DDE1E8", display: "flex", alignItems: "center", gap: "10px", padding: "0 14px" }}>
          {ic("search", 20, "#6B7385")}
          <input value={s.q} onChange={(e) => this.setRt({ q: String(e.target.value).slice(0, 60) })} placeholder="Transporter, bill or customer" aria-label="Search" style={{ flex: 1, height: "44px", border: "none", background: "transparent", fontSize: "16px", color: "#1A1E28", outline: "none" }} />
        </div>
        {where}
        {!kit.groups.length && <div style={{ ...card, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>Nothing from this godown is on its way to a transporter.</div>}
        {!!kit.groups.length && !shown.length && <div style={{ ...card, padding: "20px", fontSize: "15px", color: "#6B7385", textAlign: "center" }}>Nothing matches that.</div>}
        {!!here.length && <span style={{ fontSize: "12px", fontWeight: 700, letterSpacing: "0.06em", color: "#1D7A45" }}>YOU ARE HERE</span>}
        {here.map((x) => row(x, true))}
        {!!here.length && !!rest.length && <span style={{ fontSize: "12px", fontWeight: 700, letterSpacing: "0.06em", color: "#6B7385", marginTop: "4px" }}>FURTHER AWAY</span>}
        {rest.slice(0, LIMIT).map((x) => row(x, false))}
        {rest.length > LIMIT && <div style={{ fontSize: "14px", color: "#6B7385", textAlign: "center", padding: "8px" }}>{nf(rest.length - LIMIT) + " more — search to find them"}</div>}
      </>,
    );
  }

  renderMore(): ReactNode {
    const st = this.state, T = this.T(), me = st.me!;
    const pendN = st.queue.filter((q) => q.status === "pending").length;
    const tools: ReactNode[] = [];
    if (me.counts) tools.push(this.menuRow("Stock check", "Count any stock and check it against the book", "chart", () => this.openStock()));
    if (me.qc) tools.push(this.menuRow("Quality check", "Test base liquid lots and approve or reject them", "flask", () => this.openQc()));
    if (me.lots) tools.push(this.menuRow("Lot testing", "Test chemical lots that came in, and verify them", "flask", () => this.openLot()));
    const buy = me.reqs?.length ? this.menuRow("Purchase requirement", "Ask the office to buy what " + (me.reqs.length > 1 ? "your departments need" : REQ_WORD[me.reqs[0]] + " needs") + ", and track it", "cart", () => this.openReq()) : null;
    if (me.reach) tools.push(this.menuRow("Reached transporter", "At the transporter's godown: mark the bills you handed over", "truck", () => this.openRt()));
    if (me.drums) tools.push(this.menuRow("Empty drum entry", "Scan and weigh a drum once it is empty", "box", () => this.openDrum()));
    return (
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 16px 24px 16px", display: "flex", flexDirection: "column", gap: "10px" }}>
        {this.pageHead(T.more, "Work besides your tasks")}
        {buy && this.sectionLabel("Purchase")}
        {buy}
        {this.sectionLabel("Work")}
        {tools.length ? tools : <div style={{ ...card, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>Nothing else to do here. Your tasks are on Home.</div>}
        {me.head && this.menuRow(T.machines, "Machines and stoppages on the floor", "wrench", () => this.setState({ route: "machines" }))}
        {me.head && this.menuRow(T.sync, pendN ? pendN + " waiting to send" : "Everything is sent", "sync", () => this.setState({ route: "sync" }), undefined, pendN)}
        {this.sectionLabel("Me")}
        {this.menuRow("My history", "What you did today, and on earlier days", "clock", () => this.openHistory())}
        {me.head && this.sectionLabel(T.settings)}
        {me.head && this.menuRow(T.settings, "Language, PIN, help and sign out", "badge", () => this.setState({ route: "settings" }))}
      </div>
    );
  }

  pickLanguage() {
    const T = this.T();
    const LN: Record<Lang, string> = { en: "English", hi: "हिन्दी · Hindi", mr: "मराठी · Marathi" };
    this.setState({
      sheet: {
        type: "reason", title: T.language, sub: "Buttons, steps and spoken help change to this language.", reasons: Object.values(LN), okL: T.ok, sel: LN[this.state.lang],
        done: (r) => {
          const k = (Object.keys(LN) as Lang[]).find((x) => LN[x] === r) ?? "en";
          save(null, "lang", k);
          void call("setLang", k);
          this.setState({ lang: k, sheet: null });
          this.toast(k === "en" ? "Language: English" : k === "hi" ? "भाषा: हिन्दी" : "भाषा: मराठी");
        },
      },
    });
  }

  askSignOut() {
    const T = this.T();
    const pendN = this.state.queue.filter((q) => q.status === "pending").length;
    if (pendN)
      return this.setState({ sheet: { type: "reason", title: "Sign out with " + pendN + " job" + (pendN > 1 ? "s" : "") + " waiting?", sub: "It stays on this phone and sends later. No one else can change it.", reasons: ["Yes, sign out"], okL: T.signOut, danger: true, done: () => void this.signOut() } });
    void this.signOut();
  }

  renderSettings(): ReactNode {
    const st = this.state, T = this.T(), me = st.me!, db = this.db();
    const emp = db.emp[me.key];
    const LN: Record<Lang, string> = { en: "English", hi: "हिन्दी", mr: "मराठी" };
    /* Role and badge, each once: "Production Head · production head · —" was three ways of saying one thing. */
    const role = [emp?.role, emp?.id].filter((x): x is string => !!x && x !== "—" && x !== "-").filter((x, i, a) => a.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i).join(" · ");
    return (
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 16px 24px 16px", display: "flex", flexDirection: "column", gap: "10px" }}>
        {this.pageHead(T.settings)}
        <div style={{ ...card, padding: "16px", display: "flex", alignItems: "center", gap: "14px" }}>
          <span style={this.av(me.key, 56)}>{me.ini}</span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: "19px", lineHeight: "24px", fontWeight: 700 }}>{me.n}</span>
            {!!role && <span style={{ display: "block", fontSize: "14px", lineHeight: "19px", color: "#6B7385", marginTop: "2px" }}>{role}</span>}
            <span style={{ display: "block", fontSize: "14px", lineHeight: "19px", color: "#6B7385", marginTop: "2px" }}>{db.loc + " · " + db.shift.split(" · ")[0]}</span>
          </span>
        </div>
        {this.sectionLabel("App")}
        {this.menuRow(T.language, LN[st.lang], "globe", () => this.pickLanguage())}
        {this.menuRow("Change my PIN", "4 numbers you sign in with", "badge", () => this.setState({ signStep: "newpin", newPin: "", newPin1: "", pinErr: "" }))}
        {this.props.dev && this.menuRow("Network (preview only)", (T as Record<string, string>)[st.net] + " — tap to change", st.net === "offline" ? "wifioff" : "wifi", () => { const nx = ({ online: "weak", weak: "offline", offline: "online" } as const)[st.net]; this.setNet(nx); this.toast((T as Record<string, string>)[nx]); })}
        {this.menuRow(T.help, "Short videos and audio", "help", () => this.setState({ route: "help" }))}
        {this.sectionLabel("Account")}
        {this.menuRow(T.signOut, "Unsent work stays on this phone", "out", () => this.askSignOut(), "danger")}
        <div style={{ fontSize: "12px", lineHeight: "16px", color: "#9BA3B2", textAlign: "center", marginTop: "8px" }}>{"Mahek One Factory · " + PAGE_BUILD}</div>
      </div>
    );
  }

  renderHelp(): ReactNode {
    const st = this.state, T = this.T(), area = st.me!.area;
    const list = HELP.filter((h) => ["scan", "sync"].indexOf(h[0]) > -1 || area === "head" || h[0] === area).concat(HELP.filter((h) => ["scan", "sync"].indexOf(h[0]) < 0 && h[0] !== area && area !== "head"));
    const p = st.play;
    return (
      <div className="fx-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "12px" }}>
        {this.pageHead(T.help, "Short videos and audio", () => this.setState({ route: "settings" }))}
        {list.map((h) => {
          const on = !!p && p.id === h[0];
          const i = on ? Math.min(h[4].length - 1, Math.floor((p!.t / Math.max(1, p!.dur)) * h[4].length)) : 0;
          const playL = on && p!.on ? "Pause" : on && p!.t >= p!.dur ? "Play again" : "Play video";
          return (
            <div key={h[0]} style={{ ...card, padding: "14px" }}>
              <div style={{ display: "flex", gap: "12px", alignItems: "center" }}>
                <span style={{ width: "64px", height: "64px", borderRadius: "16px", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic(h[3], 28, "#5223E0")}</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: "block", fontSize: "17px", lineHeight: "22px", fontWeight: 700 }}>{h[1]}</span>
                  <span style={{ display: "block", fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>{"Video · " + h[2] + (h[0] === area ? " · for your work" : "")}</span>
                </span>
              </div>
              {on && (
                <div style={{ marginTop: "12px" }}>
                  <div style={{ height: "8px", borderRadius: "4px", background: "#EDEFF3", overflow: "hidden" }}><div style={{ height: "8px", width: Math.round((p!.t / p!.dur) * 100) + "%", background: "#6835FB" }} /></div>
                  <div style={{ fontSize: "16px", lineHeight: "23px", fontWeight: 600, marginTop: "10px", padding: "12px", borderRadius: "12px", background: "#F7F4FF", color: "#3D14A8" }}>{h[4][i]}</div>
                </div>
              )}
              <div style={{ display: "flex", gap: "8px", marginTop: "12px" }}>
                <button onClick={() => { this.setState({ play: on && p!.on ? { ...p!, on: false } : { id: h[0], t: on && p!.t < p!.dur ? p!.t : 0, dur: 9, on: true } }); if (!(on && p!.on)) this.speak(h[4][i]); }} style={{ ...btn("p", 50), flex: 1, fontSize: "16px" }}>{ic(on && p!.on ? "pause" : "play", 20, "#FFFFFF")}{playL}</button>
                <button onClick={() => this.speak(h[1] + ". " + h[4].join(" "))} style={{ ...btn("s", 50), flex: 1, fontSize: "16px" }}>{ic("speaker", 20)}{T.listen}</button>
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  /* ---------------------------------------------------------------- the head's screens */

  renderToday(): ReactNode {
    const st = this.state, T = this.T(), db = this.db(), now = this.now();
    /* A supervisor of several departments sees all of them, or the one picked at the top. */
    const dsel = this.dept();
    const tasks = this.tasks().filter((t) => inDept(st.me!, dsel, t.proc));
    const sum = <X,>(a: X[], f: (x: X) => number) => a.reduce((x, y) => x + f(y), 0);
    const by = (p: Proc) => tasks.filter((t) => t.proc === p);
    const mix = by("mixing"), fil = by("filling"), pk = by("packing"), ds = by("dispatch");
    const cans = fil.filter((t) => db.sku[t.item!]?.kind !== "drum"), drums = fil.filter((t) => db.sku[t.item!]?.kind === "drum");
    const dn = (a: Task[]) => a.filter((t) => t.status === "done");
    const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
    const K = (l: string, icn: string, act: number, plan: number, unit: string, sub: string) => ({ l, icn, act, plan, unit, sub });
    const rej = sum(dn(fil), (t) => t.out?.rej || 0), fgood = sum(dn(cans), (t) => t.out?.good ?? 0);
    const mixPlan = sum(mix, (t) => (t.batches ?? 1) * (db.sfg[t.item!]?.batch ?? 0)), mixAct = sum(dn(mix), (t) => t.out?.good ?? 0);
    const kpis = [
      K("Mixing", "flask", mixAct, mixPlan, "litres of base", pct(mixAct, mixPlan) + "% of plan"),
      K("Filling", "fill", fgood, sum(cans, (t) => t.target ?? 0), "good cans", "+ " + nf(sum(dn(drums), (t) => t.out?.good ?? 0)) + " / " + nf(sum(drums, (t) => t.target ?? 0)) + " drums · " + rej + " rejected"),
      K("Packing", "box", sum(dn(pk), (t) => t.out?.good ?? 0), sum(pk, (t) => t.target ?? 0), "boxes", "Only full batches count as stock"),
      K("Dispatch", "truck", dn(ds).length, ds.length, "lorries loaded", Object.values(db.lorries ?? {}).filter((l) => !l.sent).length + " transports to load"),
    ];
    const status = (t: Task) => jobStatus(t, now, !!st.started[t.id]);
    const flags: [string, number, string, string, string][] = [["Late", tasks.filter((t) => status(t)[3] === "late").length, "late", "#FCECEC", "#B3261E"], ["To check", db.review.length, "review", "#FDF6E7", "#8A5C05"], ["Waiting to send", st.queue.filter((x) => x.status === "pending").length, "progress", "#F1ECFF", "#3D14A8"]];
    const filters: [string, string][] = [["all", "All"], ["late", "Late"], ["todo", "Not started"], ["progress", "Working"], ["done", "Done"], ["blocked", "Blocked"], ["Mixing", "Mixing"], ["Filling", "Filling"], ["Packing", "Packing"], ["Dispatch", "Dispatch"]];
    const PROC: Record<string, Proc> = { Mixing: "mixing", Filling: "filling", Packing: "packing", Dispatch: "dispatch" };
    /* Dispatch work comes from orders, so it is never given by hand. */
    const giveable = myDepts(st.me!).filter((p) => p !== "dispatch");
    const ORDER: Record<string, number> = { late: 0, progress: 1, todo: 2, blocked: 3, done: 4 };
    const list = tasks
      .filter((t) => st.hf === "all" || (PROC[st.hf] ? t.proc === PROC[st.hf] : status(t)[3] === st.hf))
      .sort((a, b) => ORDER[status(a)[3]] - ORDER[status(b)[3]] || (a.due > b.due ? 1 : -1));
    return (
      <>
        <div className="fx-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 96px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>
          <div style={{ fontSize: "14px", color: "#6B7385" }}>{db.dateLine + " · " + db.loc + " · " + db.shift.split(" · ")[0] + " · now " + now}</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
            {kpis.filter((k) => inDept(st.me!, dsel, PROC[k.l])).map((k) => (
              <button key={k.l} onClick={() => this.setState({ hf: k.l })} style={{ ...card, padding: "14px", textAlign: "left", cursor: "pointer" }}>
                <span style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "13px", fontWeight: 700, color: "#3D4453" }}>{ic(k.icn, 16)}{k.l}</span>
                <span style={{ display: "block", fontSize: "24px", lineHeight: "30px", fontWeight: 700, marginTop: "6px" }}>{nf(k.act)}<span style={{ fontSize: "15px", fontWeight: 600, color: "#6B7385" }}>{" / " + nf(k.plan)}</span></span>
                <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{k.unit}</span>
                <span style={{ display: "block", height: "6px", borderRadius: "3px", background: "#EDEFF3", marginTop: "8px", overflow: "hidden" }}><span style={{ display: "block", height: "6px", width: Math.min(100, pct(k.act, Math.max(1, k.plan))) + "%", background: "#6835FB", borderRadius: "3px" }} /></span>
                <span style={{ display: "block", fontSize: "12px", color: "#6B7385", marginTop: "6px" }}>{k.sub}</span>
              </button>
            ))}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: "8px" }}>
            {flags.map((f) => (
              <button key={f[0]} onClick={() => (f[2] === "review" ? this.setState({ route: "review" }) : this.setState({ hf: f[2] }))} style={{ padding: "10px 8px", borderRadius: "14px", border: "none", background: f[1] ? f[3] : "#F7F8FA", color: f[1] ? f[4] : "#6B7385", textAlign: "center", cursor: "pointer" }}>
                <span style={{ display: "block", fontSize: "22px", fontWeight: 700 }}>{f[1]}</span>
                <span style={{ display: "block", fontSize: "12px", fontWeight: 600, lineHeight: "15px" }}>{f[0]}</span>
              </button>
            ))}
          </div>
          {this.renderLorries()}
          <div style={{ display: "flex", gap: "8px", overflowX: "auto", paddingBottom: "2px" }}>
            {filters.map(([k, l]) => <button key={k} onClick={() => this.setState({ hf: k })} style={{ height: "38px", padding: "0 14px", borderRadius: "19px", border: st.hf === k ? "none" : "1px solid #DDE1E8", background: st.hf === k ? "#1A1E28" : "#FFFFFF", color: st.hf === k ? "#FFFFFF" : "#3D4453", fontSize: "14px", fontWeight: 600, whiteSpace: "nowrap", cursor: "pointer", flex: "none" }}>{l}</button>)}
          </div>
          {!list.length && <div style={{ ...card, padding: "24px", textAlign: "center", fontSize: "15px", color: "#6B7385" }}>No jobs in this group.</div>}
          {list.map((t) => {
            const js = status(t);
            const tm = t.team;
            return (
              <button key={t.id} onClick={() => this.setState({ sheet: { type: "job", id: t.id } })} style={{ display: "flex", alignItems: "center", gap: "12px", width: "100%", padding: "12px", borderRadius: "18px", border: "1px solid " + (js[3] === "late" ? "#F6CFCF" : "#DDE1E8"), background: "#FFFFFF", cursor: "pointer", boxShadow: js[3] === "late" ? "inset 4px 0 0 #B3261E" : "none" }}>
                <span style={artWell(54, 14)}>{this.taskArt(t, 46)}</span>
                <span style={{ flex: 1, minWidth: 0, textAlign: "left" }}>
                  <span style={{ display: "flex", marginBottom: "4px" }}><Pill l={js[0]} bg={js[1]} fg={js[2]} /></span>
                  <span style={{ display: "block", fontSize: "15px", lineHeight: "20px", fontWeight: 700 }}>{taskName(db, t)}</span>
                  <span style={{ display: "block", fontSize: "13px", color: "#6B7385", marginTop: "1px" }}>{(T as Record<string, string>)[t.proc] + " · " + t.id + " · " + (t.status === "done" ? nf(t.out?.good) + " " + t.out?.unit + " at " + clock12(t.out?.at) : taskTarget(db, t).split(" · ")[0] + " · due " + clock12(t.due))}</span>
                  <span style={{ display: "block", fontSize: "13px", color: "#3D4453", marginTop: "1px" }}>{[tm.owner, tm.op, ...tm.helpers].filter(Boolean).map((k) => this.name(k).split(" ")[0]).join(" · ") + (tm.helpers.length ? "" : " · no helper")}</span>
                </span>
              </button>
            );
          })}
        </div>
        {giveable.length > 0 && <button onClick={() => this.setState({ sheet: { type: "assign" }, asg: this.defaultAsg(dsel && (giveable as Proc[]).includes(dsel) ? dsel : giveable[0]) })} style={{ position: "absolute", right: "16px", bottom: "94px", height: "56px", padding: "0 20px", border: "none", borderRadius: "28px", background: "#6835FB", color: "#FFFFFF", fontSize: "16px", fontWeight: 700, display: "flex", alignItems: "center", gap: "8px", boxShadow: "0 8px 20px rgba(104,53,251,0.35)", cursor: "pointer", zIndex: 5 }}>{ic("plus", 22, "#FFFFFF")}Give a task</button>}
      </>
    );
  }

  defaultAsg(proc: Proc): NonNullable<State["asg"]> {
    const db = this.db();
    const item =
      proc === "mixing" ? (Object.keys(db.sfg).find((k) => db.sfg[k].recipe.length) ?? "")
      : proc === "filling" ? (Object.keys(db.sku)[0] ?? "")
      : (Object.keys(db.box)[0] ?? "");
    return { proc, item, qty: proc === "mixing" ? 1 : proc === "filling" ? 600 : 50, due: "14:00" };
  }

  renderReview(): ReactNode {
    const db = this.db();
    const K: Record<string, [string, string, string]> = { tolerance: ["Outside the limit", "#FDF6E7", "#8A5C05"], manual: ["Picked by photo", "#FDF6E7", "#8A5C05"], correction: ["Correction", "#EDF2FC", "#2B5CBF"], attribution: ["Team missing", "#F7F8FA", "#3D4453"], issue: ["Problem reported", "#FCECEC", "#B3261E"] };
    return (
      <div className="fx-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 20px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>
        <div style={{ fontSize: "15px", lineHeight: "21px", color: "#3D4453" }}>Jobs the app could not accept on its own. Every decision needs a reason and is kept in the history.</div>
        {!db.review.length && <div style={{ ...card, padding: "28px 18px", textAlign: "center", fontSize: "16px", color: "#3D4453" }}>Nothing to check. Every job is within the rules.</div>}
        {db.review.map((it) => {
          const k = K[it.kind] ?? K.issue;
          return (
            <div key={it.id} style={{ ...card, padding: "14px" }}>
              <Pill l={k[0]} bg={k[1]} fg={k[2]} />
              <div style={{ fontSize: "17px", lineHeight: "22px", fontWeight: 700, marginTop: "8px" }}>{it.title}</div>
              <div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "4px" }}>{it.text}</div>
              <div style={{ fontSize: "13px", color: "#6B7385", marginTop: "6px" }}>{it.meta + " · " + it.task}</div>
              <div style={{ display: "flex", gap: "8px", marginTop: "12px" }}>
                {it.acts.map((a, i) => <button key={a} onClick={() => this.decide(it, a, i)} style={{ ...btn(i ? "s" : "p", 50), flex: 1, fontSize: "15px" }}>{a}</button>)}
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  renderTeams(): ReactNode {
    const db = this.db(), T = this.T(), tasks = this.tasks();
    const sum = <X,>(a: X[], f: (x: X) => number) => a.reduce((x, y) => x + f(y), 0);
    return (
      <div className="fx-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 20px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>
        <div style={{ display: "flex", gap: "10px", padding: "12px 14px", borderRadius: "14px", background: "#F1ECFF", color: "#3D14A8", fontSize: "14px", lineHeight: "20px", fontWeight: 600 }}>Each job is counted once for the team. A 1,000 L batch is 1,000 L for the mixing team — never 1,000 L for each of the three people.</div>
        {(this.dept() ? [this.dept()!] : myDepts(this.state.me!)).map((p) => {
          const all = tasks.filter((t) => t.proc === p);
          const done = all.filter((t) => t.status === "done");
          const unit = { mixing: "litres", filling: "good cans + drums", packing: "boxes", dispatch: "orders checked" }[p];
          const out = sum(done, (t) => t.out?.good ?? 0), rej = sum(done, (t) => t.out?.rej || 0);
          const ppl: Record<string, { role: string; jobs: number; done: number }> = {};
          all.forEach((t) => {
            const add = (k: string | null, role: string) => {
              if (!k) return;
              ppl[k] = ppl[k] || { role, jobs: 0, done: 0 };
              ppl[k].jobs++;
              if (t.status === "done") ppl[k].done++;
            };
            add(t.team.owner, "Responsible");
            add(t.team.op, p === "dispatch" ? "Lead loader" : "Machine operator");
            t.team.helpers.forEach((h) => add(h, "Helper"));
          });
          return (
            <div key={p} style={{ ...card, padding: "14px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <span style={{ width: "40px", height: "40px", borderRadius: "12px", background: "#F1ECFF", color: "#5223E0", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic(PC[p], 22)}</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: "block", fontSize: "17px", fontWeight: 700 }}>{(T as Record<string, string>)[p]}</span>
                  <span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{done.length + " of " + all.length + " jobs done today"}</span>
                </span>
                <span style={{ textAlign: "right", flex: "none", maxWidth: "42%" }}>
                  <span style={{ display: "block", fontSize: "22px", fontWeight: 700 }}>{nf(out)}</span>
                  <span style={{ display: "block", fontSize: "12px", color: "#6B7385" }}>{unit}</span>
                </span>
              </div>
              {p === "filling" && <div style={{ fontSize: "13px", color: "#3D4453", marginTop: "8px" }}>{rej + " rejected · " + (out ? ((out / (out + rej)) * 100).toFixed(1) : "0") + "% accepted"}</div>}
              <div style={{ marginTop: "10px", borderTop: "1px solid #F3F4F7" }}>
                {Object.keys(ppl).map((k) => (
                  <div key={k} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "10px 0", borderBottom: "1px solid #F3F4F7" }}>
                    <span style={this.av(k, 36)}>{this.ini(k)}</span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: "block", fontSize: "15px", lineHeight: "20px", fontWeight: 700 }}>{this.name(k)}</span>
                      <span style={{ display: "block", fontSize: "13px", lineHeight: "18px", color: "#6B7385" }}>{ppl[k].role + (db.emp[k]?.confirm ? " · name to confirm" : "")}</span>
                      <span style={{ display: "block", fontSize: "13px", lineHeight: "18px", color: "#3D4453" }}>{"In " + ppl[k].done + " of " + ppl[k].jobs + " jobs · " + (db.hours[k] != null ? db.hours[k] + " h" : "no check-in")}</span>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  renderMachines(): ReactNode {
    const st = this.state, db = this.db(), tasks = this.tasks();
    const D = db.down;
    const keys = Object.keys(D);
    const tot = keys.reduce((a, k) => a + D[k], 0);
    const mx = Math.max(1, ...keys.map((k) => D[k]));
    const icon = (l: string) => (DOWN.find((x) => x[0] === l) || [0, "clock"])[1] as string;
    const fil = tasks.filter((t) => t.proc === "filling" && t.status === "done");
    const good = fil.reduce((a, t) => a + (t.out?.good ?? 0), 0), rej = fil.reduce((a, t) => a + (t.out?.rej || 0), 0);
    const pend = st.queue.filter((x) => x.status === "pending").length;
    const noHelp = tasks.filter((t) => t.status === "done" && !t.team.helpers.length).length;
    const row = (l: string, v: string, warn: boolean) => (
      <div key={l} style={{ display: "flex", justifyContent: "space-between", gap: "10px", padding: "10px 0", borderTop: "1px solid #F3F4F7", fontSize: "15px" }}>
        <span style={{ color: "#3D4453" }}>{l}</span>
        <span style={{ fontWeight: 700, color: warn ? "#8A5C05" : "#1A1E28" }}>{v}</span>
      </div>
    );
    const tol = db.review.filter((x) => x.kind === "tolerance").length;
    return (
      <div className="fx-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 20px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>
        <div style={{ ...card, padding: "14px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
            <span style={{ fontSize: "17px", fontWeight: 700 }}>Machine stops · this week</span>
            <span style={{ fontSize: "15px", fontWeight: 700 }}>{Math.floor(tot / 60) + " h " + (tot % 60) + " min"}</span>
          </div>
          <div style={{ fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>Biggest cause first. Planned cleaning is counted separately in ERP.</div>
          <div style={{ display: "flex", flexDirection: "column", gap: "10px", marginTop: "12px" }}>
            {!keys.length && <div style={{ fontSize: "14px", color: "#6B7385" }}>No machine stops recorded this week.</div>}
            {keys.sort((a, b) => D[b] - D[a]).map((l) => (
              <div key={l}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: "14px" }}>
                  <span style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 600 }}>{ic(icon(l), 16)}{l}</span>
                  <span style={{ fontWeight: 700 }}>{D[l] + " min"}</span>
                </div>
                <div style={{ height: "10px", borderRadius: "5px", background: "#EDEFF3", marginTop: "5px", overflow: "hidden" }}><div style={{ height: "10px", width: Math.round((D[l] / mx) * 100) + "%", background: l === "Breakdown" || l === "Power cut" ? "#B3261E" : "#6835FB", borderRadius: "5px" }} /></div>
              </div>
            ))}
          </div>
        </div>
        <div style={{ ...card, padding: "4px 14px" }}>
          <div style={{ fontSize: "17px", fontWeight: 700, padding: "10px 0 4px 0" }}>Quality · today</div>
          {row("Filling · accepted", good + rej ? ((good / (good + rej)) * 100).toFixed(1) + "%" : "—", false)}
          {row("Filling · rejected", nf(rej) + " cans", rej > 0)}
          {row("Mixing outside limit", tol + " batch", tol > 0)}
        </div>
        <div style={{ ...card, padding: "4px 14px" }}>
          <div style={{ fontSize: "17px", fontWeight: 700, padding: "10px 0 4px 0" }}>Data checks</div>
          {row("Waiting to send", String(pend), pend > 0)}
          {row("Double taps blocked", String(db.dup), false)}
          {row("Corrections", String(db.corr), false)}
          {row("Jobs with no helper", String(noHelp), noHelp > 0)}
          {row("Picked by photo", String(db.review.filter((x) => x.kind === "manual").length), false)}
        </div>
      </div>
    );
  }

  /* ---------------------------------------------------------------- sheets */

  renderSheet(): ReactNode {
    const st = this.state, T = this.T(), sh = st.sheet!;
    const close = () => this.setState({ sheet: null });
    let title = "", sub = "", body: ReactNode = null, acts: { l: string; run: () => void; style: CSSProperties }[] = [];

    if (sh.type === "kp") {
      const v = sh.v;
      const n = v === "" ? null : Number(v);
      const err = n != null && sh.max != null && n > sh.max ? sh.maxL || "Maximum " + nf(sh.max) : "";
      title = sh.l;
      sub = sh.sub ?? "";
      body = (
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          <label style={{ display: "flex", alignItems: "center", gap: "10px", height: "80px", padding: "0 18px", borderRadius: "18px", border: "2px solid " + (err ? "#B3261E" : "#6835FB"), background: "#F7F4FF", cursor: "text" }}>
            <input key={sh.l} value={v} onChange={(e) => this.setState({ sheet: { ...sh, v: sh.decimals ? String(e.target.value).replace(/[^\d.]/g, "").replace(/(\..*)\./g, "$1").slice(0, 7) : String(e.target.value).replace(/[^\d]/g, "").slice(0, 6) } })} inputMode={sh.decimals ? "decimal" : "numeric"} autoFocus placeholder="0" aria-label={sh.l} style={{ flex: 1, minWidth: 0, border: "none", outline: "none", background: "transparent", fontSize: "40px", fontWeight: 700, color: "#1A1E28", textAlign: "right" }} />
            <span style={{ fontSize: "18px", color: "#6B7385", flex: "none" }}>{sh.unit}</span>
          </label>
          {err && <div style={{ fontSize: "15px", lineHeight: "21px", fontWeight: 700, color: "#B3261E", textAlign: "center" }}>{err}</div>}
          {!!sh.quick?.length && (
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "center" }}>
              {sh.quick.map((q) => <button key={q.l} onClick={() => this.setState({ sheet: { ...sh, v: String(q.v) } })} style={{ height: "44px", padding: "0 16px", borderRadius: "22px", border: "1.5px solid #DDD2FF", background: "#F7F4FF", color: "#3D14A8", fontSize: "15px", fontWeight: 700, cursor: "pointer" }}>{q.l}</button>)}
            </div>
          )}
        </div>
      );
      acts = [
        { l: T.back, run: sh.back ?? close, style: { ...btn("s", 58), flex: 1 } },
        { l: T.ok, run: () => { if (err) return; if (n == null || (n <= 0 && !sh.allowZero)) return this.toast("Enter a number more than 0"); this.setState({ sheet: null }); sh.set(n); }, style: { ...btn(err || n == null ? "off" : "p", 58), flex: 2 } },
      ];
    }

    if (sh.type === "people") {
      const db = this.db();
      const RL = sh.area === "filling"
        ? { owner: "Who is doing the refill?", op: "Who fixes the cap and the inner?", helpers: "Who helped? Choose all", ver: "Who checked the work?" }
        : { owner: "Who is in charge?", op: "Who ran the machine?", helpers: "Who helped? Choose all", ver: "Who checked the work?" };
      const pool = Object.keys(db.emp)
        .filter((k) => db.emp[k].area !== "head" || sh.role === "ver" || sh.role === "owner")
        .sort((a, b) => Number(worksIn(db.emp[b], sh.area)) - Number(worksIn(db.emp[a], sh.area)));
      title = RL[sh.role];
      sub = sh.multi ? "Tap everyone who helped. Tap again to remove." : "Tap one person.";
      body = (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: "10px" }}>
            {pool.map((k) => {
              const on = sh.sel.indexOf(k) > -1;
              return (
                <button key={k} onClick={() => this.setState({ sheet: { ...sh, sel: sh.multi ? (on ? sh.sel.filter((z) => z !== k) : sh.sel.concat([k])) : [k] } })} style={{ position: "relative", background: on ? "#F7F4FF" : "#FFFFFF", border: on ? "3px solid #6835FB" : "1px solid #DDE1E8", borderRadius: "16px", padding: "12px 4px", display: "flex", flexDirection: "column", alignItems: "center", gap: "6px", cursor: "pointer", minHeight: "116px" }}>
                  <span style={this.av(k, 52)}>{this.ini(k)}</span>
                  <span style={{ fontSize: "15px", fontWeight: 700, lineHeight: "18px", textAlign: "center" }}>{db.emp[k].n.split(" ")[0]}</span>
                  <span style={{ fontSize: "11px", color: "#6B7385", lineHeight: "14px", textAlign: "center" }}>{db.emp[k].role.split(" · ")[0]}</span>
                  {on && <span style={{ position: "absolute", top: "8px", right: "8px", width: "24px", height: "24px", borderRadius: "50%", background: "#6835FB", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("check", 18, "#FFFFFF")}</span>}
                </button>
              );
            })}
          </div>
          {Object.values(db.emp).some((e) => e.confirm) && <MsgBox m={msg("Some names are still being checked by HR.", "info")} />}
        </>
      );
      acts = [
        { l: T.back, run: close, style: { ...btn("s", 58), flex: 1 } },
        {
          l: T.ok,
          run: () => {
            const sel = sh.sel;
            if (!sh.multi && !sel.length && sh.role !== "ver") return;
            this.setState({ sheet: null });
            if (sh.onDone) return sh.onDone(sel);
            this.setD((z) => { if (sh.role === "helpers") z.team.helpers = sel; else z.team[sh.role as "owner"] = sel[0] || null; });
          },
          style: { ...btn(sh.multi || sh.sel.length || sh.role === "ver" ? "p" : "off", 58), flex: 2 },
        },
      ];
    }

    if (sh.type === "tiles") {
      title = sh.title;
      sub = sh.sub ?? "";
      const empty = !sh.groups.some((g) => g.items.length);
      body = (
        <>
          {sh.groups.map((g, gi) => (
            <div key={gi}>
              {g.title && <div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>{g.title}</div>}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(" + (g.cols || 2) + ",minmax(0,1fr))", gap: "10px" }}>
                {g.items.map((t) => (
                  <button key={t.v} onClick={() => sh.pick(t.v)} style={{ padding: "12px 8px", borderRadius: "16px", border: "1px solid #DDE1E8", background: "#FFFFFF", cursor: "pointer", textAlign: "center" }}>
                    {t.art && <span style={{ display: "flex", justifyContent: "center" }}>{t.art}</span>}
                    <span style={{ display: "block", fontSize: "15px", fontWeight: 700, lineHeight: "20px" }}>{t.l}</span>
                    {t.sub && <span style={{ display: "block", fontSize: "12px", color: "#6B7385", marginTop: "2px" }}>{t.sub}</span>}
                  </button>
                ))}
              </div>
            </div>
          ))}
          {empty && <MsgBox m={msg("Nothing is here. Ask the store team.", "warn")} />}
        </>
      );
      acts = [{ l: T.back, run: close, style: btn("s", 56) }];
    }

    if (sh.type === "reason") {
      title = sh.title;
      sub = sh.sub ?? "";
      body = (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          {sh.reasons.map((r) => <button key={r} onClick={() => this.setState({ sheet: { ...sh, sel: r } })} style={{ minHeight: "58px", padding: "12px 16px", borderRadius: "14px", border: sh.sel === r ? "3px solid #6835FB" : "1px solid #DDE1E8", background: sh.sel === r ? "#F7F4FF" : "#FFFFFF", textAlign: "left", cursor: "pointer", fontSize: "15px", fontWeight: 700, lineHeight: "20px" }}>{r}</button>)}
        </div>
      );
      acts = [
        { l: T.back, run: close, style: { ...btn("s", 58), flex: 1 } },
        { l: st.busy ? T.sending : sh.okL || "Send", run: () => { if (sh.sel && !st.busy) sh.done(sh.sel); }, style: { ...btn(sh.sel && !st.busy ? (sh.danger ? "d" : "p") : "off", 58), flex: 2 } },
      ];
    }

    if (sh.type === "dept") {
      const me = st.me!, cur = this.dept();
      title = T.whichWork;
      sub = T.whichWorkSub;
      const row = (p: Proc | null) => {
        const on = cur === p;
        const n = this.tasks().filter((t) => t.status !== "done" && inDept(me, p, t.proc)).length;
        const tint = p ? DEPT_TINT[p] : ["#F1ECFF", "#3D14A8"];
        return (
          <button key={p ?? "all"} onClick={() => this.pickDept(p)} aria-pressed={on} style={{ display: "flex", alignItems: "center", gap: "14px", minHeight: "76px", padding: "12px 14px", borderRadius: "18px", border: on ? "3px solid #6835FB" : "1px solid #DDE1E8", background: on ? "#F7F4FF" : "#FFFFFF", textAlign: "left", cursor: "pointer" }}>
            <span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "14px", background: tint[0], color: tint[1], display: "flex", alignItems: "center", justifyContent: "center" }}>{ic(p ? PC[p] : "list", 28)}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: "block", fontSize: "18px", lineHeight: "23px", fontWeight: 700 }}>{p ? (T as Record<string, string>)[p] : T.allWork}</span>
              <span style={{ display: "block", fontSize: "14px", color: n ? "#3D4453" : "#6B7385", marginTop: "2px" }}>{n ? n + " " + T.jobsOpen : T.noneOpen}</span>
            </span>
            {on && <span style={{ width: "28px", height: "28px", flex: "none", borderRadius: "50%", background: "#6835FB", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("check", 18, "#FFFFFF")}</span>}
          </button>
        );
      };
      body = (
        <>
          {row(null)}
          {myDepts(me).map((p) => row(p))}
        </>
      );
      acts = [{ l: T.back, run: close, style: btn("s", 56) }];
    }

    if (sh.type === "job") body = this.jobSheet(sh.id, (t, s, b, a) => { title = t; sub = s; acts = a; return b; });
    if (sh.type === "assign") body = this.assignSheet((t, s, b, a) => { title = t; sub = s; acts = a; return b; });
    if (sh.type === "fill") body = this.fillSheet(sh, (t, s, b, a) => { title = t; sub = s; acts = a; return b; });
    if (sh.type === "pack") body = this.packSheet(sh, (t, s, b, a) => { title = t; sub = s; acts = a; return b; });
    if (sh.type === "start") body = this.startSheet((t, s, b, a) => { title = t; sub = s; acts = a; return b; });
    if (sh.type === "recipe") body = this.recipeSheet(sh, (t, s, b, a) => { title = t; sub = s; acts = a; return b; });

    return (
      <div onClick={close} style={{ position: "absolute", inset: 0, background: "rgba(14,16,22,0.5)", zIndex: 40, display: "flex", alignItems: "flex-end" }}>
        <div onClick={(e) => e.stopPropagation()} role="dialog" aria-label={title} style={{ width: "100%", maxHeight: "92%", background: "#FFFFFF", borderRadius: "26px 26px 0 0", display: "flex", flexDirection: "column", animation: "fx-up 200ms cubic-bezier(0.2,0,0.2,1)" }}>
          <div style={{ width: "44px", height: "5px", borderRadius: "3px", background: "#DDE1E8", margin: "10px auto 0 auto", flex: "none" }} />
          <div style={{ padding: "12px 20px 6px 20px", flex: "none" }}>
            <div style={{ fontSize: "21px", lineHeight: "27px", fontWeight: 700 }}>{title}</div>
            {sub && <div style={{ fontSize: "15px", lineHeight: "21px", color: "#6B7385", marginTop: "4px" }}>{sub}</div>}
          </div>
          <div className="fx-scroll" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "8px 20px 14px 20px", display: "flex", flexDirection: "column", gap: "12px" }}>{body}</div>
          {acts.length > 0 && (
            <div style={{ flex: "none", padding: "12px 20px 18px 20px", borderTop: "1px solid #EDEFF3", display: "flex", gap: "10px" }}>
              {acts.map((a) => <button key={a.l} onClick={a.run} style={a.style}>{a.l}</button>)}
            </div>
          )}
        </div>
      </div>
    );
  }

  jobSheet(id: string, out: (title: string, sub: string, body: ReactNode, acts: { l: string; run: () => void; style: CSSProperties }[]) => ReactNode): ReactNode {
    const st = this.state, T = this.T(), db = this.db();
    const t = this.task(id);
    if (!t) return out("Job", "", <MsgBox m={msg("This job is not on today's list any more.", "warn")} />, [{ l: "Close", run: () => this.setState({ sheet: null }), style: btn("s", 56) }]);
    const js = jobStatus(t, this.now(), !!st.started[t.id]);
    const tm = t.team;
    const done = t.status === "done";
    const pick = (role: PeopleSheet["role"], multi?: boolean) =>
      done ? undefined : () =>
        this.setState({
          sheet: {
            type: "people", role, multi: !!multi, sel: multi ? tm.helpers.slice() : ([tm[role as "owner"]].filter(Boolean) as string[]), area: t.proc,
            onDone: (sel) => void this.headCall(call("changeTeam", t.id, role, sel), () => this.setState({ sheet: { type: "job", id: t.id } })),
          },
        });
    const rows: { l: string; v: string; run?: () => void }[] = [{ l: "Target", v: taskTarget(db, t) }, { l: "Due", v: clock12(t.due) }];
    if (done) rows.push({ l: "Output", v: nf(t.out?.good) + " " + t.out?.unit + (t.out?.rej ? " · " + t.out.rej + " rejected" : "") }, { l: "Lot", v: t.out?.lot || "—" });
    rows.push({ l: "Responsible", v: this.name(tm.owner), run: pick("owner") }, { l: t.proc === "dispatch" ? "Lead loader" : "Operator", v: this.name(tm.op), run: pick("op") }, { l: "Helpers", v: tm.helpers.length ? tm.helpers.map((k) => this.name(k)).join(", ") : "None", run: pick("helpers", true) });
    const audit = db.audit.filter((a) => a.task === t.id);
    const close = () => this.setState({ sheet: null });
    const askCorrection = () =>
      this.setState({
        sheet: {
          type: "reason", title: "What needs correcting?", sub: t.id + " · the saved record is not changed until this is approved.",
          reasons: ["Output count was wrong", "Rejected count was wrong", "Wrong team recorded", "Wrong lot recorded"], okL: "Send for approval",
          done: (rr) => {
            if (rr === "Rejected count was wrong" && t.proc === "filling") {
              const filled = (t.out?.good ?? 0) + (t.out?.rej ?? 0);
              return this.openKp({ l: "How many are really bad?", unit: t.out?.unit ?? "cans", v: t.out?.rej ?? 0, max: filled, maxL: "Cannot be more than filled", allowZero: true, set: (v) => void this.headCall(call("requestCorrection", t.id, rr, taskName(db, t), v), close) });
            }
            void this.headCall(call("requestCorrection", t.id, rr, taskName(db, t), null), close);
          },
        },
      });
    const body = (
      <>
        <div style={{ background: "#F7F8FA", borderRadius: "16px", padding: "2px 14px" }}>
          {rows.map((r) => (
            <button key={r.l} onClick={r.run ?? (() => {})} style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%", padding: "12px 0", border: "none", borderTop: "1px solid #EDEFF3", background: "transparent", cursor: r.run ? "pointer" : "default" }}>
              <span style={{ flex: 1, fontSize: "14px", color: "#6B7385", textAlign: "left" }}>{r.l}</span>
              <span style={{ fontSize: "16px", fontWeight: 700, textAlign: "right" }}>{r.v}</span>
              {r.run && <span style={{ color: "#9BA3B2", display: "flex" }}>{ic("chev", 24)}</span>}
            </button>
          ))}
        </div>
        <MsgBox m={done ? msg("This job is saved in ERP. To change it, ask for a correction — the original stays in the history.", "info") : msg("You can change the team until the job is saved.", "info")} />
        <div>
          <div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "6px" }}>History · cannot be changed</div>
          {!audit.length && <div style={{ fontSize: "14px", color: "#6B7385", padding: "8px 0" }}>Nothing yet.</div>}
          {audit.map((a, i) => (
            <div key={i} style={{ display: "flex", gap: "10px", padding: "8px 0", borderTop: "1px solid #F3F4F7", fontSize: "14px", lineHeight: "20px" }}>
              <span style={{ color: "#6B7385", width: "64px", flex: "none" }}>{clock12(a.at)}</span>
              <span style={{ flex: 1 }}><span style={{ fontWeight: 700 }}>{a.who}</span> · {a.t}</span>
            </div>
          ))}
        </div>
      </>
    );
    return out(taskName(db, t), (T as Record<string, string>)[t.proc] + " · " + t.id + " · " + js[0], body, done ? [{ l: "Close", run: close, style: { ...btn("s", 56), flex: 1 } }, { l: "Ask for correction", run: askCorrection, style: { ...btn("p", 56), flex: 2, fontSize: "16px" } }] : [{ l: "Close", run: close, style: btn("s", 56) }]);
  }

  /**
   * A mixing worker starting a batch himself: the base and how many batches,
   * nothing else. The server checks the recipe again and puts him in charge;
   * the job then opens straight into its batch sheet.
   */
  /** The recipe editor, opened with what this job's first step shows — the batch sheet, or the worker's own recipe. */
  openRecipe(lines: { item: string; per: number }[]) {
    this.setState({ sheet: { type: "recipe", lines: lines.map((l) => ({ item: l.item, per: l.per })), adding: false, q: "" } });
  }

  /** Back to the ERP's batch sheet: the drums are asked for again from it. */
  useBatchSheet(t: Task) {
    this.setD((z) => {
      z.rm = recipeRm(recipeLines(this.db(), t, null));
      delete z.ownRecipe;
    });
    this.toast("Back to the batch sheet");
  }

  recipeSheet(sh: RecipeSheet, out: (title: string, sub: string, body: ReactNode, acts: { l: string; run: () => void; style: CSSProperties }[]) => ReactNode): ReactNode {
    const T = this.T(), db = this.db(), f = this.state.flow;
    const close = () => this.setState({ sheet: null });
    if (!f || f.task.proc !== "mixing") return out("Your recipe", "", <MsgBox m={msg("Open the mixing job again.", "warn")} />, [{ l: T.back, run: close, style: { ...btn("s", 56), flex: 1 } }]);
    const t = f.task, d = f.d;
    const put = (p: Partial<RecipeSheet>) => this.setState({ sheet: { ...sh, ...p } });
    const nb = d.batches ?? t.batches ?? 1;
    if (sh.adding) {
      const q = (sh.q ?? "").trim().toLowerCase();
      const used = new Set(sh.lines.map((l) => l.item));
      const here: Record<string, number> = {};
      for (const x of Object.values(db.lots)) if (x.type === "rm" && x.loc === db.loc && x.status === "ok" && x.avail > 0) here[x.item] = (here[x.item] ?? 0) + x.avail;
      const all = Object.keys(db.rm)
        .filter((k) => !q || db.rm[k].n.toLowerCase().includes(q) || db.rm[k].code.toLowerCase().includes(q))
        .sort((a, b) => db.rm[a].n.localeCompare(db.rm[b].n));
      const tile = (k: string) => {
        const inIt = used.has(k);
        return (
          <button key={k} onClick={() => (inIt ? undefined : put({ adding: false, q: "", lines: [...sh.lines, { item: k, per: null }] }))} style={{ display: "flex", alignItems: "center", gap: "8px", padding: "10px", borderRadius: "14px", border: "1px solid #DDE1E8", background: "#FFFFFF", cursor: inIt ? "default" : "pointer", textAlign: "left", opacity: inIt ? 0.45 : 1, minWidth: 0 }}>
            <span style={{ flex: "none", display: "flex" }}>{art("rm", db.rm[k].col, db.rm[k].code, 40)}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: "block", fontSize: "15px", fontWeight: 700, lineHeight: "19px" }}>{db.rm[k].n}</span>
              <span style={{ display: "block", fontSize: "12px", color: "#6B7385", marginTop: "2px" }}>{inIt ? "In your recipe" : here[k] ? nf(here[k]) + " L here" : "None here"}</span>
            </span>
          </button>
        );
      };
      const group = (title: string, keys: string[]) =>
        keys.length > 0 && (
          <div>
            <div style={{ fontSize: "13px", fontWeight: 700, color: "#6B7385", marginBottom: "8px" }}>{title}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: "8px" }}>{keys.map(tile)}</div>
          </div>
        );
      const inStock = all.filter((k) => here[k]), rest = all.filter((k) => !here[k]);
      const body = (
        <>
          <input value={sh.q ?? ""} onChange={(e) => put({ q: String(e.target.value) })} autoFocus placeholder="Search materials" aria-label="Search materials" style={{ height: "52px", borderRadius: "14px", border: "2px solid #6835FB", background: "#F7F4FF", padding: "0 14px", fontSize: "17px", outline: "none", color: "#1A1E28" }} />
          {group("In stock here", inStock)}
          {group(inStock.length ? "Not at this godown" : "All materials", rest)}
          {!all.length && <MsgBox m={msg("No material matches \u201c" + (sh.q ?? "") + "\u201d.", "info")} />}
        </>
      );
      return out("Add a material", "Every raw material in the ERP. One already in your recipe is greyed out.", body, [{ l: T.back, run: () => put({ adding: false, q: "" }), style: { ...btn("s", 56), flex: 1 } }]);
    }
    const lines = sh.lines;
    const sheetLines = recipeLines(db, t, null);
    const onSheet = new Set(sheetLines.map((l) => l.item));
    const problem = recipeProblem(lines, db.rm);
    const total = batchLitres(lines), sheetTotal = batchLitres(sheetLines);
    const same = lines.length === sheetLines.length && lines.every((l, i) => l.item === sheetLines[i].item && l.per === sheetLines[i].per);
    const use = () => {
      if (problem) return this.toast(problem, "warn");
      const done = lines as { item: string; per: number }[];
      this.setState({ sheet: null });
      this.setD((z) => {
        z.rm = recipeRm(done);
        if (same) delete z.ownRecipe;
        else z.ownRecipe = true;
      });
      this.toast(same ? "Back to the batch sheet" : "Your recipe is set for this batch");
    };
    const body = (
      <>
        <div style={{ display: "flex", flexDirection: "column" }}>
          {lines.map((l, i) => {
            const m = db.rm[l.item];
            const nm = m?.n ?? l.item;
            return (
              <div key={l.item} style={{ display: "flex", alignItems: "center", gap: "8px", padding: "10px 0", borderTop: i ? "1px solid #F3F4F7" : "none" }}>
                <span style={{ width: "12px", height: "12px", borderRadius: "3px", flex: "none", background: m?.col ?? "#3D4453" }} />
                <span style={{ flex: 1, minWidth: 0, fontSize: "16px", fontWeight: 600 }}>
                  {nm}
                  {!onSheet.has(l.item) && <span style={{ marginLeft: "6px", fontSize: "11px", fontWeight: 700, color: "#8A5C05", background: "#FDF6E7", borderRadius: "8px", padding: "2px 6px" }}>added</span>}
                </span>
                <button
                  onClick={() => this.openKp({ l: "Litres of " + nm + " for 1 batch", unit: "L", v: l.per, decimals: true, back: () => this.setState({ sheet: sh }), set: (v) => this.setState({ sheet: { ...sh, lines: lines.map((x, j) => (j === i ? { ...x, per: v } : x)) } }) })}
                  style={{ flex: "none", minWidth: "84px", height: "40px", padding: "0 12px", borderRadius: "10px", border: "1.5px solid " + (l.per ? "#D9CCFF" : "#F6CFCF"), background: l.per ? "#F1ECFF" : "#FFFFFF", color: l.per ? "#1A1E28" : "#B3261E", fontSize: l.per ? "16px" : "14px", fontWeight: l.per ? 800 : 700, textAlign: "right", cursor: "pointer" }}
                >
                  {l.per ? nf(l.per) + " L" : "Enter L"}
                </button>
                <button onClick={() => put({ lines: lines.filter((_, j) => j !== i) })} aria-label={"Take " + nm + " off"} style={{ flex: "none", width: "36px", height: "36px", borderRadius: "50%", border: "none", background: "#F7F8FA", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>{ic("x", 18, "#6B7385")}</button>
              </div>
            );
          })}
        </div>
        <button onClick={() => put({ adding: true, q: "" })} style={{ height: "50px", borderRadius: "14px", border: "1.5px dashed #B9A5FF", background: "#FFFFFF", color: "#3D14A8", fontSize: "16px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "6px", cursor: "pointer" }}>{ic("plus", 20, "#3D14A8")}Add a material</button>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", background: "#F7F8FA", borderRadius: "14px", padding: "12px 14px" }}>
          <span style={{ fontSize: "15px", color: "#3D4453" }}>One batch makes</span>
          <span style={{ fontSize: "16px", fontWeight: 700 }}>{nf(total) + " L"}<span style={{ fontWeight: 500, color: "#6B7385" }}>{"  (sheet " + nf(sheetTotal) + " L)"}</span></span>
        </div>
        {problem && <MsgBox m={msg(problem, "warn")} />}
      </>
    );
    return out("Your recipe", "Litres for 1 batch" + (nb !== 1 ? " — you are making " + nb + " batches" : "") + ". Your supervisor will see that you changed the recipe.", body, [
      { l: "Cancel", run: close, style: { ...btn("s", 58), flex: 1 } },
      { l: "Use this recipe", run: use, style: { ...btn(problem ? "off" : "p", 58), flex: 2 } },
    ]);
  }

  /** From the scan card: the ERP's New FG filling questions — which product of this base, and how many. */
  openFill(lot: string) {
    const db = this.db(), me = this.state.me!;
    const f = fillFromLot(me, db, lot);
    if (!f || !f.ok) return;
    const sku = f.skus.length === 1 ? f.skus[0] : null;
    this.setState({ scan: null, sheet: { type: "fill", lot, sku, qty: sku ? fillStartQty(db.sku[sku].l, f.lot.avail) : 1 } });
  }

  fillSheet(sh: FillSheet, out: (title: string, sub: string, body: ReactNode, acts: { l: string; run: () => void; style: CSSProperties }[]) => ReactNode): ReactNode {
    const st = this.state, T = this.T(), db = this.db();
    const f = fillFromLot(st.me!, db, sh.lot);
    const lot = db.lots[sh.lot];
    const skus = f && f.ok ? f.skus : [];
    const k = sh.sku ? db.sku[sh.sku] : null;
    const unit = k?.kind === "drum" ? "drums" : "cans";
    const most = k ? Math.max(1, Math.min(FILL_FROM_LOT_MAX, Math.floor((lot?.avail ?? 0) / k.l))) : FILL_FROM_LOT_MAX;
    const set = (p: Partial<FillSheet>) => this.setState({ sheet: { ...sh, ...p } });
    const tile = (on: boolean): CSSProperties => ({ padding: "10px 6px", borderRadius: "14px", border: on ? "3px solid #6835FB" : "1px solid #DDE1E8", background: on ? "#F7F4FF" : "#FFFFFF", cursor: "pointer", textAlign: "center" });
    const sq: CSSProperties = { width: "58px", height: "58px", borderRadius: "14px", border: "none", background: "#F1ECFF", color: "#5223E0", fontSize: "30px", fontWeight: 700, cursor: "pointer", flex: "none" };
    const empty = k ? emptyPackHere(db, k.pm) : null;
    const over = !!k && sh.qty * k.l > (lot?.avail ?? 0);
    const start = async () => {
      if (st.busy || !k || over) return;
      this.setState({ busy: true });
      try {
        const r = await call("startFill", { lot: sh.lot, item: sh.sku!, qty: sh.qty });
        if (!r.ok) return this.toast(r.error);
        this.setState({ db: r.data, sheet: null }, () => this.startTask(r.id, { sfg: sh.lot, sfgManual: false, fromLot: sh.lot }));
      } catch {
        this.toast("No network. Try again when it is back.");
      } finally {
        this.setState({ busy: false });
      }
    };
    const body = (
      <>
        <div>
          <div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>What are you filling?</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: "8px" }}>
            {skus.map((key) => {
              const s = db.sku[key];
              return (
                <button key={key} onClick={() => set({ sku: key, qty: fillStartQty(s.l, lot?.avail ?? 0) })} style={tile(sh.sku === key)}>
                  <span style={{ display: "flex", justifyContent: "center" }}>{art(s.kind, s.pm ? s.col : "#9BA3B2", s.tag, 44)}</span>
                  <span style={{ display: "block", fontSize: "13px", fontWeight: 700, lineHeight: "17px", marginTop: "4px" }}>{s.n + " " + s.size}</span>
                  <span style={{ display: "block", fontSize: "11px", color: "#6B7385", marginTop: "2px" }}>{skuPackLine(db, key)}</span>
                </button>
              );
            })}
          </div>
        </div>
        {k && (
          <div>
            <div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>{"How many " + unit + "?"}</div>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <button onClick={() => set({ qty: Math.max(1, sh.qty - 1) })} style={sq}>−</button>
              <button onClick={() => this.openKp({ l: "How many " + unit + "?", unit, v: sh.qty, max: most, maxL: "This lot fills " + nf(most) + " " + unit + " at most.", set: (v) => this.setState({ sheet: { ...sh, qty: v } }) })} style={{ flex: 1, height: "58px", borderRadius: "14px", border: "2px solid #6835FB", background: "#FFFFFF", fontSize: "26px", fontWeight: 800, cursor: "pointer" }}>{nf(sh.qty)}</button>
              <button onClick={() => set({ qty: Math.min(most, sh.qty + 1) })} style={sq}>+</button>
            </div>
          </div>
        )}
        {k && <MsgBox m={msg(nf(sh.qty) + " × " + k.size + " = " + nf(sh.qty * k.l) + " L of the " + nf(lot?.avail) + " L in this lot." + (empty != null ? " Empty " + k.size + " " + unit + " here: " + nf(empty) + "." : ""), over ? "warn" : "info")} />}
      </>
    );
    return out("New filling", "From " + sh.lot + " · " + lotName(db, lot) + " · " + nf(lot?.avail) + " L left", body, [
      { l: T.back, run: () => this.setState({ sheet: null }), style: { ...btn("s", 58), flex: 1 } },
      { l: st.busy ? T.sending : "Start filling", run: () => void start(), style: { ...btn(k && !over && !st.busy ? "p" : "off", 58), flex: 2 } },
    ]);
  }

  /** From the scan card: the ERP's New packing batch questions — which box of this product, and how many. */
  openPack(lot: string) {
    const db = this.db(), me = this.state.me!;
    const f = packFromLot(me, db, lot);
    if (!f || !f.ok) return;
    const box = f.boxes[0];
    this.setState({ scan: null, sheet: { type: "pack", lot, box, qty: packStartQty(db.box[box].cpb, f.lot.avail) } });
  }

  packSheet(sh: PackSheet, out: (title: string, sub: string, body: ReactNode, acts: { l: string; run: () => void; style: CSSProperties }[]) => ReactNode): ReactNode {
    const st = this.state, T = this.T(), db = this.db();
    const f = packFromLot(st.me!, db, sh.lot);
    const lot = db.lots[sh.lot];
    const boxes = f && f.ok ? f.boxes : [];
    const b = sh.box ? db.box[sh.box] : null;
    const k = b ? db.sku[b.sku] : null;
    const set = (p: Partial<PackSheet>) => this.setState({ sheet: { ...sh, ...p } });
    const tile = (on: boolean): CSSProperties => ({ padding: "10px 6px", borderRadius: "14px", border: on ? "3px solid #6835FB" : "1px solid #DDE1E8", background: on ? "#F7F4FF" : "#FFFFFF", cursor: "pointer", textAlign: "center" });
    const sq: CSSProperties = { width: "58px", height: "58px", borderRadius: "14px", border: "none", background: "#F1ECFF", color: "#5223E0", fontSize: "30px", fontWeight: 700, cursor: "pointer", flex: "none" };
    const need = b ? packNeeds(db, sh.box!, sh.qty) : null;
    const have = lot?.avail ?? 0;
    const short = b && need ? emptyBoxShort(need.emptyNeed, need.emptyHave, need.newBatches, b.batch, b.type, db.loc) : null;
    const msgs: Msg[] = [];
    if (b && need) {
      msgs.push(msg(nf(sh.qty) + " × " + b.cpb + " = " + nf(need.cans) + " cans of the " + nf(have) + " in this lot." + (need.emptyHave != null ? " Empty " + b.type + " here: " + nf(need.emptyHave) + "." : ""), "info"));
      if (need.cans > have) msgs.push(msg(nf(sh.qty) + " boxes need " + nf(need.cans) + " cans; " + sh.lot + " has " + nf(have) + ". You can start. In the job, scan another pallet for the other " + nf(need.cans - have) + ".", "warn"));
      if (need.open && need.intoOpen > 0) msgs.push(msg("Batch " + need.open.code + " is open with " + nf(need.open.have) + " of " + nf(need.open.of) + " boxes. These go in it first.", "warn"));
      if (short) msgs.push(msg(short + " Get more empty boxes, or pack fewer.", "warn"));
    }
    const can = !!b && !short && !st.busy;
    const start = async () => {
      if (!can) return;
      this.setState({ busy: true });
      try {
        const r = await call("startPack", { lot: sh.lot, item: sh.box!, qty: sh.qty });
        if (!r.ok) return this.toast(r.error);
        this.setState({ db: r.data, sheet: null }, () => this.startTask(r.id, { fg: [{ lot: sh.lot }], fromLot: sh.lot }));
      } catch {
        this.toast("No network. Try again when it is back.");
      } finally {
        this.setState({ busy: false });
      }
    };
    const body = (
      <>
        <div>
          <div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>Which box?</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: "8px" }}>
            {boxes.map((key) => {
              const x = db.box[key], s = db.sku[x.sku];
              return (
                <button key={key} onClick={() => set({ box: key, qty: packStartQty(x.cpb, have) })} style={tile(sh.box === key)}>
                  <span style={{ display: "flex", justifyContent: "center" }}>{art("box", s?.col, x.cpb + "×" + (s?.tag ?? ""), 44)}</span>
                  <span style={{ display: "block", fontSize: "13px", fontWeight: 700, lineHeight: "17px", marginTop: "4px" }}>{x.cpb + " cans / box"}</span>
                  <span style={{ display: "block", fontSize: "11px", color: "#6B7385", marginTop: "2px" }}>{"Batch of " + x.batch + " boxes"}</span>
                </button>
              );
            })}
          </div>
        </div>
        {b && (
          <div>
            <div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>How many boxes?</div>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <button onClick={() => set({ qty: Math.max(1, sh.qty - 1) })} style={sq}>−</button>
              <button onClick={() => this.openKp({ l: "How many boxes?", unit: "boxes", v: sh.qty, max: PACK_FROM_LOT_MAX, maxL: "At most " + nf(PACK_FROM_LOT_MAX) + " boxes.", set: (v) => this.setState({ sheet: { ...sh, qty: v } }) })} style={{ flex: 1, height: "58px", borderRadius: "14px", border: "2px solid #6835FB", background: "#FFFFFF", fontSize: "26px", fontWeight: 800, cursor: "pointer" }}>{nf(sh.qty)}</button>
              <button onClick={() => set({ qty: Math.min(PACK_FROM_LOT_MAX, sh.qty + 1) })} style={sq}>+</button>
            </div>
          </div>
        )}
        {msgs.map((m, i) => <MsgBox key={i} m={m} />)}
      </>
    );
    return out("New packing batch", "From " + sh.lot + " · " + (k ? k.n + " " + k.size : lotName(db, lot)) + " · " + nf(have) + " cans", body, [
      { l: T.back, run: () => this.setState({ sheet: null }), style: { ...btn("s", 58), flex: 1 } },
      { l: st.busy ? T.sending : "Start packing", run: () => void start(), style: { ...btn(can ? "p" : "off", 58), flex: 2 } },
    ]);
  }

  startSheet(out: (title: string, sub: string, body: ReactNode, acts: { l: string; run: () => void; style: CSSProperties }[]) => ReactNode): ReactNode {
    const st = this.state, T = this.T(), db = this.db();
    const a = st.asg && st.asg.proc === "mixing" ? st.asg : this.defaultAsg("mixing");
    const bases = Object.keys(db.sfg).filter((k) => db.sfg[k].recipe.length);
    const tile = (on: boolean): CSSProperties => ({ padding: "10px 6px", borderRadius: "14px", border: on ? "3px solid #6835FB" : "1px solid #DDE1E8", background: on ? "#F7F4FF" : "#FFFFFF", cursor: "pointer", textAlign: "center" });
    const sf = db.sfg[a.item];
    const start = async () => {
      if (st.busy || !sf) return;
      this.setState({ busy: true });
      try {
        const r = await call("startBatch", { item: a.item, qty: a.qty });
        if (!r.ok) return this.toast(r.error);
        this.setState({ db: r.data, sheet: null }, () => this.startTask(r.id, { batches: a.qty }));
      } catch {
        this.toast("No network. Try again when it is back.");
      } finally {
        this.setState({ busy: false });
      }
    };
    const body = (
      <>
        <div>
          <div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>Base</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: "8px" }}>
            {bases.map((k) => (
              <button key={k} onClick={() => this.setState({ asg: { ...a, item: k } })} style={tile(a.item === k)}>
                <span style={{ display: "flex", justifyContent: "center" }}>{art("tank", db.sfg[k].col, db.sfg[k].short, 48)}</span>
                <span style={{ display: "block", fontSize: "15px", fontWeight: 700, lineHeight: "20px" }}>{db.sfg[k].short + " base"}</span>
              </button>
            ))}
          </div>
        </div>
        {!bases.length && <MsgBox m={msg("No base has a recipe in the ERP yet. Ask the office to add one in ERP → Recipes.", "warn")} />}
        <div style={{ background: "#F7F8FA", borderRadius: "16px", padding: "2px 14px" }}>
          <button onClick={() => this.openKp({ l: "How many batches?", sub: MIX_BATCH_MIN + " to " + MIX_BATCH_MAX + ", in steps of " + MIX_BATCH_STEP + " — 1.5 is one and a half.", unit: "batches", v: a.qty, max: MIX_BATCH_MAX, decimals: true, set: (v) => this.setState({ sheet: { type: "start" }, asg: { ...a, qty: clampBatches(v) } }) })} style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%", padding: "12px 0", border: "none", background: "transparent", cursor: "pointer" }}>
            <span style={{ flex: 1, fontSize: "14px", color: "#6B7385", textAlign: "left" }}>How many</span>
            <span style={{ fontSize: "16px", fontWeight: 700, textAlign: "right" }}>{nf(a.qty) + " batches"}</span>
            <span style={{ color: "#9BA3B2", display: "flex" }}>{ic("chev", 24)}</span>
          </button>
        </div>
        {sf && <MsgBox m={msg(nf(a.qty) + " × " + nf(sf.batch) + " L of " + sf.n + ", from its batch sheet. You can change the recipe on the job\u2019s first step.", "info")} />}
      </>
    );
    return out("Start a mixing batch", "You will be in charge of it. Change the team on the job.", body, [
      { l: T.back, run: () => this.setState({ sheet: null }), style: { ...btn("s", 58), flex: 1 } },
      { l: st.busy ? T.sending : "Start batch", run: () => void start(), style: { ...btn(sf && !st.busy ? "p" : "off", 58), flex: 2 } },
    ]);
  }

  assignSheet(out: (title: string, sub: string, body: ReactNode, acts: { l: string; run: () => void; style: CSSProperties }[]) => ReactNode): ReactNode {
    const st = this.state, T = this.T(), db = this.db();
    const a = st.asg ?? this.defaultAsg(myDepts(st.me!).find((p) => p !== "dispatch") ?? "mixing");
    const set = (p: Partial<NonNullable<State["asg"]>>) => this.setState({ asg: { ...a, ...p } });
    const PR = ([["mixing", "flask"], ["filling", "fill"], ["packing", "box"]] as [Proc, string][]).filter(([k]) => myDepts(st.me!).includes(k));
    const items =
      a.proc === "mixing" ? Object.keys(db.sfg).filter((k) => db.sfg[k].recipe.length).map((k) => ({ v: k, l: db.sfg[k].short + " base", art: art("tank", db.sfg[k].col, db.sfg[k].short, 48) }))
      : a.proc === "filling" ? Object.keys(db.sku).map((k) => ({ v: k, l: db.sku[k].n.replace("Mahek ", "") + " " + db.sku[k].size, art: art(db.sku[k].kind, db.sku[k].col, db.sku[k].tag, 48) }))
      : Object.keys(db.box).map((k) => ({ v: k, l: db.sku[db.box[k].sku].size + " × " + db.box[k].cpb, art: art("box", db.sku[db.box[k].sku].col, db.box[k].cpb + "×" + db.sku[db.box[k].sku].tag, 48) }));
    const tile = (on: boolean, extra?: CSSProperties): CSSProperties => ({ padding: "10px 6px", borderRadius: "14px", border: on ? "3px solid #6835FB" : "1px solid #DDE1E8", background: on ? "#F7F4FF" : "#FFFFFF", cursor: "pointer", textAlign: "center", ...(extra ?? {}) });
    const unit = a.proc === "mixing" ? "batches" : a.proc === "filling" ? (db.sku[a.item]?.kind === "drum" ? "drums" : "cans") : "boxes";
    const tm = db.teams[a.proc];
    const teamL = [tm.owner, tm.op, ...tm.helpers].filter(Boolean).map((k) => this.name(k).split(" ")[0]).join(", ") || "Nobody set — change it on the job";
    const g = (title: string, cols: number, its: { k: string; l: string; art?: ReactNode; on: boolean; pick: () => void; extra?: CSSProperties }[]) => (
      <div key={title}>
        <div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>{title}</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(" + cols + ",minmax(0,1fr))", gap: "8px" }}>
          {its.map((t) => (
            <button key={t.k} onClick={t.pick} style={tile(t.on, t.extra)}>
              {t.art && <span style={{ display: "flex", justifyContent: "center" }}>{t.art}</span>}
              <span style={{ display: "block", fontSize: "15px", fontWeight: 700, lineHeight: "20px" }}>{t.l}</span>
            </button>
          ))}
        </div>
      </div>
    );
    const body = (
      <>
        {g("Work", 3, PR.map(([k, icn]) => ({ k, l: (T as Record<string, string>)[k], art: ic(icn, 26), on: a.proc === k, pick: () => this.setState({ asg: this.defaultAsg(k) }), extra: { display: "flex", flexDirection: "column", alignItems: "center", gap: "6px" } })))}
        {g("Product", 2, items.map((it) => ({ k: it.v, l: it.l, art: it.art, on: a.item === it.v, pick: () => set({ item: it.v }) })))}
        {!items.length && <MsgBox m={msg("Nothing is set up for this work in the ERP yet.", "warn")} />}
        {g("Due by", 4, ["12:00", "14:00", "16:00", "18:00"].map((d) => ({ k: d, l: clock12(d), on: a.due === d, pick: () => set({ due: d }), extra: { height: "48px" } })))}
        <div style={{ background: "#F7F8FA", borderRadius: "16px", padding: "2px 14px" }}>
          <button onClick={() => this.openKp({ l: "How many " + unit + "?", unit, v: a.qty, max: a.proc === "mixing" ? MIX_BATCH_MAX : 5000, decimals: a.proc === "mixing", ...(a.proc === "mixing" ? { sub: MIX_BATCH_MIN + " to " + MIX_BATCH_MAX + ", in steps of " + MIX_BATCH_STEP + "." } : {}), set: (v) => this.setState({ sheet: { type: "assign" }, asg: { ...this.state.asg!, qty: a.proc === "mixing" ? clampBatches(v) : v } }) })} style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%", padding: "12px 0", border: "none", background: "transparent", cursor: "pointer" }}>
            <span style={{ flex: 1, fontSize: "14px", color: "#6B7385", textAlign: "left" }}>How many</span>
            <span style={{ fontSize: "16px", fontWeight: 700, textAlign: "right" }}>{nf(a.qty) + " " + unit}</span>
            <span style={{ color: "#9BA3B2", display: "flex" }}>{ic("chev", 24)}</span>
          </button>
          <div style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%", padding: "12px 0", borderTop: "1px solid #EDEFF3" }}>
            <span style={{ flex: 1, fontSize: "14px", color: "#6B7385", textAlign: "left" }}>Team</span>
            <span style={{ fontSize: "16px", fontWeight: 700, textAlign: "right" }}>{teamL}</span>
          </div>
        </div>
        {a.proc === "mixing" && db.sfg[a.item] && <MsgBox m={msg("Uses the approved batch sheet for " + db.sfg[a.item].n + ". The formula cannot be changed here.", "info")} />}
      </>
    );
    return out("Give a task", "It appears on the team’s phones straight away.", body, [
      { l: T.back, run: () => this.setState({ sheet: null }), style: { ...btn("s", 58), flex: 1 } },
      {
        l: st.busy ? T.sending : "Send task",
        run: () => {
          if (st.busy || !a.item) return;
          void this.headCall(call("assign", a), () => this.setState({ sheet: null, hf: "all" }));
        },
        style: { ...btn(a.item && !st.busy ? "p" : "off", 58), flex: 2 },
      },
    ]);
  }
}

type LotRow = {
  art: ReactNode;
  name: string;
  need: string;
  lot: string | null;
  manual?: boolean;
  scan: () => void;
  scanL?: string;
  /** A tank already scanned to start the job: drawn as done, with a full-width button to scan another instead. */
  swapL?: string;
  qtyL?: string;
  qtyV?: string;
  qtyDone?: boolean;
  qtyOpen?: () => void;
  done?: boolean;
  err?: string;
  /** A line under the row — how much of the sheet this material still owes. */
  note?: string;
  /** Another drum of this material, for what this one could not give. */
  add?: () => void;
  /** Take off a drum the worker added. */
  remove?: () => void;
};

type QField = {
  l: string;
  v: number | null;
  unit: string;
  open: () => void;
  step?: boolean;
  minus?: () => void;
  plus?: () => void;
  sub?: string;
  err?: string;
};

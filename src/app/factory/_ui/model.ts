import type { HistoryDay } from "@/lib/factory/types";
/* ---------------------------------------------------------------------------
 * The phone's own state: what is on screen, what is half-done, and what is
 * waiting to send. PURE and client-safe.
 * ------------------------------------------------------------------------- */
import type { Lang } from "@/lib/factory/i18n";
import type { ScanMeta, ScanPurpose, ScanResult } from "@/lib/factory/rules";
import type { LorryBoard, LorryHalf } from "@/lib/factory/types";
import type { Draft, FactoryData, Proc, SubmitResult, Task, CheckItem, CheckStage, CountTask, StockSave, QcLot, ReqDept, ReqKit, ReqSave, LtKit, LtLot } from "@/lib/factory/types";
import type { Me, Who } from "@/lib/actions/factory";
import type { DrumLotView, DrumSaved } from "@/lib/factory/types";

export type Net = "online" | "weak" | "offline";
export type Flow = { task: Task; step: number; d: Draft; key: string };
/** A box that went on: shown as a band over the camera, and the next scan is taken straight away. */
export type Feed = { tone: "ok" | "warn"; code: string; title: string; text: string; at: number; count?: string };
export type Scan = {
  purpose: ScanPurpose;
  meta: ScanMeta;
  res: (ScanResult & { manual?: boolean }) | null;
  torch: boolean;
  typed?: string | null;
  camAsked?: boolean;
  /** Loading: the last box that went on. */
  feed?: Feed | null;
  /** Loading: scans that came in behind a refused one and were not counted. */
  dropped?: number;
};
export type Res =
  | { kind: "sending"; key: string }
  | { kind: "pending"; key: string; task: string; proc: Proc }
  | SubmitResult;
/**
 * One job waiting on this phone. `savedIso` is when it was finished — what the
 * ERP document is dated and what the 48-hour window is measured from. Items
 * written by an older page have only `at` ("HH:MM"), and still send.
 */
export type QItem = {
  key: string;
  flow: Flow;
  at: string;
  savedIso?: string;
  status: "pending" | "done" | "failed" | "held";
  doneAt?: string;
  result?: SubmitResult;
};

export type KpSheet = {
  type: "kp";
  l: string;
  /** A line under the title — what to do before answering. */
  sub?: string;
  unit: string;
  v: string;
  max?: number | null;
  maxL?: string;
  quick?: { l: string; v: number }[];
  allowZero?: boolean;
  /** Takes a decimal point — a weight in kg, where every other count is whole. */
  decimals?: boolean;
  set: (n: number) => void;
  /** Where Back goes: a number pad opened from another sheet returns to it rather than closing both. */
  back?: () => void;
};
export type PeopleSheet = { type: "people"; role: "owner" | "op" | "helpers" | "ver"; multi: boolean; sel: string[]; area: string; onDone?: (sel: string[]) => void };
export type TilesSheet = { type: "tiles"; title: string; sub?: string; groups: { title?: string; cols?: number; items: { l: string; sub?: string; art?: React.ReactNode; v: string }[] }[]; pick: (v: string) => void };
export type ReasonSheet = { type: "reason"; title: string; sub?: string; reasons: string[]; okL?: string; sel?: string; danger?: boolean; done: (r: string) => void };
/** The mixing recipe editor: the lines as the worker is editing them, and the material picker over it. */
export type RecipeSheet = { type: "recipe"; lines: { item: string; per: number | null }[]; adding?: boolean; q?: string };
/** New filling from a scanned SFG lot: which product of that base, and how many. */
export type FillSheet = { type: "fill"; lot: string; sku: string | null; qty: number };
/** The ERP's New packing batch from a scanned FG lot: which box, how many. */
export type PackSheet = { type: "pack"; lot: string; box: string | null; qty: number };
export type Sheet = FillSheet | PackSheet | KpSheet | PeopleSheet | TilesSheet | ReasonSheet | { type: "job"; id: string } | { type: "assign" } | { type: "start" } | { type: "dept" } | RecipeSheet;

export type SignStep = "lang" | "id" | "pin" | "otp" | "newpin";

/** One lorry being loaded: the desk's board, the last scan's answer over the camera, and the override being asked. */
export type LorryUi = {
  board: LorryBoard | null;
  res: { tone: "ok" | "warn" | "bad"; code: string; title: string; text: string; fix?: string; override?: { sku: string; label: string }[] | null } | null;
  ask: { code: string; items: { sku: string; label: string }[]; sku: string | null; reason: string; busy: boolean; err: string } | null;
  /** The boxes-on-the-lorry and overrides screen is open. */
  on: boolean;
  /** Declining an override: its note. */
  decline: { id: string; note: string } | null;
  /** A box scanned on Home that more than one lorry needs. */
  pick: { code: string; name: string; lorries: { key: string; name: string | null; need: number }[] } | null;
  busy: boolean;
  /** A box or dispatch sticker scanned, waiting for its other half: an order with stickers loads by the pair. */
  half: LorryHalf | null;
};
export const LORRY0: LorryUi = { board: null, res: null, ask: null, on: false, decline: null, pick: null, busy: false, half: null };

export type State = {
  lang: Lang;
  me: Me | null;
  db: FactoryData | null;
  signStep: SignStep;
  phone: string;
  idErr: string;
  otp: string;
  otpErr: string;
  otpT: number;
  otpTo: string;
  pinFor: Who | null;
  pin: string;
  pinErr: string;
  newPin: string;
  newPin1: string;
  route: string;
  /** The department the screen is showing, for somebody who works several; null is all of them. */
  dept: Proc | null;
  scan: Scan | null;
  flow: Flow | null;
  result: Res | null;
  sheet: Sheet | null;
  net: Net;
  toast: string;
  /** `warn` draws the toast as a caution — a refusal is never shown with a tick. */
  toastTone: "ok" | "warn";
  play: { id: string; t: number; dur: number; on: boolean } | null;
  hf: string;
  asg: { proc: Proc; item: string; qty: number; due: string } | null;
  started: Record<string, 1>;
  drafts: Record<string, Flow>;
  results: Record<string, SubmitResult>;
  queue: QItem[];
  sending: boolean;
  busy: boolean;
  /** The refresh button is working. */
  refreshing: boolean;
  clock: string;
  cam: "wait" | "live" | "none" | "denied";
  /** Empty drum entry: the lot scanned, the weight typed, and what the server answered. */
  drum: DrumEntry | null;
  /** Stock check: the office's counts, every item here, the one being counted, and what the server answered. */
  stock: StockEntry | null;
  /** Quality check: the SFG lots waiting for QC and the one being decided. */
  qc: QcEntry | null;
  /** Reached transporter (More), while it is open. */
  rt: RtEntry | null;
  lt: LtEntry | null;
  /** Purchase requirement: the department's items and requirements, and the one being raised. */
  req: ReqEntry | null;
  /** My history: the day being shown and what the server said about it. */
  hist: HistEntry | null;
  /** A newer build is live; the page reloads itself once nothing is in hand. */
  newBuild: boolean;
  /** Loading a lorry. */
  lorry: LorryUi;
};

/* ------------------------------------------------------------ the phone's memory */

const K = (me: string | null, k: string) => "mahek.factory." + (me ? me + "." : "") + k;

export function load<T>(me: string | null, k: string, fallback: T): T {
  try {
    const v = window.localStorage.getItem(K(me, k));
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function save(me: string | null, k: string, v: unknown) {
  try {
    if (v == null) window.localStorage.removeItem(K(me, k));
    else window.localStorage.setItem(K(me, k), JSON.stringify(v));
  } catch {
    /* Private mode or a full disk: the work is still in memory. */
  }
}

/** The idempotency key: minted once when a job starts, unique across every phone. */
export function mintKey(taskId: string): string {
  const r = Math.random().toString(36).slice(2, 7);
  return "MOB-" + taskId.replace(/^T-/, "") + "-" + Date.now().toString(36) + r;
}

/** What the network looks like from here, without asking the server. */
export function readNet(): Net {
  if (typeof navigator === "undefined") return "online";
  if (!navigator.onLine) return "offline";
  const c = (navigator as unknown as { connection?: { effectiveType?: string; saveData?: boolean } }).connection;
  if (c && (c.effectiveType === "slow-2g" || c.effectiveType === "2g")) return "weak";
  return "online";
}

/* ------------------------------------------------------------ photos kept offline */

/*
 * A truck photographed with no network is kept on the phone, in IndexedDB —
 * localStorage holds a few megabytes and a day of photos would fill it — and
 * uploaded just before its job is sent. The job is never refused for want of
 * a signal at the moment the shutter was pressed.
 */
const DB = "mahek-factory";
const STORE = "photos";

function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

export async function keepPhoto(key: string, blob: Blob): Promise<boolean> {
  try {
    const d = await idb();
    await new Promise<void>((res, rej) => {
      const tx = d.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(blob, key);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function keptPhoto(key: string): Promise<Blob | null> {
  try {
    const d = await idb();
    return await new Promise<Blob | null>((res) => {
      const r = d.transaction(STORE).objectStore(STORE).get(key);
      r.onsuccess = () => res((r.result as Blob) ?? null);
      r.onerror = () => res(null);
    });
  } catch {
    return null;
  }
}

export async function dropPhoto(key: string): Promise<void> {
  try {
    const d = await idb();
    d.transaction(STORE, "readwrite").objectStore(STORE).delete(key);
  } catch {}
}

/** Everything this phone remembers about a person, for a shared phone's sign-out. */
export function forget(me: string) {
  try {
    const pre = "mahek.factory." + me + ".";
    for (let i = window.localStorage.length - 1; i >= 0; i--) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(pre) && !k.endsWith(".queue")) window.localStorage.removeItem(k);
    }
    window.localStorage.removeItem("mahek.factory.me");
  } catch {}
}

/** Empty drum entry on the phone. The server decides everything; this holds what it said. */
export type DrumEntry = {
  lot: DrumLotView;
  limits: { minKg: number; maxKg: number };
  kg: number | null;
  /** Minted when the drum is scanned; a resend of the same save answers with the first. */
  key: string;
  /** The server asked "is this a different drum of the same lot?". */
  ask: string | null;
  err: { title: string; text: string; fix: string } | null;
  saving: boolean;
  saved: DrumSaved | null;
};

export function mintDrumKey(): string {
  return "DRM-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

/**
 * Stock check on the phone. Online only, on purpose: the book is read and
 * snapshotted the moment the server receives the figure, so a figure sent
 * hours later would be judged against a book that has since moved.
 */
export type StockEntry = {
  loading: boolean;
  err: { title: string; text: string; fix: string } | null;
  godown: string;
  office: CountTask[];
  items: CheckItem[];
  /** The kinds this person's departments may check — the chips. */
  stages: CheckStage[];
  stage: CheckStage;
  search: string;
  /** What is being counted now. */
  pick: { kind: "count"; task: CountTask } | { kind: "check"; item: CheckItem } | null;
  qty: number | null;
  bin: string;
  /** Minted when an item is picked; a resend of the same save answers with the first. */
  key: string;
  saving: boolean;
  saved: Extract<StockSave, { ok: true }> | null;
  /** The optional reason after a mismatch. */
  reason: string;
  reasonSaving: boolean;
  reasonSaved: boolean;
};

/**
 * Quality check on the phone: the SFG lots waiting for QC, the one being
 * decided and each test's Pass / Fail. Online only, on purpose: the answers
 * are read against the Testing list as it stands when they arrive.
 */
/**
 * A PURCHASE REQUIREMENT being raised, and the department's list: each item
 * and how much to buy. Nothing is counted on the way. Online only, so the
 * office numbers it once.
 */
export type ReqEntry = {
  loading: boolean;
  err: { title: string; text: string; fix: string } | null;
  kit: Extract<ReqKit, { ok: true }> | null;
  view: "list" | "pick" | "send" | "sent" | "detail";
  tab: "open" | "received" | "cancelled";
  dept: ReqDept | null;
  q: string;
  lines: { itemId: string; need: number }[];
  requiredBy: string;
  priority: "Urgent" | "Medium" | "For Stock";
  remarks: string;
  /** Minted when a requirement is started; a resend of the same one answers from the first save. */
  key: string;
  saving: boolean;
  saved: Extract<ReqSave, { ok: true }> | null;
  /** The requirement number open in the detail view. */
  open: string | null;
  /** The item being added: how much to buy. The typed value is text until saved. */
  ask: { itemId: string; need: string } | null;
  /** The item opened to every step in the detail view. */
  expand: string | null;
  /** Search over the list: a requirement number or an item. */
  find: string;
};

export function mintReqKey(): string {
  return "REQ-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

export type QcEntry = {
  loading: boolean;
  err: { title: string; text: string; fix: string } | null;
  tests: string[];
  waiting: QcLot[];
  decided: QcLot[];
  pick: QcLot | null;
  results: Record<string, "Pass" | "Fail">;
  note: string;
  saving: boolean;
  saved: { msg: string; lot: QcLot } | null;
};

/** Lot testing: ERP → Purchase → Lot testing's queue, the lot open, and the evidence being recorded. Needs the network, like Quality check. */
export type LtEntry = {
  loading: boolean;
  err: { title: string; text: string; fix: string } | null;
  kit: Extract<LtKit, { ok: true }> | null;
  tab: "toTest" | "toVerify" | "decided";
  pick: LtLot | null;
  /** The evidence as it is being recorded, by field key — photo ids once uploaded, the readings, the smell. */
  values: Record<string, string>;
  /** A photo just taken, shown from this phone while and after it uploads: field key → local picture. */
  local: Record<string, string>;
  /** The field whose photo is uploading. */
  uploading: string | null;
  remark: string;
  saving: boolean;
  /** "Not verified" asked once before it is done. */
  confirmFail: boolean;
  saved: { title: string; msg: string; tone: "ok" | "bad" } | null;
};

export function mintCheckKey(): string {
  return "CHK-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

export type HistEntry = {
  day: string | null;
  loading: boolean;
  err: string | null;
  got: HistoryDay | null;
  /** The tab chosen by hand; none picks the first with work in it. */
  tab?: "mixing" | "filling" | "packing" | "transport";
  /** The card opened: "m:<job id>" or "o:<order number>". */
  open?: string | null;
};

/**
 * Reached transporter on the phone. The list is read from the server
 * (`reachKit`); the position is watched only while the screen is open. `open`
 * is the transporter the loader picked; the verdict is worked out from `fix`
 * on every reading with the server's own rule (`judgeReach`), and the server
 * judges again when they press.
 */
export type RtEntry = {
  loading: boolean;
  err: { title: string; text: string; fix: string } | null;
  kit: Extract<import("@/lib/factory/types").RtKit, { ok: true }> | null;
  q: string;
  /** The latest reading, for sorting the list and for the check. */
  fix: import("@/lib/factory/types").RtFix | null;
  locErr: string | null;
  /** The transporter opened, by key. */
  open: string | null;
  /** The bills ticked in it. */
  sel: string[];
  /** Saving a pin: which godown (an id, or "new"), its name when new, and "I am standing at it". */
  pinGodown: string | null;
  pinLabel: string;
  sure: boolean;
  saving: boolean;
  /** The server said no: its words. */
  refused: { title: string; text: string; fix: string } | null;
  done: Extract<import("@/lib/factory/types").RtMarkSave, { ok: true }> | null;
  /** The transporter as it was when marked: marking every bill takes it off the list, and the done screen still names it. */
  doneOf: import("@/lib/factory/types").RtGroup | null;
  asked: string | null;
  /** Writing the note for "send to supervisor". */
  asking: boolean;
  note: string;
};

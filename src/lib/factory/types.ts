/* ---------------------------------------------------------------------------
 * The shapes the factory app is drawn from. PURE and client-safe.
 *
 * The server builds these from the ERP's own masters, lots and orders
 * (`lib/factory/server.ts`), so nothing here is a second product master —
 * it is the ERP's answer, reshaped into what one phone screen needs.
 * ------------------------------------------------------------------------- */

export type Area = "head" | "mixing" | "filling" | "packing" | "dispatch" | "qc" | "lots" | "reach";
export type Proc = "mixing" | "filling" | "packing" | "dispatch";
export const PROCS: Proc[] = ["mixing", "filling", "packing", "dispatch"];

export type Emp = {
  /** The MahekOne user id. */
  key: string;
  n: string;
  /** Full mobile, digits only — only sent for the signed-in person's own record. */
  ph: string;
  /** "Mixing · machine operator" */
  role: string;
  /** Their home department. */
  area: Area;
  /** Every department they work in, when it is more than one. Absent on an older server, or for one department. */
  areas?: Area[];
  /** Employee code, e.g. MMI-0231. */
  id: string;
  /** What the badge QR says, when the person has one. */
  badge?: string;
  /** HR has not confirmed this name or role yet (PRD §5.1). */
  confirm?: boolean;
};

export type RawMaterial = { n: string; col: string; /** Short code drawn on the drum picture. */ code: string };
export type SfgProduct = {
  n: string;
  short: string;
  col: string;
  /** Litres one batch makes on the approved batch sheet. */
  batch: number;
  /** ± percent the output may differ before a supervisor has to look. */
  tol: number;
  /** [raw-material code, litres per batch] */
  recipe: [string, number][];
};
export type FgSku = {
  n: string;
  size: string;
  tag: string;
  /** Litres per can or drum. */
  l: number;
  kind: "can" | "drum";
  sfg: string;
  pm: string;
  col: string;
};
/** `empty`: empty boxes one box takes (the ERP's empty_boxes_required); absent from an older server, read as 1. */
export type BoxSku = { sku: string; cpb: number; batch: number; type: string; empty?: number };
/** One raw-material lot of a box type at the godown; `first` is the day it first came in, "YYYY-MM-DD" — the order the ERP draws empty boxes down in. */
export type BoxLot = { code: string; avail: number; first: string };
export type OrderLine = { sku: string; label: string; qty: number; unit: string; alloc: [string, number][] };
export type Order = { cust: string; city: string; vehicle: string; trans: string; blocked?: string; lines: OrderLine[] };

export type LotType = "rm" | "sfg" | "pm" | "fg" | "pb";
export type LotStatus = "ok" | "used" | "hold" | "shipped" | "incomplete";
export type Lot = {
  code: string;
  type: LotType;
  item: string;
  avail: number;
  loc: string;
  status: LotStatus;
  damaged?: boolean;
  order?: string;
  /** SFG and FG lots: the day its newest entry was made (mixed, or filled), "YYYY-MM-DD". Empty-can lots: the day the lot first came in. */
  made?: string;
};

export type Team = { owner: string | null; op: string | null; helpers: string[]; ver: string | null };

/** `held`: received from a phone but not in the ERP — with the Production Head. */
export type TaskStatus = "ready" | "pending" | "blocked" | "done" | "held";
export type TaskOut = { good: number; rej?: number; unit: string; lot?: string; at: string; open?: number };
export type Task = {
  id: string;
  proc: Proc;
  /** SFG code (mixing), FG SKU (filling), box SKU (packing). */
  item?: string;
  order?: string;
  batches?: number;
  target?: number;
  /** The SFG lot the filling sheet names. */
  sfg?: string;
  /** Boxes already in the open packing batch, and its code. */
  carry?: number;
  carryPb?: string;
  /** "HH:MM" */
  due: string;
  status: TaskStatus;
  team: Team;
  out?: TaskOut;
  /** Who made the job — Give a task's supervisor, or the worker who started it himself. Decides who may cancel it (`mayCancelTask`). */
  by?: string;
};

export type ReviewKind = "tolerance" | "manual" | "correction" | "attribution" | "issue" | "unposted";
export type ReviewItem = { id: string; kind: ReviewKind; task: string; title: string; text: string; meta: string; acts: string[] };
export type AuditRow = { task: string; at: string; who: string; t: string };

export type FactoryData = {
  /** "Ambernath Plant" */
  loc: string;
  locId: string | null;
  shift: string;
  /** "Friday, 9 October" */
  dateLine: string;
  /** When the server read this — the phone keeps the newest copy it has for working offline. */
  at: string;
  emp: Record<string, Emp>;
  teams: Record<Proc, Team>;
  hours: Record<string, number>;
  rm: Record<string, RawMaterial>;
  sfg: Record<string, SfgProduct>;
  sku: Record<string, FgSku>;
  pm: Record<string, string>;
  box: Record<string, BoxSku>;
  orders: Record<string, Order>;
  lots: Record<string, Lot>;
  /** The transporters with goods to load at this godown, by lorry key. Absent from an older server. */
  lorries?: Record<string, Lorry>;
  /** Empty boxes at this godown, by box SKU — null where the ERP does not count that box type. Absent from an older server. */
  emptyBoxes?: Record<string, number | null>;
  /** Empty-box lots at this godown, by box SKU, oldest first. Absent from an older server. */
  boxLots?: Record<string, BoxLot[]>;
  tasks: Task[];
  review: ReviewItem[];
  audit: AuditRow[];
  down: Record<string, number>;
  dup: number;
  corr: number;
};

/* ------------------------------------------------------------ the draft */

/** One drum poured into a mixing batch. A material the sheet asks for more of than one drum holds is several lines of the same item, each its own lot — `extra` marks the ones the worker added, which are the only ones that can be taken off again. */
export type RmLine = { item: string; per: number; lot: string | null; qty: number | null; manual?: boolean; extra?: boolean };
export type Draft = {
  team: Team;
  down: boolean | null;
  downR: string | null;
  downMin: number | null;
  batches?: number;
  rm?: RmLine[];
  /** The worker replaced the batch sheet with his own recipe on the first step; `rm`'s `per` is then his, and the Production Head is told. */
  ownRecipe?: boolean;
  out?: number | null;
  sku?: string;
  sfg?: string | null;
  sfgManual?: boolean;
  /** The lot scanned on Home to start this job — the SFG tank of a filling, the first pallet of a packing. Phone-only. */
  fromLot?: string;
  pm?: string | null;
  pmManual?: boolean;
  filled?: number | null;
  /** A filling's empty boxes for packing: the box SKU the cans go into. The count and the lot are worked out (`fillBoxPlan`), never typed. Shown to the worker and the review; the ERP fill takes no boxes. */
  fbox?: string | null;
  rej?: number;
  rejR?: string | null;
  box?: string;
  fg?: { lot: string; manual?: boolean }[];
  boxes?: number | null;
  loads?: Record<string, number | null>;
  /** Lots on the lorry that were picked from photos rather than scanned. */
  loadsManual?: Record<string, boolean>;
  /** The lorry this loading job is for — the job's own key, carried so a draft read on its own still says what it is. */
  lorry?: string;
  checks?: Record<string, boolean>;
  photo?: string | null;
  photoId?: string | null;
};

/**
 * The shape the phone sends. Bumped whenever a field is added, renamed or
 * re-meant — and `normalizeDraft` (rules.ts) keeps reading EVERY version
 * there has been, because a phone that saved work on Monday on an old page
 * still sends it on Wednesday, after two deploys.
 */
export const SUBMISSION_VERSION = 2;

/** What the phone sends. `key` is the idempotency key: one key, one posting. */
export type Submission = {
  key: string;
  taskId: string;
  d: Draft;
  /** "HH:MM" on v1; an ISO instant from v2 — the moment the work was saved on the phone. */
  savedAt: string;
  v?: number;
  /** The page build that sent it. */
  build?: string;
  /** Sent from the phone's queue rather than by a person waiting on the screen. */
  queued?: boolean;
  /** The worker chose "Send to supervisor" over fixing it now. */
  toSupervisor?: boolean;
};

/** How long a phone keeps work it could not send, and the server still posts it as ordinary work. */
export const OFFLINE_HOURS = 48;

export type SubmitResult =
  | { kind: "done"; key: string; task: string; proc: Proc; rows: [string, string][]; label: { code: string; name: string; meta: string } | null; msg: string; replay?: boolean }
  /** Something the worker can put right now, on the screen, before it is saved. */
  | { kind: "failed"; key: string; title: string; text: string; fix: string; step: string | null }
  /** Received, safe, and with the Production Head — not in the ERP yet. */
  | { kind: "held"; key: string; task: string; proc: Proc; title: string; text: string; replay?: boolean }
  /** Not received: the phone keeps it and sends again by itself. Never shown as an error. */
  | { kind: "retry"; key: string; why: string };

/* The machine-stop reasons and damage reasons, as the design lists them. */
export const DOWN: [string, string][] = [
  ["Breakdown", "wrench"],
  ["No material", "box"],
  ["Power cut", "bolt"],
  ["Cleaning", "drop"],
  ["Changing product", "sync"],
  ["Waiting for quality", "clock"],
];
export const REJ = ["Leaking", "Dented", "Not full", "Label wrong"];
export const CHECK_ITEMS: [string, string][] = [
  ["seal", "Every drum and box is sealed"],
  ["labels", "Labels match the order"],
  ["clean", "No leaks, truck is clean and dry"],
  ["papers", "Bill and challan are in the truck"],
];

export const STEPS: Record<Proc, string[]> = {
  /* No "How much was made" step: the materials already match the sheet drum by drum, so what was made is what was poured. "output" stays a step key only so a draft from an older page still reads. */
  mixing: ["identify", "team", "materials", "review"],
  /* Dec 2026: the base liquid, the product and the cans are chosen before the
     job opens (or on "Is this correct?" for a given task), and empty cans and
     boxes are taken oldest first, so the scan-the-liquid, can-size,
     scan-the-cans and count steps went. "sfg", "pack" and "count" stay step
     keys only so a draft from an older page still reads. */
  filling: ["identify", "team", "fbox", "review"],
  packing: ["identify", "team", "fglot", "boxes", "review"],
  dispatch: ["order", "load", "checklist", "team", "review"],
};

/** A lorry's loading job: scan every box, who loaded, check and send — the transport was chosen on Home. */
export const LORRY_STEPS = ["load", "team", "review"];

/* ---------------------------------------------------------------- empty drums
 * EMPTY DRUM ENTRY: the phone scans a drum's GRN/lot label once the drum is
 * empty and sends its weight. The server decides everything — whose drum it
 * is, which drum of the lot, whether the weight is believable — and these are
 * the shapes it answers in (lib/erp/drums.ts does the work).
 * ------------------------------------------------------------------------- */

export type DrumLotView = {
  code: string;
  lotNo: string;
  material: string;
  supplier: string;
  pr: number;
  godown: string;
  ownership: "mahek" | "returnable" | null;
  ownershipLabel: string;
  declaredKg: number | null;
  /** Drums the GRN brought in; null where it recorded none. */
  drums: number | null;
  recorded: number;
  nextSeq: number;
  /** The last drum of this lot recorded empty, and whether that was recent enough to ask "a different drum?". */
  last: { seq: number | null; at: string; by: string | null } | null;
  recent: boolean;
};

export type DrumExisting = { label: string; seq: number | null; status: string; kg: number | null; at: string };

export type DrumLookup =
  | { ok: true; lot: DrumLotView; limits: { minKg: number; maxKg: number } }
  | { ok: false; title: string; text: string; fix: string; existing?: DrumExisting[] };

export type DrumSaved = {
  label: string;
  seq: number | null;
  drums: number | null;
  lotNo: string;
  material: string;
  supplier: string;
  statusLabel: string;
  ownership: "mahek" | "returnable" | null;
  declaredKg: number | null;
  actualKg: number;
  varianceKg: number | null;
  reviewReason: string | null;
};

export type DrumSave =
  | { ok: true; drum: DrumSaved; replay?: boolean }
  | { ok: false; kind: "confirm" | "weight" | "lot" | "notFound" | "signedOut" | "notAllowed"; title: string; text: string; fix: string; existing?: DrumExisting[] };

/* ---------------------------------------------------------------- loading boxes
 * A BOX LABEL ON THE LORRY. Packing prints a label per box (BX-…), and the
 * ERP's Dispatch desk counts a box onto an order only when it is scanned. The
 * loader scans it here instead of at the desk: the phone sends the code, the
 * ERP's own `scanOntoOrder` judges it and writes it (lib/factory/dispatch.ts),
 * so a box counted on the lorry is a box counted on the desk — one count.
 * ------------------------------------------------------------------------- */

export type LoadedBox = { id: string; lot: string; sku: string; at: string | null; by: string | null };

/** The order's boxes as the ERP holds them: every one scanned onto it, and how many per lot. */
export type LoadBoard = { order: string; boxes: LoadedBox[]; perLot: Record<string, number> };

/* ---------------------------------------------------------------- loading a lorry
 * LOADING IS BY TRANSPORTER, ITEM BY ITEM. A transporter's lorry takes the
 * goods of every Ready order typed with that transporter; the loader scans
 * what goes on and the server picks the order each box goes onto — one
 * whose allocated lot the box is from, then the soonest due — before the
 * ERP's Dispatch desk judges it there (lib/factory/lorry.ts). The loader
 * never picks an order and never sees one.
 * ------------------------------------------------------------------------- */

/** One item on a lorry: one SKU, added up over every order going with that transporter. */
export type LorryItem = {
  sku: string;
  label: string;
  /** "boxes" or "cans" — what is counted. */
  unit: string;
  target: number;
  loaded: number;
  /** How many orders want it. */
  orders: number;
  late: boolean;
  notBilled: boolean;
  /** Stock with no box ids: the lot label is scanned instead of each box. */
  byLot: boolean;
};

export type Lorry = {
  /** "L:" + the transporter's name folded (spacing and capitals ignored); "L:" alone is no transporter named. */
  key: string;
  /** As typed on the order; null when nobody typed one. */
  name: string | null;
  items: LorryItem[];
  target: number;
  loaded: number;
  /** Orders it covers — a count; the loader is never shown an order. */
  orders: number;
  /** Items late against their dispatch day. */
  late: number;
  /** The earliest dispatch day among its lines, YYYY-MM-DD. */
  due: string | null;
  /** The loading job already running for it, and who is in charge of it. */
  task: string | null;
  loader: string | null;
  /** Everything is on and the loading was sent today: waiting on the office to verify, nothing for a loader to do. */
  sent?: boolean;
};

/** A box on the lorry, with the dispatch sticker it was paired with where its order has stickers. */
export type LorryBox = { id: string; sku: string; lot: string; sticker?: string | null };
export type LorryOverride = { id: string; unit: string; ordered: string; scanned: string; reason: string; status: string; by: string | null; mine: boolean; decidedBy: string | null; note: string | null };
/**
 * An order on the lorry whose dispatch stickers carry ids: how many of its
 * stickers are on, and the numbers of the ones still off — "missing 4, 9" is
 * how a box left on the floor is found before the lorry goes.
 */
export type LorryStickers = { orderNo: number; party: string; total: number; loaded: number; missing: number[] };
export type LorryBoard = { lorry: Lorry | null; boxes: LorryBox[]; overrides: LorryOverride[]; canDecide: boolean; stickers?: LorryStickers[] };

/**
 * HALF A PAIR. An order with dispatch stickers is loaded by scanning a box AND
 * its sticker, in either order. The first of the two is held here — on the
 * phone, sent back with the next scan — and the server says what it is
 * waiting for. Nothing is written until both are in.
 */
export type LorryHalf = { kind: "box" | "sticker"; code: string; says: string };

export type LorryScan =
  /* `stale`: the scan changed what the phone's factory data says (a lot allocated, a job made), and the phone fetches it in the background rather than the scan waiting for it. */
  | { ok: true; code: string; tone: "ok" | "warn"; title: string; message: string; board: LorryBoard; task: string; data: FactoryData | null; stale?: boolean; half?: LorryHalf | null }
  | { ok: false; code: string; title: string; text: string; fix: string; board: LorryBoard | null; task: string | null; override: { sku: string; label: string }[] | null; repeat?: boolean; half?: LorryHalf | null };

/** One label read on the lorry, as the phone queued it: its own id, so a resend is never judged twice. */
export type LorryScanIn = { id: string; code: string; at?: string | null; local?: LorryLocal | null; held?: string | null };
/** What the phone's own judgement said of a scan (`lorry-judge.ts`), sent beside it while the server still decides — shadow mode. */
export type LorryLocal = { result: string; line: string | null; why: string; us: number; packAt: string };
/** How a batch is judged. `follow`: the offline-first phone — every scan judged, the phone's refusals recorded and never counted. */
export type LorryBatchOpts = { follow?: boolean };
/** A scan's answer inside a batch: the single scan's answer without the board, which comes once for the batch. */
export type LorryBatchResult =
  | (Omit<Extract<LorryScan, { ok: true }>, "board" | "data"> & { id: string })
  | (Omit<Extract<LorryScan, { ok: false }>, "board"> & { id: string });
/**
 * Every queued scan judged in one round trip, in order. Judging stops at the
 * first refusal, as one-at-a-time did: `notJudged` are the scans behind it,
 * which the loader is told to scan again once they have seen why.
 */
export type LorryBatch = {
  results: LorryBatchResult[];
  notJudged: string[];
  board: LorryBoard | null;
  data: FactoryData | null;
  /** The lorry's job once a scan has made it. */
  task: string | null;
  /** The half of a pair the phone holds after the last scan judged. */
  half: LorryHalf | null;
};

/** A box scanned on Home: which lorries still need its item. */
export type LorryFind =
  | { ok: true; code: string; name: string; lorries: { key: string; name: string | null; need: number }[] }
  | { ok: false; title: string; text: string; fix: string };

export type BoxScan =
  | { ok: true; code: string; message: string; board: LoadBoard; data: FactoryData | null; stale?: boolean }
  | { ok: false; code: string; title: string; text: string; fix: string; board: LoadBoard | null; repeat?: boolean };

/** What a box label is, for the home scan. */
export type BoxInfo = { ok: true; line: string } | { ok: false; title: string; text: string; fix: string };

/* ---------------------------------------------------------------- the LRs
 * THE DISPATCH TEAM UPLOADS THE LR FROM THE PHONE IT IS STANDING WITH. The
 * same register the ERP's Upload LRs button writes (lib/erp/logistics.ts
 * `uploadLrs`): logistics attaches it to its bills on the LR desk, which is
 * where a customer is told — never from the floor.
 * ------------------------------------------------------------------------- */

export type LrFields = {
  lrNo: string | null;
  /** YYYY-MM-DD */
  lrDate: string | null;
  transporter: string | null;
  destination: string | null;
  packages: number | null;
  freightTerm: string | null;
  freightRupees: number | null;
};

export type LrRecent = { id: string; lrNo: string | null; lrDate: string | null; transporter: string | null; destination: string | null; packages: number | null; status: string; bills: number; uploadedBy: string | null };

export type LrKit = { ok: true; transporters: string[]; canRead: boolean; recent: LrRecent[]; terms: string[] } | { ok: false; title: string; text: string; fix: string };

/** Up to `LR_BATCH_MAX` photos stored in one press — each its own photo-only LR on the desk. */
export const LR_BATCH_MAX = 20;

/**
 * What the phone lets somebody pick for one upload (0301). Below the server's
 * ceiling on purpose: an APK already in the field still sends up to
 * LR_BATCH_MAX, and the server must go on taking it.
 */
export const LR_PICK_MAX = 10;

/** The most batches one mixing job can hold — Give a task, Start a mixing batch and the batch sheet alike. */
export const MIX_BATCH_MAX = 10;
/** The fewest: half a batch. Mahek mixes part batches (Dec 2026). */
export const MIX_BATCH_MIN = 0.5;
/** Batches go in quarters — 0.5, 0.75, 1, 1.25 … 10. The − / + buttons move by this. */
export const MIX_BATCH_STEP = 0.25;

export type LrBatchSave =
  | { ok: true; ids: string[]; stored: number; already: number; refused: number; reading: boolean; msg: string; recent: LrRecent[] }
  | { ok: false; title: string; text: string; fix: string };

export type LrReading =
  | { ok: true; readingId: string; fields: LrFields; check: boolean; notes: string[] }
  | { ok: false; text: string };

export type LrSave =
  | { ok: true; id: string; msg: string; replay?: boolean; recent: LrRecent[] }
  | { ok: false; title: string; text: string; fix: string; field?: string };

/* ---------------------------------------------------------------- stock checks
 * ANYBODY ON THE FLOOR CHECKS ANY STOCK, AT ANY TIME, BLIND. The phone lists
 * every item at the person's godown — raw materials, semi-finished, filled
 * cans, packed boxes — and the counts the office asked for on top. Nothing
 * about the book is sent before the figure: the server reads and snapshots
 * the book at the moment of saving (`lib/erp/floor-checks.ts`, and the ERP's
 * own `submitCount` for an office count), says whether the two match, and on
 * a mismatch asks — optionally — why. A mismatch waits for the office on the
 * ERP dashboard and on Stock accuracy → Stock checks.
 * ------------------------------------------------------------------------- */

export type CheckStage = "rm" | "sfg" | "fg" | "pack";
export type CheckUnit = "Ltr" | "Pcs" | "Cans" | "Boxes";

/** A count the office asked for (ERP → Stock accuracy → To count). */
export type CountTask = {
  id: string;
  /** SC-12 */
  no: string;
  item: string;
  godown: string;
  unit: CheckUnit;
  /** YYYY-MM-DD */
  due: string;
  overdue: boolean;
  kind: string;
  reason: string;
  /** An independent recount of a red flag. */
  recount: boolean;
  /** Opened because somebody asked to buy this item. */
  forPurchase: boolean;
  /** Why this person may not count it, said in words; null when they may. */
  blocked: string | null;
};

/** Any item the floor may check. `here` only orders the list — it never carries a quantity. */
export type CheckItem = {
  stage: CheckStage;
  id: string;
  name: string;
  unit: CheckUnit;
  here: boolean;
  checkedToday: { matched: boolean; by: string; at: string } | null;
};

export type StockKit =
  /** `stages` are the kinds this person's departments may check; absent from an older server, read as all four. */
  | { ok: true; godown: string; office: CountTask[]; items: CheckItem[]; stages?: CheckStage[] }
  | { ok: false; title: string; text: string; fix: string };

export type StockCheckInput = { stage: CheckStage; itemId: string; qty: number | null; bin?: string | null; key: string };
export type CountInput = { id: string; qty: number | null; bin?: string | null; lot?: string | null };

export type StockSave =
  | {
      ok: true;
      /** `check` — a check the person chose; `count` — a count the office asked for. */
      kind: "check" | "count";
      id: string;
      no: string | null;
      item: string;
      unit: CheckUnit;
      qty: number;
      /** The book it was held against, read when the figure arrived. */
      book: number | null;
      difference: number | null;
      matched: boolean;
      message: string;
      replay?: boolean;
    }
  | { ok: false; kind: "qty" | "notOpen" | "notAllowed" | "signedOut" | "item"; title: string; text: string; fix: string };

/* ---------------------------------------------------------------- SFG quality check
 *
 * Deciding an SFG lot's QC from the phone — the same decision as ERP → SFG
 * batches → Approve / Reject, with the same Testing-list checks
 * (lib/factory/qc.ts does the work). The phone draws the tests the server
 * sends; the server reads the answers against the list again.
 */
export type QcVerdict = "Pending" | "Approved" | "Rejected";
export type QcLot = {
  lot: string;
  product: string;
  /** The day the lot was made, "YYYY-MM-DD". */
  made: string;
  litres: number;
  godown: string;
  status: QcVerdict;
  /** The checks recorded with the last decision, by test name. */
  tests: Record<string, "Pass" | "Fail">;
  /** The tests to ask for this lot: its product's Testing list. Absent from an older server, when the kit's list is asked. */
  asks?: string[];
  note: string | null;
  by: string | null;
};
export type QcKit =
  | { ok: true; tests: string[]; waiting: QcLot[]; decided: QcLot[] }
  | { ok: false; title: string; text: string; fix: string };
export type QcInput = { lot: string; verdict: "Approved" | "Rejected"; results: Record<string, string>; note: string | null };
export type QcSave =
  | { ok: true; msg: string; lot: QcLot }
  | { ok: false; title: string; text: string; fix: string; test?: string };

/* ---------------------------------------------------------------- lot testing
 *
 * The ERP's Purchase → Lot testing on the phone: the same queue (To test ·
 * To verify · Verified · Failed), the same evidence per test, saved and
 * decided by the ERP's own handlers under the person's own ERP access
 * (`lib/factory/lot-test.ts`). Needs the network, like Quality check.
 */

export type LtBucket = "toTest" | "toVerify" | "verified" | "failed";
/** One piece of evidence a lot's tests ask for — a photo, a reading, or the smell. */
export type LtField = { k: string; l: string; t: "photo" | "num" | "select"; test: string; opts?: string[]; min?: number; max?: number; req: boolean };
export type LtLot = {
  /** The inward line's id while nothing is recorded (To test), the test's id after. */
  id: string;
  bucket: LtBucket;
  /** The lot number, "ASTOL-15". */
  lot: string;
  item: string;
  /** "PR-15 · PO-2 · Asian Solvents" */
  line: string;
  /** "200 Litre", or "" */
  qty: string;
  godown: string;
  /** When it arrived, ISO. */
  received: string;
  /** "3 hours" while it waits; null once decided. */
  waiting: string | null;
  late: boolean;
  tests: string[];
  fields: LtField[];
  /** The evidence as stored, by field key: photo ids, the readings, the smell — and `video`, kept as it is. */
  values: Record<string, string>;
  /** What the verifier still needs, in words ("pH photo"). */
  missing: string[];
  tester: string | null;
  /** "YYYY-MM-DD" */
  date: string | null;
  remark: string | null;
};
export type LtKit =
  | { ok: true; today: string; canRecord: boolean; canEdit: boolean; canVerify: boolean; verifyWhy: string; toTest: LtLot[]; toVerify: LtLot[]; decided: LtLot[] }
  | { ok: false; title: string; text: string; fix: string };
export type LtInput = { id: string; bucket: LtBucket; values: Record<string, string>; remark: string | null };
export type LtSave = { ok: true; msg: string } | { ok: false; title: string; text: string; fix: string; field?: string };

/* ---------------------------------------------------------------- purchase requirements
 *
 * The in-charge of Mixing, Refilling or Packing asks the office to buy what
 * the department needs, from the phone. Each item is COUNTED before it is
 * asked for: the phone never shows the book, and the figure goes to the ERP
 * as the requirement's blind stock check (`lib/factory/purchase.ts`).
 */

/** The three floor departments that buy anything. */
export const REQ_DEPTS = ["mixing", "filling", "packing"] as const;
export type ReqDept = (typeof REQ_DEPTS)[number];

export type ReqItem = {
  id: string;
  name: string;
  /** The item master's category: Chemical, Can, Drum, Box, Stationary. */
  cat: string;
  /** What a count is made in — litres or pieces. Read only by an APK from before the count left the requirement. */
  countUnit: "L" | "pcs";
  /** What it is bought in. */
  buyUnit: string;
  /** How it is bought, in words: "On the Quotation manager", "Direct from Shree Chem". */
  how: string;
  /** Asked for by this department in the last 90 days — drawn first. */
  recent: boolean;
  /** An open requirement already asking for it here, e.g. "REQ-141". */
  openReq: string | null;
};

export type ReqLine = {
  id: string;
  item: string;
  qty: number;
  unit: string;
  /** The ERP's stage, in its words: "Create PO", "Waiting for PO number", "Waiting for goods", "Received". */
  stage: string;
  /** Index into `steps`; −1 cancelled; steps.length done. */
  step: number;
  /** What happens next, in a sentence. */
  next: string;
  /**
   * What the requester counted, and what came of it — never the book. Only an
   * APK from before the count left the requirement (Nov 2026) ever counts, and
   * only it draws these.
   */
  counted: number | null;
  countUnit: "L" | "pcs";
  countState: "matched" | "flagged" | "waiting" | null;
  /** May the in-charge cancel it here; else why not. */
  cancel: { ok: true } | { ok: false; why: string } | null;
  /** The PO it is on, e.g. "PO-311", and who it is bought from — once there is one. */
  po: string | null;
  vendor: string | null;
  /** Received so far against the PO, in the requirement's unit. */
  received: number | null;
};

export type ReqCard = {
  no: string;
  dept: ReqDept;
  priority: "Urgent" | "Medium" | "For Stock";
  date: string;
  requiredBy: string | null;
  godown: string;
  by: string | null;
  remarks: string | null;
  state: "open" | "received" | "cancelled";
  lines: ReqLine[];
};

export type ReqKit =
  | {
      ok: true;
      godown: string;
      today: string;
      /** The steps every item goes through, in order. */
      steps: string[];
      depts: { key: ReqDept; label: string; items: ReqItem[] }[];
      reqs: ReqCard[];
    }
  | { ok: false; title: string; text: string; fix: string };

export type ReqInput = {
  /** Minted on the phone when the requirement is started; a resend answers from the first save. */
  key: string;
  dept: ReqDept;
  requiredBy: string;
  priority: "Urgent" | "Medium" | "For Stock";
  remarks?: string | null;
  /** `counted` comes only from an APK from before the count left the requirement; a current phone sends what to buy and nothing else. */
  lines: { itemId: string; counted?: number | null; need: number }[];
};

export type ReqSave =
  | {
      ok: true;
      no: string;
      /** `counted` and `verdict` only where the phone counted (an older APK). */
      lines: { item: string; qty: number; unit: string; counted?: number; countUnit: "L" | "pcs"; verdict?: "matched" | "flagged" | "skipped" }[];
      next: string[];
      replay?: boolean;
    }
  | { ok: false; title: string; text: string; fix: string; line?: number };

/**
 * What a factory phone says about itself every few minutes (`deviceReport`):
 * read by the Admin Console's Factory handsets page. Every field is the
 * phone's own reading and any may be missing — an older build, a permission
 * not asked yet — so each is optional and a missing one is stored as unknown.
 */
export type FactoryDeviceReport = {
  /** Minted once per install. */
  deviceId: string;
  /** The phone's clock when it sent this, for the clock skew. */
  sentAt?: string | null;
  appVersion?: string | null;
  appBuild?: string | null;
  updateId?: string | null;
  updateCreatedAt?: string | null;
  runtime?: string | null;
  channel?: string | null;
  embedded?: boolean | null;
  os?: string | null;
  osVersion?: string | null;
  apiLevel?: number | null;
  brand?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  network?: string | null;
  internet?: boolean | null;
  queuePending?: number | null;
  queueHeld?: number | null;
  queueOldestAt?: string | null;
  camera?: string | null;
  screen?: string | null;
  fontScale?: number | null;
  lang?: string | null;
};

/* ------------------------------------------------------------ my history */

/** What kind of thing a history line is — it picks the icon and feeds the day's counts. */
export type HistoryKind = "in" | "job" | "work" | "load" | "stock" | "buy" | "problem";
/** One thing the person did, as the audit trail recorded it. `at` is an ISO instant. */
export type HistoryItem = { at: string; kind: HistoryKind; text: string };
/** One mixing, filling or packing job the person saved: its card, and what opening it shows. */
export type HistoryMade = {
  id: string;
  at: string;
  proc: "mixing" | "filling" | "packing";
  /** The product. */
  name: string;
  qty: number;
  /** "L", "cans", "drums" or "boxes". */
  unit: string;
  lot: string | null;
  /** Mixing only: what quality has said about the lot, whoever said it. */
  status: "Approved" | "Rejected" | "Waiting for quality" | null;
  facts: [string, string][];
  /** What went into it. `qty` is empty where the job did not record one. */
  used: { name: string; lot: string; qty: string }[];
  /** [what happened, ISO instant] */
  times: [string, string][];
};
/** The boxes the person put on one order that day, and are still on it. */
export type HistoryOrder = {
  order: number;
  from: string;
  at: string;
  transporter: string | null;
  city: string | null;
  boxes: { code: string; sticker: string | null; at: string }[];
};
/** The day grouped by what was made and what was loaded. `other` is every line not shown on a card. */
export type HistoryWork = { made: HistoryMade[]; orders: HistoryOrder[]; other: HistoryItem[] };

/**
 * One day of somebody's own work, newest first. `today` is the floor's date
 * (Asia/Kolkata), so the phone steps back and forward from the server's day
 * rather than its own clock. `more` means the day was cut at the cap.
 */
export type HistoryDay =
  | {
      ok: true;
      day: string;
      today: string;
      items: HistoryItem[];
      more: boolean;
      /** Absent from an older server, which the phone answers with the plain list. */
      work?: HistoryWork;
    }
  | { ok: false; error: string };

/** How far back the history screen reaches. */
export const HISTORY_DAYS = 30;

/** The audit action -> the kind of line it is. Anything unnamed is ordinary work. */
export function historyKind(action: string): HistoryKind {
  const a = action.replace(/^factory\./, "");
  if (a === "sign-in" || a === "sign-out" || a === "pin" || a === "pin-locked") return "in";
  if (a.endsWith(".save")) return "job";
  if (a.startsWith("dispatch.")) return "load";
  if (a === "stockCheck" || a === "stockCount" || a === "drum.empty") return "stock";
  if (a.startsWith("requirement.")) return "buy";
  if (a === "issue" || a === "downtime" || a === "held" || a === "correction.ask") return "problem";
  return "work";
}

/* ---------------------------------------------------------- reached transporter
 *
 * Logistics → To transporter on the phone: the bills that left this godown and
 * are on their way to a transporter, by transporter, with each transporter's
 * godown pins, so the phone can put the one the loader is standing at on top
 * and check the 500 m itself before the server checks it again
 * (`lib/factory/reach-rules.ts`, `lib/factory/reach-transporter.ts`).
 */
export type RtBill = { id: string; billNo: string | null; orderNo: number; party: string; city: string | null; boxes: number | null; litres: number | null; dueOn: string | null };
export type RtGodown = { id: string; label: string; place: string | null; lat: number | null; lng: number | null };
export type RtGroup = {
  /** The transporter as the bills name it, lower-cased (`transporterKeyOf`). */
  key: string;
  name: string;
  /** Null: typed on the bills but not on Logistics → Transporters, so it has no godowns to pin. */
  transporterId: string | null;
  phone: string | null;
  godowns: RtGodown[];
  bills: RtBill[];
  /** This person's own open "send to supervisor" for it, if any. */
  asked: { at: string } | null;
};
export type RtKit =
  | { ok: true; radiusM: number; accuracyM: number; pinAccuracyM: number; groups: RtGroup[] }
  | { ok: false; title: string; text: string; fix: string };
export type RtFix = { lat: number; lng: number; accuracyM: number };
export type RtMarkInput = {
  /** The group's key. */
  transporter: string;
  ids: string[];
  fix: RtFix;
  /** Save this position as a godown's pin first: an existing godown with none, or a new one (`godownId` null) named `label`. */
  pin?: { godownId: string | null; label?: string | null } | null;
};
export type RtMarkSave =
  | { ok: true; msg: string; marked: number; already: number; by: string | null; godown: string | null; distanceM: number | null; pinned: boolean }
  | { ok: false; title: string; text: string; fix: string; distanceM?: number | null; godown?: string | null; kind?: "outside" | "weak" | "noPin" | "other" };
export type RtAskInput = { transporter: string; ids: string[]; fix: RtFix; godownId?: string | null; note?: string | null };
export type RtAskSave = { ok: true; msg: string } | { ok: false; title: string; text: string; fix: string };

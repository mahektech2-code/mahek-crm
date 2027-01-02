/* ---------------------------------------------------------------------------
 * The contract between an ERP screen's server loader and the generic client
 * screens (list, record dialog, form dialog, prompt, confirm).
 *
 * The server decides EVERYTHING that is a rule — which rows, which columns a
 * person's powers reveal, which actions a record offers and why one is not
 * available yet — and sends plain data. The client only draws it and asks the
 * server to act. That is what keeps a hidden button from being a permission.
 *
 * PURE and client-safe.
 * ------------------------------------------------------------------------- */
import { runCalc } from "./calc";

import { roundedTotal } from "@/lib/bill-round";
import { groupIndian, rupeesFromPaise, stamp } from "@/lib/format";
import { measureOfBase } from "./engines/uom";

/** Column types, from the design: bold, text, number, money, date, status, flags, phone, email, map, mono — and `at`, a moment (an ISO timestamp, drawn "19 Nov, 9:40 am" in the business's zone, sorted as it is stored). */
export type ColType = "b" | "t" | "n" | "m" | "d" | "s" | "f" | "ph" | "em" | "map" | "mono" | "at";

export type ColSpec = {
  k: string;
  l: string;
  t: ColType;
  /** Unit suffix for numbers, e.g. "%". */
  u?: string;
  /** Minimum width override in px. */
  w?: number;
  /** The row value drawn after a number as its unit, where units differ row by row ("1,500 Litre", "100 Pcs"). */
  uk?: string;
  /** The row value that, when set, says the date is late ("2 days late"): drawn after it, in red. */
  late?: string;
  /** A figure read beside the others, not first: drawn in the muted ink. */
  quiet?: boolean;
  /** The row value drawn after it in the ordinary ink when `late` is not set ("in 2 days", "today"). */
  after?: string;
  /**
   * The row value, 0–1, drawn as a progress bar before the text — how much of
   * a PO has arrived ("450 of 900"). The figure is the text; the bar only shows it.
   */
  bar?: string;
  /**
   * Money shown to the RUPEE, as Tally rounds a bill's final amount. Only how
   * it is SHOWN: the value stays exact, so a group's total is the exact sum
   * rounded once — the bill's own figure — and never a sum of rounded lines.
   */
  whole?: boolean;
  /** The row value drawn UNDER the cell's own, small and muted — an item's "PR-15 · PO-2 · Asian Solvents". Searched and exported with the row. */
  sub?: string;
  /** The row value that, when set, draws the cell in red — "2 days" waiting past its threshold. The rule is the server's. */
  alert?: string;
  /** The value is a comma-separated list drawn as small chips ("Smell, Density" → two chips). Still one text value to search, sort and export. */
  tags?: boolean;
  /** The row value the column is ORDERED by, where its own value is words that do not sort ("30 Oct – 3 Nov"). */
  sortKey?: string;
  /** What a blank value says instead of "—" — "Not Available" — on the row, in its filter and in the export. */
  empty?: string;
};

/**
 * A SECOND LEVEL under a list's group: rows sharing the value of `k` sit under
 * one heading naming it (`title`), which states each of `facts` once where
 * they all agree (`lib/erp/sub-group.ts`). Only while grouped; ungrouped, and
 * in the export, the list is flat with every column.
 */
export type SubGroupSpec = {
  /** The row value that identifies a sub-group. Not a column. */
  k: string;
  /** The row value the heading is named by. Not a column. */
  title: string;
  /** Columns the heading speaks for; a row draws its own only where the sub-group disagrees. `blank` is the word for no value. */
  facts: { k: string; blank: string }[];
  /** Columns the heading replaces outright while grouped. */
  hide?: string[];
};

/**
 * A figure summed (or averaged) over a list's group. `missing` is the words
 * for rows carrying no value — "without a weight" — and opts the aggregate
 * into counting them: a total over a group where some rows could not be
 * weighed is a part total, and the heading says so rather than printing it
 * as though it were the whole.
 */
export type ListAgg = { k: string; l: string; t?: "avg"; missing?: string };

/** A spec's aggregates as a list, whichever way it declared them. */
export const aggsOf = (agg: ListAgg | ListAgg[] | undefined): ListAgg[] => (agg == null ? [] : Array.isArray(agg) ? agg : [agg]);

/** A cell value. Money is PAISE; dates are ISO `YYYY-MM-DD`. */
export type CellValue = string | number | null;

export type RowField = {
  l: string;
  /** Display-ready text. */
  v: string;
  /** Calculated rather than typed. */
  der?: boolean;
};

export type Contact = { l: string; href: string };

/* ----------------------------------------------------------- form fields */

export type FieldType =
  | "text" | "num" | "date" | "select" | "area" | "derived" | "photo" | "video"
  | "multi" | "suggest"
  /** Free text that a barcode scanner types into, offering its options as it goes. */
  | "scan"
  /** A CSV file, read in the browser: the field's value is the file's text. */
  | "csv"
  /** A time of day, "HH:MM". */
  | "time"
  /** A map pin, "lat, lng": typed, picked on a map, or taken from here. */
  | "pin"
  /** One of a few options, drawn as buttons to tap rather than a dropdown. */
  | "pick";

/** A condition on another field of the same form: shown only while it holds. */
export type When =
  | { k: string; eq: string }
  | { k: string; in: string[] }
  | { k: string; notEmpty: true }
  | { k: string; includes: string }
  /** The value of `k`, looked up in the form's `data[map]`, is a list containing `has`. */
  | { k: string; map: string; has: string }
  /**
   * A named calculator (`registerCalc`) answers something — for a rule that
   * turns on figures rather than one value, like the GRN asking "is more
   * coming?" only when less than the PO arrived. It is handed the form's
   * values as both the header and the line.
   */
  | { calc: string };

export type FieldSpec = {
  k: string;
  l: string;
  t: FieldType;
  /** A section heading, drawn where it first changes down the form. */
  sec?: string;
  req?: boolean;
  /**
   * A select drawn as a box somebody TYPES into, however few its options —
   * the GRN's PO number is typed, never scrolled for. The text is the
   * placeholder.
   */
  typed?: string;
  /**
   * A select that also takes a value not in its list: typing one offers
   * "Add … as a new <noun>", and an optional field offers Clear. Its options
   * are what was used before, a shortcut rather than a rule — the server keeps
   * whatever was typed. The text is the noun ("name").
   */
  addNew?: string;
  /**
   * Draw no "Optional" tag beside a field that is not required — for a form
   * where nothing is, so saying it on every field says nothing.
   */
  untagged?: boolean;
  /**
   * A photo or video drawn as a square tile with its name inside, beside the
   * other tiles next to it — for a dialog that asks for several pictures at once.
   */
  tile?: boolean;
  /** A number typed into a large, centred box (hours and minutes). */
  big?: boolean;
  /** A multi drawn as round filled toggles in a tinted box — a choice of weekdays. */
  pills?: boolean;
  /** Stays on its section's page without counting towards how full the page is. */
  rides?: boolean;
  /** A short field that shares a row with the inline fields beside it. */
  inline?: boolean;
  /** Required only while this holds — "weight with drum" is needed for a kg item, not a litre one. */
  reqWhen?: When;
  /** Fixed options. */
  opts?: string[];
  /**
   * What each option is CALLED, where the option itself is a key — a person's
   * account id, which the form sends and nobody ever sees. A person picker
   * offers ids labelled with names, so a rename changes the label and never
   * what was chosen. An option missing here is shown as itself.
   */
  optLabels?: Record<string, string>;
  /** Options that depend on other fields' values: `{ by: "type", map: { Chemical: [...] } }`; a list of fields keys the map by their values joined with "|". */
  optsBy?: { by: string | string[]; map: Record<string, string[]> };
  hint?: string;
  /** Keep the hint written under the box instead of behind the i — only for a
   *  hint that changes what is typed (a format, a limit). Short, one line. */
  hintShown?: boolean;
  /** Default value on open. */
  def?: string;
  /**
   * Filled in when a field it depends on changes: `{ by: ["product", "item"],
   * map: { "Nano|Toluene": "200" } }` — header and line values both count, keys
   * joined with "|". No entry leaves the value as it was, unless `otherwise`
   * says what to put there instead; whatever is filled stays editable. A header
   * field filled this way moves the line fields that read it, so one pick can
   * fill a chain. The SFG batch's quantity per batch reads the recipe this way,
   * and an order line's rate reads the billing party's price list.
   *
   * `first`: the key is the first of `by` that is filled in, not all of them
   * joined — an order reads its delivery party, and the billing party only
   * where delivery is blank. It refills only when that key changes, so editing
   * a party the order is not reading leaves a hand-picked value alone.
   */
  fillBy?: { by: string[]; map: Record<string, string>; otherwise?: string; first?: boolean };
  when?: When;
  /** Numeric bounds, checked in the browser and again on the server. */
  min?: number;
  max?: number;
  /** For `derived`: a named calculator in `lib/erp/calc.ts`. */
  calc?: string;
  /** Multiline dictation microphone (AI-3). */
  mic?: boolean;
  /** Field may not be edited (shown for context). */
  readOnly?: boolean;
  /** Takes the whole row of the form rather than one column. */
  wide?: boolean;
  /** How sure an AI reading is of this value: high, check, or not found. */
  conf?: "high" | "check" | "not found";
  /**
   * A photo field's upload allowance, named rather than numbered: the upload
   * route maps it to a ceiling, so a browser cannot ask for a bigger one.
   * Absent is `attachments.maxSizeMb`.
   */
  upload?: "material-photo";
  /**
   * THE UNIT A QUANTITY IS TYPED IN (`engines/uom.ts`). A number field whose
   * figure is stored in a base unit — kg, litres, pieces — draws a unit
   * dropdown beside it, offering every unit of the units master of that kind
   * plus "Add a unit", and hands the form the figure already converted into
   * the base. Found from the label's bracket ("Quantity (litres)") where
   * nothing is said here. `base` names the base outright, `of` reads it from
   * another field of the form (the item's unit), `by`/`map` look it up the way
   * `fillBy` does. `false`: a number that is not a quantity of anything.
   */
  qtyUnit?: { base?: string; of?: string; by?: string[]; map?: Record<string, string> } | false;
  /** The base unit `qtyUnit` resolved to for the values on the form now (`resolveField`). */
  ub?: string;
};

export type FormSpec = {
  /** The screen key the form writes to; the server action re-checks it. */
  screen: string;
  /** Which form on the screen, for screens with several (`new`, `edit`). */
  id: string;
  title: string;
  sub?: string;
  submit: string;
  header: FieldSpec[];
  /** Multi-line documents (a PR, an SFG batch, an order). */
  line?: FieldSpec[];
  lineLabel?: string;
  /** Header fields naming a party: a pick with lookalikes asks "Similar Party Names Found" first. */
  confirmParty?: string[];
  /**
   * How the lines are drawn. `cards` (the default) is a block of fields per
   * line, right for a document of a few lines; `table` is one compact row per
   * line, for a document that runs to hundreds — a requirement of every item a
   * department needs. A table starts empty and drops rows left blank.
   */
  lineLayout?: "cards" | "table";
  /**
   * A table's way to add many lines at once: a search box that adds the item
   * picked as a new line, and a box to paste a list into ("Toluene, 200" a
   * row), matched against the same options. `field` is the line field picked
   * by; `qty` the one a pasted quantity fills.
   */
  lineAdd?: { field: string; qty?: string; placeholder?: string; pasteHint?: string };
  /** Data the calculators read (stock maps, rates). */
  data?: Record<string, unknown>;
  /** Initial values when opened from an action ("Add more" keeps the header). */
  init?: Record<string, string>;
  /** Record being edited, if any. */
  recordId?: string;
  /** Asks "are you sure" with this text (placeholders `{field}` filled). */
  confirm?: string;
  /** Lines to start with (an AI draft, a copied document). */
  initLines?: Record<string, string>[];
  /**
   * Lines that a header field brings with it: picking `by` replaces the lines
   * with `map[value]`, the way picking an SFG product lays out its recipe. Lines
   * nobody has touched are replaced without a word; lines somebody typed into
   * are replaced only after a confirm. `set` fills header fields still empty
   * (one batch) when a list is laid out. A value with no entry leaves the lines.
   */
  linesFrom?: { by: string; map: Record<string, Record<string, string>[]>; set?: Record<string, string> };
  /**
   * A form drawn by its own dialog rather than field by field. `grn`: the goods
   * receipt that starts from the item that arrived (`engines/grn-pick.ts`) —
   * search the item, pick the open PO line, then the ordinary line fields.
   */
  flow?: "grn";
  /** What an AI reading was read from, shown beside the proposed values. */
  evidence?: { images?: string[]; text?: string; flags?: { tone: Tone; text: string }[]; note?: string };
  /**
   * A compact Review page: the header fields named in `fields` in one row, the
   * lines as a table of `lineCols` (and an Amount where `amount` names the
   * quantity, rate in rupees and discount %), then a duplicate warning and a
   * notice. `dup` lists the open documents this one might repeat: same party,
   * same date and exactly the same items and quantities.
   */
  review?: {
    fields?: string[];
    lineCols?: string[];
    amount?: { qty: string; rate: string; discount?: string };
    notice?: string;
    dup?: {
      party: string;
      date: string;
      item: string;
      qty: string;
      against: { label: string; party: string; date: string; lines: [string, number][] }[];
    };
  };
};

/* ---------------------------------------------------------------- actions */

export type PromptSpec = {
  /**
   * HRMS grace time: the days the dialog is about to change, so it can say
   * what each becomes as the time is typed. A bulk prompt carries every day
   * that can take it and is narrowed to the ticked ids when opened.
   */
  preview?: import("@/lib/hrms/grace").GracePreview;
  title: string;
  sub?: string;
  submit: string;
  fields: FieldSpec[];
  init?: Record<string, string>;
};

/** An impact id naming one part of a record, chosen in a prompt (`ActionSpec.impact.withValue`). */
export function impactPart(id: string, part: string | undefined): string {
  return JSON.stringify([id, part ?? ""]);
}

/** The record id and the chosen part back out of `impactPart`, or null where it is not one. */
export function readImpactPart(id: string): [string, string] | null {
  try {
    const v = JSON.parse(id) as unknown;
    return Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && typeof v[1] === "string" ? [v[0], v[1]] : null;
  } catch {
    return null;
  }
}

/** What a list's own New form is asked for by, when it stayed on the server (`ListSpec.newFormLazy`). Never a module's action id: those are words. */
export const NEW_FORM_ACTION = "__new";

export type ActionSpec = {
  /** Stable id the server dispatches on. */
  id: string;
  l: string;
  /** The shorter words a list row's next-step button says ("Link PO no." for "Link PO number"). */
  short?: string;
  primary?: boolean;
  /** A primary drawn outlined on its row: the next step, but one that asks for something typed first. */
  soft?: boolean;
  /** An AI action (drawn distinctly; absent when AI is off). */
  ai?: boolean;
  /** Why it is not available yet; drawn disabled with this reason. */
  why?: string;
  /**
   * Held back because the person lacks the page's Edit or Delete tick
   * (`action-ticks.ts`): left out of a row's menu altogether, and drawn locked
   * with `why` in the opened record.
   */
  tickHidden?: boolean;
  /** "Are you sure" text, when the act needs one. */
  confirm?: string;
  /**
   * A delete or change that reaches other records: opens the impact modal
   * (`components/ui/impact-dialog.tsx`) in place of `confirm`, which lists
   * everything that moves with it across MahekOne and asks for the name to be
   * typed. The act receives the confirmation under `IMPACT_FIELD` and checks it
   * with `confirmImpact` before it writes.
   */
  impact?: {
    kind: string;
    id: string;
    /**
     * Where the prompt picks WHICH part of the record the act reverses (one QC
     * decision of a return, one match of a receipt), the prompt field naming
     * it: the report is asked for `impactPart(id, values[withValue])`, so it
     * describes the part chosen rather than the record in general.
     */
    withValue?: string;
  };
  /** Values to collect before acting. */
  prompt?: PromptSpec;
  /** Opens a form instead of acting directly (e.g. "Add more"). */
  form?: FormSpec;
  /**
   * Opens a form the server builds for this record on demand (an Edit whose
   * initial values are the record's own). The screen module's `formLoaders`
   * answers it under the same id.
   */
  loadsForm?: boolean;
  /** Navigates to a screen (e.g. "Open record"). */
  href?: string;
  /**
   * Started INSIDE the record: pressed on a row, the record opens and its
   * panel takes it from there (Create PO's three pages, the PO number box).
   * The panel runs the action itself, through the same handler.
   */
  opens?: boolean;
  /**
   * The act belongs to another screen's record — a requirement's "Receive
   * goods" is its PO's. Run (and its form loaded) as that screen's, on that id,
   * so the server checks that screen's grant and ticks.
   */
  on?: { screen: string; id: string };
  /**
   * Opens the Share window (`_ui/share-dialog.tsx`): how it goes, who it goes
   * to, the message. Its Send runs this action with `channel`, `to` (the ticked
   * keys, as JSON), `extra` (typed numbers or emails) and `message`, and the
   * action answers with a `ShareOutcome`.
   */
  share?: ShareSpec;
};

/** What the Share window offers for one record. */
export type ShareSpec = {
  title: string;
  sub?: string;
  /** The ways it may go, first one picked; each with a line saying what happens. */
  channels: { k: "whatsapp" | "email" | "link"; l: string; d: string }[];
  /** Who it may go to, from the record's own parties. */
  recipients: { key: string; name: string; tag?: string; whatsapp: string | null; email: string | null; checked: boolean }[];
  message: string;
  /** What travels with the message ("PO-411.pdf"), named under it. */
  attachment?: string;
  /** "WhatsApp to Vendor B · 18 Oct by Deepa". */
  last?: string;
};

/** What a share action answers with: one row per person, and the link. */
export type ShareOutcome = {
  link: string | null;
  /** The message as it went, link included — for Copy. */
  text: string;
  results: {
    recipient: string;
    address: string | null;
    /** sent: Wati or the mail provider took it. open: to be sent from the person's own app, through `href`. failed: `why`. */
    status: "sent" | "open" | "failed";
    href?: string;
    why?: string;
  }[];
};

/**
 * A button in the list's header that acts on the screen rather than on a
 * record ("Take my task", "Run now", "Import CSV"). It runs on the server
 * through the kit's `runTool`, perhaps after a prompt, and may answer with a
 * dialog (`ToolResult`) — the EOD message to send, an import preview.
 */
export type ToolSpec = {
  id: string;
  l: string;
  primary?: boolean;
  confirm?: string;
  prompt?: PromptSpec;
  /** Navigates instead of acting. */
  href?: string;
  /** Why it is not available (drawn disabled). */
  why?: string;
};

/** What a tool may answer with, beside a toast. Carried as the Result's data. */
export type ToolResult = {
  dialog?: {
    title: string;
    sub?: string;
    /** Preformatted text (a message to send, a report). */
    text?: string;
    /** Lines drawn one under another, each optionally toned (an import preview). */
    lines?: { text: string; tone?: Tone }[];
    /** A button that opens a link (WhatsApp, a file). */
    open?: { label: string; href: string };
    /** Offer to copy `text`. */
    copy?: boolean;
    /** A follow-up tool the dialog's primary button runs, with values. */
    next?: { tool: string; label: string; values?: Record<string, string> };
  };
  /** Navigate after success. */
  navigate?: string;
};

export type BulkSpec = {
  id: string;
  l: string;
  /**
   * Handled on the page rather than by the server: "printInvoices" opens the
   * Print invoices pop-up over the selection, "billingView" the invoice to make
   * in Tally, "combinedView" the ticked rows read together with what can be
   * done to them as a set (`combined-view.tsx`). "startInRecord" opens the
   * first ticked row that can take `fits` and starts that action in its record
   * with the other ticked rows chosen (Create one PO: Create PO with every
   * ticked requirement already on it).
   */
  client?: "printInvoices" | "billingView" | "combinedView" | "startInRecord";
  /**
   * Row values every ticked row must share for this to be offered at all —
   * `["pr"]` is "only while the ticks are one PR", `["party"]` one party. It is
   * what makes a selection's actions follow its shape: one PR's lines are
   * offered the PR's own work, several PRs only what each line can take on
   * its own. Judged only where every ticked row is in hand; otherwise the act
   * itself refuses a mixed selection.
   */
  same?: string[];
  /**
   * Offered only while every ticked row's value `k` is one of `in` — SFG QC
   * approve carries one dialog per product that has its own Testing list, and
   * another for the products that have none. Where not every ticked row is in
   * hand it cannot be judged, and the act itself refuses what it must.
   */
  only?: { k: string; in: string[] };
  /**
   * The selection IS one record of the `same` key — one PR — so pressing this
   * runs that record's own row action (`fits`, else this id) once, on the
   * first ticked row that can take it, rather than a bulk act on every row.
   * Transport & costs is once per PR: ticking a PR's three lines and setting
   * it three times would be the same cost three times over.
   */
  asRow?: boolean;
  /**
   * Which row action says whether a ticked row can take this — by default the
   * row action with this bulk action's own id. The selection bar offers the
   * bulk action only when at least one ticked row carries that action with
   * nothing in its `why`, and says how many when it is not all of them.
   * `false`: every row can, so it is always offered.
   */
  fits?: string | false;
  confirm?: string;
  /** Values to collect once for the whole selection. */
  prompt?: PromptSpec;
  /**
   * The impact modal for the whole selection, in place of `confirm`: the
   * selection is one record whose id is `impactBatchKey(ids)`
   * (`lib/impact/batch-key.ts`), and the bulk act checks the confirmation
   * against the same key, received under `IMPACT_FIELD`. A `prompt` is asked
   * first and its values travel with the confirmation.
   */
  impact?: { kind: string };
  /**
   * Navigates instead of acting: `href` with the ticked ids appended,
   * comma-separated — Print labels opens the label page over every ticked lot.
   */
  href?: string;
  /**
   * The button says a figure over the ticked rows: `l` carries `{n}`, the sum
   * of row value `k` over the ticked rows the page holds ("Print {n} labels"
   * over the drums of each lot).
   */
  countK?: string;
};

/**
 * The ticked rows of a list read as one thing — a goods receipt, a supplier's
 * bill — with the bulk actions that selection can take beside them. Every value
 * is the list's own row value, so the view and the table cannot disagree.
 */
export type CombinedSpec = {
  /** Columns of the table, in order. */
  cols: string[];
  /** Columns said once above the table, every different value listed — the suppliers, the PRs. */
  facts: string[];
  /** Figures under the table, worked out like the list's stat cards, over the ticked rows only. */
  totals: StatSpec[];
  /** A number column added up per value of another — weight per unit, since kg and litres do not add. */
  sumBy?: { k: string; by: string; l: string };
  /** What one of a `same` key is called in a sentence — `{ pr: "PR" }` reads "Tick one PR's rows". */
  words?: Record<string, string>;
};

/* -------------------------------------------------------------------- rows */

export type RecordFlow = {
  steps?: string[];
  /** The step now; steps.length when done; below 0 when stopped (cancelled, void). */
  step?: number;
  /** What the record waits on — the Next step card's line. Absent: no card. */
  next?: string;
  nextSub?: string;
  /** The row action the card's button runs; absent, the row's primary action. */
  act?: string;
  history?: { at: string; text: string; open?: boolean }[];
};

export type ListRow = {
  id: string;
  v: Record<string, CellValue>;
  flags: string[];
  /** Record dialog. */
  title?: string;
  header?: string;
  fields?: RowField[];
  contacts?: Contact[];
  actions?: ActionSpec[];
  /** "Created by X · 27 Sep, 10:14". */
  by?: string;
  /**
   * A Purchase record's flow (Nov 2026 design): the steps and where it is,
   * what it is waiting on (said on the Next step card beside the row's
   * primary action) and what happened to it. Read by the record dialog's
   * Purchase layout, which every Purchase page's pop-up shares.
   */
  record?: RecordFlow;
  /** Fields hidden by powers, as a count, so the record can say so. */
  hiddenFields?: number;
  /** Free-form panels a screen draws in the record (allocation, evidence…). */
  /** `covers`: column keys the panel already draws, left out of the record's field list. */
  panel?: { kind: string; data: unknown; covers?: string[]; whole?: boolean };
  /**
   * Said after the screen's name above the title ("Requirements · REQ-14").
   * With `panel.whole` the panel IS the record: it draws every fact itself, so
   * there is no Details tab and the status is said beside the title.
   */
  ref?: string;
  /**
   * The party the record is with, said after `ref` in bold ("Invoice 8812 ·
   * **Shree Ganesh Chemical**"). Set, the heading is `ref` and the party alone:
   * the screen's name is left out, because the reference already says what it is.
   */
  refParty?: string;
  /**
   * One labelled line drawn under the title and its status ("Name on bill:
   * **Shree Aaiji Traders**"). Left unset, nothing is drawn.
   */
  titleLine?: { l: string; v: string };
  /** More screen-drawn panels, each a tab after `panel` (an order's Invoice beside its Customer tracking). */
  panels?: { kind: string; data: unknown }[];
  /**
   * The rows FOLDED under this one (`ListSpec.fold`): a can's lots under its
   * item total. Each is a whole row, with every column, so the list's
   * "By lot" reading can draw it on its own and a click opens its own record.
   * Folded rows are searched with their total and never sorted apart from it.
   */
  sub?: ListRow[];
  /** What a folded row says in the first column, under its total ("Received 02 Sep"). */
  subLine?: string;
};

/**
 * One figure the selection bar adds up: the sum of a number column, or — `distinct`
 * — how many different values it holds (three orders among twelve lines).
 * `missing` names the rows with no value, so a total is never read as the whole.
 */
export type SelectSum = { k: string; l: string; one?: string; kind?: "sum" | "distinct"; missing?: string };

/**
 * One sub-tab: `in` the values it shows and `notIn` those it hides — of column
 * `k`, the chips column where it names none — and `flag` a flag every row it
 * shows carries. A sub-tab with none of them is All.
 */
export type ListSubtab = {
  id: string;
  l: string;
  k?: string;
  in?: string[];
  notIn?: string[];
  flag?: string;
  hint?: string;
  /** One line said under the sub-tabs while this one is open — how to work it. */
  line?: string;
  /** Read whole rather than through the list's period (work waiting now, or today's): the period picker is not drawn on it. */
  unwindowed?: boolean;
  /**
   * How the list reads while this sub-tab is open, where its rows are a
   * different thing from the others' — Goods in's Expected at the gate lists
   * PO lines still to come beside the receipts. Merged over the spec
   * (`specForSubtab`, list-query.ts) by the page, the export and the browser
   * alike, so a sub-tab's columns, groups and cards cannot drift apart.
   */
  view?: SubtabView;
  /**
   * The work WAITING, read whole: the period picker is not drawn on this
   * sub-tab and `note` says so. The loader must read these rows whatever the
   * window — a lot waiting a month is still waiting.
   */
  allTime?: boolean;
  /** One short line said at the right of the toolbar on this sub-tab ("Every lot waiting, oldest first"). */
  note?: string;
  /** This sub-tab's own default order, in place of the list's `sortDefault` — oldest first on a queue, newest first on a record. */
  sort?: [string, 1 | -1];
  /** Columns not drawn on this sub-tab, because they say nothing there (a print count on To print). Still in the record and the export. */
  hide?: string[];
};

/** What a sub-tab may read differently (`ListSubtab.view`). */
export type SubtabView = Partial<
  Pick<ListSpec, "cols" | "groups" | "groupHead" | "groupHeadStrong" | "groupSel" | "groupAction" | "groupNoCount" | "stats" | "filters" | "bulk" | "combined" | "selectSum" | "sortDefault" | "noDataLine" | "agg">
>;

export type ListSpec = {
  /** A second level inside each group (Bills: Party → PR). */
  subGroup?: SubGroupSpec;
  screen: string;
  cols: ColSpec[];
  /** Columns never drawn in the table that are still searched, filtered (name them in `filters`) and exported. */
  offScreen?: string[];
  /**
   * The row value each group's heading draws as invoice buttons: "y:<order>"
   * (a PDF is attached — view and print), "n:<order>" (billed, no PDF — a red
   * Add PDF), absent (not billed). Read off the group's first row.
   */
  groupInvoice?: string;
  /**
   * A print button on each group's heading that prints the whole group in
   * one go: `href` with the distinct values of row key `k` across the group
   * (every page of it, after the filters) appended, comma-separated. The
   * Stickers tab groups by transporter and prints every order the lorry takes.
   */
  groupPrint?: { k: string; l: string; href: string };
  /**
   * A button on each group's heading that runs the bulk action `id` (one of
   * `bulk`, so a missing tick takes it away with the bulk) over the group's
   * rows that can take it — every page of the group, after the filters and the
   * sub-tab. `l` carries `{n}`, how many rows that is, and `{noun}`, the
   * `groupNoun` that fits it ("Record bill for {n} {noun}" — "1 lot", "3
   * lots"); a group none of whose rows can take it draws no button.
   */
  groupBulk?: { id: string; l: string };
  /** What a group heading counts its rows as: ["lot", "lots"]. Rows, where unsaid. */
  groupNoun?: [string, string];
  /** Action ids drawn in a ⋯ menu at the end of every row (each row's own `actions` of those ids). */
  rowMenu?: string[];
  /** Leave the row count out of each group's heading — where the heading already says it ("4 open lines"). */
  groupNoCount?: boolean;
  /**
   * A button on each group's heading: the group's first row's action of this
   * id, run on that row — "Receive from Asian Solvents" on Goods in's
   * Expected at the gate opens one GRN with every open line of the group.
   * Its words are the action's own, its lock and reason too.
   */
  groupAction?: string;
  /**
   * Draw the rows as image cards instead of table rows: the same rows,
   * search, chips and paging, and a card opens the same record. `img` names
   * the row value holding the image's URL (empty draws a placeholder),
   * `title` the bold line, `lines` the muted ones beneath.
   */
  cards?: {
    img: string;
    title: string;
    lines: string[];
    empty: string;
    /** A video: the picture area is a navy frame with a play button. */
    play?: boolean;
    /** Offer a Cards / Table switch, so the table's columns and sorting stay a click away. */
    toggle?: boolean;
  };
  /**
   * Draw the rows as a conversation: senders down the left, their messages in
   * the middle, the picked message's draft and actions on the right. Always
   * offered beside the table, never instead of it.
   */
  chat?: { who: string; text: string; when: string; via: string };
  /** Columns withheld by a power, named so the screen can say which. */
  hidden: { l: string; power: string }[];
  groups?: string[];
  /**
   * Which groups come first, by the group's own heading ("Active"). Groups not
   * named follow, in the order their first row appears, which is also the
   * whole rule where this is unset.
   */
  groupOrder?: string[];
  /** Aggregate on each group — one, or several drawn side by side ("12 stickers · 480 kg"). */
  agg?: ListAgg | ListAgg[];
  groupSel?: boolean;
  /**
   * Columns that belong to the GROUP rather than the line — an SFG batch's
   * date, product and QC are one fact about the batch, however many lots it
   * drew. While grouped they are drawn once in the group's header and left
   * out of its rows; ungrouped, the list is flat and carries them on every
   * line as before.
   */
  groupHead?: string[];
  /** Header facts whose VALUE is drawn bold — the ones somebody reads a group by. */
  groupHeadStrong?: string[];
  /** A header fact left out when it says the same as another: { delivery: "billing" }. */
  groupHeadUnlessSame?: Record<string, string>;
  chips?: string;
  /**
   * SUB-TABS over the chips column, drawn as a segmented row above the list:
   * each a named set of its values (or a flag). The first is what the screen
   * opens on, so a list opens on the work waiting, not on everything.
   */
  subtabs?: ListSubtab[];
  /**
   * The figure cards above the list (`StatSpec`), worked out on the server over
   * every row the filters reach. Absent: a Total card and one per `agg`.
   */
  stats?: StatSpec[];
  /**
   * Columns offered as filters on the toolbar: one "All …" select each, its
   * choices the values the column draws, counted. A key not among `cols` (a
   * column withheld by a power) is simply not offered.
   */
  filters?: string[];
  /**
   * Every drawn column heading carries an Excel-style filter: a funnel that
   * opens the column's values, counted, to tick — or a min/max on a number
   * column. Applied on the server with the rest of the reading (`list-query.ts`).
   */
  colFilters?: boolean;
  /**
   * What the selection bar adds up over the ticked rows ("1,240 kg · 86 boxes ·
   * 3 orders"). Naming any draws a checkbox on every row even where the list
   * has no bulk action — ticking is then for reading the totals.
   */
  selectSum?: SelectSum[];
  sortDefault?: [string, 1 | -1];
  bulk?: BulkSpec[];
  /** How the "Combined view" pop-up reads the ticked rows together (`combined-view.tsx`). */
  combined?: CombinedSpec;
  /** Key of the godown column the godown filter applies to. */
  godownKey?: string;
  /** Line under the toolbar when the list is scoped to the working godown. */
  scopedLine?: string;
  newForm?: FormSpec;
  /**
   * The New form was too heavy to send with the list (`lazy-forms.ts`): the
   * button asks the server for it under `NEW_FORM_ACTION` when pressed.
   */
  newFormLazy?: boolean;
  newLabel?: string;
  /**
   * "+ New ▾": every kind of record the screen can start, each opening its
   * form on its own tab. Drawn in place of the single New button.
   */
  newMenu?: { l: string; sub?: string; href: string }[];
  /**
   * A row of figures above the list, read left to right with an operator
   * between them — an account statement's Opening + In − Out = Closing.
   */
  strip?: { l: string; v: string; op?: "+" | "−" | "="; tone?: "danger" | "success" }[];
  /** Header buttons that act on the screen (see ToolSpec). */
  tools?: ToolSpec[];
  readOnly?: boolean;
  noDataLine?: string;
  /**
   * Some rows carry their parts folded under them (`ListRow.sub`), and the
   * toolbar offers both readings: `whole` (the totals, each opening onto its
   * parts) and `parts` (every part a row of its own, as `?parts=1`). `l` names
   * what is folded; `note` is said under the toolbar while totals are shown.
   */
  fold?: { l: string; whole: string; parts: string; note?: string };
};

/**
 * ONE FIGURE CARD above a list. `kind` says what is worked out — rows counted
 * (the default), distinct values of `k`, or the sum or average of `k` — over
 * the rows the filters reach, narrowed by `where` to the rows whose column
 * shows one of those values or that carry a flag. A card naming a column the
 * person's powers withhold is not drawn at all. Money is read off the
 * column's own type, so a card can never print paise as rupees.
 */
export type StatSpec = {
  l: string;
  kind?: "count" | "distinct" | "sum" | "avg";
  k?: string;
  where?: { k: string; in: string[] } | { flag: string };
  /** Unit after a number ("kg", "L", "cans"). */
  u?: string;
  /** Words for rows with no value — "without a weight". Counted and said, never added as zero. */
  missing?: string;
  tone?: Tone;
};

/* ------------------------------------------------------------------ tones */

export type Tone = "success" | "danger" | "warn" | "info" | "brand" | "neutral" | "muted";

export const TONES: Record<Tone, [string, string]> = {
  success: ["#E9F5EE", "#1D7A45"],
  danger: ["#FCECEC", "#B3261E"],
  warn: ["#FDF6E7", "#8A5C05"],
  info: ["#EDF2FC", "#2B5CBF"],
  brand: ["#F1ECFF", "#5223E0"],
  neutral: ["#EDEFF3", "#3D4453"],
  muted: ["#F7F8FA", "#6B7385"],
};

/** The tone a status value is drawn in, wherever it appears. */
export const ST_TONE: Record<string, Tone> = {
  "Held until tested": "warn", Released: "success", "Held — failed": "danger",
  "Under Process": "info", Ready: "success", Today: "brand", Tomorrow: "neutral", Delay: "danger",
  "Hold From Office": "warn", Cancel: "muted", Pending: "warn", Verified: "success", Verify: "success",
  "Not Verified": "danger", "Not verified": "warn", "Not Verify": "warn", Active: "success", Deactive: "muted",
  Inactive: "muted", Retired: "muted", Accepted: "success", Rejected: "danger", Requested: "warn", Urgent: "danger",
  Medium: "warn", "For Stock": "neutral", Open: "neutral", "Order Placed": "info", Booked: "brand",
  Received: "success", "Not Received": "warn", "Bill Not Received": "warn", Posted: "success",
  "Not posted: rate missing": "warn", Done: "success", "Not Done": "warn", "Add More Quantity": "warn",
  "Remove Some Quantity": "danger", Match: "success", "Not Match": "warn",
  "Close - Received to Party": "success", "In Transit": "info", "Reached Destination Area": "success", "Out for Delivery": "success",
  Follow: "success", UnFollow: "muted", Testing: "info", Purchase: "neutral", Yes: "brand", No: "neutral",
  "Approved By Admin": "success", Chemical: "info", "A+": "success", A: "success", "B+": "neutral",
  B: "neutral", C: "warn", Billed: "neutral", Acknowledged: "info", "Resolved automatically": "success",
  Resolved: "success", New: "brand", Converted: "success", "Not an order": "muted", Duplicate: "warn",
  High: "success", Low: "warn", "Invoice Received": "info", "Purchase Matched": "brand",
  "Purchase Verified": "success", Dispatched: "success", Transfer: "neutral", Declined: "danger",
  Arrived: "neutral", Tested: "info", "Bill received": "info", Matched: "brand",
  "Buyer decision": "brand", "Select vendor": "warn",
  "Ready for PO": "brand", "Waiting for PO number": "warn", "Create PO": "brand", "Create or link PO": "brand", "Waiting for goods": "info", "PO awaiting approval": "warn", "PO approved": "info", "PO sent": "info",
  "Partly received": "warn", "Closed short": "muted", Closed: "muted", Cancelled: "muted",
  "Direct purchase": "neutral", Quotation: "info", "Pending approval": "warn", Approved: "success",
  Sent: "info", Selected: "success", "Not selected": "muted",
  "To count": "info", Mismatch: "danger", "Mismatch · reviewed": "warn", "Red flag": "danger", "Recount out": "warn", Investigating: "warn", "Stock discrepancy": "danger",
  "In stock": "success", "Scanned for dispatch": "brand", "On hold": "warn", Returned: "info", "Written off": "danger",
  "Empty – available": "success", "Empty – returnable to supplier": "info", "Needs review": "warn", Sold: "neutral",
  "Returned to supplier": "muted", Adjusted: "muted", Unpaid: "danger", "Partially Paid": "warn", Paid: "success", "Split again": "danger",
  "Above limit": "danger", "Within limit": "success", "No declared tare": "muted", "Not matched": "warn",
  "Part matched": "info", Void: "muted", Recorded: "success", "Mahek owned": "brand", "Supplier returnable": "info",
  "Not recorded": "warn", "1–7": "warn", "8–15": "warn", "16–30": "danger", "31–60": "danger", "60+": "danger",
  Current: "success", "0–30 days": "neutral", "31–60 days": "warn", "61–90 days": "danger", "90+ days": "danger",
  "Awaiting approval": "warn", "Awaiting owner approval": "warn", "Debit note issued · to dispatch": "info",
  "Outward prepared · not confirmed": "brand", Issued: "success", Draft: "neutral", Confirmed: "success",
  "Awaiting receipt": "warn", "In quarantine · awaiting QC": "danger", "Partly decided by QC": "warn", "Replacement pending": "warn", "Refilled · awaiting QC": "warn",
  "With accounts": "info", "Not raised": "neutral", Refused: "danger", Reversed: "muted", Disposed: "success",
  Completed: "success", "Reusable as is": "success", Rework: "info", "Chemical scrap": "warn", "Waste disposal": "danger",
  "To dispose": "warn", "In rework": "info",
  "Waiting for Accounts": "warn", "Sent back by Accounts": "danger", "On hold with Accounts": "warn", "Waiting for MRP check": "warn",
  "Raw material short": "warn", "Packing material short": "warn", "No capacity": "warn", "Quality check": "warn",
};

/** Named row states (the source's format rules), and how each is labelled. */
export const FLAG: Record<string, [string, Tone]> = {
  rateMissing: ["Purchase rate empty", "warn"],
  countOverdue: ["Count overdue", "danger"],
  recount: ["Independent recount", "brand"],
  adjustmentPending: ["Adjustment waiting", "warn"],
  shortage: ["Shortage", "danger"],
  surplus: ["Surplus", "info"],
  incomplete: ["Packing batch incomplete", "warn"],
  orphan: ["Source deleted", "danger"],
  inactive: ["Retired", "muted"],
  underProcess: ["Under process", "info"],
  readyShort: ["Ready · short of allocation", "danger"],
  readyAlloc: ["Ready · fully allocated", "success"],
  billMissing: ["Bill no / rate missing", "warn"],
  ratePresent: ["Rate present", "success"],
  notVerified: ["Not dispatch-verified", "warn"],
  targetReached: ["Sales target reached", "success"],
  marginNegative: ["Margin below zero — check the lot costing", "danger"],
  today: ["Transferred today", "brand"],
  lost: ["Lost stock", "danger"],
  orderPlaced: ["Order Placed", "info"],
  booked: ["Booked", "brand"],
  accepted: ["Accepted", "success"],
  rejected: ["Rejected", "danger"],
  requested: ["Requested", "warn"],
  resolved: ["Resolved", "success"],
  awaitingRoute: ["Awaiting routing", "warn"],
  pendingParty: ["Pending customer", "warn"],
  alert: ["Open alert", "danger"],
  aiFilled: ["Filled from bill", "brand"],
  reserved: ["Reserved godown", "danger"],
  detailed: ["In order details", "neutral"],
  cnSync: ["CN out of sync", "warn"],
  below: ["Below minimum", "danger"],
  autoLevel: ["Planned automatically", "brand"],
  aiAdjusted: ["Adjusted by AI", "info"],
  noLevel: ["No level set", "neutral"],
  notPosted: ["Not posted to inventory", "warn"],
  overRecipe: ["Above the recipe", "warn"],
  dueToday: ["Dispatch today", "brand"],
  dueTomorrow: ["Dispatch tomorrow", "neutral"],
  late: ["Dispatch late", "danger"],
  requiredOverdue: ["Past its required date", "danger"],
  noPo: ["Before POs", "neutral"],
  rateOffPo: ["Rate differs from PO", "warn"],
  awaitingApproval: ["Awaiting approval", "warn"],
  deliveryLate: ["Delivery overdue", "danger"],
  dueSoon: ["Due in 3 days", "neutral"],
  lateLine: ["Late", "danger"],
  gateToday: ["Due today", "neutral"],
  qtyDiffers: ["Quantity differs from PO", "warn"],
  qcPending: ["Waiting for SFG QC", "warn"],
  qcRejected: ["Failed SFG QC", "danger"],
  toScan: ["Boxes still to scan", "warn"],
  orderToVerify: ["Order not verified", "warn"],
  hubWaiting: ["Waiting for Accounts", "warn"],
  hubDuplicate: ["Possible duplicate", "warn"],
  hubNoRate: ["Line without a rate", "danger"],
  hubNoGodown: ["No godown", "danger"],
  hubEdited: ["Changed since sent back", "info"],
  accountsPending: ["With Accounts", "warn"],
  accountsHold: ["On hold with Accounts", "danger"],
  mrpPending: ["Waiting for MRP check", "warn"],
  mrpHold: ["On hold with production", "danger"],
  mrpShort: ["Material short", "danger"],
  mrpScheduled: ["Scheduled for later", "neutral"],
  mrpInternal: ["Internal - not shown to the customer", "neutral"],
  orderCorrection: ["Order sent back for correction", "danger"],
  billRequested: ["Bill requested · waiting for Accounts", "warn"],
  billInTally: ["Being made in Tally", "info"],
  billSentBack: ["Bill sent back by Accounts", "danger"],
  invoiceToCheck: ["Invoice to check", "warn"],
  invoiceRejected: ["Invoice rejected", "danger"],
  invoiceApproved: ["Invoice approved", "success"],
  noVehicle: ["No vehicle recorded", "warn"],
  linkedOrder: ["Linked order", "info"],
  unitHold: ["Box on hold", "warn"],
  unlabelled: ["Label not printed", "neutral"],
  mismatch: ["Override used", "danger"],
  drumVariance: ["Tare variance above limit", "danger"],
  drumReview: ["Ownership to decide", "warn"],
  drumWeightException: ["Weight outside limits, approved", "warn"],
  drumOpening: ["Opening stock — no GRN", "neutral"],
  drumInUse: ["In use — not yet emptied", "info"],
  unmatched: ["Not matched to a sale", "warn"],
  ownerApproval: ["Owner approval needed", "warn"],
  quarantine: ["In quarantine", "danger"],
  replacementPending: ["Replacement pending", "warn"],
  awaitingQc: ["Refilled · awaiting QC", "warn"],
  noRate: ["No rate — no debit note yet", "warn"],
  creditRaised: ["Credit note with accounts", "info"],
};

/* -------------------------------------------------------------- formatting */

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-09-27" → "27 Sep". A value that is not an ISO date is returned as is. */
export function fd(v: CellValue | undefined): string {
  if (v == null || v === "") return "";
  const p = String(v).slice(0, 10).split("-");
  if (p.length < 3 || p[0].length !== 4) return String(v);
  return `${Number(p[2])} ${MON[Number(p[1]) - 1]}`;
}

/** "2026-09-27" → "27 Sep 2026". */
export function fdLong(v: CellValue | undefined): string {
  const s = fd(v);
  if (!s || v == null) return s;
  return `${s} ${String(v).slice(0, 4)}`;
}

/** Paise → a rupees string for pre-filling a form. */
export function rupeesField(p: number | null | undefined): string {
  return p == null ? "" : rupeesFromPaise(p);
}

/**
 * Paise → "₹18,42,000", or "₹18,42,000.50" where it has paise, with a true
 * minus. An amount used to be rounded to the rupee here, so a bill of
 * ₹10,450.60 read as ₹10,451 in every ERP list and record — the paise were
 * stored and never shown.
 */
export function inr(paise: CellValue | undefined): string {
  if (paise == null || paise === "") return "";
  const n = Number(paise);
  if (!Number.isFinite(n)) return String(paise);
  const p = Math.round(n);
  const abs = Math.abs(p);
  const frac = abs % 100;
  return (
    (p < 0 ? "−" : "") +
    "₹" +
    groupIndian(Math.floor(abs / 100)) +
    (frac ? "." + String(frac).padStart(2, "0") : "")
  );
}

/** A RATE in paise → "₹11.50" — always two places once it has paise, like `inr`. */
export function inrRate(paise: CellValue | undefined): string {
  if (paise == null || paise === "") return "";
  const n = Number(paise);
  if (!Number.isFinite(n)) return String(paise);
  const r = n / 100;
  return (r < 0 ? "−" : "") + "₹" + (Number.isInteger(r) ? RATE_WHOLE : RATE_PAISE).format(Math.abs(r));
}

/** A RATE in paise → "₹118.00" — always two places, for a column of rates read side by side (the Quotation manager). */
export function inrRateFixed(paise: CellValue | undefined): string {
  if (paise == null || paise === "") return "";
  const n = Number(paise);
  if (!Number.isFinite(n)) return String(paise);
  const r = n / 100;
  return (r < 0 ? "−" : "") + "₹" + RATE_PAISE.format(Math.abs(r));
}

/** 12345.5 → "12,345.5" in Indian grouping, up to two decimals. */
/* One formatter, built once. `toLocaleString` with options builds a fresh
   Intl formatter on EVERY call, and a list of ten thousand rows formats a
   number several times a row — that alone was half a second of a page load. */
const NF = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 });
const RATE_WHOLE = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const RATE_PAISE = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function nf(v: CellValue | undefined): string {
  if (v == null || v === "") return "";
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return NF.format(n);
}

/** A counted or weighed quantity → "12,345.125": up to three decimals, because
    kilograms and litres are recorded to the gram and the millilitre. */
const QTY = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 3 });
export function qty(v: CellValue | undefined): string {
  if (v == null || v === "") return "";
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return QTY.format(n);
}

/** A money figure as a column shows it: to the rupee where the column says `whole`, else to the paisa. */
export function moneyText(col: Pick<ColSpec, "whole">, v: CellValue | undefined): string {
  if (!col.whole || v == null || v === "") return inr(v);
  const n = Number(v);
  return Number.isFinite(n) ? inr(roundedTotal(n)) : inr(v);
}

export function cellText(col: ColSpec, v: CellValue | undefined): string {
  if (col.empty && (v == null || v === "")) return col.empty;
  if (col.t === "d") return fd(v) || "—";
  if (col.t === "at") return v == null || v === "" ? "—" : stamp(String(v));
  if (col.t === "m") return v === "" || v == null ? "—" : moneyText(col, v);
  if (col.t === "n") return v === "" || v == null ? "—" : typeof v === "number" ? nf(v) + (col.u ?? "") : String(v);
  return v == null || v === "" ? "—" : String(v);
}

function fillKey(rule: NonNullable<FieldSpec["fillBy"]>, values: Record<string, string>): string {
  const picked = rule.by.map((k) => values[k] ?? "");
  return rule.first ? (picked.find(Boolean) ?? "") : picked.join("|");
}

/** What a field's `fillBy` puts in it for these values: its entry, else `otherwise`, else undefined — left as it was. */
export function fillOf(f: FieldSpec, values: Record<string, string>): string | undefined {
  if (!f.fillBy) return undefined;
  return f.fillBy.map[fillKey(f.fillBy, values)] ?? f.fillBy.otherwise;
}

/** `fillOf` for a change somebody just made: a `first` rule whose key did not move fills nothing. */
export function refillOf(f: FieldSpec, before: Record<string, string>, after: Record<string, string>): string | undefined {
  if (f.fillBy?.first && fillKey(f.fillBy, before) === fillKey(f.fillBy, after)) return undefined;
  return fillOf(f, after);
}

/**
 * A form that opens with its picks already made — "Add to order" names the
 * party, a drafted order its party and SKUs — filled the way the dialog fills
 * a pick as it is made. The dialog fills on a change, and these never change.
 * Only empty values are filled; what the form was opened with stands.
 */
export function withFills(spec: FormSpec): FormSpec {
  const h: Record<string, string> = { ...(spec.init ?? {}) };
  for (const f of spec.header) {
    const v = h[f.k] ? undefined : fillOf(f, h);
    if (v) h[f.k] = v;
  }
  const initLines = spec.initLines?.map((l) => {
    const out = { ...l };
    for (const f of spec.line ?? []) {
      const v = out[f.k] ? undefined : fillOf(f, { ...h, ...out });
      if (v) out[f.k] = v;
    }
    return out;
  });
  return { ...spec, init: h, ...(initLines ? { initLines } : {}) };
}

/** The field as it stands for these values: `reqWhen` folded into `req`. */
export function resolveField(f: FieldSpec, values: Record<string, string>, data: Record<string, unknown> = {}): FieldSpec {
  const r = f.reqWhen && !f.req && whenHolds(f.reqWhen, values, data) ? { ...f, req: true } : f;
  const ub = qtyUnitBase(f, values);
  return ub === undefined ? r : { ...r, ub };
}

/**
 * The base unit a quantity field holds, for the values on the form now: what
 * `qtyUnit` says, else the unit in the label's brackets. `undefined` where the
 * field is not a quantity at all; "" where it is one whose unit is not known
 * yet (the item not picked).
 */
export function qtyUnitBase(f: FieldSpec, values: Record<string, string>): string | undefined {
  if (f.t !== "num" || f.qtyUnit === false) return undefined;
  const q = f.qtyUnit;
  if (q) {
    if (q.base) return q.base;
    if (q.of) return values[q.of] ?? "";
    if (q.by && q.map) return q.map[q.by.map((k) => values[k] ?? "").join("|")] ?? "";
    return undefined;
  }
  const m = /\(([^()]{1,10})\)\s*$/.exec(f.l);
  return m && measureOfBase(m[1]) ? m[1].trim() : undefined;
}

export function whenHolds(
  when: When | undefined,
  values: Record<string, string>,
  data: Record<string, unknown> = {},
): boolean {
  if (!when) return true;
  if ("calc" in when) return runCalc(when.calc, { h: values, l: values, lines: [], i: 0, data }) !== "";
  const v = values[when.k] ?? "";
  if ("map" in when) {
    const m = (data[when.map] ?? {}) as Record<string, string[]>;
    return (m[v] ?? []).includes(when.has);
  }
  if ("eq" in when) return v === when.eq;
  if ("in" in when) return when.in.includes(v);
  if ("includes" in when) return v.split("|").includes(when.includes);
  return v !== "";
}

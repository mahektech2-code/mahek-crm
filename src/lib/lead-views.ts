/* ---------------------------------------------------------------------------
 * §8.4 — ONE LIST SCREEN, SEVERAL VIEWS OF IT, AND THE NINE TILES ABOVE IT.
 *
 * The specification asks for All Leads, My Leads, Today's Actions, Overdue and
 * a Distributors & Third-Party register, and says in as many words that they
 * are one table-driven screen parameterised by a view rather than five
 * screens. This file is that parameter, and the summary strip's vocabulary
 * with it.
 *
 * PURE AND CLIENT-SAFE, like `lead-filters` and `lead-labels` beside it and
 * for the same reason: the strip and the view chips are drawn by a client
 * component while the service that turns a view into SQL is `server-only`, so
 * the two halves can only share a module that imports neither. A view name
 * typed into a screen is the usual way a chip comes to ask for a view the
 * server has never heard of, which shows up as a list that silently stops
 * narrowing.
 *
 * ---------------------------------------------------------------------------
 * A VIEW IS A URL. That is the whole reason it is a parameter and not a piece
 * of component state: "these eleven, nobody is working them" is what a manager
 * sends somebody, and a view held in memory makes that unsendable and the back
 * button a lie. The eight filters already work this way; this matches them.
 *
 * A VIEW IS NOT A PERMISSION, and none of these narrows anything the scope did
 * not already allow. `leadsVisible` is still the whole of who may see what;
 * a view can only remove rows from what that already permits.
 *
 * ---------------------------------------------------------------------------
 * FIVE OF THE NINE TILES ARE PLAIN FILTER OVERLAYS AND FOUR ARE VIEWS, and
 * that split is the honest one rather than a tidy one.
 *
 * A tile has to satisfy two rules. It has to RECOUNT as the filters change —
 * a strip that keeps saying "412 leads" over a table filtered to eleven is a
 * strip people learn to ignore — and its number has to come from the same
 * clause as the screen it opens, or the tile and its own list disagree about
 * one book and nothing on either says which is right.
 *
 * Both fall out of a tile being a SET OF URL PARAMETERS laid over whatever is
 * already there. The five stage tiles carry `stage=…`, which is a value the
 * filter bar already offers and `leadFilterClause` already reads, so the count
 * and the destination are literally one clause with no second definition
 * anywhere. The four that cannot be said as a stage carry a `view`, which the
 * service resolves — once, in one function, read by the count AND by the page
 * of rows behind it.
 * ------------------------------------------------------------------------- */

import { SALES_TYPES } from "./lead-labels";
import { rawStagesOf } from "./lead-display";
import type { DisplayStage } from "./engines/lead-ladder";

/** The `stage=` filter value for one display stage: every stored rung under it. */
function stageParam(display: DisplayStage): string {
  return rawStagesOf(display).join(",");
}

/**
 * The views, and `all` is the absence of one.
 *
 * `archived` is older than the rest and keeps its spelling: `?view=archived`
 * is in bookmarks and in links people have already sent each other, and a
 * rename to tidy this list would break every one of them to no purpose.
 */
export type LeadView =
  | "all"
  | "mine"
  | "today"
  | "overdue"
  | "expected"
  | "lost30"
  | "register"
  | "archived"
  /* The lists of the lead flow, in its own words (`lead-flow.ts`). */
  | "suspects"
  | "prospects"
  | "pending"
  | "qualified"
  | "samples"
  | "negotiations"
  | "orders"
  /* The four worklists that lived only on screens being retired from the
     navigation. Each is a population with ONE definition (`leadViewClause`),
     read by the page of rows and by the count beside it. */
  | "decide"
  | "parked"
  | "unworked"
  | "handover";

export const LEAD_VIEWS = [
  "all",
  "mine",
  "today",
  "overdue",
  "expected",
  "lost30",
  "register",
  "archived",
  "suspects",
  "prospects",
  "pending",
  "qualified",
  "samples",
  "negotiations",
  "orders",
  "decide",
  "parked",
  "unworked",
  "handover",
] as const satisfies readonly LeadView[];

/**
 * A view off the URL, and anything unrecognised is `all`.
 *
 * Never a throw and never an empty table: a query string is a thing anybody
 * can write, and a screen that refuses to draw because somebody mistyped a
 * parameter is worse than one that shows them the whole book.
 */
export function viewFromParam(value: string | undefined): LeadView {
  return (LEAD_VIEWS as readonly string[]).includes(value ?? "")
    ? (value as LeadView)
    : "all";
}

/**
 * WHAT THE SCREEN CALLS ITSELF UNDER EACH VIEW.
 *
 * The heading changes with the view because the list does, and a page that
 * says "Leads" over a table of eleven overdue promises is one somebody reads
 * as the whole book having collapsed. The subtitle is where the narrowing is
 * said in words — §8.4's views are not filters somebody set and can see
 * ticked, so the only place the screen can admit what it is showing is here.
 */
export const VIEW_TEXT: Record<LeadView, { title: string; subtitle: string }> = {
  all: {
    title: "All leads",
    subtitle: "Every open lead in your book. Click a name to open it.",
  },
  mine: {
    title: "My leads",
    subtitle: "Leads you own, or where you are the lead manager or back office person.",
  },
  /*
   * "Due today" and "Overdue" read the lead's NEXT ACTION and a paused lead's
   * comeback day only. The table's "What's next" column also counts a
   * salesman's own follow-up promise, so a lead can show a late date there and
   * still not be on these lists — the subtitles say so in one line.
   */
  today: {
    title: "Due today",
    subtitle: "Leads whose next action, or the day they come off hold, is today.",
  },
  overdue: {
    title: "Overdue",
    subtitle: "Leads whose next action date has passed with nothing done since.",
  },
  expected: {
    title: "Expected orders",
    subtitle: "Leads with a promised order: both a date and a quantity are recorded.",
  },
  lost30: {
    title: "Lost (last 30 days)",
    subtitle: "Leads closed as lost in the last 30 days, with the reason for each.",
  },
  register: {
    title: "Distributors & third-party",
    subtitle: "Distributors, and the third-party shops our goods go to through them.",
  },
  archived: {
    title: "Archived leads",
    subtitle: "Leads filed away. Nothing here is deleted — restore one to work it again.",
  },
  suspects: {
    title: "Suspects",
    subtitle: "Raised and not yet a Prospect.",
  },
  prospects: {
    title: "Prospects",
    subtitle: "Leads at Prospect, including those still waiting for the manager's check.",
  },
  pending: {
    title: "Pending Verification",
    subtitle: "Waiting for the Sales Manager's verification call.",
  },
  qualified: {
    title: "Qualified",
    subtitle: "Checked by the manager and not yet ordered for the first time. A sample and a negotiation are optional.",
  },
  samples: {
    title: "Samples",
    subtitle: "Leads with a sample asked for, sent or reviewed.",
  },
  negotiations: {
    title: "Negotiations",
    subtitle: "Leads with a negotiation recorded.",
  },
  orders: {
    title: "Orders",
    subtitle: "Leads with an order submitted. They become customers when it is approved.",
  },
  decide: {
    title: "Suspect decisions",
    subtitle: "Suspects visited several times and still undecided. Open each one and decide: Prospect or not.",
  },
  parked: {
    title: "On hold",
    subtitle: "Leads somebody paused, sorted by the day each comes back.",
  },
  unworked: {
    title: "No next step",
    subtitle: "Open leads with no next action planned, or whose planned day has passed. Give each one a next step.",
  },
  handover: {
    title: "Handovers",
    subtitle: "Leads that became customers and still need somebody named to look after them.",
  },
};

/** The flow's own lists, first on the screen. Customers is the customer list. */
export const FLOW_VIEWS = [
  "all",
  "suspects",
  "prospects",
  "pending",
  "qualified",
  "samples",
  "negotiations",
  "orders",
] as const satisfies readonly LeadView[];

/**
 * Every view offered on the list. The first six are drawn as chips; the rest
 * sit in the "More views" menu beside them (`VIEW_MORE`), so the row stays
 * short enough to read at a glance.
 */
export const VIEW_CHIPS = [
  "mine",
  "today",
  "overdue",
  "unworked",
  "parked",
  "decide",
  "handover",
  "expected",
  "lost30",
  "register",
] as const satisfies readonly LeadView[];

/** The views that live in the "More views" menu rather than as chips. */
export const VIEW_MORE = [
  "decide",
  "handover",
  "expected",
  "lost30",
  "register",
] as const satisfies readonly LeadView[];

/* ═══════════════════════════════════════════════════ §8.2 — the nine tiles */

export type LeadTileId =
  | "mine"
  | "today"
  | "overdue"
  | "suspects"
  | "prospects"
  | "sample"
  | "negotiation"
  | "expected"
  | "lost30";

export type LeadTile = {
  id: LeadTileId;
  label: string;
  /** What the number MEANS, drawn under it. A count with no sentence gets read
   *  as whichever thing the reader was already worried about. */
  hint: string;
  /**
   * `warn` and `danger` are earned by the QUESTION and never by the size of
   * the number — the same rule the manager dashboard's own strip states. A
   * forecast drawn red teaches people to ignore the colours.
   */
  tone: "brand" | "warn" | "danger" | "muted";
  /**
   * WHAT PRESSING IT PUTS ON THE URL, laid over whatever is already there.
   *
   * This is the whole mechanism. A tile that carries `stage` is asking the
   * filter bar a question it already answers, so its count and its destination
   * are one clause with no second definition; a tile that carries `view` is
   * asking the one function in `lead-views-service.ts` that both the count and
   * the page of rows go through. Either way the tile cannot be wrong about the
   * list behind it, because there is nothing separate for it to be wrong with.
   */
  params: Record<string, string>;
};

/**
 * THE NINE §8.2 NAMES, in the order it names them.
 *
 * Every one is a DOOR. A figure nobody can get behind is one they have to take
 * on trust, which is the thing a summary strip exists not to be.
 *
 * The five stage tiles spell their rungs out, and that is deliberate rather
 * than derived from a band: `bandOf` maps twenty-three rungs onto four funnel
 * bands, which is the right vocabulary for a funnel and the wrong one here —
 * "In sample" is three consecutive rungs and "Prospects" is one, and folding
 * either into a band would make a tile that opens a list its own number does
 * not describe. They are written as the filter values the bar itself offers,
 * so a rung renamed in the enum fails the stage filter and this together.
 */
export const LEAD_TILES: readonly LeadTile[] = [
  {
    id: "mine",
    label: "My leads",
    hint: "Leads with your name on them.",
    tone: "brand",
    params: { view: "mine" },
  },
  {
    id: "today",
    label: "Due today",
    hint: "Follow-ups and next steps due today.",
    tone: "brand",
    params: { view: "today" },
  },
  {
    id: "overdue",
    label: "Overdue",
    /* DANGER on the question rather than on the number: §24 exists because a
       lead sits for six weeks with everybody assuming somebody else is holding
       it, and one of these is already that. */
    hint: "Next steps past their date.",
    tone: "danger",
    params: { view: "overdue" },
  },
  {
    id: "suspects",
    label: "New suspects",
    /* EVERY stored rung drawn as Suspect — `new` and `contacted` included, as
       `foldStage` reads them — derived from the ladder's display map, so the
       tile, the record's bar and the board's column count one population. */
    hint: "New leads not yet looked at.",
    tone: "brand",
    params: { stage: stageParam("suspect") },
  },
  {
    id: "prospects",
    label: "Prospects",
    /* `contacted` is NOT here: the one ladder reads it as a Suspect
       (`foldStage`), and counting it twice — once on each tile — was a lead in
       two figures at once. */
    hint: "Interested, not yet qualified.",
    tone: "brand",
    params: { stage: stageParam("prospect") },
  },
  {
    id: "sample",
    label: "In sample",
    /* Every rung drawn as Sample / trial, the older sample_received included. */
    hint: "Sample asked for, sent or with the customer, waiting for feedback.",
    tone: "warn",
    params: { stage: stageParam("sample_trial") },
  },
  {
    id: "negotiation",
    label: "Negotiations",
    /* Every rung drawn as Negotiation — the commercial discussion and the
       distributor rungs too, which the record draws under the same word. */
    hint: "Talking price and terms.",
    tone: "brand",
    params: { stage: stageParam("negotiation") },
  },
  {
    id: "expected",
    label: "Expected orders",
    /* NOT drawn as a problem however large it gets. A commitment is a plan;
       the block that wants a manager today is the slipped one, and that is the
       dashboard's, one tab along. */
    hint: "The customer gave a date and an amount.",
    tone: "brand",
    params: { view: "expected" },
  },
  {
    id: "lost30",
    label: "Lost (30 days)",
    /* MUTED, and it is the only tile here that is not work. It is on the strip
       because §8.2 names it and because a funnel with no visible bottom is one
       nobody learns from — but drawn at the weight of a queue it would read as
       something to go and do. */
    hint: "Lost in the last 30 days, with the reasons.",
    tone: "muted",
    params: { view: "lost30" },
  },
];

/* ═══════════════════════════════════ the register, and the retired ladder */

/**
 * WHETHER THE DISTRIBUTOR HALF OF THE REGISTER IS STILL BEING FED.
 *
 * Read off `SALES_TYPES` rather than asserted, because that is where the
 * decision lives: Mahek withdrew the distributor ladder — nine rungs through a
 * management review and a two-step appointment approval nobody in the building
 * had the authority to complete — and the whole of the withdrawal is a single
 * `retired: true`. A register that drew a Distributors column and said nothing
 * would read as a book somebody is still filling, and the leads in it would
 * read as work in progress rather than as leads parked half way up a ladder
 * that closed. Deleting the `retired` line turns this sentence off everywhere
 * at once, exactly as it turns the ladder back on.
 *
 * Null where the ladder is live — there is nothing to explain.
 */
export function retiredLadderNote(): string | null {
  const distributor = SALES_TYPES.find((s) => s.code === "distributor");
  if (!distributor?.retired) return null;
  return "No new lead can be started on the distributor ladder — it was withdrawn because nobody in the building could complete its appointment approval. The leads listed under it are the ones already on it: they keep their rung, their gates and their profile, and they can still be advanced. Nothing is being added.";
}

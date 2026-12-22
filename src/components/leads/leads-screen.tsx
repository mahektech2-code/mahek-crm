"use client";

import { displayStageLabel } from "@/lib/lead-display";
import { flowLabelOf } from "@/lib/lead-flow";
import { displayStageOf } from "@/lib/engines/lead-ladder";
import { LeadTabs } from "@/components/leads/lead-tabs";
import { useInLeadHub } from "@/components/leads/hub/hub-context";
import { leadHref, type LeadWorkspace } from "@/lib/lead-workspace";
import { SalesmanLink } from "@/components/leads/salesman-link";
import * as React from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { GeneralCallDialog, HistoryDialog, ManualVisitDialog } from "@/components/leads/activity/lead-activity";
import Link from "next/link";
import { money, shortDate, stamp } from "@/lib/format";
import { Modal } from "@/components/ui/overlays";
import { useToast } from "@/components/ui/toast";
import { ExportButton } from "@/components/ui/export-button";
import {
  archiveLead,
  bulkArchiveLeads,
  bulkChaseLeadOwners,
  bulkRestoreLeads,
  chaseLeadOwner,
  exportLeadRows,
  leadIdsForSelection,
  restoreLead,
} from "@/lib/actions/sales";
import { assignDeskLead, bulkAssignDeskLeads } from "@/lib/actions/lead-desk-assignment";
import { reassignLead } from "@/lib/actions/sales";
import { bulkAdvanceLeadStage } from "@/lib/actions/leads";
import { trashLeads } from "@/lib/actions/lead-trash";
import { ImpactDialog } from "@/components/ui/impact-dialog";
import { LEAD_TRASH_KIND, leadTrashKey } from "@/lib/impact/kinds/lead-key";
import { impactBatch } from "@/lib/impact/kinds/crm-keys";
import {
  EMPTY_BULK_HOLD,
  bulkStagePayload,
  bulkStageReady,
  pickableLostReasons,
  type BulkHold,
} from "@/lib/lead-bulk-stage";
import { healthView } from "@/lib/customer-health";
import { cx } from "@/components/ui/primitives";
import { pinnedCell, pinnedHead } from "@/components/ui/pinned";
import {
  FLOW_VIEWS,
  VIEW_CHIPS,
  VIEW_MORE,
  VIEW_TEXT,
  retiredLadderNote,
  type LeadTileId,
  type LeadView,
} from "@/lib/lead-views";
import {
  LEAD_FILTER_COLUMNS,
  LeadFilterBar,
  type LeadFilterColumn,
  type LeadFilterOptions,
} from "@/components/leads/filter-bar";
import type { PlaceFilterOptions } from "@/lib/place-filters";
import {
  LEAD_PRIORITIES,
  priorityLabel,
  prioritySentence,
  priorityTone,
  type LeadPriority,
} from "@/lib/lead-priority";
import { setLeadPriority } from "@/lib/actions/lead-priority";
import { OwnerOptions, UNASSIGNED, firstChoosable, ownerIdFor, type OwnerPerson } from "@/components/leads/owner-options";
import type { LeadRow } from "@/lib/services/sales-service";
import { MarkDeadDialog } from "@/components/leads/dead/mark-dead-dialog";
import { BulkMarkDeadDialog } from "@/components/leads/dead/bulk-mark-dead-dialog";
import { deadRequestEligibility } from "@/lib/lead-dead";
import {
  ALL_LEAD_STAGES,
  REASON_CODE_NEEDING_REMARKS,
  SALES_TYPES,
  salesTypeLabel,
  stageLabel,
  type LeadSalesType,
  type LeadStage,
} from "@/lib/lead-labels";
/* §8.4's due-date tone, and the three days behind it. Pure and client-safe, so
   this table and the record's own strip can read one answer — see
   `lib/lead-owed.ts` for why it is not decided in either screen. */
import { leadOwed, owedSentence, owedTone, owedWord } from "@/lib/lead-owed";
import {
  roleAction,
  type LeadAction,
  type LeadActionFacts,
  type LeadVantage,
} from "@/lib/engines/lead-role-action";
import {
  LEAD_VANTAGES,
  primaryVantage,
  vantageAsYou,
  vantagesFor,
  vantageLabel,
  type VantageViewer,
} from "@/lib/lead-vantage";
import {
  Button,
  Cell,
  Empty,
  HeadCell,
  Pill,
  ReasonModal,
  Row,
  RowMenu,
  ScreenHeader,
  Table,
  plural,
} from "@/components/console/parts";

/**
 * THE COLUMNS THIS SCREEN CAN BE NARROWED BY — all of them.
 *
 * The list, the order, the words and the panel are `components/leads/filter-bar.tsx`'s,
 * shared with the stage board, which used to carry its own copy: same
 * parameters, same bucket lists, two sets of markup — and they had already
 * drifted two filters apart, so a narrowing that existed on one screen simply
 * did not on the other with nothing anywhere saying so.
 */
const FILTER_COLUMNS = LEAD_FILTER_COLUMNS;
type FilterColumn = LeadFilterColumn;

/** Fifteen by default — see `LEADS_PER_PAGE`. The rest are for a wide monitor. */
const PER_PAGE = [15, 25, 50, 100] as const;

type Acting =
  | { kind: "reassign"; lead: LeadRow }
  | { kind: "archive"; lead: LeadRow }
  | { kind: "restore"; lead: LeadRow }
  /* Deleting: the lead goes to the trash, off every screen, until an
     administrator brings it back from the Admin Console. */
  | { kind: "trash"; lead: LeadRow }
  /* §4.1 — setting the priority from the list, which is where a manager is
     actually standing when they form the judgement: fifteen leads in front of
     them, with the potential, the stage and the age of each one on the row.
     Offering it only on the record would mean opening four hundred records to
     use the field once, which is how a field nobody fills in happens. */
  | { kind: "priority"; lead: LeadRow };

/** The six things a selection can be put through. */
type Bulk = "reassign" | "stage" | "archive" | "restore" | "chase" | "trash";

/**
 * The interactive half of the Leads screen: the funnel and the table are
 * server-rendered in `page.tsx`, and this is everything a manager can DO from
 * it — reassign a lead, chase whoever owns it, and file it away or bring it
 * back. Split out because a server component cannot hold the click and modal
 * state this needs.
 *
 * From `MBOS Manager Console.dc.html`'s Leads screen: "Reassign the lead" and
 * "Chase the owner" fire on the spot (Chase is a one-line nudge, not a form —
 * there is nothing here worth a modal for), and "Archive it" is the design's
 * `askReason(...)` pattern — a required sentence, because a lead vanishing off
 * a salesman's list with no explanation is exactly the failure this whole app
 * exists to avoid.
 */
export function LeadsScreen({
  workspace,
  day,
  leads,
  pageInfo,
  stale,
  filters,
  options,
  view,
  tiles,
  showArchived,
  archivedCount,
  staleDays,
  healthAtRiskBelow,
  healthStrongAtOrAbove,
  team,
  desks,
  canPrioritise,
  workableIds,
  canReassignSalesman,
  canReassign,
  canTrash,
  canMarkDead,
  viewer,
  places,
  lostReasons,
  holdReasons,
}: {
  /**
   * Whether this person may delete leads — move them to the trash. A
   * manager's or an admin's (`lead.trash`), checked again in the action.
   */
  canTrash: boolean;
  /** Which app is drawing this. See `lib/lead-workspace.ts`. */
  workspace: LeadWorkspace;
  /**
   * The business date, resolved ONCE on the server and handed down.
   *
   * The Next column has to know whether a day has gone, which is a question
   * about today — and the React Compiler rules forbid reading the clock during
   * render. It is also the same `day` the service filtered and sorted on, so a
   * row drawn overdue and the dropdown that found it cannot be measuring
   * against two different todays across a midnight.
   */
  day: string;
  /** ONE PAGE of them. Everything counted around the table comes from SQL. */
  leads: LeadRow[];
  pageInfo: {
    page: number;
    pageCount: number;
    perPage: number;
    /** Matching the filters. */
    total: number;
    /** The whole scoped list, before any filter. */
    listTotal: number;
  };
  /** Over the filtered set, not the page — see `leadsPage`. */
  stale: { count: number; names: string[] };
  /** What is ticked, read off the URL by the page. */
  filters: Record<FilterColumn, string[]>;
  /** What there is to tick: owner, source and stage are read off the book. */
  options: LeadFilterOptions;
  /**
   * STATE → CITY → AREA, read off the same list and counted over it.
   *
   * Handed down rather than fetched by the picker, like every other option on
   * this screen: a dropdown that has to reach a server before it can offer
   * anything is one that offers nothing on the first press.
   */
  places: PlaceFilterOptions;
  /**
   * §8.4 — WHICH CUT OF THE BOOK THIS IS, off the URL.
   *
   * One screen parameterised by a view rather than five screens: All Leads, My
   * Leads, Today's Actions, Overdue and the Distributors & Third-Party
   * register are one table, one filter bar, one pager and one set of row
   * actions, and the specification says so in as many words. Five copies of
   * this file would be five places to add a ninth filter to.
   */
  view: LeadView;
  /**
   * §8.2's nine, counted in SQL over the filtered set — null on the archived
   * book, where a cut of the working list means nothing.
   *
   * It is a COUNT PER TILE and not a list of tiles, because what a tile IS
   * lives in `lead-views.ts` where the tone and the destination carry their
   * own reasoning. A service handing down labels would be a second place to
   * reword one.
   */
  tiles: Record<LeadTileId, number> | null;
  showArchived: boolean;
  archivedCount: number;
  staleDays: number;
  /** Below this, a customer's health score reads as at risk. */
  healthAtRiskBelow: number;
  /** At or above this a score reads as strong. */
  healthStrongAtOrAbove: number;
  /** Everybody the Change owner list shows; `canOwn` false is drawn disabled. See `OwnerOptions`. */
  team: OwnerPerson[];
  /** What is waiting on the desks and worklists this screen is the way in to. */
  desks: {
    verification: number;
    verificationMine: number;
    noNextAction: number;
    appointments: number;
    /** Suspects at or past the visit warning, undecided. Opens `?view=decide`. */
    suspectDecisions: number;
    /** Leads on hold. Opens `?view=parked`. */
    parked: number;
    /** Converted accounts with nobody named to run them. Opens `?view=handover`. */
    handovers: number;
    /** The desks that left the sidebar, only those this person holds. */
    otherDesks: Array<{ label: string; href: string }>;
  };
  /**
   * §4.1 — whether this person may say how hard to push a lead.
   *
   * It decides whether the row menu's item is DISABLED WITH A REASON rather
   * than whether it is drawn at all, which is the choice this product makes
   * for a control somebody might reasonably expect to hold: a menu item that
   * is simply missing reads as the screen being broken, and the sentence on
   * the hover is what tells a telecaller whose job it is. The BADGE is drawn
   * for everybody — reading the manager's judgement is the whole point of it,
   * and the person working the lead is who most needs to have read it.
   *
   * The action checks the same capability. A server action is a URL, and a
   * disabled menu item is a fact about a component.
   */
  canPrioritise: boolean;
  /** The rows this person may log a call or a visit on. The server asks again on every write. */
  workableIds: string[];
  /** Whether this person holds the Sales Manager screen — which lets them hand a lead of their own to somebody. */
  canReassignSalesman: boolean;
  /** `lead.verify` and the Calling desk — the same two questions `assignDeskLead` asks. */
  canReassign: boolean;
  /** Holds `lead.work`, which is all asking for Dead needs. The action asks again. */
  canMarkDead: boolean;
  /**
   * §7 — WHOSE JOB THIS READER IS DOING, resolved once on the server and
   * applied here per row.
   *
   * Four booleans rather than a vantage, because two of the five are read off
   * SEATS ON THE ROW and there are four hundred rows: the same person is the
   * back office on one lead and the sales manager on the next, and one vantage
   * computed on the server would have to be wrong about one of them. It
   * decides WORDS only — `lib/lead-vantage.ts` carries the argument at length,
   * and every action on this screen goes on checking its own capability.
   */
  viewer: VantageViewer;
  /** `leads.lostReasons`, resolved on the server. Never the literal list. */
  lostReasons: Array<{ code: string; label: string }>;
  /** `leads.holdReasons`, resolved on the server — the list a park's code is validated against. */
  holdReasons: Array<{ code: string; label: string }>;
}) {
  const router = useRouter();
  const inHub = useInLeadHub();
  const search = useSearchParams();
  const toast = useToast();

  /*
   * One place a filter is written to the URL, like the customers list. Any
   * change to WHAT is being looked at returns to the first page — unless the
   * change is the page — because page 7 of a list you have just narrowed to
   * eleven rows is an empty table that reads as a broken filter.
   */
  const navigate = React.useCallback(
    (patch: Record<string, string | number | undefined>) => {
      const next = new URLSearchParams(search.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || v === "" || v === null) next.delete(k);
        else next.set(k, String(v));
      }
      if (!("page" in patch)) next.delete("page");
      router.push(`?${next.toString()}`, { scroll: false });
    },
    [router, search],
  );

  /*
   * A TILE'S DESTINATION, AND IT ADDS RATHER THAN REPLACES.
   *
   * The whole point of the strip recounting against the filters is that the
   * tiles are a cut OF WHAT IS IN FRONT OF YOU. A href built from scratch
   * would throw away the search somebody typed the moment they pressed one,
   * and the number on the tile — which was counted with that search applied —
   * would be right about a list they can no longer reach.
   *
   * `view=all` is written as the ABSENCE of the parameter rather than as the
   * word, so the whole book keeps the address it has always had and a link
   * somebody pasted last year still opens the same screen. The page is
   * dropped for the reason `navigate` drops it: page 7 of a list just narrowed
   * to eleven rows is an empty table that reads as a broken filter.
   */
  const hrefFor = React.useCallback(
    (params: Record<string, string>) => {
      const next = new URLSearchParams(search.toString());
      /* A tile carrying `stage` must not leave a different `view` standing
         over it, and a tile carrying `view` must not leave the previous view's
         `stage` — either way the reader would land somewhere neither tile
         counted. The two parameters the tiles write are cleared together and
         then set from the tile alone. */
      next.delete("view");
      next.delete("stage");
      next.delete("page");
      for (const [k, v] of Object.entries(params)) {
        if (v === "all") next.delete(k);
        else next.set(k, v);
      }
      const q = next.toString();
      return q ? `?${q}` : leadHref(workspace, "leads");
    },
    [search, workspace],
  );

  /*
   * THE SEARCH BOX IS LOCAL AND THE URL IS WHERE IT LANDS.
   *
   * Typed here, debounced, then navigated — a parameter per keystroke is a
   * server round trip per keystroke, and this table is thousands of rows behind
   * a database.
   *
   * The effect depends on everything the timer READS, not just on the text.
   * With `[typed]` alone the cleanup only fires when the text changes, so a
   * navigation landing while a timer is in flight does not cancel it — press
   * Clear filters and a third of a second later the timer rebuilds the URL from
   * the render it was started in and puts the filters back. It reads as a
   * button that does not work.
   *
   * And the box is resynced when `q` changes UNDER it — adjusted during render
   * rather than in an effect. What that fixes is the back button, and "Clear
   * filters", which drops `q` without remounting.
   *
   * THE GUARD IS EVERY SEARCH STILL IN FLIGHT, NOT THE LAST ONE SENT. On the
   * real book a search takes two seconds to come back, so somebody who pauses
   * mid-word has two of them travelling at once — "shree" and then "shree
   * paints". Remembering only the last, the box met the late "shree" answer,
   * took it for somebody else's change, and put "shree" back over what had
   * been typed since; then, disagreeing with the URL, it sent "shree" again,
   * and every answer that landed reloaded the list. Typed words vanishing and
   * the table flickering were that one race. An answer to anything we sent
   * settles it AND everything sent before it (navigations land in order), and
   * only a value we never sent is somebody else's — which is what the back
   * button is.
   */
  const urlQ = search.get("q") ?? "";
  const [typed, setTyped] = React.useState(urlQ);
  const [seenQ, setSeenQ] = React.useState(urlQ);
  const [inFlight, setInFlight] = React.useState<string[]>([]);

  if (seenQ !== urlQ) {
    setSeenQ(urlQ);
    const sent = inFlight.lastIndexOf(urlQ);
    if (sent === -1) {
      setTyped(urlQ);
      setInFlight([]);
    } else {
      setInFlight(inFlight.slice(sent + 1));
    }
  }

  /* What the URL is about to say once everything we sent has landed. Typing
     that is already on its way is not sent a second time. */
  const headingTo = inFlight.length > 0 ? inFlight[inFlight.length - 1] : urlQ;

  React.useEffect(() => {
    if (typed === headingTo) return;
    const t = setTimeout(() => {
      setInFlight((f) => [...f, typed]);
      navigate({ q: typed || undefined });
    }, 350);
    return () => clearTimeout(t);
  }, [typed, headingTo, navigate]);


  /* The search is a filter, so it is cleared by the same button — the bar
     works out whether anything is narrowed. A "Clear all" that leaves a search
     term in the box is one people press twice and then stop trusting. */
  const clearFilters = () => {
    setTyped("");
    if (headingTo !== "") setInFlight((f) => [...f, ""]);
    navigate({ ...Object.fromEntries(FILTER_COLUMNS.map((c) => [c, undefined])), q: undefined });
  };

  /* Is the list narrowed by anything the bar can undo? Decides whether an
     empty answer is about the search or about the book. */
  const narrowed =
    Boolean(urlQ.trim()) || FILTER_COLUMNS.some((c) => (filters[c]?.length ?? 0) > 0);

  /* ONE filter bar, drawn over the table AND over an empty answer — see the
     empty branch below for why it must survive one. */
  const filterBar = (
    <LeadFilterBar
      className="border-b border-line px-4 py-3"
      columns={FILTER_COLUMNS}
      filters={filters}
      options={options}
      places={places}
      navigate={navigate}
      onClear={clearFilters}
      total={pageInfo.total}
      listTotal={pageInfo.listTotal}
      search={typed}
      onSearch={setTyped}
    />
  );

  const [expanded, setExpanded] = React.useState<Set<string>>(new Set());
  const [acting, setActing] = React.useState<Acting | null>(null);
  const [activity, setActivity] = React.useState<{ kind: "call" | "visit" | "history"; lead: LeadRow } | null>(null);
  const workable = React.useMemo(() => new Set(workableIds), [workableIds]);
  const [markingDead, setMarkingDead] = React.useState<LeadRow | null>(null);
  /* The leads put to the bulk Dead dialog, held with it: its result is shown
     after the ticks are cleared. A tick on another page has no name here, so it
     is listed by what it is — the server still names every refusal. */
  const [bulkDead, setBulkDead] = React.useState<Array<{ id: string; name: string }> | null>(null);

  /* "Mark as Dead" is drawn on EVERY lead and disabled, with the reason, on
     one that is not Lost — a control that vanishes teaches nobody why. The
     server refuses a request for anything but a Lost lead as well. */
  const deadItem = (l: LeadRow) => {
    const e = deadRequestEligibility({ stage: l.stage, deadAt: l.deadAt, pending: l.deadRequestPending });
    return {
      label: "Mark as Dead",
      danger: true,
      run: () => setMarkingDead(l),
      disabled: !canMarkDead || !e.offer,
      title: !canMarkDead
        ? "Asking for a lead to be marked Dead needs the lead.work access, which yours does not carry."
        : e.offer
          ? undefined
          : e.reason,
    };
  };
  const [bulk, setBulk] = React.useState<Bulk | null>(null);
  const [picked, setPicked] = React.useState<Set<string>>(new Set());
  const [salesmanId, setSalesmanId] = React.useState("");
  const [stage, setStage] = React.useState<LeadStage>("prospect");
  const [reason, setReason] = React.useState("");
  /* The bulk Lost picker. Its own state rather than `reason`, which is the
     archive sentence; nothing is pre-selected, for the reason MarkLost gives. */
  const [lostCode, setLostCode] = React.useState("");
  const [lostNote, setLostNote] = React.useState("");
  /* A park's answers, asked once for the whole selection. */
  const [holdCode, setHoldCode] = React.useState("");
  const [hold, setHold] = React.useState<BulkHold>(EMPTY_BULK_HOLD);
  const offeredLost = React.useMemo(() => pickableLostReasons(lostReasons), [lostReasons]);
  /*
   * §4.1 — what the priority dialog currently has picked, and "" IS an answer.
   *
   * The empty string is null, which is a manager taking a judgement back off a
   * lead rather than the absence of one — null and `low` are different facts
   * and `lead-priority.ts` carries the argument. A select whose empty option
   * meant "leave it alone" would make clearing impossible from the one screen
   * that offers setting.
   */
  const [priority, setPriority] = React.useState<LeadPriority | "">("");
  const [busy, setBusy] = React.useState(false);
  /* Moving to the trash asks for the reason, then opens the impact modal —
     what leaves the phones, which tasks close, what stays — with this batch. */
  const [trashing, setTrashing] = React.useState<{ ids: string[]; reason: string; bulk: boolean; key: number } | null>(null);
  /* Archiving the same way: the reason first, then the impact modal — off the
     working list and the phones' Leads tab, owners told, tasks and stops kept. */
  const [archiving, setArchiving] = React.useState<{ ids: string[]; reason: string; bulk: boolean; key: number } | null>(null);
  const [error, setError] = React.useState<string | null>(null);


  function toggleExpanded(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /* ------------------------------------------------------------ selection */

  const pageIds = leads.map((l) => l.id);
  const allOnPage = pageIds.length > 0 && pageIds.every((id) => picked.has(id));
  const someOnPage = pageIds.some((id) => picked.has(id));

  function toggleOne(id: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function togglePage() {
    setPicked((prev) => {
      const next = new Set(prev);
      if (allOnPage) for (const id of pageIds) next.delete(id);
      else for (const id of pageIds) next.add(id);
      return next;
    });
  }

  async function selectEverything() {
    const result = await leadIdsForSelection({
      archived: showArchived,
      /* "Select everything" means everything on THIS list. Without the view
         the button's count and the set it selects are two different numbers,
         and the one people trust is the one on the button. */
      view,
      filters: {
        ...Object.fromEntries(FILTER_COLUMNS.map((c) => [c, filters[c].join(",") || undefined])),
        search: urlQ || undefined,
      },
    });
    if (!result.ok) {
      toast.push(result.error, "error");
      return;
    }
    setPicked(new Set(result.data.ids));
    if (result.data.capped) {
      toast.push(
        `Selected the first ${result.data.ids.length} — a batch is capped there. Narrow the filter to reach the rest.`,
      );
    }
  }

  function beginBulk(kind: Bulk) {
    setBulk(kind);
    setSalesmanId(firstChoosable(team));
    setStage("prospect");
    setReason("");
    setLostCode("");
    setLostNote("");
    setHoldCode("");
    setHold(EMPTY_BULK_HOLD);
    setError(null);
  }

  async function submitBulk() {
    if (!bulk) return;
    const leadIds = Array.from(picked);
    if (bulk === "trash") {
      setBulk(null);
      setTrashing({ ids: leadIds, reason, bulk: true, key: Date.now() });
      return;
    }
    if (bulk === "archive") {
      setBulk(null);
      setArchiving({ ids: leadIds, reason, bulk: true, key: Date.now() });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result =
        bulk === "reassign"
          ? await bulkAssignDeskLeads({ leadIds, ownerId: ownerIdFor(salesmanId) })
          : bulk === "stage"
            ? await bulkAdvanceLeadStage(
                bulkStagePayload(leadIds, stage, stage === "on_hold" ? holdCode : lostCode, lostNote, hold),
              )
            : bulk === "restore"
                ? await bulkRestoreLeads({ leadIds })
                : await bulkChaseLeadOwners({ leadIds });

      if (!result.ok) {
        setError(result.error);
        return;
      }
      setBulk(null);
      /* EXACTLY WHAT WAS REFUSED STAYS TICKED. Clearing the selection on a
         partial success leaves somebody to find the eleven refused leads again
         by hand, which is the work the batch was supposed to save; keeping the
         whole selection invites them to press the same button on the ones that
         already moved. */
      setPicked(new Set(result.data?.failed.map((f) => f.id) ?? []));
      toast.push(result.message ?? "Done.");
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  /* -------------------------------------------------------------- one lead */

  function begin(lead: LeadRow, kind: Acting["kind"]) {
    setActing({ lead, kind } as Acting);
    /* Opened on who has it now (or Unassigned), so the list reads the way the lead stands. */
    setSalesmanId(lead.salesmanId ?? UNASSIGNED);
    setReason("");
    /* Opened on what the lead ALREADY carries, unlike the lost-reason picker
       beside it which deliberately pre-selects nothing. The difference is what
       a default would assert: there, it would record a coded reason nobody
       chose; here it is the current answer being shown so somebody can change
       it, which is what an edit is. */
    setPriority(lead.priority ?? "");
    setError(null);
  }

  async function chase(lead: LeadRow) {
    const result = await chaseLeadOwner({ leadId: lead.id });
    if (!result.ok) {
      toast.push(result.error);
      return;
    }
    toast.push(result.message ?? "Nudged.");
    router.refresh();
  }

  async function submit() {
    if (!acting) return;
    if (acting.kind === "trash") {
      setTrashing({ ids: [acting.lead.id], reason, bulk: false, key: Date.now() });
      setActing(null);
      return;
    }
    if (acting.kind === "archive") {
      setArchiving({ ids: [acting.lead.id], reason, bulk: false, key: Date.now() });
      setActing(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result =
        acting.kind === "reassign"
          ? canReassign
            ? await assignDeskLead({ customerId: acting.lead.id, ownerId: ownerIdFor(salesmanId) })
            : await reassignLead({ leadId: acting.lead.id, salesmanId: ownerIdFor(salesmanId) ?? "" })
          : acting.kind === "priority"
              ? await setLeadPriority({
                  customerId: acting.lead.id,
                  /* "" is the cleared answer, and it has to reach the server as
                     null rather than as an omitted field — the action treats a
                     missing value as a validation failure precisely so that
                     "unjudged" is something somebody typed rather than
                     something that fell off a form. */
                  priority: priority === "" ? null : priority,
                })
              : await restoreLead({ leadId: acting.lead.id });

      if (!result.ok) {
        setError(result.error);
        return;
      }
      setActing(null);
      toast.push(result.message ?? "Done.");
      router.refresh();
    } finally {
      setBusy(false);
    }
  }


  /* The list's own controls — layout, export, the archive. In the Leads
     frame they ride on the view row; elsewhere they are the header's. */
  const listActions = (
    <div className="flex items-center gap-2">
      {/* List and Board are the frame's tabs; no second switch here. */}
      {/* The whole filtered list, fetched on the click — the table
          holds one page now, and a ten-row file from a list of 3,776
          is the version of this bug that looks like it worked. */}
      <ExportButton
        name="leads"
        count={pageInfo.total}
        fetchRows={async () => {
          const res = await exportLeadRows({
            archived: showArchived,
            /* The file holds the VIEW as well as the filters. A CSV
               downloaded from Overdue that quietly carried the whole
               book is the capped-list mistake in reverse, and whoever
               it is forwarded to has no way of noticing. */
            view,
            filters: {
              ...Object.fromEntries(
                FILTER_COLUMNS.map((c) => [c, filters[c].join(",") || undefined]),
              ),
              /* The search is a filter like any other, and a file that
                 quietly ignored it would hold a different set to the
                 table it was downloaded from. */
              search: urlQ || undefined,
            },
          });
          if (!res.ok) {
            toast.push(res.error, "error");
            return null;
          }
          return res.data.rows;
        }}
      />
      {archivedCount > 0 ? (
        <Link
          href={`${leadHref(workspace, "leads")}?view=archived`}
          className="inline-flex h-9 items-center rounded-[4px] border border-line bg-surface px-3.5 text-sm text-body no-underline hover:bg-canvas hover:no-underline"
        >
          {plural(archivedCount, "archived lead")}
        </Link>
      ) : null}
      {desks.otherDesks.length && !inHub ? (
        <RowMenu
          label="Other screens"
          items={desks.otherDesks.map((d) => ({ label: d.label, href: d.href }))}
        />
      ) : null}
      {inHub ? null : (
        <Link
          href={leadHref(workspace, "leads/intake")}
          className="inline-flex h-9 items-center rounded-[4px] bg-brand px-3.5 text-sm font-medium text-white no-underline hover:bg-brand-hover hover:no-underline"
        >
          + Add a lead
        </Link>
      )}
    </div>
  );

  return (
    <div className="p-6">
      {/*
        THE HEADING CHANGES WITH THE VIEW, and it has to.
        A page still calling itself "Leads" over a table of eleven overdue
        promises is one somebody reads as the whole book having collapsed —
        and unlike the eight filters, a view is not something the reader can
        see ticked anywhere. The words are in `lead-views.ts` beside the view
        itself, so the sentence that admits what is being shown cannot drift
        from the clause that shows it.
      */}
      {/* List · Board · Dashboard — three views of one book, one click apart. */}
      <LeadTabs workspace={workspace} />
      <ScreenHeader
        title={VIEW_TEXT[view].title}
        subtitle={VIEW_TEXT[view].subtitle}
        actions={
          showArchived ? (
            <Link
              href={leadHref(workspace, "leads")}
              className="inline-flex h-9 items-center rounded-[4px] border border-line bg-surface px-3.5 text-sm text-body no-underline hover:bg-canvas hover:no-underline"
            >
              ← Back to leads
            </Link>
          ) : (
            inHub ? null : listActions
          )
        }
      />

      {/*
        THE VIEW CHIPS AND THE STRIP SIT ABOVE THE EMPTY STATE, deliberately.
        An empty Overdue list with no way back to the whole book is a dead end
        — the reader has to guess that the URL is what put them there — and it
        is the one moment the strip is worth most, because every other tile on
        it still carries a number. Drawn inside the `leads.length` branch they
        would vanish exactly when they are needed.
      */}
      {!showArchived ? (
        <>
          <FlowTabs workspace={workspace} view={view} hrefFor={hrefFor} />
          <ViewChips
            view={view}
            hrefFor={hrefFor}
            trailing={inHub ? listActions : null}
            counts={{
              mine: tiles?.mine,
              today: tiles?.today,
              overdue: tiles?.overdue,
              expected: tiles?.expected,
              lost30: tiles?.lost30,
              unworked: desks.noNextAction,
              parked: desks.parked,
              decide: desks.suspectDecisions,
              handover: desks.handovers,
            }}
          />
          {view === "register" && !inHub ? <RegisterNote /> : null}
        </>
      ) : null}

      {leads.length === 0 ? (
        /* THE SEARCH BOX SURVIVES AN EMPTY ANSWER. It was drawn only inside
           the branch below, so a search that matched nothing — a typo, or a
           word half-typed ("shree p") on its way to one that matches — took
           the box away with the text in it, and the next keystrokes went
           nowhere. The box is the one thing somebody needs to correct a search
           that found nothing, and the sentence under it says it was the
           search, not the book. */
        <>
          <div className="mb-3 rounded-[6px] border border-line bg-surface">{filterBar}</div>
          {narrowed ? (
            <Empty
              title="No leads match"
              body="Nothing in this view matches the search or the filters above. Check the spelling, or clear them to see the whole list."
            />
          ) : (
            <Empty
              title={showArchived ? "Nothing archived" : emptyTitleFor(view)}
              body={
                showArchived
                  ? "Nobody has filed a lead away — archiving is a manager's own call, on top of what the nightly sweep already does for anything left untouched."
                  : emptyBodyFor(view)
              }
            />
          )}
        </>
      ) : (
        <>

          {/* Counted over the FILTERED list in SQL, not over the ten rows this
              page happens to hold — see `leadsPage`. Before pagination the two
              were the same number; they are not any more, and the one worth
              saying is how many the search found. */}
          {!showArchived && stale.count ? (
            <div className="mb-4 rounded-[6px] border-l-[3px] border-warn bg-warn-soft px-4 py-3">
              <div className="text-sm font-semibold text-ink">
                {plural(stale.count, "lead")} nobody has touched in {plural(staleDays, "day")}
              </div>
              <div className="mt-0.5 text-[13px] text-body">
                {stale.names.join(" · ")}
                {stale.count > stale.names.length
                  ? ` and ${stale.count - stale.names.length} more`
                  : ""}
              </div>
            </div>
          ) : null}

          {/*
            EVERYTHING THAT NARROWS THE LIST, INSIDE THE BOX THE LIST IS IN.
            The filters sat above the table and outside it, so a control that
            changes a table was drawn as though it belonged to something else —
            and on a list this long the association between the control and the
            result is the whole thing. One panel: search and dropdowns, then
            what is selected, then the rows, then the pager.
          */}
          <div className="rounded-[6px] border border-line bg-surface">
          {filterBar}

          {picked.size ? (
            <BulkBar
              count={picked.size}
              total={pageInfo.total}
              pageCount={leads.length}
              showArchived={showArchived}
              onClear={() => setPicked(new Set())}
              onSelectEverything={() => void selectEverything()}
              canReassign={canReassign}
              canTrash={canTrash}
              onAct={beginBulk}
              onMarkDead={
                canMarkDead
                  ? () =>
                      setBulkDead(
                        Array.from(picked).map((id) => ({
                          id,
                          name: leads.find((l) => l.id === id)?.name ?? "A lead on another page",
                        })),
                      )
                  : undefined
              }
            />
          ) : null}

          <Table
            chrome={false}
            minWidth={1160}
            head={
              <>
                {/* PINNED. The row's name and its actions are the two cells
                    that must survive a sideways scroll — `pinned.ts` carries
                    the argument: scroll the name off and every remaining cell
                    is an orphaned value, scroll the menu off and whether you
                    can act on a row depends on where the table is scrolled. */}
                <HeadCell width={264} className={pinnedHead("left")}>
                  {/* THE TICK RIDES IN THE PINNED CELL rather than in a column
                      of its own. `pinnedCell` is `left-0`, so a column in front
                      of it would sit under the name on any sideways scroll —
                      and the tick belongs beside the thing it identifies
                      anyway. */}
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={allOnPage}
                      /* SOME of them is not NONE of them. Unchecked at three of
                         fifteen, the box says "nothing here is selected" and a
                         click then ticks the other twelve — the opposite of
                         what an empty box promises. */
                      ref={(el) => {
                        if (el) el.indeterminate = someOnPage && !allOnPage;
                      }}
                      onChange={togglePage}
                      aria-label="Select every lead on this page"
                      title={
                        allOnPage
                          ? "Clear the leads on this page"
                          : "Select every lead on this page"
                      }
                      className="cursor-pointer accent-[#5223E0]"
                    />
                    Lead
                  </span>
                </HeadCell>
                <HeadCell width={170}>Stage</HeadCell>
                {/* What the reader should do, and when it is due. Was two
                    columns ("For you" and "Next") a screen apart. */}
                <HeadCell width={260}>What&apos;s next</HeadCell>
                <HeadCell width={150}>Owner</HeadCell>
                <HeadCell width={130}>Source</HeadCell>
                <HeadCell width={110}>Age</HeadCell>
                <HeadCell width={72} className={pinnedHead("right")} />
              </>
            }
          >
            {leads.map((l, i) => {
              const isOpen = expanded.has(l.id);
              const isWorking = l.stage !== "won" && l.stage !== "lost";
              const isStale = isWorking && l.quietDays >= staleDays;
              const hasDetail = Boolean(l.notes) || l.hasGps || Boolean(l.convertedCustomerId);
              return (
                <React.Fragment key={l.id}>
                  <Row
                    striped={i % 2 === 1}
                    /* A ticked row was distinguishable only by a 13px box, and
                       the selection crosses pages — which is exactly where
                       somebody needs to see what is still held. */
                    selected={picked.has(l.id)}
                    onClick={() => toggleExpanded(l.id)}
                  >
                    <Cell truncate={264} className={pinnedCell("left", i, picked.has(l.id))}>
                      <span className="flex items-start gap-2">
                        <input
                          type="checkbox"
                          checked={picked.has(l.id)}
                          onChange={() => toggleOne(l.id)}
                          onClick={(e: React.MouseEvent) => e.stopPropagation()}
                          aria-label={`Select ${l.name}`}
                          className="mt-0.5 cursor-pointer accent-[#5223E0]"
                        />
                        <span className="min-w-0 flex-1">
                          {/* The name is the door to the record. The row itself
                              still expands, so the one-line summary is a click
                              and the whole climb is a click — the two questions
                              a manager asks of a list are "which of these" and
                              "what is this one waiting on", and they deserve
                              different gestures. */}
                          <Link
                            href={leadHref(workspace, `leads/${l.id}`)}
                            onClick={(e: React.MouseEvent) => e.stopPropagation()}
                            className="font-medium no-underline"
                          >
                            {l.name}
                          </Link>
                          <span className="block truncate text-[12px] text-muted">
                            {[l.companyName, l.city].filter(Boolean).join(" · ") || l.mobile || "—"}
                          </span>
                        </span>
                      </span>
                    </Cell>
                    <Cell truncate={170}>
                      <Pill
                        tone={
                          displayStageOf(l.stage as LeadStage) === "customer"
                            ? "success"
                            : l.stage === "lost"
                              ? "danger"
                              : "brand"
                        }
                      >
                        {/* The seven stages people see — `won` reads Customer,
                            as on the record's bar and the board. */}
                        {(l.salesType === "distributor" ? null : flowLabelOf({
                          stage: l.stage as LeadStage,
                          verified: l.verified,
                          reviewed: l.qualificationReview === "verified",
                          converted: Boolean(l.convertedAt),
                          deskRequest: Boolean(l.deskRequest),
                          hasOrder: l.hasOrder,
                          submitHeld: l.submitHeld,
                          returned: l.returned,
                        })) ?? displayStageLabel(l.stage as LeadStage)}
                      </Pill>
                      {l.deadAt ? (
                        <span className="ml-1.5" title="Permanently Dead — read-only.">
                          <Pill tone="danger">Dead</Pill>
                        </span>
                      ) : l.deadRequestPending ? (
                        <span className="ml-1.5" title="A request to mark this lead Dead is waiting on its manager.">
                          <Pill tone="warn">Dead request pending</Pill>
                        </span>
                      ) : null}
                      <span
                        className="mt-0.5 block truncate text-[12px] text-muted"
                        title={salesTypeSentence(l.salesType)}
                      >
                        {salesTypeLabel(l.salesType)}
                      </span>
                    </Cell>
                    <Cell truncate={260}>
                      <ActionCell lead={l} viewer={viewer} />
                      <span className="mt-0.5 block">
                        <NextCell lead={l} day={day} />
                      </span>
                    </Cell>
                    <Cell truncate={150}>
                      {l.salesmanId ? (
                        <span onClick={(e: React.MouseEvent) => e.stopPropagation()}>
                          <SalesmanLink
                            workspace={workspace}
                            id={l.salesmanId}
                            name={l.salesmanName}
                            className="no-underline"
                          />
                        </span>
                      ) : (
                        <span className="text-warn-ink" title="Nobody owns this lead yet.">
                          Unassigned
                        </span>
                      )}
                    </Cell>
                    <Cell truncate={130} className="capitalize">{l.source.replace(/_/g, " ")}</Cell>
                    <Cell>
                      {plural(l.ageDays, "day")} old
                      {isStale ? (
                        <span className="block text-[12px] text-warn-ink">
                          No activity in {staleDays} days
                        </span>
                      ) : null}
                    </Cell>
                    <Cell
                      align="right"
                      className={pinnedCell("right", i)}
                      onClick={(e: React.MouseEvent) => e.stopPropagation()}
                    >
                      {showArchived ? (
                        <RowMenu
                          items={
                            l.deadAt
                              ? [{ label: "Permanently Dead — read-only", disabled: true, title: "Nothing can be done to a Dead lead." }]
                              : [{ label: "Restore it", run: () => begin(l, "restore") }, deadItem(l)]
                          }
                        />
                      ) : (
                        <RowMenu
                          items={[
                            { label: "Open the record", href: leadHref(workspace, `leads/${l.id}`) },
                            ...(l.deadAt
                              ? [{ label: "Permanently Dead — read-only", disabled: true, title: "Nothing can be done to a Dead lead." }]
                              : [
                            {
                              label: "Log a call",
                              run: () => setActivity({ kind: "call", lead: l }),
                              disabled: !workable.has(l.id),
                              title: workable.has(l.id) ? undefined : "You can log a call only on a lead in your own book.",
                            },
                            {
                              label: "Log a visit",
                              run: () => setActivity({ kind: "visit", lead: l }),
                              disabled: !workable.has(l.id),
                              title: workable.has(l.id) ? undefined : "You can log a visit only on a lead in your own book.",
                            },
                            { label: "Calls & visits", run: () => setActivity({ kind: "history", lead: l }) },
                            {
                              label: "Reassign the lead",
                              run: () => begin(l, "reassign"),
                              disabled: !(canReassign || (canReassignSalesman && workable.has(l.id))),
                              title:
                                canReassign || (canReassignSalesman && workable.has(l.id))
                                  ? undefined
                                  : "Handing a lead to another Telecaller is a manager's, on the Calling desk. Yours is not one of the hats that carries it.",
                            },
                            {
                              /* Named for what it is rather than "Set the
                                 priority", so the menu says which of the two
                                 high/medium/low fields on this shop is about
                                 to be written — the potential beside it is the
                                 salesman's estimate and is not editable here
                                 at all. */
                              label: "How hard to push it",
                              run: () => begin(l, "priority"),
                              disabled: !canPrioritise,
                              title: canPrioritise
                                ? undefined
                                : "Deciding which leads the team pushes is a manager's. Yours is not one of the hats that carries it.",
                            },
                            {
                              label: "Chase the owner",
                              run: () => void chase(l),
                              disabled: !l.salesmanId,
                              title: l.salesmanId
                                ? undefined
                                : "Nobody is working this lead — reassign it first.",
                            },
                            { label: "Archive it", danger: true, run: () => begin(l, "archive") },
                            {
                              label: "Delete — move to trash",
                              danger: true,
                              run: () => begin(l, "trash"),
                              disabled: !canTrash,
                              title: canTrash
                                ? "Off every screen until an administrator restores it from the Admin Console's Deleted leads."
                                : "Deleting a lead is a manager's. Yours is not one of the hats that carries it.",
                            },
                            deadItem(l),
                              ]),
                          ]}
                        />
                      )}
                    </Cell>
                  </Row>
                  {isOpen ? (
                    <tr
                      className={i % 2 === 1 ? "bg-canvas" : "bg-surface"}
                      onClick={() => toggleExpanded(l.id)}
                    >
                      <td colSpan={7} className="cursor-pointer border-b border-divider px-4 pb-3.5">
                        <DetailPanel
                          lead={l}
                          hasDetail={hasDetail}
                          viewer={viewer}
                          atRiskBelow={healthAtRiskBelow}
                          strongAtOrAbove={healthStrongAtOrAbove}
                        />
                      </td>
                    </tr>
                  ) : null}
                </React.Fragment>
              );
            })}
          </Table>

          {pageInfo.total > pageInfo.perPage ? (
            <Pager
              page={pageInfo.page}
              pageCount={pageInfo.pageCount}
              perPage={pageInfo.perPage}
              total={pageInfo.total}
              navigate={navigate}
            />
          ) : null}
          </div>
        </>
      )}

      {/* ------------------------------------------------------ the selection */}

      <Modal
        open={bulk !== null}
        onClose={() => setBulk(null)}
        title={
          bulk === "reassign"
            ? "Change the owner"
            : bulk === "stage"
              ? "Move the stage"
              : bulk === "archive"
                ? "Archive these leads"
                : bulk === "trash"
                  ? "Delete these leads"
                  : bulk === "restore"
                  ? "Restore these leads"
                  : "Chase the owners"
        }
        width={480}
      >
        <div className="mb-3 rounded-[6px] border border-line bg-canvas px-3 py-2.5 text-[13px] text-body">
          <span className="font-medium text-ink">{plural(picked.size, "lead")}</span> selected.
        </div>

        {bulk === "reassign" ? (
          <label className="block">
            <span className="mb-1 block text-[13px] font-medium text-ink">Move them all to</span>
            <select
              value={salesmanId}
              onChange={(e) => setSalesmanId(e.target.value)}
              className="h-9 w-full rounded-[4px] border border-line bg-surface px-2.5 text-sm text-ink outline-none focus:border-brand"
            >
              <OwnerOptions people={team} />
            </select>
            <span className="mt-1 block text-[12px] text-muted">
              One message each, naming how many — not one per lead. Anything already theirs, and
              anything archived, is left alone and named back to you.
            </span>
          </label>
        ) : null}

        {bulk === "stage" ? (
          <label className="block">
            <span className="mb-1 block text-[13px] font-medium text-ink">Move them all to</span>
            <select
              value={stage}
              onChange={(e) => setStage(e.target.value as LeadStage)}
              className="h-9 w-full rounded-[4px] border border-line bg-surface px-2.5 text-sm text-ink outline-none focus:border-brand"
            >
              {ALL_LEAD_STAGES.map((v) => (
                <option key={v} value={v}>
                  {stageLabel(v)}
                </option>
              ))}
            </select>
            <span className="mt-1 block text-[12px] text-muted">
              Each lead is checked the same way as on its own page. Any that are not ready stay
              where they are, and you will see what each one is missing.
            </span>
          </label>
        ) : null}

        {bulk === "stage" && stage === "lost" ? (
          <div className="mt-3">
            <div className="mb-1 text-[13px] font-medium text-ink">Why · required</div>
            <div className="flex flex-col gap-0.5">
              {offeredLost.map((r) => (
                <label
                  key={r.code}
                  className="flex cursor-pointer items-center gap-2 rounded-[4px] px-1.5 py-1 text-[13px] text-body hover:bg-canvas"
                >
                  <input
                    type="radio"
                    name="bulk-lost-reason"
                    value={r.code}
                    checked={lostCode === r.code}
                    onChange={() => setLostCode(r.code)}
                  />
                  {r.label}
                </label>
              ))}
            </div>
            <p className="mt-1.5 text-[12px] text-muted">
              One reason for every lead selected. A code rather than a sentence, so &ldquo;how many
              did we lose on credit terms this quarter&rdquo; is a question somebody can ask.
            </p>
            <label className="mt-3 block">
              <span className="mb-1 block text-[13px] font-medium text-ink">
                Anything to add (optional)
              </span>
              <textarea
                value={lostNote}
                onChange={(e) => setLostNote(e.target.value)}
                rows={3}
                className="w-full rounded-[4px] border border-line bg-surface px-2.5 py-2 text-sm text-ink outline-none focus:border-brand"
              />
            </label>
          </div>
        ) : null}

        {bulk === "stage" && stage === "on_hold" ? (
          <div className="mt-3">
            <div className="mb-1 text-[13px] font-medium text-ink">Why it stopped · required</div>
            <div className="flex flex-col gap-0.5">
              {holdReasons.map((r) => (
                <label
                  key={r.code}
                  className="flex cursor-pointer items-center gap-2 rounded-[4px] px-1.5 py-1 text-[13px] text-body hover:bg-canvas"
                >
                  <input
                    type="radio"
                    name="bulk-hold-reason"
                    value={r.code}
                    checked={holdCode === r.code}
                    onChange={() => setHoldCode(r.code)}
                  />
                  {r.label}
                </label>
              ))}
            </div>
            <label className="mt-3 block">
              <span className="mb-1 block text-[13px] font-medium text-ink">
                {holdCode === REASON_CODE_NEEDING_REMARKS
                  ? "In words · required for Other"
                  : "Anything to add (optional)"}
              </span>
              <textarea
                value={hold.remarks}
                onChange={(e) => setHold({ ...hold, remarks: e.target.value })}
                rows={2}
                className="w-full rounded-[4px] border border-line bg-surface px-2.5 py-2 text-sm text-ink outline-none focus:border-brand"
              />
            </label>
            <label className="mt-3 block">
              <span className="mb-1 block text-[13px] font-medium text-ink">Comes back on · required</span>
              <input
                type="date"
                value={hold.resumeDate}
                onChange={(e) => setHold({ ...hold, resumeDate: e.target.value })}
                className="h-9 w-full rounded-[4px] border border-line bg-surface px-2.5 text-sm text-ink outline-none focus:border-brand"
              />
            </label>
            <label className="mt-3 block">
              <span className="mb-1 block text-[13px] font-medium text-ink">What happens then · required</span>
              <input
                type="text"
                value={hold.actionText}
                onChange={(e) => setHold({ ...hold, actionText: e.target.value })}
                className="h-9 w-full rounded-[4px] border border-line bg-surface px-2.5 text-sm text-ink outline-none focus:border-brand"
              />
            </label>
            <label className="mt-3 block">
              <span className="mb-1 block text-[13px] font-medium text-ink">On · required</span>
              <input
                type="date"
                value={hold.actionDate}
                onChange={(e) => setHold({ ...hold, actionDate: e.target.value })}
                className="h-9 w-full rounded-[4px] border border-line bg-surface px-2.5 text-sm text-ink outline-none focus:border-brand"
              />
            </label>
            <p className="mt-1.5 text-[12px] text-muted">
              One answer for every lead selected. Each lead&rsquo;s next action is owed by its own
              owner; a lead nobody owns is named back to you rather than given to someone else, and
              a lead already on hold, or one that is Lost or already a sale, is left as it is.
            </p>
          </div>
        ) : null}

        {bulk === "archive" ? (
          <label className="block">
            <span className="mb-1 block text-[13px] font-medium text-ink">Why · required</span>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={3}
              className="w-full rounded-[4px] border border-line bg-surface px-2.5 py-2 text-sm text-ink outline-none focus:border-brand"
            />
            <span className="mt-1 block text-[12px] text-muted">
              The same sentence goes to every owner losing a lead here — a lead vanishing off
              somebody&rsquo;s list with no explanation is the failure this whole app exists to
              avoid.
            </span>
          </label>
        ) : null}

        {bulk === "trash" ? (
          <label className="block">
            <span className="mb-1 block text-[13px] font-medium text-ink">Why · required</span>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={3}
              placeholder="e.g. Duplicate of another lead, test entry, not a real business"
              className="w-full rounded-[4px] border border-line bg-surface px-2.5 py-2 text-sm text-ink outline-none focus:border-brand"
            />
            <span className="mt-1 block text-[12px] text-muted">
              They leave every screen — lists, the calling queue, search, reports and the salesmen&rsquo;s
              phones. Nothing is lost: an administrator can restore them from the Admin Console&rsquo;s
              Deleted leads with all their history. Anything that is not a lead, or not in your book, is left
              alone and named back to you.
            </span>
          </label>
        ) : null}

        {bulk === "restore" ? (
          <p className="text-[13px] text-body">
            They go back to their owners&rsquo; working lists.
          </p>
        ) : null}

        {bulk === "chase" ? (
          <p className="text-[13px] text-body">
            One nudge per owner, naming how many leads and the first few of them. Anything nobody
            owns is named back to you instead — there is nobody to chase.
          </p>
        ) : null}

        {error ? <p className="mt-2 text-[13px] text-danger">{error}</p> : null}

        <div className="mt-4 flex justify-end gap-2">
          <Button tone="quiet" onClick={() => setBulk(null)}>
            Cancel
          </Button>
          <Button
            tone={bulk === "archive" || bulk === "trash" ? "danger" : "primary"}
            disabled={
              busy ||
              (bulk === "reassign" && !salesmanId) ||
              ((bulk === "archive" || bulk === "trash") && reason.trim().length < 3) ||
              (bulk === "stage" &&
                !bulkStageReady(
                  stage,
                  stage === "on_hold" ? holdCode : lostCode,
                  stage === "on_hold" ? holdReasons : offeredLost,
                  hold,
                ))
            }
            onClick={() => void submitBulk()}
          >
            {busy ? "Working…" : bulk === "trash" || bulk === "archive" ? "Next: what this affects" : `Apply to ${picked.size}`}
          </Button>
        </div>
      </Modal>

      {trashing ? (
        <ImpactDialog
          key={trashing.key}
          kind={LEAD_TRASH_KIND}
          id={leadTrashKey(trashing.ids)}
          confirmLabel="Move to trash"
          onClose={() => setTrashing(null)}
          onConfirm={async (confirmation) => {
            const result = await trashLeads({ ids: trashing.ids, reason: trashing.reason }, confirmation);
            if (result.ok) {
              /* Exactly what was refused stays ticked — see submitBulk. */
              if (trashing.bulk) setPicked(new Set(result.data?.failed.map((f) => f.id) ?? []));
              toast.push(result.message ?? "Moved to the trash.");
              router.refresh();
            }
            return result;
          }}
        />
      ) : null}

      {archiving ? (
        <ImpactDialog
          key={archiving.key}
          kind="lead-archive"
          id={impactBatch(archiving.ids)}
          onClose={() => setArchiving(null)}
          onConfirm={async (confirmation) => {
            if (archiving.bulk) {
              const result = await bulkArchiveLeads({ leadIds: archiving.ids, reason: archiving.reason }, confirmation);
              if (result.ok) {
                /* Exactly what was refused stays ticked — see submitBulk. */
                setPicked(new Set(result.data?.failed.map((f) => f.id) ?? []));
                toast.push(result.message ?? "Archived.");
                router.refresh();
              }
              return result;
            }
            const result = await archiveLead({ leadId: archiving.ids[0], reason: archiving.reason }, confirmation);
            if (result.ok) {
              toast.push(result.message ?? "Archived.");
              router.refresh();
            }
            return result;
          }}
        />
      ) : null}

      {markingDead ? (
        <MarkDeadDialog key={markingDead.id} lead={markingDead} onClose={() => setMarkingDead(null)} />
      ) : null}
      {bulkDead ? (
        <BulkMarkDeadDialog
          key={bulkDead.map((l) => l.id).join(",")}
          leads={bulkDead}
          onSent={() => setPicked(new Set())}
          onClose={() => setBulkDead(null)}
        />
      ) : null}

      <ReasonModal
        open={acting?.kind === "archive"}
        onClose={() => setActing(null)}
        title="Archive this lead"
        subject={acting?.lead.name}
        subjectDetail={
          acting
            ? [acting.lead.companyName, acting.lead.city].filter(Boolean).join(" · ") || undefined
            : undefined
        }
        fieldLabel="Why · required"
        reason={reason}
        onReasonChange={setReason}
        confirmLabel="Next: what this affects"
        busy={busy}
        error={error}
        onConfirm={() => void submit()}
      />

      <ReasonModal
        open={acting?.kind === "trash"}
        onClose={() => setActing(null)}
        title="Delete this lead"
        subject={acting?.lead.name}
        subjectDetail={
          acting
            ? [acting.lead.companyName, acting.lead.city].filter(Boolean).join(" · ") || undefined
            : undefined
        }
        fieldLabel="Why · required — e.g. duplicate, test entry, not a real business"
        reason={reason}
        onReasonChange={setReason}
        confirmLabel="Next: what this affects"
        busy={busy}
        error={error}
        onConfirm={() => void submit()}
      />

      {activity?.kind === "call" ? (
        <GeneralCallDialog customerId={activity.lead.id} leadName={activity.lead.name} onClose={() => setActivity(null)} onSaved={() => router.refresh()} />
      ) : null}
      {activity?.kind === "visit" ? (
        <ManualVisitDialog customerId={activity.lead.id} leadName={activity.lead.name} onClose={() => setActivity(null)} onSaved={() => router.refresh()} />
      ) : null}
      {activity?.kind === "history" ? (
        <HistoryDialog customerId={activity.lead.id} leadName={activity.lead.name} onClose={() => setActivity(null)} />
      ) : null}

      <Modal
        open={acting?.kind === "reassign" || acting?.kind === "restore"}
        onClose={() => setActing(null)}
        title={acting?.kind === "reassign" ? "Reassign the lead" : "Restore this lead"}
        width={460}
      >
        {/* The two kinds this modal is FOR, named rather than taken as
            "anything that is not an archive" — that shape was already one
            unnamed kind away from drawing the restore sentence over a dialog
            about something else, and the priority dialog below made it two. */}
        {acting && (acting.kind === "reassign" || acting.kind === "restore") ? (
          <>
            <div className="mb-3 rounded-[6px] border border-line bg-canvas px-3 py-2.5 text-[13px]">
              <div className="font-medium text-ink">{acting.lead.name}</div>
              <div className="text-muted">
                {[acting.lead.companyName, acting.lead.city].filter(Boolean).join(" · ") || "—"}
              </div>
            </div>

            {acting.kind === "reassign" ? (
              <label className="block">
                <span className="mb-1 block text-[13px] font-medium text-ink">Move it to</span>
                <select
                  value={salesmanId}
                  onChange={(e) => setSalesmanId(e.target.value)}
                  className="h-9 w-full rounded-[4px] border border-line bg-surface px-2.5 text-sm text-ink outline-none focus:border-brand"
                >
                  <OwnerOptions people={team} />
                </select>
                <span className="mt-1 block text-[12px] text-muted">
                  Both sides are told — {acting.lead.salesmanName ?? "whoever has it now"} that it
                  moved, and the new owner that it is theirs.
                </span>
              </label>
            ) : (
              <p className="text-[13px] text-body">
                It goes back to {acting.lead.salesmanName ?? "its owner"}&rsquo;s working list.
              </p>
            )}

            {error ? <p className="mt-2 text-[13px] text-danger">{error}</p> : null}

            <div className="mt-4 flex justify-end gap-2">
              <Button tone="quiet" onClick={() => setActing(null)}>
                Cancel
              </Button>
              <Button
                tone="primary"
                disabled={
                  busy ||
                  (acting.kind === "reassign" &&
                    (!salesmanId || salesmanId === (acting.lead.salesmanId ?? UNASSIGNED)))
                }
                onClick={() => void submit()}
              >
                {busy ? "Saving…" : acting.kind === "reassign" ? "Reassign" : "Restore"}
              </Button>
            </div>
          </>
        ) : null}
      </Modal>

      {/* ------------------------------------------------- §4.1 the priority */}

      <Modal
        open={acting?.kind === "priority"}
        onClose={() => setActing(null)}
        title="How hard to push this lead"
        width={460}
      >
        {acting?.kind === "priority" ? (
          <>
            <div className="mb-3 rounded-[6px] border border-line bg-canvas px-3 py-2.5 text-[13px]">
              <div className="font-medium text-ink">{acting.lead.name}</div>
              <div className="text-muted">
                {[acting.lead.companyName, acting.lead.city].filter(Boolean).join(" · ") || "—"}
              </div>
              {/* THE POTENTIAL IS QUOTED BACK, because the judgement is made
                  against it and not instead of it. A manager marking a shop
                  worth three lakh as low priority should be looking at the
                  three lakh while they do it — that pairing is the whole
                  reason the two fields are not one. */}
              <div className="mt-1 text-[12px] text-muted">
                {Number(acting.lead.estimatedPotentialPaise)
                  ? `${money(Number(acting.lead.estimatedPotentialPaise))} a month, the salesman reckons`
                  : "Nobody has estimated what this shop could spend"}
              </div>
            </div>

            <label className="block">
              <span className="mb-1 block text-[13px] font-medium text-ink">Priority</span>
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value as LeadPriority | "")}
                className="h-9 w-full rounded-[4px] border border-line bg-surface px-2.5 text-sm text-ink outline-none focus:border-brand"
              >
                {/* FIRST AND ALWAYS OFFERED, because taking the judgement back
                    off has to be as easy as making it — a manager who cannot
                    undo one stops making them. It is not the same answer as
                    Low: this says nobody has judged the lead, which is what
                    every row in the book says until somebody does. */}
                <option value="">{priorityLabel(null)} — nobody has judged it</option>
                {LEAD_PRIORITIES.map((v) => (
                  <option key={v} value={v}>
                    {priorityLabel(v)}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-[12px] text-muted">
                {prioritySentence(priority === "" ? null : priority)} It says how hard to push this
                one, never what the shop is worth — that is the potential above, and it is the
                salesman&rsquo;s.
              </span>
            </label>

            {error ? <p className="mt-2 text-[13px] text-danger">{error}</p> : null}

            <div className="mt-4 flex justify-end gap-2">
              <Button tone="quiet" onClick={() => setActing(null)}>
                Cancel
              </Button>
              <Button tone="primary" disabled={busy} onClick={() => void submit()}>
                {busy ? "Saving…" : "Save"}
              </Button>
            </div>
          </>
        ) : null}
      </Modal>
    </div>
  );
}

/**
 * §8.4 — THE DUE DATE, AND IT CARRIED NO URGENCY WHATEVER.
 *
 * This cell printed `shortDate(nextFollowUpDate)` in the same ink as every
 * other cell on the row. On four hundred leads that means a promise somebody
 * broke a fortnight ago is drawn exactly like one due next month, on the
 * default screen of the whole workspace — the list sorts the urgent work to the
 * top and then says nothing whatever about it, and a manager scanning down has
 * to read and subtract every date to find out which ones are bleeding.
 *
 * TWO THINGS ARE FIXED HERE AND THE SECOND IS THE ONE NOBODY WOULD LOOK FOR.
 *
 * The tone is the first: `owedTone` — red past its day, amber on the day, plain
 * ahead of it. It is not decided here, because the record's own strip has to be
 * able to agree with it: one lead may not read urgent on one screen and
 * ordinary on the other, which is what `lib/customer-health.ts` was written
 * about on the day "at risk" meant two things in two places.
 *
 * THE COLUMN IT READS IS THE SECOND. `lead_next_follow_up_date` is the
 * salesman's own diary; §24's action is not in it and neither is a parked
 * lead's resume day — so the cell was silent about two of the three ways a lead
 * can owe somebody a morning, and silent in the direction that HIDES work.
 * `leadOwed` answers with the EARLIEST of the three and names which one it is,
 * which is what the handset already settled for the same question (`LEAD_WHENS`
 * in `mbos-app/src/engines/leads.ts`) and what the CRM already answers about a
 * customer's next step. The Next dropdown above the table and the order the
 * list is drawn in read the same three columns through `OWED_DATE_SQL`, so the
 * bar, the header and the row cannot disagree about one lead.
 *
 * NAMING WHICH DAY IT IS, IS WHAT PAYS FOR THE WIDTH. "Promised", "Off hold"
 * and "Next action" are three different mornings, and one date standing for all
 * three is a figure nobody can act on.
 *
 * A LEAD OWING NOTHING IS SAID IN WORDS AND DRAWN PLAIN. It is a real failure —
 * §24 says an active lead may not sit like this — but it is a DIFFERENT one
 * from a missed promise, and the desk that chases it is a link at the top of
 * this very screen. Colouring it here would claim the two are the same size of
 * problem and, on a fresh book where most leads have nothing owed, would fill
 * the column with a colour that then means nothing anywhere.
 */
function NextCell({ lead, day }: { lead: LeadRow; day: string }) {
  const owed = leadOwed(lead, day);
  if (!owed) {
    return <span className="text-muted">Nothing owed</span>;
  }

  const tone = owedTone(owed);
  return (
    <span title={owedSentence(owed, shortDate)}>
      <span
        className={cx(
          "block truncate",
          tone === "danger"
            ? "font-semibold text-danger"
            : tone === "warn"
              ? "font-semibold text-warn-ink"
              : "text-body",
        )}
      >
        {shortDate(owed.date)}
        {/* How late, on the row rather than only on the hover: "12 Sep" in red
            says something is wrong and leaves a manager to subtract to find out
            how wrong. */}
        {owed.daysLate > 0 ? ` · ${plural(owed.daysLate, "day")} late` : null}
        {owed.isToday ? " · today" : null}
      </span>
      <span className="block truncate text-[12px] text-muted">{owedWord(owed)}</span>
    </span>
  );
}

/**
 * §8.4's PRODUCT AND MONTHLY REQUIREMENT — the two answers that say how big a
 * lead actually is, as against how big somebody guessed it might be.
 *
 * The product is the SKU resolved at qualification and never the free-text
 * `lead_requirement`: the requirement is a shop describing a job in its own
 * words ("thinner for a spray booth"), which is the right thing to store and
 * the wrong thing to put in a 170px column, where it would print four words and
 * cut the sentence off mid-clause. The record draws both; a column somebody
 * SCANS draws the one that is a name.
 *
 * LITRES, SAID OUT LOUD, EVERY TIME. §L: there is no SKU at capture, so a
 * lead's monthly requirement is the one quantity in MahekOne that is not cans —
 * and the commitment one column along IS cans. Two units on one screen is
 * survivable only while no cell is ever ambiguous about which it is holding,
 * and nothing anywhere adds them together, because nothing can:
 * `products.priceSource` is still `unset` and there is no packing to convert
 * through.
 *
 * NOTHING RECORDED IS SAID IN WORDS rather than left blank, the same rule the
 * priority badge follows. It is most of an imported book, and a blank cell
 * reads as a value that failed to load rather than as a question nobody asked.
 */
function WantsCell({ lead }: { lead: LeadRow }) {
  const litres = lead.monthlyVolumeLitres;
  return (
    <span>
      <span
        className={cx("block truncate", lead.requiredProductName ? "text-body" : "text-muted")}
        title={
          lead.requiredProductName ??
          "Nobody has named a product on this lead. It is asked at qualification."
        }
      >
        {lead.requiredProductName ?? "No product named"}
      </span>
      <span
        className="block truncate text-[12px] text-muted"
        title={
          litres
            ? "What this shop gets through in a month, in litres — a lead has no SKU yet, so it is the one quantity here that is not cans."
            : "Nobody has recorded how much this shop uses in a month."
        }
      >
        {litres ? `${litres.toLocaleString("en-IN")} L a month` : "No monthly figure"}
      </span>
    </span>
  );
}

/**
 * WHAT SOMEBODY GUESSED, AND WHAT SOMEBODY WAS ACTUALLY PROMISED.
 *
 * The potential is an ESTIMATE typed by whoever raised the lead, and it has
 * stood alone in this column since the list shipped. §8.4 asks for the expected
 * sales value beside it, and the pair is the point: a shop guessed at three
 * lakhs with the customer's own promise of eighty thousand against it is a lead
 * somebody is converting, and the same shop with nothing promised is a number
 * nobody has tested. A column apart, those two facts are never connected — the
 * same argument that put the manager's priority immediately after the estimate
 * rather than three columns along.
 *
 * §3.4 IS DRAWN RATHER THAN RESTATED. A commitment is a day AND a size, and
 * `hasCommitment` is the one answer to that — `confirmedCommitmentSql` in the
 * read, `commitmentState` on the record — so this cell reads the flag rather
 * than re-deciding it from the three columns beside it. A day with no size is
 * still SHOWN and says so: "around the 25th" is a follow-up somebody owes and
 * is deliberately not counted, and hiding it would hide the fact that nobody
 * asked how much.
 *
 * THE QUANTITY IS CANS, said on the line, because the requirement in the column
 * to its left is litres and nothing converts between them.
 */
function PotentialCell({ lead }: { lead: LeadRow }) {
  const potential = Number(lead.estimatedPotentialPaise);
  const value = Number(lead.expectedOrderValuePaise);
  const cans = lead.expectedOrderCans;

  /* What the customer actually said, in the order it is worth reading: the
     money where there is any, the cans where there is not, and the bare day
     where nobody asked either. */
  const promised = lead.expectedOrderDate
    ? value
      ? `${money(value)} by ${shortDate(lead.expectedOrderDate)}`
      : cans
        ? `${plural(cans, "can")} by ${shortDate(lead.expectedOrderDate)}`
        : `Due ${shortDate(lead.expectedOrderDate)} — no size asked`
    : null;

  return (
    <span>
      <span className={cx("block truncate", potential ? "text-body" : "text-muted")}>
        {potential ? money(potential) : "Not estimated"}
      </span>
      {promised ? (
        <span
          className={cx(
            "block truncate text-[12px]",
            lead.hasCommitment ? "text-body" : "text-muted",
          )}
          title={
            lead.hasCommitment
              ? "What the customer committed to: a day and a size. §3.4 counts this one."
              : "A day with no quantity and no value against it. §3.4 keeps it as a follow-up and deliberately does not count it as a commitment, because nobody has asked how much."
          }
        >
          {promised}
        </span>
      ) : (
        <span
          className="block truncate text-[12px] text-muted"
          title="Nobody has asked this shop for a first order yet."
        >
          Nothing promised
        </span>
      )}
    </span>
  );
}

/**
 * The hover under the stage, saying what the ladder means.
 *
 * `salesTypeLabel` is the only vocabulary — a second set of words for the same
 * three codes typed into a screen is how one shop comes to read two ways — and
 * the hints come off `SALES_TYPES` for the same reason. The fourth answer gets
 * one sentence: a lead with no sales type climbs the same stages as every
 * other (one ladder, Nov 2026), so all it is missing is who bills them.
 */
function salesTypeSentence(type: LeadSalesType | null): string {
  if (!type) {
    return "Not set yet — the lead climbs the same stages as every other. Set it to say who bills them.";
  }
  const hint = SALES_TYPES.find((s) => s.code === type)?.hint;
  return hint ? `${salesTypeLabel(type)} — ${hint}` : salesTypeLabel(type);
}

/**
 * What "health" means for a row here.
 *
 * A lead that has never ordered is in NO health band — inventing one would be
 * the same mistake the owner dashboard's four bands exist to avoid for a
 * customer with no order history. Only a WON lead has a linked customer, and
 * only that customer has a real score (`customers.health_score`, computed by
 * `recomputeHealthScore` from actual orders, visits, bills and complaints —
 * never typed), so everything else says plainly that there is nothing to
 * show yet and why.
 */
function HealthCell({
  lead,
  atRiskBelow,
  strongAtOrAbove,
}: {
  lead: LeadRow;
  atRiskBelow: number;
  strongAtOrAbove: number;
}) {
  if (!lead.convertedCustomerId) {
    return (
      <span
        className="text-[12px] text-muted"
        title="Health is computed from order history. This shop has never ordered, so there is nothing to score yet."
      >
        Not a customer yet
      </span>
    );
  }
  if (lead.customerHealthScore == null) {
    return <span className="text-[12px] text-muted">Converted — not scored yet</span>;
  }

  /*
   * B3-16 — THE BAND OWNS THE WORD, and this cell is where it did not.
   *
   * It read `score < 40` and printed "At risk", which is the phrase the
   * owner's retention report uses for a customer 1.25 of their own cycles
   * overdue. Two questions, one phrase, two screens a manager and an owner
   * both read. A shop ordering every week that owes money scored 30 here and
   * was called at risk of leaving; it was at risk of nothing of the kind.
   */
  const view = healthView(
    {
      band: lead.customerHealthBand,
      score: lead.customerHealthScore,
      components: null,
    },
    { watchBelow: atRiskBelow, strongAtOrAbove: strongAtOrAbove },
  );
  return (
    <span className="block">
      <span className="flex items-center gap-1.5">
        {/* The retention answer. */}
        <Pill tone={view.bandTone === "danger" ? "danger" : view.bandTone === "warn" ? "warn" : "success"}>
          {view.bandLabel}
        </Pill>
        {/* And the score beside it, saying only what a score can say. */}
        <span
          className={
            view.scoreTone === "danger"
              ? "text-[12px] font-medium text-danger"
              : view.scoreTone === "warn"
                ? "text-[12px] font-medium text-warn-ink"
                : "text-[12px] font-medium text-muted"
          }
          title={
            view.watch
              ? "Below the score worth watching. That is about payments, complaints and visits — not about whether they have stopped buying, which is what the band beside it answers."
              : undefined
          }
        >
          {view.score}
          {view.watch ? " · watch" : ""}
        </span>
      </span>
      <span className="mt-0.5 block truncate text-[12px] text-muted">
        {lead.customerLastOrderDate
          ? `Last order ${shortDate(lead.customerLastOrderDate)}`
          : "Never ordered since"}
        {Number(lead.customerOutstandingPaise)
          ? ` · ${money(Number(lead.customerOutstandingPaise))} owing`
          : ""}
      </span>
    </span>
  );
}

/* ═══════════════════════════════════════════════════════ §7, on a row */

/**
 * A `LeadRow` read as the five facts the engine asks for.
 *
 * Written once, here, because the row cell and the cross-vantage panel both
 * need it and two readings of "what is true of this lead" is how one screen
 * comes to tell two people different things about one shop. The stage is cast
 * for the same reason every other read of it on this screen is: the column
 * arrives from the database as a plain string and `LeadRow` types it as one.
 */
function factsOf(lead: LeadRow): LeadActionFacts {
  return {
    stage: lead.stage as LeadStage,
    salesType: lead.salesType as LeadSalesType | null,
    hasCommitment: lead.hasCommitment,
    hasOrder: lead.hasOrder,
    sampleAwaitingDispatch: lead.sampleAwaitingDispatch,
    verified: lead.verified,
    submitHeld: lead.submitHeld,
    qualificationReview: lead.qualificationReview,
    qualificationComplete: lead.qualificationReady,
  };
}

/** The seats this row carries, as `vantagesFor` wants them. */
function seatsOf(lead: LeadRow) {
  /* `salesmanId` IS `owner_id` — the list names the column for the person
     rather than for the foreign key, which is the right word on a screen and
     the wrong one here, where the seat is what is being matched. */
  return {
    ownerId: lead.salesmanId,
    backOfficeAmId: lead.backOfficeAmId,
    leadManagerId: lead.leadManagerId,
    salesManagerId: lead.salesManagerId,
  };
}

/**
 * How the tones the engine returns are drawn.
 *
 * MUTED IS NOT A PILL, and that is the whole of the mapping's judgement.
 * `lead-role-action.ts` says in its own header that "Nothing operational
 * pending" drawn at the weight of "Payment follow-up" would be read as a task,
 * and a pill is exactly that weight — it is the shape this console uses for
 * something worth noticing. So the three live tones get the house pill and the
 * fourth gets plain muted text, which is the absence of one rather than a
 * fourth colour. No new skin, and nothing outside the tokens.
 */
function ActionPill({ action }: { action: LeadAction }) {
  if (action.tone === "muted") {
    return <span className="text-[13px] text-muted">{action.label}</span>;
  }
  return <Pill tone={action.tone}>{action.label}</Pill>;
}

/**
 * §7 for the person reading the screen.
 *
 * The vantage is resolved per row and the FIRST one is what the cell prints —
 * `vantagesFor` orders them most specific first, and the argument for that
 * ordering is in `lib/lead-vantage.ts`. The hover names which job produced the
 * sentence, because the same reader legitimately reads this column as two
 * different people down one page and a sentence with no subject is one nobody
 * can check.
 *
 * NO VANTAGE IS SAID IN WORDS rather than left blank. It is a real answer —
 * somebody holding the leads module through an app that gives them no job on
 * this particular shop — and a blank cell in a column of instructions reads as
 * data that failed to load, which is the rule the priority cell two columns
 * along already follows.
 */
function ActionCell({ lead, viewer }: { lead: LeadRow; viewer: VantageViewer }) {
  const vantage = primaryVantage(viewer, seatsOf(lead));
  if (!vantage) {
    return (
      <span
        className="text-[13px] text-muted"
        title="You are not named on this lead. Click the row to see who needs to do what."
      >
        Nothing for you
      </span>
    );
  }
  const action = roleAction(factsOf(lead), vantage);
  return (
    <span title={`${vantageAsYou(vantage)}. ${action.label}.`}>
      <ActionPill action={action} />
    </span>
  );
}

/**
 * THE SAME LEAD READ BY ALL FIVE, which is the affordance §7 is actually for.
 *
 * A manager's question about a stuck lead is not "what do I do" — his own verb
 * is already on the row — it is "what is owed, and by whom". Five sentences
 * side by side answer it in one glance: a lead in Negotiation where the
 * manager reads "Confirm actual order" and the salesman reads "Negotiation
 * visit" is a lead where two people are each waiting for the other, and there
 * is nowhere else in the product that fact is visible.
 *
 * It is in the EXPANDED ROW and not on the row itself, because five
 * instructions where one is wanted is how a worklist becomes a report. The row
 * carries the reader's own; opening it asks the second question.
 *
 * The reader's own vantages are MARKED rather than removed from the list. A
 * table with one row quietly missing is one nobody can count against the
 * specification, and "this one is yours" is the useful mark anyway.
 */
function RoleReadings({ lead, viewer }: { lead: LeadRow; viewer: VantageViewer }) {
  /* EVERY vantage the reader holds, not just the one the row printed. A sales
     manager who is also the named back office person on this lead is being
     asked for two different things by two of these five rows, and the panel
     exists precisely to show that. */
  const mine = new Set<LeadVantage>(vantagesFor(viewer, seatsOf(lead)));
  const facts = factsOf(lead);
  return (
    <div className="col-span-4 border-t border-divider pt-2">
      <div className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
        Who needs to do what
      </div>
      {/* Wraps rather than scrolls: five short phrases fit one line on a desk
          and stack on a phone, and a sideways scroll inside an expanded row is
          a thing nobody finds. */}
      <div className="mt-1 flex flex-wrap gap-x-6 gap-y-1.5">
        {LEAD_VANTAGES.map((v) => {
          const action = roleAction(facts, v);
          return (
            <span key={v} className="flex items-baseline gap-1.5 text-[13px]">
              <span className="text-muted">
                {vantageLabel(v)}
                {mine.has(v) ? " · you" : ""}
              </span>
              <ActionPill action={action} />
            </span>
          );
        })}
      </div>
    </div>
  );
}

/**
 * §8.4's views as a chip strip, which is the one control that says this screen
 * has more than one list in it.
 *
 * Chips rather than tabs, and above the filter bar rather than in it, because
 * a view changes what the list IS while a filter narrows what it already is —
 * the same argument the handset's Everything / Customers / Leads chips carry.
 * A view hidden inside the filter menu is one people misread as a filter they
 * forgot to clear.
 *
 * Every chip is a plain link, so a view survives a bookmark, a refresh and a
 * link pasted into WhatsApp. `hrefFor` keeps the filters, which is the whole
 * point: "everything Rakesh has, and of those the overdue ones" is two clicks
 * and neither undoes the other.
 */
function ViewChips({
  view,
  hrefFor,
  counts,
  trailing,
}: {
  view: LeadView;
  /** Drawn at the far end of the row. */
  trailing?: React.ReactNode;
  hrefFor: (params: Record<string, string>) => string;
  /** How many leads each view holds. A missing count draws no number. */
  counts: Partial<Record<LeadView, number>>;
}) {
  const more = VIEW_MORE as readonly LeadView[];
  const chips = (VIEW_CHIPS as readonly LeadView[]).filter((v) => !more.includes(v));
  const inMore = more.includes(view);
  const badge = (v: LeadView) => {
    const n = counts[v];
    if (n == null || n === 0) return null;
    return (
      <span
        className={cx(
          "ml-1.5 inline-flex h-[18px] min-w-5 items-center justify-center rounded-[9px] px-1.5 text-[11px] font-medium tabular-nums",
          v === "overdue" || v === "unworked" ? "bg-danger-soft text-danger" : "bg-canvas text-muted",
        )}
      >
        {n}
      </span>
    );
  };
  return (
    <nav aria-label="Lead views" className="mb-4 flex flex-wrap items-center gap-1.5">
      {chips.map((v) => {
        const active = v === view;
        return (
          <Link
            key={v}
            href={hrefFor({ view: v })}
            aria-current={active ? "page" : undefined}
            title={VIEW_TEXT[v].subtitle}
            className={cx(
              "inline-flex h-8 items-center rounded-[16px] border px-3 text-[13px] no-underline hover:no-underline",
              active
                ? "border-brand bg-brand-soft font-medium text-[#5223E0]"
                : "border-line bg-surface text-body hover:bg-canvas",
            )}
          >
            {VIEW_TEXT[v].title}
            {badge(v)}
          </Link>
        );
      })}
      <RowMenu
        label={inMore ? VIEW_TEXT[view].title : "More views"}
        items={more.map((v) => ({
          label: `${VIEW_TEXT[v].title}${counts[v] ? ` (${counts[v]})` : ""}`,
          href: hrefFor({ view: v }),
        }))}
      />
      {trailing ? <div className="ml-auto">{trailing}</div> : null}
    </nav>
  );
}

/** The lead flow's lists, in its own words. Customers have left the funnel, so
 *  that one opens the customer list (the CRM's own, the only one there is). */
function FlowTabs({
  workspace,
  view,
  hrefFor,
}: {
  workspace: LeadWorkspace;
  view: LeadView;
  hrefFor: (params: Record<string, string>) => string;
}) {
  const tab = (active: boolean) =>
    cx(
      "inline-flex h-9 items-center border-b-2 px-1 text-[13px] whitespace-nowrap no-underline hover:no-underline",
      active ? "border-brand font-medium text-ink" : "border-transparent text-muted hover:text-ink",
    );
  return (
    <nav aria-label="Lead lists" className="mb-3 flex gap-5 overflow-x-auto border-b border-line">
      {FLOW_VIEWS.map((v) => (
        <Link key={v} href={hrefFor({ view: v })} aria-current={v === view ? "page" : undefined} className={tab(v === view)}>
          {VIEW_TEXT[v].title}
        </Link>
      ))}
      {workspace === "crm" ? (
        <Link href="/crm/customers" className={tab(false)}>
          Customers
        </Link>
      ) : null}
    </nav>
  );
}

/**
 * THE REGISTER SAYS THAT HALF OF IT IS NO LONGER BEING FED.
 *
 * A list headed "Distributors & third-party" with a distributor column and no
 * sentence reads as a book somebody is still filling, and the leads on that
 * ladder read as work in progress — which is exactly what they are not. Mahek
 * withdrew the distributor track because nobody in the building had the
 * authority to complete its appointment approval, so the leads on it were
 * parked half way up a ladder with no end, indistinguishable on every screen
 * from leads somebody was working. That is the failure this paragraph exists
 * to stop happening a second time on the one screen that gathers them.
 *
 * The words come from `retiredLadderNote`, which reads the `retired` flag on
 * `SALES_TYPES` rather than asserting anything: deleting that single line
 * turns the ladder back on everywhere at once, and this sentence off with it.
 * A note typed into this file would go on telling people the track was closed
 * for as long as it took somebody to notice.
 */
function RegisterNote() {
  const note = retiredLadderNote();
  if (!note) return null;
  return (
    <div className="mb-4 rounded-[6px] border-l-[3px] border-line-strong bg-canvas px-4 py-3">
      <div className="text-sm font-semibold text-ink">The distributor ladder is closed</div>
      <div className="mt-0.5 text-[13px] text-pretty text-body">{note}</div>
    </div>
  );
}

/**
 * AN EMPTY LIST HAS TO SAY WHICH KIND OF EMPTY IT IS.
 *
 * "No leads" under a view is a sentence about the whole book, and on Overdue
 * it is the opposite of the truth — an empty Overdue list is the rule working,
 * and drawing it as an absence of data is how somebody concludes the screen is
 * broken and stops opening it. The same distinction the Overdue screen already
 * makes with its answered count, made here with words because this view has no
 * second figure to make it with.
 */
function emptyTitleFor(view: LeadView): string {
  switch (view) {
    case "mine": return "Nothing with your name on it";
    case "today": return "Nothing owed today";
    case "overdue": return "Nothing overdue";
    case "expected": return "Nobody has committed to an order";
    case "lost30": return "Nothing lost this month";
    case "register": return "Nobody on this register";
    default: return "No leads";
  }
}

function emptyBodyFor(view: LeadView): string {
  switch (view) {
    case "mine":
      return "No lead here carries your seat — not as its owner, not as its lead manager and not as its back office person. That is a fact about the seats rather than about your work: the For you column says what a lead wants from whoever is reading it.";
    case "today":
      return "No next action falls today and no parked lead comes back today, under these filters. §24 is the rule that stops a lead sitting with nothing owed by anybody — an empty day here is that rule working rather than a screen with nothing in it.";
    case "overdue":
      return "Every promise on this book has either been kept or is still in the future. This is the one list that is supposed to empty itself.";
    case "expected":
      return "§3.4 counts a commitment as a day AND a size. A day on its own is a follow-up somebody has to make and is deliberately not counted here — so an empty list can mean nobody was asked how much, rather than nobody promised anything.";
    case "lost30":
      return "Nothing has been closed as lost in the last thirty days. A lead with no recorded day at the rung it is on is left out rather than dated from a guess.";
    case "register":
      return "No lead is marked as a distributor or as a third-party shop. The third-party mark is what says the goods go here and somebody else holds the invoice; nobody has made that call on this book yet.";
    default:
      return "A lead is a shop that is not on the book yet. They are raised on the handset, and the duplicate check reads customers as well as leads — the number somebody is about to type is quite often already an account.";
  }
}

function DetailPanel({
  lead,
  hasDetail,
  viewer,
  atRiskBelow,
  strongAtOrAbove,
}: {
  lead: LeadRow;
  hasDetail: boolean;
  viewer: VantageViewer;
  atRiskBelow: number;
  strongAtOrAbove: number;
}) {
  const label = "text-[11px] font-medium tracking-[0.04em] text-muted uppercase";
  return (
    <div className="grid grid-cols-4 gap-x-8 gap-y-3 pt-1 text-[13px]">
      <div>
        <div className={label}>Contact</div>
        <div className="text-body">{lead.mobile ?? "No number"}</div>
        <div className="text-muted">
          {[lead.area, lead.city].filter(Boolean).join(", ") || "No area recorded"}
        </div>
      </div>
      <div>
        <div className={label}>What they want</div>
        <WantsCell lead={lead} />
      </div>
      <div>
        <div className={label}>Potential · priority</div>
        <PotentialCell lead={lead} />
        <span className="mt-1 inline-block" title={prioritySentence(lead.priority)}>
          <Pill tone={priorityTone(lead.priority)}>{priorityLabel(lead.priority)}</Pill>
        </span>
      </div>
      <div>
        <div className={label}>Raised</div>
        <div className="text-body">{stamp(lead.createdAt)}</div>
        <div className="text-muted">
          {lead.lastActivityDate ? `Last worked ${shortDate(lead.lastActivityDate)}` : "Never worked"}
        </div>
      </div>
      {hasDetail && lead.notes ? (
        <div className="col-span-4">
          <div className={label}>Notes</div>
          <div className="text-pretty text-body">{lead.notes}</div>
        </div>
      ) : null}
      {lead.stage === "lost" && lead.lostReason ? (
        <div className="col-span-4">
          <div className={label}>Why it was lost</div>
          <div className="text-body">{lead.lostReason}</div>
        </div>
      ) : null}
      {lead.convertedCustomerId ? (
        <div className="col-span-4">
          <div className={label}>Customer health</div>
          <HealthCell lead={lead} atRiskBelow={atRiskBelow} strongAtOrAbove={strongAtOrAbove} />
        </div>
      ) : null}
      <RoleReadings lead={lead} viewer={viewer} />
    </div>
  );
}


/* ═══════════════════════════════════════════════════════════════ the batch */

/**
 * WHAT IS SELECTED, AND WHAT CAN BE DONE TO IT.
 *
 * It appears only when something is selected, and it sits between the filters
 * and the rows — which is where the selection itself is. A bar pinned to the
 * bottom of the window is the usual answer and it puts the consequence of a
 * tick a screen away from the tick.
 *
 * "Select all NNN" is offered as soon as the page is fully ticked, because that
 * is the moment somebody means the filter rather than the page. It names the
 * number it will actually reach, so nobody finds out at the review that half
 * their selection was never in it.
 */
function BulkBar({
  count,
  total,
  pageCount,
  showArchived,
  onClear,
  onSelectEverything,
  canReassign,
  canTrash,
  onAct,
  onMarkDead,
}: {
  count: number;
  total: number;
  pageCount: number;
  showArchived: boolean;
  onClear: () => void;
  onSelectEverything: () => void;
  canReassign: boolean;
  canTrash: boolean;
  onAct: (kind: Bulk) => void;
  /** Present only for somebody who may ask for Dead; the server asks again for every lead. */
  onMarkDead?: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line bg-brand-soft px-4 py-2.5">
      <span className="text-[13px] font-medium text-ink">{plural(count, "lead")} selected</span>
      {count >= pageCount && count < total ? (
        <button
          type="button"
          onClick={onSelectEverything}
          className="cursor-pointer text-[13px] text-[#5223E0] underline"
        >
          Select all {total.toLocaleString("en-IN")} this filter reaches
        </button>
      ) : null}
      <button
        type="button"
        onClick={onClear}
        className="cursor-pointer text-[13px] text-muted underline hover:text-ink"
      >
        Clear
      </button>

      <span className="min-w-2 flex-1" />

      {/*
        ONE PRIMARY BUTTON AND A MENU, rather than four buttons in a row.

        Four at once is four things to read before pressing one, and on a bar
        that appears the moment somebody ticks a box that reading happens every
        time. Changing the owner is what a selection is made for nine times out
        of ten — the whole reason "select all NNN this filter reaches" exists is
        moving a departed salesman's book — so it is the button, and the rest
        are behind a named one. Archive keeps its own colour inside the menu
        rather than being promoted out of it: it is the destructive one, and a
        destructive control drawn permanently beside a routine one is how it
        gets pressed.
      */}
      {showArchived ? (
        <BulkButton onClick={() => onAct("restore")}>Restore them</BulkButton>
      ) : (
        <>
          {/* Left out, not greyed, for somebody who cannot hand leads over: a
              selection bar offers what can be done to the ticked rows. */}
          {canReassign ? (
            <button
              type="button"
              onClick={() => onAct("reassign")}
              className="h-8 cursor-pointer rounded-[4px] bg-ink px-3 text-[13px] font-medium text-white hover:opacity-90"
            >
              Change owner
            </button>
          ) : null}
          <RowMenu
            label="More actions"
            title={`What else can be done to these ${count === 1 ? "lead" : "leads"}`}
            items={[
              { label: "Change stage", run: () => onAct("stage") },
              { label: "Chase the owners", run: () => onAct("chase") },
              ...(onMarkDead ? [{ label: "Mark as Dead…", run: onMarkDead, danger: true }] : []),
              { label: "Archive them", run: () => onAct("archive"), danger: true },
              ...(canTrash ? [{ label: "Delete them — move to trash", run: () => onAct("trash"), danger: true }] : []),
            ]}
          />
        </>
      )}
    </div>
  );
}

function BulkButton({
  onClick,
  danger,
  children,
}: {
  onClick: () => void;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        danger
          ? "h-8 cursor-pointer rounded-[4px] border border-danger bg-surface px-3 text-[13px] font-medium text-danger hover:bg-danger-soft"
          : "h-8 cursor-pointer rounded-[4px] border border-line bg-surface px-3 text-[13px] text-body hover:bg-canvas"
      }
    >
      {children}
    </button>
  );
}

/**
 * The pager, in the shape the customers list already uses: a RANGE rather than
 * a page number, because "26–35 of 3,776" says where you are and "page 3" only
 * does once you know how big a page is.
 */
function Pager({
  page,
  pageCount,
  perPage,
  total,
  navigate,
}: {
  page: number;
  pageCount: number;
  perPage: number;
  total: number;
  navigate: (patch: Record<string, string | number | undefined>) => void;
}) {
  const from = (page - 1) * perPage;
  return (
    /* A RULE, not a box. It drew its own three borders and a rounded bottom
       because it used to hang off the foot of the table's own card; inside the
       panel that is a second line a pixel under the first. */
    <div className="flex flex-wrap items-center gap-3 border-t border-line bg-canvas px-4 py-2.5">
      <span className="text-[13px] text-muted">
        {from + 1}&ndash;{Math.min(from + perPage, total)} of{" "}
        {total.toLocaleString("en-IN")}
      </span>
      <span className="flex items-center gap-2 text-[13px] text-muted">
        <label htmlFor="leads-per-page">Show</label>
        <select
          id="leads-per-page"
          value={perPage}
          onChange={(e) => {
            // Keep the first row of this page in view rather than jumping to
            // the top: a page size is a change of zoom, not of place.
            const next = Number(e.target.value);
            navigate({ per: next, page: Math.floor(from / next) + 1 });
          }}
          className="h-8 cursor-pointer rounded-[4px] border border-line bg-canvas px-2 text-[13px] text-body"
        >
          {PER_PAGE.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </span>
      <span className="flex-1" />
      <span className="flex items-center gap-2">
        <Button
          tone="default"
          size="sm"
          disabled={page <= 1}
          title={page <= 1 ? "This is the first page" : undefined}
          onClick={() => navigate({ page: page - 1 })}
        >
          Previous
        </Button>
        <span className="text-[13px] text-body tabular-nums">
          {page} / {pageCount}
        </span>
        <Button
          tone="default"
          size="sm"
          disabled={page >= pageCount}
          title={page >= pageCount ? "This is the last page" : undefined}
          onClick={() => navigate({ page: page + 1 })}
        >
          Next
        </Button>
      </span>
    </div>
  );
}

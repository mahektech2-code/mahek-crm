"use client";

import * as React from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  EmptyState,
  Field,
  Input,
  MetricStrip,
  MoneyInput,
  Textarea,
  PageHeader,
  Select,
  SlowPayerBadge,
  SortableTh,
  Td,
  Th,
  Tr,
  cx,
} from "@/components/ui/primitives";
import { useRestoreSort, rememberSort } from "@/components/ui/use-remembered-sort";
import { withoutUntouched } from "@/lib/customer-edit-changes";
import { parseSort, nextSort, formatSort } from "@/lib/sort-param";
import {
  ConfirmDialog,
  Modal,
  RowMenu,
  SelectionBar,
  Tabs,
} from "@/components/ui/overlays";
import { CustomerContactsPanel } from "@/components/customers/customer-contacts-panel";
import { CustomerPlacePicker } from "@/components/customers/customer-place-picker";
import { customerPick, resolveCustomerPick, samePick } from "@/lib/customer-place";
import { DELIVERED_BY, DELIVERED_BY_WORD, deliveredByOf, transporterFor } from "@/lib/delivered-by";
import { isMahekVehicle } from "@/lib/erp/engines/logistics";
import type { PlacePick } from "@/lib/erp/transporter-godowns";
import type { PlaceKind } from "@/lib/place-parse";
import { birthdaySentence, type UpcomingBirthday } from "@/lib/customer-contacts";
import {
  loadCustomerEditor,
  type CustomerEditorData,
} from "@/lib/actions/customer-contacts";
import { FilterPanelButton } from "@/components/ui/filter-panel";
import { MultiSelect } from "@/components/ui/multi-select";
import { PlaceCell, PlaceFilterSelects } from "@/components/ui/place-filter-selects";
import {
  PLACE_FILTER_KINDS,
  PLACE_FILTER_LABELS,
  placePickPatch,
  type PlaceFilterOptions,
  type PlaceFilterValues,
  type PlaceNames,
} from "@/lib/place-filters";
import { useToast } from "@/components/ui/toast";
import { ImpactDialog } from "@/components/ui/impact-dialog";
import { AccountManagerDialog } from "@/components/crm/account-manager-dialog";
import { SalesManagerDialog } from "@/components/crm/sales-manager-dialog";
import { updateAccountManagers } from "@/lib/actions/account-manager";
import { assignSalesManager } from "@/lib/actions/sales-manager";
import { VoiceTextarea } from "@/components/ui/dictate";
import { Icon } from "@/components/shell/icons";
import { pinnedCell, pinnedHead } from "@/components/ui/pinned";
import {
  createRemindersBulk,
  decideDeactivation,
  decideReactivation,
  requestDeactivation,
  requestReactivation,
  updateCustomer,
} from "@/lib/actions/crm";
import { convertToThirdParty, revertThirdParty } from "@/lib/actions/third-party";
import { ThirdPartyDialog } from "@/components/crm/third-party-dialog";
import { money, phoneDisplay, rupeesFromPaise, shortDate, stamp, today } from "@/lib/format";
import {
  NextCallCell,
  type StoredNextStep,
} from "@/components/crm/next-call-cell";
import { NEXT_STEP_LABELS } from "@/lib/next-step-labels";
import { toCsv, downloadCsv } from "@/lib/csv";
import {
  ACCOUNT_TYPE_FILTERS,
  ACCOUNT_TYPE_PARAM,
  accountTypeLabel,
} from "@/lib/account-types";
import { UNASSIGNED_FILTER_VALUE } from "@/lib/am-filters";
import { RELATIONSHIP_STAGE_LABEL, type RelationshipStage } from "@/lib/relationship-stage";
import { bookUnchangedNote } from "@/lib/seat-effects";

/* The Add customer form carries its own validation (zod, a third of this
   page's JavaScript), and only the ledger desk ever opens it — so it is
   loaded on the first press rather than with the list. */
const AddCustomerDialog = dynamic(
  () => import("@/components/customers/add-customer-dialog").then((m) => m.AddCustomerDialog),
  { ssr: false },
);

/* The lead bypass — Accounts only, loaded on first press for the same reason. */
const BypassConvertDialog = dynamic(
  () => import("@/components/customers/bypass-convert-dialog").then((m) => m.BypassConvertDialog),
  { ssr: false },
);

export type Row = {
  id: string;
  name: string;
  contactPerson: string | null;
  phone: string;
  city: string;
  /** Where the shop is on the reviewed location tree; null where it is not placed. */
  place: PlaceNames | null;
  ownerId: string | null;
  /**
   * Whose book it is, for a CUSTOMER. Not the same column as the owner, and
   * on this book never the same person: the import made one account the owner
   * of all 1075 records, while the sales AM is who actually holds each one.
   */
  salesAmId: string | null;
  /**
   * The mark that a person decided the sales seat, rather than the sheet
   * still owning it. `openingSalesValue` reads it for the same reason
   * `ASSIGNED_TO_SQL` and `SALES_AM_NAME_SQL` do — the fallback to the owner
   * is for a seat nobody has set, not for one somebody has deliberately
   * emptied, and every place that reads this seat has to draw that line the
   * same way or an unassign looks like it silently reverted itself.
   */
  amDecidedAt: Date | null;
  ownerName: string | null;
  kind: "lead" | "customer";
  leadSource: string | null;
  salesAmName: string | null;
  /**
   * Who the salesperson answers to. A third seat, and it drives nothing — no
   * queue, no scope, no target — which is why a manager may set it while the
   * two beside it stay accounts' and admin's.
   */
  salesManagerName: string | null;
  salesManagerId: string | null;
  backOfficeAmId: string | null;
  backOfficeAmName: string | null;
  status: string;
  lastOrderDate: string | null;
  lastContactAt: string | null;
  outstanding: number;
  slowPayer: boolean;
  openComplaints: number;
  gstin: string | null;
  creditTermDays: number;
  cycleDays: number;
  route: string | null;
  deactivationRequested: boolean;
  /** A shop we deliver to, served through a distributor. Never prospected. */
  thirdParty: boolean;
  /** New / Regular Customer — derived from invoiced orders, never stored. */
  relationshipStage?: RelationshipStage | null;
  /** Orders whose goods came here on somebody else's bill — the evidence. */
  deliveredOrders: number;
  /** Third-party customers billed through this account. */
  servedShops: number;
  reactivationRequested: boolean;
  reactivationReason: string | null;
  /** The next call, as of the last call logged. Null where nobody has called. */
  nextStep: StoredNextStep | null;
  /** Contacts with a birthday inside the heads-up window, soonest first. */
  birthdays?: UpcomingBirthday[];
};

/**
 * How many rows at a time. Twenty-five by default: the book is over a thousand
 * now, and a telecaller opening this screen wants the first screenful. The
 * count, the totals and the filters all still describe the whole book.
 */
const PER_PAGE = [25, 50, 100] as const;

/*
 * The account type, its filter and its label — all from `lib/account-types`,
 * which is the one statement of them.
 *
 * `?party=` now carries the CODES `lib/account-types` defines (`yes`, `lead`,
 * …) rather than the control's own words — the multi-select below is built
 * `{ value, label }` pairs directly, so there is no longer a round trip
 * through a phrase the URL has to be turned back into. `accountTypeParam`
 * still validates what it is handed, and `TYPE_FILTERS`/`TYPE_PARAM` are what
 * turn those codes into the words a person reads.
 */
const TYPE_FILTERS = ACCOUNT_TYPE_FILTERS;
const TYPE_PARAM = ACCOUNT_TYPE_PARAM;
const accountType = accountTypeLabel;

const STATUSES = [
  "All statuses",
  "Active",
  "Slow payer",
  "Inactive",
  "New",
  "Deactivated",
];

export function CustomersScreen({
  app,
  scopeLabel,
  isManager,
  canClassify,
  canReassign,
  canAssignSalesManager,
  canDecideCredit = false,
  amReasons,
  amSearchThreshold,
  amOptions,
  placeOptions,
  team,
  backOfficePeople,
  salesManagerPeople,
  salesManagerSuggestions,
  rows,
  filters,
  pageInfo,
  totals,
  todayIso,
}: {
  /**
   * Which app is rendering this.
   *
   * ONE customer list, two apps. They were briefly two screens, and the thin
   * one grew a different search box, a different set of columns and a
   * different idea of what a customer row shows — which is the beginning of
   * two answers to "who are our customers". They read the same query already;
   * they now render the same component, and this prop names the handful of
   * things that genuinely differ: where a row links to, and which actions the
   * app can actually carry out.
   *
   * Accounts users hold `apps: ["accounts"]`, so every `/crm/...` link is a
   * door they are redirected away from. That is what this switches — not
   * decoration.
   */
  app: "crm" | "accounts";
  scopeLabel: string;
  isManager: boolean;
  /** `customer.classify` — marking an account as one we only deliver to. */
  canClassify: boolean;
  /**
   * Reassigning is accounts' and admin's, not a manager's — whose book an
   * account is in decides whose targets it counts toward. Passed in rather
   * than derived here, because the same check runs in the action and a screen
   * that guessed would disagree with it.
   */
  canReassign: boolean;
  /**
   * Setting the sales manager, which is a MANAGER's and not accounts'.
   *
   * A separate question to `canReassign` and deliberately a more generous one:
   * that seat decides whose targets an account counts toward, this one decides
   * who reviews the book. Asked of the same function the action asks, so a
   * visible button and a permitted action cannot disagree.
   */
  canAssignSalesManager: boolean;
  /**
   * `payment.confirm` — setting a credit limit on a new account. Only the
   * Accounts door passes it; the Add customer button is drawn there alone.
   */
  canDecideCredit?: boolean;
  amReasons: string[];
  amSearchThreshold: number;
  /** The names each filter offers — the ones the column actually shows. */
  amOptions: { sales: string[]; salesManager: string[]; backOffice: string[] };
  /**
   * State, district, city and area, counted over this book and narrowed by
   * whatever is picked above each — see `listPlaceFilterOptions`.
   */
  placeOptions: PlaceFilterOptions;
  team: Array<{ id: string; name: string; role?: string }>;
  /** Accounts plus the current HRMS employees — the back office seat only. */
  backOfficePeople: Array<{ id: string; name: string; role?: string }>;
  /**
   * The same list again for the sales manager seat, which needs no login
   * either — several of the people running a sales line here have never signed
   * in. Passed separately rather than reusing the back office prop so that the
   * day one of the two lists narrows, only one of them narrows.
   */
  salesManagerPeople: Array<{ id: string; name: string; role?: string }>;
  /**
   * Candidate id -> suggested sales manager's own candidate id, from the org
   * chart (`employee_reporting`). A SUGGESTION only — it fills the field in
   * the add/edit form when a Salesman or Lead owner is picked and nothing has
   * answered the sales manager question yet, and is never read anywhere
   * else. See `salesManagerSuggestions()` in `lib/queries.ts`.
   */
  salesManagerSuggestions: Record<string, string>;
  rows: Row[];
  filters: {
    query: string;
    status: string;
    salesAm: string;
    salesManager: string;
    backOfficeAm: string;
    places: PlaceFilterValues;
    /** The type filter's own word, or empty for all of them. */
    accountType: string;
    /** New / Regular Customer, `,`-separated, or empty. */
    relationship: string;
    /** "column:asc"/"column:desc", or empty — see lib/sort-param.ts. */
    sort: string;
    perPage: number;
  };
  pageInfo: { page: number; pageCount: number; total: number; bookTotal: number };
  /**
   * The working day, from the server. Named apart from `today()` in
   * lib/format, which reads the clock — a client component may not do that
   * during render, and the value has to be the SERVER's day anyway: a
   * telecaller's laptop set to the wrong date must not change which next-call
   * dates read as past.
   */
  todayIso: string;
  totals: {
    outstanding: number;
    slowPayers: number;
    withComplaints: number;
    directCustomers: number;
    thirdParties: number;
  };
}) {
  const router = useRouter();

  /*
   * Everything that differs between the two apps, named once.
   *
   * The rule is not "hide what accounts should not see" — it is that an
   * accounts user is redirected out of `/crm/...` before the page renders, so
   * a row action pointing there is a dead end rather than a restriction. Where
   * Accounts has its own answer to the same question it is used: the customer
   * account statement IS the accounts-side record of a customer.
   */
  const isCrm = app === "crm";
  /*
   * ADDING A CUSTOMER IS THE ACCOUNTS DESK'S, and only on its own door. An
   * account we invoice is opened by the people who invoice it; the CRM's
   * door for a new shop is lead capture, beside the funnel. Drawn for anybody
   * on the Accounts list and disabled with a reason where the person cannot
   * decide whose book it is in — `customer.reassign`, which the action asks
   * again.
   */
  const [adding, setAdding] = React.useState(false);
  // Converting a lead straight to a customer — the same desk, the same capability.
  const [bypassing, setBypassing] = React.useState(false);
  // The filter URLs need no base path — `navigate()` pushes a relative query
  // string, so the address it builds is already whichever list is open.
  const recordHref = (id: string) =>
    isCrm ? `/crm/customers/${id}` : `/accounts/customers/${id}`;
  const { run, push } = useToast();

  const search = useSearchParams();

  // What is on screen is what the address says. These used to be component
  // state, which was fine while the browser held the whole book; the server
  // does the filtering now, so it has to be told — and a filtered list gains a
  // shareable link and a working back button for free.
  //
  // `,`-separated, empty meaning no filter — the multi-select's own wire
  // format, and the one `customerFilterClause` reads on the way back down.
  // There is no more "All statuses" sentinel value living in the URL: an
  // empty string already means the same thing, so nothing has to compare
  // against a magic word to find out whether a filter is active.
  const status = filters.status || "";
  const salesAm = filters.salesAm || "";
  const salesManager = filters.salesManager || "";
  const backOfficeAm = filters.backOfficeAm || "";
  const places = filters.places;
  const accountTypeFilter = filters.accountType || "";
  const relationshipFilter = filters.relationship || "";
  const relationshipOptions = [
    { value: "new", label: RELATIONSHIP_STAGE_LABEL.new },
    { value: "regular", label: RELATIONSHIP_STAGE_LABEL.regular },
  ];
  const perPage = filters.perPage;
  const { page, pageCount, total, bookTotal } = pageInfo;
  const query = filters.query;
  const sort = parseSort(filters.sort);

  const asList = (v: string) => (v ? v.split(",").filter(Boolean) : []);
  const statusOptions: { value: string; label: string }[] = STATUSES.slice(1).map(
    (s) => ({ value: s, label: s }),
  );
  // "Unassigned" is not one of the names the column ever renders, so it is
  // not among `amOptions` — it is the one option every one of these three
  // filters offers regardless of what is in the book, since a query with
  // nobody unassigned simply returns nothing for it.
  const unassignedOption = { value: UNASSIGNED_FILTER_VALUE, label: "Unassigned" };
  const salesAmOptions = [
    unassignedOption,
    ...amOptions.sales.map((n) => ({ value: n, label: n })),
  ];
  const salesManagerOptions = [
    unassignedOption,
    ...amOptions.salesManager.map((n) => ({ value: n, label: n })),
  ];
  const backOfficeOptions = [
    unassignedOption,
    ...amOptions.backOffice.map((n) => ({ value: n, label: n })),
  ];
  const accountTypeOptions = TYPE_FILTERS.slice(1).map((word) => ({
    value: TYPE_PARAM[word] ?? "",
    label: word,
  }));

  // The search box is the one control that cannot afford a round trip per
  // keystroke, so it holds its own text and navigates when typing settles.
  const [draft, setDraft] = React.useState(filters.query);
  const searchTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());

  const navigate = React.useCallback(
    (patch: Record<string, string | number | undefined>) => {
      const next = new URLSearchParams(search.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || v === "" || v === null) next.delete(k);
        else next.set(k, String(v));
      }
      // Any change to what is being looked at starts at the beginning of it —
      // unless the change IS the page.
      if (!("page" in patch)) next.delete("page");
      router.push(`?${next.toString()}`, { scroll: false });
    },
    [router, search],
  );

  // Remembered per app — the CRM list and the Accounts one are read by
  // different people doing different jobs, and there is no reason a
  // telecaller's "Outstanding, highest first" should be what an accounts
  // clerk sees the first time they open theirs.
  const sortTable = `customers.${app}`;
  useRestoreSort(sortTable, sort, (v) => navigate({ sort: formatSort(v) }));
  const sortBy = React.useCallback(
    (column: string) => {
      const v = nextSort(sort, column);
      rememberSort(sortTable, v);
      navigate({ sort: formatSort(v) });
    },
    [sort, sortTable, navigate],
  );

  const [editing, setEditing] = React.useState<Row | null>(null);
  const [bulkRemind, setBulkRemind] = React.useState(false);
  const [changingAm, setChangingAm] = React.useState(false);
  /*
   * Which SCOPE the sales manager dialog was opened with. `null` is closed —
   * one piece of state rather than a boolean plus a mode, because a dialog
   * that is open with no scope is a state the screen must not be able to
   * express.
   */
  const [smScope, setSmScope] = React.useState<"selection" | "filters" | null>(
    null,
  );
  const [deactivating, setDeactivating] = React.useState(false);
  const [reactivating, setReactivating] = React.useState(false);
  /* Approving a deactivation goes through the impact modal: what leaves the
     Call Log, the ERP and the phones, and the money that stays owed. */
  const [approvingDeactivation, setApprovingDeactivation] = React.useState<string | null>(null);
  /** The rows the convert dialog is open over — one from a menu, many from the bar. */
  const [converting, setConverting] = React.useState<Row[] | null>(null);

  // Already filtered, counted and sliced by Postgres. `rows` is this page.
  const visible = rows;
  /*
   * Which way the bulk button points. Every selected row has to be
   * deactivated for it to offer the way back — a mixed selection means the
   * person has not decided what they are doing, and quietly acting on the
   * subset that happens to match is how a bulk action surprises somebody.
   */
  const selectedAllDeactivated =
    selected.size > 0 &&
    visible
      .filter((r) => selected.has(r.id))
      .every((r) => r.status === "Deactivated");
  const selectedRows = visible.filter((r) => selected.has(r.id));
  /*
   * The same all-or-nothing rule the deactivation button follows, and here it
   * carries the classification rule with it: only a lead becomes a third-party
   * customer, so a selection holding one direct customer offers nothing. Acting
   * on the subset that happens to qualify is how a bulk action surprises
   * somebody, and this one takes accounts off the calling list.
   */
  const selectedAllConvertible =
    selectedRows.length > 0 &&
    selectedRows.every((r) => r.kind === "lead" && !r.thirdParty);
  const selectedAllThirdParty =
    selectedRows.length > 0 && selectedRows.every((r) => r.thirdParty);
  const from = (page - 1) * perPage;

  // A comma-joined value said in words — one chip per FILTER, not one per
  // value picked, so ticking three statuses reads as one chip naming three
  // things rather than three chips saying the same word "Status" three times.
  const describeMulti = (raw: string, options: { value: string; label: string }[]) => {
    const vals = asList(raw);
    if (!vals.length) return "";
    const byValue = new Map(options.map((o) => [o.value, o.label]));
    return vals.map((v) => byValue.get(v) ?? v).join(", ");
  };

  const chips = [
    status
      ? {
          label: `Status: ${describeMulti(status, statusOptions)}`,
          clear: () => navigate({ status: undefined }),
        }
      : null,
    salesAm
      ? {
          label: `Sales: ${describeMulti(salesAm, salesAmOptions)}`,
          clear: () => navigate({ sales: undefined }),
        }
      : null,
    salesManager
      ? {
          label: `Sales manager: ${describeMulti(salesManager, salesManagerOptions)}`,
          clear: () => navigate({ salesmanager: undefined }),
        }
      : null,
    backOfficeAm
      ? {
          label: `Back office: ${describeMulti(backOfficeAm, backOfficeOptions)}`,
          clear: () => navigate({ backoffice: undefined }),
        }
      : null,
    accountTypeFilter
      ? {
          label: `Type: ${describeMulti(accountTypeFilter, accountTypeOptions)}`,
          clear: () => navigate({ party: undefined }),
        }
      : null,
    relationshipFilter
      ? {
          label: `Stage: ${describeMulti(relationshipFilter, relationshipOptions)}`,
          clear: () => navigate({ rel: undefined }),
        }
      : null,
    ...PLACE_FILTER_KINDS.map((kind) =>
      places[kind]
        ? {
            label: `${PLACE_FILTER_LABELS[kind]}: ${describeMulti(places[kind] ?? "", placeOptions[kind])}`,
            clear: () => navigate(placePickPatch(kind, [])),
          }
        : null,
    ),
    query ? { label: `Search: ${query}`, clear: () => { setDraft(""); navigate({ q: undefined }); } } : null,
  ].filter(Boolean) as Array<{ label: string; clear: () => void }>;

  function clearAll() {
    setDraft("");
    // Every filter, and `party` is a filter. Left out of this list it survived
    // the button that exists to remove it: the list stayed empty, the control
    // still said "Third-party customers", and Clear filters read as broken than
    // as incomplete. A filter added anywhere has to be added in four places —
    // the control, the chip, this, and the export's list of what it was taken
    // under — and three of them are invisible until somebody presses one.
    navigate({
      q: undefined,
      status: undefined,
      sales: undefined,
      salesmanager: undefined,
      backoffice: undefined,
      party: undefined,
      rel: undefined,
      state: undefined,
      district: undefined,
      city: undefined,
      area: undefined,
    });
  }

  function toggle(id: string) {
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function exportCsv(subset: Row[]) {
    if (!isManager) {
      push("Export is a manager action.", "error");
      return;
    }
    downloadCsv(
      "mahek-customers",
      toCsv(
        [
          "Customer",
          "Contact",
          "Phone",
          "Area",
          "City",
          "District",
          "State",
          "City (as typed)",
          "Type",
          "Deliveries received on another's bill",
          "Third-party customers billed for",
          "Owner",
          "Sales AM",
          "Sales manager",
          "Back office AM",
          "Lead source",
          "Status",
          "Last order",
          "Outstanding (₹)",
          "Next call",
          "Next call said on",
          "Birthdays coming up",
        ],
        subset.map((r) => [
          r.name,
          r.contactPerson,
          r.phone,
          r.place?.area ?? "",
          r.place?.city ?? "",
          r.place?.district ?? "",
          r.place?.state ?? "",
          r.city,
          accountType(r),
          r.deliveredOrders,
          r.servedShops,
          r.ownerName ?? "",
          r.salesAmName ?? "",
          r.salesManagerName ?? "",
          r.backOfficeAmName ?? "",
          r.leadSource ?? "",
          r.status,
          r.lastOrderDate ?? "",
          rupeesFromPaise(r.outstanding),
          // The word where there is no date, so a CSV row can never imply a
          // call is coming when the answer was "nobody can reach them".
          r.nextStep
            ? (r.nextStep.date ?? NEXT_STEP_LABELS[r.nextStep.kind].short)
            : "",
          r.nextStep?.toldOn ?? "",
          (r.birthdays ?? []).map(birthdaySentence).join("; "),
        ]),
      ),
      [
        status ? `Status: ${describeMulti(status, statusOptions)}` : null,
        // The export names the filters it was taken under, so a file sent to
        // somebody says what it is a list of.
        salesAm ? `Sales: ${describeMulti(salesAm, salesAmOptions)}` : null,
        salesManager
          ? `Sales manager: ${describeMulti(salesManager, salesManagerOptions)}`
          : null,
        backOfficeAm
          ? `Back office: ${describeMulti(backOfficeAm, backOfficeOptions)}`
          : null,
        accountTypeFilter
          ? `Type: ${describeMulti(accountTypeFilter, accountTypeOptions)}`
          : null,
        relationshipFilter
          ? `Stage: ${describeMulti(relationshipFilter, relationshipOptions)}`
          : null,
        ...PLACE_FILTER_KINDS.map((kind) =>
          places[kind]
            ? `${PLACE_FILTER_LABELS[kind]}: ${describeMulti(places[kind] ?? "", placeOptions[kind])}`
            : null,
        ),
        query || null,
      ],
    );
    push(`Exported ${subset.length} rows`);
  }

  // Summed by Postgres over everything the filters match, not by the browser
  // over the page it happens to be holding.
  const totalOutstanding = totals.outstanding;
  const slow = totals.slowPayers;
  const withComplaints = totals.withComplaints;

  return (
    <div className="px-6 pt-6 pb-10">
      <PageHeader
        title="Customers"
        subtitle={`${scopeLabel} · Every account we invoice or deliver to, with the figures a telecaller needs mid-call. Leads are in Lead Management.`}
        actions={
          <>
            <Button
              variant="secondary"
              disabled={!isManager}
              title={
                isManager ? "Download as CSV" : "Export is a manager action"
              }
              onClick={() => exportCsv(visible)}
            >
              Export
            </Button>
            {isManager && isCrm ? (
              <Link
                href="/crm/customers/import"
                className="inline-flex h-9 items-center rounded-[4px] border border-line-strong bg-surface px-4 text-sm font-medium text-body no-underline hover:bg-canvas hover:no-underline"
              >
                Import CSV
              </Link>
            ) : null}
            {/*
              The whole-book move, and it lives in the header rather than the
              selection bar because it acts on the FILTERS and not on a
              selection — the day somebody leaves, the set that has to move is
              a hundred and forty-seven accounts spread over six pages, and
              ticking them is not a thing anybody is going to do. Filter the
              list to their name, press this, and the accounts that move are
              the accounts on the screen.

              Shown to everybody and refused with a reason, like every other
              control here: a button that is absent says the app cannot do
              this, and a button that is disabled says who can.
            */}
            <Button
              variant="secondary"
              disabled={!canAssignSalesManager}
              title={
                canAssignSalesManager
                  ? "Set the sales manager on every account these filters match"
                  : "Setting the sales manager is a manager or admin action"
              }
              onClick={() => setSmScope("filters")}
            >
              Transfer sales manager
            </Button>
            {isCrm ? null : (
              <Button
                variant="secondary"
                disabled={!canReassign}
                title={
                  canReassign
                    ? "Convert a lead straight to a customer, skipping the funnel"
                    : "Converting a lead directly is an Accounts manager or admin action"
                }
                onClick={() => setBypassing(true)}
              >
                <span className="inline-flex items-center gap-1.5">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M13 3L4 14h7l-1 7 9-11h-7z" />
                  </svg>
                  Convert a lead
                </span>
              </Button>
            )}
            {isCrm ? null : (
              <Button
                variant="primary"
                disabled={!canReassign}
                title={
                  canReassign
                    ? "Open a new account we invoice"
                    : "Adding a customer decides whose book it is in — an Accounts manager or admin action"
                }
                onClick={() => setAdding(true)}
              >
                Add customer
              </Button>
            )}
            {/*
              THERE IS NO "ADD LEAD" HERE ANY MORE, and it went with the rows
              it created. This button opened a form that hard-coded
              `kind: "lead"` — so on a table that no longer lists leads it
              wrote a record and returned the reader to a list the record was
              not on, which reads as a save that failed. Capturing a lead is
              `/crm/leads/intake`, beside the ladder and the gates that are
              the rest of the work on one; it is reached from the Lead
              Management section of the sidebar, like every other lead screen.
            */}
          </>
        }
      />

      <MetricStrip
        metrics={[
          {
            label: "Customers",
            value: String(total),
            sub: `of ${bookTotal.toLocaleString("en-IN")} in the book`,
          },
          /*
           * The split, which is the answer to "what is in this book" and was
           * previously unknowable without running SQL. Two tiles rather than
           * three: a Leads count sat here while leads were on the table, and
           * it is gone with them. Left behind it would be the one figure on
           * the strip counting rows nobody can reach from this screen, and
           * the three would no longer add up to the Customers tile above
           * them — which is the first thing anybody checks.
           */
          {
            label: "Direct customers",
            value: String(totals.directCustomers),
            sub: "bill with us",
          },
          {
            label: "Third-party customers",
            value: String(totals.thirdParties),
            sub: "we deliver, a distributor bills",
          },
          {
            label: "Outstanding",
            value: money(totalOutstanding),
            tone: totalOutstanding > 0 ? "danger" : "ink",
          },
          {
            label: "Slow payers",
            value: String(slow),
            tone: slow ? "danger" : "ink",
          },
          { label: "With open complaints", value: String(withComplaints) },
          {
            label: "Average outstanding",
            value: money(
              total
                ? Math.round(totalOutstanding / total)
                : 0,
            ),
          },
        ]}
      />

      <Card className="mb-0 flex flex-wrap items-center gap-2.5 rounded-b-none border-b-0 px-4 py-3">
        <div className="relative w-[300px]">
          <Icon
            name="search"
            size={16}
            className="pointer-events-none absolute top-2 left-2.5 text-muted"
          />
          <input
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              // Typing settles before the server is asked. A round trip per
              // keystroke would make the box feel broken on a 4G handset.
              clearTimeout(searchTimer.current);
              searchTimer.current = setTimeout(
                () => navigate({ q: e.target.value }),
                300,
              );
            }}
            placeholder="Search name, contact, phone, city"
            className="h-8 w-full rounded-[4px] border border-line pr-7 pl-7.5 text-sm outline-none focus:border-brand"
          />
          {query ? (
            <button
              onClick={() => { setDraft(""); navigate({ q: undefined }); }}
              aria-label="Clear search"
              className="absolute top-1.5 right-1.5 h-4.5 w-4.5 cursor-pointer text-muted"
            >
              ×
            </button>
          ) : null}
        </div>
        {/* The nine narrowings live behind one button; what is on stays on
            the bar as chips below, each with its ×. */}
        <FilterPanelButton
          count={chips.length}
          onClear={clearAll}
          summary={`${total.toLocaleString("en-IN")} of ${bookTotal.toLocaleString("en-IN")}`}
        >
          <MultiSelect
            className="w-full"
            label="Status"
            placeholder="All statuses"
            options={statusOptions}
            selected={asList(status)}
            onChange={(next) => navigate({ status: next.join(",") || undefined })}
          />
          <MultiSelect
            className="w-full"
            label="Type"
            placeholder="All types"
            options={accountTypeOptions}
            selected={asList(accountTypeFilter)}
            onChange={(next) => navigate({ party: next.join(",") || undefined })}
            title="A direct customer bills with us. A third-party customer is a shop we deliver to and a distributor bills."
          />
          <MultiSelect
            className="w-full"
            label="Relationship"
            placeholder="All stages"
            options={relationshipOptions}
            selected={asList(relationshipFilter)}
            onChange={(next) => navigate({ rel: next.join(",") || undefined })}
            title="New Customer: 1 or 2 invoiced orders. Regular Customer: 3 or more distinct invoiced orders. Separate from the status (Active, At Risk, Inactive)."
          />
          {/*
            Two filters, because an account has two managers and "owner" was
            neither of them. The old one tested `owner_id`'s name while the
            column showed the sales manager — different people on most rows, so
            picking a name filtered a column nobody could see and the list came
            back looking wrong or empty.

            The options are the names the COLUMN shows, not the staff list. Most
            of these people have no MahekOne account — the customer master names
            "Back Office Calling", "Marathwada", "Company Own" — and a dropdown
            built from `users` cannot reach a single one of those rows.
          */}
          <MultiSelect
            className="w-full"
            label="Sales AM"
            placeholder="All sales people"
            options={salesAmOptions}
            selected={asList(salesAm)}
            onChange={(next) => navigate({ sales: next.join(",") || undefined })}
          />
          {/*
            The sales MANAGER, which is the filter a regional review starts from
            and the filter a handover starts from. Built from the same expression
            the column shows, like the two beside it — a dropdown built from
            `users` could not offer the people running a line who have never
            signed in, and this seat is full of them.
          */}
          <MultiSelect
            className="w-full"
            label="Sales manager"
            placeholder="All sales managers"
            options={salesManagerOptions}
            selected={asList(salesManager)}
            onChange={(next) => navigate({ salesmanager: next.join(",") || undefined })}
          />
          <MultiSelect
            className="w-full"
            label="Back office"
            placeholder="All back office"
            options={backOfficeOptions}
            selected={asList(backOfficeAm)}
            onChange={(next) => navigate({ backoffice: next.join(",") || undefined })}
          />
          {/*
            WHERE THE SHOP IS — state, district, city and area off the reviewed
            location tree. Last in the bar because they are the widest lists;
            each narrows the ones after it.
          */}
          <PlaceFilterSelects
            options={placeOptions}
            values={places}
            onChange={(patch) => navigate(patch)}
            className="w-full"
          />
        </FilterPanelButton>
        {chips.length ? (
          <button
            onClick={clearAll}
            className="h-8 cursor-pointer px-2.5 text-sm text-brand"
          >
            Clear all
          </button>
        ) : null}
        <span className="flex-1" />
        <span className="text-[13px] text-muted">
          {total.toLocaleString("en-IN")} of {bookTotal.toLocaleString("en-IN")}
        </span>
      </Card>

      {chips.length ? (
        <div className="flex flex-wrap gap-2 border-r border-l border-line bg-surface px-4 pb-3">
          {chips.map((c) => (
            <button
              key={c.label}
              onClick={c.clear}
              className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-[4px] border border-line bg-canvas px-2 text-[13px] text-body"
            >
              {c.label} <span className="text-muted">×</span>
            </button>
          ))}
        </div>
      ) : null}

      <Card className="overflow-auto rounded-t-none">
        {total ? (
          <table>
            <thead>
              <tr>
                <Th className="w-9">
                  <input
                    type="checkbox"
                    aria-label="Select all"
                    className="accent-[#6835FB]"
                    checked={
                      total > 0 && selected.size === total
                    }
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? new Set(visible.map((r) => r.id))
                          : new Set(),
                      )
                    }
                  />
                </Th>
                <SortableTh
                  active={sort?.column === "name"}
                  direction={sort?.direction ?? "asc"}
                  onSort={() => sortBy("name")}
                >
                  Customer
                </SortableTh>
                <Th>Contact person</Th>
                <Th>Phone</Th>
                <Th>Type</Th>
                <Th>Account managers</Th>
                <SortableTh
                  active={sort?.column === "status"}
                  direction={sort?.direction ?? "asc"}
                  onSort={() => sortBy("status")}
                >
                  Status
                </SortableTh>
                <SortableTh
                  active={sort?.column === "lastOrder"}
                  direction={sort?.direction ?? "asc"}
                  onSort={() => sortBy("lastOrder")}
                >
                  Last order
                </SortableTh>
                <Th>Last contact</Th>
                <SortableTh
                  align="right"
                  active={sort?.column === "outstanding"}
                  direction={sort?.direction ?? "asc"}
                  onSort={() => sortBy("outstanding")}
                >
                  Outstanding
                </SortableTh>
                {/* WHEN THEY COME BACK, from the last call anybody logged.
                    Empty on a customer nobody has called, which is the honest
                    answer: nothing has been promised because nobody has
                    spoken to them. */}
                <Th>Next call</Th>
                <SortableTh
                  active={sort?.column === "city"}
                  direction={sort?.direction ?? "asc"}
                  onSort={() => sortBy("city")}
                >
                  Location
                </SortableTh>
                <Th align="right" className={pinnedHead("right")}>
                  Actions
                </Th>
              </tr>
            </thead>
            <tbody>
              {visible.map((r, i) => (
                <Tr key={r.id} className="hover:bg-canvas">
                  <Td>
                    <input
                      type="checkbox"
                      aria-label={`Select ${r.name}`}
                      className="accent-[#6835FB]"
                      checked={selected.has(r.id)}
                      onChange={() => toggle(r.id)}
                    />
                  </Td>
                  {/*
                    A NAME IS GIVEN A CEILING, because several hundred of
                    these are not names.

                    `customers.name` holds whatever the sheet typed, and on
                    the real book that includes whole postal addresses offered
                    as a shop — "3, New Golden Nest Rd, Phase 9, Sonam Sagar,
                    Indira Nagar, Mira Road East, Thane, Mira Bhayandar,
                    Maharashtra 401105, India" is one row of it. A `Td` holds
                    its line rather than wrapping, for the good reason the
                    primitive documents, and a table laid out automatically
                    then gives the column whatever that line asks for: one
                    address pushed Contact person, Phone, Type and the three
                    seats off the right-hand edge for EVERY row on the page,
                    including the four hundred whose names are four words
                    long. The column is sized for its worst row, and the worst
                    row here is unbounded.

                    So the ceiling is on a block INSIDE the cell rather than
                    on the cell: `max-width` on a `td` is advisory under
                    automatic layout and browsers are free to ignore it, which
                    is why the two screens that already truncate this way put
                    it where it binds. The full name rides on `title`, so the
                    row that was clipped is still readable without opening it,
                    and the badges are held clear with `shrink-0` — a flag
                    saying this account is a slow payer must not be the thing
                    the ellipsis eats.
                  */}
                  <Td className="font-medium text-ink">
                    <div className="flex max-w-[22rem] items-center">
                      <Link
                        href={recordHref(r.id)}
                        // Every row on the page is visible at once, so the
                        // default prefetch renders every customer's page on
                        // the one shared vCPU this app runs on.
                        prefetch={false}
                        title={r.name}
                        className="truncate no-underline"
                      >
                        {r.name}
                      </Link>
                      {r.birthdays?.length ? (
                        <span
                          className="ml-2 inline-flex shrink-0 text-brand"
                          title={r.birthdays.map(birthdaySentence).join("\n")}
                          aria-label={r.birthdays.map(birthdaySentence).join("; ")}
                        >
                          <Icon name="gift" size={14} />
                        </span>
                      ) : null}
                      {r.slowPayer ? (
                        <span className="ml-2 shrink-0">
                          <SlowPayerBadge />
                        </span>
                      ) : null}
                      {r.deactivationRequested ? (
                        <span className="ml-2 shrink-0">
                          <Badge tone="warn">Deactivation asked</Badge>
                        </span>
                      ) : null}
                      {/* A customer waiting to come back is worth flagging on
                          the row: they are off every list until somebody says
                          yes, so nothing else would surface them. */}
                      {r.reactivationRequested ? (
                        <span className="ml-2 shrink-0">
                          <Badge tone="brand">Reactivation asked</Badge>
                        </span>
                      ) : null}
                    </div>
                  </Td>
                  <Td>{r.contactPerson}</Td>
                  <Td>{phoneDisplay(r.phone)}</Td>
                  <Td>
                    <Badge
                      tone={
                        r.thirdParty ? "muted" : r.kind === "lead" ? "brand" : "neutral"
                      }
                      title={
                        r.thirdParty
                          ? `We deliver here; a distributor bills. Underneath, this record is still a ${r.kind}.`
                          : undefined
                      }
                    >
                      {accountType(r)}
                    </Badge>
                    {r.relationshipStage ? (
                      <span className="ml-1.5">
                        <Badge tone={r.relationshipStage === "regular" ? "brand" : "neutral"} title="Counted from distinct successful invoiced orders">
                          {RELATIONSHIP_STAGE_LABEL[r.relationshipStage]}
                        </Badge>
                      </span>
                    ) : null}
                    {/* The evidence, beside the answer it justifies rather than
                        in another column: a name is a guess, "14 deliveries" is
                        a fact. Shown whether or not anybody has marked it. */}
                    {r.deliveredOrders > 0 ? (
                      <span
                        className="ml-1.5 text-xs text-muted"
                        title={`Goods came here on somebody else's bill ${r.deliveredOrders} time${r.deliveredOrders === 1 ? "" : "s"}`}
                      >
                        {r.deliveredOrders}&nbsp;deliv.
                      </span>
                    ) : null}
                    {/* The other end of the same relationship. On a
                        distributor's row this is what explains why goods leave
                        on their bill and arrive somewhere else. */}
                    {r.servedShops > 0 ? (
                      <span
                        className="ml-1.5 text-xs text-muted"
                        title={`Bills for ${r.servedShops} third-party customer${r.servedShops === 1 ? "" : "s"}`}
                      >
                        serves&nbsp;{r.servedShops}
                      </span>
                    ) : null}
                  </Td>
                  {/*
                    Two lines, because a customer answers to two people and a
                    lead to one. Flattening them into a single name would hide
                    whichever one you did not pick.

                    The top line is the NAME on its own, with no "Sales:" in
                    front of it. Labelling it was tried and reverted: the
                    column is narrow, seven extra characters pushed every name
                    onto a second line, and a list whose rows are all twice as
                    tall is harder to scan than one whose header you read once.
                    The header says what the column is; the second line is
                    labelled because it has to distinguish itself from the
                    first.
                  */}
                  {/*
                    NOWRAP on both lines, and it is the whole fix.

                    The labels are worth their width — a bare name under a
                    header listing three roles makes the reader work out which
                    one it is, and the answer changes row by row. What was
                    wrong was never the labels; it was that the column had no
                    floor, so "Sales: Prakash Vasudev Prasad" folded onto a
                    second line and every row grew to twice the height.

                    A table cell wraps by default and the column then shrinks
                    to whatever is left over. This one holds its line instead
                    and the table scrolls, which it is already set up to do —
                    the Card around it carries `overflow-auto`. Scrolling a
                    wide table sideways is a thing people do without thinking;
                    reading a name broken across two lines is not.
                  */}
                  <Td className="whitespace-nowrap">
                    {/*
                      THREE LINES AT ONE SIZE, and the size is the fix.

                      The second line used to be `text-xs` while the first was
                      `text-sm`, which made the back office manager read as a
                      footnote to the salesperson rather than as the other half
                      of the same answer. They are peers: one sells to the
                      account, one raises its paperwork, and now a third says
                      who the first answers to. A hierarchy of type sizes down
                      a column claims a hierarchy of importance that does not
                      exist, and at that size the smaller line was simply
                      harder to read on the screens this is used on.

                      What separates the lines instead is COLOUR on the label
                      and weight on nothing — the label is muted, the name is
                      not, and the eye picks out the three names down the
                      column without reading a word of the labels.
                    */}
                    {/*
                      Badges say WHICH SEAT instead of a "Sales:"/"Back
                      office:" prefix — the same reading Monthly Targets'
                      Account manager column gives, so the two screens no
                      longer disagree about how to say the same thing. Only
                      the two CREDITING seats get one; Sales manager is a
                      reporting line, not a seat a customer's numbers are
                      credited through, so it stays a plain label.
                    */}
                    <span className="flex items-center gap-1.5 text-sm text-body">
                      {/*
                        NO fallback to `ownerName` for a customer.
                        `SALES_AM_NAME_SQL` already carries that fallback for
                        an account nobody has decided about; redoing it here
                        would override the case it deliberately excludes — an
                        account somebody has decided has no salesperson, where
                        null means unassigned rather than "ask the importer".
                      */}
                      <span>
                        {r.kind === "lead"
                          ? (r.ownerName ?? "Unassigned")
                          : (r.salesAmName ?? "Unassigned")}
                      </span>
                      {/* The seat is the owner's on a `lead` underneath, but the
                          WORD is the shop's one identity: a third-party shop
                          is never called a lead, so its seat is "Sales". */}
                      <Badge tone={r.kind === "lead" && !r.thirdParty ? "muted" : "brand"}>
                        {r.kind === "lead" && !r.thirdParty ? "Lead owner" : "Sales"}
                      </Badge>
                    </span>
                    {/*
                      A lead has no BACK OFFICE manager — nobody raises
                      paperwork for an account that has not ordered, which is
                      why the line below reads "Source" for one instead.

                      The `kind === "lead"` branch still fires on this table
                      even though the table no longer lists leads, and that is
                      not dead code: the mark wins over the kind, so a
                      third-party shop is routinely a `lead` underneath — we
                      have never invoiced it, because its distributor holds
                      the bill. Those rows are exactly the ones with no back
                      office seat to name.
                    */}
                    <span className="block text-sm text-body">
                      <span className="text-muted">Sales manager: </span>
                      {r.salesManagerName ?? "Unassigned"}
                    </span>
                    {r.kind === "lead" ? (
                      <span className="block text-sm text-body">
                        <span className="text-muted">Source: </span>
                        {r.leadSource ?? "not recorded"}
                      </span>
                    ) : (
                      <span className="flex items-center gap-1.5 text-sm text-body">
                        <span>{r.backOfficeAmName ?? "Unassigned"}</span>
                        <Badge tone="neutral">Back office</Badge>
                      </span>
                    )}
                  </Td>
                  <Td>
                    <Badge
                      tone={
                        r.status === "Slow payer"
                          ? "warn"
                          : // Deactivated fell through to `success` and came
                            // out the same green as Active — the one status
                            // that means "do not work this account" was the
                            // hardest to tell from the one that means work it.
                            r.status === "Deactivated"
                            ? "danger"
                            : r.status === "Inactive"
                              ? "muted"
                              : r.status === "New"
                                ? "brand"
                                : "success"
                      }
                    >
                      {r.status}
                    </Badge>
                  </Td>
                  <Td>{r.lastOrderDate ? shortDate(r.lastOrderDate) : "-"}</Td>
                  <Td>{r.lastContactAt ? stamp(r.lastContactAt) : "-"}</Td>
                  <Td
                    align="right"
                    className={
                      r.outstanding > 0 ? "font-medium text-danger" : ""
                    }
                  >
                    {money(r.outstanding)}
                  </Td>
                  <Td>
                    <NextCallCell step={r.nextStep} today={todayIso} />
                  </Td>
                  <Td>
                    <PlaceCell place={r.place} typed={r.city} />
                  </Td>
                  {/*
                    Pinned, because the table is wide enough to scroll and the
                    way to act on a row must not depend on where it happens to
                    be scrolled to. `i` continues the zebra striping by hand:
                    a cell lifted out of the normal flow has to paint its own
                    background or the row scrolls visibly underneath it.
                  */}
                  <Td align="right" className={pinnedCell("right", i)}>
                    <span className="flex justify-end">
                      <RowMenu
                        items={[
                          {
                            label: isCrm ? "Open record" : "Open customer",
                            onSelect: () => router.push(recordHref(r.id)),
                          },
                          ...(isCrm ? [] : [{ label: "Open account", onSelect: () => router.push(`/accounts/ledger?customer=${r.id}`) }]),
                          /* Customer details are edited in Accounts only
                             (lib/customer-edit-gate.ts); the CRM reads them. */
                          ...(app === "accounts"
                            ? [{ label: "Edit details", onSelect: () => setEditing(r) }]
                            : []),
                          /*
                            CONVERTING IS OFFERED ON A LEAD AND NOWHERE ELSE.

                            A direct customer is an account we invoice, and
                            saying it does not bill with us is a contradiction
                            — so the option is absent rather than drawn and
                            refused. Lifting the mark is offered on anything
                            carrying it, because a shop that starts buying from
                            us directly is a good day and undoing must never be
                            harder than doing.
                          */
                          ...(canClassify && r.thirdParty
                            ? [
                                {
                                  label: "No longer a third-party customer",
                                  onSelect: async () => {
                                    await run(revertThirdParty([r.id]));
                                    router.refresh();
                                  },
                                },
                              ]
                            : canClassify && r.kind === "lead"
                              ? [
                                  {
                                    label: "Convert to third-party customer",
                                    onSelect: () => setConverting([r]),
                                  },
                                ]
                              : []),
                          /*
                            WhatsApp and the CRM bill list are CRM screens, and
                            an accounts user is redirected out of them. An
                            action that lands somewhere you cannot go is worse
                            than one that is absent — the second says what the
                            app does, the first says it is broken.
                          */
                          ...(isCrm
                            ? [
                                {
                                  label: "Send WhatsApp",
                                  onSelect: () =>
                                    router.push(`/crm/whatsapp?customer=${r.id}`),
                                },
                              ]
                            : []),
                          {
                            // Accounts has its own bill list, and it is the
                            // one this app's users can open.
                            label: "See their bills",
                            onSelect: () =>
                              router.push(
                                isCrm
                                  ? `/crm/bills?customer=${r.id}`
                                  : `/accounts/bills?customer=${r.id}`,
                              ),
                          },
                          /*
                           * A deactivated customer is offered the way back
                           * rather than the way out. The manager who can
                           * decide gets the decision here, where the customer
                           * actually is — there is no separate queue for it,
                           * and inventing one would hide two-a-month behind a
                           * screen nobody opens.
                           */
                          ...(r.status === "Deactivated"
                            ? isManager && r.reactivationRequested
                              ? [
                                  {
                                    label: "Approve reactivation",
                                    onSelect: async () => {
                                      await run(decideReactivation(r.id, true));
                                      router.refresh();
                                    },
                                  },
                                  {
                                    label: "Reject the request",
                                    destructive: true,
                                    onSelect: async () => {
                                      await run(decideReactivation(r.id, false));
                                      router.refresh();
                                    },
                                  },
                                ]
                              : [
                                  {
                                    label: r.reactivationRequested
                                      ? "Reactivation already asked for"
                                      : "Request reactivation",
                                    disabled: r.reactivationRequested,
                                    onSelect: () => {
                                      setSelected(new Set([r.id]));
                                      setReactivating(true);
                                    },
                                  },
                                ]
                            : isManager && r.deactivationRequested
                              ? [
                                  /*
                                   * The mirror of the reactivation decision
                                   * above, and it belongs here for the same
                                   * reason: the manager decides where the
                                   * customer is. It used to be answered on the
                                   * Inactive Watch, which is why removing that
                                   * screen left requests with nowhere to go.
                                   */
                                  {
                                    label: "Approve deactivation",
                                    destructive: true,
                                    onSelect: () => setApprovingDeactivation(r.id),
                                  },
                                  {
                                    label: "Reject the request",
                                    onSelect: async () => {
                                      await run(decideDeactivation(r.id, false));
                                      router.refresh();
                                    },
                                  },
                                ]
                              : [
                                  {
                                    label: r.deactivationRequested
                                      ? "Deactivation already asked for"
                                      : "Request deactivation",
                                    destructive: true,
                                    disabled: r.deactivationRequested,
                                    title: r.deactivationRequested
                                      ? "Asked for already - a manager has yet to decide"
                                      : undefined,
                                    onSelect: () => {
                                      setSelected(new Set([r.id]));
                                      setDeactivating(true);
                                    },
                                  },
                                ]),
                        ]}
                      />
                    </span>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </table>
        ) : (
          /*
           * "No customers match these filters" is true of an empty third-party
           * list and tells somebody nothing: it reads as a filter that found
           * nothing when the answer is that the work has not been started.
           * Nothing is converted until a manager converts it, so the screen
           * says that, and points at the list it is done from.
           */
          accountTypeFilter === "yes" && !query ? (
            <EmptyState
              title="No third-party customers yet"
              body={
                "A third-party customer is a shop we deliver to and a distributor bills. Nothing is converted automatically - somebody decides who bills the shop, and only a lead can be converted. The 'Delivered to on another\u2019s bill' filter lists the accounts the order sheet shows taking goods somebody else was invoiced for, which is where that decision is usually made."
              }
              action={
                <Button
                  variant="primary"
                  onClick={() => navigate({ party: "delivered" })}
                >
                  Show accounts delivered to on another&apos;s bill
                </Button>
              }
            />
          ) : (
            <EmptyState
              title="No customers match these filters"
              body="Widen the search or clear the filters to see the full book."
              action={
                <Button variant="primary" onClick={clearAll}>
                  Clear filters
                </Button>
              }
            />
          )
        )}
      </Card>

      {total ? (
        <div className="flex flex-wrap items-center gap-3 border-r border-b border-l border-line bg-surface px-4 py-3">
          <span className="text-[13px] text-muted">
            {/* The range, not just a page number: "26–50 of 1,075" says where
                you are, which "page 2" only does once you know how big a page
                is. */}
            {from + 1}&ndash;{Math.min(from + perPage, total)} of{" "}
            {total.toLocaleString("en-IN")}
          </span>

          <span className="flex items-center gap-2 text-[13px] text-muted">
            <label htmlFor="per-page">Show</label>
            <select
              id="per-page"
              value={perPage}
              onChange={(e) => {
                // Keep the first row of this page in view rather than jumping
                // to the top: a page size is a change of zoom, not of place.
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
              variant="secondary"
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
              variant="secondary"
              size="sm"
              disabled={page >= pageCount}
              title={page >= pageCount ? "This is the last page" : undefined}
              onClick={() => navigate({ page: page + 1 })}
            >
              Next
            </Button>
          </span>
        </div>
      ) : null}

      <SelectionBar
        count={selected.size}
        onClear={() => setSelected(new Set())}
      >
        {/*
          Reminders and WhatsApp are the calling book's work and both live on
          CRM screens, so they are offered where they can actually be done.
          Everything else in this bar — export, the account manager change,
          deactivation — is the same in both apps.
        */}
        {isCrm ? (
          <>
            <Button variant="dark" size="sm" onClick={() => setBulkRemind(true)}>
              Set reminder
            </Button>
            {/* It opens one customer's conversation, so it is offered for one. */}
            {selected.size === 1 ? (
              <Button
                variant="dark"
                size="sm"
                onClick={() => {
                  const first = [...selected][0];
                  router.push(`/crm/whatsapp?customer=${first}`);
                }}
              >
                Send WhatsApp
              </Button>
            ) : null}
          </>
        ) : null}
        {/* A selection bar offers only what this person can do to these rows:
            a control they do not hold is left out, not drawn greyed. */}
        {isManager ? (
          <Button
            variant="dark"
            size="sm"
            onClick={() => exportCsv(visible.filter((r) => selected.has(r.id)))}
          >
            Export
          </Button>
        ) : null}
        {canReassign ? (
          <Button variant="dark" size="sm" onClick={() => setChangingAm(true)}>
            Update account manager
          </Button>
        ) : null}
        {/* A separate button because it is a separate permission — a manager
            holds this one and not the one above it. Folding the seat into that
            dialog would have hidden a control behind a dialog its holder
            cannot open. */}
        {canAssignSalesManager ? (
          <Button variant="dark" size="sm" onClick={() => setSmScope("selection")}>
            Set sales manager
          </Button>
        ) : null}
        {/*
          Converting a batch asks for the distributors ONCE and records them
          against every shop in it — which is the ordinary case, because a row
          of shops on one route is served by one distributor and that is why
          they were filtered onto this screen together. Where it is not true,
          each shop's own record is where its arrangement is corrected.
        */}
        {canClassify && selectedAllConvertible ? (
          <Button
            variant="dark"
            size="sm"
            onClick={() => setConverting(selectedRows)}
          >
            Convert to third party
          </Button>
        ) : null}
        {canClassify && selectedAllThirdParty ? (
          <Button
            variant="dark"
            size="sm"
            onClick={async () => {
              await run(revertThirdParty([...selected]));
              setSelected(new Set());
              router.refresh();
            }}
          >
            No longer third party
          </Button>
        ) : null}
        {/* Which way round depends on what is selected. Offering both at once
            would put "deactivate" next to "bring back" over one tick list. */}
        {selectedAllDeactivated ? (
          <Button variant="dark" size="sm" onClick={() => setReactivating(true)}>
            Request reactivation
          </Button>
        ) : (
          <Button variant="dark" size="sm" onClick={() => setDeactivating(true)}>
            Request deactivation
          </Button>
        )}
      </SelectionBar>

      <ThirdPartyDialog
        // Keyed on the selection, so opening it on a different row starts
        // empty rather than holding what was chosen last time.
        key={converting?.map((r) => r.id).join(",") ?? "none"}
        open={Boolean(converting)}
        names={converting?.map((r) => r.name) ?? []}
        excludeCustomerId={converting?.length === 1 ? converting[0].id : undefined}
        onClose={() => setConverting(null)}
        onConfirm={async (distributors) => {
          if (!converting) return false;
          const result = await run(
            convertToThirdParty({
              customerIds: converting.map((r) => r.id),
              distributors: distributors.map((d) => ({
                distributorId: d.id,
                isPrimary: d.isPrimary,
                note: d.note.trim() || undefined,
              })),
            }),
          );
          if (result.ok) {
            setSelected(new Set());
            router.refresh();
          }
          return result.ok;
        }}
      />

      {bypassing ? (
        <BypassConvertDialog
          open={bypassing}
          onClose={() => setBypassing(false)}
          onConverted={(converted) => {
            setBypassing(false);
            // Straight to the new customer, so the conversion is seen to have landed.
            router.push(`?q=${encodeURIComponent(converted.name)}`);
            router.refresh();
          }}
          people={backOfficePeople}
          salesManagerPeople={salesManagerPeople}
          canAssignSalesManager={canAssignSalesManager}
          canDecideCredit={canDecideCredit}
        />
      ) : null}

      {adding ? (
        <AddCustomerDialog
        open={adding}
        onClose={() => setAdding(false)}
        onAdded={(added) => {
          setAdding(false);
          // Straight to the new row: the list narrowed to its name, so the
          // person who added it sees it landed rather than hunting for it.
          router.push(`?q=${encodeURIComponent(added.name)}`);
          router.refresh();
        }}
        people={backOfficePeople}
        salesManagerPeople={salesManagerPeople}
        salesManagerSuggestions={salesManagerSuggestions}
        canAssignSalesManager={canAssignSalesManager}
        canDecideCredit={canDecideCredit}
      />
      ) : null}

      <CustomerForm
        open={Boolean(editing)}
        title={`Edit ${editing?.name ?? ""}`}
        people={backOfficePeople}
        salesManagerPeople={salesManagerPeople}
        salesManagerSuggestions={salesManagerSuggestions}
        kind={editing?.kind ?? "customer"}
        canReassign={canReassign}
        canAssignSalesManager={canAssignSalesManager}
        amReasons={amReasons}
        initial={editing ?? undefined}
        onClose={() => setEditing(null)}
        onSubmit={async (values) => {
          if (!editing) return false;
          const ok = await saveCustomerEdit(editing, values, { people: backOfficePeople, salesManagerPeople, run });
          if (ok) {
            setEditing(null);
            router.refresh();
          }
          return ok;
        }}
      />

      <BulkReminderModal
        open={bulkRemind}
        count={selected.size}
        onClose={() => setBulkRemind(false)}
        onSubmit={async (dueDate, note) => {
          const result = await run(
            createRemindersBulk([...selected], dueDate, note),
          );
          if (result.ok) {
            setBulkRemind(false);
            setSelected(new Set());
            router.refresh();
          }
        }}
      />

      <ConfirmDialog
        open={deactivating}
        title={`Request deactivation for ${selected.size} customer${selected.size === 1 ? "" : "s"}?`}
        body="They stay visible until a manager approves it. The reason is kept on the customer record either way."
        confirmLabel="Request deactivation"
        destructive
        needsReason
        onClose={() => setDeactivating(false)}
        onConfirm={async (reason) => {
          const result = await run(requestDeactivation([...selected], reason));
          if (result.ok) {
            setSelected(new Set());
            router.refresh();
          }
        }}
      />

      <AccountManagerDialog
        // Keyed on the selection so it remounts with fresh state rather than
        // resetting in an effect — the React Compiler rule every modal here
        // already follows.
        key={`am-${[...selected].join(",")}`}
        open={changingAm}
        accounts={visible
          .filter((r) => selected.has(r.id))
          .map((r) => ({
            id: r.id,
            name: r.name,
            salesName: r.salesAmName,
            backOfficeName: r.backOfficeAmName,
          }))}
        salesPeople={team}
        backOfficePeople={backOfficePeople}
        reasons={amReasons}
        searchThreshold={amSearchThreshold}
        onClose={() => setChangingAm(false)}
        onSubmit={async (change) => {
          // The dialog decides which accounts go: its review step can untick
          // any of them, so the selection is where the list STARTS, not what
          // is sent.
          const result = await run(updateAccountManagers(change));
          if (result.ok) {
            setChangingAm(false);
            setSelected(new Set());
            router.refresh();
          }
        }}
      />

      {/*
        Rendered only when it is open, because the scope is decided at the
        moment of opening and the dialog reads it once. Mounting it with a
        placeholder scope would mean a component whose props describe a
        transfer nobody asked for.
      */}
      {smScope ? (
        <SalesManagerDialog
          // Keyed on what it is acting on, so it remounts with fresh state
          // rather than resetting in an effect — the React Compiler rule every
          // modal here already follows.
          key={`sm-${smScope}-${smScope === "selection" ? [...selected].join(",") : search.toString()}`}
          open
          scope={
            smScope === "selection"
              ? {
                  kind: "ids",
                  ids: [...selected],
                  accounts: visible
                    .filter((r) => selected.has(r.id))
                    .map((r) => ({
                      id: r.id,
                      name: r.name,
                      salesManagerName: r.salesManagerName,
                    })),
                }
              : {
                  kind: "filters",
                  /*
                   * Sent verbatim, and the server runs the SAME clause the
                   * list ran to draw this screen. Re-deriving "which
                   * customers" on the way in is how a bulk action comes to
                   * move a set nobody reviewed.
                   */
                  filters: {
                    query: query || undefined,
                    status: status || undefined,
                    salesAm: salesAm || undefined,
                    salesManager: salesManager || undefined,
                    backOfficeAm: backOfficeAm || undefined,
                  },
                  // The chips, which are already the filters said in words —
                  // one statement of what is on screen, not two that can drift.
                  describedAs: chips.map((c) => c.label),
                  // Everything the filters match, NOT the page. The whole
                  // point is the accounts nobody has scrolled to.
                  count: total,
                }
          }
          people={salesManagerPeople}
          reasons={amReasons}
          searchThreshold={amSearchThreshold}
          onClose={() => setSmScope(null)}
          onSubmit={async (change) => {
            const result = await run(
              assignSalesManager({
                scope:
                  change.ids !== undefined
                    ? { kind: "ids", customerIds: change.ids }
                    : {
                        kind: "filters",
                        filters: {
                          query: query || undefined,
                          status: status || undefined,
                          salesAm: salesAm || undefined,
                          salesManager: salesManager || undefined,
                          backOfficeAm: backOfficeAm || undefined,
                        },
                      },
                target: change.target,
                reasonCode: change.reasonCode,
                note: change.note,
                expectedCount: change.expectedCount,
              }),
            );
            if (result.ok) {
              setSmScope(null);
              setSelected(new Set());
              router.refresh();
            }
          }}
        />
      ) : null}

      {approvingDeactivation ? (
        <ImpactDialog
          key={approvingDeactivation}
          kind="crm-customer-deactivate"
          id={approvingDeactivation}
          onClose={() => setApprovingDeactivation(null)}
          onConfirm={async (confirmation) => {
            const r = await decideDeactivation(approvingDeactivation, true, undefined, confirmation);
            if (r.ok) {
              push(r.message ?? "Customer deactivated");
              router.refresh();
            }
            return r;
          }}
        />
      ) : null}

      <ConfirmDialog
        open={reactivating}
        title={`Ask to bring back ${selected.size} customer${selected.size === 1 ? "" : "s"}?`}
        body="They stay off every list until a manager approves it. The reason is what the manager decides on, so say what has changed."
        confirmLabel="Request reactivation"
        needsReason
        onClose={() => setReactivating(false)}
        onConfirm={async (reason) => {
          const result = await run(requestReactivation([...selected], reason));
          if (result.ok) {
            setSelected(new Set());
            router.refresh();
          }
        }}
      />
    </div>
  );
}

/** Common ways a lead reaches Mahek. Free text underneath — this is a shortcut. */
const LEAD_SOURCES = [
  "Walk-in",
  "Referral",
  "Exhibition",
  "Cold list",
  "Existing customer's contact",
  "Phone enquiry",
];

/**
 * The value the sales and back office fields carry when the person in that
 * seat has no MahekOne account.
 *
 * Most of them do not. Four of the busiest salespeople on this book — Prakash
 * Vasudev Prasad, Rahul Richhariya, Bharat Singh and Sanjay Kumar Samantaray
 * — are current employees who have never signed in, and three more entries
 * are not people at all ("Back Office Calling", "Marathwada", "South Zone").
 *
 * A `<select>` can only hold ids, so the sheet's answer needs one to be shown
 * as the value it is. It is never sent: it means "nothing was touched", and
 * the save path drops it rather than writing a string no column can hold.
 */
export const SHEET_NAME_VALUE = "__sheet__";

/**
 * Still here, or gone.
 *
 * NOT "has a login" — that was the wrong thing to mark. Everybody gets a
 * sign-in eventually and none of it changes who the customer's salesperson
 * is. What a person standing at this field needs to know is whether the name
 * in the seat still works here, because somebody leaving is the usual reason
 * they are standing there at all.
 *
 * It sits ON THE FIELD rather than inside the list. An `<option>` renders
 * text and nothing else, so a marker in a list can only ever be a character
 * at the size of the words beside it — which is how this began as an emoji.
 * Out here it is an element, so it is six pixels of colour instead.
 *
 * Only the current holder carries one. Everybody the list offers is current
 * staff, so a mark against each of them would say the same thing forty times.
 */
export function StaffDot({ gone }: { gone: boolean }) {
  return (
    <span
      aria-hidden
      title={gone ? "No longer on the staff list" : "On the staff list"}
      className={cx(
        "pointer-events-none absolute top-1/2 left-2.5 z-10 h-1.5 w-1.5 -translate-y-1/2 rounded-full",
        gone ? "bg-danger" : "bg-success",
      )}
    />
  );
}

/** Somebody on the list with this name, by either route. */
function findByName(
  people: Array<{ id: string; name: string }>,
  name: string | null | undefined,
) {
  const wanted = name?.trim().toLowerCase();
  if (!wanted) return undefined;
  return people.find((p) => p.name.trim().toLowerCase() === wanted);
}

/**
 * What the sales seat shows on open.
 *
 * THE SHEET'S NAME IS USUALLY SOMEBODY WE KNOW. Four of the busiest
 * salespeople here are current employees, so the name resolves to a real
 * entry on the list and that entry is what the field selects — one row, the
 * person's own name, nothing appended. Showing the sheet's answer as a
 * separate "from the sheet" line put the same person on the list twice, which
 * is a worse question than the one it answered.
 *
 * The sentinel is what is left for the answers that resolve to nobody:
 * "Back Office Calling", "Marathwada" and "South Zone" are real entries on
 * this book and are not people at all.
 *
 * Used for the field AND for the baseline the save compares against, so
 * opening a form and saving it writes nothing.
 */
export function openingSalesValue(
  kind: "lead" | "customer",
  initial: Partial<Row> | undefined,
  people: Array<{ id: string; name: string }>,
): string {
  /*
   * DECIDED reads `salesAmId` exactly as it stands — same three-way branch as
   * `ASSIGNED_TO_SQL`. Falling through to the owner here regardless of
   * `amDecidedAt`, as this used to, meant a form reopened on an account
   * somebody had just unassigned pre-selected the importer's account all over
   * again: the save that emptied the seat looked, on the very next open, like
   * it had never happened.
   */
  const account =
    (kind === "lead"
      ? initial?.ownerId
      : initial?.amDecidedAt
        ? initial?.salesAmId
        : (initial?.salesAmId ?? initial?.ownerId)) ?? "";
  const stated = initial?.salesAmName?.trim();
  if (!stated) return account;
  // The same person by two routes is one person: keep the account, which is
  // the half that can actually be given a calling queue.
  const accountName = people.find((p) => p.id === account)?.name?.trim();
  if (accountName && accountName === stated) return account;
  return findByName(people, stated)?.id ?? SHEET_NAME_VALUE;
}

/** The same rule for the back office seat. */
export function openingBackOfficeValue(
  initial: Partial<Row> | undefined,
  people: Array<{ id: string; name: string }>,
): string {
  if (initial?.backOfficeAmId) return initial.backOfficeAmId;
  const stated = initial?.backOfficeAmName?.trim();
  if (!stated) return "";
  return findByName(people, stated)?.id ?? SHEET_NAME_VALUE;
}

/**
 * The same rule for the sales manager seat. Unlike the two above there is no
 * fallback to anything else: a customer with no sales manager has no sales
 * manager, and nothing outside MahekOne states one to fall through to.
 */
export function openingSalesManagerValue(
  initial: Partial<Row> | undefined,
  people: Array<{ id: string; name: string }>,
): string {
  if (initial?.salesManagerId) return initial.salesManagerId;
  const stated = initial?.salesManagerName?.trim();
  if (!stated) return "";
  return findByName(people, stated)?.id ?? SHEET_NAME_VALUE;
}

type CustomerFormProps = {
  open: boolean;
  title: string;
  /**
   * Everybody who can hold a seat: the accounts, plus the current HRMS
   * employees marked as having no login.
   *
   * ONE list for both seats. It was two — accounts for sales, accounts and
   * employees for back office — on the reasoning that sales drives the
   * calling queue so it must be somebody who signs in. That reasoning is
   * still true and is now said on the screen instead of enforced by omission,
   * because four of the busiest salespeople on this book are employees with
   * no login and the seat could not name them at all.
   */
  people: Array<{ id: string; name: string; role?: string }>;
  /**
   * Who may hold the sales manager seat — the same list as `people`, since
   * this seat needs no login either.
   */
  salesManagerPeople: Array<{ id: string; name: string; role?: string }>;
  /**
   * Candidate id -> suggested sales manager's own candidate id, from the org
   * chart. Only ever fills the field when it is blank on open — see
   * `openingSalesManagerValue` and the field's own onChange.
   */
  salesManagerSuggestions: Record<string, string>;
  /** A new record is a lead. An existing one is whatever it already is. */
  kind: "lead" | "customer";
  /**
   * Whether this person may move an account between managers. Not the same as
   * `isManager` — it is accounts' and admin's, because whose book an account
   * is in decides whose targets it counts toward.
   */
  canReassign: boolean;
  /**
   * Whether this person may set the sales manager seat. A different, more
   * generous question to `canReassign` — this seat drives no queue, no scope
   * and no target, so a manager may set it while the two beside it stay
   * accounts' and admin's.
   */
  canAssignSalesManager: boolean;
  /** `people.amChangeReasons`, asked for whenever a manager changes. */
  amReasons: string[];
  initial?: Partial<Row>;
  onClose: () => void;
  onSubmit: (values: Record<string, unknown>) => Promise<boolean>;
};

/**
 * The edit form's save, shared by the customers list and the Accounts
 * customer page so the two cannot drift: the seats through their own audited
 * actions first, then everything else through `updateCustomer`.
 */
type ToastRun = ReturnType<typeof useToast>["run"];

export async function saveCustomerEdit(
  editing: Row,
  values: Record<string, unknown>,
  {
    people: backOfficePeople,
    salesManagerPeople,
    run,
  }: {
    people: Array<{ id: string; name: string }>;
    salesManagerPeople: Array<{ id: string; name: string }>;
    run: ToastRun;
  },
): Promise<boolean> {

  /*
   * Two saves, because two different things can be in this form and
   * only one of them is an ordinary edit.
   *
   * The ordinary fields go to `updateCustomer`. Moving an account
   * between managers goes to `updateAccountManagers`, which is the one
   * place that writes a history row, notifies both people and marks
   * the account so the nightly sheet sync stops restating the old
   * answer. Writing those columns here instead would be a second door
   * to the same fact, and the unaudited one always wins in the end.
   *
   * The managers go FIRST. If that call is refused — no permission, a
   * missing reason — nothing has been written yet, and the form comes
   * back with everything still in it rather than half saved.
   */
  // Against the ASSIGNED person the form opened with, not the owner:
  // comparing the owner would report "moved" on every save of a
  // customer whose sales AM is anybody but the importer.
  /*
   * The SAME function the field opened with. If the two disagreed,
   * opening a form and pressing Save would report a reassignment
   * nobody made — and on this book that would clear the account
   * holding the queue on every customer somebody edited.
   */
  const assignedBefore = openingSalesValue(
    editing.kind,
    editing,
    backOfficePeople,
  );
  const salesPicked = String(values.assignedId ?? "");
  const backOfficePicked = String(values.backOfficeAmId ?? "");
  /*
   * The sheet sentinel is not a value, it is "nothing was touched".
   * Treating it as a move would send a string no column can hold, and
   * would stamp the decision mark on an account nobody decided about.
   */
  const salesMoved =
    salesPicked !== SHEET_NAME_VALUE && salesPicked !== assignedBefore;
  const backOfficeMoved =
    backOfficePicked !== SHEET_NAME_VALUE &&
    backOfficePicked !== openingBackOfficeValue(editing, backOfficePeople);

  if (salesMoved || backOfficeMoved) {
    const backOfficeId = backOfficePicked;
    /*
     * Only the seat that MOVED is sent. This used to send both
     * whenever either changed, which stamps the decision mark — the
     * thing that stops the sheet restating the old answer — on a seat
     * nobody touched.
     *
     * This form asks for one reason, so the seat that moved carries
     * it. Where both moved it is the same answer twice, which is what
     * the person typed; the bulk dialog asks per seat because there
     * the two are usually different decisions.
     */
    const reasonCode = String(values.amReasonCode ?? "");
    const moved = await run(
      updateAccountManagers({
        customerIds: [editing.id],
        ...(salesMoved
          ? salesPicked.startsWith("emp:")
            ? {
                salesEmployeeId: salesPicked.slice(4),
                sales: { reasonCode },
              }
            : { salesAmId: salesPicked || null, sales: { reasonCode } }
          : {}),
        ...(backOfficeMoved
          ? {
              backOffice: !backOfficeId
                ? ({ kind: "none" } as const)
                : backOfficeId.startsWith("emp:")
                  ? ({
                      kind: "employee",
                      employeeId: backOfficeId.slice(4),
                    } as const)
                  : ({ kind: "user", userId: backOfficeId } as const),
              backOfficeReason: { reasonCode },
            }
          : {}),
      }),
    );
    if (!moved.ok) return false;
  }

  /*
   * The sales manager seat is its OWN action and its own capability
   * — see `sales-manager.ts` on why folding it into
   * `updateAccountManagers` would be wrong — so it is a separate call
   * rather than a third branch above. Still gone first, for the same
   * reason: a refusal here must not leave the ordinary fields half
   * saved underneath it.
   */
  const salesManagerPicked = String(values.salesManagerId ?? "");
  const salesManagerMoved =
    salesManagerPicked !== SHEET_NAME_VALUE &&
    salesManagerPicked !== openingSalesManagerValue(editing, salesManagerPeople);
  if (salesManagerMoved) {
    const smResult = await run(
      assignSalesManager({
        scope: { kind: "ids", customerIds: [editing.id] },
        target: !salesManagerPicked
          ? { kind: "none" }
          : salesManagerPicked.startsWith("emp:")
            ? { kind: "employee", employeeId: salesManagerPicked.slice(4) }
            : { kind: "user", userId: salesManagerPicked },
        reasonCode: String(values.amReasonCode ?? ""),
      }),
    );
    if (!smResult.ok) return false;
  }

  // The manager columns and the reason are never sent as ordinary
  // fields, whether or not they moved — `updateCustomer` has no
  // business writing them.
  const rest = Object.fromEntries(
    Object.entries(values).filter(
      ([k]) =>
        !["assignedId", "backOfficeAmId", "salesManagerId", "amReasonCode"].includes(k),
    ),
  );
  const result = await run(updateCustomer(editing.id, rest));
  return result.ok;
}

/** A tab not on screen stays mounted, so nothing typed in it is lost. */
const HIDDEN: React.CSSProperties = { display: "none" };

type EditTab = "details" | "contacts" | "address" | "commercial" | "dispatch" | "managers";

/** The extra fields as the inputs hold them — strings, and two switches. */
type DetailValues = {
  customerType: string;
  potential: string;
  potentialMonthly: string;
  segmentation: string;
  customerSince: string;
  specialInstructions: string;
  email: string;
  whatsappDest: string;
  whatsappGroupName: string;
  address: string;
  visitFrequencyDays: string;
  creditLimit: string;
  creditBlocked: boolean;
  creditBlockReason: string;
  priceTag: string;
  freightTerm: string;
  deliveryType: string;
  deliveredBy: string;
  companyName: string;
  transporter: string;
  weightType: string;
  /** One per line here, so a value with a comma in it survives; a list on the wire. */
  counterTypes: string;
  standingInstructions: string;
};

const rupeesOf = (paise: number | null) => (paise === null ? "" : String(paise / 100));

export function detailValuesOf(c: CustomerEditorData["customer"]): DetailValues {
  return {
    customerType: c.customerType ?? "",
    potential: c.potential ?? "",
    potentialMonthly: rupeesOf(c.potentialMonthlyPaise),
    segmentation: c.segmentation ?? "",
    customerSince: c.customerSince ?? "",
    specialInstructions: c.specialInstructions ?? "",
    email: c.email ?? "",
    whatsappDest: c.whatsappDest,
    whatsappGroupName: c.whatsappGroupName ?? "",
    address: c.address ?? "",
    visitFrequencyDays: c.visitFrequencyDays === null ? "" : String(c.visitFrequencyDays),
    creditLimit: rupeesOf(c.creditLimitPaise),
    creditBlocked: c.creditBlocked,
    creditBlockReason: c.creditBlockReason ?? "",
    priceTag: c.priceTag ?? "",
    freightTerm: c.freightTerm ?? "",
    deliveryType: c.deliveryType ?? "",
    deliveredBy: deliveredByOf(c.deliveredBy, c.transporter),
    companyName: c.companyName ?? "",
    transporter: c.transporter ?? "",
    weightType: c.weightType ?? "",
    counterTypes: c.counterTypes.join("\n"),
    standingInstructions: c.standingInstructions ?? "",
  };
}

/** Rupees typed in a box to paise, or null for a blank. Never a guess. */
function paiseOf(rupees: string): number | null {
  const v = rupees.replace(/[,\s₹]/g, "");
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/**
 * What the server should be told: only the fields that MOVED, in the shape
 * `updateCustomer` takes. Pure, so the count under the form and the payload
 * cannot disagree.
 */
export function detailChanges(before: DetailValues, after: DetailValues): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(after) as Array<keyof DetailValues>) {
    if (before[k] === after[k]) continue;
    if (k === "potentialMonthly") out.potentialMonthlyPaise = paiseOf(after.potentialMonthly);
    else if (k === "creditLimit") out.creditLimitPaise = paiseOf(after.creditLimit);
    else if (k === "visitFrequencyDays") out.visitFrequencyDays = after.visitFrequencyDays ? Number(after.visitFrequencyDays) : null;
    else if (k === "counterTypes") out.counterTypes = after.counterTypes.split("\n").map((x) => x.trim()).filter(Boolean);
    else out[k] = typeof after[k] === "string" ? (after[k] as string).trim() : after[k];
  }
  return out;
}

/** Keyed on the customer so editing one never leaks fields into the next. */
export function CustomerForm(props: CustomerFormProps) {
  if (!props.open) return null;
  return <CustomerFormBody key={props.initial?.id ?? "new"} {...props} />;
}

function CustomerFormBody({
  open,
  title,
  people,
  salesManagerPeople,
  salesManagerSuggestions,
  kind,
  canReassign,
  canAssignSalesManager,
  amReasons,
  initial,
  onClose,
  onSubmit,
}: CustomerFormProps) {
  const isLead = kind === "lead";
  /* Set once, on the way in. See the Source field. */
  const isNew = !initial?.id;
  const [busy, setBusy] = React.useState(false);
  const [values, setValues] = React.useState<Record<string, string>>({
    name: initial?.name ?? "",
    // No phone and no contact person here any more: those are the CONTACTS
    // tab, which writes them as mirrors of the primary contact. Sending the
    // row's copy back on every save would re-assert a number the contacts
    // list may have just moved.
    city: initial?.city ?? "",
    /*
     * The ASSIGNED person, which for a customer is the sales AM and only
     * falls back to the owner where that is unset — `assignedUserId` in
     * access-control, and `ASSIGNED_TO_SQL` in every scoped query.
     *
     * This field read `ownerId` alone, and on this book that is one account
     * for all 1075 records: the modal showed the importer on every customer
     * while the list beside it showed the real manager. They were reading two
     * different columns and only one of them answers "whose book is this".
     */
    // The SALES list, which is accounts and employees both — the same list
    // the field offers, so what it opens showing is always something on it.
    assignedId: openingSalesValue(kind, initial, people),
    gstin: initial?.gstin ?? "",
    creditTermDays: String(initial?.creditTermDays ?? 30),
    leadSource: initial?.leadSource ?? "",
    /*
     * The same shape as the sales seat. NOT auto-matched to an employee of
     * the same name, tempting as that is: the field would then differ from
     * what is stored, an ordinary save would read as a change, and writing it
     * stamps `amDecidedAt` — which is what stops the nightly sheet sync
     * touching that column ever again. A display convenience must not quietly
     * freeze a column against the sheet.
     */
    backOfficeAmId: openingBackOfficeValue(initial, people),
    // The org chart's own suggestion is applied below, on open, exactly once
    // — see the effect beneath this. Starting from the STORED value here (not
    // the suggestion) means an account with no sales manager on file, and no
    // suggestion either, opens genuinely blank rather than something that
    // merely looks blank.
    salesManagerId: openingSalesManagerValue(initial, salesManagerPeople),
    // Only sent when a manager actually changed — see below.
    amReasonCode: amReasons[0] ?? "",
  });

  /* The form as it opened, which is what "changed" is measured against. */
  const [opened] = React.useState(values);

  /*
   * Whether the sales manager field has been answered — by the person who
   * opened this form, or by a suggestion filled in for them. Once true, a
   * later change to the Salesman must not silently overwrite whatever is
   * sitting in the field: a manual override two edits back is still a
   * decision, and the suggestion is only ever for a field nobody has
   * answered yet.
   */
  const [salesManagerAnswered, setSalesManagerAnswered] = React.useState(
    () => openingSalesManagerValue(initial, salesManagerPeople) !== "",
  );

  const set =
    (k: string) =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
      setValues((v) => ({ ...v, [k]: e.target.value }));

  /*
   * EVERYTHING ELSE ON THE RECORD, read fresh when the form opens. The list
   * row carries a dozen columns and this form edits thirty, so the rest is
   * asked for here rather than shipped on every row of every page.
   *
   * Only what MOVED is sent on Save (`detailChanges`), so opening the form and
   * pressing Save writes nothing it did not have to — and a credit limit the
   * clerk cannot change is never sent back for the server to refuse.
   */
  const [tab, setTab] = React.useState<EditTab>("details");
  const [editor, setEditor] = React.useState<CustomerEditorData | null>(null);
  const [editorError, setEditorError] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<DetailValues | null>(null);
  const customerId = initial?.id;
  React.useEffect(() => {
    if (!customerId) return;
    let alive = true;
    loadCustomerEditor(customerId).then(
      (r) => {
        if (!alive) return;
        if (r.ok) {
          setEditor(r.data);
          setDetail(detailValuesOf(r.data.customer));
        } else setEditorError(r.error);
      },
      () => alive && setEditorError("Could not read the rest of this record."),
    );
    return () => {
      alive = false;
    };
  }, [customerId]);
  const setD =
    (k: keyof DetailValues) =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
      setDetail((d) =>
        d
          ? {
              ...d,
              [k]: e.target.value,
              ...(k === "deliveredBy" ? { transporter: transporterFor(e.target.value, undefined, d.transporter) ?? d.transporter } : {}),
            }
          : d,
      );
  const setFlag = (k: "creditBlocked") => (on: boolean) =>
    setDetail((d) => (d ? { ...d, [k]: on } : d));
  const changes = editor && detail ? detailChanges(detailValuesOf(editor.customer), detail) : {};

  /*
   * WHERE THE SHOP IS, as four rungs on the place tree. Opened from the place
   * the record is filed under; sent only when it moved, and checked here first
   * so a missing rung opens the Address tab rather than failing the save.
   */
  const openingPick = React.useMemo(
    () => (editor ? customerPick(editor.customer, editor.options.placeTree) : {}),
    [editor],
  );
  const [pickEdit, setPickEdit] = React.useState<PlacePick | null>(null);
  const pick = pickEdit ?? openingPick;
  const [placeError, setPlaceError] = React.useState<{ kind: PlaceKind; message: string } | null>(null);
  const placeMoved = !!editor && pickEdit !== null && !samePick(pickEdit, openingPick);
  const changedCount = Object.keys(changes).length + (placeMoved ? 1 : 0);

  /*
   * Whether either account manager actually moved, compared against what the
   * record held when the form opened. This is what decides whether a reason is
   * asked for and whether the audited action is called at all — saving a form
   * where somebody only fixed a spelling must not write a reassignment.
   */
  const amChanged =
    (values.assignedId !== SHEET_NAME_VALUE &&
      values.assignedId !== openingSalesValue(kind, initial, people)) ||
    (values.backOfficeAmId !== SHEET_NAME_VALUE &&
      values.backOfficeAmId !== openingBackOfficeValue(initial, people));

  const salesManagerChanged =
    values.salesManagerId !== SHEET_NAME_VALUE &&
    values.salesManagerId !== openingSalesManagerValue(initial, salesManagerPeople);

  /*
   * Each seat's own answer, because the warning is about the DIFFERENCE
   * between them — `amChanged` above is the union and cannot tell "the book
   * moved" from "the paperwork moved".
   */
  const salesSeatMoving =
    values.assignedId !== SHEET_NAME_VALUE &&
    values.assignedId !== openingSalesValue(kind, initial, people);
  const backOfficeSeatMoving =
    values.backOfficeAmId !== SHEET_NAME_VALUE &&
    values.backOfficeAmId !== openingBackOfficeValue(initial, people);
  const bookNote = bookUnchangedNote({
    changingSales: salesSeatMoving,
    changingBackOffice: backOfficeSeatMoving,
    salesHolder: initial?.salesAmName ?? null,
  });

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      width={780}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={async () => {
              let placePart: Record<string, unknown> = {};
              if (placeMoved && editor) {
                const checked = resolveCustomerPick(pick, editor.options.placeTree);
                if (!checked.ok) {
                  setPlaceError(checked);
                  setTab("address");
                  return;
                }
                // The place carries the city; the old text must not be written over it.
                placePart = { place: pick, city: undefined };
              }
              setPlaceError(null);
              setBusy(true);
              try {
                /* An edit sends only what was changed; a new record sends the lot. */
                await onSubmit({ ...(isNew ? values : withoutUntouched(opened, values)), ...changes, ...placePart });
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      <Tabs
        className="-mx-5 -mt-4 mb-4 px-3"
        value={tab}
        onChange={setTab}
        tabs={[
          { key: "details", label: "Details" },
          { key: "contacts", label: "Contacts", ...(editor ? { count: editor.contacts.length } : {}) },
          { key: "address", label: "Address & area" },
          { key: "commercial", label: "Commercial" },
          { key: "dispatch", label: "Dispatch & ERP" },
          { key: "managers", label: "Account managers" },
        ]}
      />
      {editorError ? (
        <div className="mb-3 rounded-[4px] border border-danger-soft bg-danger-soft px-3 py-2 text-[13px] text-danger">
          {editorError} The name, city and managers can still be saved.
        </div>
      ) : null}

      {/* One height for every tab, so the dialog does not jump as you move. */}
      <div className="min-h-[440px]">
      <div className="grid grid-cols-2 gap-3" style={tab === "details" ? undefined : HIDDEN}>
        <Field label="Business name" required className="col-span-2">
          <Input
            value={values.name ?? ""}
            onChange={set("name")}
            placeholder="As it appears on the bill"
          />
        </Field>
        {detail ? (
          <>
            <Field label="Customer code" hint="Given automatically when the customer is added.">
              <Input value={editor?.customer.customerCode ?? ""} readOnly disabled />
            </Field>
            <Field label="Type of business">
              <Select value={detail.customerType} onChange={setD("customerType")}>
                <option value="">Not stated</option>
                <option value="dealer">Dealer</option>
                <option value="retailer">Retailer</option>
                <option value="distributor">Distributor</option>
                <option value="manufacturer">Manufacturer</option>
              </Select>
            </Field>
            <Field label="Customer since">
              <Input type="date" value={detail.customerSince} onChange={setD("customerSince")} />
            </Field>
            <Field label="Potential">
              <Select value={detail.potential} onChange={setD("potential")}>
                <option value="">Not judged</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </Select>
            </Field>
            <Field label="Could buy a month (₹)" hint="An estimate — saved with your name and today's date.">
              <MoneyInput value={detail.potentialMonthly} onChange={setD("potentialMonthly")} />
            </Field>
            <Field label="Segment">
              <Input value={detail.segmentation} onChange={setD("segmentation")} />
            </Field>
            <Field label="Email">
              <Input type="email" value={detail.email} onChange={setD("email")} placeholder="For statements and invoices" />
            </Field>
            <Field label="What to remember when calling" className="col-span-2">
              <Textarea rows={3} value={detail.specialInstructions} onChange={setD("specialInstructions")} />
            </Field>
          </>
        ) : !editorError ? (
          <div className="col-span-2 py-3 text-[13px] text-muted">Reading the rest of the record…</div>
        ) : null}
        {/*
          Where a lead came from is READ ONLY. It is set once, when the record
          is created, and it is the only thing that explains a lead months
          later — a field somebody can quietly retype is not an origin, it is
          whatever the last person thought it should say.
        */}
        {isLead ? (
          isNew ? (
            <Field
              label="Source"
              hint="Where they came from. It is the only thing that explains a lead months later, which is also why it cannot be retyped afterwards."
              className="col-span-2"
            >
              <Input
                value={values.leadSource ?? ""}
                onChange={set("leadSource")}
                list="lead-sources"
                placeholder="Walk-in, referral, exhibition…"
              />
              <datalist id="lead-sources">
                {LEAD_SOURCES.map((source) => (
                  <option key={source} value={source} />
                ))}
              </datalist>
            </Field>
          ) : (
            <Field label="Source" className="col-span-2">
              <p className="text-[13px] text-body">
                {initial?.leadSource || (
                  <span className="text-muted">Not recorded</span>
                )}
              </p>
            </Field>
          )
        ) : null}

      </div>

      <div style={tab === "contacts" ? undefined : HIDDEN}>
        {editor && customerId ? (
          <>
            <p className="mb-3 text-[13px] text-muted">
              Everybody at this shop worth having a number for, with their birthday where you know
              it. Mark who we ring, where WhatsApp goes and where payment reminders go — each
              change is saved as you make it.
            </p>
            <CustomerContactsPanel
              customerId={customerId}
              initial={editor.contacts}
              today={editor.today}
              birthdayHeadsUpDays={editor.birthdayHeadsUpDays}
              onChange={(contacts) => setEditor((e) => (e ? { ...e, contacts } : e))}
            />
            {detail ? (
              <div className="mt-4 grid grid-cols-2 gap-3 border-t border-divider pt-4">
                <Field label="WhatsApp goes to" hint="A group reaches everybody at the shop; it is pasted by hand, never sent automatically.">
                  <Select value={detail.whatsappDest} onChange={setD("whatsappDest")}>
                    <option value="personal">Their number</option>
                    <option value="group">A WhatsApp group</option>
                    <option value="both">Both — their number and a group</option>
                  </Select>
                </Field>
                <Field label={detail.whatsappDest === "personal" ? "Group name" : "Group name · required"}>
                  <Input value={detail.whatsappGroupName} onChange={setD("whatsappGroupName")} placeholder="Exactly as it appears in WhatsApp" />
                </Field>
              </div>
            ) : null}
          </>
        ) : (
          <div className="py-3 text-[13px] text-muted">{editorError ?? "Reading the contacts…"}</div>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3" style={tab === "address" ? undefined : HIDDEN}>
        {detail ? (
          <Field label="Address" className="col-span-2">
            <Textarea rows={2} value={detail.address} onChange={setD("address")} />
          </Field>
        ) : null}
        {editor ? (
          <CustomerPlacePicker
            tree={editor.options.placeTree}
            pick={pick}
            error={placeError}
            onChange={(next) => {
              setPickEdit(next);
              setPlaceError(null);
            }}
          />
        ) : (
          // The rest of the record could not be read: the city can still be corrected as text.
          <Field label="City" required>
            <Input value={values.city ?? ""} onChange={set("city")} />
          </Field>
        )}
        {detail ? (
          <Field label="Visit every (days)" hint="How often a salesman should call in.">
            <Input type="number" min={1} max={365} value={detail.visitFrequencyDays} onChange={setD("visitFrequencyDays")} />
          </Field>
        ) : null}
        <p className="col-span-2 text-[12px] text-muted">
          A district, city or area that is not listed is added when you save, under the one above it.
          The place you pick here is kept — nothing automatic moves it afterwards.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3" style={tab === "commercial" ? undefined : HIDDEN}>
        <Field label="GSTIN">
          <Input value={values.gstin ?? ""} onChange={set("gstin")} />
        </Field>
        <Field label="Credit terms (days)">
          <Input
            type="number"
            value={values.creditTermDays ?? ""}
            onChange={set("creditTermDays")}
          />
        </Field>
        {detail && editor ? (
          <>
            <Field
              label="Credit limit (₹)"
              hint={editor.canDecideCredit ? "Blank means no limit." : "Set by whoever confirms payments in Accounts."}
            >
              <MoneyInput
                value={detail.creditLimit}
                onChange={setD("creditLimit")}
                disabled={!editor.canDecideCredit}
              />
            </Field>
            <Field label="Price list" hint="Every price list in force, by its full name." className="col-span-2">
              <Select value={detail.priceTag} onChange={setD("priceTag")} title={detail.priceTag || undefined}>
                <option value="">Not stated</option>
                {/* A saved name no longer on the list is kept as an option, so Save never blanks it. */}
                {detail.priceTag && !editor.options.priceLists.includes(detail.priceTag) ? (
                  <option value={detail.priceTag}>{detail.priceTag} (not a current price list)</option>
                ) : null}
                {editor.options.priceLists.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Freight">
              <Select value={detail.freightTerm} onChange={setD("freightTerm")}>
                <option value="">Not stated</option>
                <option value="paid">Paid — built into the price</option>
                <option value="to_pay">To pay — the shop pays on delivery</option>
                <option value="paid_by_customer">Paid by customer — we pay, and add it to their bill</option>
              </Select>
            </Field>
            <Field label="Delivery">
              <Select value={detail.deliveryType} onChange={setD("deliveryType")}>
                <option value="">Not stated</option>
                <option value="Door Delivery">Door delivery</option>
                <option value="Godown Delivery">Godown delivery</option>
                {detail.deliveryType && !["Door Delivery", "Godown Delivery"].includes(detail.deliveryType) ? (
                  <option value={detail.deliveryType}>{detail.deliveryType}</option>
                ) : null}
              </Select>
            </Field>
            <Field label="Delivered by">
              <Select value={detail.deliveredBy} onChange={setD("deliveredBy")}>
                <option value="">Not stated</option>
                {DELIVERED_BY.map((v) => (
                  <option key={v} value={v}>
                    {DELIVERED_BY_WORD[v]}
                  </option>
                ))}
              </Select>
            </Field>
            {detail.deliveredBy === "transporter" || detail.deliveredBy === "customer_decides" ? (
              <Field label="Transporter" hint="Who carries their goods. The ERP fills each order's transporter from this.">
                <Select value={detail.transporter} onChange={setD("transporter")}>
                  <option value="">Not stated</option>
                  {/* A saved spelling the list lacks is offered first, so Save never blanks it. */}
                  {detail.transporter && !editor.options.transporters.includes(detail.transporter) ? (
                    <option value={detail.transporter}>{detail.transporter}</option>
                  ) : null}
                  {editor.options.transporters.filter((t) => !isMahekVehicle(t)).map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <div className="col-span-2 rounded-[4px] border border-line px-3 py-2.5">
              <Checkbox
                label="Stop supply to this customer"
                checked={detail.creditBlocked}
                disabled={!editor.canDecideCredit}
                title={editor.canDecideCredit ? undefined : "Decided by whoever confirms payments in Accounts."}
                onChange={(e) => setFlag("creditBlocked")(e.target.checked)}
              />
              {detail.creditBlocked ? (
                <Field label="Why" required className="mt-2">
                  <Input
                    value={detail.creditBlockReason}
                    onChange={setD("creditBlockReason")}
                    disabled={!editor.canDecideCredit}
                    placeholder="The salesman reads this at the counter"
                  />
                </Field>
              ) : null}
            </div>
          </>
        ) : null}
        {/*
          The buying cycle is GONE from this form, not merely hidden.

          It is measured from the intervals between a customer's own orders and
          rebuilt by `recomputeAllBuyingCycles()` on every nightly pass, so a
          number typed here survives until that runs and is then silently
          replaced. The same is true of outstanding, the last order and the
          health score, which is why none of them are on this form either.
        */}
        <p className="col-span-2 text-[12px] text-muted">
          Outstanding, the buying cycle and the last order are worked out from the ledger and are
          not edited here.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3" style={tab === "dispatch" ? undefined : HIDDEN}>
        {detail ? (
          <>
            <Field label="Company name" hint="The legal name, where it differs from the business name.">
              <Input value={detail.companyName} onChange={setD("companyName")} />
            </Field>
            <Field label="Weight type">
              <Input value={detail.weightType} onChange={setD("weightType")} />
            </Field>
            <Field label="Grade" hint="Worked out automatically — not typed.">
              <Input value={editor?.customer.grade ?? ""} readOnly disabled placeholder="Not worked out yet" />
            </Field>
            <Field label="Counter types" className="col-span-2">
              <CounterTypesPicker
                options={editor?.options.counterTypes ?? []}
                value={detail.counterTypes}
                onChange={(next) => setDetail((d) => (d ? { ...d, counterTypes: next } : d))}
              />
            </Field>
            <Field label="Standing instructions" hint="Read by dispatch on every order." className="col-span-2">
              <Textarea rows={2} value={detail.standingInstructions} onChange={setD("standingInstructions")} />
            </Field>
          </>
        ) : null}
      </div>

      <div className="grid grid-cols-2 gap-3" style={tab === "managers" ? undefined : HIDDEN}>
        {/*
          The two account managers, named as the roles they are.

          An account answers to a SALES manager — its owner while it is still a
          lead, its sales account manager once it is a customer, which is the
          same job under two column names — and to a BACK OFFICE manager for
          dispatch, billing and paperwork. Both are offered here because this
          is the form somebody already has open when they discover the wrong
          name on an account.

          Changing one is not an ordinary field edit, though. It moves the
          account between books, so it carries a reason, writes a history row,
          notifies both people and marks the account so the nightly sheet sync
          stops restating the old answer. All of that lives in one action, and
          this form calls it rather than writing the columns itself — two doors
          to the same fact is how one of them ends up unaudited.
        */}
        <Field
          /* The seat written stays `kind`'s (the owner on a `lead`); the word
             follows the mark, as `accountTypeLabel` does — a third-party shop
             has no lead owner, it has a salesperson. */
          label={isLead && !initial?.thirdParty ? "Lead owner" : "Account manager · sales"}
          hint={
            canReassign
              ? "Whose book this account is in."
              : "Only accounts or an admin can move an account."
          }
        >
          <span className="relative block">
            {values.assignedId ? (
              <StaffDot gone={values.assignedId === SHEET_NAME_VALUE} />
            ) : null}
            <Select
              value={values.assignedId ?? ""}
              onChange={(e) => {
                const nextAssignedId = e.target.value;
                setValues((v) => {
                  /*
                   * The org chart's suggestion for WHOEVER is picked, applied
                   * only while the sales manager field is still unanswered.
                   * Once a person has answered it — by picking one themselves,
                   * or by a suggestion already having filled it in — a later
                   * change here must not quietly overwrite it a second time.
                   */
                  const suggested = salesManagerSuggestions[nextAssignedId];
                  return {
                    ...v,
                    assignedId: nextAssignedId,
                    ...(!salesManagerAnswered && suggested
                      ? { salesManagerId: suggested }
                      : {}),
                  };
                });
              }}
              disabled={!canReassign}
              className={cx("w-full", values.assignedId ? "pl-6" : "")}
            >
              {/* Whoever is in the seat but no longer on the staff list. Kept
                  selectable so the field can still show who it says. */}
              {values.assignedId === SHEET_NAME_VALUE ? (
                <option value={SHEET_NAME_VALUE}>{initial?.salesAmName}</option>
              ) : null}
              <option value="">Unassigned</option>
              {people.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
          </span>
          {values.assignedId === SHEET_NAME_VALUE ? (
            <span className="mt-1 block text-[12px] text-danger">
              No longer on the staff list. Pick who has taken the book over.
            </span>
          ) : null}
        </Field>
        {/*
          The third seat — who the salesperson answers to. It drives no queue,
          no scope and no target, which is why a manager may set it here while
          the seat above stays accounts' and admin's (`canReassign`) and this
          one asks `canAssignSalesManager` instead.

          Suggested from the org chart the moment a Salesman or Lead owner is
          picked, and always overridable — see the onChange above and
          `salesManagerAnswered`. A lead gets this field too: it is the one
          thing about a lead's line management worth recording before it has
          ordered, which back office is not.
        */}
        <Field
          label="Sales manager"
          hint={
            canAssignSalesManager
              ? "Who the salesperson answers to. Suggested from the org chart when they're on it — always yours to change."
              : "Only a manager or admin can set this."
          }
        >
          <span className="relative block">
            {values.salesManagerId ? (
              <StaffDot gone={values.salesManagerId === SHEET_NAME_VALUE} />
            ) : null}
            <Select
              value={values.salesManagerId ?? ""}
              onChange={(e) => {
                setSalesManagerAnswered(true);
                set("salesManagerId")(e);
              }}
              disabled={!canAssignSalesManager}
              className={cx("w-full", values.salesManagerId ? "pl-6" : "")}
            >
              {values.salesManagerId === SHEET_NAME_VALUE ? (
                <option value={SHEET_NAME_VALUE}>
                  {initial?.salesManagerName}
                </option>
              ) : null}
              <option value="">Unassigned</option>
              {salesManagerPeople.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
          </span>
          {values.salesManagerId === SHEET_NAME_VALUE ? (
            <span className="mt-1 block text-[12px] text-danger">
              No longer on the staff list. Pick who has taken this over.
            </span>
          ) : null}
        </Field>
        {/*
          Back office is dispatch, billing and paperwork — nobody raises
          either for an account that has not ordered, so a lead does not get
          this field. The row card already draws this same line; the form is
          brought in line with it here rather than left to disagree.
        */}
        {isLead ? null : (
          <Field
            label="Account manager · back office"
            hint={
              canReassign
                ? "Dispatch, billing and paperwork for this account."
                : "Only accounts or an admin can move an account."
            }
          >
            <span className="relative block">
              {values.backOfficeAmId ? (
                <StaffDot gone={values.backOfficeAmId === SHEET_NAME_VALUE} />
              ) : null}
              <Select
                value={values.backOfficeAmId ?? ""}
                onChange={set("backOfficeAmId")}
                disabled={!canReassign}
                className={cx("w-full", values.backOfficeAmId ? "pl-6" : "")}
              >
                {values.backOfficeAmId === SHEET_NAME_VALUE ? (
                  <option value={SHEET_NAME_VALUE}>
                    {initial?.backOfficeAmName}
                  </option>
                ) : null}
                <option value="">Unassigned</option>
                {people.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </Select>
            </span>
            {values.backOfficeAmId === SHEET_NAME_VALUE ? (
              <span className="mt-1 block text-[12px] text-danger">
                No longer on the staff list. Pick who is doing the paperwork now.
              </span>
            ) : null}
            {/*
              THE BOOK HAS NOT MOVED, SAID OUT LOUD. Changing the paperwork
              seat and leaving the book behind is ordinary and is never
              refused — it is also exactly what happened to forty-two accounts
              under the reason "Salesperson left", with no screen saying the
              salesperson still held them. The sentence is shared with the
              record page's dialog, because two copies drift.
            */}
            {bookNote ? (
              <span className="mt-2 block rounded-[4px] border border-warn-line bg-warn-soft px-2.5 py-1.5 text-[12px] text-warn-ink">
                {bookNote}
              </span>
            ) : null}
          </Field>
        )}

        {/*
          The reason, asked only when a manager actually changed.

          Not a field somebody fills in on every edit — a reason attached to a
          phone-number correction is noise in the history that the real moves
          then hide in. It appears when there is something to explain.
        */}
        {amChanged || salesManagerChanged ? (
          <Field
            label="Why is the account manager changing" required
            className="col-span-2"
          >
            <Select value={values.amReasonCode ?? ""} onChange={set("amReasonCode")}>
              {amReasons.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </Select>
          </Field>
        ) : null}
      </div>
      </div>
      {changedCount ? (
        <div className="mt-3 text-[12px] text-muted">
          {changedCount} detail{changedCount === 1 ? "" : "s"} changed — saved with the rest when you press Save.
        </div>
      ) : null}
    </Modal>
  );
}

function BulkReminderModal({
  open,
  count,
  onClose,
  onSubmit,
}: {
  open: boolean;
  count: number;
  onClose: () => void;
  onSubmit: (dueDate: string, note: string) => Promise<void>;
}) {
  const [dueDate, setDueDate] = React.useState(today());
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Set a reminder on ${count} customer${count === 1 ? "" : "s"}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onSubmit(dueDate, note);
              } finally {
                setBusy(false);
              }
            }}
          >
            Set reminders
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        <Field label="Due date" required>
          <Input
            type="date"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
            className="w-[200px]"
          />
        </Field>
        <Field
          label="What is the reminder for" required
          hint="Every selected customer gets this same note - write it so it still makes sense in a week."
        >
          <VoiceTextarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onDictate={setNote}
            className="h-20"
            placeholder="Follow up on the month-end order"
          />
        </Field>
      </div>
    </Modal>
  );
}

/**
 * Counter types — a dropdown of the ERP's Counter type list (ERP → Settings →
 * Reference lists), each pick added as a chip that can be taken off. A value
 * already on the record that the list no longer carries stays a chip.
 * `value` is one type per line.
 */
function CounterTypesPicker({
  options,
  value,
  onChange,
}: {
  options: string[];
  value: string;
  onChange: (next: string) => void;
}) {
  const picked = value.split("\n").map((x) => x.trim()).filter(Boolean);
  const left = options.filter((o) => !picked.includes(o));
  const set = (list: string[]) => onChange(list.join("\n"));
  return (
    <div className="flex flex-col gap-2">
      {picked.length ? (
        <div className="flex flex-wrap gap-1.5">
          {picked.map((p) => (
            <span key={p} className="inline-flex items-center gap-1 rounded-[4px] border border-line bg-canvas px-2 py-0.5 text-[13px] text-ink">
              {p}
              <button
                type="button"
                aria-label={`Remove ${p}`}
                className="text-muted hover:text-danger"
                onClick={() => set(picked.filter((x) => x !== p))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <Select
        value=""
        onChange={(e) => {
          if (e.target.value) set([...picked, e.target.value]);
        }}
        disabled={!left.length}
      >
        <option value="">{left.length ? (picked.length ? "Add another counter type…" : "Pick a counter type…") : options.length ? "Every counter type is picked" : "No counter types set up yet"}</option>
        {left.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </Select>
    </div>
  );
}

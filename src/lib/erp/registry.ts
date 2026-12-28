/* ---------------------------------------------------------------------------
 * The ERP's screens, grouped the way its sidebar draws them.
 *
 * ONE LIST for three readers: the sidebar, the module guard (via
 * `lib/modules.ts`) and the Access screen. Each screen is its own module
 * because the source granted each screen separately — its `Permissions` list
 * named screens, not areas (spec §2.3) — and a module is exactly "a
 * destination that can be withheld".
 *
 * A screen appears in `lib/modules.ts` only once it is `built`. Registering a
 * module for a screen that does not exist yet would put a door on the access
 * screen that opens onto nothing, and a grant nobody can use reads as a bug.
 *
 * PURE and client-safe: the shell is a client component and must draw the
 * same list the server enforces.
 * ------------------------------------------------------------------------- */

export type ErpIcon =
  | "home" | "bell" | "db" | "cart" | "flask" | "beaker" | "can" | "box"
  | "swap" | "refresh" | "receipt" | "file" | "truck" | "chat" | "phone"
  | "wallet" | "people" | "play" | "gear" | "check";

/**
 * A TAB of a screen. Mahek Plus drew a separate view for every filter of one
 * table — Pending LR, Track LR and All transport are one list three ways — and
 * the first build of the ERP copied that into one sidebar entry, one module
 * and one grant each. A view is that list again, reached from its screen
 * rather than from the sidebar: it keeps its own server module (its rows, its
 * actions) under its own key, and it is opened by holding the SCREEN. It is
 * never a module of its own (`lib/modules.ts`), but since Nov 2026 a screen
 * can be NARROWED to some of its tabs in Manage access — a tab row under the
 * page, Access only (`lib/access/tab-grants.ts`); a page with no tab rows
 * holds every tab.
 */
export type ErpView = {
  /** The server module key that draws this tab. */
  key: string;
  label: string;
  /**
   * A second list the tab switches to without a tab of its own — the full
   * entry log behind an "available stock" tab. Drawn as a toggle.
   */
  alt?: { key: string; label: string; back: string };
  /** Further lists behind the same tab, each a link like `alt`. */
  more?: { key: string; label: string; back: string }[];
  /**
   * The sub-module a tab sits under, where a screen has two levels — Petty
   * Cash is one screen with four sub-modules across the top (Overview,
   * Expenses, Receipts, Cash & Bank), each with its own tabs. Still one grant:
   * a section is a way of drawing the tabs, never a module.
   */
  section?: string;
};

export type ErpScreen = {
  /** Stable key; the module key is `erp.<key>`. Never renamed — it is a grant. */
  key: string;
  /** URL segment under /erp. The dashboard is the app root. */
  slug: string;
  label: string;
  /** The sentence under the title, from the design. */
  sub: string;
  built: boolean;
  /** Tabs, the first being what the screen opens on. Absent: the screen is one list, its own key. */
  views?: ErpView[];
  /**
   * Its place in a flow the sidebar numbers — Purchase is 1 Requirements …
   * 5 Bills, in the order the work happens. Drawn in place of the row's icon.
   */
  step?: number;
  /** A small heading drawn above this row inside its group ("Tools"), starting a set of rows that are not steps. */
  heading?: string;
};

export type ErpGroup = {
  id: string;
  label: string;
  icon: ErpIcon;
  screens: ErpScreen[];
};

const s = (key: string, slug: string, label: string, sub: string, built = false, views?: ErpView[], place?: { step?: number; heading?: string }): ErpScreen => ({
  key,
  slug,
  label,
  sub,
  built,
  ...(views ? { views } : {}),
  ...(place?.step ? { step: place.step } : {}),
  ...(place?.heading ? { heading: place.heading } : {}),
});

const v = (key: string, label: string, alt?: ErpView["alt"], section?: string): ErpView => ({ key, label, ...(alt ? { alt } : {}), ...(section ? { section } : {}) });
/** Every other list a tab opens. */
export const altsOf = (view: ErpView): NonNullable<ErpView["alt"]>[] => [...(view.alt ? [view.alt] : []), ...(view.more ?? [])];
/** A tab under a sub-module (`ErpView.section`). */
const sv = (section: string, key: string, label: string): ErpView => v(key, label, undefined, section);

export const ERP_GROUPS: ErpGroup[] = [
  {
    id: "dashboard",
    label: "Dashboard",
    icon: "home",
    screens: [s("dashboard", "", "Dashboard", "What needs attention now, and the state of stock.", true)],
  },
  {
    id: "alerts",
    label: "Alerts",
    icon: "bell",
    screens: [
      s("alerts", "alerts", "Alerts", "Unusual activity, with the records and figures behind each alert.", true),
    ],
  },
  {
    id: "masters",
    label: "Masters",
    icon: "db",
    screens: [
      /* Masters are lists, not a flow: grouped under what they serve (Nov 2026, as Purchase's Tools). */
      s("rawMaterials", "raw-materials", "Raw materials", "Everything the business buys, with density and required tests for chemicals, and photos for cans.", true, [
        v("rawMaterials", "All materials"),
        v("canGroups", "Can groups"),
      ], { heading: "Buying" }),
      s("suppliers", "suppliers", "Purchase parties", "Suppliers, grouped by state.", true),
      s("sfgProducts", "sfg-products", "SFG products", "The liquids an SFG batch makes, and the tests QC must record for each.", true, undefined, { heading: "Making" }),
      s("products", "products", "Products", "Finished goods: what each is made of and how it is packed.", true, undefined, { heading: "Selling" }),
      s("customers", "customers", "Sales parties", "Customers. A Pending party must be activated before its orders move.", true),
      s("godowns", "godowns", "Godowns", "Godowns by region.", true, undefined, { heading: "Setup" }),
      s("refLists", "reference-lists", "Reference lists", "The value lists every form picks from, and the units a quantity may be typed in.", true, [
        v("refLists", "Value lists"),
        v("uoms", "Units"),
      ]),
    ],
  },
  {
    id: "purchase",
    label: "Purchase",
    icon: "cart",
    screens: [
      /* The purchase flow in the order the work happens, numbered in the sidebar,
         then the two tools that serve it. Goods in, Bills and Drum labels were
         tabs of one "Purchases" screen until Nov 2026 (0372 split the grant). */
      s("requisitions", "requisitions", "Requirements", "What each department needs bought, from its purchase method through the PO to the goods.", true, undefined, { step: 1 }),
      s("purchaseOrders", "purchase-orders", "Purchase orders", "Created from requirements or linked from the Quotation manager, shared and received against.", true, undefined, { step: 2 }),
      s("inward", "goods-in", "Goods in", "Goods received against a PO at the gate, line by line.", true, undefined, { step: 3 }),
      s("testing", "testing", "Lot testing", "Test evidence for each chemical lot, for the verifier to verify.", true, undefined, { step: 4 }),
      s("register", "bills", "Bills", "The lots goods became, with their rates and the supplier's bill.", true, undefined, { step: 5 }),
      s("quoteManager", "quotation-manager", "Quotation manager", "Supplier rates by date, party and material, kept like the desk's sheet: every row, column and cell editable.", true, undefined, { heading: "Tools" }),
      s("barcode", "drum-labels", "Drum labels", "Labels for the drums goods arrived in, to print and reprint.", true),
    ],
  },
  {
    id: "production",
    label: "Production",
    icon: "beaker",
    screens: [
      /* The making in the order it happens, numbered as Purchase's flow is, then
         its tools. Under Process — the day's plan printed for the floor — was a
         Sales page until Nov 2026; it is the production plan, so it sits here. */
      s("sfgBatches", "sfg-batches", "SFG batches", "Liquid made from raw-material lots.", true, undefined, { step: 1 }),
      s("fgFill", "fg-fill", "FG filling", "SFG filled into cans or drums.", true, undefined, { step: 2 }),
      s("packBatches", "pack-batches", "Packing batches", "Loose cans packed into boxes.", true, undefined, { step: 3 }),
      s("underProcess", "under-process", "Under Process", "The day's production plan — mixing, loose cans and packing — printed for the floor.", true, undefined, { heading: "Tools" }),
      s("recipes", "recipes", "Recipes", "What one batch of each SFG product takes, in litres.", true),
    ],
  },
  {
    id: "stock",
    label: "Stock",
    icon: "flask",
    screens: [
      s("stock", "stock", "Stock on hand", "What is in each godown, lot by lot, at every stage.", true, [
        v("rmStock", "Raw material", { key: "rmLog", label: "Show every entry", back: "Show available stock" }),
        v("sfgStock", "Semi-finished", { key: "sfgLog", label: "Show every entry", back: "Show available stock" }),
        v("fgStock", "Finished goods", { key: "fgLog", label: "Show every entry", back: "Show available stock" }),
        v("packStock", "Packed", { key: "packLog", label: "Show every entry", back: "Show available stock" }),
      ], { heading: "On hand" }),
      s("units", "boxes", "Boxes & labels", "Every labelled box and loose can: where it is and its label.", true, [
        v("units", "In stock & at dispatch"),
        v("allUnits", "Every box"),
      ]),
      s("stockCheck", "stock-check", "Stock accuracy", "Blind counts, floor checks, red flags and approved adjustments.", true, [
        v("countTasks", "To count"),
        v("floorChecks", "Stock checks"),
        v("stockFlags", "Red flags"),
        v("stockAdjustments", "Adjustments"),
        v("missingRecords", "Missing records"),
        v("stockCounts", "Every count"),
      ], { heading: "Control" }),
      s("transfers", "transfers", "Item transfers", "Stock moved between godowns, including write-offs.", true),
      s("rmLevels", "rm-levels", "Raw-material levels", "Minimum and maximum per godown, and what is below it.", true, [
        v("reorderRm", "Below minimum"),
        v("rmLevels", "All levels"),
      ], { heading: "Levels" }),
      s("fgLevels", "fg-levels", "Finished-goods levels", "Minimum per SKU, and what is below it.", true, [
        v("reorderFg", "Below minimum"),
        v("fgLevels", "All levels"),
      ]),
    ],
  },
  {
    id: "sales",
    label: "Sales",
    icon: "receipt",
    screens: [
      s("orderHub", "order-hub", "Order Hub", "Every new order as a TO number, until Accounts approve it in Accounts › Order approvals.", true, [
        v("orderHub", "Waiting for Accounts"),
        v("hubCorrection", "Sent back"),
        v("hubDone", "Decided recently"),
      ], { step: 1 }),
      s("mrpCheck", "mrp-check", "MRP check", "Orders Accounts approved, checked against materials and capacity before production.", true, [
        v("mrpCheck", "Pending checks"),
        v("mrpScheduled", "Scheduled"),
        v("mrpHold", "On hold"),
      ], { step: 2 }),
      s("orders", "orders", "Orders", "From the order to the bill leaving the godown, one step per tab.", true, [
        v("verifyOrders", "Older orders to verify"),
        v("readyOrders", "Production"),
        v("toBill", "Ready to bill"),
        v("billRequested", "Bill requested"),
        v("invoiceCheck", "Invoice check"),
        v("labels", "Dispatch stickers"),
        v("orderDetails", "Billing & dispatch"),
        v("pendingOrders", "On hold"),
        v("batchCodes", "Batch codes"),
        v("orders", "All lines"),
        v("orderInbox", "WhatsApp inbox"),
      ], { step: 3 }),
      s("dispatch", "dispatch", "Dispatch desk", "Pick an order and scan every box onto it before the lorry leaves.", true, undefined, { step: 4 }),
      s("dispatchRegister", "dispatch-register", "Dispatch register", "Every order still to go out — who it is for, what is in it, what it weighs and who carries it.", true, undefined, { step: 5 }),
      s("toHold", "to-hold", "To Hold", "Every held TO and order, from every desk, and where releasing sends it.", true, undefined, { heading: "Tools" }),
    ],
  },
  {
    id: "trace",
    label: "Traceability",
    icon: "refresh",
    screens: [
      s("trace", "trace", "Traceability", "Where any box, lot, batch, order or bill came from and went.", true),
    ],
  },
  {
    id: "logistics",
    label: "Logistics",
    icon: "truck",
    screens: [
      /* The key and slug stay `transport` so every grant and bookmark holds;
         the screen is the whole logistics flow now (src/app/erp/transport). */
      s("transport", "transport", "Logistics", "From the factory gate to the party's door.", true, [
        v("transport", "Today"),
        v("toTransport", "To transporter"),
        v("pendingLr", "Documents desk"),
        v("trackLr", "On the road"),
        v("delivered", "Delivered"),
        v("lrMessages", "Customer messages"),
        v("ratings", "Ratings"),
        v("freight", "Transport expenses"),
        v("transporters", "Transporters"),
        v("allBills", "All bills"),
      ]),
    ],
  },
  {
    id: "requests",
    label: "Complaints & credit notes",
    icon: "chat",
    screens: [
      s("requests", "requests", "Complaints & credit notes", "Customer complaints and credit notes, shared with the CRM.", true, [
        v("requests", "All complaints"),
        v("issueCn", "Credit notes"),
        v("complaints", "Without a credit note"),
      ]),
    ],
  },
  {
    id: "returns",
    label: "Material returns",
    icon: "swap",
    screens: [
      s("vendorReturns", "vendor-returns", "Supplier returns", "Material sent back to a supplier, its debit note and the outward.", true, [
        v("vendorReturns", "Purchase returns"),
        v("debitNotes", "Debit notes"),
        v("returnOutwards", "Return outward"),
      ]),
      s("customerReturns", "customer-returns", "Customer returns", "Material a customer sends back, held in quarantine until QC decides.", true, [
        v("customerReturns", "Returns"),
        v("returnQc", "Quarantine & QC"),
        v("reworkOrders", "Rework"),
        v("wasteDisposals", "Waste disposal"),
      ]),
    ],
  },
  {
    id: "scrap",
    label: "Empty Drum & Scrap",
    icon: "can",
    screens: [
      s("drumWeight", "drum-weight", "New Empty Drum Weight", "Weigh empty drums and see how they compare with what the supplier declared.", true, [
        v("drumWeighEntry", "Empty Drum Weight Entry"),
        v("drumVariance", "Drum / Tare Variation"),
        v("drumWeights", "All Drums — Weight Entry History"),
      ]),
      s("emptyDrums", "empty-drums", "Empty Drum", "Mahek's own drums, the ones owed to suppliers, and every drum in one place.", true, [
        { key: "drumMahek", label: "Mahek Own Stock Empty Drum", alt: { key: "emptyDrums", label: "Drum by drum", back: "By GRN" }, more: [{ key: "drumAdjustments", label: "Count & corrections", back: "Stock" }] },
        { key: "drumPending", label: "Supplier Returnable Empty Drum", alt: { key: "drumReturns", label: "Return drums", back: "Supplier ledger" }, more: [{ key: "drumReturnable", label: "Drum by drum", back: "Supplier ledger" }] },
        v("drumReview", "Needs Review"),
        v("drumMaster", "All Drums — Master Inventory", { key: "drumRegister", label: "Drum by drum", back: "By GRN" }),
      ]),
      s("scrapSales", "scrap-sales", "Scrap Sale", "Sell scrap, collect what is owed and look back at every sale.", true, [
        { key: "scrapSales", label: "New Scrap Sale", alt: { key: "scrapBuyers", label: "Scrap buyers", back: "New sale" }, more: [{ key: "scrapStock", label: "Scrap stock", back: "New sale" }, { key: "scrapEntries", label: "Scrap entries", back: "New sale" }] },
        v("scrapReceivables", "Pending Payments", { key: "cashReceipts", label: "Receipts", back: "Pending payments" }),
        v("scrapHistory", "Sale History"),
      ]),
    ],
  },
  {
    id: "expenses",
    label: "Petty Cash",
    icon: "wallet",
    screens: [
      /* ONE module (`erp.expenses`, the grant it always was), four sub-modules, tabs under each. */
      s("expenses", "expenses", "Petty Cash", "Expenses, receipts, cash and bank — each transaction entered once.", true, [
        sv("Overview", "moneyOverview", "Today"),
        sv("Overview", "moneyReports", "Reports"),
        sv("Overview", "moneyAudit", "Audit trail"),
        sv("Expenses", "expenses", "Paid"),
        sv("Expenses", "pettyExpenses", "Production petty cash"),
        sv("Expenses", "advances", "Advances"),
        sv("Expenses", "moneyReview", "Needs approval"),
        sv("Expenses", "expensesCancelled", "Cancelled"),
        sv("Expenses", "moneyTxns", "All"),
        sv("Receipts", "moneyReceipts", "All"),
        sv("Receipts", "receiptsBank", "Bank"),
        sv("Receipts", "receiptsCash", "Cash"),
        sv("Receipts", "receiptsUnmatched", "Not matched to bank"),
        sv("Cash & Bank", "cashPeople", "Cash with people"),
        sv("Cash & Bank", "moneyTransfers", "Transfers"),
        /* Petty Cash statements: OUR record of each account. Drawn as one tab
           with the accounts inside it; the BANK's record is Accounts → Bank
           statement management, where its PDFs are read and reconciled. */
        sv("Cash & Bank", "stmtKotak", "Kotak Bank"),
        sv("Cash & Bank", "stmtIcici", "ICICI Bank"),
        sv("Cash & Bank", "stmtCash", "Cash in Hand"),
        sv("Cash & Bank", "stmtPetty", "Petty Cash"),
        sv("Cash & Bank", "moneyAccounts", "Accounts"),
        sv("Cash & Bank", "legacyPetty", "Old records"),
      ]),
    ],
  },
  {
    id: "help",
    label: "Help videos",
    icon: "play",
    screens: [s("videos", "videos", "Help videos", "Short walkthroughs, newest first.", true)],
  },
  {
    id: "myTasks",
    label: "My tasks",
    icon: "check",
    screens: [s("myTasks", "my-tasks", "My tasks", "Your MahekOne tasks that belong to the ERP — given to you, raised by the app, or added by you.", true)],
  },
  {
    id: "myExpenses",
    label: "My expenses",
    icon: "wallet",
    screens: [s("myExpenses", "my-expenses", "My expenses", "What you spent for the company. Petty cash is its own screen.", true)],
  },
  {
    id: "feedback",
    label: "Feedback",
    icon: "chat",
    screens: [s("feedback", "feedback", "Feedback", "What you sent in from any app with the Feedback button, and the replies.", true)],
  },
  {
    id: "settings",
    label: "Settings",
    icon: "gear",
    screens: [s("settings", "settings", "Settings", "Your working location and what your account can do.", true)],
  },
];

export const ERP_SCREENS: ErpScreen[] = ERP_GROUPS.flatMap((g) => g.screens);

/** The screen a module key is drawn on — its own, or the one it is a tab of. */
export function erpScreen(key: string): ErpScreen | undefined {
  return erpPlace(key)?.screen;
}

export function erpScreenBySlug(slug: string): ErpScreen | undefined {
  return ERP_SCREENS.find((x) => x.slug === slug);
}

export function erpHref(screen: ErpScreen): string {
  return screen.slug ? `/erp/${screen.slug}` : "/erp";
}

/**
 * Where a module key is drawn: a screen of its own, or a tab (or a tab's
 * toggle) of one. Every link to a list goes through this, so a dashboard tile
 * or an alert naming `pendingLr` lands on the Transport screen's Pending LR
 * tab rather than on a page that no longer exists.
 */
export function erpPlace(key: string): { screen: ErpScreen; view: string | null } | undefined {
  const own = ERP_SCREENS.find((x) => x.key === key);
  if (own) return { screen: own, view: own.views?.some((x) => x.key === key) && own.views[0].key !== key ? key : null };
  for (const screen of ERP_SCREENS)
    for (const view of screen.views ?? [])
      if (view.key === key || altsOf(view).some((a) => a.key === key)) return { screen, view: key === screen.views![0].key ? null : key };
  return undefined;
}

/** A link to a list by its module key, with any query it should open with. */
export function erpLink(key: string, query: Record<string, string | null | undefined> = {}): string {
  const place = erpPlace(key);
  if (!place) return "/erp";
  const q = new URLSearchParams();
  if (place.view) q.set("view", place.view);
  for (const [k, val] of Object.entries(query)) if (val) q.set(k, val);
  const qs = q.toString();
  return qs ? `${erpHref(place.screen)}?${qs}` : erpHref(place.screen);
}

/** The label a list goes by, whether it is a screen or a tab of one. */
export function erpListLabel(key: string): string {
  const place = erpPlace(key);
  if (!place) return key;
  if (!place.view) return place.screen.label;
  const view = place.screen.views?.find((x) => x.key === place.view || altsOf(x).some((a) => a.key === place.view));
  return view ? `${place.screen.label} · ${view.label}` : place.screen.label;
}

/** Every module key a screen's holder may use: its own and its tabs'. */
export function erpKeysOf(screen: ErpScreen): string[] {
  /* A screen's own key is usually one of its tabs too (Transport's "All
     bills" is `transport`); listed twice, a badge would count it twice. */
  return [...new Set([screen.key, ...(screen.views ?? []).flatMap((x) => [x.key, ...altsOf(x).map((a) => a.key)])])];
}

export function erpGroupOf(key: string): ErpGroup | undefined {
  return ERP_GROUPS.find((g) => g.screens.some((x) => x.key === key));
}

/**
 * Whether a list key is drawn in the Purchase group — its own screen or a tab
 * of one. The shared list draws Purchase's sub-tabs as a segmented control and
 * its rows' actions as a primary button and a ⋯ menu in blocks; every other
 * screen keeps its own look.
 */
export function isPurchaseScreen(key: string): boolean {
  return erpGroupOf(erpScreen(key)?.key ?? key)?.id === "purchase";
}

/**
 * Whether a list key is drawn in the ERP's Nov 2026 layout — every ERP screen
 * now, Purchase first and the rest after it: tabs and sub-tabs as a segmented
 * control, a row's actions as its next-step button and a ⋯ menu in blocks (no
 * pencil), and the record as one view (facts down the left, the flow, the Next
 * step card, the history). Keyed here, never per screen.
 */
export function isFlowLayout(key: string): boolean {
  return !!erpGroupOf(erpScreen(key)?.key ?? key);
}

/**
 * The screens every ERP user reaches whatever they were narrowed to: the
 * dashboard (it only shows tiles for screens they hold) and their own
 * settings. Withholding either would leave somebody an app with no front door.
 */
export const ERP_ALWAYS_OPEN = new Set(["dashboard", "settings", "myTasks", "myExpenses", "feedback"]);

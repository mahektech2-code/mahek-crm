/* ---------------------------------------------------------------------------
 * THE NOTIFICATION CATALOGUE — pure and client-safe.
 *
 * Every kind of notification MahekOne sends is an EVENT in this catalogue, and
 * nothing is sent that is not one (`notify-event-guard.test.ts` fails the build
 * on a `notifyUsers` or an `insert(notifications)` anywhere else). An event says
 * what happened and offers SLOTS: the people the record itself names — the
 * person who took the order, the assignee, the customer's sales manager. Code
 * fills each slot from the record; the Admin Console decides which slots are
 * told, and may add people the record does not name (platform admins, an app's
 * managers, a named person, somebody's manager).
 *
 * Until somebody changes it on the console, every event tells exactly whom it
 * told before the catalogue existed: each slot is on unless it says `off`.
 * ------------------------------------------------------------------------- */

/** Where the event is listed on the console. */
export type NotificationArea =
  | "orders"
  | "erp"
  | "customers"
  | "leads"
  | "field"
  | "sales"
  | "prices"
  | "hrms"
  | "tasks"
  | "hire"
  | "locker"
  | "studio"
  | "website"
  | "platform";

export const AREA_LABELS: Record<NotificationArea, string> = {
  orders: "Orders & Accounts",
  erp: "ERP",
  customers: "CRM · customers & calls",
  leads: "CRM · leads",
  field: "Field (handset)",
  sales: "Sales Dashboard",
  prices: "Price lists",
  hrms: "HRMS",
  tasks: "Tasks & meetings",
  hire: "Hire & training",
  locker: "Locker",
  studio: "Studio & WhatsApp",
  website: "Website",
  platform: "Platform & feedback",
};

export const AREA_ORDER: readonly NotificationArea[] = [
  "orders",
  "erp",
  "customers",
  "leads",
  "field",
  "sales",
  "prices",
  "hrms",
  "tasks",
  "hire",
  "locker",
  "studio",
  "website",
  "platform",
];

export type SlotDef = {
  /** Stable key, used by the code that fills it and by stored rules. Never rename one. */
  readonly key: string;
  /** What the console calls it: "Who took the order". */
  readonly label: string;
  /**
   * Cannot be switched off: the person the decision is ABOUT. Turning these
   * off would hide a decision from the person it was made on.
   */
  readonly locked?: boolean;
  /** Offered on the console but not told until somebody switches it on. */
  readonly off?: boolean;
};

export type NotificationEventDef = {
  /** `area.thing.happened`. Stored in rules: never rename one. */
  readonly key: string;
  readonly area: NotificationArea;
  readonly label: string;
  /** When it fires, in a sentence. */
  readonly description: string;
  readonly slots: readonly SlotDef[];
};

export type AccessLevel = "associate" | "manager" | "admin";

/** People a rule adds on top of the slots. */
export type ExtraAudience =
  /** Whoever holds the Admin Console at admin level. */
  | { readonly kind: "admins" }
  /** Whoever holds an app at this level or above. */
  | { readonly kind: "app"; readonly app: string; readonly minLevel: AccessLevel }
  /** One named person. */
  | { readonly kind: "user"; readonly userId: string }
  /** The org-chart manager of whoever is in a slot ("actor": of whoever did it). */
  | { readonly kind: "managerOf"; readonly slot: string };

/** What the console stored for one event. Absent: the catalogue's defaults. */
export type StoredRule = {
  /** Slot key → told. A slot not named keeps its default. */
  readonly slots: Readonly<Record<string, boolean>>;
  readonly extras: readonly ExtraAudience[];
};

export const LEVEL_RANK: Record<AccessLevel, number> = { associate: 0, manager: 1, admin: 2 };

export const LEVEL_LABELS: Record<AccessLevel, string> = {
  associate: "Everyone with the app",
  manager: "Managers and admins",
  admin: "Admins of the app",
};

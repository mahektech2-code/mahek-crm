/* ---------------------------------------------------------------------------
 * Customer status — the one place the SET of statuses and what each CLOSES is
 * written (requirements 13 and 13.6).
 *
 *   active, inactive      calculated by the system from buying behaviour; nobody
 *                         types them (recomputeInactivity).
 *   deactivated           a deliberate suspension, reopenable (Admin / Accounts).
 *   lost                  the relationship was lost: requested by a Salesman,
 *                         approved by the team's Sales Manager or an Admin.
 *   dead                  permanent closure: requested by a Manager, approved by
 *                         an Admin only. Never reactivated.
 *
 * Automatic calculation may only move active <-> inactive. It never writes, and
 * never reads past, one of the three CLOSED statuses.
 *
 * Pure and client-safe.
 * ------------------------------------------------------------------------- */

export const CUSTOMER_STATUSES = ["active", "inactive", "deactivated", "lost", "dead"] as const;
export type CustomerStatusValue = (typeof CUSTOMER_STATUSES)[number];

/** Decided by a person; the automatic calculation never overrides these. */
export const CLOSED_STATUSES = ["deactivated", "lost", "dead"] as const;

/** Calculated by the system only; nobody sets these by hand. */
export const AUTOMATIC_STATUSES = ["active", "inactive"] as const;

/** No new order / direct business is taken (Dead is permanent; Deactivated is suspended). */
export const NEW_ORDER_BLOCKED_STATUSES = ["deactivated", "dead"] as const;

export const STATUS_WORDS: Record<CustomerStatusValue, string> = {
  active: "Active",
  inactive: "Inactive",
  deactivated: "Deactivated",
  lost: "Lost",
  dead: "Dead",
};

export function isClosedStatus(status: string | null | undefined): boolean {
  return (CLOSED_STATUSES as readonly string[]).includes(status ?? "");
}

export function blocksNewOrders(status: string | null | undefined): boolean {
  return (NEW_ORDER_BLOCKED_STATUSES as readonly string[]).includes(status ?? "");
}

/** For raw SQL: `not in` list text. Kept as one string so the three never drift. */
export const CLOSED_STATUS_SQL_LIST = "('deactivated','lost','dead')";
export const NEW_ORDER_BLOCKED_SQL_LIST = "('deactivated','dead')";

/** The sentence a refused new order carries (web, ERP and the handset's rejection). */
export const DEAD_NO_NEW_ORDERS =
  "is marked Dead - a permanent business closure - so no new order can be taken. Payments and visits continue.";

/* ---------------------------------------------------------------------------
 * THE SIX WORDS A CUSTOMER STATUS IS DRAWN IN (requirement 13), one list, one
 * order and one tone map for every screen and the handset.
 *
 * `At Risk` is a DISPLAY status: it is never stored in `customers.status` (the
 * enum keeps active / inactive / deactivated / lost / dead, which the Call Log,
 * the inactive watch and every closed-status rule read). It is a derived word
 * kept in the cache column `customers.status_word`, written by the one
 * resolver (`engines/customer-status.ts`) and read by every surface. A stored
 * `active` row can therefore read "At Risk" without any queue behaviour moving.
 *
 * Legacy words map without changing meaning: Dormant -> Inactive, Closed ->
 * Deactivated. "New" (never ordered) is not a status, and "Slow payer" is a
 * flag drawn beside the status, never instead of it.
 * ------------------------------------------------------------------------- */

export const DISPLAY_STATUSES = ["Active", "At Risk", "Inactive", "Lost", "Deactivated", "Dead"] as const;
export type DisplayStatus = (typeof DISPLAY_STATUSES)[number];

export type StatusTone = "success" | "warn" | "muted" | "danger";

/** Deactivated, Lost and Dead are never green. */
export const STATUS_TONE: Record<DisplayStatus, StatusTone> = {
  Active: "success",
  "At Risk": "warn",
  Inactive: "muted",
  Lost: "danger",
  Deactivated: "danger",
  Dead: "danger",
};

export function statusTone(word: string | null | undefined): StatusTone {
  return STATUS_TONE[word as DisplayStatus] ?? "success";
}

/** Old spellings -> the approved word. Unknown input is returned as null, never guessed. */
const LEGACY: Record<string, DisplayStatus> = {
  active: "Active",
  "at risk": "At Risk",
  "at-risk": "At Risk",
  inactive: "Inactive",
  dormant: "Inactive",
  lost: "Lost",
  deactivated: "Deactivated",
  closed: "Deactivated",
  dead: "Dead",
};

export function toDisplayStatus(word: string | null | undefined): DisplayStatus | null {
  return LEGACY[String(word ?? "").trim().toLowerCase()] ?? null;
}

/** The three closed statuses win over any calculated word. */
export function closedDisplayStatus(status: string | null | undefined): DisplayStatus | null {
  if (status === "deactivated") return "Deactivated";
  if (status === "lost") return "Lost";
  if (status === "dead") return "Dead";
  return null;
}

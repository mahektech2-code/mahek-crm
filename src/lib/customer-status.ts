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

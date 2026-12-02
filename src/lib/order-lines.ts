/* ---------------------------------------------------------------------------
 * WHAT WAS ON AN ORDER, in words. Pure and client-safe; the reading is
 * `services/order-lines-service.ts`.
 *
 * Every product is named whole, one to a line: no shortening and no "+N more".
 * Nothing is filled in that nobody recorded, and nothing that was only asked
 * for is ever shown as though it were on a confirmed order.
 * ------------------------------------------------------------------------- */

export type OrderItem = { product: string; cans: number | null };

/**
 * What a screen draws for one order: either a `note` alone, or the products,
 * under a `heading` where they are not the confirmed contents of the order.
 */
export type OrderProducts = { note: string | null; heading: string | null; items: OrderItem[] };

export const PRODUCTS_NOT_RECORDED = "Products not recorded";
export const ORDER_CANCELLED = "Order cancelled — no active products";
export const NO_ACTIVE_PRODUCTS = "No active products";
export const REQUESTED_AWAITING = "Requested — awaiting approval";
export const REQUESTED_DECLINED = "Requested — declined";
export const FINAL_LINES_MISSING = "Requested products — final lines not recorded";

const note = (text: string): OrderProducts => ({ note: text, heading: null, items: [] });

export const NOTHING_RECORDED: OrderProducts = note(PRODUCTS_NOT_RECORDED);

/**
 * THE ONE RULE for what an order's products may be shown as.
 *
 * `own` is `null` where the order records no list at all, and `[]` where it
 * records an empty one — on an ERP order that is the ERP saying nothing is
 * live, never a gap to be filled from what was first asked for.
 */
export function orderProducts(o: {
  /** `orders.status`. */
  status: string;
  /** Written by the ERP's order book: `source = 'erp'` or an `ERP-` reference. */
  erpBook: boolean;
  /** Went through the Order Hub as a temporary order. */
  hasIntake: boolean;
  own: OrderItem[] | null;
  to: OrderItem[] | null;
  call: OrderItem[] | null;
}): OrderProducts {
  if (o.status === "cancelled") return note(ORDER_CANCELLED);
  if (o.erpBook && o.own && !o.own.length) return note(NO_ACTIVE_PRODUCTS);

  const items = o.own?.length ? o.own : o.to?.length ? o.to : o.call?.length ? o.call : null;
  if (!items) return NOTHING_RECORDED;

  const heading =
    o.status === "pending_approval"
      ? REQUESTED_AWAITING
      : o.status === "declined"
        ? REQUESTED_DECLINED
        : /* Approved or later. An ERP order's contents are its own final lines;
             a phone order the ERP never took was approved as the call saved it. */
          !o.own?.length && (o.erpBook || o.hasIntake)
          ? FINAL_LINES_MISSING
          : null;
  return { note: null, heading, items };
}

export function orderItemLabel(item: OrderItem): string {
  const product = item.product.trim() || "Product name not recorded";
  /* The sheet writes 0 where the cell was blank, which is not "none ordered". */
  if (item.cans == null || item.cans === 0) return `${product} — quantity not recorded`;
  return `${product} × ${item.cans} can${item.cans === 1 ? "" : "s"}`;
}

const STATUS_LABEL: Record<string, string> = {
  captured: "Captured",
  pending_approval: "Pending approval",
  declined: "Declined",
  confirmed: "Confirmed",
  dispatched: "Dispatched",
  in_transit: "In transit",
  delivered: "Delivered",
  cancelled: "Cancelled",
};

/** An `orders.status` as a person reads it — never the stored code. */
export function orderStatusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status.replace(/_/g, " ");
}

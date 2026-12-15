/**
 * What each order and delivery WhatsApp is, in words — pure, client-safe.
 * One list, so Logistics → Customer messages and the WhatsApp chats name the
 * same message the same way. Keys are `erp_transport_messages.kind`.
 */
export const CUSTOMER_MESSAGE_KIND: Record<string, string> = {
  lr: "LR shared",
  stage: "Status update",
  issue: "Problem",
  delivered: "Delivered",
  /* Order tracking (0292): written before a consignment exists, or about the order rather than the lorry. */
  confirmed: "Order confirmed",
  invoice: "Invoice available",
  dispatched: "Dispatched",
  hold: "On hold / delayed",
  resolved: "Hold resolved",
};

/** "Order confirmed · Order 1234" — or "LR shared · Orders 12, 15" for a lorry carrying several. */
export function customerMessageTitle(kind: string, orders: string | null): string {
  const what = CUSTOMER_MESSAGE_KIND[kind] ?? "Order update";
  return orders ? `${what} · ${orders.includes(",") ? "Orders" : "Order"} ${orders}` : what;
}

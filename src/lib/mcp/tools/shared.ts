import { money } from "@/lib/format";
import type { AppId } from "@/lib/apps";
import type { OrderRow } from "@/lib/services/order-journey-service";

/* The two apps whose shells read the customer book — `opensTheBook`'s answer. */
export const BOOK_APPS: readonly AppId[] = ["crm", "accounts"];

/** A stored date (string, Date or null) as YYYY-MM-DD, or null. */
export function plainDate(v: unknown): string | null {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

/** One order as the assistant reads it. */
export function orderView(o: OrderRow) {
  return {
    id: o.id,
    title: o.journey.title,
    customer: o.customerName,
    where: o.journey.status,
    reason: o.journey.reason,
    taken_by: o.takenBy,
    taken_at: o.takenAt,
    approved_at: o.approvedAt,
    declined_because: o.declineReason,
    value: o.totalPaise ? money(o.totalPaise) : null,
    products: o.lines.map((l) => `${l.product}${l.cans != null ? ` × ${l.cans}` : ""}`),
    source: o.source,
  };
}

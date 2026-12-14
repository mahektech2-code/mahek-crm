import { calendarDate } from "@/lib/business-date";
import { money } from "@/lib/format";
import type { AppId } from "@/lib/apps";
import type { OrderRow } from "@/lib/services/order-journey-service";

/* The two apps whose shells read the customer book — `opensTheBook`'s answer. */
export const BOOK_APPS: readonly AppId[] = ["crm", "accounts"];

/**
 * A stored date (string, Date or null) as YYYY-MM-DD in the business's own
 * zone, or null. A plain date column stays as it is; an instant is read in
 * India — sliced from its ISO form, a 1am call lands on the day before.
 */
export function plainDate(v: unknown): string | null {
  if (v == null) return null;
  if (v instanceof Date) return calendarDate(v);
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : calendarDate(d);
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

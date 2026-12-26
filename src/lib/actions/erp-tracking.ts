"use server";

import { revalidatePath } from "next/cache";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { erpTransportMessages } from "@/db/schema";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { ErpNotPermitted, requireErpForm, requireErpTickWrite, requireErpWrite } from "@/lib/erp/access";
import { isErpManager } from "@/lib/erp/screens/common";

/* ---------------------------------------------------------------------------
 * The order record's Customer tracking tab. Reading it needs the Orders screen
 * (a preview may read); its writes need the screen too — a server action is a
 * URL — and regenerating a link needs an ERP manager, because it cuts off a
 * link the customer may be using.
 * ------------------------------------------------------------------------- */

function refused(e: unknown): Result<never> {
  if (e instanceof ErpNotPermitted) return err(e.message, "not_permitted");
  return fromThrown(e);
}

const orderNo = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);

export async function erpOrderTrackingPanel(no: number) {
  try {
    await requireErpForm("orders");
    const n = orderNo(no);
    if (!n) return err("That is not an order number.", "validation");
    const { trackingPanel } = await import("@/lib/erp/order-tracking");
    const { listRatings } = await import("@/lib/erp/order-rating");
    const [panel, ratings] = await Promise.all([trackingPanel(n), listRatings({ orderNo: n })]);
    return ok({ ...panel, ratingGiven: ratings[0] ?? null });
  } catch (e) {
    return refused(e);
  }
}

export async function erpRegenerateTrackingLink(no: number) {
  try {
    const ctx = await requireErpTickWrite("orders", "edit");
    if (!isErpManager(ctx)) return err("An ERP manager makes a new tracking link — the old one stops working for the customer.", "not_permitted");
    const n = orderNo(no);
    if (!n) return err("That is not an order number.", "validation");
    const { regenerateTracking } = await import("@/lib/erp/order-tracking");
    const res = await regenerateTracking(ctx, n);
    revalidatePath("/erp", "layout");
    return res;
  } catch (e) {
    return refused(e);
  }
}

/** A tracking message somebody sent from their own WhatsApp, or decided not to send. Only a message about an order. */
export async function erpTrackingMessage(messageId: string, act: "sent" | "skip") {
  try {
    const ctx = await requireErpWrite("orders");
    const [m] = await db.select({ orderNo: erpTransportMessages.orderNo }).from(erpTransportMessages).where(eq(erpTransportMessages.id, String(messageId)));
    if (!m?.orderNo) return err("That message is not an order tracking message; it is sent from Logistics.", "not_found");
    const L = await import("@/lib/erp/logistics");
    const res = act === "sent" ? await L.markMessageSent(ctx, String(messageId)) : await L.skipMessage(ctx, String(messageId));
    revalidatePath("/erp", "layout");
    return res;
  } catch (e) {
    return refused(e);
  }
}

/** A low rating raised as a complaint, from the order's tab (Orders) or the Ratings list (Logistics). */
export async function erpRaiseRatingComplaint(ratingId: string) {
  try {
    const ctx = await requireErpWrite("orders").catch(() => requireErpWrite("transport"));
    const { raiseRatingComplaint } = await import("@/lib/erp/order-rating");
    const res = await raiseRatingComplaint(ctx, String(ratingId));
    revalidatePath("/erp", "layout");
    return res;
  } catch (e) {
    return refused(e);
  }
}

/** The order record's Invoice tab: needs the Orders screen, like the file itself. */
export async function erpInvoicePanel(no: number) {
  try {
    await requireErpForm("orders");
    const n = orderNo(no);
    if (!n) return err("That is not an order number.", "validation");
    const { invoicePanel } = await import("@/lib/erp/invoice-panel");
    return ok(await invoicePanel(n));
  } catch (e) {
    return refused(e);
  }
}

/** The Print invoices pop-up: the orders behind a selection of order lines, and which have a PDF. */
/** The ticked order lines as the invoice to make in Tally. Reads only, so a preview may open it. */
export async function erpBillingView(screen: string, lineIds: unknown) {
  try {
    const ctx = await requireErpForm(screen);
    const ids = Array.isArray(lineIds) ? [...new Set(lineIds.filter((x): x is string => typeof x === "string"))] : [];
    if (!ids.length) return err("Nothing selected.", "validation");
    const { billingViewFor, BILLING_VIEW_MAX_LINES } = await import("@/lib/erp/billing-view-read");
    if (ids.length > BILLING_VIEW_MAX_LINES) return err(`That is ${ids.length} lines. Tick ${BILLING_VIEW_MAX_LINES} or fewer to see them as invoices.`, "validation");
    return ok(await billingViewFor(ctx, ids));
  } catch (e) {
    return refused(e);
  }
}

export async function erpInvoicePrintList(lineIds: unknown) {
  try {
    await requireErpForm("orders");
    const ids = Array.isArray(lineIds) ? lineIds.filter((x): x is string => typeof x === "string").slice(0, 2000) : [];
    if (!ids.length) return err("Nothing selected.", "validation");
    const { invoicePrintList } = await import("@/lib/erp/invoice-panel");
    return ok(await invoicePrintList(ids));
  } catch (e) {
    return refused(e);
  }
}

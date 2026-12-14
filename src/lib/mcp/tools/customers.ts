import "server-only";
import { z } from "zod";
import { assertCustomerInScope } from "@/lib/access-control";
import { money } from "@/lib/format";
import { customerTimeline, getCustomer } from "@/lib/queries";
import { listCustomerContacts } from "@/lib/services/customer-contact-service";
import { customerRecordDetail } from "@/lib/services/customer-record-service";
import { customerStatement } from "@/lib/services/customer-statement-service";
import { customerOrderThreads, journeysForOrders } from "@/lib/services/order-journey-service";
import { getFollowUpDetail, outstandingPage } from "@/lib/services/payment-service";
import { crmSearch } from "@/lib/services/app-search-service";
import { db } from "@/db";
import { orders } from "@/db/schema";
import { eq } from "drizzle-orm";
import { ToolError, capped, defineTool, entityId, isoDate } from "../tool";
import { BOOK_APPS, orderView, plainDate } from "./shared";

/* ---------------------------------------------------------------------------
 * Reading the customer book: find, open, statement, dues, orders.
 *
 * Every read here asks scope the way the screen it mirrors does — several of
 * the underlying reads check nothing themselves (the record page checks
 * before it calls them), so `inScope` is called first, and a customer the
 * person may not see answers exactly like one that does not exist.
 * ------------------------------------------------------------------------- */

/** The customer, or the same "not found" whether it is missing or out of scope. */
export async function inScope(customerId: string) {
  const c = await getCustomer(customerId);
  if (!c) throw new ToolError("No customer with that id in your book.");
  try {
    await assertCustomerInScope(c);
  } catch {
    throw new ToolError("No customer with that id in your book.");
  }
  return c;
}

/** The id a search hit opens, out of its link. */
function idFromHit(href: string | undefined, quick: string | undefined): string | null {
  if (quick) return quick;
  const m = /\/(?:customers|leads)\/([^/?#]+)/.exec(href ?? "");
  return m ? decodeURIComponent(m[1]) : null;
}

export const findCustomers = defineTool({
  name: "find_customers",
  title: "Find customers",
  description:
    "Search the person's own book (or their team's, for a manager) for customers and leads by name, contact person, company, GSTIN or phone (4+ digits). Returns up to 7 matches with the id other tools take. Use before any customer tool.",
  apps: BOOK_APPS,
  modules: { crm: ["crm.customers", "crm.call-log", "crm.outstanding", "crm.dashboard"], accounts: ["accounts.customers", "accounts.record", "accounts.outstanding", "accounts.approvals"] },
  write: false,
  input: z.object({ query: z.string().trim().min(2).max(100).describe("A name, phone number or GSTIN.") }),
  async run({ query }, ctx) {
    const hits = (await crmSearch(ctx.userId, query))
      .filter((h) => ["Customer", "Lead", "Third party"].includes(h.kind))
      .map((h) => ({ id: idFromHit(h.href, h.quick), kind: h.kind, name: h.name, details: h.meta }))
      .filter((h) => h.id);
    return {
      summary: hits.length ? `${hits.length} match${hits.length === 1 ? "" : "es"} for "${query}".` : `Nothing in this person's book matches "${query}".`,
      data: { matches: hits },
    };
  },
});

export const getCustomerTool = defineTool({
  name: "get_customer",
  title: "Customer details",
  description:
    "One customer's record: who looks after them, contacts, what they owe and how overdue, the follow-up stage, recent calls and other history, and their latest orders. Takes the id from find_customers.",
  apps: BOOK_APPS,
  modules: { crm: ["crm.customers", "crm.call-log"], accounts: ["accounts.customers", "accounts.record"] },
  write: false,
  input: z.object({ customer_id: entityId }),
  async run({ customer_id }, ctx) {
    const c = await inScope(customer_id);
    const [detail, followUp, contacts, timeline, ordersList] = await Promise.all([
      customerRecordDetail(customer_id, ctx.today),
      getFollowUpDetail(customer_id).catch(() => null),
      listCustomerContacts(customer_id),
      customerTimeline(customer_id, { limit: 12 }),
      customerOrderThreads(customer_id, 8),
    ]);
    return {
      summary: `${c.name}${c.city ? `, ${c.city}` : ""} — owes ${money(c.outstanding)}.`,
      data: {
        id: c.id,
        name: c.name,
        kind: c.kind,
        code: c.customerCode,
        company: c.companyName,
        contact_person: c.contactPerson,
        phone: c.phone,
        whatsapp: c.whatsappPhone,
        email: c.email,
        city: c.city,
        place: c.place,
        address: c.address,
        gstin: c.gstin,
        status: c.status,
        grade: c.grade,
        customer_type: c.customerType,
        credit_days: c.creditDays ?? c.creditTermDays,
        credit_limit: c.creditLimitPaise != null ? money(c.creditLimitPaise) : null,
        do_not_contact: c.doNotContact,
        slow_payer: c.slowPayer,
        looked_after_by: {
          telecaller: c.ownerName,
          salesperson: c.salesAmName,
          sales_manager: c.salesManagerName,
          back_office: c.backOfficeAmName,
          relationship_owner: c.relationshipOwnerName,
        },
        outstanding: money(c.outstanding),
        last_order: plainDate(c.lastOrderDate),
        last_order_value: c.lastOrderValue != null ? money(c.lastOrderValue) : null,
        buying_cycle_days: c.cycleDays,
        last_contact: plainDate(c.lastContactDate),
        next_step: c.nextStep,
        follow_up: followUp
          ? {
              stage: followUp.state?.stage ?? null,
              days_overdue: followUp.state?.daysOverdue ?? null,
              total_overdue: followUp.state?.totalOverdue != null ? money(followUp.state.totalOverdue) : null,
            }
          : null,
        contacts: contacts.map((x) => ({ id: x.id, name: x.name, role: x.role, phone: x.phone, email: x.email })),
        counts: detail.counts,
        history: timeline.entries.map((e) => ({ kind: e.kind, at: e.at instanceof Date ? e.at.toISOString() : String(e.at), by: e.actor, what: e.content, more: e.meta ?? null })),
        orders: ordersList.map(orderView),
      },
    };
  },
});

export const customerStatementTool = defineTool({
  name: "customer_statement",
  title: "Customer statement",
  description:
    "A customer's account statement — bills, payments, opening and closing balance — for a financial year (\"26-27\"), a calendar year (\"2026\"), \"all\", or a from/to date range. Defaults to the current financial year.",
  apps: BOOK_APPS,
  modules: { crm: ["crm.outstanding", "crm.bills", "crm.payments"], accounts: ["accounts.ledger", "accounts.record", "accounts.outstanding"] },
  write: false,
  input: z.object({
    customer_id: entityId,
    year: z.string().regex(/^(\d{2}-\d{2}|\d{4}|all)$/).optional().describe('"26-27", "2026" or "all".'),
    from: isoDate.optional(),
    to: isoDate.optional(),
  }),
  async run({ customer_id, year, from, to }, ctx) {
    const c = await inScope(customer_id);
    const s = await customerStatement(customer_id, { year, from, to });
    if (!s.ledger) throw new ToolError("No statement for that customer.");
    const l = s.ledger;
    const lines = capped(l.entries, ctx.maxRows);
    return {
      summary: `${c.name}: opening ${money(l.openingBalance)}, closing ${money(l.closingBalance)}${lines.truncated ? ` (first ${lines.rows.length} of ${lines.total} lines)` : ""}.`,
      data: {
        customer: c.name,
        opening_balance: money(l.openingBalance),
        closing_balance: money(l.closingBalance),
        billed: money(l.totals.billed),
        received: money(l.totals.received),
        outstanding: money(l.totals.outstanding),
        on_account: money(l.totals.onAccount),
        entries: lines.rows.map((e) => ({
          date: e.at,
          kind: e.kind,
          ref: e.ref,
          detail: e.detail,
          debit: e.debit ? money(e.debit) : null,
          credit: e.credit ? money(e.credit) : null,
          status: e.status,
          paid: e.paid ? money(e.paid) : null,
          claimed_unconfirmed: e.claimed ? money(e.claimed) : null,
        })),
        truncated: lines.truncated,
      },
    };
  },
});

export const outstandingTool = defineTool({
  name: "outstanding",
  title: "Who owes what",
  description:
    "Customers in the person's book with money outstanding: what each owes, open bills and how overdue the oldest is. Sort by amount owed (default) or oldest dues first. Optional name filter.",
  apps: BOOK_APPS,
  modules: { crm: ["crm.outstanding"], accounts: ["accounts.outstanding"] },
  write: false,
  input: z.object({
    query: z.string().trim().max(100).optional(),
    overdue_only: z.boolean().optional(),
    sort: z.enum(["owed", "oldest", "name"]).optional(),
    page: z.number().int().min(1).max(500).optional(),
  }),
  async run(input, ctx) {
    const p = await outstandingPage({ query: input.query, overdueOnly: input.overdue_only, sort: input.sort, page: input.page, perPage: Math.min(ctx.maxRows, 100) });
    const rows = p.rows.map((r) => ({
      customer_id: r.customerId,
      customer: r.customerName,
      outstanding: money(r.outstanding),
      open_bills: r.openBills,
      oldest_overdue_days: r.oldestOverdueDays,
      disputed_bills: r.disputedBills,
    }));
    const pages = Math.max(1, Math.ceil(p.total / p.perPage));
    return {
      summary: `${p.total} customer${p.total === 1 ? "" : "s"} owing ${money(p.totals.outstanding)} in all${input.overdue_only ? " (overdue only)" : ""}; page ${p.page} of ${pages}.`,
      data: { customers: rows, page: p.page, pages, total: p.total, total_outstanding: money(p.totals.outstanding), overdue_customers: p.totals.overdueCustomers },
    };
  },
});

export const customerOrders = defineTool({
  name: "customer_orders",
  title: "A customer's orders",
  description: "A customer's recent orders, newest first, each with its products, value and where it is (pending approval, confirmed, dispatched…).",
  apps: BOOK_APPS,
  modules: { crm: ["crm.my-orders", "crm.customers", "crm.call-log"], accounts: ["accounts.approvals", "accounts.record", "accounts.customers"] },
  write: false,
  input: z.object({ customer_id: entityId, limit: z.number().int().min(1).max(50).optional() }),
  async run({ customer_id, limit }) {
    const c = await inScope(customer_id);
    const rows = await customerOrderThreads(customer_id, limit ?? 15);
    return { summary: `${rows.length} recent order${rows.length === 1 ? "" : "s"} for ${c.name}.`, data: { orders: rows.map(orderView) } };
  },
});

export const orderStatus = defineTool({
  name: "order_status",
  title: "Where an order is",
  description: "One order's status and journey — approved, held, sent back, dispatched — by the id customer_orders returns.",
  apps: BOOK_APPS,
  modules: { crm: ["crm.my-orders", "crm.customers", "crm.call-log"], accounts: ["accounts.approvals", "accounts.record", "accounts.customers"] },
  write: false,
  input: z.object({ order_id: entityId }),
  async run({ order_id }) {
    const [o] = await db.select({ customerId: orders.customerId }).from(orders).where(eq(orders.id, order_id)).limit(1);
    if (!o) throw new ToolError("No order with that id.");
    await inScope(o.customerId);
    const row = (await journeysForOrders([order_id])).get(order_id);
    if (!row) throw new ToolError("No order with that id.");
    const v = orderView(row);
    return { summary: `${v.title}: ${v.where}.`, data: v };
  },
});

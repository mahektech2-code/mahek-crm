import "server-only";
import { z } from "zod";
import { APPS } from "@/lib/apps";
import { checkCapability, levelInApp, resolveScope } from "@/lib/access-control";
import { periodRange, type DashboardPeriod } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import { docsIndex, firstTabOf, pageTitleOf } from "@/lib/docs-ask/corpus";
import { excerpt, hrefOf, searchDocs } from "@/lib/docs-ask/retrieve";
import { money } from "@/lib/format";
import { appOrigin } from "@/lib/password-reset";
import { rangeActivity } from "@/lib/queries";
import { stockForSku } from "@/lib/services/call-context-service";
import { assertPricingCustomerInScope, ratesForCustomer } from "@/lib/services/price-list-service";
import { searchOrderProducts } from "@/lib/services/product-service";
import { getQueue } from "@/lib/services/queue-service";
import { listReminders } from "@/lib/services/worklist-services";
import { taskListPage } from "@/lib/tasks/list-service";
import { TASK_TABS } from "@/lib/tasks/list-query";
import { capped, defineTool, entityId } from "../tool";
import { inScope } from "./customers";
import { BOOK_APPS } from "./shared";

/* ---------------------------------------------------------------------------
 * The person's day and the things around it: who they are, their queue and
 * reminders, their tasks, products, stock, prices, their figures, the docs.
 * ------------------------------------------------------------------------- */

export const whoami = defineTool({
  name: "whoami",
  title: "Who am I in MahekOne",
  description: "The signed-in person's name, the apps they hold and their level in each, today's business date, and what this connection may do. Call first if unsure what the person can see.",
  apps: [],
  modules: {},
  write: false,
  input: z.object({}),
  async run(_input, ctx) {
    const levels = await Promise.all(
      ctx.held
        .filter((a) => a !== "connector")
        .map(async (a) => ({ app: APPS.find((x) => x.id === a)?.name ?? a, level: await levelInApp(ctx.user, a).catch(() => null) })),
    );
    return {
      summary: `${ctx.userName}, ${levels.length} app${levels.length === 1 ? "" : "s"}. Today is ${ctx.today}.`,
      data: { name: ctx.userName, today: ctx.today, apps: levels },
    };
  },
});

export const myDay = defineTool({
  name: "my_day",
  title: "My call list today",
  description:
    "The person's CRM call list for today, in the order the CRM ranks it, each with why it is on the list, what they owe and when they last spoke; plus how far through the list they are. For a manager this is their team's list.",
  apps: ["crm"],
  modules: { crm: ["crm.call-log"] },
  write: false,
  input: z.object({ limit: z.number().int().min(1).max(200).optional() }),
  async run({ limit }, ctx) {
    const q = await getQueue();
    const rows = capped(q.entries, Math.min(limit ?? 40, ctx.maxRows));
    return {
      summary: `${q.progress.worked} of ${q.progress.total} worked (${q.progress.percent}%). ${q.entries.length} to call — ${q.scopeLabel}.`,
      data: {
        progress: q.progress,
        scope: q.scopeLabel,
        calls: rows.rows.map((e) => ({
          customer_id: e.customerId,
          customer: e.name,
          contact: e.contactPerson,
          phone: e.phone,
          city: e.city,
          why: e.reasons.map((r) => r.label),
          outstanding: money(e.outstanding),
          days_since_contact: e.daysSinceContact,
          last_order: e.lastOrderDate,
          no_answer_count: e.noAnswerCount,
          open_complaint: e.openComplaint,
          last_note: e.lastNote,
          assigned_to: e.assignedToName,
        })),
        truncated: rows.truncated,
      },
    };
  },
});

export const reminders = defineTool({
  name: "reminders",
  title: "Reminders",
  description: "The person's reminders (their team's, for a manager): due today, overdue, upcoming, completed or dismissed.",
  apps: ["crm"],
  modules: { crm: ["crm.reminders", "crm.call-log"] },
  write: false,
  input: z.object({ view: z.enum(["due_today", "overdue", "upcoming", "completed", "dismissed"]).optional() }),
  async run({ view }, ctx) {
    const rows = capped(await listReminders(view ?? "due_today", { closedWithinDays: 30 }), ctx.maxRows);
    return {
      summary: `${rows.total} reminder${rows.total === 1 ? "" : "s"} ${(view ?? "due_today").replace("_", " ")}.`,
      data: {
        reminders: rows.rows.map((r) => ({
          id: r.id,
          customer_id: r.customerId,
          customer: r.customerName,
          for: r.assignedUserName,
          due: r.dueDate,
          note: r.note,
          type: r.type,
          status: r.displayStatus,
          overdue_days: r.overdueDays,
        })),
        truncated: rows.truncated,
      },
    };
  },
});

export const myTasks = defineTool({
  name: "my_tasks",
  title: "My tasks",
  description: "The person's tasks from every app. Tabs: open, now, today, late, upcoming, doing, waiting, done, missed, all. Optional search words.",
  apps: ["tasks", "crm", "accounts", "sales", "erp", "hrms", "founder"],
  modules: { tasks: ["tasks.my-work"], crm: ["crm.tasks"], accounts: "app", sales: "app", erp: "app", hrms: "app", founder: "app" },
  write: false,
  input: z.object({ tab: z.enum(TASK_TABS).optional(), search: z.string().trim().max(100).optional() }),
  async run({ tab, search }, ctx) {
    const page = await taskListPage(
      { kind: "mine", userId: ctx.userId },
      { tab: tab ?? "open", app: null, kind: "all", q: search ?? "", group: "none", page: 1, per: Math.min(ctx.maxRows, 100) },
      ctx.today,
    );
    return {
      summary: `${page.total} task${page.total === 1 ? "" : "s"} in "${tab ?? "open"}".`,
      data: { tasks: page.rows, counts: page.tabCounts },
    };
  },
});

export const findProducts = defineTool({
  name: "find_products",
  title: "Find products",
  description: "Search Mahek's product catalogue by name, formulation, brand or alias. Pass customer_id to rank what that customer bought before first. Returns product ids for prices, stock and orders.",
  apps: BOOK_APPS,
  modules: { crm: ["crm.call-log", "crm.my-orders", "crm.price-lists"], accounts: ["accounts.price-lists", "accounts.approvals", "accounts.order-changes"] },
  write: false,
  input: z.object({ query: z.string().trim().min(2).max(100), customer_id: entityId.optional() }),
  async run({ query, customer_id }) {
    if (customer_id) await inScope(customer_id);
    const hits = (await searchOrderProducts(query, customer_id)).slice(0, 15);
    return {
      summary: hits.length ? `${hits.length} product${hits.length === 1 ? "" : "s"} for "${query}".` : `No product matches "${query}".`,
      data: {
        products: hits.map((p) => ({
          product_id: p.productId,
          name: p.displayName ?? p.name,
          detail: p.subtitle,
          pack_size: p.packSize,
          cans_per_box: p.cansPerBox,
          bought_before: p.boughtBefore,
        })),
      },
    };
  },
});

export const stock = defineTool({
  name: "stock",
  title: "Stock on hand",
  description: "How much of a product is available, by godown — an indication from the ERP's ledgers, not a reservation. Takes a product_id from find_products.",
  apps: BOOK_APPS,
  modules: { crm: ["crm.call-log", "crm.my-orders"], accounts: ["accounts.approvals", "accounts.order-changes"] },
  write: false,
  input: z.object({ product_id: entityId }),
  async run({ product_id }) {
    const s = await stockForSku(product_id);
    if ("unavailable" in s) return { summary: "Stock for that product cannot be read just now." };
    return { summary: `${s.sku}: ${s.total} ${s.unit} available.`, data: { product: s.sku, unit: s.unit, total: s.total, by_godown: s.byGodown } };
  },
});

export const priceFor = defineTool({
  name: "price_for",
  title: "Customer's price",
  description:
    "What this customer pays for products today, from their price list — rate before and after GST, and the quantity slabs. Optionally pass cans per product to get the slab rate for that quantity.",
  apps: BOOK_APPS,
  modules: { crm: ["crm.price-lists", "crm.call-log"], accounts: ["accounts.price-lists"] },
  write: false,
  input: z.object({
    customer_id: entityId,
    product_ids: z.array(entityId).min(1).max(30),
    cans: z.record(z.string(), z.number().int().positive()).optional().describe("Cans per product id, for the slab rate."),
  }),
  async run({ customer_id, product_ids, cans }, ctx) {
    await checkCapability("pricelist.read");
    await assertPricingCustomerInScope(customer_id);
    const rates = await ratesForCustomer(customer_id, product_ids, ctx.today, cans);
    const rows = product_ids.map((id) => {
      const r = rates[id];
      return r
        ? { product_id: id, list: r.listName, offered: r.offered, rate_ex_gst: money(r.rateExGstPaise), rate_incl_gst: money(r.rateInclGstPaise), gst_percent: r.gstBp / 100, slabs: r.slabs.map((s) => ({ from_cans: s.minCans, to_cans: s.maxCans, rate_ex_gst: money(s.rateExGstPaise) })) }
        : { product_id: id, list: null, offered: false, note: "No price list gives this customer a rate for it." };
    });
    return { summary: `Rates for ${rows.length} product${rows.length === 1 ? "" : "s"}.`, data: { rates: rows } };
  },
});

export const teamActivity = defineTool({
  name: "activity",
  title: "Calls, orders and payments",
  description:
    "Activity figures for today, yesterday (the previous working day), this week or this month — calls made and connected, orders and their value, promises, payments confirmed, reminders. The person's own, or their team's for a manager — the same figures as the CRM dashboard.",
  apps: ["crm"],
  modules: { crm: ["crm.dashboard", "crm.eod", "crm.performance"] },
  write: false,
  input: z.object({ period: z.enum(["today", "yesterday", "week", "month"]).optional() }),
  async run({ period }, ctx) {
    const config = await getConfig();
    const range = periodRange(ctx.today, (period ?? "today") as DashboardPeriod, {
      timezone: config["workingDay.timezone"],
      dayBoundaryHour: config["workingDay.dayBoundaryHour"],
      workingDays: config["workingDay.workingDays"],
    });
    const scope = await resolveScope();
    const own = scope.role === "associate";
    const a = await rangeActivity(own ? ctx.userId : null, range);
    return {
      summary: `${own ? "Your" : "Your team's"} figures for ${range.from === range.to ? range.from : `${range.from} to ${range.to}`}.`,
      data: {
        whose: own ? "own" : "team",
        from: range.from,
        to: range.to,
        calls_attempted: a.callsAttempted,
        calls_connected: a.callsConnected,
        connect_rate: a.connectRate,
        inbound_calls: a.callsInbound,
        missed_calls: a.callsMissed,
        orders: a.ordersCount,
        orders_value: money(a.ordersValue),
        promises: a.promisesCount,
        promises_value: money(a.promisesValue),
        payments_confirmed: money(a.paymentsConfirmed),
        reminders_created: a.remindersCreated,
        reminders_closed: a.remindersClosed,
        follow_ups: a.followUpsMade,
      },
    };
  },
});

export const searchDocsTool = defineTool({
  name: "search_docs",
  title: "Search MahekOne's guides",
  description: "Search MahekOne's own documentation — how a screen works, what a rule means, how to do something in an app. Returns the best passages with links.",
  apps: ["docs"],
  modules: { docs: "app" },
  write: false,
  input: z.object({ query: z.string().trim().min(2).max(200) }),
  async run({ query }) {
    const origin = await appOrigin();
    const hits = searchDocs(docsIndex(), query, { limit: 8, perPage: 2 });
    return {
      summary: hits.length ? `${hits.length} passage${hits.length === 1 ? "" : "s"} about "${query}".` : `Nothing in the guides about "${query}".`,
      data: {
        passages: hits.map((h) => ({
          page: pageTitleOf(h.section),
          heading: h.section.heading,
          text: excerpt(h.section.text, h.matched, 900),
          link: origin + hrefOf(h.section, firstTabOf(h.section)),
        })),
      },
    };
  },
});

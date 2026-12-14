import "server-only";
import { z } from "zod";
import { roundBill } from "@/lib/bill-round";
import { priceLine } from "@/lib/engines/price-math";
import { money } from "@/lib/format";
import { createReminder, logComplaint, recordPromise, saveInteractionAction } from "@/lib/actions/crm";
import { addCustomerContact, updateCustomerContact } from "@/lib/actions/customer-contacts";
import { saveCustomerSalesNote } from "@/lib/actions/customer-sales-notes";
import { checkCallOrderDuplicateAction } from "@/lib/actions/order-duplicate";
import { addTaskNote, closeTask, createTask, updateTask } from "@/lib/actions/tasks";
import { shopRates } from "@/lib/services/price-list-service";
import { ToolError, confirmToken, defineTool, entityId, isoDate, unwrap, type ToolContext, type ToolResult } from "../tool";
import { inScope } from "./customers";
import { outcomeFieldsFor } from "@/lib/call-outcomes";
import { reasonFieldsFor, type ReasonField } from "@/lib/call-reasons";

/* ---------------------------------------------------------------------------
 * CHANGES, each through the action the app's own button calls.
 *
 * Nothing here decides anything: the action validates, checks scope and
 * capability, writes in one transaction and refreshes the caches, exactly as
 * it does for a click. The adapter only renames fields into the action's
 * shape, adds the scope check a few actions leave to their screen, and puts
 * the outcome into a sentence. `server.ts` adds the rest — the write scope,
 * `mcp.writesEnabled`, the workday lock, the duplicate window, the record.
 * ------------------------------------------------------------------------- */

const OUTCOMES = ["no_order", "no_answer", "payment_promised", "follow_up", "not_interested", "complaint", "transport_follow_up", "casual_talk"] as const;
const CALLER_ROLES = ["owner", "purchase", "accounts", "store", "production", "other"] as const;
const CALL_REASONS = ["place_order", "price_quotation", "product_enquiry", "stock_availability", "payment_outstanding", "delivery_transport", "complaint", "technical_support", "followup_previous", "other"] as const;
/**
 * The call form's own questions, written out for the assistant: the keys, which
 * are required, and the codes a choice accepts. Built from the lists the form
 * draws, so the tool cannot ask for something the form does not.
 */
function fieldGuide(fields: ReasonField[]): string {
  return fields
    .filter((f) => !f.system)
    .map((f) => `${f.key}${f.required ? " (required)" : ""}: ${f.label}${f.options ? ` — one of ${f.options.map((o) => o.code).join(", ")}` : f.kind === "date" ? " — YYYY-MM-DD" : f.kind === "yesno" ? " — yes or no" : ""}`)
    .join("; ");
}

function detailGuide(codes: readonly string[], fieldsFor: (code: string) => ReasonField[]): string {
  return codes
    .map((c) => [c, fieldGuide(fieldsFor(c))] as const)
    .filter(([, g]) => g)
    .map(([c, g]) => `${c} → ${g}`)
    .join(". ");
}

const COMPLAINT_CATEGORIES = ["product_quality", "packaging_damage", "dispatch_delay", "billing_issue", "delivery", "pricing", "service", "shortage", "wrong_product", "other"] as const;

export const logCall = defineTool({
  name: "log_call",
  title: "Log a call",
  description: [
    "Record a phone call with a customer, exactly as the CRM's call form does — the note, the outcome, and what follows: a follow-up reminder, a promise to pay, a complaint.",
    "Outcomes: no_order (needs next_call_date or no_commitment), no_answer (outbound only), payment_promised (payment_promise_date), follow_up (follow_up_date, else next working day), not_interested, complaint (complaint_category and complaint_description), transport_follow_up, casual_talk.",
    "An inbound call needs caller_role and call_reason. To take an ORDER use raise_order instead. If MahekOne asks for more detail it says which; ask the person and send it in reason_detail / outcome_detail.",
  ].join(" "),
  apps: ["crm"],
  modules: { crm: ["crm.call-log"] },
  write: true,
  input: z.object({
    customer_id: entityId,
    direction: z.enum(["outbound", "inbound"]),
    outcome: z.enum(OUTCOMES),
    notes: z.string().trim().max(2000).optional(),
    follow_up_date: isoDate.optional(),
    next_call_date: isoDate.optional(),
    no_commitment: z.boolean().optional(),
    payment_promise_date: isoDate.optional(),
    caller_role: z.enum(CALLER_ROLES).optional(),
    caller_name: z.string().trim().max(120).optional(),
    call_reason: z.enum(CALL_REASONS).optional(),
    reason_detail: z
      .record(z.string(), z.string())
      .optional()
      .describe(`Answers the call form asks for the call's reason, by key. ${detailGuide(CALL_REASONS, reasonFieldsFor)}`),
    outcome_detail: z
      .record(z.string(), z.string())
      .optional()
      .describe(`Answers the call form asks for the outcome, by key — required ones must be given. ${detailGuide(OUTCOMES, outcomeFieldsFor)}`),
    complaint_category: z.enum(COMPLAINT_CATEGORIES).optional(),
    complaint_description: z.string().trim().max(2000).optional(),
  }),
  async run(i) {
    const c = await inScope(i.customer_id);
    const out = unwrap(
      await saveInteractionAction({
        customerId: i.customer_id,
        interactionType: i.direction === "inbound" ? "inbound_call" : "outbound_call",
        outcome: i.outcome,
        notes: i.notes ?? "",
        followUpDate: i.follow_up_date,
        noOrderNextCallDate: i.next_call_date,
        noOrderNoCommitment: i.no_commitment,
        paymentPromiseDate: i.payment_promise_date,
        callerRole: i.caller_role,
        callerName: i.caller_name,
        callReason: i.call_reason,
        reasonDetail: i.reason_detail,
        outcomeDetail: i.outcome_detail,
        complaintCategory: i.complaint_category,
        complaintDescription: i.complaint_description,
        sourceModule: "ad_hoc",
      }),
    );
    return {
      summary: `Call with ${c.name} logged as ${i.outcome.replaceAll("_", " ")}.${out.produced.length ? ` Also created: ${out.produced.join(", ")}.` : ""}`,
      data: { produced: out.produced, next_step: out.nextStep },
    };
  },
});

/* ----------------------------------------------------------------- orders */

const orderLines = z
  .array(z.object({ product_id: entityId, cans: z.number().int().positive().max(100_000) }))
  .min(1)
  .max(40);

const orderInput = z.object({
  customer_id: entityId,
  lines: orderLines,
  billing_customer_id: entityId.optional().describe("Another party in the book to bill, where it is not the customer."),
  delivery_customer_id: entityId.optional(),
  received: z.boolean().optional().describe("True for an order that came in (WhatsApp, a visit) rather than one taken on a call now."),
  order_date: isoDate.optional().describe("For a received order: the day it came in. Defaults to today."),
});

function quantities(lines: z.infer<typeof orderLines>): Record<string, number> {
  const q: Record<string, number> = {};
  for (const l of lines) q[l.product_id] = (q[l.product_id] ?? 0) + l.cans;
  return q;
}

/** The order priced exactly as the server will, without saving — preview_order, and raise_order's confirm step. */
async function priceOrder(i: z.infer<typeof orderInput>, ctx: ToolContext): Promise<ToolResult> {
    const c = await inScope(i.customer_id);
    const billTo = i.billing_customer_id ? await inScope(i.billing_customer_id) : c;
    const cans = quantities(i.lines);
    const ids = Object.keys(cans);
    const { rates } = await shopRates(billTo.id, ids, ctx.today, cans);
    let exact = 0;
    const lines = ids.map((id) => {
      const r = rates[id];
      if (!r || !r.offered) return { product_id: id, cans: cans[id], priced: false, note: "No rate on this customer's price list — Accounts will price it." };
      const p = priceLine({ rateExGstPaise: r.rateExGstPaise, cans: cans[id], gstBp: r.gstBp });
      exact += p.totalPaise;
      return { product_id: id, cans: cans[id], priced: true, list: r.listName, rate_ex_gst: money(r.rateExGstPaise), before_gst: money(p.netExPaise), gst: money(p.gstPaise), total: money(p.totalPaise) };
    });
    const rounded = roundBill(exact);
    const dup = unwrap(
      await checkCallOrderDuplicateAction({
        customerId: c.id,
        billingCustomerId: i.billing_customer_id,
        deliveryCustomerId: i.delivery_customer_id,
        interactionType: i.received ? "order_received" : "outbound_call",
        outcome: i.received ? null : "order_taken",
        orderDate: i.order_date,
        productQuantities: cans,
      }),
    );
    return {
      summary: `${c.name}: ${lines.length} line${lines.length === 1 ? "" : "s"}, ${
        lines.every((l) => !l.priced)
          ? "none of them on this customer's price list — Accounts will price the order"
          : `about ${money(rounded.totalPaise)} with GST${lines.some((l) => !l.priced) ? " for the lines priced; Accounts prices the rest" : ""}`
      }${dup ? " — this looks like an order already punched; ask the person before raising it" : ""}.`,
      data: {
        customer: c.name,
        bill_to: billTo.name,
        lines,
        total: money(rounded.totalPaise),
        round_off: money(rounded.roundOffPaise),
        all_priced: lines.every((l) => l.priced),
        possible_duplicate: dup ? { of: dup.match.toNo ? `TO-${dup.match.toNo}` : null, taken_by: dup.match.takenBy, says: dup.line } : null,
        note: "Approval is by Accounts; the order is saved as pending approval.",
      },
    };
}

export const previewOrder = defineTool({
  name: "preview_order",
  title: "Price an order before raising it",
  description:
    "Price an order without saving it: each line at the customer's price-list rate for that quantity, GST, and the rounded total — and whether it looks like an order already punched. Show this to the person before raise_order.",
  apps: ["crm"],
  modules: { crm: ["crm.call-log", "crm.my-orders"] },
  write: false,
  input: orderInput,
  run: (i, ctx) => priceOrder(i, ctx),
});

export const raiseOrder = defineTool({
  name: "raise_order",
  title: "Raise an order for approval",
  description:
    "Save an order for a customer, exactly as the CRM's call form does: it is logged as an order taken on a call (or received), priced from the price list on the server, and waits for Accounts' approval. The first call saves nothing: it returns the priced order and a confirm_token — show it to the person, and once they agree send the same request with the token. If it may duplicate an order already punched, pass duplicate: \"same\" (log the call, make no new order) or duplicate_reason (why it is a different order).",
  apps: ["crm"],
  modules: { crm: ["crm.call-log", "crm.my-orders"] },
  write: true,
  input: orderInput.extend({
    notes: z.string().trim().max(2000).optional(),
    duplicate: z.literal("same").optional(),
    duplicate_reason: z.string().trim().min(3).max(300).optional(),
    confirm_token: confirmToken,
  }),
  preview: (i, ctx) => priceOrder(i, ctx),
  async run(i) {
    const c = await inScope(i.customer_id);
    if (i.billing_customer_id) await inScope(i.billing_customer_id);
    const cans = quantities(i.lines);
    const kind = i.received ? ("order_received" as const) : ("outbound_call" as const);
    const dup = unwrap(
      await checkCallOrderDuplicateAction({
        customerId: c.id,
        billingCustomerId: i.billing_customer_id,
        deliveryCustomerId: i.delivery_customer_id,
        interactionType: kind,
        outcome: i.received ? null : "order_taken",
        orderDate: i.order_date,
        productQuantities: cans,
      }),
    );
    if (dup && !i.duplicate && !i.duplicate_reason) {
      throw new ToolError(`This looks like an order already punched (${dup.line}). Ask the person: is it the same order (send duplicate: "same") or a different one (send duplicate_reason)?`);
    }
    const out = unwrap(
      await saveInteractionAction({
        customerId: c.id,
        interactionType: kind,
        outcome: i.received ? null : "order_taken",
        orderDate: i.received ? i.order_date : undefined,
        notes: i.notes ?? "",
        productQuantities: cans,
        billingCustomerId: i.billing_customer_id,
        deliveryCustomerId: i.delivery_customer_id,
        sameOrderAs: dup && i.duplicate === "same" ? dup.match.id : undefined,
        duplicateDecision: dup && i.duplicate_reason ? { decision: "different", ofId: dup.match.id, reason: i.duplicate_reason } : undefined,
        sourceModule: "ad_hoc",
      }),
    );
    return {
      summary:
        dup && i.duplicate === "same"
          ? `Call with ${c.name} logged; no new order, since it is the one already punched.`
          : `Order for ${c.name} raised and waiting for Accounts' approval.`,
      data: { produced: out.produced, taken_to: out.takenTo },
    };
  },
});

/* --------------------------------------------------- reminders, promises */

export const addReminder = defineTool({
  name: "add_reminder",
  title: "Add a reminder",
  description: "Set a call-back reminder on a customer for a day (today or later; it moves to a working day). The note says what to do.",
  apps: ["crm"],
  modules: { crm: ["crm.reminders", "crm.call-log"] },
  write: true,
  input: z.object({ customer_id: entityId, due_date: isoDate, note: z.string().trim().min(1).max(1000) }),
  async run(i) {
    const c = await inScope(i.customer_id);
    unwrap(await createReminder({ customerId: c.id, dueDate: i.due_date, note: i.note }));
    return { summary: `Reminder for ${c.name} on ${i.due_date}: ${i.note}` };
  },
});

export const recordPaymentPromise = defineTool({
  name: "record_payment_promise",
  title: "Record a promise to pay",
  description: "Record that a customer promised to pay an amount by a date. It is chased from then on as the payment follow-up does. Amount in rupees.",
  apps: ["crm"],
  modules: { crm: ["crm.outstanding", "crm.call-log", "crm.payments"] },
  write: true,
  input: z.object({
    customer_id: entityId,
    amount_rupees: z.number().positive().max(1e9),
    by: isoDate,
    note: z.string().trim().max(1000).optional(),
    confirm_token: confirmToken,
  }),
  async preview(i) {
    const c = await inScope(i.customer_id);
    return {
      summary: `${c.name} promises ${money(Math.round(i.amount_rupees * 100))} by ${i.by}${i.note ? ` (${i.note})` : ""}.`,
      data: { customer: c.name, amount: money(Math.round(i.amount_rupees * 100)), by: i.by, note: i.note ?? null },
    };
  },
  async run(i) {
    const c = await inScope(i.customer_id);
    unwrap(await recordPromise({ customerId: c.id, amount: String(i.amount_rupees), promisedBy: i.by, note: i.note }));
    return { summary: `${c.name} promised ${money(Math.round(i.amount_rupees * 100))} by ${i.by}.` };
  },
});

export const raiseComplaint = defineTool({
  name: "raise_complaint",
  title: "Raise a complaint",
  description: "Open a complaint for a customer, with its category and what went wrong. Priority medium (normal), high (urgent) or critical.",
  apps: ["crm"],
  modules: { crm: ["crm.complaints", "crm.call-log"] },
  write: true,
  input: z.object({
    customer_id: entityId,
    category: z.enum(COMPLAINT_CATEGORIES),
    description: z.string().trim().min(3).max(2000),
    priority: z.enum(["medium", "high", "critical"]).optional(),
    goods: z.string().trim().max(500).optional(),
  }),
  async run(i) {
    /* `logComplaint` leaves scope to its screen; the connector has none. */
    const c = await inScope(i.customer_id);
    unwrap(await logComplaint({ customerId: c.id, category: i.category, description: i.description, priority: i.priority, goodsDescription: i.goods }));
    return { summary: `Complaint raised for ${c.name}: ${i.category.replaceAll("_", " ")}.` };
  },
});

export const addSalesNote = defineTool({
  name: "add_sales_note",
  title: "Why sales moved this month",
  description:
    "Note why a customer's buying fell or changed in a month (this month or last), as the monthly targets screen records it. Reasons: own_sales_down, market_low, stock_available, payment_pending, price_issue, competitor, no_requirement, seasonal, other (needs details).",
  apps: ["crm"],
  modules: { crm: ["crm.targets", "crm.customers", "crm.call-log"] },
  write: true,
  input: z.object({
    customer_id: entityId,
    month: z.string().regex(/^\d{4}-\d{2}$/),
    reason: z.enum(["own_sales_down", "market_low", "stock_available", "payment_pending", "price_issue", "competitor", "no_requirement", "seasonal", "other"]),
    details: z.string().trim().max(500).optional(),
  }),
  async run(i) {
    const c = await inScope(i.customer_id);
    unwrap(await saveCustomerSalesNote({ customerId: c.id, month: i.month, reason: i.reason, details: i.details }));
    return { summary: `Noted for ${c.name}, ${i.month}: ${i.reason.replaceAll("_", " ")}.` };
  },
});

/* ---------------------------------------------------------------- contacts */

const contactFields = {
  name: z.string().trim().max(120).optional(),
  role: z.enum(["owner", "orders", "accounts", "delivery", "manager", "staff", "other"]).optional(),
  phone: z.string().trim().min(6).max(24),
  email: z.string().trim().email().max(200).optional(),
  note: z.string().trim().max(500).optional(),
};

export const addContact = defineTool({
  name: "add_contact",
  title: "Add a customer contact",
  description: "Add a person at a customer — name, role, phone. Customer details are edited from Accounts, so this needs the Accounts app.",
  apps: ["accounts"],
  modules: { accounts: ["accounts.customers", "accounts.record"] },
  write: true,
  input: z.object({ customer_id: entityId, ...contactFields }),
  async run({ customer_id, ...fields }) {
    const c = await inScope(customer_id);
    unwrap(await addCustomerContact(c.id, fields));
    return { summary: `Added ${fields.name ?? fields.phone} as a contact at ${c.name}.` };
  },
});

export const updateContact = defineTool({
  name: "update_contact",
  title: "Change a customer contact",
  description: "Change a contact's name, role, phone, email or note — the contact id comes from get_customer. Needs the Accounts app.",
  apps: ["accounts"],
  modules: { accounts: ["accounts.customers", "accounts.record"] },
  write: true,
  destructive: true,
  input: z.object({ contact_id: entityId, ...contactFields }),
  async run({ contact_id, ...fields }) {
    unwrap(await updateCustomerContact(contact_id, fields));
    return { summary: `Contact updated.` };
  },
});

/* -------------------------------------------------------------------- tasks */

export const createTaskTool = defineTool({
  name: "create_task",
  title: "Create a task",
  description: "Give a task to the person themselves (no assignees) or to people in their team, with a due date and priority. Optionally about a customer.",
  apps: ["tasks", "crm", "accounts", "sales", "erp", "hrms", "founder"],
  modules: { tasks: ["tasks.my-work"], crm: ["crm.tasks"], accounts: "app", sales: "app", erp: "app", hrms: "app", founder: "app" },
  write: true,
  input: z.object({
    title: z.string().trim().min(2).max(200),
    due_date: isoDate.optional().describe("Defaults to today."),
    due_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    priority: z.enum(["urgent", "high", "normal", "low"]).optional(),
    note: z.string().trim().max(2000).optional(),
    customer_id: entityId.optional(),
    assignee_ids: z.array(entityId).max(50).optional().describe("User ids; empty for a task for themselves."),
  }),
  async run(i, ctx) {
    if (i.customer_id) await inScope(i.customer_id);
    const app = ctx.held.includes("tasks") ? "tasks" : (ctx.app ?? "tasks");
    const out = unwrap(
      await createTask({
        title: i.title,
        app,
        customerId: i.customer_id ?? null,
        dueDate: i.due_date ?? ctx.today,
        dueTime: i.due_time ?? null,
        priority: i.priority ?? "normal",
        note: i.note ?? null,
        proofRequired: false,
        remarkRequired: false,
        assigneeIds: i.assignee_ids ?? [],
      }),
    );
    return { summary: `Task "${i.title}" created${out.ids.length > 1 ? ` for ${out.ids.length} people` : ""}, due ${i.due_date ?? ctx.today}.`, data: { task_ids: out.ids } };
  },
});

export const updateTaskTool = defineTool({
  name: "update_task",
  title: "Change a task",
  description: "Change one of the person's tasks: status (todo, doing, waiting), due date or time, priority, title or note. To finish one, use complete_task.",
  apps: ["tasks", "crm", "accounts", "sales", "erp", "hrms", "founder"],
  modules: { tasks: ["tasks.my-work"], crm: ["crm.tasks"], accounts: "app", sales: "app", erp: "app", hrms: "app", founder: "app" },
  write: true,
  destructive: true,
  input: z.object({
    task_id: entityId,
    status: z.enum(["todo", "doing", "waiting"]).optional(),
    due_date: isoDate.optional(),
    due_time: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
    priority: z.enum(["urgent", "high", "normal", "low"]).optional(),
    title: z.string().trim().min(2).max(200).optional(),
    note: z.string().trim().max(2000).nullable().optional(),
  }),
  async run({ task_id, due_date, due_time, ...rest }) {
    unwrap(await updateTask(task_id, { ...rest, dueDate: due_date, dueTime: due_time }));
    return { summary: "Task updated." };
  },
});

export const completeTask = defineTool({
  name: "complete_task",
  title: "Mark a task done",
  description: "Close one of the person's tasks with a remark saying what was done. A task that needs proof (a photo or file) has to be closed in the app.",
  apps: ["tasks", "crm", "accounts", "sales", "erp", "hrms", "founder"],
  modules: { tasks: ["tasks.my-work"], crm: ["crm.tasks"], accounts: "app", sales: "app", erp: "app", hrms: "app", founder: "app" },
  write: true,
  destructive: true,
  input: z.object({ task_id: entityId, remark: z.string().trim().min(2).max(1000) }),
  async run({ task_id, remark }) {
    unwrap(await closeTask(task_id, { confirmed: true, remark, attachmentIds: [] }));
    return { summary: "Task marked done." };
  },
});

export const addTaskNoteTool = defineTool({
  name: "add_task_note",
  title: "Add a note to a task",
  description: "Add a note to a task; the person it is assigned to and the person who gave it are told.",
  apps: ["tasks", "crm", "accounts", "sales", "erp", "hrms", "founder"],
  modules: { tasks: ["tasks.my-work"], crm: ["crm.tasks"], accounts: "app", sales: "app", erp: "app", hrms: "app", founder: "app" },
  write: true,
  input: z.object({ task_id: entityId, note: z.string().trim().min(1).max(2000) }),
  async run({ task_id, note }) {
    unwrap(await addTaskNote(task_id, note));
    return { summary: "Note added to the task." };
  },
});


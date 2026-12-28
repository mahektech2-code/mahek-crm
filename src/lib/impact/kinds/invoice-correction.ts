import "server-only";
import { requireCapability } from "@/lib/access-control";
import { money } from "@/lib/format";
import { planCorrection, type CorrectionPlan } from "@/lib/services/invoice-correction-service";
import type { ImpactBody, ImpactSource } from "../registry";
import type { ImpactItem } from "../types";
import { many, phonesHolding, present } from "./crm-common";

/* ---------------------------------------------------------------------------
 * A SALES INVOICE CORRECTED OR CANCELLED — what it reaches, before it is
 * written. The id is the correction itself (its draft, as JSON), so what the
 * administrator read and what is saved are one thing; the plan is the one
 * `applyCorrection` writes from.
 * ------------------------------------------------------------------------- */

async function body(plan: CorrectionPlan): Promise<ImpactBody> {
  const { draft, state } = plan;
  const cancel = draft.act === "cancel";
  const moves = plan.newCustomer;
  const lines = state.lines.length;
  const people = moves ? [state.customer, moves] : [state.customer];
  const amountMoves = plan.newAmountPaise !== state.amountPaise;
  const left = state.dispatched !== "none";
  const phones = state.bills.length ? await phonesHolding(people.map((p) => p.id)) : [];
  const items: ImpactItem[] = [];

  if (!cancel) items.push({ app: "Invoice", label: many(plan.changes.length, "change"), effect: "changed", count: plan.changes.length, note: plan.changes.map((c) => `${c.field}: ${c.before ?? "none"} → ${c.after ?? "none"}`).join(". ") });
  else if (state.kind === "bill") items.push({ app: "Accounts", label: "bill, taken off the ledger", effect: "deleted", count: 1, note: "Its history stays under Invoices." });
  else {
    if (state.bills.length) items.push({ app: "Accounts", label: many(state.bills.length, "bill"), effect: "deleted", count: state.bills.length, examples: state.bills.map((b) => `${b.billNo} · ${money(b.amount)}`), note: "Taken off the ledger. Its history stays under Invoices." });
    const undispatched = state.orderNos.filter((no) => !state.lines.some((l) => l.orderNo === no && l.dispatched));
    const sent = state.orderNos.filter((no) => !undispatched.includes(no));
    if (sent.length) items.push({ app: "ERP", label: `dispatched ${many(sent.length, "order")}`, effect: "changed", count: sent.length, examples: sent.map((n) => `Order ${n}`), note: "Marked invoice cancelled. The dispatch record stays." });
    if (undispatched.length) items.push({ app: "ERP", label: `${many(undispatched.length, "order")} not dispatched yet`, effect: "changed", count: undispatched.length, examples: undispatched.map((n) => `Order ${n}`), note: draft.undispatched === "bill_again" ? "Goes back to Accounts to be billed under a new number." : "Cancelled too. Its batches and boxes are free for other orders." });
  }
  if (left && lines) items.push({ app: "ERP", label: "stock", effect: "kept", count: 0, note: "Goods that left stay out of stock. They are added back only when a customer return is received." });
  else if (!cancel && lines) {
    const fewer = draft.lines!.filter((l) => {
      const was = state.lines.find((x) => x.id === l.id);
      return was && (l.qtyCans < was.qtyCans || l.skuId !== was.skuId);
    }).length + state.lines.filter((x) => !draft.lines!.some((l) => l.id === x.id)).length;
    if (fewer) items.push({ app: "ERP", label: `${many(fewer, "line")} released from their batches`, effect: "unlinked", count: fewer, note: "Allocate them again before dispatch." });
  }
  if (state.bills.length || moves) items.push({ app: "Accounts", label: `customer ${many(people.length, "ledger")}, outstanding and statement`, effect: "changed", count: people.length, examples: people.map((p) => p.name) });
  if (plan.onAccountPaise) items.push({ app: "Accounts", label: `of received money moved to on account (${money(plan.onAccountPaise)})`, effect: "unlinked", count: plan.bills.reduce((n, b) => n + b.money.release.length, 0), note: `Stays with ${state.customer.name}. Accounts can put it on another bill.` });
  const waiting = plan.bills.reduce((n, b) => n + b.money.release.length, 0);
  if (!plan.onAccountPaise && waiting) items.push({ app: "Accounts", label: many(waiting, "payment not confirmed yet", "payments not confirmed yet"), effect: "unlinked", count: waiting, note: `Stays with ${state.customer.name}, against no bill.` });
  if (cancel || moves || amountMoves) items.push({ app: "Sales Dashboard", label: "sales, targets and salesman performance", effect: "changed", count: people.length, note: "Worked out again for the month of the sale." });
  if (plan.onPaper) items.push({ app: "Tally", label: "invoice to update by hand", effect: "changed", count: 1, note: "MahekOne does not change it in Tally. It stays on the Update in Tally list until Tally says the same." });
  if (phones.length && (cancel || moves)) items.push({ app: "MBOS", label: many(phones.length, "handset"), effect: "phones", count: phones.length, examples: phones.slice(0, 5) });
  if (draft.gst) items.push({ app: "GST", label: draft.gst.kind === "credit_note" ? "GST credit note recorded" : "e-invoice cancellation recorded", effect: "changed", count: 1, note: `You are stating this was done. Reference: ${draft.gst.reference}` });

  return {
    title: `invoice ${state.invoiceNo}`,
    verb: cancel ? "Cancel" : "Correct",
    confirmWord: state.invoiceNo,
    items: [...present(items.filter((i) => i.effect !== "kept")), ...items.filter((i) => i.effect === "kept")],
    blockers: plan.blockers,
  };
}

export const invoiceCorrectionImpact: ImpactSource = {
  authorize: async () => {
    await requireCapability("invoice.correct");
  },
  report: async (id) => {
    const plan = await planCorrection(id);
    if ("error" in plan) return { title: "this invoice", verb: "Correct", confirmWord: "CORRECT", items: [], blockers: [plan.error] };
    return body(plan);
  },
};

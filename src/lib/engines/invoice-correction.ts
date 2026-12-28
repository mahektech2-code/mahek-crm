import { matchKey } from "./tally-compare";
import type { InvoiceFieldChange } from "@/db/schema";

/* ---------------------------------------------------------------------------
 * CORRECTING OR CANCELLING A SALES INVOICE — the rules, PURE and client-safe.
 *
 * The service (`services/invoice-correction-service.ts`) reads and writes; what
 * a change IS, where the money on the bill goes, whether GST needs something
 * done outside MahekOne, and whether Tally agrees yet, are decided here so they
 * can be tested with no database. See docs/agents/invoice-corrections.md.
 * ------------------------------------------------------------------------- */

/** One line as the form leaves it. `id` null: a line the correction adds. */
export type DraftLine = {
  id: string | null;
  orderNo: number;
  skuId: string;
  qtyCans: number;
  ratePaise: number;
  /** 1000 = 10%. */
  discountBp: number;
  gstBp: number;
  /** Freight charged to the customer on this line. */
  transportCostPaise: number;
};

export type GstSaid = { kind: "einvoice_cancelled" | "credit_note"; reference: string } | null;

export type EditDraft = {
  act: "edit";
  ref: string;
  /** What the form was opened on; a different one now refuses the save. */
  stamp: string;
  customerId: string;
  /** Null leaves each order's delivery party as it is. */
  deliveryCustomerId: string | null;
  invoiceNo: string;
  invoiceDate: string;
  /** An ERP invoice: its lines, whole. Null on a bill with no ERP lines. */
  lines: DraftLine[] | null;
  /** A bill with no ERP lines: its amount. Null on an ERP invoice. */
  amountPaise: number | null;
  fileId: string | null;
  reason: string;
  gst: GstSaid;
};

export type CancelDraft = {
  act: "cancel";
  ref: string;
  stamp: string;
  /** What happens to orders that have NOT left yet. Orders that left stay left. */
  undispatched: "bill_again" | "order_too";
  reason: string;
  gst: GstSaid;
};

export type InvoiceDraft = EditDraft | CancelDraft;

/** `erp:8590` — the invoice order 8590 is on; `bill:bil_x` — a bill with no ERP lines. */
export type InvoiceRef = { kind: "erp"; orderNo: number } | { kind: "bill"; billId: string };

export function parseInvoiceRef(ref: string): InvoiceRef | null {
  const erp = /^erp:(\d{1,9})$/.exec(ref);
  if (erp) return { kind: "erp", orderNo: Number(erp[1]) };
  const bill = /^bill:([A-Za-z0-9_-]{1,80})$/.exec(ref);
  return bill ? { kind: "bill", billId: bill[1] } : null;
}

/** The invoice a row of `bills` is part of. */
export function invoiceRefOfBill(bill: { id: string; externalRef: string | null }): string {
  const m = /^ERPBILL-(\d+)$/.exec(bill.externalRef ?? "");
  return m ? `erp:${m[1]}` : `bill:${bill.id}`;
}

const isInt = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** ₹10 crore: beyond any line or bill Mahek raises, inside a safe integer once multiplied. */
const MONEY_MAX = 10_000_000_00;

/**
 * A draft that came over the wire, or the sentence saying what is wrong with
 * it. The impact modal names the draft itself (its JSON is the report's id), so
 * what a person was shown and what is written are one string.
 */
export function readDraft(raw: string): { draft: InvoiceDraft } | { error: string; field?: string } {
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { error: "That correction could not be read. Reload and try again." };
  }
  if (!v || typeof v !== "object" || !isText(v.ref, 100) || !parseInvoiceRef(v.ref) || !isText(v.stamp, 100)) return { error: "That correction could not be read. Reload and try again." };
  const reason = isText(v.reason, 2000) ? v.reason.trim() : "";
  if (!reason) return { error: "Say why — the reason is kept with the correction.", field: "reason" };
  let gst: GstSaid = null;
  if (v.gst != null) {
    const g = v.gst as Record<string, unknown>;
    if (g.kind !== "einvoice_cancelled" && g.kind !== "credit_note") return { error: "Say what was done under GST.", field: "gst" };
    const reference = isText(g.reference, 200) ? g.reference.trim() : "";
    if (!reference) return { error: g.kind === "credit_note" ? "Enter the GST credit note's number." : "Enter the cancelled e-invoice's IRN or acknowledgement number.", field: "gst" };
    gst = { kind: g.kind, reference };
  }
  if (v.act === "cancel") {
    if (v.undispatched !== "bill_again" && v.undispatched !== "order_too") return { error: "Say what happens to the order.", field: "undispatched" };
    return { draft: { act: "cancel", ref: v.ref, stamp: v.stamp, undispatched: v.undispatched, reason, gst } };
  }
  if (v.act !== "edit") return { error: "That correction could not be read. Reload and try again." };
  const invoiceNo = isText(v.invoiceNo, 60) ? v.invoiceNo.trim() : "";
  if (!invoiceNo) return { error: "The invoice number is required.", field: "invoiceNo" };
  if (!isText(v.invoiceDate, 10) || !DAY.test(v.invoiceDate) || Number.isNaN(Date.parse(v.invoiceDate))) return { error: "The invoice date is required.", field: "invoiceDate" };
  if (!isText(v.customerId, 80) || !v.customerId) return { error: "Choose the customer.", field: "customer" };
  const erp = parseInvoiceRef(v.ref)!.kind === "erp";
  let lines: DraftLine[] | null = null;
  if (erp) {
    if (!Array.isArray(v.lines) || !v.lines.length || v.lines.length > 200) return { error: "An invoice needs at least one product. To take them all off, cancel the invoice.", field: "lines" };
    lines = [];
    const seen = new Set<string>();
    for (const [i, x] of (v.lines as Record<string, unknown>[]).entries()) {
      const at = (what: string) => ({ error: `Line ${i + 1}: ${what}`, field: `l${i}` });
      if (x.id != null && !isText(x.id, 80)) return at("could not be read.");
      if (typeof x.id === "string") {
        if (seen.has(x.id)) return at("is on the invoice twice.");
        seen.add(x.id);
      }
      if (!isInt(x.orderNo, 1, 999_999_999)) return at("could not be read.");
      if (!isText(x.skuId, 80) || !x.skuId) return at("pick the product.");
      if (!isInt(x.qtyCans, 1, 1_000_000)) return at("cans must be a whole number above 0.");
      if (!isInt(x.ratePaise, 0, MONEY_MAX)) return at("enter the rate.");
      if (!isInt(x.discountBp, 0, 10_000)) return at("the discount is between 0 and 100%.");
      if (x.gstBp !== 0 && x.gstBp !== 1800) return at("GST is 18% or 0%.");
      if (!isInt(x.transportCostPaise, 0, MONEY_MAX)) return at("the freight could not be read.");
      lines.push({ id: (x.id as string | null) ?? null, orderNo: x.orderNo, skuId: x.skuId, qtyCans: x.qtyCans, ratePaise: x.ratePaise, discountBp: x.discountBp, gstBp: x.gstBp, transportCostPaise: x.transportCostPaise });
    }
  } else if (!isInt(v.amountPaise, 1, MONEY_MAX * 10)) return { error: "Enter the bill's amount.", field: "amount" };
  return {
    draft: {
      act: "edit",
      ref: v.ref,
      stamp: v.stamp,
      customerId: v.customerId,
      deliveryCustomerId: isText(v.deliveryCustomerId, 80) && v.deliveryCustomerId ? v.deliveryCustomerId : null,
      invoiceNo,
      invoiceDate: v.invoiceDate,
      lines,
      amountPaise: erp ? null : (v.amountPaise as number),
      fileId: isText(v.fileId, 80) && v.fileId ? v.fileId : null,
      reason,
      gst,
    },
  };
}

/* ------------------------------------------------------------ what changed */

/** Rows of (field, before, after) in words, less the ones that did not move. */
export function onlyChanged(rows: InvoiceFieldChange[]): InvoiceFieldChange[] {
  return rows.filter((r) => (r.before ?? "") !== (r.after ?? ""));
}

/* ------------------------------------------------------------ the money */

/** One payment line against a bill. */
export type PaidLine = {
  id: string;
  amount: number;
  status: string;
  /** An issued credit note, not money received. */
  creditNote: boolean;
  /** Nobody recorded it: the order sheet's or the receivables import's assumption that the bill was paid. */
  assumed: boolean;
  paidAt: string;
};

export type MoneyPlan = {
  /** Lines (or part of one) that leave the bill for the customer's account. */
  release: { id: string; amount: number; whole: boolean }[];
  /** Assumed settlements made smaller, or removed where `amount` is 0. They are nobody's money, so they never become a credit. */
  trim: { id: string; amount: number }[];
  /** Confirmed money that lands on account, paise. */
  onAccountPaise: number;
};

const real = (lines: PaidLine[]) => lines.filter((l) => !l.creditNote && !l.assumed);

/** What issued credit notes hold against the bill. */
export const creditNoted = (lines: PaidLine[]): number => lines.filter((l) => l.creditNote && l.status === "confirmed").reduce((n, l) => n + l.amount, 0);

/**
 * EVERY PAYMENT LEAVES THE BILL: a cancelled invoice, or one that was somebody
 * else's. Reported and held money goes with the confirmed, or a receipt
 * confirmed tomorrow would settle a bill that is not there. So does the line of
 * a credit note already taken back; one still issued is refused before this.
 */
export function releaseAll(lines: PaidLine[]): MoneyPlan {
  const out = lines.filter((l) => !l.assumed);
  return {
    release: out.map((l) => ({ id: l.id, amount: l.amount, whole: true })),
    trim: lines.filter((l) => l.assumed).map((l) => ({ id: l.id, amount: 0 })),
    onAccountPaise: out.filter((l) => l.status === "confirmed").reduce((n, l) => n + l.amount, 0),
  };
}

/**
 * THE BILL SHRANK. Confirmed money above the new amount leaves it — the newest
 * first, splitting the last line — and the rest stays. An assumed settlement
 * shrinks before anybody's money moves. A credit note never moves: it reversed
 * this bill's sale, and `creditNoted` above the new amount is a refusal the
 * caller makes before asking here.
 */
export function releaseExcess(lines: PaidLine[], newAmount: number): MoneyPlan {
  const confirmed = lines.filter((l) => l.status === "confirmed");
  let excess = confirmed.reduce((n, l) => n + l.amount, 0) - newAmount;
  const plan: MoneyPlan = { release: [], trim: [], onAccountPaise: 0 };
  for (const l of confirmed.filter((x) => x.assumed)) {
    if (excess <= 0) break;
    const off = Math.min(excess, l.amount);
    plan.trim.push({ id: l.id, amount: l.amount - off });
    excess -= off;
  }
  for (const l of real(confirmed).sort((a, b) => b.paidAt.localeCompare(a.paidAt) || b.id.localeCompare(a.id))) {
    if (excess <= 0) break;
    const off = Math.min(excess, l.amount);
    plan.release.push({ id: l.id, amount: off, whole: off === l.amount });
    plan.onAccountPaise += off;
    excess -= off;
  }
  return plan;
}

/* ------------------------------------------------------------ GST */

export type EinvoiceFacts = { irn: string | null; irnCancelled: boolean; ewayBillNo: string | null };

/** The e-invoice or e-way bill still live on the invoice, in words — null where there is none. */
export function liveGstPapers(e: EinvoiceFacts | null): string | null {
  if (!e) return null;
  const irn = !!e.irn && !e.irnCancelled;
  /* An e-way bill made from an e-invoice dies with it; one made alone does not. */
  const eway = !!e.ewayBillNo && !e.irnCancelled;
  if (irn && eway) return `an e-invoice and e-way bill ${e.ewayBillNo}`;
  if (irn) return "an e-invoice";
  return eway ? `e-way bill ${e.ewayBillNo}` : null;
}

/* ------------------------------------------------------------ Tally */

export type TallyFollowUp = {
  kind: "edit" | "cancel";
  /** Numbers Tally must no longer hold live. */
  gone: string[];
  /** What it must hold instead. Null on a cancel. */
  want: { number: string; date: string | null; amountPaise: number; notParty: string | null } | null;
};
export type TallyBillFacts = { number: string | null; date: string; amountPaise: number; party: string | null };

/**
 * WHETHER TALLY NOW SAYS THE SAME, off its live sales vouchers — and what is
 * still to do in it where it does not. MahekOne never changes a bill in Tally,
 * so the correction stays on the list until this answers null.
 *
 * A customer change is judged by the party name no longer being the old one:
 * a Tally party is a name, and names are not matched to customers.
 */
export function tallyStillToDo(f: TallyFollowUp, live: TallyBillFacts[], tolerancePaise: number): string | null {
  const byKey = new Map<string, TallyBillFacts[]>();
  for (const v of live) if (v.number) byKey.set(matchKey(v.number), [...(byKey.get(matchKey(v.number)) ?? []), v]);
  const still = f.gone.filter((n) => byKey.has(matchKey(n)));
  if (f.kind === "cancel" || !f.want) return still.length ? `Cancel ${still.join(", ")} in Tally` : null;
  const now = byKey.get(matchKey(f.want.number));
  const todo: string[] = [];
  if (!now) todo.push(still.length ? `Change ${still.join(", ")} to ${f.want.number}` : `${f.want.number} is not in Tally`);
  else {
    if (still.length) todo.push(`Cancel ${still.join(", ")}`);
    const amount = now.reduce((n, v) => n + v.amountPaise, 0);
    if (Math.abs(amount - f.want.amountPaise) > tolerancePaise) todo.push("Change the amount");
    if (f.want.date && now.some((v) => v.date !== f.want!.date)) todo.push("Change the date");
    if (f.want.notParty && now.some((v) => v.party === f.want!.notParty)) todo.push("Change the party");
  }
  return todo.length ? todo.join(" · ") : null;
}

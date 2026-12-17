/* ---------------------------------------------------------------------------
 * TRANSPORT EXPENSES — the transporter's bill, split by litres (the
 * Transportation Expense PRD). Pure and client-safe: the add-bill dialog
 * previews with these functions and the server writes what they return, so
 * the split on the screen is the split that is saved.
 *
 * One bill is one vehicle that left on one day. Only PAID freight is a company
 * expense — To Pay (the customer pays the transporter) and TBB are shown and
 * never counted. The bill is shared over the ORDER LINES on the vehicle by
 * dispatched litres only, with `allocateByLitres` (largest remainder), so the
 * shares add up to the bill to the paisa.
 * ------------------------------------------------------------------------- */

import { allocateByLitres, type Allocation } from "./transport-cost";
import { freightKey, isPaidFreight } from "./logistics";
import { fd, fdLong } from "../ui";

export const PAYMENT_MODES = ["bank", "upi", "cash"] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];
export const PAYMENT_MODE_LABEL: Record<PaymentMode, string> = { bank: "Bank", upi: "UPI", cash: "Cash" };

export type FreightBillStatus = "pending" | "paid" | "deleted";

/** "TB-1041". */
export const freightBillNo = (n: number) => `TB-${n}`;

/** "TB-1041 · LR 88213". */
export const freightBillName = (n: number, lrNo: string) => `${freightBillNo(n)} · LR ${lrNo}`;

/** Why a dispatched order line is, or is not, part of a transport bill. */
export type LineEligibility = { ok: true } | { ok: false; why: string; kind: "to_pay" | "tbb" | "unknown" | "taken" | "no_litres" };

export function lineEligibility(l: { freightTerm: string | null; litres: number | null; takenBy: string | null }): LineEligibility {
  if (l.takenBy) return { ok: false, kind: "taken", why: `Already on ${l.takenBy}` };
  const k = freightKey(l.freightTerm);
  if (k === "to_pay") return { ok: false, kind: "to_pay", why: "To Pay · customer pays" };
  if (k === "tbb") return { ok: false, kind: "tbb", why: "TBB · not a company expense" };
  if (!isPaidFreight(l.freightTerm)) return { ok: false, kind: "unknown", why: "Freight not set as Paid" };
  if (l.litres == null || !(l.litres > 0)) return { ok: false, kind: "no_litres", why: "No litres on this line" };
  return { ok: true };
}

/** The split itself: the bill over the ticked lines, by litres. */
export function splitBill(amountPaise: number, lines: { orderId: string; litres: number | null }[]): Allocation {
  return allocateByLitres(
    amountPaise,
    lines.map((l) => ({ id: l.orderId, litres: l.litres })),
    { allowZero: true },
  );
}

export type CommonRow = { id: string; label: string; litres: number | null };
export type CommonShare = { ok: true; shares: Map<string, number> } | { ok: false; reason: string };

/**
 * One transporter's single invoice shared over its LRs by litres — the same
 * largest-remainder split a bill uses over its lines, so the LR amounts add
 * up to the common amount to the paisa. Each LR is then saved as its own bill
 * and split over its own lines as ever; this only fills in the amounts. An LR
 * with no eligible litres is named and refuses the split rather than being
 * left out or given a made-up share.
 */
export function shareCommonAmount(totalPaise: number | null, rows: CommonRow[]): CommonShare {
  if (totalPaise == null) return { ok: false, reason: "Type the common amount first." };
  if (!rows.length) return { ok: false, reason: "There is no LR to share the amount over." };
  const none = rows.filter((r) => r.litres == null || !(r.litres > 0));
  if (none.length) return { ok: false, reason: `${none.map((r) => r.label).join(", ")} ${none.length === 1 ? "has" : "have"} no eligible litres — tick a Paid line on ${none.length === 1 ? "it" : "them"} first.` };
  const a = allocateByLitres(
    totalPaise,
    rows.map((r) => ({ id: r.id, litres: r.litres })),
  );
  if (!a.ok) return { ok: false, reason: a.reason };
  return { ok: true, shares: new Map(a.rows.map((x) => [x.id, x.amountPaise])) };
}

/** Rupees as typed ("1,000", "₹ 1000.50") to paise; null where it is blank or not an amount. ₹0 is an amount. */
export function paiseFromRupees(v: string): number | null {
  const t = v.replace(/[,₹\s]/g, "");
  if (!/^\d+(\.\d{0,2})?$/.test(t)) return null;
  const p = Math.round(Number(t) * 100);
  return p >= 0 ? p : null;
}

export type BillInput = {
  lrNo: string;
  billDate: string;
  transporter: string;
  vehicleNo: string;
  dispatchOn: string;
  amountPaise: number | null;
  orderIds: string[];
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Field problems with a bill before it is saved, keyed by field. Empty when it may be saved. */
export function billProblems(b: BillInput, today: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!b.lrNo.trim()) out.lrNo = "Write the bill or LR number.";
  if (!DAY.test(b.billDate)) out.billDate = "Pick the bill date.";
  else if (b.billDate > today) out.billDate = "The bill date cannot be in the future.";
  if (!b.transporter.trim()) out.transporter = "Pick the transporter.";
  /* The vehicle number is optional: many dispatches carry none. The day it left is not. */
  if (!DAY.test(b.dispatchOn)) out.dispatchOn = "Pick the day it left.";
  if (b.amountPaise == null || !Number.isInteger(b.amountPaise) || b.amountPaise < 0) out.amount = "Enter the total amount on the bill.";
  if (!b.orderIds.length) out.orderIds = "Tick at least one Paid-freight dispatch on the vehicle.";
  return out;
}

/* ------------------------------------------------- when the split went stale */

export type StoredShare = { orderId: string; litres: number };
export type LineNow = { orderId: string; litres: number | null; freightTerm: string | null; gone: boolean };

export type ShareChange = { orderId: string; was: number; now: number | null; why: "litres" | "gone" | "not_paid" };

/**
 * The shares whose order line no longer matches what it was split on: its
 * litres were corrected, it was cancelled or undone, or it stopped being Paid
 * freight. Any one of these means the bill must be split again before it is
 * paid — paying on a stale split would put the wrong cost on the order.
 */
export function staleShares(stored: StoredShare[], now: Map<string, LineNow>): ShareChange[] {
  const out: ShareChange[] = [];
  for (const s of stored) {
    const n = now.get(s.orderId);
    if (!n || n.gone) out.push({ orderId: s.orderId, was: s.litres, now: null, why: "gone" });
    else if (!isPaidFreight(n.freightTerm)) out.push({ orderId: s.orderId, was: s.litres, now: n.litres, why: "not_paid" });
    /* Compared in hundredths of a litre — the precision the share was STORED
       at (allocateByLitres keeps two decimals). Compared at three, a 375 ml
       can stored as 0.38 never matched its live 0.375, so the bill was stale
       for ever and re-splitting stored the same 0.38 again. */
    else if (n.litres == null || Math.round(n.litres * 100) !== Math.round(s.litres * 100)) out.push({ orderId: s.orderId, was: s.litres, now: n.litres, why: "litres" });
  }
  return out;
}

/* ------------------------------------------------- what may be done, and why not */

export function editRefusal(status: FreightBillStatus): string | null {
  if (status === "paid") return "This bill is paid. Undo the payment first to change it.";
  if (status === "deleted") return "This bill was deleted.";
  return null;
}

export function markPaidRefusal(status: FreightBillStatus, stale: number, oldPaid = false): string | null {
  if (status !== "pending") return status === "paid" ? "This bill is already paid." : "This bill was deleted.";
  if (oldPaid) return "A dispatch on this bill was already paid on the old Trips & freight tab. Check it before paying again.";
  if (stale) return "A dispatch on this bill changed since it was split. Split it again before paying.";
  return null;
}

export function undoPaymentRefusal(status: FreightBillStatus, manager: boolean): string | null {
  if (!manager) return "Only a manager can undo a payment.";
  if (status !== "paid") return "Only a paid bill can be moved back to pending.";
  return null;
}

/**
 * What stops an amount-only correction, keyed by field; empty when it may be
 * saved. Shared by the Edit amount dialog and the server, so the button is
 * enabled exactly when the server would accept the save.
 */
export function amountEditProblems(newPaise: number | null, currentPaise: number, reason: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (newPaise == null || !Number.isInteger(newPaise) || newPaise <= 0) out.amount = "Enter the amount as printed on the transporter's bill.";
  else if (newPaise === currentPaise) out.amount = "This is the amount the bill already has.";
  if (reason.trim().length < 3) out.reason = "Say why the amount is changed.";
  return out;
}

/** Paise per litre, unrounded; null with no litres. */
export const costPerLitrePaise = (amountPaise: number, litres: number): number | null => (litres > 0 ? amountPaise / litres : null);

/* ---------------------------------------------------------------- invoice dates */

/** The invoice dates behind one transport bill: the earliest, the latest, and how many of its sales bills have none. */
export type InvoiceDates = { from: string | null; to: string | null; missing: number };

/**
 * Counted per SALES BILL, not per order line: three lines of one undated
 * invoice are one missing date. Only recorded invoice dates are read — a bill
 * with none stays blank, never filled from the dispatch or the bill date.
 */
export function invoiceDates(lines: { orderId: string; billNo: string | null; invoiceDate?: string | null }[]): InvoiceDates {
  const bills = new Map<string, string | null>();
  for (const l of lines) {
    const k = l.billNo?.trim().toUpperCase() || `order:${l.orderId}`;
    bills.set(k, bills.get(k) ?? l.invoiceDate ?? null);
  }
  const dated = [...bills.values()].filter((d): d is string => !!d).sort();
  return { from: dated[0] ?? null, to: dated[dated.length - 1] ?? null, missing: bills.size - dated.length };
}

/**
 * The one sales invoice date a set of sales bills shares, or null. Null where they
 * carry different dates or any of them has none recorded — nothing picks one of
 * several, or guesses a missing one. Shown in Enter the bill; never saved.
 */
export function singleInvoiceDate(lines: { orderId: string; billNo: string | null; invoiceDate?: string | null }[]): string | null {
  const d = invoiceDates(lines);
  return d.from && d.from === d.to && !d.missing ? d.from : null;
}

/**
 * Whether a row belongs to the month picked on Bill to enter or To pay. It belongs where any of its sales
 * bills was invoiced in that month; where none has an invoice date recorded, `fallback` (the dispatch day,
 * or the transport bill's own date) decides, so an undated row can still be found. No month is every row.
 */
export function inFreightMonth(month: string | null, invoiceDays: (string | null | undefined)[], fallback: string): boolean {
  if (!month) return true;
  const dated = invoiceDays.filter((d): d is string => !!d);
  return (dated.length ? dated : [fallback]).some((d) => d.startsWith(`${month}-`));
}

/** "30 Oct", "30 Oct – 3 Nov", "30 Dec 2026 – 3 Jan 2027", with "· 1 missing" where some have none, and "—" where none do. */
export function invoiceDatesText(d: InvoiceDates): string {
  if (!d.from || !d.to) return "—";
  const f = d.from.slice(0, 4) === d.to.slice(0, 4) ? fd : fdLong;
  const text = d.from === d.to ? fd(d.from) : `${f(d.from)} – ${f(d.to)}`;
  return d.missing ? `${text} · ${d.missing} missing` : text;
}

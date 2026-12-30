/* ---------------------------------------------------------------------------
 * ADD CN — the rules of a credit note split across bills and SKUs.
 *
 * Pure and client-safe: the form draws its totals and warnings from these, and
 * the service refuses on the same ones. Money is paise. Every figure here
 * includes GST, because that is what a bill and its balance hold.
 * ------------------------------------------------------------------------- */

import { money } from "../format";

export const CN_REASONS = [
  { code: "payment_discount", label: "Immediate payment discount", category: "Billing Issue" },
  { code: "rate_difference", label: "Rate difference / rate discount", category: "Price Issue" },
  { code: "scheme", label: "Sales promotion / scheme", category: "Other" },
  { code: "quantity_discount", label: "Quantity / target achievement discount", category: "Other" },
  { code: "damaged_packaging", label: "Damaged / leaking packaging", category: "Leakage / Packaging" },
  { code: "quality", label: "Quality complaint", category: "Product Quality" },
  { code: "short_supply", label: "Short supply / short quantity", category: "Short Quantity" },
  { code: "wrong_material", label: "Wrong material supplied", category: "Wrong Product" },
  { code: "freight", label: "Freight / transport reimbursement", category: "Transport Issue" },
  { code: "billing_error", label: "Billing error (wrong rate, quantity or GST)", category: "Billing Issue" },
  { code: "other", label: "Other", category: "Other" },
] as const;

export type CnReasonCode = (typeof CN_REASONS)[number]["code"];
export const cnReason = (code: string) => CN_REASONS.find((r) => r.code === code) ?? null;

/** The rate a line carries: billed against net, snapped to a GST rate; 18% where nothing says. */
export function gstBpOf(amount: number, netAmount?: number): number {
  if (!netAmount || netAmount <= 0 || amount <= 0) return 1800;
  const bp = (amount / netAmount - 1) * 10000;
  return [0, 500, 1200, 1800, 2800].reduce((best, r) => (Math.abs(r - bp) < Math.abs(best - bp) ? r : best), 1800);
}

/** The GST-exclusive part — what a line's margin gives back. */
export const exGst = (paise: number, gstBp: number) => Math.round((paise * 10000) / (10000 + gstBp));

export type CnSku = { product: string | null; billedPaise: number; gstBp: number };

export type CnBill = {
  id: string;
  billNo: string;
  billDate: string;
  amount: number;
  /** Amount less confirmed money. */
  open: number;
  /** Already asked for on credit notes waiting for approval or Tally. */
  held: number;
  unstated: boolean;
  skus: CnSku[];
};

export type CnLineInput = { billId: string; product: string | null; mode: "amount" | "percent"; value: number };

export type CnLine = CnLineInput & { billedPaise: number; gstBp: number; amountPaise: number };

export type CnBillShare = { billId: string; billNo: string; share: number; available: number; onAccount: number };

export type CnCheck = { lines: CnLine[]; bills: CnBillShare[]; total: number; errors: string[] };

export const skuKey = (billId: string, product: string | null) => `${billId}|${product ?? ""}`;

export function lineAmount(mode: "amount" | "percent", value: number, billedPaise: number): number {
  return mode === "percent" ? Math.round((billedPaise * value) / 10000) : Math.round(value);
}

/** Everything that decides whether the breakup may be saved. */
export function checkCreditNote(input: {
  reason: string;
  remarks: string;
  lines: CnLineInput[];
  /** The selected bills, with their SKUs. */
  bills: CnBill[];
  keepExcess: boolean;
}): CnCheck {
  const errors: string[] = [];
  if (!cnReason(input.reason)) errors.push("Choose a CN reason.");
  if (input.reason === "other" && !input.remarks.trim()) errors.push("Remarks are required when the reason is Other.");
  if (!input.bills.length) errors.push("Choose at least one bill.");
  if (!input.lines.length) errors.push("Add at least one SKU line.");

  const seen = new Set<string>();
  const lines: CnLine[] = [];
  for (const [i, l] of input.lines.entries()) {
    const row = `Row ${i + 1}`;
    const bill = input.bills.find((b) => b.id === l.billId);
    const sku = bill?.skus.find((s) => s.product === l.product);
    if (!bill || !sku) {
      errors.push(`${row}: choose a bill and SKU.`);
      continue;
    }
    const key = skuKey(l.billId, l.product);
    if (seen.has(key)) errors.push(`${row}: ${l.product ?? "the whole bill"} on ${bill.billNo} is already listed.`);
    seen.add(key);
    const amountPaise = Number.isFinite(l.value) ? lineAmount(l.mode, l.value, sku.billedPaise) : 0;
    if (!(amountPaise > 0)) errors.push(`${row}: enter ${l.mode === "percent" ? "a percentage" : "an amount"} above zero.`);
    else if (l.mode === "percent" && l.value > 10000) errors.push(`${row}: a percentage cannot be above 100.`);
    else if (amountPaise > sku.billedPaise) errors.push(`${row}: ${money(amountPaise)} is more than the ${money(sku.billedPaise)} billed.`);
    lines.push({ ...l, billedPaise: sku.billedPaise, gstBp: sku.gstBp, amountPaise: Math.max(0, amountPaise) });
  }

  const bills = input.bills.map((b) => {
    const share = lines.filter((l) => l.billId === b.id).reduce((s, l) => s + l.amountPaise, 0);
    const available = Math.max(0, b.open - b.held);
    const onAccount = Math.max(0, share - available);
    if (share === 0) errors.push(`${b.billNo} has no amount against it.`);
    if (share > b.amount) errors.push(`${b.billNo}: ${money(share)} is more than the bill's ${money(b.amount)}.`);
    else if (onAccount > 0 && !input.keepExcess) errors.push(`${b.billNo}: only ${money(available)} is open. Lower the amount, or keep the excess on account.`);
    return { billId: b.id, billNo: b.billNo, share, available, onAccount };
  });

  return { lines, bills, total: lines.reduce((s, l) => s + l.amountPaise, 0), errors };
}

/** One discount spread over every SKU by billed value; the last row takes the rounding. */
export function splitAcross(bills: CnBill[], how: { mode: "amount" | "percent"; value: number }): CnLineInput[] {
  const all = bills.flatMap((b) => b.skus.map((s) => ({ billId: b.id, product: s.product, billed: s.billedPaise })));
  if (how.mode === "percent") return all.map((s) => ({ billId: s.billId, product: s.product, mode: "percent" as const, value: how.value }));
  const total = all.reduce((s, x) => s + x.billed, 0);
  if (total <= 0) return [];
  let left = Math.round(how.value);
  return all.map((s, i) => {
    const value = i === all.length - 1 ? left : Math.round((how.value * s.billed) / total);
    left -= value;
    return { billId: s.billId, product: s.product, mode: "amount" as const, value };
  });
}

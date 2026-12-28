import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { vendorPayoutPayments, vendorPayouts } from "@/db/schema";

/* ---------------------------------------------------------------------------
 * PAYMENTS AGAINST A PAYOUT, and the payout's own paid figures rebuilt from
 * them. Every writer — Cash flow, the bank statement, Tally — comes through
 * here, inside its own transaction and with its own audit row.
 * ------------------------------------------------------------------------- */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type PayoutPaymentInput = {
  paidOn: string;
  amountPaise: number;
  mode: string | null;
  reference: string | null;
  closes?: boolean;
  source: "manual" | "bank" | "tally";
  tallyCompany?: string;
  tallyGuid?: string | null;
};

/** The payout locked for a payment, or null. */
export async function lockPayout(tx: Tx, payoutId: string) {
  const [p] = await tx.select().from(vendorPayouts).where(eq(vendorPayouts.id, payoutId)).for("update");
  return p ?? null;
}

export async function addPayoutPayments(tx: Tx, payoutId: string, rows: PayoutPaymentInput[], byId: string | null) {
  if (rows.length) await tx.insert(vendorPayoutPayments).values(rows.map((r) => ({ id: `vpp_${randomUUID().slice(0, 12)}`, payoutId, createdById: byId, ...r })));
}

/** Rebuilds status, paid amount and the last payment's details. A cancelled payout is left alone. */
export async function restatePayout(tx: Tx, payoutId: string, byId: string | null): Promise<{ status: string; paidPaise: number }> {
  const [[p], rows] = await Promise.all([
    tx.select().from(vendorPayouts).where(eq(vendorPayouts.id, payoutId)),
    tx.select().from(vendorPayoutPayments).where(and(eq(vendorPayoutPayments.payoutId, payoutId), isNull(vendorPayoutPayments.voidedAt))).orderBy(vendorPayoutPayments.paidOn, vendorPayoutPayments.createdAt, vendorPayoutPayments.id),
  ]);
  const paidPaise = rows.reduce((t, r) => t + r.amountPaise, 0);
  if (p.status === "cancelled") return { status: p.status, paidPaise };
  const paid = rows.length > 0 && (rows.some((r) => r.closes) || paidPaise >= p.amountPaise);
  const last = rows[rows.length - 1];
  const status = paid ? "paid" : p.status === "paid" ? "open" : p.status;
  await tx
    .update(vendorPayouts)
    .set({
      status,
      ...(paid ? { holdReason: null } : {}),
      paidOn: last?.paidOn ?? null,
      paidAmountPaise: rows.length ? paidPaise : null,
      paymentMode: last?.mode ?? null,
      paymentReference: last?.reference ?? null,
      paidById: last?.createdById ?? null,
      updatedAt: new Date(),
      ...(byId ? { updatedById: byId } : {}),
    })
    .where(eq(vendorPayouts.id, payoutId));
  return { status, paidPaise };
}

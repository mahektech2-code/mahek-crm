import { roundedTotal } from "@/lib/bill-round";

/* WHAT AN ORDER'S BILL SAYS, for the top of its pop-up. Pure. */

export type BillLine = {
  /** The line is in order details: it is on a bill. */
  billed: boolean;
  cancelled: boolean;
  billNo: string | null;
  billDate: string | null;
  /** The line's value with GST and freight; null where it cannot be worked out. */
  finalPaise: number | null;
};

/**
 * Read off the BILLED lines only, so an order not billed (or whose billing was
 * undone) says nothing at all. The amount is the order's lines added up and
 * rounded once — the same figure as Billing & dispatch's Bill total — and is
 * null where any billed line has no value: part of a bill is not its total.
 */
export function billSummary(lines: readonly BillLine[]): { billNo: string | null; billDate: string | null; totalPaise: number | null } {
  const billed = lines.filter((l) => l.billed && !l.cancelled);
  if (!billed.length) return { billNo: null, billDate: null, totalPaise: null };
  return {
    billNo: billed.find((l) => l.billNo)?.billNo ?? null,
    billDate: billed.find((l) => l.billDate)?.billDate ?? null,
    totalPaise: billed.some((l) => l.finalPaise == null) ? null : roundedTotal(billed.reduce((n, l) => n + l.finalPaise!, 0)),
  };
}

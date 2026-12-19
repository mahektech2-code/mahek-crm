/* ---------------------------------------------------------------------------
 * DRUMS COUNTED FROM WHAT WAS USED. PURE: no I/O.
 *
 * A lot brought `drums` drums holding `lotQty` of stock. Nothing records which
 * drum a batch drew from, so a drum is empty once a whole drum's share has
 * been used — rounded DOWN, so a part-used drum is never called empty. Both
 * quantities are in the lot's STOCK unit (the one SFG lines consume in), never
 * the GRN's kilograms. Only consumption counts: a transfer, a return to the
 * supplier and a stock adjustment are not material being used up.
 * ------------------------------------------------------------------------- */

/** Three-decimal quantities add up with float dust; 200 × 3 must read as 3 drums. */
const EPS = 1e-6;

export function emptiedDrums(lot: { lotQty: number; drums: number; consumed: number }): number {
  const { lotQty, drums, consumed } = lot;
  if (!(lotQty > 0) || !Number.isInteger(drums) || drums <= 0 || !(consumed > 0)) return 0;
  /* A lot used to the end has emptied every drum, whatever the division says. */
  if (consumed >= lotQty - EPS) return drums;
  return Math.min(drums, Math.floor((consumed * drums) / lotQty + EPS));
}

/** Drums that emptied AFTER the count day: what was already empty then is inside the physical count. */
export function emptiedSince(lot: { lotQty: number; drums: number; consumed: number; consumedAtCount: number }): number {
  return Math.max(0, emptiedDrums(lot) - emptiedDrums({ ...lot, consumed: lot.consumedAtCount }));
}

/**
 * A return to a supplier takes that supplier's own empties first, and only the
 * excess from Mahek's own of the same type and godown. Short of both, nothing goes.
 */
export function returnSplit(qty: number, supplierEmpty: number, mahekEmpty: number): { ok: true; fromSupplier: number; fromMahek: number } | { ok: false; error: string } {
  if (!Number.isInteger(qty) || qty <= 0) return { ok: false, error: "Enter how many drums, a whole number above 0." };
  const fromSupplier = Math.min(qty, Math.max(0, supplierEmpty));
  const fromMahek = qty - fromSupplier;
  if (fromMahek > Math.max(0, mahekEmpty)) {
    return { ok: false, error: `Only ${Math.max(0, supplierEmpty)} of this supplier's drums and ${Math.max(0, mahekEmpty)} of Mahek's are empty — you entered ${qty}.` };
  }
  return { ok: true, fromSupplier, fromMahek };
}

/** Positive: still to be returned. Negative: returned in excess, set against what arrives next. */
export const supplierBalance = (received: number, returned: number): number => received - returned;

/** Of a supplier's newly emptied drums, how many become Mahek's in place of the ones Mahek lent them. */
export function reclaimed(newlyEmpty: number, stillLent: number): number {
  return Math.max(0, Math.min(newlyEmpty, stillLent));
}

/** Null where a Naked line may be saved; else the sentence that stops it. */
export function nakedShortfall(typeLabel: string, available: number, required: number): string | null {
  if (required <= available) return null;
  return `Insufficient Empty ${typeLabel} Stock. Available: ${Math.max(0, available)}, Required: ${required}. GRN cannot be saved.`;
}

export type TareConfidence = "Unknown" | "Low Confidence" | "Estimated" | "Fully Measured";

/** The lot's tare difference, stretched from the drums weighed to every drum. Unknown, never zero, where none was. */
export function tareEstimate(declaredKg: number | null, weighedKg: number[], totalDrums: number): { averageKg: number | null; differenceKg: number | null; coveragePct: number; confidence: TareConfidence } {
  const n = weighedKg.length;
  const coveragePct = totalDrums > 0 ? Math.min(100, Math.round((n / totalDrums) * 100)) : 0;
  if (!n || totalDrums <= 0) return { averageKg: null, differenceKg: null, coveragePct: 0, confidence: "Unknown" };
  const averageKg = Math.round((weighedKg.reduce((a, b) => a + b, 0) / n) * 1000) / 1000;
  const differenceKg = declaredKg == null ? null : Math.round((averageKg - declaredKg) * totalDrums * 1000) / 1000;
  const confidence: TareConfidence = n >= totalDrums ? "Fully Measured" : coveragePct >= 30 ? "Estimated" : "Low Confidence";
  return { averageKg, differenceKg, coveragePct, confidence };
}

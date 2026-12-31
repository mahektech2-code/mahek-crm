/* Litre targets by brand line. PURE: figures in, figures out. */

/** Share of a month's target that should be done by now, by working days. */
export function dueTillDate(target: number, elapsed: number, total: number): number | null {
  if (target <= 0 || total <= 0) return null;
  return Math.round((target * Math.min(Math.max(elapsed, 0), total)) / total);
}

/** Cans of the usual pack that make up a quantity, or null with no pack known. */
export function cansOf(millilitres: number, packMillilitres: number | null): number | null {
  return packMillilitres && packMillilitres > 0 ? Math.round(millilitres / packMillilitres) : null;
}

/** "1,200 L", "7.5 L". */
export function litresLabel(millilitres: number): string {
  return `${(millilitres / 1000).toLocaleString("en-IN", { maximumFractionDigits: 1 })} L`;
}

/**
 * The figure an uplift starts a brand line from: the average of the months
 * given, zero months included, lifted and rounded to whole cans.
 */
export function upliftedMillilitres(months: number[], percent: number, packMillilitres: number | null): number {
  if (!months.length) return 0;
  const avg = months.reduce((a, b) => a + b, 0) / months.length;
  const raw = avg * (1 + percent / 100);
  if (raw <= 0) return 0;
  const pack = packMillilitres && packMillilitres > 0 ? packMillilitres : 1000;
  return Math.max(1, Math.round(raw / pack)) * pack;
}

/** What the screens send and store: litres asked of one brand line. */
export type BrandLitres = { brandId: string; millilitres: number };

export type BrandFigures = { target: number; achieved: number; pack: number | null };

/** One account's brand lines, added up. The gap counts only lines that were asked. */
export function brandTotals(lines: BrandFigures[]) {
  let target = 0;
  let achieved = 0;
  let gap = 0;
  let cans = 0;
  for (const l of lines) {
    target += l.target;
    achieved += l.achieved;
    gap += l.target ? Math.max(0, l.target - l.achieved) : 0;
    cans += l.target ? (cansOf(l.target, l.pack) ?? 0) : 0;
  }
  return { target, achieved, gap, cans };
}

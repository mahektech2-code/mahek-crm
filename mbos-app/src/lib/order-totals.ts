/**
 * The three figures on the order screen's bar: products, cans and litres. PURE.
 *
 * A line with no quantity yet is not on the order. Litres are null where ANY
 * counted line has no pack size — a total that quietly left one out would look
 * complete and be wrong.
 */
export function orderTotals(lines: { cans: number; millilitresPerCan: number | null }[]): {
  items: number;
  cans: number;
  litres: number | null;
} {
  const counted = lines.filter((l) => l.cans > 0);
  return {
    items: counted.length,
    cans: counted.reduce((n, l) => n + l.cans, 0),
    litres: counted.some((l) => l.millilitresPerCan == null)
      ? null
      : counted.reduce((n, l) => n + l.cans * (l.millilitresPerCan as number), 0) / 1000,
  };
}

/** "1.5 L", "20 L" — one decimal where there is one. */
export function litresLabel(litres: number): string {
  const r = Math.round(litres * 10) / 10;
  return (Number.isInteger(r) ? String(r) : r.toFixed(1)) + ' L';
}

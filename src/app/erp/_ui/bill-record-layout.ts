/* ---------------------------------------------------------------------------
 * WHERE EACH OF A BILLS LOT'S FACTS SITS in its pop-up — the order line's
 * layout (`order-record-layout.ts`) given to Purchase → Bills. It only PLACES
 * what the record dialog is given: nothing is renamed, and nothing with a
 * value is dropped. A label named nowhere here (a field added tomorrow) lands
 * in the last card, so it can never fall out of the record. A fact with no
 * value is left out. Pure; `bill-record-layout.test.ts` pins it.
 * ------------------------------------------------------------------------- */

import type { OrderLayout, PlacedFact } from "./order-record-layout";

/** The left strip, first part: who the bill is from, which lot it is and what it comes to. */
const SUMMARY = ["Party", "Lot no", "PR · PO", "Received", "Bill no", "Invoice date", "Amount"];

/** The left strip, below the summary: where the lot stands. */
const OTHER = ["Inventory", "Godown", "Company", "Status"];

/** A card's facts in reading order, each with how many of the four columns it takes. */
type Placed = [label: string, span?: 2 | 4];

const QUANTITY: Placed[] = [
  ["Quantity"],
  ["Unit"],
  ["Drums"],
  ["Density"],
  ["In litre"],
  ["Litres per drum"],
  ["Available litres"],
  ["Feed-adjusted litre"],
];

const MONEY: Placed[] = [
  ["PO rate"],
  ["Rate"],
  ["GST %"],
  ["Litre rate"],
  ["Sub total"],
  ["GST amount"],
  ["Amount + GST"],
  ["Feed-adjusted amount"],
  ["This bill final amount", 2],
];

const LANDING: Placed[] = [["Material cost"], ["Transport (share)"], ["Other inward cost (share)"], ["Landing cost"]];

const ITEM: Placed[] = [
  ["Material type"],
  ["Item code"],
  ["Short label name"],
  ["Party code"],
  ["PR no"],
  ["PO"],
  ["PR / bill"],
  ["GSTIN"],
  ["Notes", 4],
  ["Remark", 4],
];

const empty = (f: { v?: string }) => f.v === "—" || f.v === "";

export function billLayout<F extends { l: string; v?: string }>(facts: readonly F[]): OrderLayout<F> {
  const left = new Set(facts.filter((f) => !empty(f)));
  const take = (label: string): F[] => {
    const found = [...left].filter((f) => f.l.toLowerCase() === label.toLowerCase());
    for (const f of found) left.delete(f);
    return found;
  };
  const place = (spec: Placed[]): PlacedFact<F>[] => spec.flatMap(([label, span]) => take(label).map((fact) => ({ fact, span: span ?? 1 })));
  const summary = SUMMARY.flatMap(take);
  const other = OTHER.flatMap(take);
  const quantity = place(QUANTITY);
  const money = place(MONEY);
  const landing = place(LANDING);
  const item = place(ITEM);
  const rest: PlacedFact<F>[] = [...left].map((fact) => ({ fact, span: 2 }));
  return {
    summary,
    other,
    cards: [
      { title: "Quantity", facts: quantity },
      { title: "Rate & amount", facts: money },
      { title: "Landing cost", facts: landing },
      { title: "Item & party", facts: [...item, ...rest] },
    ].filter((c) => c.facts.length),
  };
}

/* ---------------------------------------------------------------------------
 * WHERE EACH OF AN EXPECTED-AT-THE-GATE LINE'S FACTS SITS in its pop-up — the
 * order line's layout (`order-record-layout.ts`) given to Purchase → Goods in.
 * It only PLACES what the record dialog is given: nothing is renamed, and
 * nothing with a value is dropped. A label named nowhere here (a field added
 * tomorrow) lands in the last card, so it can never fall out of the record. A
 * fact with no value is left out. The group line ("14 open lines · 13 late")
 * has no label of its own and keeps none. Pure; `goods-in-record-layout.test.ts`
 * pins it.
 * ------------------------------------------------------------------------- */

import type { OrderLayout, PlacedFact } from "./order-record-layout";

/** The left strip: which PO, from whom, and what kind of item. */
const SUMMARY = ["PO", "Supplier", "Category"];

/** A card's facts in reading order, each with how many of the four columns it takes. */
type Placed = [label: string, span?: 2 | 4];

const QUANTITY: Placed[] = [["Ordered"], ["Received"], ["Received so far"], ["Still to come"]];

const DELIVERY: Placed[] = [["Due"], ["Deliver to"], ["From", 2], ["", 4]];

const empty = (f: { v?: string }) => f.v === "—" || f.v === "";

export function goodsInLayout<F extends { l: string; v?: string }>(facts: readonly F[]): OrderLayout<F> {
  const left = new Set(facts.filter((f) => !empty(f)));
  const take = (label: string): F[] => {
    const found = [...left].filter((f) => f.l.toLowerCase() === label.toLowerCase());
    for (const f of found) left.delete(f);
    return found;
  };
  const place = (spec: Placed[]): PlacedFact<F>[] => spec.flatMap(([label, span]) => take(label).map((fact) => ({ fact, span: span ?? 1 })));
  const summary = SUMMARY.flatMap(take);
  const quantity = place(QUANTITY);
  const delivery = place(DELIVERY);
  const rest: PlacedFact<F>[] = [...left].map((fact) => ({ fact, span: 2 }));
  return {
    summary,
    other: [],
    cards: [
      { title: "Quantity", facts: quantity },
      { title: "Delivery", facts: [...delivery, ...rest] },
    ].filter((c) => c.facts.length),
  };
}

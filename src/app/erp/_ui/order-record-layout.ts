/* ---------------------------------------------------------------------------
 * WHERE EACH OF AN ORDER LINE'S FACTS SITS in its pop-up. It only PLACES what
 * the record dialog already shows: nothing is added, dropped or renamed. A
 * label named nowhere here (a field added tomorrow) lands in the last card, so
 * it can never fall out of the record. Pure; `order-record-layout.test.ts`
 * pins both halves.
 * ------------------------------------------------------------------------- */

/** The left strip: which order this is, where each of its statuses stands, and — under Dispatch — who it goes to and on what price. */
const RAIL = ["Order no", "Order date", "Order", "Production", "Billing", "Dispatch", "Delivery party", "Freight charged to the customer", "Price list", "Logistics"];

/** A card's facts in reading order, each with how many of the four columns it takes. */
type Placed = [label: string, span?: 2 | 4];

const GOODS: Placed[] = [
  ["Billing party", 2],
  ["Description of goods", 4],
  ["Order qty"],
  ["Boxes"],
  ["Weight"],
  ["Type"],
  ["Rate"],
  ["Discount %"],
  ["Rate 2 (live price list)", 2],
];

const DISPATCH: Placed[] = [["Allocation"], ["Allocated", 2], ["Stickers"], ["Godown"], ["Transporter"], ["City"], ["Area"], ["Dispatch on"]];

const CHECKS: Placed[] = [
  ["Received by"],
  ["Order received by"],
  ["Order verified", 2],
  ["Party status"],
  ["Tally invoice no"],
  ["Invoice date"],
  ["Tally invoice", 2],
  ["Invoice check", 2],
  ["Moved out of", 2],
  ["Continued on", 2],
  ["Checks", 4],
  ["Check history", 4],
  ["Standing instructions", 4],
  ["Remark / customer instructions", 4],
];

export type PlacedFact<F> = { fact: F; span: 1 | 2 | 4 };
export type OrderLayout<F> = { rail: F[]; cards: { title: string; facts: PlacedFact<F>[] }[] };

export function orderLayout<F extends { l: string }>(facts: readonly F[]): OrderLayout<F> {
  const left = new Set(facts);
  const take = (label: string): F[] => {
    const found = [...left].filter((f) => f.l.toLowerCase() === label.toLowerCase());
    for (const f of found) left.delete(f);
    return found;
  };
  const place = (spec: Placed[]): PlacedFact<F>[] => spec.flatMap(([label, span]) => take(label).map((fact) => ({ fact, span: span ?? 1 })));
  const rail = RAIL.flatMap(take);
  const goods = place(GOODS);
  const dispatch = place(DISPATCH);
  const checks = place(CHECKS);
  const rest: PlacedFact<F>[] = [...left].map((fact) => ({ fact, span: 2 }));
  return {
    rail,
    cards: [
      { title: "Goods", facts: goods },
      { title: "Allocation & dispatch", facts: dispatch },
      { title: "Source & checks", facts: [...checks, ...rest] },
    ].filter((c) => c.facts.length),
  };
}

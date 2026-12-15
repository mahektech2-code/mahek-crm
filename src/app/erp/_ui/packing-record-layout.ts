/* ---------------------------------------------------------------------------
 * WHERE EACH OF A PACKING LINE'S FACTS SITS in its pop-up — the order line's
 * layout (`order-record-layout.ts`) given to Production → Packing batches. It
 * only PLACES what the record dialog is given: nothing is renamed, and nothing
 * with a value is dropped. A label named nowhere here (a field added tomorrow)
 * lands in the last card, so it can never fall out of the record. A fact with
 * no value is left out. Pure; `packing-record-layout.test.ts` pins it.
 * ------------------------------------------------------------------------- */

import type { OrderLayout, PlacedFact } from "./order-record-layout";

/** The left strip, first part: which batch, when, from which lot and where. */
const SUMMARY = ["Batch no", "Date", "FG lot", "Godown"];

/** The left strip, below the summary: whether the batch's cans add up to its boxes. */
const OTHER = ["Validation"];

/** A card's facts in reading order, each with how many of the four columns it takes. */
type Placed = [label: string, span?: 2 | 4];

const CANS: Placed[] = [["Boxes"], ["Cans"], ["Total cans"], ["Remaining cans"]];

const MATERIAL: Placed[] = [["Box type", 2], ["Empty boxes"], ["Packing costing"]];

const NOTES: Placed[] = [["Remarks", 4]];

const empty = (f: { v?: string }) => f.v === "—" || f.v === "";

export function packingLayout<F extends { l: string; v?: string }>(facts: readonly F[]): OrderLayout<F> {
  const left = new Set(facts.filter((f) => !empty(f)));
  const take = (label: string): F[] => {
    const found = [...left].filter((f) => f.l.toLowerCase() === label.toLowerCase());
    for (const f of found) left.delete(f);
    return found;
  };
  const place = (spec: Placed[]): PlacedFact<F>[] => spec.flatMap(([label, span]) => take(label).map((fact) => ({ fact, span: span ?? 1 })));
  const summary = SUMMARY.flatMap(take);
  const other = OTHER.flatMap(take);
  const cans = place(CANS);
  const material = place(MATERIAL);
  const notes = place(NOTES);
  const rest: PlacedFact<F>[] = [...left].map((fact) => ({ fact, span: 2 }));
  return {
    summary,
    other,
    cards: [
      { title: "Cans & boxes", facts: cans },
      { title: "Box & cost", facts: material },
      { title: "Notes", facts: [...notes, ...rest] },
    ].filter((c) => c.facts.length),
  };
}

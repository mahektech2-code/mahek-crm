import assert from "node:assert/strict";
import test from "node:test";
import { packingLayout } from "./packing-record-layout";

const f = (...labels: string[]) => labels.map((l) => ({ l, v: "x" }));
const all = (x: ReturnType<typeof packingLayout<{ l: string; v?: string }>>) => [...x.summary, ...x.other, ...x.cards.flatMap((c) => c.facts.map((p) => p.fact))];

test("every fact with a value is placed exactly once, an unknown one included", () => {
  const facts = f("Batch no", "Date", "Boxes", "FG lot", "Cans", "Remaining cans", "Validation", "Box type", "Empty boxes", "Godown", "Total cans", "Remarks", "A field added tomorrow");
  const placed = all(packingLayout(facts));
  assert.equal(placed.length, facts.length);
  assert.deepEqual(new Set(placed), new Set(facts));
});

test("the summary keeps its order, whatever order the facts arrive in", () => {
  const x = packingLayout(f("Godown", "FG lot", "Date", "Batch no", "Validation"));
  assert.deepEqual(x.summary.map((r) => r.l), ["Batch no", "Date", "FG lot", "Godown"]);
  assert.deepEqual(x.other.map((r) => r.l), ["Validation"]);
  assert.deepEqual(x.cards, []);
});

test("an empty fact is left out, and an empty card is not drawn", () => {
  const x = packingLayout([
    { l: "Remarks", v: "—" },
    { l: "Packing costing", v: "" },
    { l: "Boxes", v: "2" },
  ]);
  assert.deepEqual(x.cards.map((c) => c.title), ["Cans & boxes"]);
});

test("the cards come in their order, and an unknown field lands in the last", () => {
  const x = packingLayout(f("A field added tomorrow", "Empty boxes", "Cans", "Remarks"));
  assert.deepEqual(x.cards.map((c) => c.title), ["Cans & boxes", "Box & cost", "Notes"]);
  assert.deepEqual(x.cards.at(-1)!.facts.map((p) => p.fact.l), ["Remarks", "A field added tomorrow"]);
});

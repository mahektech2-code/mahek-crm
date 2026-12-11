import assert from "node:assert/strict";
import test from "node:test";
import { billLayout } from "./bill-record-layout";

const f = (...labels: string[]) => labels.map((l) => ({ l, v: "x" }));
const all = (x: ReturnType<typeof billLayout<{ l: string; v?: string }>>) => [...x.summary, ...x.other, ...x.cards.flatMap((c) => c.facts.map((p) => p.fact))];

test("every fact with a value is placed exactly once, an unknown one included", () => {
  const facts = f("Party", "Inventory", "Quantity", "PO rate", "Landing cost", "GSTIN", "A field added tomorrow", "Status");
  const placed = all(billLayout(facts));
  assert.equal(placed.length, facts.length);
  assert.deepEqual(new Set(placed), new Set(facts));
});

test("the bill summary keeps its order, whatever order the facts arrive in", () => {
  const x = billLayout(f("Amount", "Invoice date", "Received", "PR · PO", "Lot no", "Party"));
  assert.deepEqual(x.summary.map((r) => r.l), ["Party", "Lot no", "PR · PO", "Received", "Invoice date", "Amount"]);
  assert.deepEqual(x.cards, []);
});

test("an empty fact is left out, and an empty card is not drawn", () => {
  const x = billLayout([
    { l: "Bill no", v: "—" },
    { l: "Notes", v: "" },
    { l: "Invoice date", v: "Not Available" },
    { l: "Drums", v: "15" },
  ]);
  assert.deepEqual(x.summary.map((r) => r.l), ["Invoice date"]);
  assert.deepEqual(x.cards.map((c) => c.title), ["Quantity"]);
});

test("the cards come in their order, and an unknown field lands in the last", () => {
  const x = billLayout(f("A field added tomorrow", "Material cost", "Rate", "Drums", "Item code", "Godown"));
  assert.deepEqual(x.other.map((r) => r.l), ["Godown"]);
  assert.deepEqual(x.cards.map((c) => c.title), ["Quantity", "Rate & amount", "Landing cost", "Item & party"]);
  assert.deepEqual(x.cards.at(-1)!.facts.map((p) => p.fact.l), ["Item code", "A field added tomorrow"]);
});

import assert from "node:assert/strict";
import test from "node:test";
import { goodsInLayout } from "./goods-in-record-layout";

const f = (...labels: string[]) => labels.map((l) => ({ l, v: "x" }));
const all = (x: ReturnType<typeof goodsInLayout<{ l: string; v?: string }>>) => [...x.summary, ...x.other, ...x.cards.flatMap((c) => c.facts.map((p) => p.fact))];

test("every fact with a value is placed exactly once, the unlabelled group line and an unknown one included", () => {
  const facts = f("PO", "Category", "Ordered", "Received", "Still to come", "Due", "Deliver to", "Supplier", "From", "", "Received so far", "A field added tomorrow");
  const placed = all(goodsInLayout(facts));
  assert.equal(placed.length, facts.length);
  assert.deepEqual(new Set(placed), new Set(facts));
});

test("the summary keeps its order, whatever order the facts arrive in", () => {
  const x = goodsInLayout(f("Category", "Supplier", "PO"));
  assert.deepEqual(x.summary.map((r) => r.l), ["PO", "Supplier", "Category"]);
  assert.deepEqual(x.cards, []);
});

test("an empty fact is left out, and an empty card is not drawn", () => {
  const x = goodsInLayout([
    { l: "Due", v: "—" },
    { l: "", v: "" },
    { l: "Ordered", v: "200 Pcs" },
  ]);
  assert.deepEqual(x.cards.map((c) => c.title), ["Quantity"]);
});

test("the cards come in their order, and an unknown field lands in the last", () => {
  const x = goodsInLayout(f("A field added tomorrow", "Due", "Still to come", "", "From"));
  assert.deepEqual(x.cards.map((c) => c.title), ["Quantity", "Delivery"]);
  assert.deepEqual(x.cards.at(-1)!.facts.map((p) => p.fact.l), ["Due", "From", "", "A field added tomorrow"]);
});

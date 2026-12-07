import assert from "node:assert/strict";
import test from "node:test";
import { orderLayout } from "./order-record-layout";

const f = (...labels: string[]) => labels.map((l) => ({ l }));
const all = (x: ReturnType<typeof orderLayout<{ l: string }>>) => [...x.rail, ...x.cards.flatMap((c) => c.facts.map((p) => p.fact))];

test("every fact is placed exactly once, an unknown one included", () => {
  const facts = f("Order no", "Order", "Weight", "Allocation", "Checks", "A field added tomorrow", "Received by", "Order received by");
  const placed = all(orderLayout(facts));
  assert.equal(placed.length, facts.length);
  assert.deepEqual(new Set(placed), new Set(facts));
});

test("delivery party, freight and price list sit on the left, directly under Dispatch", () => {
  const x = orderLayout(f("Price list", "Dispatch", "Logistics", "Freight charged to the customer", "Delivery party"));
  assert.deepEqual(x.rail.map((r) => r.l), ["Dispatch", "Delivery party", "Freight charged to the customer", "Price list", "Logistics"]);
  assert.deepEqual(x.cards, []);
});

test("an unknown field lands in the last card", () => {
  const cards = orderLayout(f("Checks", "A field added tomorrow")).cards;
  assert.deepEqual(cards.at(-1)!.facts.map((p) => p.fact.l), ["Checks", "A field added tomorrow"]);
});

test("the status strip keeps its order and an empty card is not drawn", () => {
  const x = orderLayout(f("Dispatch", "Order no", "Billing", "Weight"));
  assert.deepEqual(x.rail.map((r) => r.l), ["Order no", "Billing", "Dispatch"]);
  assert.deepEqual(x.cards.map((c) => c.title), ["Goods"]);
});

import assert from "node:assert/strict";
import test from "node:test";
import { orderLayout } from "./order-record-layout";

const f = (...labels: string[]) => labels.map((l) => ({ l }));
const all = (x: ReturnType<typeof orderLayout<{ l: string; v?: string }>>) => [...x.summary, ...x.other, ...x.cards.flatMap((c) => c.facts.map((p) => p.fact))];

test("every fact with a value is placed exactly once, an unknown one included", () => {
  const facts = f("Order no", "Order", "Weight", "Allocation", "Checks", "A field added tomorrow", "Received by", "Order received by");
  const placed = all(orderLayout(facts));
  assert.equal(placed.length, facts.length);
  assert.deepEqual(new Set(placed), new Set(facts));
});

test("the order summary keeps its seven facts in order, whatever order they arrive in", () => {
  const x = orderLayout(f("Freight charged to the customer", "Final bill amount", "Order date", "Bill date", "Order no", "Bill no", "Delivery party"));
  assert.deepEqual(x.summary.map((r) => r.l), ["Delivery party", "Order no", "Order date", "Bill no", "Bill date", "Final bill amount", "Freight charged to the customer"]);
  assert.deepEqual(x.other, []);
  assert.deepEqual(x.cards, []);
});

test("an unbilled order keeps its bill facts in the summary, and empty facts elsewhere are left out", () => {
  const x = orderLayout([
    { l: "Bill no", v: "—" },
    { l: "Bill date", v: "—" },
    { l: "Final bill amount", v: "—" },
    { l: "Logistics", v: "—" },
    { l: "Tally invoice no", v: "" },
    { l: "Weight", v: "4 kg" },
  ]);
  assert.deepEqual(x.summary.map((r) => r.l), ["Bill no", "Bill date", "Final bill amount"]);
  assert.deepEqual(x.other, []);
  assert.deepEqual(x.cards.flatMap((c) => c.facts.map((p) => p.fact.l)), ["Weight"]);
});

test("the statuses and the price list sit below the summary, in their order", () => {
  const x = orderLayout(f("Price list", "Dispatch", "Logistics", "Billing", "Production", "Order", "Order no"));
  assert.deepEqual(x.summary.map((r) => r.l), ["Order no"]);
  assert.deepEqual(x.other.map((r) => r.l), ["Order", "Production", "Billing", "Dispatch", "Price list", "Logistics"]);
});

test("an unknown field lands in the last card, and an empty card is not drawn", () => {
  const cards = orderLayout(f("Checks", "A field added tomorrow")).cards;
  assert.deepEqual(cards.map((c) => c.title), ["Source & checks"]);
  assert.deepEqual(cards.at(-1)!.facts.map((p) => p.fact.l), ["Checks", "A field added tomorrow"]);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { listHasMoved, testsToAsk } from "./qc-asks";

const all = ["PH", "Smell", "Color", "Oil Paint", "Fast Paints", "Nc Paints", "Primer", "Density", "Tharmakol Pass"];
const three = ["PH", "Smell", "Density"];

test("a product with its own Testing list is asked only those tests", () => {
  assert.deepEqual(testsToAsk({ asks: three }, all), three);
});

test("a failing answer for a test the product does not have cannot block approval", () => {
  const results: Record<string, string> = { PH: "Pass", Smell: "Pass", Density: "Pass", Primer: "Fail" };
  const asks = testsToAsk({ asks: three }, all);
  assert.ok(asks.every((t) => results[t] === "Pass"));
  assert.ok(!asks.some((t) => results[t] === "Fail"));
});

test("an older server that names no tests for the lot is asked the full list", () => {
  assert.deepEqual(testsToAsk({}, all), all);
});

test("a refusal naming a test that is not on screen means the list has moved", () => {
  assert.ok(listHasMoved({ asks: three }, all, "Primer"));
  assert.ok(!listHasMoved({ asks: three }, all, "Smell"));
  assert.ok(!listHasMoved({ asks: three }, all, undefined));
  assert.ok(listHasMoved({}, all, "Viscosity"));
});

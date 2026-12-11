import assert from "node:assert/strict";
import test from "node:test";
import { subcategoriesFor } from "./expense-subcategories";

const list = ["Office=Stationery", "Office = Tea", "Petrol=Bike", "office=Courier", "Office=Tea", "No pair", "=Orphan", "Office="];

test("a category's subcategories, in list order, its spelling's case ignored, each once", () => {
  assert.deepEqual(subcategoriesFor(list, "Office"), ["Stationery", "Tea", "Courier"]);
  assert.deepEqual(subcategoriesFor(list, "Petrol"), ["Bike"]);
});

test("no category, an unknown one, or an empty list offers nothing", () => {
  assert.deepEqual(subcategoriesFor(list, null), []);
  assert.deepEqual(subcategoriesFor(list, "Rent"), []);
  assert.deepEqual(subcategoriesFor([], "Office"), []);
});

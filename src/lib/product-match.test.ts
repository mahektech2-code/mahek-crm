import { test } from "node:test";
import assert from "node:assert/strict";
import { productMatches } from "./product-match";

const half = "Mahek N C Thinner - 0.5 Liter (25 Can/Box)";

test("500 ml finds 0.5 liter, in any word order", () => {
  assert.ok(productMatches("500 ml mahek n c", half));
  assert.ok(productMatches("25 can mahek 500ML", half));
});
test("the letters of N C are words, not any n and c", () => {
  assert.ok(productMatches("500 ml mahek n c", half));
  assert.ok(!productMatches("500 ml mahek n c", "Mahek Universal Thinner - 0.5 Liter (25 Can/Box)"));
});
test("5 liter does not find 0.5 liter", () => {
  assert.ok(!productMatches("5 liter", half));
  assert.ok(productMatches("05 liter", "PU Thinner M16 Tin Can - 5 Liter (Loose)"));
});

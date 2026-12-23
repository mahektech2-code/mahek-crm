import assert from "node:assert/strict";
import { test } from "node:test";
import { displayPartyName } from "@/lib/party-display";

test("name in capitals with the verified city in brackets", () => {
  assert.equal(displayPartyName("Anand Traders", "Kudal"), "ANAND TRADERS (Kudal)");
  assert.equal(displayPartyName("Anand Traders", "Chinchwad"), "ANAND TRADERS (Chinchwad)");
});

test("no city means the name alone, never a guessed one", () => {
  assert.equal(displayPartyName("Anand Traders"), "ANAND TRADERS");
  assert.equal(displayPartyName("Anand Traders", null), "ANAND TRADERS");
  assert.equal(displayPartyName("Anand Traders", "   "), "ANAND TRADERS");
});

test("stray spaces are squeezed", () => {
  assert.equal(displayPartyName("  Laxmi   Electrical ", " Sativali "), "LAXMI ELECTRICAL (Sativali)");
});

test("a name that already carries the city is not doubled", () => {
  assert.equal(displayPartyName("Anand Traders (Kudal)", "Kudal"), "ANAND TRADERS (KUDAL)");
});

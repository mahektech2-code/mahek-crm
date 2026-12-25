import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sharedNameLabels } from "./party-key";

describe("sharedNameLabels", () => {
  test("a name nobody shares is left alone", () => {
    assert.equal(sharedNameLabels([{ id: "a", name: "Anand Traders", city: "Kudal" }]).size, 0);
  });
  test("shared names are told apart by town", () => {
    const m = sharedNameLabels([
      { id: "a", name: "Anand Traders", city: "Kudal" },
      { id: "b", name: "Anand Traders", city: "Chinchwad" },
    ]);
    assert.deepEqual([m.get("a"), m.get("b")], ["Anand Traders · Kudal", "Anand Traders · Chinchwad"]);
  });
  test("one town or none still gives two labels", () => {
    const m = sharedNameLabels([
      { id: "b", name: "A", city: null },
      { id: "a", name: "A", city: " " },
    ]);
    assert.deepEqual([m.get("a"), m.get("b")], ["A · city not recorded", "A · city not recorded (2)"]);
  });
});

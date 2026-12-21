import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { withoutUntouched } from "./customer-edit-changes";

const opened = { name: "Sharma Paints", city: "Nagpur", gstin: "27AAAAA0000A1Z5", creditTermDays: "30", leadSource: "", salesManagerId: "u1" };

describe("what the customer edit form sends", () => {
  test("nothing changed sends none of the opened fields, and leaves the others alone", () => {
    assert.deepEqual(withoutUntouched(opened, { ...opened }), { salesManagerId: "u1" });
  });

  test("a changed field is sent", () => {
    assert.deepEqual(withoutUntouched(opened, { ...opened, city: "Wardha" }), { salesManagerId: "u1", city: "Wardha" });
  });

  test("a box cleared on purpose is sent empty", () => {
    assert.equal(withoutUntouched(opened, { ...opened, gstin: "" }).gstin, "");
  });

  test("a field that was not opened with the form is always sent", () => {
    assert.equal(withoutUntouched(opened, { ...opened, address: "12 MG Road" }).address, "12 MG Road");
  });
});

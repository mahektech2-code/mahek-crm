import { test } from "node:test";
import assert from "node:assert/strict";
import { deliveredByOf, transporterFor } from "./delivered-by";

test("a record nobody was asked about reads off its transporter", () => {
  assert.equal(deliveredByOf(null, "Mahek Vehicle"), "mahek_vehicle");
  assert.equal(deliveredByOf(null, "VRL"), "transporter");
  assert.equal(deliveredByOf(null, null), "");
});

test("the stored choice stands until the transporter contradicts it", () => {
  assert.equal(deliveredByOf("customer_decides", "VRL"), "customer_decides");
  assert.equal(deliveredByOf("transporter", null), "transporter");
  assert.equal(deliveredByOf("transporter", "Mahek Vehicle"), "mahek_vehicle");
  assert.equal(deliveredByOf("mahek_vehicle", "VRL"), "transporter");
  assert.equal(deliveredByOf("mahek_vehicle", null), "mahek_vehicle");
});

test("our vehicle is saved as the transporter, and leaves with the choice", () => {
  assert.equal(transporterFor("mahek_vehicle", undefined, "VRL"), "Mahek Vehicle");
  assert.equal(transporterFor("transporter", undefined, "Mahek Vehicle"), "");
  assert.equal(transporterFor("customer_decides", "VRL", "Mahek Vehicle"), "VRL");
  assert.equal(transporterFor("transporter", undefined, "VRL"), undefined);
  assert.equal(transporterFor(undefined, "VRL", null), "VRL");
});

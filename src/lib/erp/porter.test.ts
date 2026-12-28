import { test } from "node:test";
import assert from "node:assert/strict";
import { deliveredByOf, transporterFor } from "../delivered-by";
import { deliversDirect, isMahekVehicle, needsSignedCopy, phaseOf } from "./engines/logistics";

test("Porter is chosen on Delivered by and saves its own name as the transporter", () => {
  assert.equal(transporterFor("porter", "VRL Logistics"), "Porter");
  assert.equal(deliveredByOf(null, "porter"), "porter");
  assert.equal(transporterFor("transporter", undefined, "Porter"), "", "leaving Porter empties the transporter box");
  assert.equal(deliveredByOf("porter", "VRL Logistics"), "transporter", "the transporter has the last word");
});

test("Porter goes straight to the shop, closes on a signed copy, and is not our vehicle", () => {
  assert.ok(deliversDirect("Porter"));
  assert.ok(needsSignedCopy("Porter"));
  assert.ok(needsSignedCopy("Mahek Vehicle"));
  assert.ok(!needsSignedCopy("VRL Logistics"));
  assert.ok(!isMahekVehicle("Porter"));
  assert.equal(phaseOf({ materialStage: "Dispatched", lrNo: null, transporter: "Porter" }), "onRoad");
});

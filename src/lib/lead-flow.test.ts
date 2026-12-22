import assert from "node:assert/strict";
import { test } from "node:test";
import { flowLabelOf, flowStepOf, FLOW_STEPS } from "./lead-flow";

const at = (stage: Parameters<typeof flowStepOf>[0]["stage"], over: object = {}) =>
  flowStepOf({ stage, verified: false, ...over });

test("six steps, in the order the lead climbs them", () => {
  assert.deepEqual(
    FLOW_STEPS.map((s) => s.label),
    ["Suspect", "Prospect", "Manager verification", "Qualified", "First order", "Customer"],
  );
});

test("sample and negotiation are not steps", () => {
  for (const stage of ["qualification", "sample_trial", "sample_review", "negotiation"] as const) {
    assert.equal(at(stage, { verified: true }), "qualified", stage);
  }
});

test("pending verification is derived", () => {
  assert.equal(at("prospect"), "verification");
  assert.equal(at("suspect", { deskRequest: true }), "verification");
  assert.equal(at("qualification"), "verification");
  assert.equal(flowLabelOf({ stage: "prospect", verified: false }), "Pending Verification");
});

test("first order, customer, and off the bar", () => {
  assert.equal(at("qualification", { verified: true, hasOrder: true }), "first_order");
  assert.equal(at("first_order", { verified: true }), "first_order");
  assert.equal(at("negotiation", { converted: true }), "customer");
  assert.equal(at("lost"), null);
  assert.equal(at("on_hold"), null);
});

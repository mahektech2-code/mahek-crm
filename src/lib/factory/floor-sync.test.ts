import { test } from "node:test";
import assert from "node:assert/strict";
import { floorSince } from "./floor-sync";
import type { FactoryData } from "./types";

const floor = (over: object = {}) => ({ loc: "Bhiwandi", at: "1", lots: { a: { left: 5 } }, tasks: [{ id: "T-1" }], dup: 0, ...over }) as unknown as FactoryData;

test("a phone with nothing gets everything", () => {
  for (const known of [undefined, null, {}, [], "x", 4]) assert.deepEqual(floorSince(floor(), known).parts, floor());
});

test("only the part that changed goes back", () => {
  const { tags } = floorSince(floor(), {});
  assert.deepEqual(floorSince(floor(), tags).parts, {});
  assert.deepEqual(floorSince(floor({ lots: { a: { left: 4 } } }), tags).parts, { lots: { a: { left: 4 } } });
});

test("a part that is empty, zero or null is still a part", () => {
  const { tags } = floorSince(floor(), {});
  const r = floorSince(floor({ tasks: [], dup: 0, lots: null }), tags);
  assert.deepEqual(r.parts, { tasks: [], lots: null });
});

test("a part that has gone is not named, so the phone drops it", () => {
  const { tags } = floorSince(floor({ lorries: { x: 1 } }), {});
  assert.ok("lorries" in tags);
  assert.ok(!("lorries" in floorSince(floor({ lorries: undefined }), tags).tags));
});

test("a mark named after something every object has is not a mark the phone sent", () => {
  assert.deepEqual(floorSince({ constructor: 1 } as unknown as FactoryData, {}).parts, { constructor: 1 });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { distanceWords, judgeReach, metresBetween, nearestFirst, pinProblem, reachLimits, reachMatches, transporterKeyOf, validFix, REACH_DEFAULTS, type ReachPin } from "./reach-rules";

/* Bhiwandi, near the transporters' godowns. 0.001° of latitude is ~111 m. */
const GODOWN: ReachPin = { id: "g1", label: "Main godown", lat: 19.2813, lng: 73.0483 };
const north = (m: number) => ({ lat: GODOWN.lat + m / 111_195, lng: GODOWN.lng });
const L = REACH_DEFAULTS;

test("distance is the great circle, to within a metre at a godown's scale", () => {
  assert.ok(Math.abs(metresBetween(GODOWN, north(500)) - 500) < 1);
  assert.equal(metresBetween(GODOWN, GODOWN), 0);
});

test("inside the radius of the pin is 'you are there'", () => {
  const j = judgeReach([GODOWN], { ...north(120), accuracyM: 12 }, L);
  assert.equal(j.kind, "inside");
  assert.equal(j.kind === "inside" && j.distanceM, 120);
});

test("exactly the radius still counts; a metre past it does not", () => {
  assert.equal(judgeReach([GODOWN], { ...north(500), accuracyM: 10 }, L).kind, "inside");
  assert.equal(judgeReach([GODOWN], { ...north(502), accuracyM: 10 }, L).kind, "outside");
});

test("outside names the nearest godown and how far it is", () => {
  const far: ReachPin = { id: "g2", label: "Booking office", lat: GODOWN.lat + 0.1, lng: GODOWN.lng };
  const j = judgeReach([far, GODOWN], { ...north(2400), accuracyM: 20 }, L);
  assert.equal(j.kind, "outside");
  if (j.kind === "outside") {
    assert.equal(j.pin.id, "g1");
    assert.ok(Math.abs(j.distanceM - 2400) <= 1);
  }
});

test("of several godowns, the nearest decides — a second godown counts", () => {
  const second: ReachPin = { id: "g2", label: "Godown 2", lat: GODOWN.lat + 0.05, lng: GODOWN.lng };
  const j = judgeReach([GODOWN, second], { lat: second.lat + 0.001, lng: second.lng, accuracyM: 15 }, L);
  assert.equal(j.kind === "inside" && j.pin.id, "g2");
});

test("a position less sure than the limit is not compared at all", () => {
  const j = judgeReach([GODOWN], { ...GODOWN, accuracyM: 400 }, L);
  assert.deepEqual(j, { kind: "weak", accuracyM: 400, needM: L.accuracyM });
});

test("no pin anywhere offers the spot as the pin — but only with a sharp fix", () => {
  assert.equal(judgeReach([], { ...GODOWN, accuracyM: 20 }, L).kind, "noPin");
  const j = judgeReach([], { ...GODOWN, accuracyM: 80 }, L);
  assert.deepEqual(j, { kind: "weak", accuracyM: 80, needM: L.pinAccuracyM });
  assert.equal(pinProblem({ ...GODOWN, accuracyM: 30 }, L), null);
  assert.match(pinProblem({ ...GODOWN, accuracyM: 80 }, L) ?? "", /±50 m/);
});

test("a phone that has read nothing, or nonsense, is not a position", () => {
  assert.equal(validFix({ lat: 0, lng: 0, accuracyM: 5 }), false);
  assert.equal(validFix({ lat: 91, lng: 73, accuracyM: 5 }), false);
  assert.equal(validFix({ lat: 19, lng: NaN, accuracyM: 5 }), false);
  assert.equal(validFix(null), false);
  assert.equal(validFix({ lat: 19.2, lng: 73.1, accuracyM: 8 }), true);
});

test("settings out of range fall back inside it", () => {
  assert.deepEqual(reachLimits({}), REACH_DEFAULTS);
  assert.deepEqual(reachLimits({ radiusM: 1, accuracyM: "x", pinAccuracyM: 99999 }), { radiusM: 50, accuracyM: 100, pinAccuracyM: 500 });
});

test("nearest first: the transporter you stand at on top, unpinned ones after every pinned one", () => {
  const groups = [
    { name: "Unpinned big", pins: [] as ReachPin[], bills: [1, 2, 3] },
    { name: "Far", pins: [{ ...GODOWN, id: "f", lat: GODOWN.lat + 0.05 }], bills: [1] },
    { name: "Here", pins: [GODOWN], bills: [1] },
    { name: "Unpinned small", pins: [], bills: [1] },
  ];
  assert.deepEqual(nearestFirst(groups, north(50), (g) => g.pins).map((g) => g.name), ["Here", "Far", "Unpinned big", "Unpinned small"]);
  /* No position yet: the most bills first. */
  assert.deepEqual(nearestFirst(groups, null, (g) => g.pins).map((g) => g.name), ["Unpinned big", "Far", "Here", "Unpinned small"]);
});

test("one transporter however it was typed", () => {
  assert.equal(transporterKeyOf("  HRL   Cargo "), "hrl cargo");
  assert.equal(transporterKeyOf(null), "");
});

test("search matches every word, in any order, across transporter, bill and customer", () => {
  assert.ok(reachMatches("camp hrl", ["HRL Cargo", "MMI/26-27/2262", "Colour Camp"]));
  assert.ok(!reachMatches("anand", ["HRL Cargo", "Colour Camp"]));
  assert.ok(reachMatches("  ", ["x"]));
});

test("distance in words", () => {
  assert.equal(distanceWords(120.4), "120 m");
  assert.equal(distanceWords(2400), "2.4 km");
  assert.equal(distanceWords(31_000), "31 km");
});

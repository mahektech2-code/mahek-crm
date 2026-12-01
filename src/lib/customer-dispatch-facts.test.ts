import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatchFacts } from "./customer-dispatch-facts";

const row = { area: "Sheet area", standingInstructions: "Sheet note", transportDetail: "Sheet carrier" };

test("saved values win over the sheet and the map", () => {
  assert.deepEqual(
    dispatchFacts({
      profile: { standingInstructions: "Saved note", transporter: "Saved carrier" },
      customerArea: "Saved area",
      sheet: [row],
      mapArea: "Map area",
    }),
    {
      standingInstructions: { value: "Saved note", source: "saved" },
      area: { value: "Saved area", source: "saved" },
      transportName: { value: "Saved carrier", source: "saved" },
    },
  );
});

test("a blank saved value falls back to the sheet, which beats the map", () => {
  const facts = dispatchFacts({
    profile: { standingInstructions: "  ", transporter: null },
    customerArea: "",
    sheet: [row],
    mapArea: "Map area",
  });
  assert.deepEqual(facts.standingInstructions, { value: "Sheet note", source: "sheet" });
  assert.deepEqual(facts.area, { value: "Sheet area", source: "sheet" });
  assert.deepEqual(facts.transportName, { value: "Sheet carrier", source: "sheet" });
});

test("only the area has a map fallback", () => {
  const facts = dispatchFacts({ profile: null, customerArea: null, sheet: [], mapArea: "Map area" });
  assert.deepEqual(facts, {
    standingInstructions: null,
    area: { value: "Map area", source: "map" },
    transportName: null,
  });
});

test("a second sheet row fills what the first leaves blank", () => {
  const facts = dispatchFacts({
    profile: null,
    customerArea: null,
    sheet: [{ area: null, standingInstructions: null, transportDetail: " " }, row],
    mapArea: null,
  });
  assert.equal(facts.transportName?.value, "Sheet carrier");
  assert.equal(facts.area?.value, "Sheet area");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatchFacts, matchSheet, type SheetCandidate } from "./customer-dispatch-facts";
import { withoutUnverifiedDispatch } from "./sheet-parse";

const GST = "27ABCDE1234F1Z5";
const OTHER_GST = "27ZZZZZ9999Z9Z9";
const row: SheetCandidate = { area: "Sheet area", gstNumber: GST };

const match = (over: Partial<Parameters<typeof matchSheet>[0]> = {}) =>
  matchSheet({ nameShared: false, rows: [row], gstin: null, ...over });

const facts = (sheet: SheetCandidate | null) =>
  dispatchFacts({ profile: null, customerArea: null, sheet, mapArea: "Map area" });

test("the sheet gives an unverified area and never transport or instructions, GST or not", () => {
  for (const sheet of [match(), match({ gstin: GST })]) {
    assert.deepEqual(facts(sheet), {
      standingInstructions: null,
      area: { value: "Sheet area", source: "sheet_unverified" },
      transportName: null,
    });
  }
});

test("a shared name, two rows, no row or a different GSTIN use none of the sheet", () => {
  for (const sheet of [
    match({ nameShared: true }),
    match({ rows: [row, row] }),
    match({ rows: [] }),
    match({ gstin: OTHER_GST }),
  ]) {
    assert.equal(sheet, null);
    assert.deepEqual(facts(sheet).area, { value: "Map area", source: "map" });
  }
});

test("a placeholder GSTIN is not a disagreement", () => {
  assert.ok(match({ rows: [{ ...row, gstNumber: "NA" }], gstin: GST }));
});

test("saved values are shown as saved, and win over the sheet", () => {
  assert.deepEqual(
    dispatchFacts({
      profile: { standingInstructions: "Saved note", transporter: "Saved carrier" },
      customerArea: "Saved area",
      sheet: match(),
      mapArea: "Map area",
    }),
    {
      standingInstructions: { value: "Saved note", source: "saved" },
      area: { value: "Saved area", source: "saved" },
      transportName: { value: "Saved carrier", source: "saved" },
    },
  );
});

test("the raw sheet row loses transport and instructions, and nothing else", () => {
  assert.deepEqual(
    withoutUnverifiedDispatch({ Area: "A", "Transport Detail": "T", "Standing Instructions": "S", GRADE: "B" }),
    { Area: "A", GRADE: "B" },
  );
});

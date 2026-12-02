import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatchFacts, matchSheet, type SheetCandidate } from "./customer-dispatch-facts";

const GST = "27ABCDE1234F1Z5";
const OTHER_GST = "27ZZZZZ9999Z9Z9";

const row: SheetCandidate = {
  area: "Sheet area",
  standingInstructions: "Sheet note",
  transportDetail: "Sheet carrier",
  gstNumber: GST,
  mobiles: ["9876543210"],
};

const match = (over: Partial<Parameters<typeof matchSheet>[0]> = {}) =>
  matchSheet({ nameShared: false, rows: [row], gstin: null, mobiles: [], sharedMobiles: new Set(), ...over });

const facts = (sheet: ReturnType<typeof matchSheet>) =>
  dispatchFacts({ profile: null, customerArea: null, sheet, mapArea: "Map area" });

test("a GST number or a mobile confirms a unique name", () => {
  assert.equal(match({ gstin: ` ${GST.toLowerCase()} ` })?.confirmed, true);
  assert.equal(match({ mobiles: ["+91 98765 43210"] })?.confirmed, true);
  assert.deepEqual(facts(match({ gstin: GST })), {
    standingInstructions: { value: "Sheet note", source: "sheet" },
    area: { value: "Sheet area", source: "sheet" },
    transportName: { value: "Sheet carrier", source: "sheet" },
  });
});

test("name only: the area, unverified, and nothing else", () => {
  assert.deepEqual(facts(match()), {
    standingInstructions: null,
    area: { value: "Sheet area", source: "sheet_unverified" },
    transportName: null,
  });
});

test("a shared name, two rows or no row use none of the sheet", () => {
  for (const sheet of [
    match({ nameShared: true, gstin: GST }),
    match({ rows: [row, row], gstin: GST }),
    match({ rows: [] }),
  ]) {
    assert.equal(sheet, null);
    assert.deepEqual(facts(sheet).area, { value: "Map area", source: "map" });
  }
});

test("different GST numbers beat an agreeing mobile", () => {
  assert.equal(match({ gstin: OTHER_GST, mobiles: ["9876543210"] }), null);
});

test("placeholders and shared mobiles confirm nothing", () => {
  const blankGst = [{ ...row, gstNumber: "NA", mobiles: ["0000000000"] }];
  assert.equal(match({ rows: blankGst, gstin: "NA", mobiles: ["0000000000"] })?.confirmed, false);
  assert.equal(match({ mobiles: ["9876543210"], sharedMobiles: new Set(["9876543210"]) })?.confirmed, false);
});

test("saved values win, and need no sheet match", () => {
  assert.deepEqual(
    dispatchFacts({
      profile: { standingInstructions: "Saved note", transporter: "Saved carrier" },
      customerArea: "Saved area",
      sheet: match({ gstin: GST }),
      mapArea: "Map area",
    }),
    {
      standingInstructions: { value: "Saved note", source: "saved" },
      area: { value: "Saved area", source: "saved" },
      transportName: { value: "Saved carrier", source: "saved" },
    },
  );
});

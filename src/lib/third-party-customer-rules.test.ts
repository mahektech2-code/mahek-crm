import { test } from "node:test";
import assert from "node:assert/strict";
import {
  billedOnlyElsewhere,
  linkNote,
  linkRefusal,
  parentRefusal,
  type LinkCandidate,
} from "./third-party-customer-rules";

const base: LinkCandidate = {
  id: "c1",
  name: "ABC Traders",
  kind: "customer",
  thirdParty: false,
  status: "active",
  isParent: false,
  underThisParent: false,
  primaryParentName: null,
};

test("a parent customer is an active customer we bill, never a third party", () => {
  assert.equal(parentRefusal({ name: "SGC", kind: "customer", thirdParty: false, status: "active" }), null);
  assert.match(parentRefusal({ name: "L", kind: "lead", thirdParty: false, status: "active" }) ?? "", /never been billed/);
  assert.match(parentRefusal({ name: "T", kind: "customer", thirdParty: true, status: "active" }) ?? "", /third-party/);
  assert.match(parentRefusal({ name: "D", kind: "customer", thirdParty: false, status: "deactivated" }) ?? "", /deactivated/);
});

test("an existing direct customer may be linked, and is told what it keeps", () => {
  assert.equal(linkRefusal(base, "p1"), null);
  assert.match(linkNote(base) ?? "", /keeps everything/);
});

test("a third-party customer may gain a second parent, and the note says so", () => {
  const tp = { ...base, thirdParty: true, primaryParentName: "Shree Ganesh Chemicals" };
  assert.equal(linkRefusal(tp, "p2"), null);
  assert.match(linkNote(tp) ?? "", /second parent/);
});

test("what is never offered says why — leads, deactivated, twice, itself, a parent", () => {
  assert.match(linkRefusal({ ...base, kind: "lead" }, "p1") ?? "", /Lead Management/);
  assert.match(linkRefusal({ ...base, kind: "lead", thirdParty: true }, "p1") ?? "", /review list/);
  assert.match(linkRefusal({ ...base, status: "deactivated" }, "p1") ?? "", /Deactivated/);
  assert.match(linkRefusal({ ...base, underThisParent: true }, "p1") ?? "", /Already under/);
  assert.match(linkRefusal({ ...base, id: "p1" }, "p1") ?? "", /its own parent/);
  assert.match(linkRefusal({ ...base, isParent: true }, "p1") ?? "", /parent customer itself/);
});

test("only the older shops we never billed are 'billed elsewhere'", () => {
  assert.equal(billedOnlyElsewhere({ kind: "lead", thirdParty: true }), true);
  assert.equal(billedOnlyElsewhere({ kind: "customer", thirdParty: true }), false);
  assert.equal(billedOnlyElsewhere({ kind: "customer", thirdParty: false }), false);
});

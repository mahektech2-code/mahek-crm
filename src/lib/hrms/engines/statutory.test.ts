import { test } from "node:test";
import assert from "node:assert/strict";
import {
  changeLines,
  effectiveFromRefusal,
  isStatutoryKey,
  parseSlabs,
  statutoryStepRefusal,
  valuesFromForm,
  valuesToForm,
  versionFor,
  type StatutoryValues,
  type VersionPeople,
} from "./statutory";

/* Statutory rates by version: who may take which step, from when a version
   applies, and what the form reads. Synthetic figures only. */

const BASE: StatutoryValues = {
  pfRatePercent: 12,
  pfCapPaise: 180000,
  employerPfExtraPercent: 1,
  esicEmployeePercent: 0.75,
  esicEmployerPercent: 3.25,
  esicCeilingPaise: 2100000,
  februaryDays: 28,
  ptSlabs: { female: [{ upToPaise: 2500000, pt: 0 }], male: [{ upToPaise: 750000, pt: 0 }, { upToPaise: 1000000, pt: 17500 }], rest: 20000, february: 30000 },
};
const v = (over: Partial<VersionPeople> = {}): VersionPeople => ({ status: "draft", draftedById: "admin", reviewedById: null, ...over });

test("the eight statutory settings are named, and nothing else is", () => {
  assert.equal(isStatutoryKey("hrms.payroll.pfRatePercent"), true);
  assert.equal(isStatutoryKey("hrms.payroll.ptSlabs"), true);
  assert.equal(isStatutoryKey("hrms.payroll.lateBands"), false);
  assert.equal(isStatutoryKey("hrms.payroll.payingBank"), false);
});

test("Admin drafts, HR reviews, the Owner decides — three different people, in that order", () => {
  assert.equal(statutoryStepRefusal(v(), "submit", "admin"), null);
  assert.match(statutoryStepRefusal(v(), "submit", "hr") ?? "", /Somebody else drafted/);
  assert.match(statutoryStepRefusal(v({ status: "in_review" }), "review", "admin") ?? "", /You drafted this/);
  assert.equal(statutoryStepRefusal(v({ status: "in_review" }), "review", "hr"), null);
  assert.match(statutoryStepRefusal(v({ status: "draft" }), "review", "hr") ?? "", /waiting for HR/);
  const owner = v({ status: "awaiting_owner", reviewedById: "hr" });
  assert.equal(statutoryStepRefusal(owner, "approve", "ceo"), null);
  assert.match(statutoryStepRefusal(owner, "approve", "admin") ?? "", /You drafted/);
  assert.match(statutoryStepRefusal(owner, "approve", "hr") ?? "", /You reviewed/);
  assert.match(statutoryStepRefusal(v({ status: "in_review" }), "approve", "ceo") ?? "", /HR reviews it before/);
});

test("a decided version is final; only a draft is edited; only its drafter withdraws it", () => {
  for (const s of ["approved", "rejected", "withdrawn"] as const) {
    assert.ok(statutoryStepRefusal(v({ status: s, reviewedById: "hr" }), "approve", "ceo"));
    assert.ok(statutoryStepRefusal(v({ status: s }), "edit", "admin"));
    assert.ok(statutoryStepRefusal(v({ status: s }), "withdraw", "admin"));
  }
  assert.equal(statutoryStepRefusal(v({ status: "in_review" }), "withdraw", "admin"), null);
  assert.ok(statutoryStepRefusal(v({ status: "in_review" }), "withdraw", "hr"));
  assert.ok(statutoryStepRefusal(v({ status: "awaiting_owner" }), "withdraw", "admin"), "once with the Owner it is sent back or decided, not withdrawn");
});

test("a change starts on the first of a month, after every month payroll has approved", () => {
  assert.match(effectiveFromRefusal("2027-01-15", null) ?? "", /first of a month/);
  assert.equal(effectiveFromRefusal("2027-01-01", null), null);
  assert.match(effectiveFromRefusal("2026-11-01", "2026-11") ?? "", /already been approved for 2026-11/);
  assert.match(effectiveFromRefusal("2026-10-01", "2026-11") ?? "", /2026-12/);
  assert.equal(effectiveFromRefusal("2026-12-01", "2026-11"), null);
  assert.equal(effectiveFromRefusal("2027-01-01", "2026-12"), null, "January follows December");
});

test("a month is worked on the latest version in force on its first day, never a later one", () => {
  const a = { id: "a", effectiveFrom: "2026-04-01", approvedAt: "2026-03-20" };
  const b = { id: "b", effectiveFrom: "2026-12-01", approvedAt: "2026-11-25" };
  const c = { id: "c", effectiveFrom: "2026-12-01", approvedAt: "2026-11-28" };
  assert.equal(versionFor([a, b], "2026-03"), null, "before any version: the baseline");
  assert.equal(versionFor([a, b], "2026-11")?.id, "a", "November is not touched by a change starting in December");
  assert.equal(versionFor([a, b], "2026-12")?.id, "b");
  assert.equal(versionFor([a, b, c], "2027-01")?.id, "c", "same date: the one approved last");
  assert.equal(versionFor([], "2026-12"), null);
});

test("the form round-trips the values, and refuses what it cannot read", () => {
  const form = valuesToForm(BASE);
  assert.equal(form.ptMale, "7500=0, 10000=175");
  const back = valuesFromForm(form);
  assert.ok(back.ok);
  assert.deepEqual(back.ok && back.values, BASE);
  assert.deepEqual(valuesFromForm({ ...form, pfRate: "x" }), { ok: false, field: "pfRate", message: "A rate between 0 and 100" });
  assert.equal(valuesFromForm({ ...form, pfRate: "101" }).ok, false);
  assert.equal(valuesFromForm({ ...form, februaryDays: "27" }).ok, false);
  assert.equal(valuesFromForm({ ...form, ptMale: "10000=175, 7500=0" }).ok, false, "limits ascend");
  assert.equal(valuesFromForm({ ...form, ptMale: "abc" }).ok, false);
});

test("slabs read in rupees and are kept in paise", () => {
  assert.deepEqual(parseSlabs("7500=0, 10000=175.50"), [{ upToPaise: 750000, pt: 0 }, { upToPaise: 1000000, pt: 17550 }]);
  assert.deepEqual(parseSlabs(""), []);
  assert.equal(parseSlabs("7500=0, 7500=10"), null);
});

test("the reviewer and the Owner are told exactly what changes", () => {
  const next: StatutoryValues = { ...BASE, pfRatePercent: 13, ptSlabs: { ...BASE.ptSlabs, february: 25000 } };
  assert.deepEqual(changeLines(BASE, next), ["Employee PF rate (%): 12 → 13", "PT in February (₹): 300 → 250"]);
  assert.deepEqual(changeLines(BASE, BASE), []);
});

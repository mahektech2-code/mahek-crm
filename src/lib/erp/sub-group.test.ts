import { test } from "node:test";
import assert from "node:assert/strict";

import { listCsv, pageOf, parseListQuery } from "./list-query";
import { summariseFact } from "./sub-group";
import { fitColumns } from "@/app/erp/_ui/fit-columns";
import { validDay, financialYear } from "./engines/purchase";
import type { ListRow, ListSpec } from "./ui";

const billNo = { k: "billNo", l: "Bill no", t: "t" as const };
const billDate = { k: "billDate", l: "Invoice date", t: "d" as const };

test("a fact is stated once only where every row agrees", () => {
  assert.deepEqual([summariseFact(billNo, ["A/1", "A/1"], "Missing").text, summariseFact(billNo, ["A/1", "A/1"], "Missing").state], ["A/1", "same"]);
  assert.deepEqual([summariseFact(billNo, [null, ""], "Missing").text, summariseFact(billNo, [null, ""], "Missing").state], ["Missing", "missing"]);
});

test("different values are listed, never combined into one", () => {
  const f = summariseFact(billNo, ["DP/4411/26-27", "DP/4411/26-27", "DP/4411/26-07"], "Missing");
  assert.equal(f.state, "differs");
  assert.equal(f.text, "2 different: DP/4411/26-27, DP/4411/26-07");
  assert.match(summariseFact(billNo, ["1", "2", "3", "4", "5"], "Missing").text, /^5 different: 1, 2, 3 \+ 2 more$/);
});

test("a blank is never covered by a neighbour's value", () => {
  const f = summariseFact(billNo, ["A/1", null, null], "Missing");
  assert.equal(f.state, "differs");
  assert.equal(f.text, "A/1 on 1 of 3 · Missing on 2 of 3");
  assert.equal(summariseFact(billDate, ["2026-11-28", "2026-11-29", null], "Not Available").text, "2 different: 28 Nov 2026, 29 Nov 2026 · Not Available on 1 of 3");
});

test("an invoice date is a real day, and the financial year starts in April", () => {
  assert.ok(validDay("2026-11-28"));
  for (const bad of [null, "", "2026-02-30", "28/11/2026", "0026-11-28"]) assert.ok(!validDay(bad), String(bad));
  assert.deepEqual([financialYear("2026-03-31"), financialYear("2026-04-01")], [2025, 2026]);
});

const row = (id: string, party: string, pr: number, item: string, bill: string | null, key = `${party}|${pr}|2026`): ListRow => ({
  id,
  v: { lot: id, party, item, billNo: bill, billDate: null, prKey: key, prTitle: `PR ${pr}` },
  flags: [],
  title: item,
  ref: "",
  header: "",
  fields: [],
  actions: [],
  by: "",
});

const spec: ListSpec = {
  screen: "register",
  cols: [
    { k: "lot", l: "Lot no", t: "mono" },
    { k: "party", l: "Party", t: "t" },
    { k: "item", l: "Item", t: "b" },
    { ...billNo },
    { ...billDate, empty: "Not Available" },
  ],
  hidden: [],
  groups: ["party"],
  subGroup: { k: "prKey", title: "prTitle", facts: [{ k: "billNo", blank: "Missing" }, { k: "billDate", blank: "Not Available" }] },
};

/* PR 10 has three lots, one of them unbilled; PR 11 one lot; the same number 10 from another party, and from another year. */
const rows = [
  row("a", "Alpha", 10, "Zinc", "M/1"),
  row("b", "Alpha", 11, "Yellow", "M/2"),
  row("c", "Alpha", 10, "Xylene", null),
  row("d", "Beta", 10, "Wax", "R/1"),
  row("e", "Alpha", 10, "Acetone", "M/1"),
  row("f", "Alpha", 10, "Old", "M/0", "Alpha|10|2025"),
];
const q = (raw: Record<string, string>) => parseListQuery(raw);

test("rows sit Party → PR, a PR being supplier, number and year — and a one-lot PR is headed too", () => {
  const p = pageOf(spec, rows, q({}), {});
  assert.deepEqual(p.rows.map((r) => r.id), ["a", "c", "e", "b", "f", "d"]);
  assert.equal(Object.keys(p.subs!).length, 4);
  assert.equal(p.subs!["Alpha|11|2026"].all, 1);
  assert.equal(p.subs!["Alpha|10|2026"].facts[0].text, "M/1 on 2 of 3 · Missing on 1 of 3");
});

test("sorting reorders lots inside a PR without breaking it apart", () => {
  const p = pageOf(spec, rows, q({ sort: "item.a" }), {});
  const keys = p.rows.map((r) => p.subOf![r.id]);
  assert.equal(new Set(keys).size, keys.filter((k, i) => k !== keys[i - 1]).length, "each PR is one run");
  assert.deepEqual(p.rows.filter((r) => p.subOf![r.id] === "Alpha|10|2026").map((r) => r.id), ["e", "c", "a"]);
});

test("a search does not make a mixed PR look uniform, and says how many match", () => {
  const p = pageOf(spec, rows, q({ q: "zinc" }), {});
  const s = p.subs!["Alpha|10|2026"];
  assert.deepEqual([s.shown, s.all, s.facts[0].state], [1, 3, "differs"]);
});

test("a PR split across pages is headed on both, marked continued, and counted whole", () => {
  const first = pageOf(spec, rows, { ...q({}), size: 2 }, {});
  const second = pageOf(spec, rows, { ...q({}), size: 2, page: 2 }, {});
  assert.deepEqual([first.subs!["Alpha|10|2026"].continued, second.subs!["Alpha|10|2026"].continued], [false, true]);
  assert.deepEqual([first.subs!["Alpha|10|2026"].shown, second.subs!["Alpha|10|2026"].shown], [3, 3]);
});

test("grouping off, and the export, stay flat with every value on every row", () => {
  const flat = pageOf(spec, rows, { ...q({}), grp: false }, {});
  assert.equal(flat.subs, undefined);
  assert.deepEqual(flat.rows.map((r) => r.id), ["a", "b", "c", "d", "e", "f"]);
  const { csv, n } = listCsv(spec, rows, q({}), {});
  assert.equal(n, 6);
  assert.equal(csv.split("\n")[0], "Lot no,Party,Item,Bill no,Invoice date");
  assert.equal(csv.split("\n")[1], '"a","Alpha","Zinc","M/1","Not Available"');
});

test("a list that asks for no second level is as it was", () => {
  const plain = { ...spec, subGroup: undefined };
  const p = pageOf(plain, rows, q({}), {});
  assert.equal(p.subs, undefined);
  assert.deepEqual(p.rows.map((r) => r.id), ["a", "b", "c", "e", "f", "d"]);
});

test("a column that must be read row by row is offered room first", () => {
  const cols = spec.cols;
  assert.ok(!fitColumns({ cols, avail: 460 }).shown.some((c) => c.k === "billDate"));
  assert.ok(fitColumns({ cols, avail: 460, prefer: ["billDate"] }).shown.some((c) => c.k === "billDate"));
});

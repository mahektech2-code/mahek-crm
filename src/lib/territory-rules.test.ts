import { test } from "node:test";
import assert from "node:assert/strict";
import { PgDialect } from "drizzle-orm/pg-core";

import {
  PARENT_KIND,
  matchesTerritory,
  placeNewLead,
  placeLeadAtPin,
  pinTrusted,
  territoryClause,
  territoryLeaves,
  townParent,
  type Territory,
} from "./territory-rules";
import { indexPlaces, matchPinPlace, placeNames, type PlaceNode } from "./place-tree";
import { placeKey } from "./place-parse";

/**
 * THE RULE ITSELF, exercised without a database.
 *
 * Every territory feature in this product was once dead on the real book, and
 * the failure was invisible to types, to the linter and to every unit test: the
 * SQL looked correct, the query ran, and the answer was an empty list that read
 * as "nothing set up yet" rather than as a bug. These tests exist because the
 * two things that decide somebody's whole handset — whether an empty allocation
 * matches nothing, and whether a city narrows INSIDE its state or sits beside
 * it — are both invisible at runtime on a book that happens to agree.
 */

const dialect = new PgDialect();
const render = (territories: Territory[]) => {
  const q = dialect.sqlToQuery(territoryClause(territories));
  /* Parameters back inline, so a test can read the clause the way a person
     would. Nothing here is a real query — it is never sent anywhere. */
  return q.params.reduce<string>(
    (text, p, i) => text.replace(`$${i + 1}`, `'${String(p)}'`),
    q.sql,
  );
};

test("NOTHING ALLOCATED MATCHES NOTHING, and never nothing-to-match", () => {
  /* The whole of the reversal. This used to answer `undefined`, which every
     caller read as "no filter" — so an unallocated salesman carried the entire
     book. An absent clause and a false one look alike in a type signature and
     are opposite answers to "what may this person see". */
  assert.equal(render([]), "false");
});

test("a state matches every spelling of it, not the one somebody clicked", () => {
  /* The sheet holds Gujrat 97 beside Gujarat 31. Compared as text, a chip
     saying "Gujarat" covered a quarter of Gujarat and nothing said so. */
  const clause = render([{ kind: "state", value: "Gujarat" }]);
  assert.match(clause, /gujarat/);
  assert.match(clause, /gujrat/);
});

test("A CITY NARROWS INSIDE ITS STATE — it does not sit beside it", () => {
  /*
   * The difference between `and` and `or` here is the difference between
   * "Pune" and "the whole of Maharashtra", and both read as a narrowing on the
   * screen that set them. Picked apart the wrong way round, a salesman
   * allocated one city quietly holds twelve hundred shops.
   */
  const clause = render([{ kind: "city", value: "Pune", parent: "Maharashtra" }]);
  assert.match(clause, /\band\b/);
  assert.doesNotMatch(clause, /\bor\b/);
  assert.match(clause, /'pune'/);
  assert.match(clause, /maharashtra/);
});

test("two states are both states", () => {
  const clause = render([
    { kind: "state", value: "Gujarat" },
    { kind: "state", value: "Kerala" },
  ]);
  assert.match(clause, /\bor\b/);
});

test("a beat narrows inside its city", () => {
  const clause = render([{ kind: "beat", value: "Camp", parent: "Pune" }]);
  assert.match(clause, /\band\b/);
  assert.match(clause, /'camp'/);
  assert.match(clause, /'pune'/);
});

test("A ROW WRITTEN BEFORE THE HIERARCHY KEEPS ITS OLD MEANING", () => {
  /*
   * Legacy rows carry no parent, and the fall-through is deliberate: a city
   * allocated a month ago must not silently stop matching because a column
   * arrived. Refusing it instead would empty a book on the day of a deploy,
   * which is the one failure nobody debugs.
   */
  const clause = render([{ kind: "city", value: "Nagpur" }]);
  assert.doesNotMatch(clause, /\band\b/);
  assert.match(clause, /'nagpur'/);
});

test("the hierarchy is stated once, and it is what the screens read", () => {
  /* Three copies of a shape is how a dialog comes to offer something the
     action then rejects. */
  assert.equal(PARENT_KIND.state, null);
  assert.equal(PARENT_KIND.city, "state");
  assert.equal(PARENT_KIND.beat, "city");
});

test("the clause can be told which table the columns are on", () => {
  /* Every territory caller selects `from customers` unaliased; the leads list
     selects `from customers c`, and `customers.city` is not a name Postgres can
     resolve there. It is a parameter rather than a second copy of the clause —
     two readings of "which shops are in Nagpur" is the drift this file exists
     to prevent, and the half that drifts is the one nobody compares. */
  const one: Territory[] = [{ kind: "city", value: "Nagpur", parent: "Maharashtra" }];

  const aliased = dialect.sqlToQuery(territoryClause(one, "c")).sql;
  assert.match(aliased, /c\.city/);
  assert.doesNotMatch(aliased, /customers\./);

  /* And the default is what every existing caller already relies on. */
  assert.match(dialect.sqlToQuery(territoryClause(one)).sql, /customers\.city/);
});

/* ------------------------------------------------ where a lead may be raised */

const pritesh: Territory[] = [
  { kind: "city", value: "Thane", parent: "Maharashtra" },
  { kind: "city", value: "Bhopal", parent: "Madhya Pradesh" },
  { kind: "region", value: "Maharashtra" },
];
const rahul: Territory[] = [{ kind: "state", value: "Madhya Pradesh" }];

test("A LEAD IN AN ALLOCATED CITY takes the city's state, even from a phone that sent none", () => {
  assert.deepEqual(placeNewLead(pritesh, { city: "thane" }, true), { ok: true, state: "Maharashtra" });
});

test("A TOWN THE BOOK KNOWS is filed under the state the book files it under", () => {
  /* The production case: Nagpur, no state on the wire, and a region row for
     Maharashtra. Before, the lead was accepted with no state and matched no
     territory at all — on nobody's Customers tab, its author's included. */
  assert.deepEqual(
    placeNewLead(pritesh, { city: "Nagpur", bookState: "Maharashtra" }, true),
    { ok: true, state: "Maharashtra" },
  );
});

test("A SALESMAN ON ONE STATE needs no state from the phone", () => {
  assert.deepEqual(placeNewLead(rahul, { city: "Rewa" }, false), { ok: true, state: "Madhya Pradesh" });
});

test("OUTSIDE THE AREA IS REFUSED, and the refusal names the area", () => {
  const r = placeNewLead(rahul, { city: "Virar", bookState: "Maharashtra" }, false);
  assert.deepEqual(r, { ok: false, reason: "outside", areas: ["Madhya Pradesh"] });
});

test("A CITY NARROWS INSIDE ITS STATE: Bhopal in Maharashtra is not Bhopal", () => {
  const cityOnly: Territory[] = [{ kind: "city", value: "Bhopal", parent: "Madhya Pradesh" }];
  assert.equal(placeNewLead(cityOnly, { city: "Bhopal", state: "Maharashtra" }, false).ok, false);
  assert.equal(placeNewLead(cityOnly, { city: "Bhopal" }, false).ok, true);
});

test("A STATE IS MATCHED ON EVERY SPELLING, as the SQL matches it", () => {
  const guj: Territory[] = [{ kind: "state", value: "Gujarat" }];
  assert.equal(placeNewLead(guj, { city: "Surat", state: "Gujrat" }, false).ok, true);
});

test("AN UNRESOLVABLE STATE IS NOT GUESSED: two states and an unknown town is refused", () => {
  const two: Territory[] = [
    { kind: "state", value: "Odisha" },
    { kind: "state", value: "Madhya Pradesh" },
  ];
  assert.equal(placeNewLead(two, { city: "Somewhere" }, false).ok, false);
  assert.equal(placeNewLead(two, { city: "Somewhere", state: "Odisha" }, false).ok, true);
});

test("NO AREA: a salesman cannot raise a lead, a manager with no allocation can", () => {
  assert.deepEqual(placeNewLead([], { city: "Pune" }, false), { ok: false, reason: "no_area", areas: [] });
  assert.deepEqual(placeNewLead([], { city: "Pune", bookState: "Maharashtra" }, true), {
    ok: true,
    state: "Maharashtra",
  });
});

test("A BEAT is matched on the area, inside its city", () => {
  const beat: Territory = { kind: "beat", value: "Sadar", parent: "Nagpur" };
  assert.equal(matchesTerritory(beat, { city: "Nagpur", area: "sadar" }), true);
  assert.equal(matchesTerritory(beat, { city: "Pune", area: "Sadar" }), false);
});

/* ------------------------------------------------ the tree: district and town */

/** A small tree: two Aurangabads, one in each state, each with its own town. */
const node = (id: string, kind: PlaceNode["kind"], name: string, parentId: string | null): PlaceNode => ({
  id,
  kind,
  name,
  key: placeKey(name),
  parentId,
});
const TREE = indexPlaces([
  node("mh", "state", "Maharashtra", null),
  node("mh-thane", "district", "Thane", "mh"),
  node("mh-kalyan", "city", "Kalyan", "mh-thane"),
  node("mh-bhiwandi", "city", "Bhiwandi", "mh-thane"),
  node("mh-pune", "district", "Pune", "mh"),
  node("mh-pune-city", "city", "Pune", "mh-pune"),
  node("mh-aur", "district", "Aurangabad", "mh"),
  node("mh-aur-city", "city", "Aurangabad", "mh-aur"),
  node("br", "state", "Bihar", null),
  node("br-aur", "district", "Aurangabad", "br"),
  node("br-aur-city", "city", "Aurangabad", "br-aur"),
]);

test("A DISTRICT IS MATCHED ON THE TREE, never on what the sheet typed", () => {
  /* The typed `city` column is 1,165 spellings with postal addresses among
     them; a district reads the shop's reviewed place instead, and names its
     state so Aurangabad in Bihar is not Aurangabad in Maharashtra. */
  const clause = render([{ kind: "district", value: "Thane", parent: "Maharashtra" }]);
  assert.match(clause, /resolved_district_id in/);
  assert.match(clause, /'thane'/);
  assert.match(clause, /'maharashtra'/);
  assert.doesNotMatch(clause, /lower\(trim\(coalesce\(customers\.city/);
});

test("a town is matched under its district AND its state", () => {
  const clause = render([{ kind: "town", value: "Kalyan", parent: townParent("Thane", "Maharashtra") }]);
  assert.match(clause, /resolved_city_id in/);
  assert.match(clause, /'kalyan'/);
  assert.match(clause, /'thane'/);
  assert.match(clause, /'maharashtra'/);
});

test("a town that does not name its state matches nothing rather than every namesake", () => {
  assert.equal(render([{ kind: "town", value: "Aurangabad", parent: "Aurangabad" }]), "(false)");
});

test("a tree row names the table it is asked about, like every other kind", () => {
  const q = dialect.sqlToQuery(territoryClause([{ kind: "district", value: "Thane", parent: "Maharashtra" }], "c"));
  assert.match(q.sql, /\bc\.resolved_district_id\b/);
});

test("THE NARROWEST PICK IN A BRANCH IS STORED — down to the town", () => {
  const leaves = territoryLeaves<Territory>([
    { kind: "state", value: "Maharashtra", parent: "" },
    { kind: "district", value: "Thane", parent: "Maharashtra" },
    { kind: "town", value: "Kalyan", parent: townParent("Thane", "Maharashtra") },
    { kind: "district", value: "Pune", parent: "Maharashtra" },
    { kind: "state", value: "Goa", parent: "" },
  ]);
  assert.deepEqual(
    leaves.map((t) => `${t.kind}:${t.value}`),
    ["town:Kalyan", "district:Pune", "state:Goa"],
  );
});

test("a town under Aurangabad in Maharashtra does not prune Aurangabad in Bihar", () => {
  /* Pruning by bare value — what this used to do — would have dropped the
     Bihar district and silently handed the salesman less than was picked. */
  const leaves = territoryLeaves<Territory>([
    { kind: "district", value: "Aurangabad", parent: "Maharashtra" },
    { kind: "town", value: "Aurangabad", parent: townParent("Aurangabad", "Maharashtra") },
    { kind: "district", value: "Aurangabad", parent: "Bihar" },
  ]);
  assert.deepEqual(
    leaves.map((t) => `${t.kind}:${t.value}:${t.parent}`),
    ["town:Aurangabad:Aurangabad, Maharashtra", "district:Aurangabad:Bihar"],
  );
});

test("a typed city picked before districts still prunes its state", () => {
  const leaves = territoryLeaves<Territory>([
    { kind: "state", value: "Maharashtra", parent: "" },
    { kind: "city", value: "Pune", parent: "Maharashtra" },
  ]);
  assert.deepEqual(leaves.map((t) => t.kind), ["city"]);
});

test("matchesTerritory reads a district and a town off the tree's names", () => {
  const kalyan = { city: "kalyan west", state: "Maharashtra", district: "Thane", town: "Kalyan" };
  assert.equal(matchesTerritory({ kind: "district", value: "Thane", parent: "Maharashtra" }, kalyan), true);
  assert.equal(matchesTerritory({ kind: "district", value: "Thane", parent: "Gujarat" }, kalyan), false);
  assert.equal(
    matchesTerritory({ kind: "town", value: "Kalyan", parent: townParent("Thane", "Maharashtra") }, kalyan),
    true,
  );
  assert.equal(
    matchesTerritory({ kind: "town", value: "Bhiwandi", parent: townParent("Thane", "Maharashtra") }, kalyan),
    false,
  );
});

test("A LEAD IN A TOWN OF HIS DISTRICT IS LET IN, and filed under its state", () => {
  const thane: Territory[] = [{ kind: "district", value: "Thane", parent: "Maharashtra" }];
  /* No state from the phone and none from the book: the district names it. */
  const inside = placeNewLead(thane, { city: "Kalyan" }, false, TREE);
  assert.deepEqual(inside, { ok: true, state: "Maharashtra" });

  const outside = placeNewLead(thane, { city: "Pune" }, false, TREE);
  assert.equal(outside.ok, false);
  if (!outside.ok) assert.deepEqual(outside.areas, ["Thane district (Maharashtra)"]);
});

test("a town allocation lets in that town and not its neighbour", () => {
  const kalyan: Territory[] = [{ kind: "town", value: "Kalyan", parent: townParent("Thane", "Maharashtra") }];
  assert.equal(placeNewLead(kalyan, { city: "Kalyan" }, false, TREE).ok, true);
  assert.equal(placeNewLead(kalyan, { city: "Bhiwandi" }, false, TREE).ok, false);
});

test("a lead with no town falls back to its area, as the row it becomes does", () => {
  const thane: Territory[] = [{ kind: "district", value: "Thane", parent: "Maharashtra" }];
  assert.equal(placeNewLead(thane, { city: null, area: "Bhiwandi" }, false, TREE).ok, true);
});

test("without the tree a district cannot match, so the lead is refused rather than guessed in", () => {
  const thane: Territory[] = [{ kind: "district", value: "Thane", parent: "Maharashtra" }];
  assert.equal(placeNewLead(thane, { city: "Kalyan" }, false).ok, false);
});

test("an older handset that sends a district as the state is not taken at its word", () => {
  /* Builds before districts offered every unknown kind as a state chip, so the
     lead arrives saying state "Thane". It is a town in Thane district all the
     same, and the one state his allocation names is the state it is in. */
  const thane: Territory[] = [{ kind: "district", value: "Thane", parent: "Maharashtra" }];
  assert.deepEqual(placeNewLead(thane, { city: "Kalyan", state: "Thane" }, false, TREE), {
    ok: true,
    state: "Maharashtra",
  });
});

test("A TOWN THE TREE DOES NOT KNOW, IN HIS DISTRICT, is let in and filed under the district", () => {
  /* The lead form offers a district chip and asks for the town to be typed;
     the tree holds only towns a shop was ever reviewed in. Refusing here lost
     the shop, the photograph and the pin over a village in his own district. */
  const thane: Territory[] = [{ kind: "district", value: "Thane", parent: "Maharashtra" }];
  assert.deepEqual(placeNewLead(thane, { city: "Shahapur", state: "Maharashtra", district: "Thane" }, false, TREE), {
    ok: true,
    state: "Maharashtra",
    filedUnder: { district: "Thane", stateId: "mh", districtId: "mh-thane" },
  });
  /* An older build sends no district: the one district of his in that state
     is the chip he picked. */
  const old = placeNewLead(thane, { city: "Shahapur", state: "Maharashtra" }, false, TREE);
  assert.equal(old.ok && old.filedUnder?.districtId, "mh-thane");
});

test("a known town in ANOTHER district is still outside, district picked or not", () => {
  const thane: Territory[] = [{ kind: "district", value: "Thane", parent: "Maharashtra" }];
  assert.equal(placeNewLead(thane, { city: "Pune", state: "Maharashtra", district: "Thane" }, false, TREE).ok, false);
});

test("an unknown town is not guessed into one of two districts, nor into one he was not given", () => {
  const two: Territory[] = [
    { kind: "district", value: "Thane", parent: "Maharashtra" },
    { kind: "district", value: "Pune", parent: "Maharashtra" },
  ];
  assert.equal(placeNewLead(two, { city: "Shahapur", state: "Maharashtra" }, false, TREE).ok, false);
  const picked = placeNewLead(two, { city: "Shahapur", state: "Maharashtra", district: "Pune" }, false, TREE);
  assert.equal(picked.ok && picked.filedUnder?.districtId, "mh-pune");
  const thane: Territory[] = [{ kind: "district", value: "Thane", parent: "Maharashtra" }];
  assert.equal(placeNewLead(thane, { city: "Shahapur", state: "Maharashtra", district: "Pune" }, false, TREE).ok, false);
});

test("a town the tree places is placed by the tree, with nothing to file", () => {
  const thane: Territory[] = [{ kind: "district", value: "Thane", parent: "Maharashtra" }];
  assert.deepEqual(placeNewLead(thane, { city: "Kalyan", district: "Thane" }, false, TREE), { ok: true, state: "Maharashtra" });
});

/* ------------------------------------------- a near spelling of his own town */

/** Sindhudurg and Ratnagiri as the tree holds them, with Pen and Pune beside. */
const KONKAN = indexPlaces([
  node("mh", "state", "Maharashtra", null),
  node("sd", "district", "Sindhudurg", "mh"),
  node("sd-malwan", "city", "Malwan", "sd"),
  node("sd-kankavli", "city", "Kankavli", "sd"),
  node("sd-kudal", "city", "Kudal", "sd"),
  node("rt", "district", "Ratnagiri", "mh"),
  node("rt-ratnagiri", "city", "Ratnagiri", "rt"),
  node("rg", "district", "Raigad", "mh"),
  node("rg-pen", "city", "Pen", "rg"),
  node("pu", "district", "Pune", "mh"),
  node("pu-pune", "city", "Pune", "pu"),
]);
const PRASHANT: Territory[] = [
  { kind: "town", value: "Malwan", parent: townParent("Sindhudurg", "Maharashtra") },
  { kind: "town", value: "Kankavli", parent: townParent("Sindhudurg", "Maharashtra") },
  { kind: "town", value: "Ratnagiri", parent: townParent("Ratnagiri", "Maharashtra") },
  { kind: "town", value: "Pen", parent: townParent("Raigad", "Maharashtra") },
];

test("A NEAR SPELLING OF ONE OF HIS TOWNS is let in and filed on that town", () => {
  /* 8 Dec 2026: eleven leads refused in five minutes, each in a town he was
     given, each spelled the other way. */
  assert.deepEqual(placeNewLead(PRASHANT, { city: "Malvan" }, false, KONKAN), {
    ok: true,
    state: "Maharashtra",
    filedUnder: { district: "Sindhudurg", stateId: "mh", districtId: "sd", cityId: "sd-malwan" },
  });
  for (const typed of ["Kankavali", "Kankawali", "kankavli "]) {
    const placed = placeNewLead(PRASHANT, { city: typed }, false, KONKAN);
    assert.equal(placed.ok, true, typed);
  }
  /* One slipped letter on a long name. */
  const typo = placeNewLead(PRASHANT, { city: "Ratnagirl" }, false, KONKAN);
  assert.equal(typo.ok && typo.filedUnder?.cityId, "rt-ratnagiri");
});

test("the exact spelling still places by the tree, with nothing to file", () => {
  assert.deepEqual(placeNewLead(PRASHANT, { city: "Malwan" }, false, KONKAN), { ok: true, state: "Maharashtra" });
});

test("a near spelling of a town that is NOT his is still outside", () => {
  /* Kudal is in his district's tree but not in his towns. */
  assert.equal(placeNewLead(PRASHANT, { city: "Kudaal" }, false, KONKAN).ok, false);
  /* Puna is near Pune, which he was not given — and never near Pen. */
  assert.equal(placeNewLead(PRASHANT, { city: "Puna" }, false, KONKAN).ok, false);
});

test("a short name is not forgiven a slipped letter", () => {
  /* "Pene" sounds as pene, one letter from Pune; four letters are two towns. */
  assert.equal(placeNewLead(PRASHANT, { city: "Pene" }, false, KONKAN).ok, false);
});

test("a loose spelling that sounds like two places is no answer", () => {
  const twins = indexPlaces([
    node("mh", "state", "Maharashtra", null),
    node("d1", "district", "One", "mh"),
    node("c1", "city", "Malwan", "d1"),
    node("d2", "district", "Two", "mh"),
    node("c2", "city", "Malvaan", "d2"),
  ]);
  const both: Territory[] = [{ kind: "town", value: "Malwan", parent: townParent("One", "Maharashtra") }];
  assert.equal(placeNewLead(both, { city: "Malvan" }, false, twins).ok, false);
});

/* ------------------------------------------------------ the pin's place */

const ola = (p: Partial<{ state: string; district: string; city: string; area: string }>) => ({
  state: "", district: "", city: "", area: "", pincode: "", formatted: "", ...p,
});

test("A PIN IS PLACED ON OUR TREE in Ola's own spelling, never added to it", () => {
  const ids = matchPinPlace(KONKAN, ola({ state: "Maharashtra", district: "Sindhudurg", city: "Malvan" }));
  assert.deepEqual(ids, { state: "mh", district: "sd", city: "sd-malwan" });
  /* A village Ola names as its area, with no locality: placed at its district. */
  assert.deepEqual(
    matchPinPlace(KONKAN, ola({ state: "Maharashtra", district: "Sindhudurg", area: "Tondavali" })),
    { state: "mh", district: "sd" },
  );
  /* A town the tree holds under ANOTHER district is not where this pin is. */
  assert.deepEqual(
    matchPinPlace(KONKAN, ola({ state: "Maharashtra", district: "Ratnagiri", city: "Malwan" })),
    { state: "mh", district: "rt" },
  );
  assert.deepEqual(matchPinPlace(KONKAN, ola({ state: "Atlantis", city: "Malwan" })), {});
});

test("A LEAD WHOSE TYPED TOWN PLACED NOTHING is let in by a pin in one of his towns, and filed there", () => {
  const ids = matchPinPlace(KONKAN, ola({ state: "Maharashtra", district: "Sindhudurg", city: "Malwan" }));
  assert.deepEqual(placeLeadAtPin(PRASHANT, { ids, names: placeNames(KONKAN, ids) }), {
    ok: true,
    state: "Maharashtra",
    filedUnder: { district: "Sindhudurg", stateId: "mh", districtId: "sd", cityId: "sd-malwan" },
  });
  /* A pin in Kudal — in the tree, not one of his towns — is no second chance. */
  const kudal = matchPinPlace(KONKAN, ola({ state: "Maharashtra", district: "Sindhudurg", city: "Kudal" }));
  assert.equal(placeLeadAtPin(PRASHANT, { ids: kudal, names: placeNames(KONKAN, kudal) }), null);
  /* A pin placed only as far as its state says nothing about a town. */
  assert.equal(placeLeadAtPin(PRASHANT, { ids: { state: "mh" }, names: placeNames(KONKAN, { state: "mh" }) }), null);
});

test("A PIN IS TRUSTED only when it is accurate and was taken at the shop", () => {
  const limits = { maxAccuracyM: 150, maxAgeMinutes: 10 };
  const at = { lat: 16.06, lng: 73.47 };
  assert.equal(pinTrusted(at, { accuracyM: 20, ageSeconds: 30 }, limits), true);
  assert.equal(pinTrusted(at, { accuracyM: 900, ageSeconds: 30 }, limits), false, "too wide");
  assert.equal(pinTrusted(at, { accuracyM: 20, ageSeconds: 3600 }, limits), false, "taken on the road");
  assert.equal(pinTrusted(at, { accuracyM: 20 }, limits), false, "a reading that does not say its age");
  assert.equal(pinTrusted(at, null, limits), false);
  assert.equal(pinTrusted({ lat: null, lng: 73 }, { accuracyM: 5, ageSeconds: 1 }, limits), false);
});


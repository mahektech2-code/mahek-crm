import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { listWrites, mapWrites, type Write } from "./diff";

type Q = { key: string; n: number };
const id = (x: Q) => x.key;

/** The phone's table, for real: the same statements rows.ts runs, so the writes are proved to add up. */
function table() {
  const d = new DatabaseSync(":memory:");
  d.exec("CREATE TABLE rows (person TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL, PRIMARY KEY (person, kind, id)) WITHOUT ROWID");
  const src = readFileSync(new URL("./rows.ts", import.meta.url), "utf8");
  const insert = d.prepare(/`(INSERT INTO rows[^`]+)`/.exec(src)![1]);
  const remove = d.prepare(/"(DELETE FROM rows WHERE person = \? AND kind = \? AND id = \?)"/.exec(src)![1]);
  return {
    run: (w: Write[]) => w.forEach((x) => (x.body === null ? remove.run("me", x.kind, x.id) : insert.run("me", x.kind, x.id, JSON.stringify(x.body)))),
    list: () => d.prepare("SELECT body FROM rows WHERE person = 'me' ORDER BY seq, id").all().map((r) => JSON.parse(String(r.body)) as Q),
  };
}

test("nothing changed, nothing written", () => {
  const q = [{ key: "a", n: 1 }];
  assert.deepEqual(listWrites("job", q, q, id), []);
  assert.deepEqual(listWrites("job", q, [...q], id), []);
});

test("one job finishing writes one row, not the list", () => {
  const a = { key: "a", n: 1 }, b = { key: "b", n: 1 }, b2 = { key: "b", n: 2 };
  assert.deepEqual(listWrites("job", [a, b], [a, b2], id), [{ kind: "job", id: "b", body: b2 }]);
});

test("scans taken off the front do not rewrite the ones still waiting", () => {
  const all = Array.from({ length: 50 }, (_, i) => ({ key: "s" + i, n: i }));
  const w = listWrites("scan", all, all.slice(25), id);
  assert.equal(w.length, 25);
  assert.ok(w.every((x) => x.body === null));
});

test("any run of changes reads back as the list itself, in order", () => {
  const t = table();
  let cur: Q[] = [], n = 0;
  const step = (next: Q[]) => { t.run(listWrites("scan", cur, next, id)); cur = next; assert.deepEqual(t.list(), cur); };
  let seed = 7;
  const rnd = (m: number) => (seed = (seed * 48271) % 2147483647) % m;
  for (let i = 0; i < 400; i++) {
    const k = rnd(5);
    if (k < 2) step([...cur, { key: "k" + String(n++).padStart(4, "0"), n: i }]);
    else if (k === 2 && cur.length) step(cur.slice(rnd(cur.length) + 1));
    else if (k === 3 && cur.length) { const at = rnd(cur.length); step(cur.filter((_, j) => j !== at)); }
    else if (i % 7 === 0 && cur.length > 1) step([...cur.slice(1), { ...cur[0], n: i }]); /* sent again: to the back */
    else if (cur.length) { const at = rnd(cur.length); step(cur.map((x, j) => (j === at ? { ...x, n: i } : x))); }
  }
});

test("a draft sent is a row taken away", () => {
  const f = { x: 1 };
  assert.deepEqual(mapWrites("draft", { t1: f, t2: f }, { t2: f }), [{ kind: "draft", id: "t1", body: null }]);
  assert.deepEqual(mapWrites("draft", { t1: f }, { t1: f, t3: f }), [{ kind: "draft", id: "t3", body: f }]);
});

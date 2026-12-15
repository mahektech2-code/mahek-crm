import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { NOTIFICATION_EVENTS, eventByKey } from "./index";
import { cleanExtras, defaultRule, effectiveRule, isDefaultRule, tellsNobody } from "./rules";
import { AREA_LABELS, AREA_ORDER, type NotificationEventDef } from "./types";

/* Run from the repo root, as every other source-scanning test is. */
const SRC = "src";
const events = NOTIFICATION_EVENTS as readonly NotificationEventDef[];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === "node_modules" || name === "_generated") continue;
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

const files = sourceFiles(SRC).map((p) => ({ rel: relative(SRC, p), text: readFileSync(p, "utf8") }));

test("every event key is unique, and named for its area", () => {
  const seen = new Set<string>();
  for (const e of events) {
    assert.ok(!seen.has(e.key), `duplicate event key ${e.key}`);
    seen.add(e.key);
    assert.ok(e.key.startsWith(`${e.area}.`), `${e.key} is listed under ${e.area}`);
    assert.ok(AREA_LABELS[e.area] && AREA_ORDER.includes(e.area), `${e.key}: unknown area`);
    assert.ok(e.label.trim() && e.description.trim(), `${e.key}: label and description`);
  }
});

test("every event offers at least one slot, each named once", () => {
  for (const e of events) {
    assert.ok(e.slots.length > 0, `${e.key} has no slots`);
    const keys = e.slots.map((s) => s.key);
    assert.equal(new Set(keys).size, keys.length, `${e.key}: a slot is named twice`);
    assert.ok(!keys.includes("actor"), `${e.key}: "actor" is reserved for "manager of whoever did it"`);
    for (const s of e.slots) assert.ok(s.label.trim(), `${e.key}.${s.key}: label`);
  }
});

/* A catalogue entry nothing sends is a switch on the console that does nothing. */
test("every event in the catalogue is sent somewhere", () => {
  const senders = files.filter((f) => !f.rel.startsWith("lib/notification-events/")).map((f) => f.text).join("\n");
  const unsent = events.filter((e) => !senders.includes(`"${e.key}"`)).map((e) => e.key);
  assert.deepEqual(unsent, [], "events nothing sends");
});

/*
 * THE WHOLE POINT. A notification written past the catalogue is one the Admin
 * Console cannot see or change, so only the two doors may write one.
 */
test("nothing writes a notification except through notifyEvent", () => {
  const allowed = new Set(["lib/notify.ts", "lib/notify-event.ts", "db/seed.ts"]);
  const offenders: string[] = [];
  for (const f of files) {
    if (allowed.has(f.rel)) continue;
    const code = f.text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    if (/\bnotifyUsers?\s*\(/.test(code) || /\.insert\(\s*(schema\.)?notifications\s*\)/.test(code)) offenders.push(f.rel);
  }
  assert.deepEqual(offenders, [], "send through notifyEvent and add the event to lib/notification-events");
});

test("a rule nobody changed is the catalogue's default", () => {
  const e = eventByKey("orders.order.on_hold")!;
  const r = effectiveRule(e, null);
  assert.deepEqual(r, defaultRule(e));
  assert.ok(isDefaultRule(e, r));
  assert.deepEqual(r.slots, { taker: true, salesManager: true });
});

test("a locked slot is told whatever was stored", () => {
  const e = eventByKey("orders.order.declined")!;
  const r = effectiveRule(e, { slots: { taker: false }, extras: [] });
  assert.equal(r.slots.taker, true);
});

test("a stored rule keeps only what the event can mean", () => {
  const e = eventByKey("orders.order.on_hold")!;
  const r = effectiveRule(e, {
    slots: { salesManager: false, gone: true },
    extras: [
      { kind: "admins" },
      { kind: "admins" },
      { kind: "app", app: "accounts", minLevel: "manager" },
      { kind: "app", app: "nope", minLevel: "manager" },
      { kind: "app", app: "accounts", minLevel: "boss" },
      { kind: "user", userId: "u_1" },
      { kind: "managerOf", slot: "taker" },
      { kind: "managerOf", slot: "actor" },
      { kind: "managerOf", slot: "nobody" },
      { kind: "weird" },
      null,
    ] as never,
  });
  assert.deepEqual(r.slots, { taker: true, salesManager: false });
  assert.deepEqual(r.extras, [
    { kind: "admins" },
    { kind: "app", app: "accounts", minLevel: "manager" },
    { kind: "user", userId: "u_1" },
    { kind: "managerOf", slot: "taker" },
    { kind: "managerOf", slot: "actor" },
  ]);
  assert.ok(!isDefaultRule(e, r));
  assert.deepEqual(cleanExtras(e, "not a list"), []);
});

test("a rule with every slot off and nobody added tells nobody", () => {
  const e = eventByKey("orders.sla.missed")!;
  assert.ok(tellsNobody(e, effectiveRule(e, { slots: { admins: false, desk: false }, extras: [] })));
  assert.ok(!tellsNobody(e, effectiveRule(e, { slots: { admins: false, desk: false }, extras: [{ kind: "admins" }] })));
});

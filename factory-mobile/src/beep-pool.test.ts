import assert from "node:assert/strict";
import { test } from "node:test";
import { pool, type Player } from "./beep-pool";

function fake(log: string[], name: string) {
  let end = () => {};
  const p: Player = { play: () => log.push(name + " play"), pause: () => log.push(name + " pause"), seekTo: async () => void log.push(name + " rewind"), onEnd: (f) => { end = f; } };
  return { p, end: () => end() };
}
const later = () => new Promise((r) => setTimeout(r, 0));

test("a beep is playing before the call returns, with no rewind first", () => {
  const log: string[] = [];
  pool([fake(log, "a").p])();
  assert.deepEqual(log, ["a play"]);
});

test("a second scan on top of the first is heard at once, on the other player", () => {
  const log: string[] = [];
  const say = pool([fake(log, "a").p, fake(log, "b").p]);
  say();
  say();
  assert.deepEqual(log, ["a play", "b play"]);
});

test("a finished player is paused, rewound, and then plays at once again", async () => {
  const log: string[] = [];
  const a = fake(log, "a"), say = pool([a.p]);
  say();
  a.end();
  await later();
  assert.deepEqual(log, ["a play", "a pause", "a rewind"]);
  say();
  assert.deepEqual(log.at(-1), "a play");
});

test("with every player sounding, the oldest starts again from its top", async () => {
  const log: string[] = [];
  const say = pool([fake(log, "a").p, fake(log, "b").p]);
  say();
  say();
  say();
  await later();
  assert.deepEqual(log, ["a play", "b play", "a rewind", "a play"]);
});

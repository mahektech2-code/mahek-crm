import { test } from "node:test";
import assert from "node:assert/strict";
import { apkCode, promptDue, SNOOZE_MS, snoozeUntil, updateVerdict } from "./update";

const m = { version: "2.2.0", versionCode: 150, url: "https://one.mahekindia.com/downloads/factory.apk" };

test("a newer build is offered by its versionCode, with its name", () => {
  assert.deepEqual(updateVerdict(m, 149), { kind: "available", version: "2.2.0", versionCode: 150, url: m.url });
});

test("the same or an older build is not offered, and never as a downgrade", () => {
  assert.equal(updateVerdict(m, 150).kind, "current");
  assert.equal(updateVerdict(m, 151).kind, "current");
});

test("a manifest nobody can trust is read as nothing to do", () => {
  assert.equal(updateVerdict(null, 100).kind, "current");
  assert.equal(updateVerdict("<html>", 100).kind, "current");
  assert.equal(updateVerdict({ ...m, versionCode: "150" }, 100).kind, "current");
  assert.equal(updateVerdict({ ...m, url: "http://one.mahekindia.com/downloads/factory.apk" }, 100).kind, "current");
  assert.equal(updateVerdict(m, null).kind, "current", "a build that cannot say what it is cannot know it is behind");
});

test("Update later keeps the prompt away for three hours, and a refresh press asks anyway", () => {
  const now = 1_000_000;
  const until = snoozeUntil(now);
  assert.equal(until - now, SNOOZE_MS);
  assert.equal(SNOOZE_MS, 3 * 60 * 60 * 1000);
  assert.equal(promptDue(now + 60_000, until), false);
  assert.equal(promptDue(until, until), true);
  assert.equal(promptDue(now + 60_000, until, true), true);
  assert.equal(promptDue(now, null), true);
});

test("the installed code is the APK's own, never an over-the-air update's", () => {
  const apk = JSON.stringify({ version: "2.5.0", android: { versionCode: 121 } });
  const update = { version: "2.5.0", android: { versionCode: 100 } };
  assert.equal(apkCode(apk, update, false), 121, "an update published with the placeholder code does not make the phone look older");
  assert.equal(apkCode({ android: { versionCode: 121 } }, update, false), 121, "an object as well as a JSON string");
  assert.equal(apkCode(null, update, true), 100, "the APK's own bundle may answer from its own config");
  assert.equal(apkCode(null, update, false), null, "under an update with no APK config: unknown, so never a prompt");
  assert.equal(apkCode("{not json", null, false), null);
  assert.equal(updateVerdict({ version: "2.5.0", versionCode: 121, url: "https://x/f.apk" }, apkCode(apk, update, false)).kind, "current");
});


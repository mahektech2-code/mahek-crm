import { test } from "node:test";
import assert from "node:assert/strict";
import { verdictOf, MBOS_PACKAGE } from "./play-integrity-verdict";

const good = (device: string[], app = "PLAY_RECOGNIZED", nonce = "n1", pkg = MBOS_PACKAGE) => ({
  requestDetails: { nonce, requestPackageName: pkg },
  appIntegrity: { appRecognitionVerdict: app },
  deviceIntegrity: { deviceRecognitionVerdict: device },
});

test("the genuine app on a real phone", () => {
  assert.equal(verdictOf(good(["MEETS_DEVICE_INTEGRITY", "MEETS_BASIC_INTEGRITY"]), "n1"), "device");
  assert.equal(verdictOf(good(["MEETS_STRONG_INTEGRITY", "MEETS_DEVICE_INTEGRITY"]), "n1"), "strong");
});

test("a rooted phone or an emulator passes only the basic check", () => {
  assert.equal(verdictOf(good(["MEETS_BASIC_INTEGRITY"]), "n1"), "basic");
});

test("a modified app fails whatever the phone", () => {
  assert.equal(verdictOf(good(["MEETS_DEVICE_INTEGRITY"], "UNRECOGNIZED_VERSION"), "n1"), "failed");
});

test("a token for somebody else's nonce or package proves nothing", () => {
  assert.equal(verdictOf(good(["MEETS_DEVICE_INTEGRITY"]), "other"), "unverified");
  assert.equal(verdictOf(good(["MEETS_DEVICE_INTEGRITY"], "PLAY_RECOGNIZED", "n1", "com.fake"), "n1"), "failed");
});

test("nothing readable is not a pass", () => {
  assert.equal(verdictOf(null, "n1"), "unverified");
  assert.equal(verdictOf(good([]), "n1"), "failed");
});

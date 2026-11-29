import { test } from "node:test";
import assert from "node:assert/strict";
import { allowedCerts, certHex, verdictOf, MBOS_PACKAGE } from "./play-integrity-verdict";

const OURS_HEX = "a1".repeat(32);
const OURS_B64 = Buffer.from(OURS_HEX, "hex").toString("base64url");
const THEIRS_B64 = Buffer.from("b2".repeat(32), "hex").toString("base64url");

/* A private app: Google never recognises it from the Play Store. */
const payload = (device: string[], cert = OURS_B64, nonce = "n1", pkg = MBOS_PACKAGE) => ({
  requestDetails: { nonce, requestPackageName: pkg },
  appIntegrity: { appRecognitionVerdict: "UNRECOGNIZED_VERSION", packageName: pkg, certificateSha256Digest: [cert] },
  deviceIntegrity: { deviceRecognitionVerdict: device },
});
const allowed = [OURS_HEX];

test("our APK on a real phone passes without any Play Store listing", () => {
  assert.equal(verdictOf(payload(["MEETS_DEVICE_INTEGRITY", "MEETS_BASIC_INTEGRITY"]), "n1", allowed), "device");
  assert.equal(verdictOf(payload(["MEETS_STRONG_INTEGRITY"]), "n1", allowed), "strong");
});

test("a copy signed with somebody else's key fails, whatever the phone", () => {
  assert.equal(verdictOf(payload(["MEETS_DEVICE_INTEGRITY"], THEIRS_B64), "n1", allowed), "failed");
});

test("a rooted phone or an emulator passes only the basic check", () => {
  assert.equal(verdictOf(payload(["MEETS_BASIC_INTEGRITY"]), "n1", allowed), "basic");
});

test("with no certificate configured only the phone is judged", () => {
  assert.equal(verdictOf(payload(["MEETS_DEVICE_INTEGRITY"], THEIRS_B64), "n1", []), "device");
});

test("a token for another nonce or package proves nothing", () => {
  assert.equal(verdictOf(payload(["MEETS_DEVICE_INTEGRITY"]), "other", allowed), "unverified");
  assert.equal(verdictOf(payload(["MEETS_DEVICE_INTEGRITY"], OURS_B64, "n1", "com.fake"), "n1", allowed), "failed");
  assert.equal(verdictOf(null, "n1", allowed), "unverified");
  assert.equal(verdictOf(payload([]), "n1", allowed), "failed");
});

test("a certificate reads the same in keytool's spelling, plain hex or base64", () => {
  const keytool = OURS_HEX.toUpperCase().match(/../g)!.join(":");
  assert.equal(certHex(`SHA256: ${keytool}`), OURS_HEX);
  assert.equal(certHex(OURS_HEX), OURS_HEX);
  assert.equal(certHex(OURS_B64), OURS_HEX);
  assert.equal(certHex("not a digest"), null);
  assert.deepEqual(allowedCerts(`${keytool}\n, ${OURS_B64}`), [OURS_HEX, OURS_HEX]);
});

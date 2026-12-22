import { test } from "node:test";
import assert from "node:assert/strict";
import { base32, codeForStep, matchingStep, newRecoveryCodes, newSecret, otpauthUri, readTyped, stepAt } from "./totp";

/* The RFC 6238 SHA-1 vectors, cut to the last six digits. */
const RFC = base32(Buffer.from("12345678901234567890"));

test("codes match RFC 6238, so every authenticator app agrees with us", () => {
  assert.equal(RFC, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  for (const [seconds, code] of [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]] as const) {
    assert.equal(codeForStep(RFC, stepAt(seconds * 1000)), code);
  }
});

test("a clock thirty seconds out is forgiven, a minute is not", () => {
  const now = 1_797_000_000_000;
  const s = stepAt(now);
  for (const d of [-1, 0, 1]) assert.equal(matchingStep(RFC, codeForStep(RFC, s + d), now, null), s + d);
  for (const d of [-2, 2]) assert.equal(matchingStep(RFC, codeForStep(RFC, s + d), now, null), null);
});

test("a code works once", () => {
  const now = 1_797_000_000_000;
  const s = stepAt(now);
  assert.equal(matchingStep(RFC, codeForStep(RFC, s), now, s), null);
  assert.equal(matchingStep(RFC, codeForStep(RFC, s - 1), now, s), null, "nor an earlier one after it");
  assert.equal(matchingStep(RFC, codeForStep(RFC, s + 1), now, s), s + 1);
});

test("recovery codes are distinct and read back however they are typed", () => {
  const codes = newRecoveryCodes();
  assert.equal(new Set(codes).size, 8);
  for (const c of codes) {
    assert.match(c, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    assert.deepEqual(readTyped(` ${c.toLowerCase().replace("-", " ")} `), { kind: "recovery", code: c });
  }
  assert.deepEqual(readTyped("123 456"), { kind: "app", code: "123456" });
  assert.equal(readTyped("12345"), null);
  assert.equal(readTyped(""), null);
});

test("the QR code names MahekOne and escapes the account", () => {
  const secret = newSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  const u = new URL(otpauthUri("priya@mahek.in", secret));
  assert.equal(u.searchParams.get("secret"), secret);
  assert.equal(u.searchParams.get("issuer"), "MahekOne");
  assert.ok(u.href.includes("priya%40mahek.in"));
});

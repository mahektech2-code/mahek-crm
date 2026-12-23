import { test } from "node:test";
import assert from "node:assert/strict";

process.env.JWT_SECRET ??= "unit-test-signing-secret";

import { isSealed, openId, openRaw, sealId, sealRaw } from "./id-seal";

/* Aadhaar, PAN and bank numbers at rest (HRMS PRD §2, §15). Synthetic numbers only. */

const AADHAAR = "123456784821";
const PAN = "ABCDE3421K";

test("a number is sealed, not readable in the stored form, and opens back to what was typed", () => {
  const stored = sealId(AADHAAR)!;
  assert.ok(isSealed(stored));
  assert.ok(stored.startsWith("enc:v1:"));
  assert.ok(!stored.includes(AADHAAR), "the digits are not in the stored text");
  assert.equal(openId(stored), AADHAAR);
});

test("sealing twice is the same sealed value, and two seals of one number differ (so nothing may hash a sealed value)", () => {
  const once = sealId(PAN)!;
  assert.equal(sealId(once), once, "already sealed is left alone");
  assert.notEqual(sealId(PAN), sealId(PAN), "a random IV each time");
});

test("blank is nothing; a value not yet converted is read as it is", () => {
  assert.equal(sealId(""), null);
  assert.equal(sealId("   "), null);
  assert.equal(sealId(null), null);
  assert.equal(openId(null), null);
  assert.equal(openId(""), null);
  assert.equal(openId(AADHAAR), AADHAAR, "legacy plaintext still reads, so deploying moves nothing");
});

test("a tampered or foreign sealed value opens to nothing rather than to garbage", () => {
  const stored = sealId(AADHAAR)!;
  const flipped = stored.slice(0, -4) + (stored.endsWith("AAAA") ? "BBBB" : "AAAA");
  assert.equal(openId(flipped), null);
  assert.equal(openId("enc:v1:v1:app:bad:bad:bad"), null);
});

test("only the identity cells of a sheet row are sealed, however the header is spelled", () => {
  const cells = { "Account Number": "50100123456789", "Adhar Number": AADHAAR, pan_number: PAN, "Employee Name": "Asha Rane", "Bank_name": "HDFC", Passwoard: "x" };
  const sealed = sealRaw(cells);
  assert.ok(isSealed(sealed["Account Number"]) && isSealed(sealed["Adhar Number"]) && isSealed(sealed.pan_number));
  assert.equal(sealed["Employee Name"], "Asha Rane");
  assert.equal(sealed.Bank_name, "HDFC");
  assert.deepEqual(openRaw(sealed), cells, "opens back to the sheet's own cells");
  assert.deepEqual(sealRaw(sealed), sealed, "sealing a sealed row changes nothing");
});

test("an empty identity cell stays empty", () => {
  assert.deepEqual(sealRaw({ account_number: "", adhar_number: "  " }), { account_number: "", adhar_number: "  " });
});

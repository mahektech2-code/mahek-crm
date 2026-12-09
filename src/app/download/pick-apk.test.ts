import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { pickApk } from "./pick-apk";

const MAIN = "/downloads/mbos.apk";
const OLD = "/downloads/mbos-32bit.apk";

describe("the download page picks the APK from what the browser runs as", () => {
  test("a 64-bit browser is a 64-bit phone: the main file, known", () => {
    assert.deepEqual(pickApk("Linux aarch64", MAIN, OLD), { href: MAIN, known: true });
  });

  test("a 32-bit browser gets the 32-bit file, which installs on either kind of phone", () => {
    for (const p of ["Linux armv8l", "Linux armv7l", "Linux armv7"]) {
      assert.deepEqual(pickApk(p, MAIN, OLD), { href: OLD, known: true }, p);
    }
  });

  test("a 32-bit browser with no 32-bit build published: the main file, not known", () => {
    assert.deepEqual(pickApk("Linux armv8l", MAIN, undefined), { href: MAIN, known: false });
  });

  test("a laptop, or a browser that says nothing, is not known: the main file", () => {
    for (const p of ["MacIntel", "Win32", "Linux x86_64", "", null, undefined]) {
      assert.deepEqual(pickApk(p, MAIN, OLD), { href: MAIN, known: false }, String(p));
    }
  });
});

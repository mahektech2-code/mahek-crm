import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { smallerForStorage } from "./store-image";

/** Noise, so it is as large as a real photograph and not a flat square that compresses to nothing. */
const photo = (width: number, height: number) => sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } });

describe("a photograph at the size it is stored", () => {
  test("a full-size camera photograph is made smaller, and turned the way it was held", async () => {
    const big = await photo(3200, 1600).jpeg({ quality: 90 }).withMetadata({ orientation: 6 }).toBuffer();
    const out = await smallerForStorage(big, "image/jpeg");
    assert.ok(out.byteLength < big.byteLength * 0.8);
    const m = await sharp(out).metadata();
    assert.deepEqual([m.format, m.width, m.height, m.orientation ?? 1], ["jpeg", 1200, 2400, 1]);
    assert.deepEqual(Buffer.from(await smallerForStorage(big, "image/jpeg")), Buffer.from(out), "the same photograph twice is the same bytes");
  });

  test("a PNG stays a PNG", async () => {
    const big = await photo(3000, 1000).png().toBuffer();
    const m = await sharp(await smallerForStorage(big, "image/png")).metadata();
    assert.deepEqual([m.format, m.width], ["png", 2400]);
  });

  test("small photographs, PDFs and what it cannot read are stored as they came", async () => {
    const small = await photo(400, 300).jpeg().toBuffer();
    assert.equal(await smallerForStorage(small, "image/jpeg"), small);
    const other = randomBytes(2_000_000);
    assert.equal(await smallerForStorage(other, "application/pdf"), other);
    assert.equal(await smallerForStorage(other, "image/jpeg"), other, "a broken picture is never why an upload fails");
  });
});

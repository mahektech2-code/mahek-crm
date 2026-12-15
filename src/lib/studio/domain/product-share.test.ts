import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { NAME_MAX, customerNameFor, isProductShare, productShareParams, templateValue } from "./product-share";

describe("product sharing fills the approved template's two values", () => {
  test("{{1}} is the contact person, {{2}} the product, in that order", () => {
    assert.deepEqual(productShareParams({ contact: "Rahul Sharma", company: "Sharma Paints" }, "PU Thinner"), { ok: true, params: ["Rahul Sharma", "PU Thinner"] });
  });

  test("with no contact person the business is greeted", () => {
    assert.equal(customerNameFor({ contact: null, company: "Gupta Colour House" }), "Gupta Colour House");
    assert.equal(customerNameFor({ contact: "   ", company: "Gupta Colour House" }), "Gupta Colour House");
  });

  test("a value WhatsApp would refuse is folded onto one line", () => {
    assert.equal(templateValue("Rahul\nSharma", 60), "Rahul Sharma");
    assert.equal(templateValue("PU\tThinner     Gold", 60), "PU Thinner Gold");
    assert.equal(templateValue("  PU Thinner  ", 60), "PU Thinner");
  });

  test("a long value is cut at a word, never left over the limit", () => {
    const long = "Shree Ganesh Hardware Paints and Sanitary Ware Suppliers Private Limited";
    const v = customerNameFor({ contact: null, company: long })!;
    assert.ok(v.length <= NAME_MAX);
    assert.ok(long.startsWith(v));
    assert.ok(!v.endsWith(" "));
  });

  test("an empty value is a reason, never a blank sent to WhatsApp", () => {
    const noName = productShareParams({ contact: null, company: " " }, "PU Thinner");
    assert.equal(noName.ok, false);
    const noProduct = productShareParams({ contact: "Rahul", company: "Sharma Paints" }, "");
    assert.equal(noProduct.ok, false);
  });

  test("only a product share is one", () => {
    assert.equal(isProductShare("product_share"), true);
    assert.equal(isProductShare("forward"), false);
    assert.equal(isProductShare(null), false);
  });
});

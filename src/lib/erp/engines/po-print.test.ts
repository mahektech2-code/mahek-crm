import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PO_TERMS, amountInWords, deliveryLocation, paymentPeriod, poTermLines } from "./po-print";
import { validateSetting } from "@/lib/config/registry";

test("a total is said in Indian words", () => {
  const cases: [number, string][] = [
    [0, "Rupees Zero Only"],
    [100, "Rupees One Only"],
    [1900, "Rupees Nineteen Only"],
    [10500, "Rupees One Hundred Five Only"],
    [9002000, "Rupees Ninety Thousand Twenty Only"],
    [10000000, "Rupees One Lakh Only"],
    [12345600, "Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six Only"],
    [1000000000, "Rupees One Crore Only"],
    [123456789000, "Rupees One Hundred Twenty Three Crore Forty Five Lakh Sixty Seven Thousand Eight Hundred Ninety Only"],
    [1050, "Rupees Ten and Fifty Paise Only"],
    [-250000, "Minus Rupees Two Thousand Five Hundred Only"],
  ];
  for (const [paise, words] of cases) assert.equal(amountInWords(paise), words, String(paise));
});

test("the delivery location is the PO's godown", () => {
  assert.equal(deliveryLocation("Bhiwandi"), "Bhiwandi godown");
  assert.equal(deliveryLocation("Ambernath Factory"), "Ambernath Factory");
  assert.equal(deliveryLocation("Vapi godown"), "Vapi godown");
});

test("the payment period is the PO's own terms", () => {
  assert.equal(paymentPeriod("45 days credit"), "45 days from the date of receipt of material and invoice");
  assert.equal(paymentPeriod("30 Days"), "30 days from the date of receipt of material and invoice");
  assert.equal(paymentPeriod("Advance"), "Advance");
  assert.equal(paymentPeriod("As agreed"), "As agreed");
  assert.equal(paymentPeriod("50% advance, balance 30 days"), "50% advance, balance 30 days");
});

test("all eighteen terms print, with only 4 and 9 changed by the PO", () => {
  const a = poTermLines(DEFAULT_PO_TERMS, { godown: "Bhiwandi", paymentTerms: "60 days credit" });
  const b = poTermLines(DEFAULT_PO_TERMS, { godown: "Vapi", paymentTerms: "Advance" });
  assert.equal(a.length, 18);
  assert.equal(a[3], "Delivery to be made at our Bhiwandi godown on or before the delivery date mentioned above.");
  assert.equal(a[8], "Payment will be released as per agreed credit terms (60 days from the date of receipt of material and invoice).");
  assert.equal(b[3], "Delivery to be made at our Vapi godown on or before the delivery date mentioned above.");
  assert.equal(b[8], "Payment will be released as per agreed credit terms (Advance).");
  const others = (t: string[]) => t.filter((_, i) => i !== 3 && i !== 8);
  assert.deepEqual(others(a), others(b));
  assert.ok(a.every((l) => !/Ambernath|45 days|\[e\.g\.|[{}]/.test(l)));
});

test("a value from the PO is printed as typed, never read as a placeholder", () => {
  const [line] = poTermLines("At {delivery_location}", { godown: "{payment_period} $& godown", paymentTerms: "Advance" });
  assert.equal(line, "At {payment_period} $& godown");
});

test("a signature photo must really be a small PNG or JPEG", () => {
  const key = "erp.purchase.poSignatureImage";
  const url = (type: string, bytes: number[]) => `data:image/${type};base64,${Buffer.from(bytes).toString("base64")}`;
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
  const jpeg = [0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0];
  assert.ok(validateSetting(key, url("png", png)).ok);
  assert.ok(validateSetting(key, url("jpeg", jpeg)).ok);
  assert.deepEqual(validateSetting(key, ""), { ok: true, value: "" }, "removing it");
  assert.equal(validateSetting(key, url("png", jpeg)).ok, false, "the bytes decide, not the label");
  assert.equal(validateSetting(key, "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=").ok, false);
  assert.equal(validateSetting(key, "https://example.test/sign.png").ok, false);
  assert.equal(validateSetting(key, url("png", [...png, ...new Array(400 * 1024).fill(0)])).ok, false, "too large");
});

test("a company detail can be cleared again; an ordinary text setting still cannot", () => {
  assert.deepEqual(validateSetting("erp.purchase.poCompanyMsme", "  "), { ok: true, value: "" });
  assert.deepEqual(validateSetting("erp.purchase.poCompanyGstin", ""), { ok: true, value: "" });
  assert.equal(validateSetting("erp.purchase.poWatiTemplate", "").ok, false);
});

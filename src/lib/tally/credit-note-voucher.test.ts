import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCreditNoteVoucher, type CreditNoteVoucherInput } from "./credit-note-voucher";

const input: CreditNoteVoucherInput = {
  company: "Mahek", voucherType: "Credit Note", number: "CN/26-27/1", date: "2026-12-30",
  party: { ledger: "A & B", gstin: "27ABIPK2688M1Z0", state: "Maharashtra", interstate: false },
  lines: [{ amountPaise: 49000, gstBp: 1800 }, { amountPaise: 35400, gstBp: 1800 }],
  allocations: [{ billNo: "MMI/26-27/1119", amountPaise: 80000 }, { billNo: null, amountPaise: 4400 }],
  ledgers: { discount: "Discount Allowed", cgst: "CGST", sgst: "SGST", igst: "IGST" },
  narration: "MahekOne credit note",
};

/** Signed rupee amounts of the voucher's ledger lines, bill allocations left out. */
const ledgerAmounts = (xml: string) =>
  [...xml.replace(/<BILLALLOCATIONS\.LIST>[\s\S]*?<\/BILLALLOCATIONS\.LIST>/g, "").matchAll(/<AMOUNT>(-?[\d.]+)<\/AMOUNT>/g)].map((m) => Math.round(Number(m[1]) * 100));

test("the voucher balances to the paisa and carries the bills", () => {
  const v = buildCreditNoteVoucher(input);
  assert.ok(!("error" in v));
  assert.equal(v.totalPaise, 84400);
  assert.equal(ledgerAmounts(v.xml).reduce((s, n) => s + n, 0), 0);
  assert.match(v.xml, /<BILLTYPE>Agst Ref<\/BILLTYPE>/);
  assert.match(v.xml, /<BILLTYPE>On Account<\/BILLTYPE>/);
  assert.match(v.xml, /<PARTYLEDGERNAME>A &amp; B<\/PARTYLEDGERNAME>/);
  assert.match(v.xml, /ACTION="Create"/);
});

test("interstate books IGST, and a missing ledger is refused", () => {
  const v = buildCreditNoteVoucher({ ...input, party: { ...input.party, interstate: true } });
  assert.ok(!("error" in v));
  assert.match(v.xml, /<LEDGERNAME>IGST<\/LEDGERNAME>/);
  assert.equal(ledgerAmounts(v.xml).reduce((s, n) => s + n, 0), 0);
  assert.ok("error" in buildCreditNoteVoucher({ ...input, ledgers: { ...input.ledgers, discount: "" } }));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { billPrefix, buildSalesVoucher, financialYear, nextBillNumber, parseImportResult, placeOfSupply, rupees, type SalesVoucherInput } from "./sales-voucher";

/* MMI/26-27/2197 as the office typed it, 4 December 2026: five lines at 18%,
   ₹37,619.52 taxable, ₹3,385.76 CGST and SGST, R/off -0.04, ₹44,391. */
const line = (stockItem: string, qty: number, ratePaise: number) => {
  const gross = qty * ratePaise;
  return { stockItem, unit: "Can", qty, grossPaise: gross, discountBp: 0, discountPaise: 0, transportPaise: 0, gstBp: 1800 };
};
const v2197: SalesVoucherInput = {
  company: "MAHEK MARKETING INDIA - (from 1-Apr-26)",
  voucherType: "Sales",
  number: "MMI/26-27/2197",
  date: "2026-12-04",
  party: { ledger: "VISHWAS HARDWARE", gstin: "27ABIPK2688M1Z0", state: "Maharashtra", interstate: false },
  lines: [
    line("Nano Thinner - 5 Liter (6 Can/Box)", 36, 47627),
    line("Mahek Universal Thinner - 1 Liter (32 Can/Box)", 32, 13220),
    line("Mahek Universal Thinner - 5 Liter (06 Can/Box)", 6, 63390),
    line("Nano Thinner - 1 Liter (32 Can/Box)", 96, 10000),
    line("Nano Thinner - 0.5 Liter(50 Can/Box)", 50, 5680),
  ],
  ledgers: { sales: "GST Sales", cgst: "CGST Outward", sgst: "SGST Outward", igst: "IGST Outward", roundOff: "R/off", freight: "" },
  godown: "Main Location",
  batch: "Primary Batch",
  dispatch: { shippedBy: "Joyti Roadlines", destination: "PANDHARPUR", terms: ["Door Delivery", "To Pay"] },
  narration: "MahekOne order 4521",
};

test("the voucher carries the office's own figures for bill 2197", () => {
  const v = buildSalesVoucher(v2197);
  assert.ok(!("error" in v));
  assert.equal(v.taxablePaise, 3761952);
  assert.equal(v.taxPaise, 677152);
  assert.equal(v.totalPaise - v.roundOffPaise, 4439104);
  assert.equal(v.totalPaise, 4439100);
  assert.equal(v.roundOffPaise, -4);
  assert.match(v.xml, /<LEDGERNAME>CGST Outward<\/LEDGERNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><AMOUNT>3385.76<\/AMOUNT>/);
  assert.match(v.xml, /<LEDGERNAME>SGST Outward<\/LEDGERNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><AMOUNT>3385.76<\/AMOUNT>/);
  assert.match(v.xml, /<LEDGERNAME>R\/off<\/LEDGERNAME><ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE><AMOUNT>-0.04<\/AMOUNT>/);
  assert.match(v.xml, /<LEDGERNAME>VISHWAS HARDWARE<\/LEDGERNAME><ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE><ISPARTYLEDGER>Yes<\/ISPARTYLEDGER><AMOUNT>-44391.00<\/AMOUNT>/);
  assert.match(v.xml, /<RATE>476.2700\/Can<\/RATE><DISCOUNT>0<\/DISCOUNT><AMOUNT>17145.72<\/AMOUNT><ACTUALQTY>36 Can<\/ACTUALQTY>/);
  assert.match(v.xml, /<GODOWNNAME>Main Location<\/GODOWNNAME><BATCHNAME>Primary Batch<\/BATCHNAME>/);
  assert.match(v.xml, /<BASICORDERTERMS>Door Delivery<\/BASICORDERTERMS><BASICORDERTERMS>To Pay<\/BASICORDERTERMS>/);
  assert.doesNotMatch(v.xml, /IGST/);
});

test("debits and credits balance on every bill", () => {
  for (const input of [v2197, { ...v2197, party: { ...v2197.party, interstate: true } }]) {
    const v = buildSalesVoucher(input);
    assert.ok(!("error" in v));
    // Every AMOUNT directly in a ledger line or an item's accounting line (not the batch or bill copies).
    const amounts = [...v.xml.matchAll(/<(?:LEDGERENTRIES|ACCOUNTINGALLOCATIONS)\.LIST><LEDGERNAME>[^<]*<\/LEDGERNAME><ISDEEMEDPOSITIVE>\w+<\/ISDEEMEDPOSITIVE>(?:<ISPARTYLEDGER>Yes<\/ISPARTYLEDGER>)?<AMOUNT>(-?[\d.]+)<\/AMOUNT>/g)].map((m) => Math.round(Number(m[1]) * 100));
    assert.equal(amounts.reduce((s, a) => s + a, 0), 0);
  }
});

test("another state's party is billed IGST, the whole GST on one line", () => {
  const v = buildSalesVoucher({ ...v2197, party: { ...v2197.party, gstin: "24AAAAA0000A1Z5", state: "Gujarat", interstate: true } });
  assert.ok(!("error" in v));
  assert.match(v.xml, /<LEDGERNAME>IGST Outward<\/LEDGERNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><AMOUNT>6771.51<\/AMOUNT>/);
  assert.doesNotMatch(v.xml, /CGST|SGST/);
  assert.match(v.xml, /<PLACEOFSUPPLY>Gujarat<\/PLACEOFSUPPLY>/);
});

test("GST is worked on each rate's total, as Tally works it, CGST and SGST alike", () => {
  const at = (grossPaise: number, gstBp: number) => ({ stockItem: "X", unit: "Can", qty: 1, grossPaise, discountBp: 0, discountPaise: 0, transportPaise: 0, gstBp });
  const v = buildSalesVoucher({ ...v2197, lines: [at(1001, 1800), at(1001, 1800), at(10000, 1200)] });
  assert.ok(!("error" in v));
  // 18% on 20.02 = 3.6036 → 1.80 + 1.80; 12% on 100 = 6 + 6 → 3.60 + 12.00
  assert.equal(v.taxPaise, 1560);
  assert.match(v.xml, /CGST Outward<\/LEDGERNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><AMOUNT>7.80</);
  assert.match(v.xml, /SGST Outward<\/LEDGERNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><AMOUNT>7.80</);
  assert.ok("error" in buildSalesVoucher({ ...v2197, lines: [at(1000, 0)] }));
});

test("a discount goes on the line; transport needs its own ledger", () => {
  const disc = { stockItem: "X", unit: "Can", qty: 10, grossPaise: 100000, discountBp: 500, discountPaise: 5000, transportPaise: 0, gstBp: 1800 };
  const v = buildSalesVoucher({ ...v2197, lines: [disc] });
  assert.ok(!("error" in v));
  assert.match(v.xml, /<RATE>100.0000\/Can<\/RATE><DISCOUNT>5<\/DISCOUNT><AMOUNT>950.00<\/AMOUNT>/);
  const freight = { ...disc, transportPaise: 2000 };
  assert.match((buildSalesVoucher({ ...v2197, lines: [freight] }) as { error: string }).error, /Freight ledger/);
  const ok = buildSalesVoucher({ ...v2197, lines: [freight], ledgers: { ...v2197.ledgers, freight: "Freight Outward" } });
  assert.ok(!("error" in ok));
  assert.equal(ok.taxablePaise, 97000);
  assert.match(ok.xml, /<LEDGERNAME>Freight Outward<\/LEDGERNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><AMOUNT>20.00<\/AMOUNT>/);
});

test("nothing that is not a bill is built", () => {
  assert.ok("error" in buildSalesVoucher({ ...v2197, lines: [] }));
  assert.ok("error" in buildSalesVoucher({ ...v2197, lines: [{ ...v2197.lines[0], qty: 0 }] }));
  assert.ok("error" in buildSalesVoucher({ ...v2197, lines: [{ ...v2197.lines[0], qty: 1.5 }] }));
});

test("names are escaped, and the only request is Create of one Sales voucher", () => {
  const v = buildSalesVoucher({ ...v2197, party: { ...v2197.party, ledger: "A & B <Traders>" } });
  assert.ok(!("error" in v));
  assert.match(v.xml, /<PARTYLEDGERNAME>A &amp; B &lt;Traders&gt;<\/PARTYLEDGERNAME>/);
  assert.match(v.xml, /<TALLYREQUEST>Import Data<\/TALLYREQUEST>/);
  assert.equal(v.xml.match(/<VOUCHER /g)?.length, 1);
  assert.match(v.xml, /ACTION="Create"/);
  assert.doesNotMatch(v.xml, /ACTION="(?:Alter|Delete|Cancel)"|<LEDGER |<STOCKITEM |<GROUP /);
});

test("MahekOne writes to Tally from the two voucher files only", () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".test.ts") && /TALLYREQUEST>\s*Import/.test(readFileSync(p, "utf8"))) offenders.push(p);
    }
  };
  walk(join(process.cwd(), "src"));
  assert.deepEqual(offenders.map((p) => p.replace(/\\/g, "/").replace(/.*\/src\//, "src/")), ["src/lib/tally/credit-note-voucher.ts", "src/lib/tally/sales-voucher.ts"]);
});

test("the next number is one past every number either side holds", () => {
  assert.equal(nextBillNumber("MMI/26-27/", ["MMI/26-27/2196", "MMI/26-27/2197", "MMI/25-26/9999", null]), "MMI/26-27/2198");
  // 2198 was confirmed here and never reached Tally: still taken.
  assert.equal(nextBillNumber("MMI/26-27/", ["MMI/26-27/2197", "mmi/26-27/ 2198"]), "MMI/26-27/2199");
  assert.equal(nextBillNumber("MMI/26-27/", ["MMI/26-27/002200", "MMI/26-27/2201/2", "MMI/26-27/ABC"]), "MMI/26-27/2202");
  assert.equal(nextBillNumber("MMI/27-28/", ["MMI/26-27/2201"]), "MMI/27-28/1");
});

test("the series follows the financial year", () => {
  assert.equal(financialYear("2026-12-05"), "26-27");
  assert.equal(financialYear("2027-03-31"), "26-27");
  assert.equal(financialYear("2027-04-01"), "27-28");
  assert.equal(billPrefix("MMI/{fy}/", "2026-12-05"), "MMI/26-27/");
});

test("place of supply comes from the GSTIN, else the state, never a guess", () => {
  assert.deepEqual(placeOfSupply({ gstin: "27ABIPK2688M1Z0", state: null }, "27"), { state: "Maharashtra", interstate: false });
  assert.deepEqual(placeOfSupply({ gstin: "24AAAAA0000A1Z5", state: "Maharashtra" }, "27"), { state: "Gujarat", interstate: true });
  assert.deepEqual(placeOfSupply({ gstin: null, state: "karnataka" }, "27"), { state: "Karnataka", interstate: true });
  assert.ok("error" in placeOfSupply({ gstin: null, state: null }, "27"));
  // A text setting of 27 comes back from the jsonb column as the number 27 (CI, 5 December 2026).
  assert.deepEqual(placeOfSupply({ gstin: "27ABIPK2688M1Z0", state: null }, 27 as unknown as string), { state: "Maharashtra", interstate: false });
  assert.ok("error" in placeOfSupply({ gstin: null, state: "Narnia" }, "27"));
});

test("Tally's answer: only CREATED says a voucher exists", () => {
  assert.deepEqual(parseImportResult("<RESPONSE><CREATED>1</CREATED><ALTERED>0</ALTERED><ERRORS>0</ERRORS></RESPONSE>"), { created: 1, altered: 0, errors: 0, message: null });
  const bad = parseImportResult("<RESPONSE><LINEERROR>Stock Item &apos;X&apos; does not exist!</LINEERROR><CREATED>0</CREATED><ERRORS>1</ERRORS></RESPONSE>");
  assert.equal(bad.created, 0);
  assert.equal(bad.message, "Stock Item 'X' does not exist!");
  assert.equal(rupees(-4439100), "-44391.00");
  assert.equal(rupees(-4), "-0.04");
});

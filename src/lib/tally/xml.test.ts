import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeTallyText, einvoiceTagsSeen, einvoiceVouchersRequest, isOtherCompany, ledgersRequest, otherCompanyNames, parseEinvoices, tdlDate, parseCompanies, parseLedgers, parseStockItems, parseVoucherLines, parseVouchers, pickCompany, stockItemsRequest, tallyAmountToPaise, tallyDate, tallyError, voucherLinesRequest, vouchersRequest } from "./xml";

test("amounts become paise without a float in between", () => {
  assert.equal(tallyAmountToPaise("45189.00"), 4518900);
  assert.equal(tallyAmountToPaise("1,222.5"), 122250);
  assert.equal(tallyAmountToPaise("-31794"), -3179400);
  assert.equal(tallyAmountToPaise("(-)12.00"), -1200);
  assert.equal(tallyAmountToPaise("0.105"), 11);
  assert.equal(tallyAmountToPaise(""), 0);
  assert.equal(tallyAmountToPaise("abc"), 0);
});

test("Tally's text: entities, stray line breaks and control characters", () => {
  assert.equal(decodeTallyText("MAHARASHTRA PAINTS&#13;&#10;&#13;&#10;"), "MAHARASHTRA PAINTS");
  assert.equal(decodeTallyText("Geeta Paints &amp; H/w&#4; Stores"), "Geeta Paints & H/w Stores");
  assert.equal(tallyDate("20260401"), "2026-04-01");
  assert.equal(tallyDate("1-Apr-26"), null);
});

test("vouchers: one row each, cancelled and optional read, bad rows skipped", () => {
  const xml = `<ROWS>
 <V><G>g1</G><A>199518</A><D>20260401</D><T>Sales</T><N>MMI/26-27/0001</N><P>MAHARASHTRA PAINTS&#13;&#10;</P><M>45189.00</M><C>No</C><O>No</O></V>
 <V><G>g2</G><A>12</A><D>20260402</D><T>Receipt</T><N>1</N><P>A &amp; B</P><M>-3296</M><C>Yes</C><O>No</O></V>
 <V><G>g3</G><A>13</A><D></D><T>Sales</T><N>X</N><P/><M>1</M><C>No</C><O>No</O></V>
</ROWS>`;
  const v = parseVouchers(xml);
  assert.equal(v.length, 2);
  assert.deepEqual(v[0], { guid: "g1", alterId: 199518, date: "2026-04-01", type: "Sales", number: "MMI/26-27/0001", party: "MAHARASHTRA PAINTS", amountPaise: 4518900, cancelled: false, optional: false });
  assert.equal(v[1].party, "A & B");
  assert.equal(v[1].amountPaise, 329600);
  assert.equal(v[1].cancelled, true);
});

test("ledgers: the balance carries its side as a sign", () => {
  const xml = `<ROWS><L><G>l1</G><A>5</A><N>AADINATH PAINTS</N><P>SUNDRY DEBTORS - Maharashtra</P><R>Sundry Debtors</R><OB>1222</OB><OD>Yes</OD><CB>1,222.00</CB><CD>No</CD><GST>27CLVPM5823R1ZX</GST><PH></PH></L></ROWS>`;
  const [l] = parseLedgers(xml);
  assert.equal(l.openingPaise, 122200);
  assert.equal(l.closingPaise, -122200);
  assert.equal(l.phone, null);
  assert.equal(l.primaryGroup, "Sundry Debtors");
});

test("companies, and which one is read", () => {
  const xml = `<ROWS><C><N>MAHEK MARKETING INDIA - (from 1-Apr-26)</N><P>E:\\TallyPrime\\Tally Data\\100003</P><F>20260401</F></C><C><N>MAHEK (from 1-Apr-25)</N><P>x</P><F>20250401</F></C></ROWS>`;
  const cs = parseCompanies(xml);
  assert.equal(cs.length, 2);
  assert.equal(pickCompany(cs, "")?.name, "MAHEK MARKETING INDIA - (from 1-Apr-26)");
  assert.equal(pickCompany(cs, "mahek (from 1-apr-25)")?.name, "MAHEK (from 1-Apr-25)");
  assert.equal(pickCompany(cs, "Somebody else"), null);
  assert.equal(pickCompany([], ""), null);
});

test("requests pin the company, escaped, and are read-only", () => {
  const r = vouchersRequest("A & B <1>");
  assert.match(r, /<SVCURRENTCOMPANY>A &amp; B &lt;1&gt;<\/SVCURRENTCOMPANY>/);
  assert.match(r, /<TALLYREQUEST>Export<\/TALLYREQUEST>/);
  assert.doesNotMatch(ledgersRequest(), /SVCURRENTCOMPANY/);
  assert.doesNotMatch(r + ledgersRequest() + stockItemsRequest(), /Import/);
  assert.equal(tallyError("<RESPONSE><LINEERROR>Could not find Report &apos;X&apos;!</LINEERROR></RESPONSE>"), "Could not find Report 'X'!");
});

test("stock items: the exact name, the can, and how many to a box", () => {
  const xml =
    "<ROWS><I><G>g1</G><A>7</A><N>Nano Thinner - 5 Liter (6 Can/Box)</N><P>&#4; Primary</P><U>Can</U><X>Box</X><D>6</D></I>" +
    "<I><G>g2</G><A></A><N>Astar M245 Thinner - 1 Liter (Loose)</N><P>Thinners</P><U>Can</U><X>&#4; Not Applicable</X><D>1</D></I>" +
    "<I><G></G><N>no guid</N></I></ROWS>";
  assert.deepEqual(parseStockItems(xml), [
    { guid: "g1", alterId: 7, name: "Nano Thinner - 5 Liter (6 Can/Box)", parent: null, baseUnit: "Can", altUnit: "Box", perAltUnit: 6 },
    { guid: "g2", alterId: null, name: "Astar M245 Thinner - 1 Liter (Loose)", parent: "Thinners", baseUnit: "Can", altUnit: null, perAltUnit: null },
  ]);
});

/* ------------------------------------------------ e-invoice read back */

const EINV = `<ENVELOPE><BODY><DATA><COLLECTION>
<VOUCHER REMOTEID="r1" VCHTYPE="Sales" ACTION="Create" OBJVIEW="Invoice Voucher View">
 <DATE TYPE="Date">20261207</DATE><GUID TYPE="String">guid-1</GUID>
 <VOUCHERNUMBER>MMI/26-27/2238</VOUCHERNUMBER>
 <IRNACKNO>112610012345678</IRNACKNO><IRNACKDATE>20261207</IRNACKDATE>
 <IRN>A5C12DCA80E743321740B001FD70953E8738D109865D28BA4013750F2046F229</IRN>
 <IRNCANCELLED>No</IRNCANCELLED>
 <EWAYBILLDETAILS.LIST><BILLDATE>20261207</BILLDATE><BILLNUMBER>3312 4455 6677</BILLNUMBER><BILLSTATUS>Generated</BILLSTATUS></EWAYBILLDETAILS.LIST>
 <ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>ENAMEL WHITE 20 LTR</STOCKITEMNAME><ACTUALQTY> 10 Can</ACTUALQTY></ALLINVENTORYENTRIES.LIST>
</VOUCHER>
<VOUCHER REMOTEID="r2" VCHTYPE="Sales"><DATE>20261207</DATE><GUID>guid-2</GUID><VOUCHERNUMBER>MMI/26-27/2239</VOUCHERNUMBER><IRNACKNO/><EWAYBILLDETAILS.LIST/></VOUCHER>
<VOUCHER REMOTEID="r3" VCHTYPE="Sales"><DATE>20261206</DATE><GUID>guid-3</GUID><VOUCHERNUMBER>MMI/26-27/2230</VOUCHERNUMBER><EWAYBILLNO>781234567890</EWAYBILLNO></VOUCHER>
</COLLECTION></DATA></BODY></ENVELOPE>`;

test("the e-invoice and e-way bill are found by shape; a bill without them is left out", () => {
  const rows = parseEinvoices(EINV);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    guid: "guid-1",
    number: "MMI/26-27/2238",
    date: "2026-12-07",
    irn: "a5c12dca80e743321740b001fd70953e8738d109865d28ba4013750f2046f229",
    ackNo: "112610012345678",
    ackDate: "2026-12-07",
    irnCancelled: false,
    ewayBillNo: "331244556677",
    ewayBillDate: "2026-12-07",
  });
  assert.equal(rows[1].ewayBillNo, "781234567890");
  assert.equal(rows[1].irn, null);
  assert.ok(einvoiceTagsSeen(EINV).includes("IRNACKNO"));
});

test("the e-invoice read is an Export of recent sales only, and its date is one Tally reads", () => {
  assert.equal(tdlDate("2026-12-01"), "1-Dec-2026");
  const r = einvoiceVouchersRequest("2026-11-27", ["Sales", "GST Sales"], "MAHEK MARKETING INDIA 26-27");
  assert.match(r, /<TALLYREQUEST>Export<\/TALLYREQUEST>/);
  assert.doesNotMatch(r, /Import/);
  assert.match(r, /\$VoucherTypeName = &quot;GST Sales&quot;/);
  assert.match(r, /27-Nov-2026/);
});

/* ------------------------------------------------ money in and out */

test("a company kept beside the main one is never read as it, alone or first in the list", () => {
  const others = otherCompanyNames(" MELODY MARKETING, ");
  const main = { name: "MAHEK MARKETING INDIA - (from 1-Apr-26)", dataPath: "", booksFrom: "2026-04-01" };
  const melody = { name: "MELODY MARKETING", dataPath: "", booksFrom: "2026-04-01" };
  assert.equal(pickCompany([melody], "", others), null);
  assert.equal(pickCompany([melody, main], "", others)?.name, main.name);
  assert.equal(pickCompany([melody, main], "melody marketing", others)?.name, "MELODY MARKETING", "unless the settings name it");
  assert.ok(isOtherCompany("Melody Marketing - (from 1-Apr-27)", others));
  assert.ok(!isOtherCompany(main.name, others) && !isOtherCompany(main.name, []));
});

test("voucher lines: asked above an AlterID, read-only, and without the bank's fields when told", () => {
  const r = voucherLinesRequest(512, "A & B");
  assert.match(r, /\$AlterID &gt; 512/);
  assert.match(r, /<SVCURRENTCOMPANY>A &amp; B<\/SVCURRENTCOMPANY>/);
  assert.match(r, /<TALLYREQUEST>Export<\/TALLYREQUEST>/);
  assert.doesNotMatch(r, /Import/);
  assert.match(r, /BankAllocations/);
  assert.doesNotMatch(voucherLinesRequest(0, "X", false), /BankAllocations/);
});

test("voucher lines: the same whether entries sit inside the voucher's tag or after it", () => {
  const e1 = "<E><LG>b1</LG><LN>HDFC Bank</LN><M>22,000.00</M><D>No</D><U>UTR123</U><I>&#4; Not Applicable</I><BD>20261202</BD></E>";
  const e2 = "<E><LG></LG><LN>A LANDLORD &amp; CO</LN><M>22000</M><D>Yes</D><U/><I></I><BD></BD></E>";
  const head = "<G>g1</G><A>7</A><NR>Dec rent</NR>";
  const want = [
    {
      guid: "g1",
      alterId: 7,
      narration: "Dec rent",
      lines: [
        { ledgerGuid: "b1", ledgerName: "HDFC Bank", amountPaise: -2200000, reference: "UTR123", clearedOn: "2026-12-02" },
        { ledgerGuid: null, ledgerName: "A LANDLORD & CO", amountPaise: 2200000, reference: null, clearedOn: null },
      ],
    },
    { guid: "g2", alterId: 8, narration: null, lines: [] },
  ];
  const tail = "<V><G>g2</G><A>8</A><NR/></V>";
  assert.deepEqual(parseVoucherLines(`<ROWS><V>${head}${e1}${e2}</V>${tail}</ROWS>`), want);
  assert.deepEqual(parseVoucherLines(`<ROWS><V>${head}</V>${e1}${e2}${tail}</ROWS>`), want);
});

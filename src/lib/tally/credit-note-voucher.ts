/* ---------------------------------------------------------------------------
 * A CREDIT NOTE VOUCHER FOR TALLY — PURE: no network, no database.
 *
 * The second and only other thing MahekOne writes to Tally (the first is
 * `sales-voucher.ts`): one accounting voucher, ACTION="Create". It credits the
 * party for the exact amount, settled bill by bill ("Agst Ref", the rest "On
 * Account"), and debits the discount ledger and the GST it carried. Goods do
 * not move, so there are no stock lines, and there is no round-off: the voucher
 * total is the amount accounts approved, to the paisa.
 * ------------------------------------------------------------------------- */

import { rupees } from "./sales-voucher";
import { escapeXml } from "./xml";

export type CreditNoteVoucherInput = {
  company: string;
  voucherType: string;
  number: string;
  /** YYYY-MM-DD */
  date: string;
  party: { ledger: string; gstin: string | null; state: string; interstate: boolean };
  /** Amounts include GST. */
  lines: Array<{ amountPaise: number; gstBp: number }>;
  /** Against which bills; `billNo` null is money on account. */
  allocations: Array<{ billNo: string | null; amountPaise: number }>;
  ledgers: { discount: string; cgst: string; sgst: string; igst: string };
  narration: string;
};

const tag = (name: string, value: string) => `<${name}>${escapeXml(value)}</${name}>`;

export function buildCreditNoteVoucher(v: CreditNoteVoucherInput): { xml: string; totalPaise: number; taxPaise: number } | { error: string } {
  if (!v.ledgers.discount.trim()) return { error: "no credit note ledger is set (Settings → Accounts → Tally → Credit note ledger)" };
  const total = v.lines.reduce((s, l) => s + l.amountPaise, 0);
  if (!(total > 0)) return { error: "the credit note has no amount" };
  if (v.allocations.reduce((s, a) => s + a.amountPaise, 0) !== total) return { error: "the bills do not add up to the credit note" };

  const byRate = new Map<number, number>();
  for (const l of v.lines) byRate.set(l.gstBp, (byRate.get(l.gstBp) ?? 0) + l.amountPaise);
  let tax = 0;
  for (const [bp, gross] of byRate) tax += gross - Math.round((gross * 10000) / (10000 + bp));
  const taxable = total - tax;
  const cgst = Math.floor(tax / 2);
  if (!v.party.interstate && tax > 0 && (!v.ledgers.cgst.trim() || !v.ledgers.sgst.trim())) return { error: "the CGST and SGST ledgers are not set" };
  if (v.party.interstate && tax > 0 && !v.ledgers.igst.trim()) return { error: "the IGST ledger is not set" };

  const entry = (name: string, credit: number, extra = "") =>
    "<LEDGERENTRIES.LIST>" + tag("LEDGERNAME", name) + tag("ISDEEMEDPOSITIVE", credit < 0 ? "Yes" : "No") + tag("AMOUNT", rupees(credit)) + extra + "</LEDGERENTRIES.LIST>";
  const bills = v.allocations
    .filter((a) => a.amountPaise > 0)
    .map(
      (a) =>
        "<BILLALLOCATIONS.LIST>" +
        (a.billNo ? tag("NAME", a.billNo) : "") +
        tag("BILLTYPE", a.billNo ? "Agst Ref" : "On Account") +
        tag("AMOUNT", rupees(a.amountPaise)) +
        "</BILLALLOCATIONS.LIST>",
    )
    .join("");
  const taxes = v.party.interstate
    ? tax > 0 ? entry(v.ledgers.igst, -tax) : ""
    : tax > 0 ? entry(v.ledgers.cgst, -cgst) + entry(v.ledgers.sgst, -(tax - cgst)) : "";

  const date = v.date.replace(/-/g, "");
  const voucher =
    `<VOUCHER VCHTYPE="${escapeXml(v.voucherType)}" ACTION="Create" OBJVIEW="Accounting Voucher View">` +
    tag("DATE", date) +
    tag("VOUCHERTYPENAME", v.voucherType) +
    tag("VOUCHERNUMBER", v.number) +
    tag("REFERENCE", v.number) +
    tag("PARTYLEDGERNAME", v.party.ledger) +
    (v.party.gstin ? tag("PARTYGSTIN", v.party.gstin) : "") +
    tag("PLACEOFSUPPLY", v.party.state) +
    tag("PERSISTEDVIEW", "Accounting Voucher View") +
    tag("NARRATION", v.narration) +
    entry(v.party.ledger, total, tag("ISPARTYLEDGER", "Yes") + bills) +
    entry(v.ledgers.discount, -taxable) +
    taxes +
    "</VOUCHER>";

  const xml =
    "<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC>" +
    "<REPORTNAME>Vouchers</REPORTNAME><STATICVARIABLES>" +
    tag("SVCURRENTCOMPANY", v.company) +
    "</STATICVARIABLES></REQUESTDESC><REQUESTDATA>" +
    `<TALLYMESSAGE xmlns:UDF="TallyUDF">${voucher}</TALLYMESSAGE>` +
    "</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>";

  return { xml, totalPaise: total, taxPaise: tax };
}

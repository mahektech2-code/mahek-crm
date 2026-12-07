/* ---------------------------------------------------------------------------
 * A SALES VOUCHER FOR TALLY — PURE: no network, no database.
 *
 * The ONE place MahekOne writes to Tally (docs/agents/tally.md, "Creating the
 * bill in Tally"). It builds exactly one kind of request: Import of a single
 * Sales voucher with ACTION="Create". Never Alter, never Delete, never a
 * master — a missing stock item or party ledger is refused before anything is
 * built, not created. `sales-voucher.test.ts` pins that.
 *
 * The voucher is the shape the office already types (read off MMI/26-27/2197,
 * 5 December 2026): Item Invoice, each line a stock item at a rate per Can
 * from Main Location / Primary Batch into GST Sales, then CGST and SGST
 * Outward (IGST Outward to another state), then R/off. The lines are
 * MahekOne's own (`billFigures`); the GST is worked the way TALLY works it —
 * on each rate's taxable total, half to CGST and half to SGST, each rounded —
 * not summed from MahekOne's line-by-line GST, which can differ by a paisa
 * (2197: ₹6,771.52 in Tally, ₹6,771.51 summed). Every figure is SENT, not
 * left to Tally, and is exactly what Tally would have put there itself.
 * ------------------------------------------------------------------------- */

import { roundBill } from "@/lib/bill-round";
import { escapeXml, tallyError } from "./xml";

/** GST state codes (the first two digits of a GSTIN) and the names Tally uses. */
export const GST_STATES: Record<string, string> = {
  "01": "Jammu & Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand",
  "06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim",
  "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya",
  "18": "Assam", "19": "West Bengal", "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh",
  "24": "Gujarat", "26": "Dadra & Nagar Haveli and Daman & Diu", "27": "Maharashtra", "29": "Karnataka", "30": "Goa",
  "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry", "35": "Andaman & Nicobar Islands",
  "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh",
};

const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * Where the goods are supplied, and so which GST: the party's GSTIN says its
 * state; without one, the state written on its profile. Neither is a refusal —
 * guessing Maharashtra would put IGST on a bill as CGST and SGST.
 */
export function placeOfSupply(p: { gstin: string | null; state: string | null }, companyStateCode: string): { state: string; interstate: boolean } | { error: string } {
  const code = p.gstin?.trim().slice(0, 2) ?? "";
  let state: string | null = GST_STATES[code] ?? null;
  if (!state && p.state?.trim()) {
    const want = norm(p.state);
    state = Object.values(GST_STATES).find((s) => norm(s) === want) ?? null;
    if (!state) return { error: `the party's state "${p.state.trim()}" is not one GST knows` };
  }
  if (!state) return { error: "the party has no GSTIN and no state, so the bill cannot say CGST and SGST or IGST" };
  const home = GST_STATES[String(companyStateCode).trim().padStart(2, "0")];
  if (!home) return { error: `the company's state code "${companyStateCode}" is not a GST state (Settings → Accounts → Tally)` };
  return { state, interstate: state !== home };
}

/** "26-27" for any day from 1 April 2026 to 31 March 2027. */
export function financialYear(isoDate: string): string {
  const [y, m] = isoDate.split("-").map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${String(start % 100).padStart(2, "0")}-${String((start + 1) % 100).padStart(2, "0")}`;
}

/** The series a bill dated `isoDate` is numbered in: "MMI/{fy}/" → "MMI/26-27/". */
export const billPrefix = (format: string, isoDate: string) => format.trim().replace("{fy}", financialYear(isoDate));

/**
 * THE NEXT BILL NUMBER: one past the highest in the series, among every number
 * Tally holds AND every number MahekOne holds — a number confirmed here that
 * never reached Tally is still taken (MMI/26-27/2198, 5 December 2026), and
 * reusing it would give two bills one number. Padding is not a difference.
 */
export function nextBillNumber(prefix: string, taken: Iterable<string | null>): string {
  const tight = (s: string) => s.toUpperCase().replace(/\s+/g, "");
  const p = tight(prefix);
  let max = 0;
  for (const raw of taken) {
    if (!raw) continue;
    const n = tight(raw);
    if (!n.startsWith(p)) continue;
    // "2198" and "002198" count; "2198/1" (one line of a split bill) is 2198 too.
    const m = /^(\d+)(?:\/\d+)?$/.exec(n.slice(p.length));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix.trim()}${max + 1}`;
}

/* --------------------------------------------------------------- the voucher */

export type VoucherLineInput = {
  stockItem: string;
  /** The unit Tally counts the item in — "Can". */
  unit: string;
  qty: number;
  /** Before discount, exact paise: `billFigures().amountPaise`. */
  grossPaise: number;
  discountBp: number;
  /** `billFigures().discountedPaise` — the DISCOUNT, despite the name. */
  discountPaise: number;
  transportPaise: number;
  /** GST on this line, basis points: 1800 is 18%. */
  gstBp: number;
};

export type SalesVoucherInput = {
  company: string;
  voucherType: string;
  number: string;
  /** YYYY-MM-DD */
  date: string;
  party: { ledger: string; gstin: string | null; state: string; interstate: boolean };
  lines: VoucherLineInput[];
  ledgers: { sales: string; cgst: string; sgst: string; igst: string; roundOff: string; freight: string };
  godown: string;
  batch: string;
  dispatch: { shippedBy: string | null; destination: string | null; terms: string[] };
  narration: string;
};

export type SalesVoucher = {
  xml: string;
  totalPaise: number;
  taxablePaise: number;
  taxPaise: number;
  roundOffPaise: number;
};

/** Paise as Tally writes rupees: -4439104 → "-44391.04". */
export function rupees(paise: number): string {
  const neg = paise < 0;
  const a = Math.abs(Math.round(paise));
  return `${neg ? "-" : ""}${Math.floor(a / 100)}.${String(a % 100).padStart(2, "0")}`;
}

/** A rate per unit to four places, without a float's tail: 1714572 paise over 36 → "476.2700". */
function rateText(grossPaise: number, qty: number): string {
  const tenThousandths = Math.round((grossPaise * 100) / qty);
  return `${Math.floor(tenThousandths / 10000)}.${String(tenThousandths % 10000).padStart(4, "0")}`;
}

const tag = (name: string, value: string) => `<${name}>${escapeXml(value)}</${name}>`;

/** A ledger line. `credit` is signed the way the books read it: sales and tax positive, the party negative. */
function ledgerEntry(name: string, credit: number, party = false): string {
  return (
    "<LEDGERENTRIES.LIST>" +
    tag("LEDGERNAME", name) +
    tag("ISDEEMEDPOSITIVE", credit < 0 ? "Yes" : "No") +
    (party ? tag("ISPARTYLEDGER", "Yes") : "") +
    tag("AMOUNT", rupees(credit)) +
    "</LEDGERENTRIES.LIST>"
  );
}

/** The voucher, refused (as a reason) rather than built when it would not be the bill MahekOne holds. */
export function buildSalesVoucher(v: SalesVoucherInput): SalesVoucher | { error: string } {
  if (!v.lines.length) return { error: "the bill has no lines" };
  for (const l of v.lines) {
    if (!(l.qty > 0) || !Number.isInteger(l.qty)) return { error: `${l.stockItem}: a quantity of ${l.qty} cannot go on a bill` };
    if (l.grossPaise <= 0) return { error: `${l.stockItem}: no amount` };
  }
  const transport = v.lines.reduce((s, l) => s + (l.transportPaise || 0), 0);
  if (transport > 0 && !v.ledgers.freight.trim())
    return { error: "the bill carries transport and no Tally ledger is set for it (Settings → Accounts → Tally → Freight ledger)" };

  if (v.lines.some((l) => !(l.gstBp > 0))) return { error: "a line has no GST — a bill without GST is not a Mahek Marketing India bill" };
  const net = v.lines.map((l) => l.grossPaise - l.discountPaise);
  const taxable = net.reduce((s, n) => s + n, 0) + transport;

  /* GST per rate, on that rate's taxable total (transport taxed with its line). */
  const byRate = new Map<number, number>();
  v.lines.forEach((l, i) => byRate.set(l.gstBp, (byRate.get(l.gstBp) ?? 0) + net[i] + (l.transportPaise || 0)));
  let cgst = 0;
  let igst = 0;
  for (const [bp, base] of byRate) {
    if (v.party.interstate) igst += Math.round((base * bp) / 10000);
    else cgst += Math.round((base * bp) / 20000);
  }
  const tax = v.party.interstate ? igst : cgst * 2;
  const { totalPaise, roundOffPaise } = roundBill(taxable + tax);

  const inventory = v.lines
    .map((l, i) => {
      const qty = `${l.qty} ${l.unit}`;
      return (
        "<ALLINVENTORYENTRIES.LIST>" +
        tag("STOCKITEMNAME", l.stockItem) +
        tag("ISDEEMEDPOSITIVE", "No") +
        tag("RATE", `${rateText(l.grossPaise, l.qty)}/${l.unit}`) +
        tag("DISCOUNT", String(l.discountBp / 100)) +
        tag("AMOUNT", rupees(net[i])) +
        tag("ACTUALQTY", qty) +
        tag("BILLEDQTY", qty) +
        "<BATCHALLOCATIONS.LIST>" +
        tag("GODOWNNAME", v.godown) +
        tag("BATCHNAME", v.batch) +
        tag("AMOUNT", rupees(net[i])) +
        tag("ACTUALQTY", qty) +
        tag("BILLEDQTY", qty) +
        "</BATCHALLOCATIONS.LIST>" +
        "<ACCOUNTINGALLOCATIONS.LIST>" +
        tag("LEDGERNAME", v.ledgers.sales) +
        tag("ISDEEMEDPOSITIVE", "No") +
        tag("AMOUNT", rupees(net[i])) +
        "</ACCOUNTINGALLOCATIONS.LIST>" +
        "</ALLINVENTORYENTRIES.LIST>"
      );
    })
    .join("");

  const taxes = v.party.interstate ? ledgerEntry(v.ledgers.igst, igst) : ledgerEntry(v.ledgers.cgst, cgst) + ledgerEntry(v.ledgers.sgst, cgst);

  const party =
    "<LEDGERENTRIES.LIST>" +
    tag("LEDGERNAME", v.party.ledger) +
    tag("ISDEEMEDPOSITIVE", "Yes") +
    tag("ISPARTYLEDGER", "Yes") +
    tag("AMOUNT", rupees(-totalPaise)) +
    "<BILLALLOCATIONS.LIST>" +
    tag("NAME", v.number) +
    tag("BILLTYPE", "New Ref") +
    tag("AMOUNT", rupees(-totalPaise)) +
    "</BILLALLOCATIONS.LIST>" +
    "</LEDGERENTRIES.LIST>";

  const date = v.date.replace(/-/g, "");
  const header =
    tag("DATE", date) +
    tag("REFERENCEDATE", date) +
    tag("VOUCHERTYPENAME", v.voucherType) +
    tag("VOUCHERNUMBER", v.number) +
    tag("REFERENCE", v.number) +
    tag("PARTYLEDGERNAME", v.party.ledger) +
    tag("PARTYNAME", v.party.ledger) +
    tag("BASICBUYERNAME", v.party.ledger) +
    (v.party.gstin ? tag("PARTYGSTIN", v.party.gstin) : "") +
    tag("PLACEOFSUPPLY", v.party.state) +
    tag("STATENAME", v.party.state) +
    tag("COUNTRYOFRESIDENCE", "India") +
    tag("PERSISTEDVIEW", "Invoice Voucher View") +
    tag("VCHENTRYMODE", "Item Invoice") +
    tag("ISINVOICE", "Yes") +
    (v.dispatch.shippedBy ? tag("BASICSHIPPEDBY", v.dispatch.shippedBy) : "") +
    (v.dispatch.destination ? tag("BASICFINALDESTINATION", v.dispatch.destination) : "") +
    (v.dispatch.terms.length ? `<BASICORDERTERMS.LIST TYPE="String">${v.dispatch.terms.map((t) => tag("BASICORDERTERMS", t)).join("")}</BASICORDERTERMS.LIST>` : "") +
    tag("NARRATION", v.narration);

  const voucher =
    `<VOUCHER VCHTYPE="${escapeXml(v.voucherType)}" ACTION="Create" OBJVIEW="Invoice Voucher View">` +
    header +
    party +
    inventory +
    (transport > 0 ? ledgerEntry(v.ledgers.freight, transport) : "") +
    taxes +
    (roundOffPaise !== 0 ? ledgerEntry(v.ledgers.roundOff, roundOffPaise) : "") +
    "</VOUCHER>";

  const xml =
    "<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC>" +
    "<REPORTNAME>Vouchers</REPORTNAME><STATICVARIABLES>" +
    tag("SVCURRENTCOMPANY", v.company) +
    "</STATICVARIABLES></REQUESTDESC><REQUESTDATA>" +
    `<TALLYMESSAGE xmlns:UDF="TallyUDF">${voucher}</TALLYMESSAGE>` +
    "</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>";

  return { xml, totalPaise, taxablePaise: taxable, taxPaise: tax, roundOffPaise };
}

/* ---------------------------------------------------------- Tally's answer */

export type ImportResult = { created: number; altered: number; errors: number; message: string | null };

/**
 * What Tally said about an import. It answers HTTP 200 either way; only
 * CREATED says a voucher exists, and a LINEERROR or ERRORS says why not.
 */
export function parseImportResult(xml: string): ImportResult {
  const num = (t: string) => {
    const m = new RegExp(`<${t}>\\s*(-?\\d+)\\s*</${t}>`).exec(xml);
    return m ? Number(m[1]) : 0;
  };
  return { created: num("CREATED"), altered: num("ALTERED"), errors: num("ERRORS"), message: tallyError(xml) };
}

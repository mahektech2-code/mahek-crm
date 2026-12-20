/* ---------------------------------------------------------------------------
 * TallyPrime's XML, both ways — PURE: no network, no database.
 *
 * WHY CUSTOM REPORTS AND NOT TALLY'S OWN COLLECTIONS. Asked for its Voucher
 * collection, Tally sends every field of every voucher whatever FETCH or
 * NATIVEMETHOD says: 30 MB and eleven seconds for one financial year
 * (measured on the office book, 2 December 2026), and Tally's screen is frozen
 * for the person typing in it while it answers. A TDL report that names its
 * own fields sends only those — 1.6 MB in 1.6 seconds for the same year, and
 * the ledgers in a third of a second. That is cheap enough to read the whole
 * year every half hour, which is also what makes edits and deletions in Tally
 * show up here without any cursor to keep.
 *
 * Every report is read-only (`TALLYREQUEST` Export). Nothing here can write
 * to Tally — the one request that does is `sales-voucher.ts`, kept apart.
 * ------------------------------------------------------------------------- */

/** Text placed inside the request's XML. */
export const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/*
 * `company` pins the report to one loaded company (SVCURRENTCOMPANY). Without
 * it Tally answers from whichever company is current on its screen, which with
 * two financial years open is whichever somebody clicked last.
 */
const envelope = (id: string, tdl: string, company?: string) =>
  `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>${id}</ID></HEADER>` +
  `<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>` +
  (company ? `<SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>` : "") +
  `</STATICVARIABLES><TDL><TDLMESSAGE>${tdl}</TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;

/** A report of one line per object of `type`, each field named by a short tag. */
function report(id: string, type: string, rowTag: string, fields: Array<[tag: string, formula: string]>, fetch: string, company?: string) {
  const names = fields.map(([tag]) => `${id}F${tag}`);
  return envelope(
    id,
    `<REPORT NAME="${id}"><FORMS>${id}Form</FORMS></REPORT>` +
      `<FORM NAME="${id}Form"><PARTS>${id}Part</PARTS><XMLTAG>ROWS</XMLTAG></FORM>` +
      `<PART NAME="${id}Part"><LINES>${id}Line</LINES><REPEAT>${id}Line : ${id}Coll</REPEAT><SCROLLED>Vertical</SCROLLED></PART>` +
      `<LINE NAME="${id}Line"><FIELDS>${names.join(",")}</FIELDS><XMLTAG>${rowTag}</XMLTAG></LINE>` +
      fields.map(([tag, formula], i) => `<FIELD NAME="${names[i]}"><SET>${formula}</SET><XMLTAG>${tag}</XMLTAG></FIELD>`).join("") +
      `<COLLECTION NAME="${id}Coll"><TYPE>${type}</TYPE><FETCH>${fetch}</FETCH></COLLECTION>`,
    company,
  );
}

/** The loaded companies and where their data lives. */
export const COMPANIES_REQUEST = report(
  "MahekCompanies",
  "Company",
  "C",
  [
    ["N", "$Name"],
    ["P", "$Destination"],
    ["F", "$$PyrlYYYYMMDDFormat:$BooksFrom:\"\""],
  ],
  "Name, Destination, BooksFrom",
);

/** Every ledger: group, balances (unsigned, with the side apart), GSTIN, phone. */
export const ledgersRequest = (company?: string) => report(
  "MahekLedgers",
  "Ledger",
  "L",
  [
    ["G", "$GUID"],
    ["A", "$AlterID"],
    ["N", "$Name"],
    ["P", "$Parent"],
    ["R", "$_PrimaryGroup"],
    ["OB", "$$NumValue:$OpeningBalance"],
    ["OD", "$$IsDebit:$OpeningBalance"],
    ["CB", "$$NumValue:$ClosingBalance"],
    ["CD", "$$IsDebit:$ClosingBalance"],
    ["GST", "$PartyGSTIN"],
    ["PH", "$LedgerMobile"],
  ],
  "GUID, AlterID, Name, Parent, OpeningBalance, ClosingBalance, PartyGSTIN, LedgerMobile",
  company,
);

/** Every voucher of the loaded period — its header only, never its lines. */
export const vouchersRequest = (company?: string) => report(
  "MahekVouchers",
  "Voucher",
  "V",
  [
    ["G", "$GUID"],
    ["A", "$AlterID"],
    ["D", "$$PyrlYYYYMMDDFormat:$Date:\"\""],
    ["T", "$VoucherTypeName"],
    ["N", "$VoucherNumber"],
    ["P", "$PartyLedgerName"],
    ["M", "$$NumValue:$Amount"],
    ["C", "$IsCancelled"],
    ["O", "$IsOptional"],
  ],
  "GUID, AlterID, Date, VoucherTypeName, VoucherNumber, PartyLedgerName, Amount, IsCancelled, IsOptional",
  company,
);

/**
 * Every stock item: the exact name a Sales voucher must carry, and the unit
 * its lines are counted in ("Can", 6 to a "Box"). `$Denominator` is how many
 * base units make one alternate unit — 6 for "6 Can = 1 Box".
 */
export const stockItemsRequest = (company?: string) => report(
  "MahekItems",
  "StockItem",
  "I",
  [
    ["G", "$GUID"],
    ["A", "$AlterID"],
    ["N", "$Name"],
    ["P", "$Parent"],
    ["U", "$BaseUnits"],
    ["X", "$AdditionalUnits"],
    ["D", "$Denominator"],
  ],
  "GUID, AlterID, Name, Parent, BaseUnits, AdditionalUnits, Denominator",
  company,
);

/* ------------------------------------------------------------- reading */

/**
 * Tally's text, decoded and tidied. Names carry stray line breaks (`&#13;&#10;`
 * after half the party names in the office book) and Tally emits control
 * characters like `&#4;` that no XML parser accepts — so this is a decoder of
 * its own rather than a parser that would refuse the whole reply.
 */
export function decodeTallyText(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    // Control characters, line breaks and tabs become one space.
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "45189.00", "1,222.5", "-31794", "(-)12.00", "" -> paise, without a float in between. */
export function tallyAmountToPaise(raw: string): number {
  let s = raw.replace(/[,\s]/g, "");
  let negative = false;
  if (s.startsWith("(-)")) {
    negative = true;
    s = s.slice(3);
  }
  if (s.startsWith("-")) {
    negative = !negative;
    s = s.slice(1);
  }
  const m = /^(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[1] === "" && (m[2] ?? "") === "")) return 0;
  const whole = Number(m[1] || "0");
  const frac = (m[2] ?? "").padEnd(3, "0");
  // Round half up on the third decimal, as a rupee-and-paise amount needs.
  let paise = whole * 100 + Number(frac.slice(0, 2)) + (Number(frac[2]) >= 5 ? 1 : 0);
  if (!Number.isSafeInteger(paise)) paise = 0;
  return negative ? -paise : paise;
}

/** "20260401" -> "2026-04-01"; anything else -> null. */
export function tallyDate(raw: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const [, y, mo, d] = m;
  if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return null;
  return `${y}-${mo}-${d}`;
}

const yes = (raw: string) => /^yes$/i.test(raw.trim());

/** Every `<rowTag>…</rowTag>` as a map of its child tags to decoded text. */
function rows(xml: string, rowTag: string): Array<Record<string, string>> {
  const out: Array<Record<string, string>> = [];
  const rowRe = new RegExp(`<${rowTag}>([\\s\\S]*?)</${rowTag}>`, "g");
  for (const m of xml.matchAll(rowRe)) {
    const rec: Record<string, string> = {};
    for (const f of m[1].matchAll(/<([A-Z]+)(?:\s[^>]*)?>([\s\S]*?)<\/\1>|<([A-Z]+)\s*\/>/g)) {
      if (f[1]) rec[f[1]] = decodeTallyText(f[2]);
      else if (f[3]) rec[f[3]] = "";
    }
    out.push(rec);
  }
  return out;
}

/** Tally answers a request it could not run with a LINEERROR, not an HTTP error. */
export function tallyError(xml: string): string | null {
  const m = /<LINEERROR>([\s\S]*?)<\/LINEERROR>/.exec(xml);
  return m ? decodeTallyText(m[1]) : null;
}

export type TallyCompany = { name: string; dataPath: string; booksFrom: string | null };

export function parseCompanies(xml: string): TallyCompany[] {
  return rows(xml, "C")
    .filter((r) => r.N)
    .map((r) => ({ name: r.N, dataPath: r.P ?? "", booksFrom: tallyDate(r.F ?? "") }));
}

export type TallyLedgerRow = {
  guid: string;
  alterId: number | null;
  name: string;
  parent: string | null;
  primaryGroup: string | null;
  /** Signed paise: positive is a debit balance. */
  openingPaise: number;
  closingPaise: number;
  gstin: string | null;
  phone: string | null;
};

const signed = (amount: string, isDebit: string) => {
  const p = Math.abs(tallyAmountToPaise(amount ?? ""));
  return yes(isDebit ?? "") ? p : -p;
};
const orNull = (s: string | undefined) => (s && s.trim() ? s.trim() : null);
const intOrNull = (s: string | undefined) => (s && /^\d+$/.test(s.trim()) ? Number(s.trim()) : null);

export function parseLedgers(xml: string): TallyLedgerRow[] {
  return rows(xml, "L")
    .filter((r) => r.G && r.N)
    .map((r) => ({
      guid: r.G,
      alterId: intOrNull(r.A),
      name: r.N,
      parent: orNull(r.P),
      primaryGroup: orNull(r.R),
      openingPaise: signed(r.OB, r.OD),
      closingPaise: signed(r.CB, r.CD),
      gstin: orNull(r.GST),
      phone: orNull(r.PH),
    }));
}

export type TallyVoucherRow = {
  guid: string;
  alterId: number | null;
  date: string;
  type: string;
  number: string | null;
  party: string | null;
  /** Unsigned paise. */
  amountPaise: number;
  cancelled: boolean;
  optional: boolean;
};

export function parseVouchers(xml: string): TallyVoucherRow[] {
  const out: TallyVoucherRow[] = [];
  for (const r of rows(xml, "V")) {
    const date = tallyDate(r.D ?? "");
    // A voucher with no GUID or no date is not one this can keep track of.
    if (!r.G || !date || !r.T) continue;
    out.push({
      guid: r.G,
      alterId: intOrNull(r.A),
      date,
      type: r.T,
      number: orNull(r.N),
      party: orNull(r.P),
      amountPaise: Math.abs(tallyAmountToPaise(r.M ?? "")),
      cancelled: yes(r.C ?? ""),
      optional: yes(r.O ?? ""),
    });
  }
  return out;
}

export type TallyStockItemRow = {
  guid: string;
  alterId: number | null;
  name: string;
  parent: string | null;
  baseUnit: string | null;
  altUnit: string | null;
  perAltUnit: number | null;
};

/* Tally says "Primary" and "Not Applicable" for no group and no second unit, with a stray &#4; before them. */
const notApplicable = (s: string | undefined) => {
  const v = orNull(s);
  return v && !/^(primary|not applicable)$/i.test(v) ? v : null;
};

export function parseStockItems(xml: string): TallyStockItemRow[] {
  return rows(xml, "I")
    .filter((r) => r.G && r.N)
    .map((r) => {
      const altUnit = notApplicable(r.X);
      const per = Number((r.D ?? "").trim());
      return {
        guid: r.G,
        alterId: intOrNull(r.A),
        name: r.N,
        parent: notApplicable(r.P),
        baseUnit: orNull(r.U),
        altUnit,
        perAltUnit: altUnit && Number.isFinite(per) && per > 0 ? per : null,
      };
    });
}

export function stockItemHash(i: TallyStockItemRow): string {
  return [i.name, i.parent, i.baseUnit, i.altUnit, i.perAltUnit, i.alterId].join("\u0001");
}

/** "MELODY MARKETING, X" -> the names. */
export const otherCompanyNames = (raw: string) => raw.split(",").map((s) => s.trim()).filter(Boolean);

/**
 * Is this one of `tally.otherCompanies`? By its beginning, because Tally adds
 * "- (from 1-Apr-27)" to the name when the books are split for a new year.
 */
export const isOtherCompany = (name: string, others: string[]) => others.some((o) => name.trim().toLowerCase().startsWith(o.toLowerCase()));

/**
 * The other companies are never it, unless the settings name one outright:
 * with MELODY MARKETING the only one open, it was read as the main company
 * once (3 December 2026), and Create bill would have written into its books.
 *
 * Which loaded company to read: the one named in settings when it is open,
 * else the newest books — this year's company, not last year's left open
 * beside it. Null when nothing is loaded.
 */
export function pickCompany(open: TallyCompany[], wanted: string, others: string[] = []): TallyCompany | null {
  const companies = wanted.trim() ? open : open.filter((c) => !isOtherCompany(c.name, others));
  if (companies.length === 0) return null;
  const want = wanted.trim().toLowerCase();
  if (want) return companies.find((c) => c.name.trim().toLowerCase() === want) ?? null;
  return [...companies].sort((a, b) => (b.booksFrom ?? "").localeCompare(a.booksFrom ?? ""))[0];
}

/** What a stored row is compared on, so an unchanged one costs no write. */
export function ledgerHash(l: TallyLedgerRow): string {
  return [l.name, l.parent, l.primaryGroup, l.openingPaise, l.closingPaise, l.gstin, l.phone, l.alterId].join("\u0001");
}

export function voucherHash(v: TallyVoucherRow): string {
  return [v.date, v.type, v.number, v.party, v.amountPaise, v.cancelled, v.optional, v.alterId].join("\u0001");
}

/* ---------------------------------------------------------------------------
 * E-INVOICE AND E-WAY BILL, READ BACK (docs/agents/tally.md). Accounts make
 * the e-invoice (IRN) and the e-way bill in Tally after the bill; this brings
 * their numbers back. A named-field report cannot be used here: a field whose
 * method this Tally release does not know can fail the whole report, and the
 * e-invoice methods have changed between releases. So this asks for the
 * Voucher COLLECTION — every field — but only for the sales bills of the last
 * few days, which is small, and finds the numbers by what they look like under
 * whatever tags this release uses. `tagsSeen` reports the e-invoice tags a
 * read met, so a release that names them differently is visible on the run.
 * Still an Export: nothing here writes.
 * ------------------------------------------------------------------------- */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-01" -> "1-Dec-2026", the form `$$Date` reads. */
export function tdlDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d}-${MONTHS[m - 1]}-${y}`;
}

/** The sales bills dated `fromIso` or later, of these voucher types, every field. */
export function einvoiceVouchersRequest(fromIso: string, salesTypes: string[], company?: string): string {
  const types = salesTypes.map((t) => t.replace(/"/g, "").trim()).filter(Boolean);
  const isSale = types.length ? `(${types.map((t) => `$VoucherTypeName = "${t}"`).join(" OR ")})` : "$$IsSales:$VoucherTypeName";
  const formula = `${isSale} AND $Date >= $$Date:"${tdlDate(fromIso)}" AND NOT $IsCancelled`;
  return (
    `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>MahekEinvoices</ID></HEADER>` +
    `<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>` +
    (company ? `<SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>` : "") +
    `</STATICVARIABLES><TDL><TDLMESSAGE>` +
    `<COLLECTION NAME="MahekEinvoices" ISMODIFY="No"><TYPE>Voucher</TYPE><FETCH>*</FETCH><FILTER>MahekEinvoicesRecent</FILTER></COLLECTION>` +
    `<SYSTEM TYPE="Formulae" NAME="MahekEinvoicesRecent">${escapeXml(formula)}</SYSTEM>` +
    `</TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`
  );
}

export type TallyEinvoiceRow = {
  guid: string;
  number: string | null;
  date: string | null;
  irn: string | null;
  ackNo: string | null;
  ackDate: string | null;
  irnCancelled: boolean;
  ewayBillNo: string | null;
  ewayBillDate: string | null;
};

type Leaf = { path: string[]; tag: string; value: string };

/** Every leaf of one object's XML with the tags above it — tolerant of attributes, `.LIST` tags and self-closing tags. */
function leaves(xml: string): Leaf[] {
  const out: Leaf[] = [];
  const stack: string[] = [];
  let text = "";
  for (const m of xml.matchAll(/<(\/?)([A-Za-z][\w.:-]*)([^>]*?)(\/?)>|([^<]+)/g)) {
    if (m[5] !== undefined) {
      text += m[5];
      continue;
    }
    const [, close, tag, , selfClose] = m;
    if (selfClose) {
      text = "";
      continue;
    }
    if (!close) {
      stack.push(tag.toUpperCase());
      text = "";
      continue;
    }
    const t = tag.toUpperCase();
    if (stack[stack.length - 1] === t) {
      const value = decodeTallyText(text);
      if (value) out.push({ path: stack.slice(0, -1), tag: t, value });
      stack.pop();
    }
    text = "";
  }
  return out;
}

const HEX64 = /^[0-9a-f]{64}$/i;
const ACK = /^\d{10,20}$/;
const EWAY = /^\d{12}$/;

/** The e-invoice tags a read met, so a Tally release that names them otherwise shows up on the run. */
export function einvoiceTagsSeen(xml: string): string[] {
  const seen = new Set<string>();
  for (const l of leaves(xml)) if (/IRN|ACKNO|ACKDATE|EWAY/.test(l.tag) || l.path.some((p) => /EWAY/.test(p))) seen.add(`${l.path.filter((p) => /EWAY|IRN/.test(p)).concat(l.tag).join(">")}`);
  return [...seen].sort();
}

/**
 * Each sales bill's e-invoice and e-way bill, found by shape: the IRN is the
 * 64-hex value under an IRN tag; the acknowledgement number the long number
 * under an ACKNO tag, its date under ACKDATE; the e-way bill the 12-digit
 * number under an e-way bill tag (its BILLNUMBER inside EWAYBILLDETAILS, or an
 * EWAYBILLNO of its own), its date beside it. A bill with none of them is left
 * out — it simply has no e-invoice yet.
 */
export function parseEinvoices(xml: string): TallyEinvoiceRow[] {
  const out: TallyEinvoiceRow[] = [];
  for (const m of xml.matchAll(/<VOUCHER\b[^>]*>([\s\S]*?)<\/VOUCHER>/g)) {
    const all = leaves(m[1]);
    const top = (tag: string) => all.find((l) => l.path.length === 0 && l.tag === tag)?.value ?? null;
    const guid = top("GUID");
    if (!guid) continue;
    const irn = all.find((l) => l.tag.includes("IRN") && HEX64.test(l.value))?.value.toLowerCase() ?? null;
    const ackNo = all.find((l) => l.tag.includes("ACKNO") && ACK.test(l.value.replace(/\s/g, "")))?.value.replace(/\s/g, "") ?? null;
    const ackDate = tallyDate(all.find((l) => l.tag.includes("ACKDATE"))?.value ?? "");
    const cancelled = all.some((l) => l.tag.includes("IRN") && l.tag.includes("CANCEL") && yes(l.value));
    const inEway = (l: Leaf) => l.path.some((p) => p.includes("EWAYBILL")) || l.tag.includes("EWAYBILL");
    const ewayNo =
      all.find((l) => inEway(l) && /BILLNUMBER|BILLNO|EWAYBILLNO|EWAYBILLNUMBER/.test(l.tag) && EWAY.test(l.value.replace(/\s/g, "")))?.value.replace(/\s/g, "") ?? null;
    const ewayDate = tallyDate(all.find((l) => inEway(l) && /BILLDATE|EWAYBILLDATE/.test(l.tag))?.value ?? "");
    if (!irn && !ackNo && !ewayNo) continue;
    out.push({
      guid,
      number: top("VOUCHERNUMBER"),
      date: tallyDate(top("DATE") ?? ""),
      irn,
      ackNo,
      ackDate,
      irnCancelled: cancelled,
      ewayBillNo: ewayNo,
      ewayBillDate: ewayNo ? ewayDate : null,
    });
  }
  return out;
}

export function einvoiceHash(e: TallyEinvoiceRow): string {
  return [e.number, e.date, e.irn, e.ackNo, e.ackDate, e.irnCancelled, e.ewayBillNo, e.ewayBillDate].join("\u0001");
}

/* ---------------------------------------------------------------------------
 * MONEY IN AND OUT (docs/agents/tally.md). A voucher's header says "HDFC Bank"
 * for half the payments; only its ledger lines say what it was for. One report
 * of every line of each voucher above an AlterID — which Tally raises on every
 * new or edited voucher — so the year is asked for once and after that only
 * what changed. Named fields again, for the reason at the top of this file.
 * `bank` adds the UTR and the clearing date; a Tally release that does not
 * know those methods refuses the whole report, so the caller asks without
 * them when it does.
 * ------------------------------------------------------------------------- */
export function voucherLinesRequest(aboveAlterId: number, company: string, bank = true): string {
  const id = "MahekLines";
  const field = (line: string, tag: string, formula: string) => `<FIELD NAME="${id}${line}${tag}"><SET>${escapeXml(formula)}</SET><XMLTAG>${tag}</XMLTAG></FIELD>`;
  const head: Array<[string, string]> = [
    ["G", "$GUID"],
    ["A", "$AlterID"],
    ["NR", "$Narration"],
  ];
  const entry: Array<[string, string]> = [
    ["LG", "$GUID:Ledger:$LedgerName"],
    ["LN", "$LedgerName"],
    ["M", "$$NumValue:$Amount"],
    ["D", "$$IsDebit:$Amount"],
    ...(bank
      ? ([
          ["U", "$BankAllocations[1].UniqueReferenceNumber"],
          ["I", "$BankAllocations[1].InstrumentNumber"],
          ["BD", '$$PyrlYYYYMMDDFormat:$BankAllocations[1].BankersDate:""'],
        ] as Array<[string, string]>)
      : []),
  ];
  const names = (line: string, fs: Array<[string, string]>) => fs.map(([t]) => `${id}${line}${t}`).join(",");
  return envelope(
    id,
    `<REPORT NAME="${id}"><FORMS>${id}Form</FORMS></REPORT>` +
      `<FORM NAME="${id}Form"><PARTS>${id}Part</PARTS><XMLTAG>ROWS</XMLTAG></FORM>` +
      `<PART NAME="${id}Part"><LINES>${id}V</LINES><REPEAT>${id}V : ${id}Coll</REPEAT><SCROLLED>Vertical</SCROLLED></PART>` +
      `<LINE NAME="${id}V"><FIELDS>${names("V", head)}</FIELDS><XMLTAG>V</XMLTAG><EXPLODE>${id}Entries : Yes</EXPLODE></LINE>` +
      `<PART NAME="${id}Entries"><LINES>${id}E</LINES><REPEAT>${id}E : AllLedgerEntries</REPEAT><SCROLLED>Vertical</SCROLLED></PART>` +
      `<LINE NAME="${id}E"><FIELDS>${names("E", entry)}</FIELDS><XMLTAG>E</XMLTAG></LINE>` +
      head.map(([t, f]) => field("V", t, f)).join("") +
      entry.map(([t, f]) => field("E", t, f)).join("") +
      `<COLLECTION NAME="${id}Coll"><TYPE>Voucher</TYPE><FETCH>GUID, AlterID, Narration, AllLedgerEntries.*</FETCH><FILTER>${id}Above</FILTER></COLLECTION>` +
      `<SYSTEM TYPE="Formulae" NAME="${id}Above">${escapeXml(`$AlterID > ${Math.max(0, Math.trunc(aboveAlterId))}`)}</SYSTEM>`,
    company,
  );
}

export type TallyLineRow = {
  ledgerGuid: string | null;
  ledgerName: string;
  /** Signed paise: positive is a debit. */
  amountPaise: number;
  reference: string | null;
  clearedOn: string | null;
};
export type TallyVoucherLines = { guid: string; alterId: number | null; narration: string | null; lines: TallyLineRow[] };

/**
 * Each voucher with its lines. Read in document order, an entry belonging to
 * the voucher before it, so it does not matter whether this Tally puts the
 * exploded part inside the voucher's tag or after it.
 */
export function parseVoucherLines(xml: string): TallyVoucherLines[] {
  const out: TallyVoucherLines[] = [];
  let v: (TallyVoucherLines & { seen: boolean }) | null = null;
  let e: Record<string, string> | null = null;
  const closeEntry = () => {
    if (e && v && e.LN) {
      v.lines.push({
        ledgerGuid: orNull(e.LG),
        ledgerName: e.LN,
        amountPaise: signed(e.M, e.D),
        reference: notApplicable(e.U) ?? notApplicable(e.I),
        clearedOn: tallyDate(e.BD ?? ""),
      });
    }
    e = null;
  };
  for (const m of xml.matchAll(/<(V|E)>|<(G|A|NR|LG|LN|M|D|U|I|BD)(?:\s[^>]*)?>([^<]*)<\/\2>|<\/E>/g)) {
    if (m[1]) {
      closeEntry();
      if (m[1] === "E") e = {};
      else v = { guid: "", alterId: null, narration: null, lines: [], seen: false };
    } else if (m[2]) {
      const value = decodeTallyText(m[3]);
      if (e) (e as Record<string, string>)[m[2]] = value;
      else if (v && m[2] === "G") {
        v.guid = value;
        if (value && !v.seen) {
          v.seen = true;
          out.push(v);
        }
      } else if (v && m[2] === "A") v.alterId = intOrNull(value);
      else if (v && m[2] === "NR") v.narration = orNull(value);
    } else closeEntry();
  }
  closeEntry();
  return out.map(({ guid, alterId, narration, lines }) => ({ guid, alterId, narration, lines }));
}

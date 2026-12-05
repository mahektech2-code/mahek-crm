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

/**
 * Which loaded company to read: the one named in settings when it is open,
 * else the newest books — this year's company, not last year's left open
 * beside it. Null when nothing is loaded.
 */
export function pickCompany(companies: TallyCompany[], wanted: string): TallyCompany | null {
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

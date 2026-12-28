/* ---------------------------------------------------------------------------
 * Tally against MahekOne — PURE, like every engine: rows in, findings out.
 *
 * TWO QUESTIONS, asked the way the ledger desk asks them.
 *
 * 1. Bills: is every Tally sales voucher a bill here, for the same money on the
 *    same day — and is every bill here in Tally? Matched on the NUMBER, which
 *    is the one thing both sides were given by the same person: Mahek's bill
 *    numbers are Tally's (MMI/26-27/1119). A multi-line order became several
 *    bills here, numbered `<tally number>/1`, `/2` … (sheet-sync-and-bills.md),
 *    so those are folded back onto their Tally number and summed.
 *
 * 2. Debtors: does each customer owe the same in both? A Tally ledger is a
 *    NAME; a customer here is an id, and names are never matched (AGENTS.md,
 *    "a person is an id"). The link is made through the bills instead: the
 *    customer whose bills carry a party's vouchers IS that party. A party with
 *    no matched bill is shown as not linked rather than guessed.
 *
 * Read-only in every sense: this says where the two disagree and never decides
 * which one is right.
 * ------------------------------------------------------------------------- */

export type TallySale = {
  guid: string;
  number: string | null;
  date: string;
  party: string | null;
  amountPaise: number;
};

export type MahekBill = {
  billNo: string;
  billDate: string;
  amount: number;
  customerId: string;
  customerName: string;
};

export type SaleStatus = "match" | "amount" | "date" | "only_tally" | "only_mahekone";

export type SaleRow = {
  /** The Tally number both sides are read under. */
  number: string;
  status: SaleStatus;
  tally: { date: string; party: string | null; amountPaise: number; vouchers: number } | null;
  mahek: { date: string; amount: number; bills: string[]; customerId: string; customerName: string } | null;
  /** Tally minus MahekOne, paise. Zero when one side is missing. */
  diffPaise: number;
};

const norm = (s: string) => s.trim().toUpperCase().replace(/\s+/g, "");

/**
 * The running number without its padding: Tally pads to four digits
 * (`MMI/26-27/0001`) and some bills here were written with six
 * (`MMI/26-27/001982` for Tally's `MMI/26-27/1982`) — one bill, two spellings,
 * found on the first comparison against the real book.
 */

/** The number both sides are matched under. */
export function matchKey(number: string): string {
  return norm(number).replace(/(\D|^)0+(?=\d)(\d+)$/, "$1$2");
}

/**
 * A bill's number as Tally knows it: `MMI/26-27/1067/2` -> `MMI/26-27/1067`.
 * Only a trailing `/<digits>` that follows another `/<digits>` is the line
 * suffix — `MMI/26-27/1067` keeps its number, because `26-27` is not one. The
 * ERP's orders sharing one invoice are suffixed `/ERP<order>` (`freeBillNo`),
 * and fold the same way.
 */
export function tallyNumberOf(billNo: string): string {
  const n = norm(billNo);
  const m = /^(.*\/\d+)\/(?:ERP)?\d+$/.exec(n);
  return m ? m[1] : n;
}

/** The series a number belongs to: everything before its running number. */
export function seriesOf(number: string): string {
  return norm(number).replace(/\d+$/, "");
}

export function compareSales(input: {
  vouchers: TallySale[];
  bills: MahekBill[];
  /** Bills before this date are not expected in Tally (the company's books start here). */
  from: string;
  tolerancePaise: number;
}): SaleRow[] {
  const tally = new Map<string, { number: string; date: string; party: string | null; amountPaise: number; vouchers: number }>();
  for (const v of input.vouchers) {
    if (!v.number) continue;
    const key = matchKey(v.number);
    const cur = tally.get(key);
    if (cur) {
      cur.amountPaise += v.amountPaise;
      cur.vouchers += 1;
      if (v.date < cur.date) cur.date = v.date;
    } else {
      tally.set(key, { number: norm(v.number), date: v.date, party: v.party, amountPaise: v.amountPaise, vouchers: 1 });
    }
  }

  // Only the series Tally bills under are expected there: a series that never
  // appears in Tally is somebody else's numbering, not a missing voucher.
  const series = new Set([...tally.values()].map((t) => seriesOf(t.number)));

  const mahek = new Map<string, { number: string; date: string; amount: number; bills: string[]; customerId: string; customerName: string }>();
  for (const b of input.bills) {
    const number = tallyNumberOf(b.billNo);
    const key = matchKey(number);
    if (!tally.has(key) && (b.billDate < input.from || !series.has(seriesOf(key)))) continue;
    const cur = mahek.get(key);
    if (cur) {
      cur.amount += b.amount;
      cur.bills.push(b.billNo);
      if (b.billDate < cur.date) cur.date = b.billDate;
    } else {
      mahek.set(key, { number, date: b.billDate, amount: b.amount, bills: [b.billNo], customerId: b.customerId, customerName: b.customerName });
    }
  }

  const rows: SaleRow[] = [];
  for (const key of new Set([...tally.keys(), ...mahek.keys()])) {
    const t = tally.get(key) ?? null;
    const m = mahek.get(key) ?? null;
    // Shown as Tally writes it where Tally has it.
    const number = t?.number ?? m?.number ?? key;
    let status: SaleStatus;
    let diffPaise = 0;
    if (t && m) {
      diffPaise = t.amountPaise - m.amount;
      status = Math.abs(diffPaise) > input.tolerancePaise ? "amount" : t.date !== m.date ? "date" : "match";
    } else {
      status = t ? "only_tally" : "only_mahekone";
    }
    rows.push({
      number,
      status,
      tally: t && { date: t.date, party: t.party, amountPaise: t.amountPaise, vouchers: t.vouchers },
      mahek: m && { date: m.date, amount: m.amount, bills: m.bills, customerId: m.customerId, customerName: m.customerName },
      diffPaise,
    });
  }
  // Newest first: today's disagreement is the one somebody can still fix.
  return rows.sort((a, b) => {
    const da = a.tally?.date ?? a.mahek?.date ?? "";
    const db = b.tally?.date ?? b.mahek?.date ?? "";
    return db.localeCompare(da) || b.number.localeCompare(a.number);
  });
}

export type SalesSummary = Record<SaleStatus, { count: number; paise: number }>;

export function summariseSales(rows: SaleRow[]): SalesSummary {
  const s: SalesSummary = {
    match: { count: 0, paise: 0 },
    amount: { count: 0, paise: 0 },
    date: { count: 0, paise: 0 },
    only_tally: { count: 0, paise: 0 },
    only_mahekone: { count: 0, paise: 0 },
  };
  for (const r of rows) {
    s[r.status].count += 1;
    s[r.status].paise += r.status === "amount" ? Math.abs(r.diffPaise) : (r.tally?.amountPaise ?? r.mahek?.amount ?? 0);
  }
  return s;
}

/**
 * Which customer each Tally party is, read off the bills both sides agree on.
 * The customer most of a party's matched bills belong to; a party whose bills
 * split evenly between two customers is left unlinked rather than guessed.
 */
export function linkParties(rows: SaleRow[]): Map<string, string> {
  const votes = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (!r.tally?.party || !r.mahek) continue;
    const party = r.tally.party;
    const v = votes.get(party) ?? new Map<string, number>();
    v.set(r.mahek.customerId, (v.get(r.mahek.customerId) ?? 0) + 1);
    votes.set(party, v);
  }
  const out = new Map<string, string>();
  for (const [party, v] of votes) {
    const ranked = [...v.entries()].sort((a, b) => b[1] - a[1]);
    if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) continue;
    out.set(party, ranked[0][0]);
  }
  return out;
}

export type DebtorLedger = { guid: string; name: string; parent: string | null; closingPaise: number };
export type MahekDebtor = { customerId: string; name: string; outstanding: number };

export type DebtorStatus = "match" | "differs" | "not_linked" | "no_ledger";

export type DebtorRow = {
  status: DebtorStatus;
  party: string | null;
  group: string | null;
  customerId: string | null;
  customerName: string | null;
  /** Tally's balance, signed: positive is owed to us, negative is their credit. */
  tallyPaise: number | null;
  /** MahekOne's outstanding — never negative; credit is not netted off it. */
  mahekPaise: number | null;
  /** What Tally says is owed (a credit counts as nothing) minus MahekOne's figure. */
  diffPaise: number;
};

export function compareDebtors(input: {
  ledgers: DebtorLedger[];
  links: Map<string, string>;
  debtors: Map<string, MahekDebtor>;
  tolerancePaise: number;
}): DebtorRow[] {
  const rows: DebtorRow[] = [];
  const seen = new Set<string>();
  for (const l of input.ledgers) {
    const customerId = input.links.get(l.name) ?? null;
    const d = customerId ? input.debtors.get(customerId) : undefined;
    if (customerId) seen.add(customerId);
    const mahekPaise = customerId ? (d?.outstanding ?? 0) : null;
    if (l.closingPaise === 0 && !mahekPaise) continue;
    const owed = Math.max(l.closingPaise, 0);
    const diffPaise = mahekPaise === null ? owed : owed - mahekPaise;
    rows.push({
      status: !customerId ? "not_linked" : Math.abs(diffPaise) > input.tolerancePaise ? "differs" : "match",
      party: l.name,
      group: l.parent,
      customerId,
      customerName: d?.name ?? null,
      tallyPaise: l.closingPaise,
      mahekPaise,
      diffPaise,
    });
  }
  // Owed here, and no Tally ledger is known to be theirs.
  for (const [customerId, d] of input.debtors) {
    if (seen.has(customerId) || d.outstanding <= 0) continue;
    rows.push({
      status: "no_ledger",
      party: null,
      group: null,
      customerId,
      customerName: d.name,
      tallyPaise: null,
      mahekPaise: d.outstanding,
      diffPaise: -d.outstanding,
    });
  }
  // The biggest disagreement first: that is the call worth making.
  return rows.sort((a, b) => Math.abs(b.diffPaise) - Math.abs(a.diffPaise) || (a.party ?? a.customerName ?? "").localeCompare(b.party ?? b.customerName ?? ""));
}

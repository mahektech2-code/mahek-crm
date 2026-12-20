/* ---------------------------------------------------------------------------
 * WHAT A TALLY LEDGER IS FOR — PURE. The group a ledger sits in says most of
 * it (a debtor, a supplier, a loan); for an expense, its name says which of
 * Mahek's own subcategories it is. Written against the office books' real
 * ledgers (2,096 of them, 18 December 2026).
 *
 * A SUGGESTION, never a decision: Accounts confirm or change it on
 * Accounts → Tally → What ledgers are for, and only that is stored. A name
 * this cannot place comes back with no subcategory rather than a guess into
 * "Other / Miscellaneous", which would hide it.
 * ------------------------------------------------------------------------- */

export const LEDGER_KINDS = {
  expense: "Expense",
  salary: "Salary",
  advance: "Employee advance",
  supplier: "Supplier",
  customer: "Customer",
  tax: "Tax and statutory",
  partner: "Partner",
  loan: "Loan",
  asset: "Asset or deposit",
  income: "Income",
  money: "Bank or cash",
  unknown: "Not known",
} as const;
export type LedgerKind = keyof typeof LEDGER_KINDS;
export const isLedgerKind = (s: string): s is LedgerKind => Object.hasOwn(LEDGER_KINDS, s);

export type LedgerIn = { name: string; parent: string | null; primaryGroup: string | null };
export type LedgerRole = { kind: LedgerKind; subcategory: string | null };

const MONEY_GROUPS = new Set(["bank accounts", "bank od a/c", "bank occ a/c", "cash-in-hand"]);
/** The company's own bank or cash. Melody spells the group "Cash-in-Hand", Mahek "Cash-in-hand". */
export const isMoneyLedger = (l: Pick<LedgerIn, "primaryGroup">) => MONEY_GROUPS.has((l.primaryGroup ?? "").trim().toLowerCase());

/** First match wins, so the narrow names stand above the broad ones. */
const EXPENSES: Array<[RegExp, string]> = [
  [/fastag/, "EXP-14-01"],
  [/parking/, "EXP-14-03"],
  [/insurance.*(truck|car|vehicle)/, "EXP-14-05"],
  [/insurance.*employee/, "EXP-11-01"],
  [/insurance.*(factory|stock)/, "EXP-21-01"],
  [/insurance/, "EXP-21-05"],
  [/repair.*(truck|car|vehicle)|motor (car|bike) exp|motor garage|motor body/, "EXP-14-06"],
  [/petrol|diesel|fuel/, "EXP-14-04"],
  [/bank charges/, "EXP-20-01"],
  [/interest/, "EXP-20-04"],
  [/loan processing/, "EXP-20-05"],
  [/electricity/, "EXP-01-01"],
  [/bisleri|drinking water/, "EXP-22-03"],
  [/water/, "EXP-01-02"],
  [/mahanagar gas/, "EXP-01-05"],
  [/office rent/, "EXP-02-01"],
  [/godown rent|war?ehous|wearhous/, "EXP-02-03"],
  [/society maintenance/, "EXP-02-05"],
  [/computer/, "EXP-09-06"],
  [/internet|jio infocomm/, "EXP-09-04"],
  [/telephone|airtel/, "EXP-09-05"],
  [/software|web service|anthropic|wati/, "EXP-09-01"],
  [/repairs? & maint|cool service|aircon/, "EXP-03-07"],
  [/loading.*sales/, "EXP-15-02"],
  [/loading.*purchase/, "EXP-15-03"],
  [/loading/, "EXP-15-05"],
  [/transport.*purchase/, "EXP-13-01"],
  [/transport.*local|^porter$/, "EXP-13-03"],
  [/transport/, "EXP-13-06"],
  [/courier|postage/, "EXP-13-04"],
  [/printing|stationery/, "EXP-08-04"],
  [/pack(ag)?ing material/, "EXP-05-05"],
  [/fire extinguisher/, "EXP-07-06"],
  [/security expenses/, "EXP-07-01"],
  [/mpcb/, "EXP-19-03"],
  [/licen[cs]e/, "EXP-19-07"],
  [/testing|inspection/, "EXP-19-05"],
  [/professional fees/, "EXP-18-06"],
  [/consult/, "EXP-18-04"],
  [/advertis/, "EXP-16-01"],
  [/marketing/, "EXP-16-03"],
  [/sales promotion/, "EXP-16-04"],
  [/conference/, "EXP-17-01"],
  [/customer welfare/, "EXP-17-06"],
  [/staff welfare/, "EXP-11-05"],
  [/canteen/, "EXP-11-07"],
  [/incentive/, "EXP-10-04"],
  [/commiss?ion/, "EXP-10-05"],
  [/bonus/, "EXP-10-06"],
  [/salary|wages/, "EXP-10-01"],
  [/conveyance/, "EXP-12-08"],
  [/irctc|railways/, "EXP-12-04"],
  [/hotel/, "EXP-12-06"],
  [/\bfoods?\b|sweets|mithai|restaurant/, "EXP-22-05"],
  [/account writ/, "EXP-18-06"],
  [/trave?ll?|tours/, "EXP-12-01"],
  [/office expenses/, "EXP-08-06"],
];

/** Ledgers Tally files under expenses that are no expense of the kind Mahek controls. */
const TAX = /tax|\bgst\b|\bvat\b|\bpf\b|\besic\b|\bmlwb\b|provident|octroi/;
const NOT_SPENDING = /^(depreciation|discount|r\/off|balance w\/off)$/;

/** "INSURANCE CHARGES - TRUCK @ 18% GST" is an insurance, not a tax: the rate is not part of what it is. */
const plain = (s: string) => s.toLowerCase().replace(/@?\s*\d+(\.\d+)?\s*%(\s*gst)?/g, " ").replace(/\s+/g, " ").trim();

export function suggestLedger(l: LedgerIn): LedgerRole {
  const name = plain(l.name);
  const parent = plain(l.parent ?? "");
  const group = plain(l.primaryGroup ?? "");
  const is = (kind: LedgerKind, subcategory: string | null = null): LedgerRole => ({ kind, subcategory });
  const expense = () => EXPENSES.find(([re]) => re.test(name))?.[1] ?? null;

  if (isMoneyLedger(l)) return is("money");
  if (group === "sundry debtors") return is("customer");
  /* Bills for rent, phone and travel go through a creditor of their own: what it is paid for is the expense. */
  if (group === "sundry creditors") return / - exp$/.test(parent) ? is("expense", expense()) : is("supplier");
  if (group === "purchase accounts") return is("supplier");
  if (group === "duties & taxes" || parent.startsWith("statutory dues")) return is("tax");
  if (group.startsWith("personnel exp - partners")) return /remuneration/.test(name) ? is("expense", "EXP-10-07") : is("partner");
  if (group === "capital account") return is("partner");
  if (group === "secured loans" || group === "unsecured loans" || group === "loans (liability)") return is("loan");
  if (group === "loans & advances (asset)") return /- ?advances?\b|advances? to staff/.test(name) ? is("advance") : is("loan");
  if (group === "fixed assets" || group === "deposits (asset)" || group === "investments") return is("asset");
  if (group === "sales accounts" || group === "indirect incomes" || group === "direct incomes") return is("income");
  if (group === "provisions") {
    if (parent.startsWith("provision for salary")) return is("salary");
    if (parent === "provision for conveyance") return is("expense", "EXP-12-08");
    return TAX.test(name) ? is("tax") : is("unknown");
  }
  if (group === "current assets" && /^(tcs|tds)\b|tax/.test(name)) return is("tax");
  if (group === "current assets" && /mahanagar gas/.test(name)) return is("expense", "EXP-01-05");
  if (group === "current liabilities") return TAX.test(name) ? is("tax") : is("unknown");
  if (group === "direct expenses" || group === "indirect expenses") {
    if (NOT_SPENDING.test(name)) return is("unknown");
    /* A person's own ledger under Salary & Wages is that person's pay. */
    if (parent === "salary & wages") return /bonus|incentive/.test(name) ? is("expense", expense()) : is("salary");
    return expense() ? is("expense", expense()) : TAX.test(name) ? is("tax") : is("expense", null);
  }
  return is("unknown");
}

/* ------------------------------------------------------------- the movements */

export type MoneyVoucher = { guid: string; date: string; type: string; number: string | null; alterId: number | null };
export type MoneyLine = { voucherGuid: string; ledgerGuid: string | null; ledgerName: string; amountPaise: number; isMoney: boolean; reference: string | null; clearedOn: string | null; narration: string | null };
export type Purpose = LedgerRole & { ledger: string; paise: number };
export type Movement = {
  key: string;
  voucher: MoneyVoucher;
  account: string;
  /** Paise, positive in, negative out. */
  paise: number;
  /** Moved between our own bank and cash accounts: neither income nor spending. */
  transfer: boolean;
  /** The other side of the voucher, largest first — for a transfer, the other account, and any charge on it. */
  other: Purpose[];
  reference: string | null;
  clearedOn: string | null;
  narration: string | null;
};

/**
 * One movement per bank or cash line. A voucher that takes money out of one of
 * our accounts and puts it into another is a transfer; whatever else is on it
 * (a bank charge) is still listed.
 */
export function movementsOf(vouchers: MoneyVoucher[], lines: MoneyLine[], roleOf: (guid: string | null, name: string) => LedgerRole): Movement[] {
  const by = new Map<string, MoneyLine[]>();
  for (const l of lines) {
    const have = by.get(l.voucherGuid);
    if (have) have.push(l);
    else by.set(l.voucherGuid, [l]);
  }
  const out: Movement[] = [];
  for (const v of vouchers) {
    const ls = by.get(v.guid) ?? [];
    const money = ls.filter((l) => l.isMoney && l.amountPaise !== 0);
    const transfer = money.some((l) => l.amountPaise > 0) && money.some((l) => l.amountPaise < 0);
    const rest = ls.filter((l) => !l.isMoney && l.amountPaise !== 0);
    const narration = ls.find((l) => l.narration)?.narration ?? null;
    money.forEach((l, i) => {
      const other = (transfer ? [...money.filter((m) => Math.sign(m.amountPaise) !== Math.sign(l.amountPaise)), ...rest] : rest)
        .map((o) => ({ ...(o.isMoney ? { kind: "money" as const, subcategory: null } : roleOf(o.ledgerGuid, o.ledgerName)), ledger: o.ledgerName, paise: o.amountPaise }))
        .sort((a, b) => Math.abs(b.paise) - Math.abs(a.paise));
      out.push({ key: `${v.guid}#${i}`, voucher: v, account: l.ledgerName, paise: l.amountPaise, transfer, other, reference: l.reference, clearedOn: l.clearedOn, narration });
    });
  }
  return out;
}

/** Money in and out of the company, transfers apart and counted once; a charge taken on a transfer is money out. */
export function movementTotals(ms: Movement[]) {
  let inPaise = 0;
  let outPaise = 0;
  let transferPaise = 0;
  let transferNet = 0;
  for (const m of ms) {
    if (m.transfer) {
      transferPaise += Math.max(m.paise, 0);
      transferNet += m.paise;
    } else if (m.paise > 0) inPaise += m.paise;
    else outPaise -= m.paise;
  }
  if (transferNet > 0) inPaise += transferNet;
  else outPaise -= transferNet;
  return { inPaise, outPaise, transferPaise };
}

/** Does a movement still have a side nobody has placed? */
export const needsPurpose = (m: Movement) => m.other.length === 0 || m.other.some((o) => o.kind === "unknown" || (o.kind === "expense" && !o.subcategory));

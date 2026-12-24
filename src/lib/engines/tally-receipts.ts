/* ---------------------------------------------------------------------------
 * TALLY'S RECEIPTS AGAINST OURS — pure. Which money Tally says a customer paid
 * is entered here, and how the two differ. The party is already a customer
 * when it gets here (linked through bills, never by name); nothing in this
 * file reads a name. See "Receipts" in docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

export type TallyReceipt = {
  /** company|voucher|ledger */
  key: string;
  company: string;
  date: string;
  party: string;
  amountPaise: number;
  /** The customer the party's bills are on. Null: not linked. */
  customerId: string | null;
  bank: string | null;
  isCash: boolean;
  reference: string | null;
};

export type OurReceipt = {
  id: string;
  customerId: string;
  date: string;
  amountPaise: number;
  mode: string;
  status: "confirmed" | "reported" | "held";
  /** The Tally company its bills belong to. */
  company: string;
  /** The Tally receipt it was entered from, by key. */
  enteredFor?: string | null;
};

export type ReceiptStatus = "missing" | "differs" | "elsewhere" | "only_here" | "match";

export type ReceiptRow = {
  key: string;
  status: ReceiptStatus;
  tally: TallyReceipt | null;
  /** More than one when the money was entered here in parts. */
  ours: OurReceipt[];
  /** MahekOne minus Tally, paise. Zero where one side is missing. */
  diffPaise: number;
  /** What was typed here is 100 times Tally's amount: the point was left out. */
  hundred: boolean;
  /** `missing` only: the same money, reported here and waiting to be confirmed. */
  waiting: OurReceipt | null;
};

export type ReceiptRules = {
  /** Amounts this close are the same amount: Tally rounds, we keep paise. */
  tolerancePaise: number;
  /** The same amount this many days apart is the same money. */
  sameDays: number;
  /** A different amount is read as the same money only this close. */
  nearDays: number;
};

/** Modes that settle a bill without money arriving: Tally has no receipt for them. */
export const NOT_MONEY = ["Adjustment", "Credit note"];

const gap = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
export const isHundredTimes = (typedPaise: number, tallyPaise: number) => typedPaise > tallyPaise && Math.abs(typedPaise / 100 - tallyPaise) <= 100;

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const have = m.get(k);
  if (have) have.push(v);
  else m.set(k, [v]);
}

/** Two to four receipts that together are the voucher. Smallest number of parts first. */
function parts(pool: OurReceipt[], amountPaise: number, tolerancePaise: number): OurReceipt[] | null {
  const c = pool.slice(0, 10);
  for (const size of [2, 3, 4]) {
    const pick = (from: number, left: number, need: number): OurReceipt[] | null => {
      if (need === 0) return Math.abs(left) <= tolerancePaise ? [] : null;
      for (let i = from; i < c.length; i++) {
        const rest = pick(i + 1, left - c[i].amountPaise, need - 1);
        if (rest) return [c[i], ...rest];
      }
      return null;
    };
    const hit = pick(0, amountPaise, size);
    if (hit) return hit;
  }
  return null;
}

export function compareReceipts(tally: TallyReceipt[], ours: OurReceipt[], rules: ReceiptRules): ReceiptRow[] {
  const used = new Set<string>();
  const done = new Map<string, ReceiptRow>();
  const counted = ours.filter((r) => r.status === "confirmed" && !NOT_MONEY.includes(r.mode));
  const byCustomer = new Map<string, OurReceipt[]>();
  for (const r of counted) push(byCustomer, r.customerId, r);
  const mine = (t: TallyReceipt) => (t.customerId ? (byCustomer.get(t.customerId) ?? []) : []).filter((r) => !used.has(r.id));
  const row = (t: TallyReceipt, status: ReceiptStatus, matched: OurReceipt[], over: Partial<ReceiptRow> = {}) => {
    for (const r of matched) used.add(r.id);
    const sum = matched.reduce((a, r) => a + r.amountPaise, 0);
    done.set(t.key, { key: t.key, status, tally: t, ours: matched, diffPaise: matched.length ? sum - t.amountPaise : 0, hundred: false, waiting: null, ...over });
  };
  const open = () => tally.filter((t) => !done.has(t.key)).sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));

  /* 0. Entered here from this very receipt, whoever's account it went on. */
  const entered = new Map(counted.filter((r) => r.enteredFor).map((r) => [r.enteredFor!, r]));
  for (const t of tally) {
    const r = entered.get(t.key);
    if (r && !used.has(r.id)) row(t, Math.abs(r.amountPaise - t.amountPaise) <= rules.tolerancePaise ? "match" : "differs", [r], { hundred: isHundredTimes(r.amountPaise, t.amountPaise) });
  }

  /* 1. The same amount, closest days first over the whole customer, so two
        equal payments a week apart each take their own. */
  const pairs = tally.flatMap((t) =>
    mine(t)
      .map((r) => ({ t, r, days: gap(r.date, t.date), off: Math.abs(r.amountPaise - t.amountPaise) }))
      .filter((p) => !done.has(t.key) && p.off <= rules.tolerancePaise && p.days <= rules.sameDays),
  );
  pairs.sort((a, b) => a.days - b.days || a.off - b.off || a.t.key.localeCompare(b.t.key) || a.r.id.localeCompare(b.r.id));
  for (const p of pairs) if (!done.has(p.t.key) && !used.has(p.r.id)) row(p.t, "match", [p.r]);

  /* 2. Entered here in parts. */
  for (const t of open()) {
    const hit = parts(mine(t).filter((r) => gap(r.date, t.date) <= rules.nearDays), t.amountPaise, rules.tolerancePaise);
    if (hit) row(t, "match", hit);
  }

  /* 3. The point left out: 100 times too big. Looked for before the nearest
        amount, or a small receipt beside it would be taken instead. */
  for (const t of open()) {
    const hit = mine(t).filter((r) => isHundredTimes(r.amountPaise, t.amountPaise) && gap(r.date, t.date) <= rules.sameDays).sort((a, b) => gap(a.date, t.date) - gap(b.date, t.date))[0];
    if (hit) row(t, "differs", [hit], { hundred: true });
  }

  /* 4. Reported here and waiting for Accounts: entering it again would count it twice. */
  const waiting = ours.filter((r) => r.status !== "confirmed" && !NOT_MONEY.includes(r.mode));
  for (const t of open()) {
    const hit = waiting
      .filter((r) => r.customerId === t.customerId && !used.has(r.id) && Math.abs(r.amountPaise - t.amountPaise) <= rules.tolerancePaise && gap(r.date, t.date) <= rules.sameDays)
      .sort((a, b) => gap(a.date, t.date) - gap(b.date, t.date))[0];
    if (hit) {
      used.add(hit.id);
      row(t, "missing", [], { waiting: hit });
    }
  }

  /* 5. The same money on another customer: exact to the rupee, within days,
        and only when it can be just one receipt. A suggestion to look at. */
  for (const t of open()) {
    const hits = counted.filter((r) => !used.has(r.id) && r.customerId !== t.customerId && Math.abs(r.amountPaise - t.amountPaise) <= 100 && gap(r.date, t.date) <= rules.nearDays);
    if (hits.length === 1 && !mine(t).some((r) => gap(r.date, t.date) <= rules.nearDays)) row(t, "elsewhere", hits);
  }

  /* 6. A receipt of this customer within days, for another amount. */
  for (const t of open()) {
    const hit = mine(t)
      .filter((r) => gap(r.date, t.date) <= rules.nearDays)
      .sort((a, b) => Math.abs(a.amountPaise - t.amountPaise) - Math.abs(b.amountPaise - t.amountPaise))[0];
    if (hit) row(t, "differs", [hit]);
    else row(t, "missing", []);
  }

  const rows = [...done.values()];
  for (const r of counted) if (!used.has(r.id)) rows.push({ key: `r|${r.id}`, status: "only_here", tally: null, ours: [r], diffPaise: 0, hundred: false, waiting: null });
  const at = (r: ReceiptRow) => r.tally?.date ?? r.ours[0]?.date ?? "";
  return rows.sort((a, b) => Number(b.hundred) - Number(a.hundred) || (a.hundred ? Math.abs(b.diffPaise) - Math.abs(a.diffPaise) : 0) || at(b).localeCompare(at(a)) || a.key.localeCompare(b.key));
}

/** What still wants a person: everything but the matches and the ones only here. */
export const NEEDS_LOOK: ReceiptStatus[] = ["missing", "differs", "elsewhere"];

export type ReceiptHint = { kind: "hundred" | "differs"; receipt: TallyReceipt };

/**
 * While a payment is typed: does Tally hold a receipt from this customer that
 * nobody has entered, for another amount? Silent when the amount is one Tally
 * has, and when nothing is close — a payment Tally has not heard of yet is
 * ordinary.
 */
export function receiptHint(unentered: TallyReceipt[], typed: { amountPaise: number; receivedAt: string }, rules: Pick<ReceiptRules, "tolerancePaise" | "nearDays">): ReceiptHint | null {
  if (typed.amountPaise <= 0 || unentered.some((r) => Math.abs(r.amountPaise - typed.amountPaise) <= rules.tolerancePaise)) return null;
  const near = [...unentered].sort((a, b) => gap(a.date, typed.receivedAt) - gap(b.date, typed.receivedAt));
  const hundred = near.find((r) => isHundredTimes(typed.amountPaise, r.amountPaise));
  if (hundred) return { kind: "hundred", receipt: hundred };
  const close = near.find((r) => gap(r.date, typed.receivedAt) <= rules.nearDays);
  return close ? { kind: "differs", receipt: close } : null;
}

/** "MMI" of `MMI/26-27/1535`: which company's books a bill is in, whatever the year. */
export const billPrefix = (number: string) => number.trim().toUpperCase().split("/")[0];

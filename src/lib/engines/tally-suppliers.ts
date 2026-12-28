/* ---------------------------------------------------------------------------
 * SUPPLIERS' BILLS TALLY SAYS WE HAVE PAID — pure. MahekOne's payouts come
 * from the purchase register and nobody marks most of them paid; Tally has the
 * payments. This says what each bill still owes and which payment settled it.
 * See "Supplier payments" in docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

export const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

export type OurPurchase = { supplierId: string; billNo: string | null; amountPaise: number };
export type TallyPurchase = { number: string | null; party: string | null; amountPaise: number };

/**
 * Which Tally party each supplier is, read off purchase bills both sides have:
 * the same number AND the same money, on at least two bills, and more of them
 * than any other party. The names are never compared — "Garnet Chemicals" is
 * "Garnet Chemical Corporation" there.
 */
export function linkSuppliers(ours: OurPurchase[], tally: TallyPurchase[], tolerancePaise = 1000): Map<string, string> {
  const byNumber = new Map<string, TallyPurchase[]>();
  for (const v of tally) {
    const k = norm(v.number ?? "");
    if (k.length >= 3 && v.party) byNumber.set(k, [...(byNumber.get(k) ?? []), v]);
  }
  const votes = new Map<string, Map<string, number>>();
  for (const p of ours) {
    const hits = new Set((byNumber.get(norm(p.billNo ?? "")) ?? []).filter((v) => Math.abs(v.amountPaise - p.amountPaise) <= tolerancePaise).map((v) => v.party!));
    for (const party of hits) {
      const v = votes.get(p.supplierId) ?? new Map<string, number>();
      v.set(party, (v.get(party) ?? 0) + 1);
      votes.set(p.supplierId, v);
    }
  }
  const out = new Map<string, string>();
  for (const [supplier, v] of votes) {
    const [first, second] = [...v.entries()].sort((a, b) => b[1] - a[1]);
    if (first[1] >= 2 && first[1] > (second?.[1] ?? 0)) out.set(supplier, first[0]);
  }
  return out;
}

export type SupplierPayment = { key: string; date: string; amountPaise: number; isCash: boolean; reference: string | null };
export type SettleBill = {
  id: string;
  ref: string;
  date: string | null;
  amountPaise: number;
  /** Paid already by what a person recorded, which this never touches. */
  paidPaise: number;
  /** A person said Tally is not to settle this one. */
  skip: boolean;
  /** Bought since Tally's last purchase bill from them: not in its balance yet. */
  waiting: boolean;
};
/** `key` null: Tally's balance settles it, and no one payment does. */
export type SettleLine = { key: string | null; date: string | null; amountPaise: number; isCash: boolean; reference: string | null };
export type Settled = SettleBill & { lines: SettleLine[]; leftPaise: number };

export type SettleInput = {
  bills: SettleBill[];
  /** Tally's payments to them, less any a person already recorded here. */
  payments: SupplierPayment[];
  /** What Tally says we owe them today. */
  owedPaise: number;
  booksFrom: string | null;
  openingOwedPaise: number;
  tolerancePaise: number;
};

/**
 * What each bill still owes, so that together they come to what Tally says we
 * owe. In order: a bill from before Tally's books that it did not open owing
 * is paid; a payment of exactly a bill's amount, on or after its date, paid
 * that bill; and of the rest the NEWEST are what is still owed, the last of
 * them in part. The payments left over are then laid against the settled
 * bills oldest first, so each says what paid it.
 */
export function settleSupplier(input: SettleInput): Settled[] {
  const day = (b: SettleBill) => b.date ?? "";
  const tol = input.tolerancePaise;
  const rows = [...input.bills].sort((a, b) => day(a).localeCompare(day(b)) || a.ref.localeCompare(b.ref)).map((b) => ({ ...b, due: Math.max(0, b.amountPaise - b.paidPaise), settled: 0, lines: [] as SettleLine[] }));
  const ours = rows.filter((r) => !r.skip && !r.waiting && r.due > 0);
  const pool = [...input.payments].sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key)).map((p) => ({ ...p, left: p.amountPaise }));

  /* Tally opened owing some of last year's bills: the newest of them, until
     the opening balance is covered. Anything older was paid before that day. */
  const old = new Set<string>();
  if (input.booksFrom) {
    let covered = 0;
    for (const r of ours.filter((x) => x.date && x.date < input.booksFrom!).reverse()) {
      if (covered >= input.openingOwedPaise - tol) old.add(r.id);
      covered += r.due;
    }
  }
  for (const r of ours) {
    if (old.has(r.id)) {
      r.settled = r.due;
      r.lines = [{ key: null, date: null, amountPaise: r.due, isCash: false, reference: null }];
      continue;
    }
    const p = r.date ? pool.find((x) => x.left === x.amountPaise && x.date >= r.date! && Math.abs(x.amountPaise - r.due) <= tol) : undefined;
    if (!p) continue;
    p.left = 0;
    r.settled = r.due;
    r.lines = [{ key: p.key, date: p.date, amountPaise: r.due, isCash: p.isCash, reference: p.reference }];
  }

  let owed = Math.max(0, input.owedPaise);
  for (const r of ours.filter((x) => !x.settled).reverse()) {
    let keep = Math.min(r.due, owed);
    if (keep <= tol) keep = 0;
    else if (r.due - keep <= tol) keep = r.due;
    owed = Math.max(0, owed - keep);
    r.settled = r.due - keep;
  }
  for (const r of ours.filter((x) => x.settled && !x.lines.length)) {
    let need = r.settled;
    for (const p of pool) {
      if (!need) break;
      const take = Math.min(need, p.left);
      if (!take) continue;
      p.left -= take;
      need -= take;
      r.lines.push({ key: p.key, date: p.date, amountPaise: take, isCash: p.isCash, reference: p.reference });
    }
    if (need) r.lines.push({ key: null, date: null, amountPaise: need, isCash: false, reference: null });
  }
  return rows.map(({ due, settled, ...r }) => ({ ...r, leftPaise: due - settled })).reverse();
}

/** Tally's payments, less the ones a person already recorded here: the same money within a week of the same day. */
export function withoutRecorded(payments: SupplierPayment[], recorded: Array<{ date: string; amountPaise: number }>, tolerancePaise: number): { left: SupplierPayment[]; unseen: Array<{ date: string; amountPaise: number }> } {
  const left = [...payments];
  const unseen: Array<{ date: string; amountPaise: number }> = [];
  const apart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
  for (const r of recorded) {
    const near = left.filter((p) => Math.abs(p.amountPaise - r.amountPaise) <= tolerancePaise && apart(p.date, r.date) <= 7).sort((a, b) => apart(a.date, r.date) - apart(b.date, r.date))[0];
    if (near) left.splice(left.indexOf(near), 1);
    else unseen.push(r);
  }
  return { left, unseen };
}

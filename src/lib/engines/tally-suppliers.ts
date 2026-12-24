/* ---------------------------------------------------------------------------
 * SUPPLIERS' BILLS TALLY SAYS WE HAVE PAID — pure. MahekOne's payouts come
 * from the purchase register and nobody marks most of them paid; Tally has the
 * payments. This says which payout each payment settled, and nothing is marked
 * until a person says so. See "Supplier payments" in docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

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

export type SupplierBill = { id: string; ref: string; date: string | null; amountPaise: number };
export type SupplierPayment = { key: string; date: string; amountPaise: number; isCash: boolean; reference: string | null };
export type SettleRow = SupplierBill & {
  payment: SupplierPayment | null;
  /** A payment of this amount made BEFORE the bill, said so nobody ticks it by eye. */
  earlier: string | null;
  /** From before Tally's books began, and not in what Tally opened owing. */
  old: boolean;
};

/**
 * One payment settles one bill: the same money, on or after the bill's date.
 * Bills oldest first, each taking the earliest payment left.
 */
export function settleSupplier(input: { bills: SupplierBill[]; payments: SupplierPayment[]; booksFrom: string | null; openingOwedPaise: number; tolerancePaise: number }): SettleRow[] {
  const day = (b: SupplierBill) => b.date ?? "";
  const pays = [...input.payments].sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
  const used = new Set<string>();
  const same = (b: SupplierBill, p: SupplierPayment) => Math.abs(p.amountPaise - b.amountPaise) <= input.tolerancePaise;
  const rows = [...input.bills]
    .sort((a, b) => day(a).localeCompare(day(b)) || a.ref.localeCompare(b.ref))
    .map((b): SettleRow => {
      const payment = b.date ? (pays.find((p) => !used.has(p.key) && same(b, p) && p.date >= b.date!) ?? null) : null;
      if (payment) used.add(payment.key);
      return { ...b, payment, earlier: null, old: false };
    });
  for (const r of rows) if (!r.payment && r.date) r.earlier = [...pays].reverse().find((p) => !used.has(p.key) && same(r, p) && p.date < r.date!)?.date ?? null;

  /* Tally opened owing some of last year's bills: the newest of them, until
     the opening balance is covered. Anything older was paid before that day. */
  if (input.booksFrom) {
    let covered = 0;
    for (const r of rows.filter((x) => x.date && x.date < input.booksFrom!).reverse()) {
      if (covered >= input.openingOwedPaise - input.tolerancePaise) r.old = !r.payment;
      covered += r.amountPaise;
    }
  }
  return rows.reverse();
}

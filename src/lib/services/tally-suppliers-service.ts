import "server-only";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { erpSuppliers, tallyLedgers, tallySupplierLinks, users } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { linkSuppliers, settleSupplier, type SupplierPayment } from "@/lib/engines/tally-suppliers";

/* ---------------------------------------------------------------------------
 * WHAT WE OWE SUPPLIERS, in the payouts here and in Tally. Marking the bills
 * paid is `lib/actions/tally-suppliers.ts`. See "Supplier payments" in
 * docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

type Ex = Pick<typeof db, "execute">;
const rowsOf = <T,>(r: unknown) => r as T[];
const clean = (s: string | null) => (s ?? "").trim().toUpperCase();

async function creditors(company: string) {
  return db
    .select({ name: tallyLedgers.name, gstin: tallyLedgers.gstin, openingPaise: tallyLedgers.openingPaise, closingPaise: tallyLedgers.closingPaise })
    .from(tallyLedgers)
    .where(and(eq(tallyLedgers.company, company), eq(tallyLedgers.primaryGroup, "Sundry Creditors"), isNull(tallyLedgers.removedAt)))
    .orderBy(tallyLedgers.name);
}

/** Which Tally ledger each supplier is: a person's word, else the purchase bills both sides have, else one GSTIN on one ledger. */
async function supplierLinks(company: string, ledgers: Awaited<ReturnType<typeof creditors>>) {
  const [said, suppliers, ours, tally] = await Promise.all([
    db.select({ id: tallySupplierLinks.supplierId, ledger: tallySupplierLinks.ledgerName, by: users.name }).from(tallySupplierLinks).leftJoin(users, eq(users.id, tallySupplierLinks.linkedById)),
    db.select({ id: erpSuppliers.id, name: erpSuppliers.name, gstin: erpSuppliers.gstin }).from(erpSuppliers),
    db.execute(sql`select supplier_id as "supplierId", reference as "billNo", amount_paise::text as paise from vendor_payouts where source = 'purchase' and supplier_id is not null and reference is not null and status <> 'cancelled'`),
    db.execute(sql`select voucher_number as number, party, amount_paise::text as paise from tally_vouchers where company = ${company} and voucher_type ilike 'purchase' and removed_at is null and not cancelled and not optional`),
  ]);
  const known = new Set(ledgers.map((l) => l.name));
  const byBills = linkSuppliers(
    rowsOf<{ supplierId: string; billNo: string; paise: string }>(ours).map((r) => ({ ...r, amountPaise: Number(r.paise) })),
    rowsOf<{ number: string | null; party: string | null; paise: string }>(tally).map((r) => ({ ...r, amountPaise: Number(r.paise) })),
  );
  const words = new Map(said.map((s) => [s.id, s]));
  const out = new Map<string, { party: string; by: string | null }>();
  for (const s of suppliers) {
    const w = words.get(s.id);
    if (w && known.has(w.ledger)) {
      out.set(s.id, { party: w.ledger, by: w.by });
      continue;
    }
    const bills = byBills.get(s.id);
    const same = clean(s.gstin) ? ledgers.filter((l) => clean(l.gstin) === clean(s.gstin)) : [];
    const party = bills && known.has(bills) ? bills : same.length === 1 ? same[0].name : null;
    if (party) out.set(s.id, { party, by: null });
  }
  return { links: out, names: new Map(suppliers.map((s) => [s.id, s.name])) };
}

/** Payments to creditors: one row per voucher and party. */
async function paymentsTo(company: string, party: string | null, ex: Ex = db): Promise<Array<SupplierPayment & { party: string }>> {
  const rows = rowsOf<{ party: string; key: string; date: string; paise: string; reference: string | null; cash: boolean | null }>(
    await ex.execute(sql`
      select l.ledger_name as party, v.guid as key, v.voucher_date::text as date, sum(l.amount_paise)::text as paise,
             (select max(m.reference) from tally_voucher_lines m where m.company = v.company and m.voucher_guid = v.guid and m.is_money) as reference,
             (select bool_or(g.primary_group ilike '%cash%') from tally_voucher_lines m join tally_ledgers g on g.company = m.company and g.guid = m.ledger_guid
               where m.company = v.company and m.voucher_guid = v.guid and m.is_money and m.amount_paise < 0) as cash
        from tally_vouchers v
        join tally_voucher_lines l on l.company = v.company and l.voucher_guid = v.guid and not l.is_money
        join tally_ledgers d on d.company = l.company and d.guid = l.ledger_guid and d.primary_group = 'Sundry Creditors'
       where v.company = ${company} and v.removed_at is null and not v.cancelled and not v.optional ${party ? sql`and l.ledger_name = ${party}` : sql``}
         and exists (select 1 from tally_voucher_lines m where m.company = v.company and m.voucher_guid = v.guid and m.is_money and m.amount_paise < 0)
       group by l.ledger_name, v.company, v.guid, v.voucher_date
      having sum(l.amount_paise) > 0`),
  );
  return rows.map((r) => ({ party: r.party, key: r.key, date: r.date, amountPaise: Number(r.paise), isCash: !!r.cash, reference: r.reference }));
}

export type SupplierRow = {
  supplierId: string;
  name: string;
  bills: number;
  unpaidPaise: number;
  /** Null: nobody knows which Tally ledger this supplier is. */
  party: string | null;
  linkedBy: string | null;
  owedPaise: number | null;
  likelyPaidPaise: number | null;
  lastPaid: string | null;
};

export async function supplierPayments(company: string): Promise<{ rows: SupplierRow[]; ledgers: string[] }> {
  const ledgers = await creditors(company);
  const [{ links, names }, open, pays] = await Promise.all([
    supplierLinks(company, ledgers),
    db.execute(sql`select supplier_id as id, count(*)::int as n, sum(amount_paise)::text as paise from vendor_payouts where status in ('open', 'on_hold') and supplier_id is not null group by 1`),
    paymentsTo(company, null),
  ]);
  const last = new Map<string, string>();
  for (const p of pays) if ((last.get(p.party) ?? "") < p.date) last.set(p.party, p.date);
  const balance = new Map(ledgers.map((l) => [l.name, l.closingPaise]));
  const rows = rowsOf<{ id: string; n: number; paise: string }>(open).map((o): SupplierRow => {
    const link = links.get(o.id);
    const unpaidPaise = Number(o.paise);
    const owedPaise = link ? Math.max(0, -(balance.get(link.party) ?? 0)) : null;
    return {
      supplierId: o.id,
      name: names.get(o.id) ?? "Supplier",
      bills: o.n,
      unpaidPaise,
      party: link?.party ?? null,
      linkedBy: link?.by ?? null,
      owedPaise,
      likelyPaidPaise: owedPaise === null ? null : Math.max(0, unpaidPaise - owedPaise),
      lastPaid: link ? (last.get(link.party) ?? null) : null,
    };
  });
  rows.sort((a, b) => (b.likelyPaidPaise ?? -1) - (a.likelyPaidPaise ?? -1) || b.unpaidPaise - a.unpaidPaise || a.name.localeCompare(b.name));
  return { rows, ledgers: ledgers.map((l) => l.name) };
}

/** One supplier's unpaid bills, each with the Tally payment that settled it. */
export async function supplierSettlement(company: string, supplierId: string, ex: Ex = db) {
  const ledgers = await creditors(company);
  const { links, names } = await supplierLinks(company, ledgers);
  const link = links.get(supplierId);
  const ledger = ledgers.find((l) => l.name === link?.party);
  if (!link || !ledger) return null;
  const [rows, payments, books, config] = await Promise.all([
    ex.execute(sql`
      select id, status, coalesce(nullif(trim(reference), ''), case when pr_number is not null then 'PR ' || pr_number end, description, 'No bill number') as ref,
             purchase_date::text as date, amount_paise::text as paise, paid_on::text as "paidOn", paid_amount_paise::text as "paidPaise"
        from vendor_payouts where supplier_id = ${supplierId} and status in ('open', 'on_hold', 'paid')`),
    paymentsTo(company, link.party, ex),
    ex.execute(sql`select min(voucher_date)::text as d from tally_vouchers where company = ${company} and removed_at is null`),
    getConfig(),
  ]);
  const all = rowsOf<{ id: string; status: string; ref: string; date: string | null; paise: string; paidOn: string | null; paidPaise: string | null }>(rows);
  const tolerancePaise = config["tally.amountTolerancePaise"];
  /* A payment already behind a payout marked paid cannot settle another. */
  const left = [...payments];
  for (const p of all.filter((r) => r.status === "paid" && r.paidOn)) {
    const i = left.findIndex((x) => x.date === p.paidOn && Math.abs(x.amountPaise - Number(p.paidPaise ?? p.paise)) <= tolerancePaise);
    if (i >= 0) left.splice(i, 1);
  }
  /* The books open on the first of the month their first voucher is in. */
  const first = rowsOf<{ d: string | null }>(books)[0]?.d;
  const booksFrom = first ? `${first.slice(0, 8)}01` : null;
  return {
    supplierId,
    name: names.get(supplierId) ?? "Supplier",
    party: link.party,
    booksFrom,
    rows: settleSupplier({
      bills: all.filter((r) => r.status !== "paid").map((r) => ({ id: r.id, ref: r.ref, date: r.date, amountPaise: Number(r.paise) })),
      payments: left,
      booksFrom,
      /* Less what of it is already marked paid here since: those bills are no longer in the list to cover it. */
      openingOwedPaise: Math.max(0, -ledger.openingPaise - all.filter((r) => booksFrom && r.status === "paid" && r.date && r.date < booksFrom && (r.paidOn ?? "") >= booksFrom).reduce((t, r) => t + Number(r.paise), 0)),
      tolerancePaise,
    }),
  };
}
export type SupplierSettlement = NonNullable<Awaited<ReturnType<typeof supplierSettlement>>>;

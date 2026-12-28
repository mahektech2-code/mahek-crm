import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, erpSuppliers, tallyCompanies, tallyLedgers, tallySupplierLinks, users, vendorPayoutPayments, vendorPayouts } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { linkSuppliers, norm, settleSupplier, withoutRecorded, type Settled, type SupplierPayment } from "@/lib/engines/tally-suppliers";
import { addDays, shortDateWithYear } from "@/lib/format";
import { err, ok, type Result } from "@/lib/result";
import { addPayoutPayments, restatePayout } from "@/lib/services/payout-payments";
import { syncPurchasePayouts } from "@/lib/services/vendor-payout-service";

/* ---------------------------------------------------------------------------
 * WHAT WE OWE SUPPLIERS, in the payouts here and in Tally, and the payouts
 * settled from Tally's books: after every read (`settleAllSuppliers`) or by a
 * person (`lib/actions/tally-suppliers.ts`). Nothing here writes to Tally. See "Supplier payments" in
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
    db.execute(sql`select voucher_number as number, party, amount_paise::text as paise, voucher_date::text as date from tally_vouchers where company = ${company} and voucher_type ilike 'purchase' and removed_at is null and not cancelled and not optional`),
  ]);
  const purchases = rowsOf<{ number: string | null; party: string | null; paise: string; date: string }>(tally);
  const bought = new Map<string, { numbers: Set<string>; last: string }>();
  for (const v of purchases) {
    const b = bought.get(v.party ?? "") ?? { numbers: new Set<string>(), last: "" };
    b.numbers.add(norm(v.number ?? ""));
    if (v.date > b.last) b.last = v.date;
    bought.set(v.party ?? "", b);
  }
  const known = new Set(ledgers.map((l) => l.name));
  const byBills = linkSuppliers(
    rowsOf<{ supplierId: string; billNo: string; paise: string }>(ours).map((r) => ({ ...r, amountPaise: Number(r.paise) })),
    purchases.map((r) => ({ ...r, amountPaise: Number(r.paise) })),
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
  return { links: out, bought, names: new Map(suppliers.map((s) => [s.id, s.name])) };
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

/* ------------------------------------------------------------- the book */

type BillRow = { id: string; supplierId: string; status: string; ref: string; date: string | null; paise: string; skip: boolean };
type PaidRow = { payoutId: string; date: string; paise: string; mode: string | null; reference: string | null; source: "manual" | "bank" | "tally"; company: string | null; guid: string | null; by: string | null };

/** Everything a settlement is worked out from, for one supplier or all. */
async function readBook(company: string, only: string | null, ex: Ex = db) {
  const ledgers = await creditors(company);
  const { links, names, bought } = await supplierLinks(company, ledgers);
  const party = only ? (links.get(only)?.party ?? null) : null;
  const [bills, paid, payments, books, config] = await Promise.all([
    ex.execute(sql`
      select id, supplier_id as "supplierId", status, coalesce(nullif(trim(reference), ''), case when pr_number is not null then 'PR ' || pr_number end, description, 'No bill number') as ref,
             purchase_date::text as date, amount_paise::text as paise, tally_skip as skip
        from vendor_payouts where supplier_id is not null and status <> 'cancelled' ${only ? sql`and supplier_id = ${only}` : sql``}`),
    ex.execute(sql`
      select y.payout_id as "payoutId", y.paid_on::text as date, y.amount_paise::text as paise, y.mode, y.reference, y.source, y.tally_company as company, y.tally_guid as guid, u.name as by
        from vendor_payout_payments y join vendor_payouts p on p.id = y.payout_id left join users u on u.id = y.created_by_id
       where y.voided_at is null and p.supplier_id is not null and p.status <> 'cancelled' ${only ? sql`and p.supplier_id = ${only}` : sql``}
       order by y.paid_on, y.created_at, y.id`),
    only && !party ? [] : paymentsTo(company, party, ex),
    ex.execute(sql`select min(voucher_date)::text as d from tally_vouchers where company = ${company} and removed_at is null`),
    getConfig(),
  ]);
  const paidOf = Map.groupBy(rowsOf<PaidRow>(paid), (r) => r.payoutId);
  /* The books open on the first of the month their first voucher is in. */
  const first = rowsOf<{ d: string | null }>(books)[0]?.d;
  return {
    company,
    ledgers: new Map(ledgers.map((l) => [l.name, l])),
    links,
    names,
    bought,
    paidOf,
    billsOf: Map.groupBy(rowsOf<BillRow>(bills), (r) => r.supplierId),
    paymentsOf: Map.groupBy(payments, (p) => p.party),
    booksFrom: first ? `${first.slice(0, 8)}01` : null,
    tolerancePaise: config["tally.amountTolerancePaise"],
  };
}
type Book = Awaited<ReturnType<typeof readBook>>;

/** A payment this company's Tally gave, which is worked out afresh each time. Anything else stands. */
const derived = (r: PaidRow, company: string) => r.source === "tally" && r.company === company;

/** What Tally says of one supplier's bills. Null: nobody knows which ledger they are. */
function settlementOf(book: Book, supplierId: string, skips?: ReadonlySet<string>) {
  const party = book.links.get(supplierId)?.party;
  const ledger = party ? book.ledgers.get(party) : undefined;
  if (!party || !ledger) return null;
  const all = book.billsOf.get(supplierId) ?? [];
  const bought = book.bought.get(party);
  const standing = (id: string) => (book.paidOf.get(id) ?? []).filter((r) => !derived(r, book.company));
  const payments = book.paymentsOf.get(party) ?? [];
  const recorded = all.flatMap((b) => standing(b.id).filter((r) => !book.booksFrom || r.date >= book.booksFrom).map((r) => ({ date: r.date, amountPaise: Number(r.paise) })));
  const { left, unseen } = withoutRecorded(payments, recorded, book.tolerancePaise);
  /* Paid here since the last payment Tally has: Tally still counts it as owed. */
  const lastPaid = payments.reduce((d, p) => (p.date > d ? p.date : d), book.booksFrom ?? "");
  const ahead = unseen.filter((r) => r.date > lastPaid).reduce((t, r) => t + r.amountPaise, 0);
  const rows = settleSupplier({
    bills: all.map((b) => {
      const amountPaise = Number(b.paise);
      const stands = standing(b.id);
      const paid = stands.reduce((t, r) => t + Number(r.paise), 0);
      /* Marked paid by a person, whatever the difference. */
      const closed = b.status === "paid" && !(book.paidOf.get(b.id) ?? []).some((r) => derived(r, book.company));
      return {
        id: b.id,
        ref: b.ref,
        date: b.date,
        amountPaise,
        paidPaise: closed ? amountPaise : paid,
        skip: skips ? skips.has(b.id) : b.skip,
        waiting: !!b.date && b.date > (bought?.last ?? "") && !b.ref.split(",").some((n) => bought?.numbers.has(norm(n))),
      };
    }),
    payments: left,
    owedPaise: Math.max(0, -ledger.closingPaise) - ahead,
    booksFrom: book.booksFrom,
    /* Less what of it was paid here since: those bills need nothing of it. */
    openingOwedPaise: Math.max(
      0,
      -ledger.openingPaise - all.filter((b) => book.booksFrom && b.date && b.date < book.booksFrom).reduce((t, b) => t + standing(b.id).filter((r) => r.date >= book.booksFrom!).reduce((n, r) => n + Number(r.paise), 0), 0),
    ),
    tolerancePaise: book.tolerancePaise,
  });
  return { party, owedPaise: Math.max(0, -ledger.closingPaise), rows };
}

/** The payment rows a bill should carry, and whether it carries them already. */
function wanted(book: Book, party: string, r: Settled) {
  const lastPaid = (book.paymentsOf.get(party) ?? []).reduce((d, p) => (p.date > d ? p.date : d), "");
  const before = !!book.booksFrom && !!r.date && r.date < book.booksFrom;
  const rows = r.lines.map((l) => ({
    paidOn: l.date ?? (before ? addDays(book.booksFrom!, -1) : lastPaid || r.date || book.booksFrom!),
    amountPaise: l.amountPaise,
    mode: l.key ? (l.isCash ? "Cash" : "Bank transfer") : null,
    reference: l.key ? l.reference : before ? `Paid before ${shortDateWithYear(book.booksFrom!, "")}: not in Tally's opening balance` : "Settled by Tally's balance",
    source: "tally" as const,
    tallyCompany: book.company,
    tallyGuid: l.key,
  }));
  const sign = (x: Array<{ guid: string | null; paise: number }>) => x.map((l) => `${l.guid ?? ""}:${l.paise}`).sort().join("|");
  const has = (book.paidOf.get(r.id) ?? []).filter((p) => derived(p, book.company)).map((p) => ({ guid: p.guid, paise: Number(p.paise) }));
  return { rows, same: sign(has) === sign(rows.map((l) => ({ guid: l.tallyGuid, paise: l.amountPaise }))) };
}

/* --------------------------------------------------------------- reads */

export type SupplierRow = {
  supplierId: string;
  name: string;
  bills: number;
  unpaidPaise: number;
  /** Null: nobody knows which Tally ledger this supplier is. */
  party: string | null;
  linkedBy: string | null;
  owedPaise: number | null;
  /** Here less Tally. Null when not linked. */
  differencePaise: number | null;
  /** Of the unpaid here, bills Tally does not have yet. */
  waitingPaise: number;
  lastPaid: string | null;
};

export async function supplierPayments(company: string): Promise<{ rows: SupplierRow[]; ledgers: string[]; totals: { unpaidPaise: number; owedPaise: number } }> {
  const book = await readBook(company, null);
  const rows: SupplierRow[] = [];
  for (const [id, name] of book.names) {
    const link = book.links.get(id);
    const open = (book.billsOf.get(id) ?? []).filter((b) => b.status !== "paid");
    const balance = (b: BillRow) => Math.max(0, Number(b.paise) - (book.paidOf.get(b.id) ?? []).reduce((t, r) => t + Number(r.paise), 0));
    const unpaidPaise = open.reduce((t, b) => t + balance(b), 0);
    const s = settlementOf(book, id);
    if (!open.length && !s?.owedPaise) continue;
    const waiting = new Set(s?.rows.filter((r) => r.waiting).map((r) => r.id));
    rows.push({
      supplierId: id,
      name,
      bills: open.length,
      unpaidPaise,
      party: link?.party ?? null,
      linkedBy: link?.by ?? null,
      owedPaise: s?.owedPaise ?? null,
      differencePaise: s ? unpaidPaise - s.owedPaise : null,
      waitingPaise: open.filter((b) => waiting.has(b.id)).reduce((t, b) => t + balance(b), 0),
      lastPaid: link ? (book.paymentsOf.get(link.party) ?? []).reduce<string | null>((d, p) => (!d || p.date > d ? p.date : d), null) : null,
    });
  }
  rows.sort((a, b) => Math.abs(b.differencePaise ?? 0) - Math.abs(a.differencePaise ?? 0) || b.unpaidPaise - a.unpaidPaise || a.name.localeCompare(b.name));
  return {
    rows,
    ledgers: [...book.ledgers.keys()],
    totals: { unpaidPaise: rows.reduce((t, r) => t + r.unpaidPaise, 0), owedPaise: rows.reduce((t, r) => t + (r.owedPaise ?? 0), 0) },
  };
}

export type SupplierBillView = {
  id: string;
  ref: string;
  date: string | null;
  amountPaise: number;
  skip: boolean;
  waiting: boolean;
  /** As it stands here now. */
  nowLeftPaise: number;
  /** Once matched to Tally. */
  leftPaise: number;
  /** What is recorded now, whoever recorded it. */
  payments: Array<{ date: string; amountPaise: number; mode: string | null; reference: string | null; source: "manual" | "bank" | "tally"; by: string | null }>;
  /** What matching would record in place of Tally's part of it, or null when nothing changes. */
  next: Array<{ date: string; amountPaise: number; reference: string | null }> | null;
};

/** One supplier's bills, every payment on each, and what matching to Tally would change. */
export async function supplierSettlement(company: string, supplierId: string) {
  const book = await readBook(company, supplierId);
  const s = settlementOf(book, supplierId);
  if (!s) return null;
  const status = new Map((book.billsOf.get(supplierId) ?? []).map((b) => [b.id, b.status]));
  const rows = s.rows.map((r): SupplierBillView => {
    const paid = book.paidOf.get(r.id) ?? [];
    const w = wanted(book, s.party, r);
    return {
      id: r.id,
      ref: r.ref,
      date: r.date,
      amountPaise: r.amountPaise,
      skip: r.skip,
      waiting: r.waiting,
      nowLeftPaise: status.get(r.id) === "paid" ? 0 : Math.max(0, r.amountPaise - paid.reduce((t, p) => t + Number(p.paise), 0)),
      leftPaise: r.leftPaise,
      payments: paid.map((p) => ({ date: p.date, amountPaise: Number(p.paise), mode: p.mode, reference: p.reference, source: p.source, by: p.by })),
      next: w.same ? null : w.rows.map((x) => ({ date: x.paidOn, amountPaise: x.amountPaise, reference: x.reference })),
    };
  });
  return { supplierId, name: book.names.get(supplierId) ?? "Supplier", party: s.party, owedPaise: s.owedPaise, booksFrom: book.booksFrom, rows };
}
export type SupplierSettlement = NonNullable<Awaited<ReturnType<typeof supplierSettlement>>>;

/* -------------------------------------------------------------- writes */

export type SettleActor = { id: string; role: typeof auditLog.$inferInsert.actorRole; app: typeof auditLog.$inferInsert.actorApp } | null;

/**
 * Puts one supplier's bills in line with Tally. Worked out again inside the
 * transaction, one at a time per supplier. `skips` is the person's word on
 * which bills Tally is to leave alone; without it the stored one stands.
 */
export async function settleFromTally(company: string, supplierId: string, actor: SettleActor, skips?: ReadonlySet<string>): Promise<Result<{ bills: number; leftPaise: number }>> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"supplier-paid|" + supplierId}))`);
    await tx.execute(sql`select id from vendor_payouts where supplier_id = ${supplierId} order by id for update`);
    if (skips) {
      const ids = [...skips];
      await tx.execute(sql`update vendor_payouts set tally_skip = ${ids.length ? sql`id in (${sql.join(ids.map((x) => sql`${x}`), sql`, `)})` : sql`false`} where supplier_id = ${supplierId}`);
    }
    const book = await readBook(company, supplierId, tx);
    const s = settlementOf(book, supplierId);
    if (!s) return err("Say which Tally ledger this supplier is first.", "rule_violation");
    let bills = 0;
    for (const r of s.rows) {
      const w = wanted(book, s.party, r);
      if (w.same) continue;
      const [was] = await tx.select().from(vendorPayouts).where(eq(vendorPayouts.id, r.id));
      await tx
        .update(vendorPayoutPayments)
        .set({ voidedAt: new Date(), voidedById: actor?.id ?? null, voidReason: "Tally's books changed" })
        .where(and(eq(vendorPayoutPayments.payoutId, r.id), eq(vendorPayoutPayments.source, "tally"), eq(vendorPayoutPayments.tallyCompany, company), isNull(vendorPayoutPayments.voidedAt)));
      await addPayoutPayments(tx, r.id, w.rows, actor?.id ?? null);
      const now = await restatePayout(tx, r.id, actor?.id ?? null);
      await tx.insert(auditLog).values({
        id: `aud_${randomUUID().slice(0, 12)}`,
        actorId: actor?.id ?? null,
        actorRole: actor?.role,
        actorApp: actor?.app,
        action: now.status === "paid" ? "payout.paid" : now.paidPaise ? "payout.part_paid" : "payout.reopen",
        entityType: "vendor_payout",
        entityId: r.id,
        beforeState: { status: was.status, paid: was.paidAmountPaise },
        afterState: { payee: was.payeeName, bill: r.ref, amount: now.paidPaise, stillToPay: r.leftPaise, payments: w.rows.map((x) => ({ paidOn: x.paidOn, amount: x.amountPaise, reference: x.reference })), from: "tally", ledger: s.party },
      });
      bills++;
    }
    return ok({ bills, leftPaise: s.rows.reduce((t, r) => t + r.leftPaise, 0) });
  });
}

/** After every read of Tally: each linked supplier whose bills no longer agree. `tally.settleSuppliers` turns it off. */
export async function settleAllSuppliers(company: string): Promise<string | null> {
  if (!(await getConfig())["tally.settleSuppliers"]) return null;
  const [read] = await db.select({ at: tallyCompanies.linesReadAt }).from(tallyCompanies).where(eq(tallyCompanies.company, company));
  if (!read?.at) return null;
  await syncPurchasePayouts();
  const book = await readBook(company, null);
  let bills = 0;
  for (const id of book.billsOf.keys()) {
    const s = settlementOf(book, id);
    if (!s || s.rows.every((r) => wanted(book, s.party, r).same)) continue;
    const done = await settleFromTally(company, id, null);
    if (done.ok) bills += done.data.bills;
  }
  return bills ? `${bills} supplier bill${bills === 1 ? "" : "s"} settled` : null;
}

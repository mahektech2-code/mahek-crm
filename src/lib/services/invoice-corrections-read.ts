import "server-only";
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import { customers, invoiceCorrections, tallyVouchers, users, type InvoiceFieldChange } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { tallyStillToDo, type TallyBillFacts } from "@/lib/engines/invoice-correction";
import { bookBillRef } from "@/lib/erp/book";

/* ---------------------------------------------------------------------------
 * READING THE CORRECTIONS: an invoice's own history, the whole list, and what
 * is still to be done in Tally. Every screen that shows one reads it here, so
 * a corrected or cancelled invoice reads the same everywhere.
 * ------------------------------------------------------------------------- */

export type CorrectionRow = {
  id: string;
  kind: "edit" | "cancel";
  way: string | null;
  invoiceNo: string;
  invoiceNoAfter: string | null;
  customer: string;
  customerAfter: string | null;
  amountPaise: number;
  amountAfterPaise: number;
  orderNos: number[];
  changes: InvoiceFieldChange[];
  onAccountPaise: number;
  reason: string;
  gst: string | null;
  tallyState: "pending" | "done" | "not_needed" | "superseded";
  /** What is left to do in Tally, in words. Null where nothing is. */
  tallyToDo: string | null;
  tallyClearedAt: string | null;
  by: string;
  at: string;
};

const wasC = alias(customers, "was_c");
const nowC = alias(customers, "now_c");

type Stored = typeof invoiceCorrections.$inferSelect;

function followUpOf(r: Stored) {
  const before = r.beforeState as { tallyGone?: string[]; tallyPartyWas?: string | null };
  return {
    kind: r.kind,
    gone: before.tallyGone ?? [],
    want:
      r.kind === "edit" && r.invoiceNoAfter
        ? { number: r.invoiceNoAfter, date: r.invoiceDateAfter !== r.invoiceDate ? r.invoiceDateAfter : null, amountPaise: r.amountAfterPaise, notParty: before.tallyPartyWas ?? null }
        : null,
  };
}

/** Every live sales voucher MahekOne holds a copy of, both companies. */
async function liveBills(): Promise<TallyBillFacts[]> {
  const config = await getConfig();
  const types = config["tally.salesVoucherTypes"].split(",").map((s) => s.trim()).filter(Boolean);
  if (!types.length) return [];
  return db
    .select({ number: tallyVouchers.voucherNumber, date: tallyVouchers.voucherDate, amountPaise: tallyVouchers.amountPaise, party: tallyVouchers.party })
    .from(tallyVouchers)
    .where(and(inArray(tallyVouchers.voucherType, types), eq(tallyVouchers.cancelled, false), eq(tallyVouchers.optional, false), isNull(tallyVouchers.removedAt)));
}

async function rowsWhere(where: ReturnType<typeof sql> | undefined, limit: number): Promise<CorrectionRow[]> {
  const rows = await db
    .select({ c: invoiceCorrections, was: wasC.name, now: nowC.name, by: users.name })
    .from(invoiceCorrections)
    .innerJoin(wasC, eq(wasC.id, invoiceCorrections.customerId))
    .leftJoin(nowC, eq(nowC.id, invoiceCorrections.customerIdAfter))
    .leftJoin(users, eq(users.id, invoiceCorrections.byId))
    .where(where)
    .orderBy(desc(invoiceCorrections.at))
    .limit(limit);
  const waiting = rows.some((r) => r.c.tallyState === "pending");
  const [live, config] = waiting ? await Promise.all([liveBills(), getConfig()]) : [[], null];
  return rows.map(({ c, was, now, by }) => ({
    id: c.id,
    kind: c.kind,
    way: c.way,
    invoiceNo: c.invoiceNo,
    invoiceNoAfter: c.invoiceNoAfter,
    customer: was,
    customerAfter: c.customerIdAfter && c.customerIdAfter !== c.customerId ? now : null,
    amountPaise: c.amountPaise,
    amountAfterPaise: c.amountAfterPaise,
    orderNos: c.orderNos,
    changes: c.changes,
    onAccountPaise: c.onAccountPaise,
    reason: c.reason,
    gst: c.gstDeclaration ? `${c.gstDeclaration === "credit_note" ? "GST credit note" : "E-invoice cancelled on the portal"}: ${c.gstReference}` : null,
    tallyState: c.tallyState,
    /* Agreed already, but the read that settles it has not run: said, not hidden. */
    tallyToDo: c.tallyState === "pending" ? (tallyStillToDo(followUpOf(c), live, config!["tally.amountTolerancePaise"]) ?? "Tally already agrees. It clears on the next read") : null,
    tallyClearedAt: c.tallyClearedAt?.toISOString() ?? null,
    by: by ?? "—",
    at: c.at.toISOString(),
  }));
}

/** An invoice's own history. By its orders, or by its bill where it has none. */
export async function correctionsOf(by: { orderNos?: number[]; billId?: string; billRef?: string | null }): Promise<CorrectionRow[]> {
  const refs = [...(by.orderNos ?? []).map(bookBillRef), ...(by.billId ? [by.billId] : []), ...(by.billRef ? [by.billRef] : [])];
  if (!refs.length) return [];
  const nos = by.orderNos ?? [];
  return rowsWhere(
    or(
      sql`${invoiceCorrections.billRefs} && array[${sql.join(refs.map((r) => sql`${r}`), sql`, `)}]::text[]`,
      nos.length ? sql`${invoiceCorrections.orderNos} && array[${sql.join(nos.map((n) => sql`${n}`), sql`, `)}]::integer[]` : undefined,
    ),
    50,
  );
}

export async function correctionList(f: { q?: string; tally?: boolean } = {}, limit = 200): Promise<CorrectionRow[]> {
  const q = (f.q ?? "").trim().toLowerCase();
  const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
  return rowsWhere(
    and(
      f.tally ? eq(invoiceCorrections.tallyState, "pending") : undefined,
      q
        ? sql`(lower(${invoiceCorrections.invoiceNo}) like ${like} or lower(coalesce(${invoiceCorrections.invoiceNoAfter}, '')) like ${like} or lower(${wasC.name}) like ${like} or lower(coalesce(${nowC.name}, '')) like ${like} or ${q} = any (select n::text from unnest(${invoiceCorrections.orderNos}) as n))`
        : undefined,
    ),
    limit,
  );
}

export async function tallyUpdatesWaiting(): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(invoiceCorrections).where(eq(invoiceCorrections.tallyState, "pending"));
  return r?.n ?? 0;
}

/**
 * After a good read of Tally: every correction Tally now agrees with leaves the
 * list. Only ones made before the read began, so a copy from before the
 * correction is never taken for Tally's answer to it.
 */
export async function clearAgreedCorrections(readStartedAt: Date): Promise<number> {
  const rows = await db.select().from(invoiceCorrections).where(and(eq(invoiceCorrections.tallyState, "pending"), lt(invoiceCorrections.at, readStartedAt)));
  if (!rows.length) return 0;
  const [live, config] = await Promise.all([liveBills(), getConfig()]);
  const done = rows.filter((r) => tallyStillToDo(followUpOf(r), live, config["tally.amountTolerancePaise"]) === null).map((r) => r.id);
  if (done.length) await db.update(invoiceCorrections).set({ tallyState: "done", tallyClearedAt: new Date() }).where(inArray(invoiceCorrections.id, done));
  return done.length;
}

/** The invoices a search finds, to correct: by number, order or customer. */
export type InvoiceHit = { ref: string; invoiceNo: string; customer: string; date: string; orderNos: number[]; amountPaise: number | null; state: string };

export async function findInvoices(q: string): Promise<InvoiceHit[]> {
  const t = q.trim().toLowerCase();
  if (t.length < 2) return [];
  const like = `%${t.replace(/[%_\\]/g, "\\$&")}%`;
  const erp = (await db.execute(sql`
    select min(o.order_no) as "no", min(o.tally_bill_no) as "invoiceNo", min(c.name) as customer, coalesce(min(o.invoice_date), min(o.order_date))::text as date,
           array_agg(distinct o.order_no) as nos, bool_or(d.verification = 'Verified') as sent, bool_and(d.verification = 'Verified') as whole,
           (select sum(b.amount)::float8 from bills b where b.external_ref = any (array_agg(distinct 'ERPBILL-' || o.order_no))) as amount
      from erp_orders o
      join erp_order_details d on d.order_id = o.id
      join customers c on c.id = o.billing_customer_id
     where o.source = 'erp' and o.status <> 'Cancel' and coalesce(o.tally_bill_no, '') <> ''
       and (lower(o.tally_bill_no) like ${like} or o.order_no::text = ${t} or lower(c.name) like ${like})
     group by o.billing_customer_id, upper(regexp_replace(o.tally_bill_no, '[[:space:]]', '', 'g'))
     order by 4 desc limit 30`)) as unknown as { no: number; invoiceNo: string; customer: string; date: string; nos: number[]; sent: boolean; whole: boolean; amount: number | null }[];
  const typed = (await db.execute(sql`
    select b.id, b.bill_no as "invoiceNo", c.name as customer, b.bill_date::text as date, b.amount::float8 as amount, substring(b.external_ref from '^SHEETPAY-([0-9]+)$') as no
      from bills b join customers c on c.id = b.customer_id
     where coalesce(b.external_ref, '') !~ '^ERPBILL-'
       and (lower(b.bill_no) like ${like} or b.external_ref = ${`SHEETPAY-${t}`} or lower(c.name) like ${like})
     order by b.bill_date desc limit 30`)) as unknown as { id: string; invoiceNo: string; customer: string; date: string; amount: number; no: string | null }[];
  return [
    ...erp.map((r) => ({ ref: `erp:${r.no}`, invoiceNo: r.invoiceNo, customer: r.customer, date: r.date.slice(0, 10), orderNos: r.nos.map(Number), amountPaise: r.amount == null ? null : Number(r.amount), state: r.whole ? "Dispatched" : r.sent ? "Partly dispatched" : "Not dispatched" })),
    ...typed.map((r) => ({ ref: `bill:${r.id}`, invoiceNo: r.invoiceNo, customer: r.customer, date: r.date.slice(0, 10), orderNos: r.no ? [Number(r.no)] : [], amountPaise: Number(r.amount), state: "Older bill" })),
  ]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 40);
}


export type PartyHit = { id: string; name: string; city: string | null };

/** Any live account: the plan says why one cannot be billed (a third-party shop, whose distributor is), and it may still be where the goods went. */
export async function findParties(q: string): Promise<PartyHit[]> {
  const t = q.trim();
  if (t.length < 2) return [];
  const like = `%${t.replace(/[%_\\]/g, "\\$&")}%`;
  return db
    .select({ id: customers.id, name: customers.name, city: customers.city })
    .from(customers)
    .where(and(isNull(customers.deletedAt), isNull(customers.leadDeadAt), sql`${customers.name} ilike ${like}`))
    .orderBy(sql`(${customers.name} ilike ${`${t.replace(/[%_\\]/g, "\\$&")}%`}) desc`, customers.name)
    .limit(20);
}

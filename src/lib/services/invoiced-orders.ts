import "server-only";
import { eq, sql, type SQL } from "drizzle-orm";
import { customers } from "@/db/schema";
import { APP_TIMEZONE } from "@/lib/business-date";
import { orderCountsSql } from "@/lib/order-status";
import type { db } from "@/db";

type Reader = Pick<typeof db, "select">;

/* ---------------------------------------------------------------------------
 * A SUCCESSFUL INVOICED ORDER — the ONE definition, asked by every door that
 * converts a lead and by the relationship stage (New / Regular Customer).
 *
 * An order counts once, however many bills it has, when ALL of these hold:
 *
 *   1. it is a sale the business agreed to (`orderCountsSql`): cancelled,
 *      declined and still-pending orders are out;
 *   2. it is INVOICED: at least one bill points at it (`bills.order_id`), and
 *      that bill is not wholly cancelled out by credit notes;
 *   3. it is not FULLY RETURNED: for an ERP order (`external_ref = ERP-<n>`),
 *      every live line has had at least its whole quantity in cans received and
 *      approved back (`erp_customer_returns`);
 *   4. it is not a DUPLICATE of an earlier invoiced order — narrowly: same
 *      customer, same Asia/Kolkata calendar day, same total, and a DIFFERENT
 *      source (an app order and a sheet order for one sale, or an ERP order and
 *      its sheet copy). Two orders from the same source for the same amount on
 *      one day are two orders: a shop can honestly buy the same thing twice.
 *      Matched one-to-one across sources (see `duplicateSql`).
 *
 * CREDIT NOTES are `payment_receipts` keyed `creditnote:<complaint>`, applied to
 * a bill through `payments`. A bill is "wholly credited" when its confirmed
 * credit-note lines add up to its whole amount; an order whose bills are ALL
 * wholly credited is no longer invoiced. A part credit note leaves it counting.
 *
 * What it does NOT do: look at the customer. A third-party shop's orders are
 * activity only (`third_party_activities`) and are never counted — that is the
 * caller's check (`thirdParty` is read where the stage is derived), because it
 * is a fact about the account and not about an order.
 *
 * Returns raw SQL over alias `o` (an `orders` row) — spelled out per the
 * AGENTS.md rule that an interpolated column binds to the wrong table inside a
 * correlated subquery.
 * ------------------------------------------------------------------------- */

function creditedBillSql(bill: string): SQL {
  const b = sql.raw(bill);
  return sql`(${b}.amount > 0 and coalesce((
      select sum(cp.amount)
        from payments cp
        join payment_receipts cr on cr.id = cp.receipt_id
       where cp.bill_id = ${b}.id
         and cr.status = 'confirmed'
         and coalesce(cr.idempotency_key, '') like 'creditnote:%'
    ), 0) >= ${b}.amount)`;
}

/** Has at least one bill that credit notes have not wholly cancelled. */
function invoicedSql(o: string): SQL {
  const a = sql.raw(o);
  return sql`exists (
    select 1 from bills ib
     where ib.order_id = ${a}.id
       and not ${creditedBillSql("ib")}
  )`;
}

/** An ERP order whose every live line has been returned in full. */
function fullyReturnedSql(o: string): SQL {
  const a = sql.raw(o);
  return sql`(
    ${a}.external_ref ~ '^ERP-[0-9]+$'
    and exists (
      select 1 from erp_orders eo
       where eo.order_no::text = substring(${a}.external_ref from 5) and eo.status <> 'Cancel'
    )
    and not exists (
      select 1 from erp_orders eo
       where eo.order_no::text = substring(${a}.external_ref from 5)
         and eo.status <> 'Cancel'
         /* Every can that left, or is billed: a corrected invoice may say fewer than went. */
         and greatest(eo.qty_cans, coalesce(eo.dispatched_qty_cans, 0)) > coalesce((
           select sum(er.received_qty)
             from erp_customer_returns er
            where er.order_id = eo.id
              and er.unit = 'Cans'
              and er.status = 'open'
              and er.received_qty is not null
              and er.approved_at is not null
         ), 0)
    )
  )`;
}

/** Counts, invoiced, not returned — everything but the duplicate rule, which is built on it. */
function baseSql(o: string): SQL {
  return sql`(${orderCountsSql(o)} and ${invoicedSql(o)} and not ${fullyReturnedSql(o)})`;
}

/** Same customer, same Kolkata day, same total. `x` is the other order. */
function sameSaleSql(x: string, o: string): SQL {
  const b = sql.raw(x);
  const a = sql.raw(o);
  return sql`(${b}.customer_id = ${a}.customer_id
    and ${b}.total_amount = ${a}.total_amount
    and (${b}.ordered_at at time zone ${APP_TIMEZONE})::date = (${a}.ordered_at at time zone ${APP_TIMEZONE})::date)`;
}

/**
 * THE DUPLICATE RULE, matched one-to-one. Orders of one sale (see above) are
 * ranked within their own source by id; the k-th order of one source is the same
 * sale as the k-th of another, and of each such pair the source that sorts
 * first by name is the one that counts. So an app order plus its sheet copy is
 * one sale, an app order plus a sheet copy plus a SECOND genuine app order is
 * two, and the answer never depends on which row happened to be written first.
 */
function duplicateSql(o: string): SQL {
  const a = sql.raw(o);
  return sql`exists (
    select 1 from orders d
     where d.source::text < ${a}.source::text
       and ${sameSaleSql("d", o)}
       and ${baseSql("d")}
       and (select count(*) from orders xd
             where xd.source = d.source and xd.id <= d.id and ${sameSaleSql("xd", o)} and ${baseSql("xd")})
         = (select count(*) from orders xa
             where xa.source = ${a}.source and xa.id <= ${a}.id and ${sameSaleSql("xa", o)} and ${baseSql("xa")})
  )`;
}

/** The predicate: alias `o` is a successful invoiced distinct order. */
export function invoicedOrderPredicate(o: string): SQL {
  return sql`(${baseSql(o)} and not ${duplicateSql(o)})`;
}

/** A scalar subquery: how many such orders `customerIdExpr` (e.g. "customers.id") has. */
export function invoicedOrderCountSql(customerIdExpr: string): SQL {
  return sql`(select count(*)::int from orders io
     where io.customer_id = ${sql.raw(customerIdExpr)}
       and ${invoicedOrderPredicate("io")})`;
}

export async function countInvoicedOrders(reader: Reader, customerId: string): Promise<number> {
  const [row] = await reader
    .select({ n: invoicedOrderCountSql("customers.id") })
    .from(customers)
    .where(eq(customers.id, customerId));
  return Number(row?.n ?? 0);
}

/** The first counting invoiced order's day (Kolkata), for dating a conversion. Null when none. */
export async function firstInvoicedOrderDate(reader: Reader, customerId: string): Promise<string | null> {
  const [row] = await reader
    .select({
      d: sql<string | null>`(select to_char(min(io.ordered_at at time zone ${APP_TIMEZONE}), 'YYYY-MM-DD')
        from orders io where io.customer_id = customers.id and ${invoicedOrderPredicate("io")})`,
    })
    .from(customers)
    .where(eq(customers.id, customerId));
  return row?.d ?? null;
}

/**
 * The order instants of a Direct customer's successful invoiced orders,
 * ascending. Feeds the buying-predictability label only: the label must be
 * measured from orders that really happened and were invoiced, never from
 * approved-only ones.
 */
export async function invoicedOrderInstants(reader: Reader & Pick<typeof db, "execute">, customerId: string): Promise<Date[]> {
  const rows = await reader.execute<{ at: Date | string }>(sql`
    select io.ordered_at as at from orders io
     where io.customer_id = ${customerId} and ${invoicedOrderPredicate("io")}
     order by io.ordered_at asc, io.id asc`);
  return (rows as unknown as Array<{ at: Date | string }>).map((r) => new Date(r.at));
}

/**
 * The same for the whole book in one pass: Direct customers only (not
 * third-party, not leads). Only customers that already have the minimum number
 * of counting orders are examined, so the (heavier) invoiced predicate runs on
 * a small part of the book.
 */
export async function invoicedOrderInstantsByCustomer(
  reader: Pick<typeof db, "execute">,
  minOrders: number,
): Promise<Map<string, Date[]>> {
  const rows = await reader.execute<{ customer_id: string; at: Date | string }>(sql`
    select io.customer_id, io.ordered_at as at
      from orders io
      join customers c on c.id = io.customer_id
     where c.kind = 'customer' and not c.third_party
       and io.customer_id in (
         select o.customer_id from orders o
          where ${orderCountsSql("o")}
          group by o.customer_id
         having count(*) >= ${minOrders})
       and ${invoicedOrderPredicate("io")}
     order by io.ordered_at asc, io.id asc`);
  const out = new Map<string, Date[]>();
  for (const r of rows as unknown as Array<{ customer_id: string; at: Date | string }>) {
    const list = out.get(r.customer_id);
    if (list) list.push(new Date(r.at));
    else out.set(r.customer_id, [new Date(r.at)]);
  }
  return out;
}

/**
 * The Kolkata day of each Direct customer's LAST successful invoiced order -
 * the clock of the automatic customer status (requirement 13.2). A pending,
 * uninvoiced, cancelled, duplicate or fully returned order is not in it, so it
 * can neither restore Active nor reset the At Risk / Inactive clock.
 * `ids` omitted = the whole book. A customer with none has no entry.
 */
export async function lastInvoicedOrderDates(
  reader: Pick<typeof db, "execute">,
  ids?: string[],
): Promise<Map<string, string>> {
  const scope = ids
    ? sql`and io.customer_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`
    : sql``;
  const rows = await reader.execute<{ customer_id: string; d: string }>(sql`
    select io.customer_id, to_char(max(io.ordered_at at time zone ${APP_TIMEZONE}), 'YYYY-MM-DD') as d
      from orders io
      join customers c on c.id = io.customer_id
     where c.kind = 'customer' and not c.third_party
       ${scope}
       and ${invoicedOrderPredicate("io")}
     group by io.customer_id`);
  return new Map((rows as unknown as Array<{ customer_id: string; d: string }>).map((r) => [r.customer_id, r.d]));
}

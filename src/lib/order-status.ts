import { sql } from "drizzle-orm";

/* ---------------------------------------------------------------------------
 * When an order counts.
 *
 * An order taken on a call is not yet an order the business has agreed to.
 * Accounts check the customer before it is accepted, so between the call and
 * that decision it sits at `pending_approval`, and if they say no it ends at
 * `declined`.
 *
 * Two different questions get asked about the same row, and they have
 * different answers:
 *
 *   "Did the customer order?"  — yes, the moment the telecaller logged it.
 *     This drives the calling queue. Nobody should ring a customer tomorrow
 *     asking for an order they placed today, whatever accounts decide later.
 *     That signal is `customers.lastOrderDate`, set on capture.
 *
 *   "Did the business sell anything?" — only once approved. This drives
 *     money and history: EOD value, monthly targets, the buying cycle, the
 *     product history and the outstanding balance. A declined order must
 *     never have counted towards any of them.
 *
 * The second question is asked in eight places. Before this existed they all
 * said `status <> 'cancelled'`, which would have quietly counted every
 * pending and declined order — so it is declared once, here, and imported.
 * ------------------------------------------------------------------------- */

/** Statuses that represent a sale the business has agreed to. */
export const PURCHASE_STATUSES = [
  // Orders written before approval existed. They were accepted at the time
  // and retiring them into "pending" would rewrite history that already
  // settled.
  "captured",
  "confirmed",
  "dispatched",
  /*
   * §N's two, and they count for the same reason `dispatched` does: goods on a
   * lorry are goods sold. An order that reached the customer must not stop
   * counting towards EOD value, the buying cycle, the product history and
   * outstanding merely because somebody recorded that it arrived.
   *
   * That is not a hypothetical: these were added to the enum and to this list
   * in one commit precisely because `orderCountsSql` below used to spell the
   * three statuses out as a literal. Adding a status to the array and not to
   * the string would have made every SQL read of "did we sell anything"
   * disagree with every TypeScript one — silently, and only for orders that
   * had got as far as being delivered.
   */
  "in_transit",
  "delivered",
] as const;

/**
 * Goods that have left us. §20's tail of the ladder, and a SUBSET of the list
 * above rather than a second opinion about it.
 *
 * `PURCHASE_STATUSES` answers "did we sell anything"; this answers "has it
 * gone", which is a different question with a different answer on the two
 * statuses that precede it — a `captured` or `confirmed` order is a sale the
 * business has agreed to and a lorry nobody has loaded.
 *
 * It exists because the §28 Delivery gate read `status = 'dispatched'` alone,
 * in two places, and `dispatched` stopped being the last word the day §N added
 * `in_transit` and `delivered` to the enum. So a lead whose order had been
 * recorded as ARRIVED did not satisfy a gate whose own refusal reads "the
 * material has not reached them yet" — the record said it had, and the rung
 * stayed shut.
 *
 * The element type is `PURCHASE_STATUSES`'s own, so a status listed here that
 * is not a sale fails `tsc` rather than quietly counting as a delivery of
 * something we never agreed to sell. That is the same discipline
 * `orderCountsSql` keeps by being derived: one list, checked against itself.
 */
export const DELIVERY_STATUSES: readonly (typeof PURCHASE_STATUSES)[number][] = [
  "dispatched",
  "in_transit",
  "delivered",
];

/**
 * The same fragment as `orderCountsSql`, for the other question. Pass the
 * alias the query uses, and qualify it — an unqualified `status` inside a
 * correlated subquery binds to the inner table.
 */
export function orderDeliveredSql(alias: string) {
  const list = DELIVERY_STATUSES.map((s) => `'${s}'`).join(", ");
  return sql.raw(`${alias}.status in (${list})`);
}

export const NON_PURCHASE_STATUSES = [
  "pending_approval",
  "declined",
  "cancelled",
] as const;

export function countsAsPurchase(status: string): boolean {
  return (PURCHASE_STATUSES as readonly string[]).includes(status);
}

/**
 * For raw SQL. Pass the table alias the query uses — `orderCountsSql("o")`
 * inside a join, `orderCountsSql("orders")` at the top level.
 *
 * Qualify the alias yourself: an unqualified `status` inside a correlated
 * subquery binds to the inner table, which is the bug the integration tests
 * exist to catch.
 */
/**
 * WHAT AN ORDER IS WORTH, in the unit every target in this product is written
 * in — net of GST and after the discount.
 *
 * `total_amount` is what the customer was billed and is right for the bill, the
 * credit limit and the approvals queue. A TARGET is not written in that unit:
 * Mahek sets one excluding tax, so scoring achievement on `total_amount` reads
 * about 18% ahead of the figure somebody typed. That was true of the salesman's
 * revenue and of every per-customer monthly target beside it.
 *
 * Null means nobody stated a net — only the sheet projection fills it, because
 * only the sheet carries a rate and a discount per line — so it coalesces back
 * to the billed figure. A CRM order is one total somebody typed with no tax
 * stated near it, and dropping those would be a silent subtraction from
 * somebody's month.
 *
 * It lives here, beside `orderCountsSql`, because the two are asked together
 * every single time: "did we sell anything" and "what was it worth" are one
 * question in eight queries, and a second copy of either is a screen waiting to
 * disagree with the one next to it.
 */
export function orderValueSql(alias: string) {
  return sql.raw(`coalesce(${alias}.net_amount_paise, ${alias}.total_amount)`);
}

export function orderCountsSql(alias: string) {
  /*
   * DERIVED FROM THE LIST, never restated.
   *
   * This used to write the three statuses out as a literal beside an array
   * that held the same three, which is two definitions of "did we sell
   * anything" waiting to disagree. Adding `in_transit` and `delivered` is
   * exactly the change that would have split them — and the half that drifts
   * is the SQL, which is read by the eight money queries and checked by
   * nothing.
   *
   * The values are our own const array and not user input, so the quoting here
   * cannot be reached from outside; it is written out rather than parameterised
   * because this returns a raw fragment for use inside correlated subqueries.
   */
  return sql.raw(orderCountsText(alias));
}

/** `orderCountsSql` as text, for a fragment that is itself built as text. */
function orderCountsText(alias: string) {
  const list = PURCHASE_STATUSES.map((s) => `'${s}'`).join(", ");
  return `${alias}.status in (${list})`;
}

/**
 * WHAT A CUSTOMER'S MONTHLY TARGET IS MEASURED AGAINST: the sales bills raised
 * on the account inside the window, by `bill_date`, and nothing else.
 *
 * It was the orders, by `ordered_at`, and the two months disagree exactly
 * where it matters. The order sheet dates an order the day it was agreed; the
 * bill is the day it was invoiced, and an order agreed on the 30th is billed
 * on the 2nd. Geeta Paints' October read ₹1.7 lakh against ₹5.8 lakh billed,
 * because two September-dated orders were invoiced in October. Mahek counts a
 * customer's month by its bills, so every screen that sets "achieved" beside
 * a customer target reads this — Monthly Targets in the CRM and Accounts, the
 * customer record, the Call Log's target gap, the telecaller's EOD, the
 * default target's trailing months and the handset's customer targets.
 *
 * The VALUE stays net of GST, the unit a target is typed in: a bill is the
 * order, so it is worth its order's `net_amount_paise`, then the order's own
 * total, then the bill's amount where no order stands behind it. A bill whose
 * order was declined or cancelled does not count — `orderCountsSql` is the
 * one statement of that. `bill_date` is a DATE, so the window is two dates
 * and no zone is involved.
 *
 * `customerId`, `from` and `to` are SQL text — a qualified column and two
 * date expressions — so the queue can pass a window built from the target
 * row's own year and month.
 */
export function billedValueSql(customerId: string, from: string, to: string) {
  return sql.raw(`coalesce((
    select sum(coalesce(bo.net_amount_paise, bo.total_amount, bb.amount))
      from bills bb left join orders bo on bo.id = bb.order_id
     where bb.customer_id = ${customerId}
       and bb.bill_date >= ${from} and bb.bill_date < ${to}
       and (bo.id is null or ${orderCountsText("bo")})
  ), 0)`);
}

/** `billedValueSql` for one month key, "2026-10". */
export function billedInMonthSql(customerId: string, key: string) {
  /* The key is written into the SQL as a literal, and it can arrive from a
     URL (?period=), so it is held to its shape here rather than trusted. */
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(key)) throw new Error(`Not a month: ${JSON.stringify(key)}`);
  const [y, m] = key.split("-").map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  return billedValueSql(customerId, `'${key}-01'::date`, `'${next}-01'::date`);
}

/**
 * MAY ANOTHER ORDER BE ADDED FROM THIS ONE — a TeleCRM order Accounts have not
 * decided. Read by the customer record, to draw the button beside the row, and
 * by the save, against the exact order clicked. `alias` names the `orders`
 * table in the caller's query.
 *
 * `source = 'crm'` alone is not "taken in TeleCRM". Once the Order Hub has made
 * both checks the book adopts the row under its order number and writes
 * `source = 'erp'`, while Accounts may still not have decided it — so the TO
 * that names the row is asked too.
 *
 * `approved_at` is Accounts' decision (approve and decline both write it), and
 * the hub can stamp it a moment before the status follows.
 */
export function addAnotherOrderSql(alias: string) {
  const o = sql.raw(alias);
  return sql`(${o}.status = 'pending_approval'
    and ${o}.approved_at is null
    and (${o}.source = 'crm' or exists (
      select 1 from erp_order_intakes i where i.origin_order_id = ${o}.id and i.origin = 'crm')))`;
}

/**
 * "Waiting on Accounts" — the ONE reading of the Accounts approval queue, for
 * every screen, badge, deadline and task that counts it. A TeleCRM or handset
 * order is still a TO in the Order Hub until both checks are made (Accounts
 * have nothing to decide yet), and an order Accounts put on hold sits on their
 * own held list until released. Counting either here would raise deadlines
 * and approval tasks for orders the queue does not show. `alias` names the
 * `orders` table in the caller's query.
 */
export function awaitingAccountsSql(alias: string) {
  const o = sql.raw(alias);
  return sql`(${o}.status = 'pending_approval'
    and not exists (select 1 from erp_order_intakes i where i.origin_order_id = ${o}.id and i.status <> 'verified')
    and not (${o}.source = 'erp' and ${o}.external_ref like 'ERP-%' and exists (
      select 1 from erp_order_holds h
       where h.order_no::text = substring(${o}.external_ref from 5) and h.department = 'accounts' and h.resolved_at is null)))`;
}

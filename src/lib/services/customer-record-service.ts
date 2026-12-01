import "server-only";
import { desc, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  bills,
  calls,
  complaints,
  customers,
  interactionProductLines,
  orders,
  paymentReceipts,
  products,
  reminders,
} from "@/db/schema";
import { addAnotherOrderSql, orderCountsSql } from "@/lib/order-status";

/* ---------------------------------------------------------------------------
 * Everything the customer record should have been showing.
 *
 * The record page held a timeline, five figures and a four-line Account box,
 * while the call drawer's Information tab — opened over the top of it — knew
 * the product history, the buying cycle and the recent calls. The screen a
 * telecaller opens to prepare for a call held less than the drawer they open
 * during one.
 *
 * Every list here is capped. A customer with 400 bills is a scrolling panel,
 * not a page that never ends, and the cap is stated on the screen rather than
 * left for somebody to discover by counting.
 * ------------------------------------------------------------------------- */

const LIMIT = 200;

export type RecordBill = {
  id: string;
  billNo: string;
  billDate: string;
  dueDate: string | null;
  amount: number;
  paid: number;
  balance: number;
  status: string;
  /** `unstated` is neither paid nor owed — shown, never added up. */
  stated: boolean;
  daysOverdue: number | null;
};

export type RecordReceipt = {
  id: string;
  receivedAt: string;
  instrumentDate: string | null;
  amount: number;
  mode: string;
  reference: string | null;
  status: string;
  source: string;
};

export type RecordOrder = {
  id: string;
  orderNo: string | null;
  orderedAt: string;
  amount: number;
  status: string;
  /** Where the goods went, when that was not the billing party. */
  deliveredTo: string | null;
  /**
   * Who was billed, when this customer is the DELIVERY party — a third-party
   * shop is billed through its distributor, and its orders sit on the
   * distributor's account; listing only billed orders showed the shop none.
   */
  billedTo: string | null;
  counts: boolean;
  /** The customer's order tracking page (an ERP order, once verified) — the delivery party's view when this customer is not the one billed. */
  trackingPath: string | null;
  /** What was ordered, in cans — how a row with no number and no value is told apart. */
  items: { product: string; cans: number }[];
  /** A pending TeleCRM order billed to THIS customer: its row offers "Add another order". */
  canAddAnother: boolean;
};

export type RecordComplaint = {
  id: string;
  category: string;
  description: string;
  status: string;
  createdAt: string;
};

export type RecordReminder = {
  id: string;
  dueDate: string;
  note: string | null;
  status: string;
  ownerName: string | null;
};

/*
 * `deliversTo` and `billedThrough` were here, derived from
 * `orders.delivery_customer_id`, and each was drawn as its own panel beside
 * the recorded arrangement. Two lists answering one question is what put four
 * rows beside eighty-six under two titles — they are one list per direction
 * now, in `lib/services/distributor-service.ts`, which reads the arrangement
 * and the order history together so a row can say which it is.
 */

export type CustomerRecordDetail = {
  bills: RecordBill[];
  receipts: RecordReceipt[];
  orders: RecordOrder[];
  complaints: RecordComplaint[];
  reminders: RecordReminder[];
  counts: {
    bills: number;
    receipts: number;
    orders: number;
    complaints: number;
    reminders: number;
  };
};

/**
 * The products of orders taken on a call, which live on the CALL. One query for
 * the lot: nothing indexes `calls.order_id`, so asking once per row would read
 * the calls table up to two hundred times.
 */
async function callLines(orderIds: string[]): Promise<Map<string, RecordOrder["items"]>> {
  const out = new Map<string, RecordOrder["items"]>();
  if (!orderIds.length) return out;
  const rows = await db
    .select({ orderId: calls.orderId, product: products.name, cans: interactionProductLines.quantity })
    .from(calls)
    .innerJoin(interactionProductLines, eq(interactionProductLines.interactionId, calls.id))
    .innerJoin(products, eq(products.id, interactionProductLines.productId))
    .where(inArray(calls.orderId, orderIds))
    .orderBy(products.name);
  for (const r of rows) out.set(r.orderId!, [...(out.get(r.orderId!) ?? []), { product: r.product, cans: r.cans }]);
  return out;
}

export async function customerRecordDetail(
  customerId: string,
  today: string,
): Promise<CustomerRecordDetail> {
  /* Only an order this customer is BILLED for: the form it opens bills them, so
     a shop's page never offers it on an order its distributor is billed for. */
  const canAddAnother = sql<boolean>`(orders.customer_id = ${customerId} and ${addAnotherOrderSql("orders")})`;

  const [
    billRows,
    receiptRows,
    orderRows,
    complaintRows,
    reminderRows,
    counts,
  ] = await Promise.all([
    db
      .select({
        id: bills.id,
        billNo: bills.billNo,
        billDate: bills.billDate,
        dueDate: bills.dueDate,
        amount: bills.amount,
        paid: bills.paidAmount,
        status: bills.status,
        position: bills.paymentPosition,
      })
      .from(bills)
      .where(eq(bills.customerId, customerId))
      .orderBy(desc(bills.billDate), desc(bills.billNo))
      .limit(LIMIT),

    db
      .select({
        id: paymentReceipts.id,
        receivedAt: paymentReceipts.receivedAt,
        instrumentDate: paymentReceipts.instrumentDate,
        amount: paymentReceipts.amount,
        mode: paymentReceipts.mode,
        reference: paymentReceipts.reference,
        status: paymentReceipts.status,
        source: paymentReceipts.source,
      })
      .from(paymentReceipts)
      .where(eq(paymentReceipts.customerId, customerId))
      .orderBy(desc(paymentReceipts.receivedAt))
      .limit(LIMIT),

    db
      .select({
        id: orders.id,
        orderNo: orders.orderNo,
        orderedAt: sql<string>`to_char(${orders.orderedAt} at time zone 'Asia/Kolkata', 'YYYY-MM-DD')`,
        amount: orders.totalAmount,
        status: orders.status,
        deliveredTo: sql<string | null>`(
          select c.name from customers c where c.id = orders.delivery_customer_id
        )`,
        billedTo: sql<string | null>`(
          select c.name from customers c where c.id = orders.customer_id and orders.customer_id <> ${customerId}
        )`,
        counts: sql<boolean>`${orderCountsSql("orders")}`,
        trackingPath: sql<string | null>`(
          select '/t/' || case when orders.customer_id = ${customerId} then k.token else coalesce(k.delivery_token, k.token) end
            from erp_order_tracking k
           where k.revoked_at is null
             and k.order_no = substring(orders.external_ref from '^ERP-([0-9]+)$')::int
           limit 1
        )`,
        /* The book's own lines where it has them, else the TO's, which carry any
           change made since. A plain TeleCRM order has neither — see
           `callLines` below. `numeric`, because the sheet writes part cans. */
        items: sql<RecordOrder["items"] | null>`coalesce(
          (select json_agg(json_build_object('product', l.value->>'product', 'cans', (l.value->>'quantity')::numeric))
             from jsonb_array_elements(orders.line_items) l),
          (select json_agg(json_build_object('product', p.name, 'cans', l.qty_cans) order by l.position)
             from erp_order_intakes i
             join erp_order_intake_lines l on l.intake_id = i.id
             join products p on p.id = l.sku_id
            where i.origin_order_id = orders.id))`,
        canAddAnother,
      })
      .from(orders)
      .where(or(eq(orders.customerId, customerId), eq(orders.deliveryCustomerId, customerId)))
      /* Eligible rows first, so the cap can never cut off an order somebody
         still has a button on; put back into date order below. */
      .orderBy(desc(canAddAnother), desc(orders.orderedAt))
      .limit(LIMIT),

    db
      .select({
        id: complaints.id,
        category: complaints.category,
        description: complaints.description,
        status: complaints.status,
        createdAt: sql<string>`to_char(${complaints.createdAt} at time zone 'Asia/Kolkata', 'YYYY-MM-DD')`,
      })
      .from(complaints)
      .where(eq(complaints.customerId, customerId))
      .orderBy(desc(complaints.createdAt))
      .limit(LIMIT),

    db
      .select({
        id: reminders.id,
        dueDate: reminders.dueDate,
        note: reminders.note,
        status: reminders.status,
        ownerName: sql<string | null>`(
          select name from users u where u.id = reminders.assigned_user_id
        )`,
      })
      .from(reminders)
      .where(eq(reminders.customerId, customerId))
      .orderBy(desc(reminders.dueDate))
      .limit(LIMIT),

        // The real totals, so a capped list can say what it is a slice of.
    db
      .select({
        bills: sql<number>`(select count(*)::int from bills where bills.customer_id = ${customerId})`,
        receipts: sql<number>`(select count(*)::int from payment_receipts r where r.customer_id = ${customerId})`,
        orders: sql<number>`(select count(*)::int from orders o where o.customer_id = ${customerId} or o.delivery_customer_id = ${customerId})`,
        complaints: sql<number>`(select count(*)::int from complaints c where c.customer_id = ${customerId})`,
        reminders: sql<number>`(select count(*)::int from reminders rm where rm.customer_id = ${customerId})`,
      })
      .from(customers)
      .where(eq(customers.id, customerId))
      .then((r) => r[0]),
  ]);

  const fromCalls = await callLines(orderRows.filter((o) => !o.items).map((o) => o.id));

  return {
    bills: billRows.map((b) => {
      const stated = b.position !== "unstated";
      const balance = Math.max(0, b.amount - b.paid);
      return {
        id: b.id,
        billNo: b.billNo,
        billDate: b.billDate,
        dueDate: b.dueDate,
        amount: b.amount,
        paid: b.paid,
        balance,
        status: b.status,
        stated,
        // Only a stated bill can be overdue. An unstated one is not a debt, so
        // counting days against it would invent an age for something nobody
        // has said is owed.
        daysOverdue:
          stated && balance > 0 && b.dueDate && b.dueDate < today
            ? Math.round(
                (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${b.dueDate}T00:00:00Z`)) /
                  86_400_000,
              )
            : null,
      };
    }),
    receipts: receiptRows,
    orders: orderRows
      .map((o) => ({ ...o, items: o.items ?? fromCalls.get(o.id) ?? [] }))
      .sort((a, b) => b.orderedAt.localeCompare(a.orderedAt)),
    complaints: complaintRows,
    reminders: reminderRows,
    counts: counts ?? {
      bills: 0,
      receipts: 0,
      orders: 0,
      complaints: 0,
      reminders: 0,
    },
  };
}

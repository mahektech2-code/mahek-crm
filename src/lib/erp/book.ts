import "server-only";
import { isThirdPartyShop } from "@/lib/services/third-party-activity";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { DEAD_SKIP_REASON, deadLeadIds, recordDeadSkips, type DeadSkip } from "@/lib/services/lead-dead-service";
import { db } from "@/db";
import { bills, customers, erpOrderHolds, erpOrders, orders, payments, type OrderLine as BookLine } from "@/db/schema";
import { APP_TIMEZONE } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import { recomputeBillStatuses, recomputeBuyingCycle, recomputeFollowUpState, recomputeOutstanding } from "@/lib/recompute";
import { convertIfNowQualified } from "@/lib/services/lead-conversion-service";
import { billFigures, orderType } from "./engines/sales";
import { roundedTotal } from "@/lib/bill-round";

/* ---------------------------------------------------------------------------
 * THE ERP'S ORDERS IN MAHEKONE'S ORDER BOOK.
 *
 * MahekOne already had an order book before the ERP existed — `orders` and
 * `bills`, filled from the Taken Order and Order Details sheets — and every
 * number the rest of the suite shows is read off it: targets, the Call Log's
 * reorder dates, outstanding, the buying cycle, the owner's KPIs. An ERP that
 * kept its orders to itself would be a second order book that none of those
 * could see, so once the ERP is where orders are taken (`erp.orders.live`),
 * every ERP order number is written here as ONE `orders` row and, once it is
 * dispatch-verified, ONE `bills` row.
 *
 * The ERP stays the author of the line-level work — lots, readiness, billing,
 * dispatch — and this is a PROJECTION of it, rewritten whole on every change
 * (`syncBookOrders`), so it can never drift into a second opinion. It keys on
 * `ERP-<order no>` and `ERPBILL-<order no>`, never on the sheet's `SHEET-` /
 * `SHEETPAY-` keys: the sheet projection would otherwise overwrite these rows
 * every thirty minutes.
 *
 * Off (the default), nothing here writes: the ERP runs on its own exactly as it
 * did, and orders keep coming from the sheet. The switch is the cut-over — see
 * its description in the registry.
 * ------------------------------------------------------------------------- */

export async function erpOrdersLive(): Promise<boolean> {
  return (await getConfig())["erp.orders.live"] === true;
}

export const bookOrderRef = (orderNo: number) => `ERP-${orderNo}`;
export const bookBillRef = (orderNo: number) => `ERPBILL-${orderNo}`;

/** Where a consignment's material stage puts the order (spec §12 stages). */
export function bookStatusForStage(stage: string | null): "dispatched" | "in_transit" | "delivered" {
  if (!stage) return "dispatched";
  if (stage === "Close - Received to Party") return "delivered";
  if (stage === "Dispatched" || stage.startsWith("Dispatch from")) return "dispatched";
  return "in_transit";
}

type LineRow = {
  id: string;
  orderNo: number;
  orderDate: string;
  billing: string;
  delivery: string;
  status: string;
  partyStatus: string | null;
  accountsCheck: string;
  accountsCheckedById: string | null;
  accountsCheckedAt: Date | string | null;
  qtyCans: number;
  ratePaise: number | null;
  discountBp: number | null;
  transportCostPaise: number;
  tallyBillNo: string | null;
  bookBillDate: string | null;
  dispatchOn: string | null;
  createdById: string | null;
  sku: string;
  litresPerCan: number;
  boxType: string | null;
  gstBp: number | null;
  verification: string | null;
  dispatchDate: string | null;
  stage: string | null;
};

/** The whole-order status an order number's lines add up to. */
export function bookStatus(
  lines: { status: string; partyStatus: string | null; verification: string | null; accountsCheck?: string | null }[],
  stage: string | null,
  decided: { approvedAt: Date | null; status: string } | null,
): "pending_approval" | "confirmed" | "dispatched" | "in_transit" | "delivered" | "cancelled" | "declined" {
  /* Accounts said no. Nothing the godown does afterwards turns that into a sale. */
  if (decided?.status === "declined") return "declined";
  const live = lines.filter((l) => l.status !== "Cancel");
  if (!live.length) return "cancelled";
  /* A pending party, or an order the Order Hub made that Accounts have not
     approved yet (held included: a hold is not a decision), waits in their queue. */
  if (live.some((l) => l.partyStatus === "Pending" || l.accountsCheck === "Pending" || l.accountsCheck === "Hold") && !decided?.approvedAt) return "pending_approval";
  if (live.every((l) => l.verification === "Verified")) return bookStatusForStage(stage);
  return "confirmed";
}

async function linesOf(orderNos: number[]): Promise<LineRow[]> {
  const rows = (await db.execute(sql`
    select o.id, o.order_no as "orderNo", o.order_date::text as "orderDate",
           o.billing_customer_id as billing, o.delivery_customer_id as delivery,
           o.status, o.party_status as "partyStatus", o.accounts_check as "accountsCheck", o.accounts_checked_by_id as "accountsCheckedById",
           o.accounts_checked_at as "accountsCheckedAt", o.qty_cans as "qtyCans",
           o.rate_paise as "ratePaise", o.discount_bp as "discountBp",
           o.transport_cost_paise as "transportCostPaise", o.tally_bill_no as "tallyBillNo", o.book_bill_date::text as "bookBillDate",
           o.dispatch_on::text as "dispatchOn", o.created_by_id as "createdById",
           p.name as sku,
           coalesce(p.millilitres_per_can, fg.millilitres)::float8 / 1000 as "litresPerCan",
           pk.box_type as "boxType",
           d.gst_bp as "gstBp", d.verification, d.dispatch_date::text as "dispatchDate",
           t.material_stage as stage
      from erp_orders o
      join products p on p.id = o.sku_id
      left join finished_goods fg on fg.id = p.finished_good_id
      left join erp_product_packing pk on pk.product_id = p.id
      left join erp_order_details d on d.order_id = o.id
      /* The consignment this line left on; a line on none (or from before 0279) reads its order's newest. */
      left join lateral (
        select t.material_stage from erp_transports t
         where t.id = d.transport_id or (d.transport_id is null and t.order_no = o.order_no)
         order by (t.id = d.transport_id) desc nulls last, t.created_at desc
         limit 1
      ) t on true
     where o.order_no in ${orderNos}
       /* A line copied in from the Taken Order tab is already in the book as the
          sheet's own SHEET- order; writing it again would count it twice. */
       and o.source = 'erp'
     order by o.order_no, o.created_at
  `)) as unknown as LineRow[];
  /* db.execute hands numbers back as text where Postgres says bigint. */
  return rows.map((r) => ({
    ...r,
    orderNo: Number(r.orderNo),
    qtyCans: Number(r.qtyCans),
    ratePaise: r.ratePaise == null ? null : Number(r.ratePaise),
    discountBp: r.discountBp == null ? null : Number(r.discountBp),
    transportCostPaise: Number(r.transportCostPaise ?? 0),
    litresPerCan: Number(r.litresPerCan ?? 0),
    gstBp: r.gstBp == null ? null : Number(r.gstBp),
  }));
}

/** A line's value in the book: the billed figure with GST, and the figure before it. */
function lineValue(l: LineRow) {
  const f = billFigures({
    type: orderType(l.boxType),
    qtyCans: l.qtyCans,
    litresPerCan: l.litresPerCan,
    ratePaise: l.ratePaise,
    discountBp: l.discountBp,
    transportCostPaise: l.transportCostPaise,
    gstBp: l.gstBp ?? 1800,
  });
  return { gross: f.finalPaise ?? 0, net: f.amountPaise == null ? 0 : f.amountPaise - (f.discountedPaise ?? 0) };
}

/**
 * A bill number nobody else holds. `bills.bill_no` is unique across the table,
 * and a Tally number can already be on a bill the sheet wrote — so it falls
 * back to `<tally>/ERP<n>`, then `ERP-<n>`, exactly the chain the sheet uses.
 */
async function freeBillNo(tally: string | null, orderNo: number, mine: string | null): Promise<string> {
  for (const candidate of [tally, tally ? `${tally}/ERP${orderNo}` : null, `ERP-${orderNo}`]) {
    if (!candidate) continue;
    const [held] = await db
      .select({ id: bills.id })
      .from(bills)
      .where(mine ? and(eq(bills.billNo, candidate), ne(bills.id, mine)) : eq(bills.billNo, candidate))
      .limit(1);
    if (!held) return candidate;
  }
  return `ERP-${orderNo}-${randomUUID().slice(0, 4)}`;
}

/** Thrown by `syncOne` BEFORE it writes anything, so a skipped order leaves no half of itself behind. */
class DeadLeadSkip extends Error {
  constructor(public readonly customerId: string) {
    super(DEAD_SKIP_REASON);
  }
}

/**
 * Whether any payment line points at this bill, whatever its receipt's status.
 *
 * `bills.paid_amount` counts CONFIRMED money only, so asking it alone let a
 * bill with a reported (or held) payment against it be deleted — and
 * `payments.bill_id` cascades, so the reported lines went with it and the
 * receipt, once confirmed, reduced nothing. A bill somebody has reported money
 * against stays in the book, as a paid one always has; when the order is
 * verified again it is the same bill (`ERPBILL-<order no>`) that comes back.
 */
async function billHasPaymentLines(billId: string): Promise<boolean> {
  const [line] = await db.select({ id: payments.id }).from(payments).where(eq(payments.billId, billId)).limit(1);
  return !!line;
}

async function syncOne(orderNo: number, lines: LineRow[], dead: Set<string>): Promise<string[]> {
  const ref = bookOrderRef(orderNo);
  /* An order billed to a permanently Dead lead is not written to the book: the
     database refuses it. Asked up front, before the first write, so nothing of
     this order is half done. */
  if (lines.length && dead.has(lines[0].billing)) throw new DeadLeadSkip(lines[0].billing);
  const [existing] = await db
    .select({ id: orders.id, status: orders.status, approvedAt: orders.approvedAt, customerId: orders.customerId })
    .from(orders)
    .where(eq(orders.externalRef, ref));
  const [bill] = await db
    .select({ id: bills.id, paid: bills.paidAmount, customerId: bills.customerId })
    .from(bills)
    .where(eq(bills.externalRef, bookBillRef(orderNo)));

  /* Every line gone: the order is kept as cancelled — it was on somebody's
     list — and a bill no money was ever reported against goes with the lines
     that made it. */
  if (!lines.length) {
    if (existing && existing.status !== "cancelled") await db.update(orders).set({ status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() }).where(eq(orders.id, existing.id));
    if (bill && !Number(bill.paid) && !(await billHasPaymentLines(bill.id))) await db.delete(bills).where(eq(bills.id, bill.id));
    return [existing?.customerId, bill?.customerId].filter((x): x is string => !!x);
  }

  const head = lines[0];
  /* A third-party shop is not billed by Mahek: nothing NEW goes into the book
     for it. What was already raised is still kept in step, so it can be
     collected. */
  const [mark] = await db.select({ thirdParty: customers.thirdParty }).from(customers).where(eq(customers.id, head.billing));
  const notBilled = isThirdPartyShop({ thirdParty: mark?.thirdParty });
  if (notBilled && !existing) return [head.billing, head.delivery, bill?.customerId].filter((x): x is string => !!x);
  const live = lines.filter((l) => l.status !== "Cancel");
  const status = bookStatus(lines, head.stage, existing ?? null);
  const items: BookLine[] = live.map((l) => {
    const v = lineValue(l);
    return { product: l.sku, quantity: l.qtyCans, unitPrice: l.ratePaise ?? 0, amount: v.gross, netAmount: v.net };
  });
  const planned = live.map((l) => l.dispatchOn).filter((d): d is string => !!d).sort();
  const [party] = await db.select({ creditDays: customers.creditDays }).from(customers).where(eq(customers.id, head.billing));
  const values = {
    customerId: head.billing,
    deliveryCustomerId: head.delivery !== head.billing ? head.delivery : null,
    userId: head.createdById,
    source: "erp" as const,
    externalRef: ref,
    orderNo: ref,
    orderedAt: sql`(${head.orderDate}::date + time '10:00') at time zone ${APP_TIMEZONE}`,
    /* The order is worth what its bill will say: a round figure (`lib/bill-round.ts`). Its lines keep their exact amounts. */
    totalAmount: roundedTotal(items.reduce((n, i) => n + i.amount, 0)),
    netAmountPaise: items.reduce((n, i) => n + (i.netAmount ?? 0), 0),
    lineItems: items,
    creditDays: party?.creditDays ?? null,
    expectedDispatch: planned[0] ?? null,
    status,
    cancelledAt: status === "cancelled" ? new Date() : null,
    updatedAt: new Date(),
  };
  /* ACCOUNTS' APPROVAL TRAVELS WITH THE ORDER. An order punched in the ERP has
     no call or handset order behind it to carry the mark, so it is read off the
     lines: every live one approved by a named person. Without it the order had
     its SON and the lead stayed a lead. */
  const approvedLine =
    status !== "pending_approval" && status !== "cancelled" && status !== "declined" && !existing?.approvedAt &&
    live.every((l) => l.accountsCheck === "Approved" && l.accountsCheckedById)
      ? live[0]
      : undefined;
  if (approvedLine) {
    Object.assign(values, {
      approvedById: approvedLine.accountsCheckedById,
      approvedAt: approvedLine.accountsCheckedAt ? new Date(approvedLine.accountsCheckedAt) : new Date(),
    });
  }

  let orderId = existing?.id;
  if (existing) await db.update(orders).set(values).where(eq(orders.id, existing.id));
  else {
    orderId = `ord_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await db.insert(orders).values({ id: orderId, ...values, createdById: head.createdById });
  }

  /* THE BILL, once a line has left. A bill is a real invoice the business
     raised, so it is `stated` — owed until money is recorded against it, and on
     the collections list like any other — unlike a sheet bill, which nobody
     has vouched for either way. */
  const sent = live.filter((l) => l.verification === "Verified");
  if (sent.length && (bill || !notBilled)) {
    const billNo = await freeBillNo(sent[0].tallyBillNo, orderNo, bill?.id ?? null);
    /* The day the goods left, unless an administrator corrected the bill's date (0475). */
    const billDate = sent.find((l) => l.bookBillDate)?.bookBillDate ?? sent.map((l) => l.dispatchDate ?? l.orderDate).sort()[0];
    const amount = roundedTotal(sent.reduce((n, l) => n + lineValue(l).gross, 0));
    if (bill) await db.update(bills).set({ customerId: head.billing, billNo, orderId, billDate, amount, updatedAt: new Date() }).where(eq(bills.id, bill.id));
    else
      await db.insert(bills).values({
        id: `bil_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        customerId: head.billing,
        billNo,
        orderId,
        billDate,
        amount,
        paymentPosition: "stated",
        externalRef: bookBillRef(orderNo),
      });
  } else if (bill && !Number(bill.paid) && !(await billHasPaymentLines(bill.id))) {
    await db.delete(bills).where(eq(bills.id, bill.id));
  }

  /*
   * AND IT MAY BE THE INVOICE THAT MAKES THEM A CUSTOMER — the rule every other
   * path asks (`lead-conversion-service.ts`: the CRM's save, the handset's order,
   * Accounts' approval, the sheet projection). The bill is written just above,
   * so this is where an ERP order becomes invoiced. A party created at the order desk (ERP → Customers writes a lead) stayed a
   * lead through every order it ever placed: prospected by the Call Log,
   * credited to its owner rather than a salesperson, and missing from every
   * conversion figure. The rule is `meetsConversionRule` (invoiced orders); a
   * cancelled or declined order is not one, so it is not asked.
   *
   * Asked after the book is written, so the recomputes that follow already
   * read the new `kind`. A failure is swallowed for the reason Accounts'
   * approval swallows it: the order stands either way, and the next order asks
   * again.
   */
  if (orderId && status !== "cancelled" && status !== "declined") {
    try {
      await convertIfNowQualified(db, head.billing, head.orderDate, head.createdById, "erp_order");
    } catch {
      /* A promotion that did not happen shows on the customer record and on the next order. */
    }
  }
  return [head.billing, head.delivery, existing?.customerId, bill?.customerId].filter((x): x is string => !!x);
}

/**
 * Rewrites the book's copy of these ERP order numbers, whole, and rebuilds the
 * caches that read it for every customer they touched. Called after every
 * write that can change an order's lines, status, value or dispatch.
 */
export async function syncBookOrders(orderNos: number[]): Promise<void> {
  if (!orderNos.length) return;
  /* Every ERP order write calls this, so it is also where the customer's
     tracking catches up — before the live switch, because tracking does not
     depend on the ERP being the order book. It can never fail the write. */
  await (await import("./order-tracking")).syncOrderTracking(orderNos);
  if (!(await erpOrdersLive())) return;
  const unique = [...new Set(orderNos)];
  const all = await linesOf(unique);
  const touched = new Set<string>();
  const dead = await deadLeadIds();
  const skips: DeadSkip[] = [];
  for (const n of unique) {
    try {
      for (const c of await syncOne(n, all.filter((l) => l.orderNo === n), dead)) touched.add(c);
    } catch (e) {
      /* ONE DEAD LEAD DOES NOT STOP THE REST. Skipped, named, and every other
         order in this call is still written. */
      if (!(e instanceof DeadLeadSkip)) throw e;
      skips.push({ customerId: e.customerId, what: `ERP order ${n}` });
    }
  }
  await recordDeadSkips("erp.book", skips);
  /* A bill's amount may have moved under money already confirmed against it:
     a paid bill whose order grew is part-paid now, and one that shrank below
     what was paid is paid. Status follows the amounts, so it is rebuilt here
     rather than left saying what the old amount meant. */
  if (touched.size) await recomputeBillStatuses();
  for (const c of touched) {
    await recomputeBuyingCycle(c);
    await recomputeOutstanding(c);
    await recomputeFollowUpState(c);
  }
}

/** The order numbers behind a set of ERP order-line ids. */
export async function orderNosOf(lineIds: string[]): Promise<number[]> {
  if (!lineIds.length) return [];
  const rows = await db.select({ n: erpOrders.orderNo }).from(erpOrders).where(inArray(erpOrders.id, lineIds));
  return [...new Set(rows.map((r) => Number(r.n)))];
}

/** Rebuilds every ERP order in the book — the job to run the day the switch is turned on. */
export async function syncAllBookOrders(): Promise<number> {
  if (!(await erpOrdersLive())) return 0;
  const rows = (await db.execute(sql`select distinct order_no as n from erp_orders where source = 'erp'`)) as unknown as { n: number }[];
  const nos = rows.map((r) => Number(r.n));
  for (let i = 0; i < nos.length; i += 200) await syncBookOrders(nos.slice(i, i + 200));
  return nos.length;
}

/**
 * ACCOUNTS DECIDED AN ERP ORDER. The Pending-customer check was the ERP's own
 * "Approved By Admin" in Mahek Plus; with the ERP live it is the ordinary
 * Accounts approval, and the ERP lines learn the answer here: approved, and
 * they can be billed; declined, and they are cancelled with the reason, so
 * the godown does not allocate stock to a sale that will never happen.
 */
export async function afterBookDecision(orderId: string): Promise<void> {
  const [o] = await db
    .select({ ref: orders.externalRef, source: orders.source, status: orders.status, reason: orders.declineReason, approvedById: orders.approvedById })
    .from(orders)
    .where(eq(orders.id, orderId));
  if (!o || o.source !== "erp" || !o.ref?.startsWith("ERP-")) return;
  const orderNo = Number(o.ref.slice(4));
  if (!Number.isInteger(orderNo)) return;
  const decidedBy = o.approvedById ?? null;
  const waiting = or(eq(erpOrders.partyStatus, "Pending"), inArray(erpOrders.accountsCheck, ["Pending", "Hold"]));
  if (o.status === "declined") {
    await db
      .update(erpOrders)
      .set({
        partyStatus: sql`case when ${erpOrders.partyStatus} = 'Pending' then 'Declined' else ${erpOrders.partyStatus} end`,
        accountsCheck: sql`case when ${erpOrders.accountsCheck} in ('Pending', 'Hold') then 'Declined' else ${erpOrders.accountsCheck} end`,
        accountsCheckedById: decidedBy,
        accountsCheckedAt: new Date(),
        status: "Cancel",
        remark: sql`trim(both ' ' from coalesce(${erpOrders.remark}, '') || ' · Declined by Accounts: ' || ${o.reason ?? ""})`,
        updatedAt: new Date(),
      })
      .where(and(eq(erpOrders.orderNo, orderNo), waiting));
  } else {
    await db
      .update(erpOrders)
      .set({
        partyStatus: sql`case when ${erpOrders.partyStatus} = 'Pending' then 'Approved By Admin' else ${erpOrders.partyStatus} end`,
        accountsCheck: sql`case when ${erpOrders.accountsCheck} in ('Pending', 'Hold') then 'Approved' else ${erpOrders.accountsCheck} end`,
        accountsCheckedById: decidedBy,
        accountsCheckedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(erpOrders.orderNo, orderNo), waiting));
  }
  /* An accounts hold ends with the decision, in the history. */
  await db
    .update(erpOrderHolds)
    .set({ resolvedAt: new Date(), resolvedById: decidedBy, resolutionText: o.status === "declined" ? "Declined by Accounts." : "Approved by Accounts." })
    .where(and(eq(erpOrderHolds.orderNo, orderNo), eq(erpOrderHolds.department, "accounts"), isNull(erpOrderHolds.resolvedAt)));
  /* An approved party may be what confirms the order to its customer. */
  await (await import("./order-tracking")).syncOrderTracking([orderNo]);
}

/**
 * WHO THE CALL LOG HOLDS BACK, from the ERP's own open orders.
 *
 * With the ERP live the Taken Order sheet is no longer where an order lands
 * first, so the hold the sheet used to drive has to come from here: a customer
 * is held while any ERP order line billed to them is still open — not
 * cancelled and not yet dispatch-verified — and released when the last one
 * leaves. A full reconcile, like the sheet's: every customer is written, so a
 * hold can only ever say what the ERP currently says.
 */
export async function recomputeErpOrderHolds(): Promise<{ held: number; newlyHeld: number; released: number; unmatched: number }> {
  const rows = (await db.execute(sql`
    with open as (
      select distinct o.billing_customer_id as id
        from erp_orders o
        left join erp_order_details d on d.order_id = o.id
       where o.status <> 'Cancel'
         and coalesce(d.verification, '') <> 'Verified'
      /* A TO still waiting for its checks is an order the customer gave too. */
      union
      select i.billing_customer_id from erp_order_intakes i where i.status in ('open', 'correction', 'hold')
    ),
    changed as (
      update customers c
         set active_in_order_system = (c.id in (select id from open))
       where c.active_in_order_system is distinct from (c.id in (select id from open))
      returning c.active_in_order_system as now
    )
    select (select count(*) from open)::int as held,
           (select count(*) from changed where now)::int as "newlyHeld",
           (select count(*) from changed where not now)::int as released
  `)) as unknown as { held: number; newlyHeld: number; released: number }[];
  const r = rows[0] ?? { held: 0, newlyHeld: 0, released: 0 };
  return { held: Number(r.held), newlyHeld: Number(r.newlyHeld), released: Number(r.released), unmatched: 0 };
}

/**
 * A TeleCRM or Salesman App order is its TO until the order number exists, so
 * an edit made to the TO in the Order Hub is written back onto the `orders`
 * row the Call Log, the handset and the customer record read — the same
 * figures `syncOne` will write once the book adopts it. Only while that row is
 * still the TO's (not yet adopted, not decided).
 */
export async function syncOriginOrderFromIntake(intakeId: string): Promise<void> {
  const rows = (await db.execute(sql`
    select i.origin_order_id as "orderId", i.billing_customer_id as billing, i.delivery_customer_id as delivery,
           l.qty_cans as "qtyCans", l.rate_paise as "ratePaise", l.discount_bp as "discountBp",
           p.id as "productId", p.name as sku,
           coalesce(p.millilitres_per_can, fg.millilitres)::float8 / 1000 as "litresPerCan",
           pk.box_type as "boxType"
      from erp_order_intakes i
      join erp_order_intake_lines l on l.intake_id = i.id
      join products p on p.id = l.sku_id
      left join finished_goods fg on fg.id = p.finished_good_id
      left join erp_product_packing pk on pk.product_id = p.id
     where i.id = ${intakeId} and i.origin_order_id is not null
     order by l.position`)) as unknown as {
    orderId: string;
    billing: string;
    delivery: string | null;
    qtyCans: number;
    ratePaise: number | null;
    discountBp: number | null;
    productId: string;
    sku: string;
    litresPerCan: number | null;
    boxType: string | null;
  }[];
  if (!rows.length) return;
  const items = rows.map((r) => {
    const f = billFigures({
      type: orderType(r.boxType),
      qtyCans: Number(r.qtyCans),
      litresPerCan: Number(r.litresPerCan ?? 0),
      ratePaise: r.ratePaise == null ? null : Number(r.ratePaise),
      discountBp: r.discountBp == null ? null : Number(r.discountBp),
      transportCostPaise: 0,
      gstBp: 1800,
    });
    return {
      product: r.sku,
      productId: r.productId,
      quantity: Number(r.qtyCans),
      unitPrice: r.ratePaise == null ? 0 : Number(r.ratePaise),
      amount: f.finalPaise ?? 0,
      netAmount: f.amountPaise == null ? 0 : f.amountPaise - (f.discountedPaise ?? 0),
    };
  });
  const head = rows[0];
  await db
    .update(orders)
    .set({
      customerId: head.billing,
      deliveryCustomerId: head.delivery && head.delivery !== head.billing ? head.delivery : null,
      lineItems: items,
      totalAmount: roundedTotal(items.reduce((n, i) => n + i.amount, 0)),
      netAmountPaise: items.reduce((n, i) => n + i.netAmount, 0),
      updatedAt: new Date(),
    })
    .where(and(eq(orders.id, head.orderId), isNull(orders.externalRef), inArray(orders.status, ["pending_approval", "captured"])));
}

import "server-only";
import { randomUUID } from "node:crypto";
import { billedInMonthSql, orderCountsSql } from "./order-status";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  bills,
  calls,
  customers,
  followUpStates,
  inactiveWatchItems,
  monthlyTargets,
  orders,
  paymentReceipts,
  payments,
  salesTargetCategories,
  salesTargets,
  sheetTakenOrderRows,
  waMessages,
  employeeReporting,
} from "@/db/schema";
import { getConfig } from "./config/store";
import { personDirectory } from "./services/person-identity-service";
import type { Config } from "./config/registry";
import { buyingCycle, typicalOrderValue } from "./engines/buying-cycle";
import { buyingPredictability, type BuyingPredictability, type PredictabilityResult } from "./engines/buying-predictability";
import { invoicedOrderInstants, invoicedOrderInstantsByCustomer, lastInvoicedOrderDates } from "./services/invoiced-orders";
import {
  escalationStage,
  effectiveDueDate,
  isSlowPayer,
  type EscalationBill,
} from "./engines/escalation";
import { billCreditDaysSql } from "./bill-terms";
import { resolveCustomerStatus, reorderFor } from "./engines/customer-status";
import { resolveTarget } from "./engines/targets";
import {
  APP_TIMEZONE,
  businessDate,
  calendarDate,
  monthKey,
  addMonths,
  type BusinessDate,
} from "./business-date";
import { CANCELLED_STATUS } from "./taken-order-parse";

/* ---------------------------------------------------------------------------
 * Recompute paths for every cached derived value.
 *
 * Nothing here is a source of truth. If the queue is wrong, or a cycle looks
 * absurd, the fix is to re-run one of these — never to edit a stored row.
 * Every function is idempotent and safe to re-run.
 * ------------------------------------------------------------------------- */

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

export async function today(): Promise<BusinessDate> {
  const config = await getConfig();
  return businessDate(new Date(), {
    timezone: config["workingDay.timezone"],
    dayBoundaryHour: config["workingDay.dayBoundaryHour"],
    workingDays: config["workingDay.workingDays"],
  });
}

/* -------------------------------------------------------------- E1 cycles */

/** Recomputed nightly for everyone, and immediately when an order arrives. */
export async function recomputeBuyingCycle(customerId: string): Promise<void> {
  const config = await getConfig();

  const rows = await db
    .select({ orderedAt: orders.orderedAt, totalAmount: orders.totalAmount })
    .from(orders)
    .where(and(eq(orders.customerId, customerId), orderCountsSql("orders")))
    .orderBy(asc(orders.orderedAt));

  await writeCycle(customerId, rows, config, await lastPlaced(customerId));
  // The status is read off the date just written. Left to the nightly, an
  // order through the ERP, an approval or the sheet kept the customer badged
  // Inactive for as long as the nightly took to run — FB-8, an order on the
  // 3rd and still "Inactive" on the 9th.
  await recomputeInactivity(customerId);
}


/**
 * When they last PLACED an order, approved or not — billed OR delivered.
 *
 * Separate from the cycle on purpose. The cycle is a fact about purchases and
 * must ignore anything accounts have not accepted; this is the signal that
 * stops the calling queue chasing somebody who ordered this morning, and it
 * would be wrong to make a telecaller ring them because approval is slow. A
 * declined order drops out of both.
 *
 * The TAKEN ORDER tab counts too, and it has to. That tab is where an order
 * lands first — typed as the customer gives it, hours or days before it is
 * dispatched, billed, or written to Order Details and projected into `orders`.
 * Two things were supposed to cover a customer between ordering and being
 * chased again: `activeInOrderSystem` holds them while any line is still open,
 * and this date keeps them quiet afterwards. The hold released on dispatch and
 * handed over to a date that knew nothing about the order, so the customer
 * went back on the list days after their material shipped — asked to order the
 * thing they had just received. GMP Technical Solutions ordered on 7 August
 * and the Call Log had them "overdue by 6 days".
 *
 * Cancelled lines are excluded. A cancelled row is the one status that
 * releases the hold on its own, precisely because the customer behind it has
 * not ordered anything — counting it here would mute exactly the person who
 * should be rung.
 *
 * Written once and rendered for both the per-customer path and the nightly
 * one, because the comment on the bulk query already says what happens when
 * they drift: a queue that changes its mind overnight. It takes the outer
 * table's alias as a string, since the two callers spell it differently and a
 * bare `id` inside a correlated subquery silently binds to the INNER table —
 * the mistake §11 has a test for.
 *
 * DELIVERY COUNTS AS CONTACT, and only as contact. A shop receiving goods on
 * its distributor's bill has been served, so chasing it to order is a call
 * that annoys somebody who is already stocked — that is what this stops. What
 * it deliberately does NOT do is make the delivery a sale: the buying cycle,
 * the average order value, EOD figures, targets, outstanding and the product
 * history are all read from `orders.customer_id` elsewhere and stay with
 * whoever was invoiced. The shop's own cycle is still built from what the shop
 * itself bought, which on a purely third-party account is nothing — so it
 * reads as a prospect, which is what it is to us.
 */
const placedDateSql = (alias: string) => sql`
  greatest(
    (select max((o.ordered_at at time zone ${APP_TIMEZONE}))::date::text
       from orders o
      where (o.customer_id = ${sql.raw(alias)}.id
             or o.delivery_customer_id = ${sql.raw(alias)}.id)
        -- Goods on the road or delivered were still ORDERED on that date. Leaving
        -- in_transit and delivered out made an order stop counting the moment
        -- somebody recorded that it had moved, and the customer's last order
        -- date stepped backwards.
        and o.status in ('captured', 'pending_approval', 'confirmed', 'dispatched', 'in_transit', 'delivered')),
    (select max(t.order_date)::text
       from sheet_taken_order_rows t
      where t.matched_customer_id = ${sql.raw(alias)}.id
        and t.status = 'present'
        and lower(coalesce(t.office_status, '')) <> ${CANCELLED_STATUS})
  )`;

async function lastPlaced(customerId: string): Promise<string | null> {
  const rows = await db.execute<{ d: string | null }>(sql`
    select ${placedDateSql("customers")} as d
    from customers
    where customers.id = ${customerId}
  `);
  return rows[0]?.d ?? null;
}

/** Shared by the single-customer and whole-book paths so they cannot drift. */
type CycleValues = {
  days: number;
  isDefault: boolean;
  confidence: number | null;
  lastOrder: string | null;
  avg: number;
  typical: number;
  /** Buying predictability, from INVOICED orders only; null label = not enough history. */
  predictability: PredictabilityResult;
};

/** What one customer's cycle columns should read — worked out, not written. */
function cycleValues(
  rows: Array<{ orderedAt: Date; totalAmount: number }>,
  config: Config,
  placedOn: string | null,
  invoicedInstants: Date[] = [],
): CycleValues {
  // In Asia/Kolkata, never UTC. These dates become the INTERVALS the cycle is
  // the median of, so an order placed at 2am read as the previous day shortens
  // one gap and lengthens its neighbour — and the cycle decides when the whole
  // book is called. The SQL beside this already names the zone; this did not.
  const dates = rows.map((r) => calendarDate(r.orderedAt));
  const cycle = buyingCycle(dates, config);
  const avg = rows.length
    ? Math.round(rows.reduce((sum, r) => sum + r.totalAmount, 0) / rows.length)
    : 0;
  /*
   * WHAT A CALL TO THIS CUSTOMER IS WORTH, written here because the rows are
   * already in hand.
   *
   * This was a correlated `percentile_cont(0.5)` inside the queue's candidate
   * scan, run once per customer in scope on every Call Log and dashboard load
   * — the largest single component of the most expensive statement in the app.
   * Every input it needs is in `rows`, which this function already has for the
   * cycle and the average, so caching it costs one more assignment and no
   * extra read.
   *
   * It follows the cycle's own cadence deliberately: both are rebuilt by this
   * function, per customer when an order is captured or decided, and over the
   * whole book nightly. A median over a year does not move on one order, so a
   * figure that is a few hours old is the same figure.
   */
  const typical = typicalOrderValue(
    rows,
    config["queue.orderValueLookbackDays"],
    new Date(),
  );

  // The latest order PLACED, which may be newer than the latest approved.
  const lastOrder = placedOn ?? dates.at(-1) ?? null;

  const predictability = buyingPredictability(invoicedInstants.map((d) => calendarDate(d)), config);

  return { days: cycle.days, isDefault: cycle.isDefault, confidence: cycle.confidence, lastOrder, avg, typical, predictability };
}

async function writeCycle(
  customerId: string,
  rows: Array<{ orderedAt: Date; totalAmount: number }>,
  config: Config,
  placedOn: string | null,
): Promise<number> {
  /* Only a Direct customer has a predictability label: never a lead, never a
     third-party shop. */
  const [mark] = await db.select({ thirdParty: customers.thirdParty, kind: customers.kind }).from(customers).where(eq(customers.id, customerId));
  const direct = !!mark && mark.kind === "customer" && !mark.thirdParty;
  const v = cycleValues(rows, config, placedOn, direct ? await invoicedOrderInstants(db, customerId) : []);

  /*
   * A THIRD-PARTY SHOP HAS NO BUYING CYCLE: its cycle columns are never
   * written, whatever it has been billed in the past - every reader ignores
   * what is stored. The last date they were served still moves, because a
   * delivery is contact.
   */
  if (mark?.thirdParty) {
    const moved = await db
      .update(customers)
      .set({ lastOrderDate: v.lastOrder, updatedAt: new Date() })
      .where(and(eq(customers.id, customerId), sql`"customers"."last_order_date" is distinct from ${v.lastOrder}::date`));
    return (moved as unknown as { count?: number }).count ?? 0;
  }

  /*
   * A WRITE THAT CHANGES NOTHING IS STILL A WRITE, and this one ran over the
   * whole book every thirty minutes.
   *
   * `recomputeAllBuyingCycles` writes the same values over the whole book on
   * every sheet projection (in batches, with this same gate), and a median over a year of orders does not move between two
   * passes an hour apart — so on a book of 5,925 customers roughly 5,925 rows
   * were rewritten per cycle with identical contents. Postgres has no in-place
   * update: every one of those wrote a new tuple, a WAL record and a dirty
   * page, which on a 961 MB droplet is what evicts the page cache and drives
   * the box into continuous swap.
   *
   * The gate is the PROJECTED VALUES against the STORED ones, never the hash
   * of whatever the cycle was derived from. The inputs here are the order
   * rows, the configuration and today's date, and a rule that read only the
   * first would silently stop rewriting the book the day somebody changed
   * `queue.orderValueLookbackDays` — a projection that skips work it needed to
   * do is the worst failure available, because nothing anywhere looks wrong.
   * Comparing the outputs is correct whatever they were derived from.
   *
   * `is distinct from` rather than `<>`: `cycle_confidence` and
   * `last_order_date` are both nullable, and `null <> null` is null, which is
   * not true — a `<>` chain would answer "not different" for every row
   * carrying a null and skip exactly the rows that most need writing. The
   * parameters are cast because an untyped parameter beside a date or a bigint
   * is resolved by Postgres rather than by us, which this codebase has already
   * paid for twice in the MBOS delta.
   *
   * `updated_at` is deliberately NOT in the comparison and moves only when
   * something else did. It is what the MBOS pull delta cursors on, so a column
   * that advanced on every projection meant every handset re-pulled its entire
   * book on every pull, against a 2,000-row cap.
   */
  const result = await db
    .update(customers)
    .set({
      cycleDays: v.days,
      cycleIsDefault: v.isDefault,
      cycleConfidence: v.confidence,
      cyclePredictability: v.predictability.label,
      cycleVariationPct: v.predictability.variationPct,
      lastOrderDate: v.lastOrder,
      avgOrderValue: v.avg,
      typicalOrderPaise: v.typical,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(customers.id, customerId),
        sql`(
          "customers"."cycle_days" is distinct from ${v.days}::int
          or "customers"."cycle_is_default" is distinct from ${v.isDefault}::boolean
          or "customers"."cycle_confidence" is distinct from ${v.confidence}::int
          or "customers"."cycle_predictability" is distinct from ${v.predictability.label}::text
          or "customers"."cycle_variation_pct" is distinct from ${v.predictability.variationPct}::int
          or "customers"."last_order_date" is distinct from ${v.lastOrder}::date
          or "customers"."avg_order_value" is distinct from ${v.avg}::bigint
          or "customers"."typical_order_paise" is distinct from ${v.typical}::bigint
        )`,
      ),
    );
  return (result as unknown as { count?: number }).count ?? 0;
}

/**
 * The nightly path. One pass over the order book rather than two queries per
 * customer — at a few thousand customers the difference is minutes.
 */
export async function recomputeAllBuyingCycles(): Promise<number> {
  const config = await getConfig();

  const all = await db
    .select({
      customerId: orders.customerId,
      orderedAt: orders.orderedAt,
      totalAmount: orders.totalAmount,
    })
    .from(orders)
    .where(orderCountsSql("orders"))
    .orderBy(asc(orders.orderedAt));

  const byCustomer = new Map<string, Array<{ orderedAt: Date; totalAmount: number }>>();
  for (const o of all) {
    const list = byCustomer.get(o.customerId);
    if (list) list.push(o);
    else byCustomer.set(o.customerId, [o]);
  }

  // Customers with no orders still need their cycle written — that is how a
  // brand-new customer gets the configured default.
  //
  // One pass for the placed dates too, rather than a query per customer, and
  // the same union `lastPlaced` takes: an order the Taken Order tab has and
  // `orders` has not yet is still an order the customer placed. Kept in step
  // with `lastPlaced` deliberately — the nightly pass and the per-customer one
  // disagreeing about when somebody last ordered is a queue that changes its
  // mind overnight.
  const placed = await db.execute<{ customer_id: string; d: string | null }>(sql`
    select c.id as customer_id, ${placedDateSql("c")} as d
      from customers c
  `);
  const placedBy = new Map(placed.map((r) => [r.customer_id, r.d]));

  const ids = await db.select({ id: customers.id }).from(customers);
  /* Predictability is read from INVOICED orders, Direct customers only. */
  const invoicedBy = await invoicedOrderInstantsByCustomer(db, config["buyingPredictability.minOrders"]);
  // The count is customers whose cycle actually MOVED, not customers visited.
  // Every one of these is a real tuple, and on a projection that runs every
  // thirty minutes the difference between the two numbers is the whole point:
  // the book is visited in full and is expected to be written almost never.
  /*
   * A THOUSAND CUSTOMERS A STATEMENT, NOT ONE.
   *
   * This was `writeCycle` once per customer: six thousand round trips every
   * thirty minutes, on the one-CPU droplet that is serving the ERP and the CRM
   * at the same moment, to write — in steady state — nothing. The values are
   * the same `cycleValues` the per-customer path writes, and the gate is the
   * same comparison of what would be written against what is stored, so a row
   * that has not moved is still not rewritten.
   */
  let written = 0;
  for (let i = 0; i < ids.length; i += 1000) {
    const batch = ids.slice(i, i + 1000).map(({ id }) => {
      const v = cycleValues(byCustomer.get(id) ?? [], config, placedBy.get(id) ?? null, invoicedBy.get(id) ?? []);
      return { id, cycle_days: v.days, cycle_is_default: v.isDefault, cycle_confidence: v.confidence, cycle_predictability: v.predictability.label, cycle_variation_pct: v.predictability.variationPct, last_order_date: v.lastOrder, avg_order_value: v.avg, typical_order_paise: v.typical };
    });
    const moved = (await db.execute(sql`
      update customers c
         set cycle_days = case when c.third_party then c.cycle_days else v.cycle_days end,
             cycle_is_default = case when c.third_party then c.cycle_is_default else v.cycle_is_default end,
             cycle_confidence = case when c.third_party then c.cycle_confidence else v.cycle_confidence end,
             cycle_predictability = case when c.third_party then c.cycle_predictability else v.cycle_predictability end,
             cycle_variation_pct = case when c.third_party then c.cycle_variation_pct else v.cycle_variation_pct end,
             last_order_date = v.last_order_date,
             avg_order_value = case when c.third_party then c.avg_order_value else v.avg_order_value end,
             typical_order_paise = case when c.third_party then c.typical_order_paise else v.typical_order_paise end,
             updated_at = now()
        from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
             as v(id text, cycle_days int, cycle_is_default boolean, cycle_confidence int,
                  cycle_predictability text, cycle_variation_pct int,
                  last_order_date date, avg_order_value bigint, typical_order_paise bigint)
       where c.id = v.id
         and (c.last_order_date is distinct from v.last_order_date
              or (not c.third_party
                  and (c.cycle_days is distinct from v.cycle_days
                       or c.cycle_is_default is distinct from v.cycle_is_default
                       or c.cycle_confidence is distinct from v.cycle_confidence
                       or c.cycle_predictability is distinct from v.cycle_predictability
                       or c.cycle_variation_pct is distinct from v.cycle_variation_pct
                       or c.avg_order_value is distinct from v.avg_order_value
                       or c.typical_order_paise is distinct from v.typical_order_paise)))
      returning c.id
    `)) as unknown as Array<{ id: string }>;
    written += moved.length;
    // Only the rows whose date or cycle moved can have changed status on
    // account of an order; the date alone moving them is the nightly's sweep.
    await recomputeInactivity(moved.map((r) => r.id));
  }
  return written;
}

/* --------------------------------------------------- outstanding and bills */

/**
 * What a bill has been paid is the sum of the allocation lines belonging to
 * CONFIRMED receipts, and nothing else.
 *
 * That single condition is what makes outstanding, aging, the slow-payer flag
 * and the collections worklist statements about money the business has seen
 * rather than money it has been told about. A reported payment writes its
 * lines immediately — so the allocation is not re-derived later from a
 * half-remembered conversation — but they weigh nothing until accounts confirm
 * the receipt, and they weigh nothing again the moment one is rejected.
 *
 * Rebuilt rather than incremented, so confirming, rejecting and re-confirming
 * all land on the same answer however many times they happen.
 */
export async function recomputeBillPaid(customerId: string): Promise<void> {
  await db.execute(sql`
    update bills b set paid_amount = coalesce((
      select sum(p.amount)
        from payments p
        join payment_receipts r on r.id = p.receipt_id
       where p.bill_id = b.id and r.status = 'confirmed'
    ), 0), updated_at = now()
     where b.customer_id = ${customerId}
  `);
}

export async function recomputeAllBillPaid(): Promise<number> {
  await db.execute(sql`
    update bills b set paid_amount = coalesce((
      select sum(p.amount)
        from payments p
        join payment_receipts r on r.id = p.receipt_id
       where p.bill_id = b.id and r.status = 'confirmed'
    ), 0), updated_at = now()
  `);
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(bills);
  return row?.n ?? 0;
}

/**
 * Outstanding is derived from bills, never typed in.
 *
 * A bill nobody has stated a payment position for contributes NOTHING, in
 * either direction. It is not debt — no person has said the money is owed, and
 * the sheet it came from records what was billed and never what was received —
 * and it is not settled either. Counting it as debt is how the whole order
 * book, nine crore of it, lands on the collections worklist on the strength of
 * an import; counting it as paid is what the sheet used to do, and is what
 * this change exists to stop. So it waits, and outstanding describes only the
 * bills somebody has actually spoken for.
 */
export async function recomputeOutstanding(customerId: string): Promise<void> {
  const [row] = await db
    .select({
      /* An OVERPAID bill counts as nothing, not as a negative: a rate edit
         that lowers a paid bill leaves its excess as credit, and credit is
         never netted off what else is owed — money on account does not reduce
         outstanding either. Every other screen (Outstanding, aging, the
         dashboard, the handset) already drops a balance at or below zero, so
         netting here alone made the customer record disagree with them. */
      total: sql<number>`coalesce(sum(greatest(${bills.amount} - ${bills.paidAmount}, 0)), 0)::bigint`,
    })
    .from(bills)
    .where(
      and(eq(bills.customerId, customerId), eq(bills.paymentPosition, "stated")),
    );

  await db
    .update(customers)
    .set({ outstanding: Number(row?.total ?? 0), updatedAt: new Date() })
    .where(eq(customers.id, customerId));
}

export async function recomputeAllOutstanding(): Promise<number> {
  /*
   * ONLY THE ROWS WHOSE ANSWER CHANGED, and the `is distinct from` is the
   * whole of it.
   *
   * This used to rewrite every customer row on every pass, and it runs twice
   * an hour from the sheet projection. Production had 11.4 MILLION row updates
   * against 5,915 live customers and 2,887 autovacuum runs to clean up after
   * them — on a box with one vCPU that Postgres shares with the renderer, so
   * the vacuuming competes directly with the page somebody is waiting for.
   *
   * The second cost was quieter and worse. Every one of those updates set
   * `updated_at = now()`, and the MBOS delta asks `customers.updated_at >
   * cursor` — so a handset's entire book looked changed on every sync, for
   * ever. A salesman on a market lane's worth of signal re-downloaded a
   * thousand shops every few minutes to learn nothing.
   *
   * `is distinct from` rather than `<>` because `outstanding` is nullable on
   * rows the projection has never touched, and `null <> 0` is null, which is
   * not true, which would skip exactly the rows that most need writing.
   */
  const result = await db.execute(sql`
    update customers c set outstanding = t.total, updated_at = now()
      from (
        select c2.id, coalesce((
          select sum(greatest(b.amount - b.paid_amount, 0)) from bills b
           where b.customer_id = c2.id and b.payment_position = 'stated'
        ), 0) as total
        from customers c2
      ) t
     where c.id = t.id and c.outstanding is distinct from t.total
  `);
  return Array.isArray(result) ? result.length : 0;
}

/** Bill status follows the amounts, so it can never disagree with them. */
export async function recomputeBillStatuses(): Promise<number> {
  /*
   * The same `is distinct from` discipline as `recomputeAllOutstanding`, and
   * for the same measured reason: this fires on every receipt confirmation and
   * every credit note, and unfiltered it rewrote all 10,815 bills each time —
   * 19.5 million row updates on production against a table that holds ten
   * thousand rows. A bill whose status has not changed has nothing to say.
   */
  await db.execute(sql`
    update bills set status = case
      when paid_amount >= amount then 'paid'::bill_status
      when paid_amount > 0 then 'partially_paid'::bill_status
      else 'unpaid'::bill_status
    end, updated_at = now()
    where status is distinct from case
      when paid_amount >= amount then 'paid'::bill_status
      when paid_amount > 0 then 'partially_paid'::bill_status
      else 'unpaid'::bill_status
    end
  `);
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(bills);
  return row?.n ?? 0;
}

/* ------------------------------------------------------- E3 follow-up state */

async function escalationBillsFor(customerId: string): Promise<EscalationBill[]> {
  const rows = await db
    .select({ bill: bills, creditDays: billCreditDaysSql })
    .from(bills)
    // Only bills somebody has spoken for. A telecaller must never be sent to
    // chase money on the strength of a spreadsheet row nobody has confirmed is
    // owed — the customer is on the phone being asked for a payment that may
    // already have been made, and the call cannot be taken back.
    .where(
      and(eq(bills.customerId, customerId), eq(bills.paymentPosition, "stated")),
    );
  return rows.map(({ bill: b, creditDays }) => ({
    id: b.id,
    billNo: b.billNo,
    billDate: b.billDate,
    dueDate: b.dueDate,
    creditDays: creditDays === null ? null : Number(creditDays),
    amount: b.amount,
    paid: b.paidAmount,
    disputed: b.disputed,
  }));
}

export async function recomputeFollowUpState(customerId: string): Promise<void> {
  const config = await getConfig();
  const day = await today();

  const [existing] = await db
    .select()
    .from(followUpStates)
    .where(eq(followUpStates.customerId, customerId));

  const state = escalationStage(
    await escalationBillsFor(customerId),
    existing?.lastChannel && existing.lastFollowUpAt
      ? {
          channel: existing.lastChannel,
          /* Compared against `day` inside the engine, so it must be the same
           * kind: an attempt made at 1am belongs to the previous shift. */
          attemptedAt: businessDate(existing.lastFollowUpAt, {
            timezone: config["workingDay.timezone"],
            dayBoundaryHour: config["workingDay.dayBoundaryHour"],
            workingDays: config["workingDay.workingDays"],
          }),
        }
      : null,
    day,
    config,
    (existing?.stage as 1 | 2 | 3 | undefined) ?? null,
    (existing?.manualStageFloor as 1 | 2 | 3 | null | undefined) ?? null,
  );

  // Nothing overdue: the customer leaves the worklist entirely, and the hand-
  // raised floor goes with the row — it described a debt that no longer exists.
  if (!state) {
    if (existing) {
      await db.delete(followUpStates).where(eq(followUpStates.customerId, customerId));
    }
    return;
  }

  const stageChanged = !existing || existing.stage !== state.stage;

  await db
    .insert(followUpStates)
    .values({
      customerId,
      stage: state.stage,
      stageEnteredAt: new Date(),
      oldestOverdueBillDate: state.anchorDueDate,
      daysOverdue: state.daysOverdue,
      totalOverdue: state.totalOverdue,
      overdueBillCount: state.overdueCount,
      lastChannel: existing?.lastChannel ?? null,
      lastFollowUpAt: existing?.lastFollowUpAt ?? null,
      nextChannel: state.nextChannel,
      held: state.held,
      heldReason: state.heldReason,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: followUpStates.customerId,
      set: {
        stage: state.stage,
        // Only reset the clock when the stage actually moved.
        ...(stageChanged ? { stageEnteredAt: new Date() } : {}),
        oldestOverdueBillDate: state.anchorDueDate,
        daysOverdue: state.daysOverdue,
        totalOverdue: state.totalOverdue,
        overdueBillCount: state.overdueCount,
        nextChannel: state.nextChannel,
        held: state.held,
        heldReason: state.heldReason,
        updatedAt: new Date(),
      },
    });
}

export async function recomputeAllFollowUpStates(): Promise<number> {
  /*
   * EVERY customer who could POSSIBLY have an answer — which is not the same
   * filter as the one that broke this before, and the difference is the whole
   * point.
   *
   * This pass is the only thing that REMOVES a follow-up row once the debt
   * behind it is gone, so filtering by `status = 'active'` did not skip work,
   * it FROZE it: eight customers sat on the collections list at stage 3
   * claiming crores overdue while owing nothing, and no later run could reach
   * them. That filter asked about the customer. This one asks about the two
   * things the function can actually act on:
   *
   *   · a STATED bill, because `escalationStage` returns null the moment there
   *     are no overdue balances, so a customer with no stated bill cannot
   *     produce a state; and
   *   · an existing `follow_up_states` row, because that is the row this pass
   *     exists to delete.
   *
   * A customer in neither set has nothing to compute and nothing to remove, so
   * visiting them was three round trips to decide to do nothing. On the real
   * book that is 5,915 customers visited to reach the 553 that can matter,
   * twice an hour, on the one vCPU Postgres shares with the renderer.
   */
  const rows = await db.execute<{ id: string }>(sql`
    select customer_id as id from bills where payment_position = 'stated'
    union
    select customer_id as id from follow_up_states
  `);
  for (const r of rows) await recomputeFollowUpState(r.id);
  return rows.length;
}

/* ------------------------------------------------------------- slow payer */

export async function recomputeSlowPayers(): Promise<number> {
  const config = await getConfig();
  const day = await today();

  const rows = await db
    .select({
      customerId: bills.customerId,
      dueDate: bills.dueDate,
      billDate: bills.billDate,
      creditDays: billCreditDaysSql,
      paidAt: payments.paidAt,
    })
    .from(payments)
    .innerJoin(bills, eq(bills.id, payments.billId))
    // Confirmed money only. A customer does not earn — or escape — the
    // slow-payer flag on a payment nobody has found in the bank yet.
    .innerJoin(paymentReceipts, eq(paymentReceipts.id, payments.receiptId))
    // And only against a bill somebody has stated a position for. The flag is
    // read as "be careful with this one", so every payment behind it has to
    // have a due date that means something.
    .where(
      and(
        eq(paymentReceipts.status, "confirmed"),
        eq(bills.paymentPosition, "stated"),
      ),
    );

  const byCustomer = new Map<string, Array<{ dueDate: string; paidOn: string }>>();
  for (const r of rows) {
    // The same fallback chain the worklist uses, or a customer could be a slow
    // payer on one screen and not on another.
    const due = effectiveDueDate(
      {
        id: "",
        billNo: "",
        billDate: r.billDate,
        dueDate: r.dueDate,
        creditDays: r.creditDays === null ? null : Number(r.creditDays),
        amount: 0,
        paid: 0,
        disputed: false,
      },
      config,
    );
    (byCustomer.get(r.customerId) ?? byCustomer.set(r.customerId, []).get(r.customerId)!)
      .push({ dueDate: due, paidOn: r.paidAt });
  }

  /*
   * READ THE FLAG BEFORE WRITING IT, and write only where the answer moved.
   *
   * This was one UPDATE per customer, in series — 5,915 round trips twice an
   * hour from the projection, every one of them rewriting the row and bumping
   * `updated_at` whether or not the flag had changed. The two costs are the
   * ones `recomputeAllOutstanding` documents above it: autovacuum on the one
   * shared core, and every MBOS handset re-downloading its whole book because
   * the delta is keyed on that column.
   *
   * On a real book almost nobody's flag changes between two passes half an
   * hour apart, so the ordinary answer here is now two statements that update
   * nothing.
   */
  const all = await db
    .select({ id: customers.id, slowPayer: customers.slowPayer })
    .from(customers);

  const turnOn: string[] = [];
  const turnOff: string[] = [];
  for (const c of all) {
    const { slowPayer } = isSlowPayer(byCustomer.get(c.id) ?? [], day, config);
    if (slowPayer === c.slowPayer) continue;
    (slowPayer ? turnOn : turnOff).push(c.id);
  }

  for (const [value, ids] of [
    [true, turnOn],
    [false, turnOff],
  ] as const) {
    for (let i = 0; i < ids.length; i += 500) {
      await db
        .update(customers)
        .set({ slowPayer: value, updatedAt: new Date() })
        .where(inArray(customers.id, ids.slice(i, i + 500)));
    }
  }

  return all.length;
}

/* ------------------------------------------------- the order-system hold */

export type OrderSystemHolds = {
  /** How many customers are held back from order-chasing calls, in total. */
  held: number;
  /** Of those, how many this pass is the first to hold. */
  newlyHeld: number;
  /** Customers whose last open line closed, put back on their own cycle. */
  released: number;
  /**
   * Parties with an open order that no customer here answers to — so nobody
   * was held for them. Counted separately from parties with no open order,
   * which are unmatched too and cost nothing.
   */
  unmatched: number;
};

/**
 * `customers.activeInOrderSystem`, rebuilt from the Taken Order tab.
 *
 * The flag means what it has always meant — there is live activity in the
 * external order system — and the queue has suppressed on it since it existed.
 * What it has never had until now is anything setting it honestly. The
 * projection deliberately refused to (it would have flagged every customer it
 * touched, which is what `0021` had to undo), so the switch has been wired to
 * nothing.
 *
 * This is the source. A customer is held while ANY line of theirs on that tab
 * is still open — Status not `Ready`, or Entry status not `Done` — and
 * released the moment the last one closes.
 *
 * FULL RECONCILE, and that is not a detail. A pass that only ever sets the
 * flag is how a book goes quiet permanently: nothing would ever clear a hold,
 * and a customer whose order shipped in August would still be off the queue in
 * March. Every customer is written on every pass, so the flag can only ever
 * say what the sheet currently says.
 *
 * This function OWNS the column. Anything else that writes it will be undone
 * on the next sync, which is the correct behaviour for a derived value and the
 * reason it should not be written anywhere else.
 */
export async function recomputeOrderSystemHolds(): Promise<OrderSystemHolds> {
  /* With the ERP taking the orders, the Taken Order tab is no longer where an
     order lands first; the ERP's own open lines are. Same flag, one owner. */
  if ((await getConfig())["erp.orders.live"]) {
    const { recomputeErpOrderHolds } = await import("@/lib/erp/book");
    return recomputeErpOrderHolds();
  }
  // Never synced, or synced and the table is empty. Either way the sheet has
  // told us nothing, and "nothing" must not be read as "every order in the
  // company is dispatched" — which is what releasing the whole book on an
  // empty table would mean. `recomputeEverything()` reaches this function on
  // databases that have never seen the tab, so the guard belongs here rather
  // than only in the sync.
  const [{ rows }] = await db
    .select({ rows: sql<number>`count(*)::int` })
    .from(sheetTakenOrderRows)
    .where(eq(sheetTakenOrderRows.status, "present"));
  if (!rows) return { held: 0, newlyHeld: 0, released: 0, unmatched: 0 };

  // Every party the tab names, and whether any of their lines is still open.
  // Resolving all of them rather than only the open ones is what makes the
  // landing table traceable: a row whose customer was never worked out is a
  // row nobody can answer a question with, and the parties with no open order
  // are most of the table.
  const parties = await db
    .select({
      billingPartyName: sheetTakenOrderRows.billingPartyName,
      anyOpen: sql<boolean>`bool_or(${sheetTakenOrderRows.open})`,
    })
    .from(sheetTakenOrderRows)
    .where(
      and(
        eq(sheetTakenOrderRows.status, "present"),
        isNotNull(sheetTakenOrderRows.billingPartyName),
      ),
    )
    .groupBy(sheetTakenOrderRows.billingPartyName);

  const all = await db
    .select({
      id: customers.id,
      name: customers.name,
      externalCode: customers.externalCode,
      active: customers.activeInOrderSystem,
    })
    .from(customers);

  // Two ways to the same customer. The projection stamps `SHEET:NAME` on the
  // rows it creates, which is the exact and preferred match; a customer added
  // in the CRM by hand has no external code at all and can only be found by
  // their name. Both are folded the same way, because a stray double space in
  // a spreadsheet is not a different company.
  const byCode = new Map<string, string>();
  const byName = new Map<string, string[]>();
  for (const c of all) {
    if (c.externalCode) byCode.set(c.externalCode, c.id);
    const key = takenPartyKey(c.name);
    byName.set(key, [...(byName.get(key) ?? []), c.id]);
  }

  const hold = new Set<string>();
  const matchedNames = new Map<string, string>();
  const unresolved: string[] = [];
  let unmatchedOpen = 0;

  for (const party of parties) {
    const name = party.billingPartyName!;
    const key = takenPartyKey(name);
    const viaCode = byCode.get(`SHEET:${key}`);
    const candidates = viaCode ? [viaCode] : byName.get(key) ?? [];

    // One candidate resolves. None cannot. Two is left for a person rather
    // than guessed at: picking one would mute a customer who has not ordered,
    // and the cost of the other direction is a call that turns out early.
    if (candidates.length === 1) {
      matchedNames.set(name, candidates[0]);
      if (party.anyOpen) hold.add(candidates[0]);
    } else {
      unresolved.push(name);
      if (party.anyOpen) unmatchedOpen++;
    }
  }

  const ids = [...hold];
  const wasActive = new Set(all.filter((c) => c.active).map((c) => c.id));

  // Only the differences are written. Every customer is CONSIDERED on every
  // pass — that is what makes this a reconcile — but a book where nothing
  // changed costs no writes at all.
  const toHold = ids.filter((id) => !wasActive.has(id));
  if (toHold.length) {
    await db
      .update(customers)
      .set({ activeInOrderSystem: true, updatedAt: new Date() })
      .where(inArray(customers.id, toHold));
  }

  const toRelease = [...wasActive].filter((id) => !hold.has(id));
  if (toRelease.length) {
    await db
      .update(customers)
      .set({ activeInOrderSystem: false, updatedAt: new Date() })
      .where(inArray(customers.id, toRelease));
  }

  await linkTakenOrderRows(matchedNames, unresolved);

  return {
    held: ids.length,
    newlyHeld: toHold.length,
    released: toRelease.length,
    unmatched: unmatchedOpen,
  };
}

/** The same folding the projection's `partyKey` applies, minus its prefix. */
const takenPartyKey = (name: string) => name.trim().replace(/\s+/g, " ").toUpperCase();

/**
 * Write the resolution back onto the staged rows.
 *
 * Not needed to hold anybody — the hold is computed from names above — but a
 * landing table whose rows cannot be traced to a customer is one nobody can
 * answer a question with. It also puts the unmatched parties somewhere a
 * person can list them, rather than only in a count at the end of a sync.
 */
async function linkTakenOrderRows(
  matched: Map<string, string>,
  unresolved: string[],
): Promise<void> {
  const namesByCustomer = new Map<string, string[]>();
  for (const [name, customerId] of matched) {
    namesByCustomer.set(customerId, [...(namesByCustomer.get(customerId) ?? []), name]);
  }

  /*
   * ONLY THE ROWS THAT ARE NOT ALREADY SAYING THIS.
   *
   * Both statements restated a resolution the row usually already carried, on
   * every taken-order sync — and this table is the biggest in the workbook.
   * Production had 56.8 MILLION row updates against 21,221 live rows: about
   * 2,700 rewrites each, every one of them a dead tuple for autovacuum to
   * collect on the single core the app renders on. The matching itself has not
   * changed; what changed is that a row nobody has re-matched is now left
   * alone.
   */
  for (const [customerId, names] of namesByCustomer) {
    await db
      .update(sheetTakenOrderRows)
      .set({ matchedCustomerId: customerId, customerMatchStatus: "matched" })
      .where(
        and(
          inArray(sheetTakenOrderRows.billingPartyName, names),
          sql`(${sheetTakenOrderRows.matchedCustomerId} is distinct from ${customerId}
               or ${sheetTakenOrderRows.customerMatchStatus} is distinct from 'matched')`,
        ),
      );
  }

  if (unresolved.length) {
    await db
      .update(sheetTakenOrderRows)
      .set({ matchedCustomerId: null, customerMatchStatus: "unmatched" })
      .where(
        and(
          inArray(sheetTakenOrderRows.billingPartyName, unresolved),
          sql`(${sheetTakenOrderRows.matchedCustomerId} is not null
               or ${sheetTakenOrderRows.customerMatchStatus} is distinct from 'unmatched')`,
        ),
      );
  }
}

/* --------------------------------------------------------- E4 inactivity */

export async function recomputeInactivity(
  /**
   * ONE CUSTOMER, OR THE WHOLE BOOK — and the request paths pass one.
   *
   * This ran unscoped from four places that each change exactly one customer:
   * saving a call that took an order, deciding a deactivation, deciding a
   * reactivation, recording a watch outcome. An order for one shop cannot move
   * another shop's inactivity, so the other 5,914 rows were read, evaluated and
   * written for nothing — and the telecaller who had just taken the order was
   * the person waiting for it.
   *
   * The nightly job still calls it with no argument, which is where a
   * whole-book pass belongs: inactivity is a function of the DATE as well as of
   * orders, so a customer can cross the threshold with nothing happening to
   * their row at all, and only a sweep notices that.
   *
   * A LIST is the customers whose last order date just moved — the bulk cycle
   * pass hands over the ones it rewrote, so a sheet or ERP order clears the
   * flag within the half hour rather than waiting on the nightly.
   */
  customerIds?: string | string[],
): Promise<number> {
  const ids = customerIds === undefined ? undefined : [customerIds].flat();
  if (ids && !ids.length) return 0;
  const config = await getConfig();
  const day = await today();

  /* Third-party shops are left out altogether: no automatic status, and what
     an older run stored is not changed here either. */
  const rows = await db
    .select()
    .from(customers)
    .where(and(eq(customers.thirdParty, false), ids ? inArray(customers.id, ids) : undefined));
  if (!rows.length) return 0;

  /*
   * THE WATCH ROWS IN ONE READ, not one per customer.
   *
   * This was a `select` inside the loop — 5,915 round trips on a book this
   * size, awaited in series, and the loop then issued its writes one at a time
   * too. Nothing about the work needed that shape: the whole table is a few
   * hundred rows and the comparison is done in memory anyway.
   */
  const existingRows = await db
    .select({ customerId: inactiveWatchItems.customerId })
    .from(inactiveWatchItems)
    .where(ids ? inArray(inactiveWatchItems.customerId, ids) : undefined);
  const existing = new Set(existingRows.map((r) => r.customerId));

  const upserts: Array<{
    customerId: string;
    cyclesElapsed: string;
    daysSinceLastOrder: number;
    valueAtRisk: number;
  }> = [];
  const clear: string[] = [];
  const toInactive: string[] = [];
  const toActive: string[] = [];
  let flagged = 0;

  /* THE LAST INVOICED ORDER, per Direct customer: the clock the resolver
     measures from. A pending, uninvoiced, cancelled, duplicate or fully
     returned order is not in it (services/invoiced-orders.ts). */
  const direct = rows.filter((c) => c.kind === "customer" && c.status !== "deactivated" && c.status !== "lost" && c.status !== "dead");
  const invoicedLast = direct.length
    ? await lastInvoicedOrderDates(db, ids ?? direct.map((c) => c.id))
    : new Map<string, string>();

  const cache: Array<{ id: string; status_word: string; reorder_due_on: string | null; reorder_state: string | null }> = [];

  for (const c of rows) {
    const r = resolveCustomerStatus(
      {
        status: c.status,
        kind: c.kind,
        thirdParty: c.thirdParty,
        lastInvoicedOrderDate: (invoicedLast.get(c.id) as BusinessDate | undefined) ?? null,
        cycleDays: c.cycleDays,
        cycleIsDefault: c.cycleIsDefault,
        predictability: (c.cyclePredictability as BuyingPredictability | null) ?? null,
      },
      day,
      config,
    );
    const reorder = reorderFor(
      {
        status: c.status,
        kind: c.kind,
        thirdParty: c.thirdParty,
        lastOrderDate: (c.lastOrderDate as BusinessDate | null) ?? null,
        cycleDays: c.cycleDays,
        cycleIsDefault: c.cycleIsDefault,
      },
      day,
    );
    cache.push({ id: c.id, status_word: r.word, reorder_due_on: reorder.dueOn, reorder_state: reorder.state });

    if (r.word === "Inactive") {
      flagged++;
      const daysSince = r.daysSinceInvoice ?? 0;
      upserts.push({
        customerId: c.id,
        cyclesElapsed: String(Math.round((daysSince / Math.max(1, c.cycleDays)) * 10) / 10),
        daysSinceLastOrder: daysSince,
        valueAtRisk: Math.round((c.avgOrderValue * 180) / Math.max(1, c.cycleDays)),
      });
      // The stored status is the flag the queue and the watch read, not a
      // second opinion on it.
      if (c.status === "active") toInactive.push(c.id);
    } else {
      // A new valid invoiced order clears the flag automatically and puts the
      // customer back to active (requirement 13.2). Only "inactive" is
      // reversed: Deactivated, Lost and Dead are decisions and are never read
      // past (the resolver returns them as they stand).
      if (existing.has(c.id)) clear.push(c.id);
      if (c.status === "inactive") toActive.push(c.id);
    }
  }

  /*
   * WRITTEN IN BATCHES, and `flagged_at` is deliberately not among the columns
   * the conflict clause sets: it is when this customer FIRST went quiet, and
   * restating it every pass would reset the age on every watch row twice an
   * hour. `outcome` and `dismissed_until` are left alone for the same reason —
   * they are somebody's decision about the row, not a derived value.
   */
  for (let i = 0; i < upserts.length; i += 500) {
    await db
      .insert(inactiveWatchItems)
      .values(upserts.slice(i, i + 500))
      .onConflictDoUpdate({
        target: inactiveWatchItems.customerId,
        set: {
          cyclesElapsed: sql`excluded.cycles_elapsed`,
          daysSinceLastOrder: sql`excluded.days_since_last_order`,
          valueAtRisk: sql`excluded.value_at_risk`,
        },
      });
  }

  for (let i = 0; i < clear.length; i += 500) {
    await db
      .delete(inactiveWatchItems)
      .where(inArray(inactiveWatchItems.customerId, clear.slice(i, i + 500)));
  }

  for (let i = 0; i < toInactive.length; i += 500) {
    await db
      .update(customers)
      .set({ status: "inactive", updatedAt: new Date() })
      .where(inArray(customers.id, toInactive.slice(i, i + 500)));
  }

  for (let i = 0; i < toActive.length; i += 500) {
    await db
      .update(customers)
      .set({ status: "active", updatedAt: new Date() })
      .where(inArray(customers.id, toActive.slice(i, i + 500)));
  }

  /* THE WORD AND THE REORDER DATE, written only where they MOVED: a row that
     reads the same is not rewritten, and one that changed gets a new
     `updated_at` so the handset's next pull carries it (a band that only
     travelled when something else touched the row was the old staleness bug). */
  for (let i = 0; i < cache.length; i += 1000) {
    await db.execute(sql`
      update customers c
         set status_word = v.status_word,
             reorder_due_on = v.reorder_due_on,
             reorder_state = v.reorder_state,
             updated_at = now()
        from jsonb_to_recordset(${JSON.stringify(cache.slice(i, i + 1000))}::jsonb)
             as v(id text, status_word text, reorder_due_on date, reorder_state text)
       where c.id = v.id
         and (c.status_word is distinct from v.status_word
              or c.reorder_due_on is distinct from v.reorder_due_on
              or c.reorder_state is distinct from v.reorder_state)
    `);
  }

  return flagged;
}

/* ------------------------------------------------------- last contact date */

/**
 * Last contact is any call, or a WhatsApp message that reached a terminal sent
 * state. A copied-but-unconfirmed message is deliberately excluded.
 */
export async function recomputeLastContact(customerId: string): Promise<void> {
  const [lastCall] = await db
    .select({ at: sql<string | null>`max(${calls.startedAt} at time zone 'Asia/Kolkata')::date` })
    .from(calls)
    .where(eq(calls.customerId, customerId));

  const [lastWa] = await db
    .select({ at: sql<string | null>`max(${waMessages.confirmedSentAt} at time zone 'Asia/Kolkata')::date` })
    .from(waMessages)
    .where(
      and(
        eq(waMessages.customerId, customerId),
        inArray(waMessages.status, ["sent_manually", "sent", "delivered", "read"]),
      ),
    );

  const dates = [lastCall?.at, lastWa?.at].filter(Boolean) as string[];
  const latest = dates.sort().at(-1) ?? null;

  await db
    .update(customers)
    .set({ lastContactDate: latest, updatedAt: new Date() })
    .where(eq(customers.id, customerId));
}

/* ------------------------------------------------------- E5 target seeding */

/**
 * On the first of the month, a customer's target starts as last month's —
 * IF a manager actually set one. A default is this month's guess at what
 * somebody will buy, computed fresh below from trailing sales; carrying a
 * guess forward as though it were a decision is how a customer ends up with
 * a target nobody actually asked for. Only a target set BY HAND carries, the
 * same rule `copyForwardSalesTargets` applies to a person's own target —
 * and only where nothing has been asked for `period` yet, so a target
 * already typed or already carried this month is left alone.
 */
export async function seedMonthlyTargets(forMonth?: string): Promise<number> {
  const config = await getConfig();
  const day = await today();
  const period = forMonth ?? monthKey(day);
  const [year, month] = period.split("-").map(Number);
  const [prevYear, prevMonth] = addMonths(period, -1).split("-").map(Number);

  const active = await db
    .select()
    .from(customers)
    .where(eq(customers.status, "active"));

  const existing = await db
    .select({ customerId: monthlyTargets.customerId })
    .from(monthlyTargets)
    .where(and(eq(monthlyTargets.year, year), eq(monthlyTargets.month, month)));
  const have = new Set(existing.map((e) => e.customerId));

  const priorManual = await db
    .select({
      customerId: monthlyTargets.customerId,
      targetAmount: monthlyTargets.targetAmount,
      billTarget: monthlyTargets.billTarget,
    })
    .from(monthlyTargets)
    .where(
      and(
        eq(monthlyTargets.year, prevYear),
        eq(monthlyTargets.month, prevMonth),
        eq(monthlyTargets.isDefault, false),
      ),
    );
  // The bill count travels with the rupees: both are what somebody asked of
  // the account last month, and carrying one without the other would quietly
  // drop half a target on the 1st.
  const carryFrom = new Map(priorManual.map((r) => [r.customerId, r]));

  let created = 0;
  for (const c of active) {
    if (have.has(c.id)) continue;

    const carried = carryFrom.get(c.id);
    if (carried !== undefined) {
      await db.insert(monthlyTargets).values({
        id: id("tgt"),
        customerId: c.id,
        year,
        month,
        targetAmount: carried.targetAmount,
        billTarget: carried.billTarget,
        isDefault: false,
        carriedForward: true,
      });
      created++;
      continue;
    }

    const trailing: number[] = [];
    for (let i = 1; i <= config["targets.trailingMonths"]; i++) {
      const key = addMonths(period, -i);
      /*
       * The DEFAULT target is derived from these months, so they have to be
       * measured in the unit a target is written in — net of GST, after the
       * discount. Read GST-inclusive, the figure the engine proposes is about
       * 18% above the month it was derived from, and nothing on the screen
       * says the number came from a different question.
       */
      // By BILL DATE, the figure a target is measured against — a default
      // derived from order dates would be proposed from a different month
      // to the one the screen then scores it on. See `billedInMonthSql`.
      const [row] = await db
        .select({ total: billedInMonthSql("customers.id", key) })
        .from(customers)
        .where(eq(customers.id, c.id));
      trailing.push(Number(row?.total ?? 0));
    }

    const resolved = resolveTarget(
      {
        manualAmount: null,
        trailingAchievement: trailing,
        customerSince: c.customerSince,
        month: `${period}-01`,
      },
      config,
    );

    await db.insert(monthlyTargets).values({
      id: id("tgt"),
      customerId: c.id,
      year,
      month,
      targetAmount: resolved.amount,
      isDefault: true,
    });
    created++;
  }

  return created;
}

/**
 * On the first of the month, a person's target starts as last month's.
 *
 * §21 of the brief leaves the DECISION with a manager; it does not ask them to
 * retype the same five figures for nine people every month. Where somebody's
 * target for the new period does not exist at all yet — a draft in progress
 * or a real figure already saved for `period` is left exactly alone, because
 * "not changed manually" means precisely that — the row is copied from their
 * PUBLISHED target for the month before, bands included, and published again
 * immediately: nothing about the commitment has moved, so there is nothing to
 * hold back from them. A target that was only ever a draft is not copied,
 * because a draft was never told to anybody and there is no commitment to
 * continue. `carriedForward` marks the copy so the screen can say "still last
 * month's number" rather than presenting it as something chosen this month —
 * and the moment a manager saves a real change, `saveSalesTarget` clears it.
 *
 * Harmless to call on any day: it only ever creates a row where `period` has
 * none, so a hand-triggered re-run at noon touches nothing already there.
 */
export async function copyForwardSalesTargets(
  forMonth?: string,
): Promise<{ created: number; failed: string[] }> {
  const day = await today();
  const period = forMonth ?? monthKey(day);
  const previous = addMonths(period, -1);

  const already = await db
    .select({ userId: salesTargets.userId })
    .from(salesTargets)
    .where(eq(salesTargets.period, period));
  const have = new Set(already.map((r) => r.userId));

  const priorTargets = await db
    .select()
    .from(salesTargets)
    .where(and(eq(salesTargets.period, previous), eq(salesTargets.status, "published")));

  let created = 0;
  const failed: string[] = [];
  for (const prior of priorTargets) {
    if (have.has(prior.userId)) continue;

    /*
     * One person, one transaction. A half-copied target — the figures without
     * the mix under them — scores on fewer components than were asked, and the
     * weights are quietly restated over what is left. And one person's failure
     * is caught rather than thrown: this loop used to die on the first bad row
     * and leave everybody after it with no target for the month at all.
     */
    try {
      await db.transaction(async (tx) => {
        const targetId = id("stg");
        await tx.insert(salesTargets).values({
          id: targetId,
          userId: prior.userId,
          period,
          revenueTargetPaise: prior.revenueTargetPaise,
          volumeTargetMl: prior.volumeTargetMl,
          newCustomerTarget: prior.newCustomerTarget,
          collectionTargetBp: prior.collectionTargetBp,
          // `activityTargetBp` is the figure the score reads; `activityTarget`
          // is retired and copying only it dropped activity from every
          // carried-forward target. Both are carried, so neither is lost.
          activityTargetBp: prior.activityTargetBp,
          activityTarget: prior.activityTarget,
          notes: prior.notes,
          status: "published",
          publishedAt: new Date(),
          carriedForward: true,
        });

        const bands = await tx
          .select()
          .from(salesTargetCategories)
          .where(eq(salesTargetCategories.targetId, prior.id));
        for (const band of bands) {
          // A band is about a category OR a formulation. Copying only the
          // category wrote a row with neither, which the check constraint
          // refuses.
          await tx.insert(salesTargetCategories).values({
            id: id("stc"),
            targetId,
            categoryId: band.categoryId,
            formulationId: band.formulationId,
            minimumBp: band.minimumBp,
            targetBp: band.targetBp,
            stretchBp: band.stretchBp,
          });
        }
      });
      created++;
    } catch (error) {
      console.error(`copyForwardSalesTargets: ${prior.userId}`, error);
      failed.push(prior.userId);
    }
  }

  return { created, failed };
}

/**
 * The third seat, kept in step with the org chart — every customer whose
 * sales manager NOBODY HAS DECIDED, which is `recomputeSalesPeople`'s own
 * rule read for a different column: this rewrites every undecided customer
 * on every pass, including back to null, because a salesperson removed from
 * the org chart must not go on being displayed by a cache nobody clears.
 *
 * A LEAD is resolved through its OWNER, a customer through its salesperson —
 * `salesPersonName` first, the linked account second, the same fallback
 * `SALES_AM_NAME_SQL` already uses. Both are matched to the org chart by
 * employee id through `personDirectory()` — `users.employee_id` for an
 * account, every remembered spelling for a sheet's salesperson text.
 *
 * `sales_manager_decided_at` is what makes this safe to run nightly: a
 * customer a person has ever set this on is skipped entirely, so their own
 * pick survives every future org-chart change the same way a reassignment
 * survives the sheet sync.
 */
export async function recomputeSalesManagers(): Promise<number> {
  /* BY ID. The person on the seat is turned into their employee once — an
     account through `users.employee_id`, a sheet's salesperson text through
     every spelling that person has carried — and their manager read off
     `employee_reporting`. It used to compare name strings at both ends, so a
     rename in HRMS quietly blanked or moved the seat on every undecided
     customer the next night. */
  const dir = await personDirectory();
  const [{ links }] = (await db.select({ links: sql<number>`count(*)::int` }).from(employeeReporting)) as { links: number }[];
  const chartEmpty = !links;

  /* THE FIELD VERIFIER'S LEADS: a lead a Salesman raised or holds is seated under
     the person set to verify those (`leads.fieldVerifierEmail`), not under
     whoever the org chart names — rule 3 and rule 4. Off, and nothing about this
     pass changes. See `services/lead-verifier`. */
  const { fieldRoutingOn, orgModeOn } = await import("./services/lead-verifier");
  const fieldOn = await fieldRoutingOn();
  const orgOn = await orgModeOn();

  // Nothing on the org chart yet is not the same as nobody having a sales
  // manager. A pass with an empty map would blank every undecided customer's
  // seat rather than leave it as it was.
  if (chartEmpty && !fieldOn) return 0;

  const [rows] = await Promise.all([
    db
      .select({
        id: customers.id,
        kind: customers.kind,
        salesPersonName: customers.salesPersonName,
        salesAmId: customers.salesAmId,
        ownerId: customers.ownerId,
        salesManagerId: customers.salesManagerId,
        salesManagerPersonName: customers.salesManagerPersonName,
        leadManagerId: customers.leadManagerId,
      })
      .from(customers)
      .where(isNull(customers.salesManagerDecidedAt)),
  ]);

  if (!rows.length) return 0;

  /* Which leads are the field verifier's — two queries for the whole book, never
     one per lead. */
  const fieldSeats = fieldOn
    ? await (await import("./services/lead-verifier")).fieldSeatFor(
        rows.filter((r) => r.kind === "lead").map((r) => ({ id: r.id, ownerId: r.ownerId })),
      )
    : {
        approvers: new Map<string, string>(),
        unresolved: new Map<string, string>(),
      };

  /* Customers (not leads): the chart manager of their sales account, by id. */
  const customerChartSeats = orgOn
    ? await (await import("./services/lead-verifier")).chartManagersOfUsers(
        rows.filter((r) => r.kind !== "lead" && r.salesAmId).map((r) => r.salesAmId as string),
      )
    : new Map<string, string>();

  const touched: string[] = [];
  let changed = 0;
  for (const c of rows) {
    let nextId: string | null;
    let nextName: string | null;

    const approver = fieldSeats.approvers.get(c.id);
    if (approver) {
      nextId = approver;
      nextName = null;
    } else if (fieldSeats.unresolved.has(c.id)) {
      /* The org chart cannot name a verifier for this Salesman's lead. The seat
         is LEFT as it is: a name-matched manager would be exactly the quiet
         substitution the rule exists to stop. */
      continue;
    } else if (orgOn) {
      /* ORG-CHART MODE: no display name is an identity. A lead nobody holds and
         nobody is known to have raised is left exactly as it is. A customer is
         seated from its sales ACCOUNT, by employee id; a sheet's salesperson
         NAME with no account behind it cannot be mapped, so its seat is left
         alone rather than guessed. */
      if (c.kind === "lead" || !c.salesAmId) continue;
      const chartMgr = customerChartSeats.get(c.salesAmId);
      if (!chartMgr) continue;
      nextId = chartMgr;
      nextName = null;
    } else {
      /* An empty org chart must not blank a seat — see the guard above, which
         is only lifted for the field verifier's own leads. */
      if (chartEmpty) continue;

      /* The owner on a lead, the sales seat on a customer — by ACCOUNT. This
         read the typed salesperson name first; a name decides nothing now
         (owner, 2026-11-18), and every customer's seat holds the person its
         name did, so the answer did not move when it changed. */
      const manager =
        c.kind === "lead"
          ? (c.ownerId ? dir.managerOfAccount(c.ownerId) : null)
          : c.salesAmId
            ? dir.managerOfAccount(c.salesAmId)
            : null;

      nextId = manager?.userId ?? null;
      nextName = manager && !manager.userId ? manager.name : null;
    }

    if (nextId === c.salesManagerId && nextName === c.salesManagerPersonName) continue;

    await db
      .update(customers)
      .set({ salesManagerId: nextId, salesManagerPersonName: nextName })
      .where(eq(customers.id, c.id));
    changed++;
    touched.push(c.id);
  }

  /* THE COORDINATING SEAT AND THE OPEN CALL FOLLOW THE CHART TOO. The org chart
     is edited in HRMS, which is not an owner change, so nothing else would move a
     lead whose chart was just fixed - or just broken - until somebody touched it.
     Only leads whose coordinating seat disagrees with the chart's answer are
     handed over, and a failure here never fails the pass. */
  if (orgOn) {
    try {
      const { realignVerifierSeats } = await import("./services/lead-verifier");
      /* EVERY unverified lead, because what decides the coordinating seat and the
         open call is the route the gate asks - which moves when the chart, an
         account or a setting changes, with no ownership change to announce it.
         That is what re-opens a held call the night something is fixed, and what
         closes one the night something breaks. The scheduled pass never clears a
         Sales Manager's sight of a lead; only an explicit move does. */
      const ids = [...new Set([...touched, ...rows.filter((r) => r.kind === "lead").map((r) => r.id)])];
      for (let i = 0; i < ids.length; i += 100) {
        await realignVerifierSeats(ids.slice(i, i + 100), null, null, { tx: db, scheduled: true });
      }
    } catch {
      /* the seat pass above already stands; the next pass tries again */
    }
  }
  return changed;
}


/**
 * THE SALES MANAGER A LEAD IS UNDER AT THE MOMENT IT IS RAISED — the same
 * org-chart relationship `recomputeSalesManagers` applies nightly, asked about
 * one owner, so the seat a salesman's new lead is born with and the seat the
 * nightly pass would write for it cannot disagree about who reports to whom.
 *
 * Without it a lead raised on a handset had no Sales Manager until the next
 * night, and nobody could verify it in the meantime. It is a FILL and not a
 * decision: nothing here sets `sales_manager_decided_at`, so the nightly pass
 * goes on owning the seat and an org-chart change still moves it. Null — no
 * org chart yet, no manager named, or a manager with no login — leaves the
 * lead exactly as it was before this existed.
 */
export async function salesManagerForOwner(
  ownerUserId: string,
): Promise<{ id: string | null; personName: string | null } | null> {
  /* A lead a Salesman holds is born under the field verifier, the same answer the
     nightly pass writes for it — see `recomputeSalesManagers`. */
  const { fieldApprover, fieldRoutingOn, fieldSeatFor, orgModeOn, salesmenAmong } = await import(
    "./services/lead-verifier"
  );
  if (await orgModeOn()) {
    /* Through the org chart, by employee id: the manager the chart names for a
       Salesman who holds the lead, otherwise the nearest manager above whoever
       does. Not resolvable means NO seat is written - null, and the lead is born
       unseated and reported - never a name-matched guess. */
    const key = `__new__${ownerUserId}`;
    const s = await fieldSeatFor([{ id: key, ownerId: ownerUserId }]);
    const approved = s.approvers.get(key);
    return approved ? { id: approved, personName: null } : null;
  } else if (await fieldRoutingOn()) {
    const field = await fieldApprover();
    if (field && field.id !== ownerUserId && (await salesmenAmong([ownerUserId])).has(ownerUserId)) {
      return { id: field.id, personName: null };
    }
  }

  /* The org chart, by id: the owner's employee, their manager, and that
     manager's account — or their current name where they hold none. */
  const manager = (await personDirectory()).managerOfAccount(ownerUserId);
  if (!manager) return null;
  return manager.userId ? { id: manager.userId, personName: null } : { id: null, personName: manager.name };
}
/* ----------------------------------------------------------- full rebuild */

/** Everything, in dependency order. Used after a migration or a config change. */
export async function recomputeEverything(): Promise<Record<string, number>> {
  const cycles = await recomputeAllBuyingCycles();
  // Paid amounts before statuses, and statuses before outstanding: each reads
  // what the one before it wrote.
  await recomputeAllBillPaid();
  await recomputeBillStatuses();
  const outstanding = await recomputeAllOutstanding();
  const slowPayers = await recomputeSlowPayers();
  const followUps = await recomputeAllFollowUpStates();
  const inactive = await recomputeInactivity();
  const targets = await seedMonthlyTargets();
  // From what the Taken Order tab last said. A no-op until that tab has been
  // synced at least once — see the guard at the top of it.
  const { held } = await recomputeOrderSystemHolds();

  const all = await db.select({ id: customers.id }).from(customers);
  for (const c of all) await recomputeLastContact(c.id);

  return {
    cycles,
    outstanding,
    slowPayers,
    followUps,
    inactive,
    targets,
    held,
  };
}

export { isNotNull };

/**
 * ORDER PRODUCTS, against a real database: the one reading every CRM screen
 * shares, and the screens' own reads that carry it.
 *
 *   npm run test:integration
 */
delete process.env.OPENAI_API_KEY;
delete process.env.SARVAM_API_KEY;

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  calls,
  customers,
  erpOrders,
  finishedGoods,
  orders,
  productBrands,
  productFormulations,
  products,
  timelineEvents,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { today } from "@/lib/format";
import {
  FINAL_LINES_MISSING,
  NO_ACTIVE_PRODUCTS,
  ORDER_CANCELLED,
  PRODUCTS_NOT_RECORDED,
  REQUESTED_AWAITING,
  REQUESTED_DECLINED,
  orderItemLabel,
  orderStatusLabel,
  type OrderProducts,
} from "@/lib/order-lines";
import { customerTimeline, listInteractions } from "@/lib/queries";
import { deliveryOrdersFor, snapshotFor } from "@/lib/services/call-context-service";
import { customerRecordDetail } from "@/lib/services/customer-record-service";
import { saveInteraction } from "@/lib/services/interaction-service";
import { leadStream } from "@/lib/services/lead-board-service";
import { firstOrderDesk } from "@/lib/services/lead-commercial-service";
import { leadOrders } from "@/lib/services/lead-console-service";
import { leadTimelinePage } from "@/lib/services/lead-record-service";
import { customerOrderThreads, journeysForOrders, ordersTakenBy } from "@/lib/services/order-journey-service";
import { orderProductsFor } from "@/lib/services/order-lines-service";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const TODAY = today();

let telecaller: typeof users.$inferSelect;
let admin: typeof users.$inferSelect;
let customerId = "";
const sku: string[] = [];
const LONG = Array.from(
  { length: 15 },
  (_, i) => `Nano Universal Thinner Extra Long Industrial Grade Number ${String(i + 1).padStart(2, "0")} - 20 Liter (6 Can/Box)`,
);

async function makeUser(name: string, grants: Array<["crm" | "sales", "associate" | "admin"]>, role: "associate" | "admin") {
  const [row] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase()}-${randomUUID().slice(0, 4)}@test.local`,
      phone: testPhone(),
      passwordHash: "x",
      role,
      initials: name.slice(0, 2).toUpperCase(),
    } as never)
    .returning();
  for (const [app, level] of grants) await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app, role: level });
  return row;
}

/** An order taken the ordinary way, with its lines on the call only. */
async function callOrder(quantities: Record<string, number>) {
  setTestUser(telecaller);
  const r = await saveInteraction({
    customerId,
    interactionType: "order_received",
    outcome: null,
    productQuantities: quantities,
    orderDate: TODAY,
    idempotencyKey: randomUUID(),
  });
  assert.ok(r.ok, r.ok ? "" : r.error);
  const [c] = await db.select({ orderId: calls.orderId }).from(calls).where(eq(calls.id, r.data.interactionId));
  return c.orderId!;
}

async function bareOrder(lineItems: unknown = null, extra: Partial<typeof orders.$inferInsert> = {}) {
  const orderId = id("ord");
  await db.insert(orders).values({
    id: orderId,
    customerId,
    userId: telecaller.id,
    source: "crm",
    status: "in_transit",
    orderedAt: new Date(),
    totalAmount: 30_680_00,
    lineItems: lineItems as never,
    ...extra,
  });
  return orderId;
}

const setStatus = (orderId: string, status: typeof orders.$inferSelect.status) =>
  db.update(orders).set({ status }).where(eq(orders.id, orderId));
const shown = async (orderId: string) => (await orderProductsFor([orderId])).get(orderId)!;
const line = (product: string, quantity: number) => ({ product, quantity, unitPrice: 0, amount: 0 });
const note = (text: string): OrderProducts => ({ note: text, heading: null, items: [] });
const under = (heading: string | null, ...items: OrderProducts["items"]): OrderProducts => ({ note: null, heading, items });

async function erpLine(sk: number, status: string, extra: Record<string, unknown> = {}, orderNo = 5001) {
  await db.insert(erpOrders).values({
    id: id("odid"),
    orderNo,
    orderDate: TODAY,
    godownId: "erpg_bhiwandi",
    billingCustomerId: customerId,
    deliveryCustomerId: customerId,
    skuId: sku[sk],
    qtyCans: 4,
    status,
    ...extra,
  } as never);
}

/** A temporary order in the Order Hub beside an order. */
async function intakeFor(orderId: string, qty: number) {
  const intake = id("to");
  await db.execute(sql`
    insert into erp_order_intakes (id, to_no, origin, origin_order_id, order_source, order_date,
                                   billing_customer_id, delivery_customer_id, status, taken_by_id, created_by_id)
    values (${intake}, ${Math.floor(Math.random() * 1_000_000)}, 'crm', ${orderId}, 'TeleCRM', ${TODAY},
            ${customerId}, ${customerId}, 'open', ${telecaller.id}, ${telecaller.id})`);
  await db.execute(sql`
    insert into erp_order_intake_lines (id, intake_id, position, sku_id, qty_cans)
    values (${id("tol")}, ${intake}, 1, ${sku[1]}, ${qty})`);
  return intake;
}

describe("order products", () => {
  before(() => {
    assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run `npm run test:db` first.");
  });

  beforeEach(async () => {
    await db.execute(sql`
      truncate table calls, orders, reminders, timeline_events, notifications, audit_log, erp_orders,
        erp_order_intake_lines, erp_order_intakes,
        products, finished_goods, product_brands, product_formulations, customers, users, app_settings
      restart identity cascade`);
    invalidateConfig();
    await seedConfig();
    telecaller = await makeUser("Priya", [["crm", "associate"]], "associate");
    admin = await makeUser("Vikram", [["crm", "admin"], ["sales", "admin"]], "admin");
    customerId = id("cus");
    await db.insert(customers).values({
      id: customerId,
      name: "Sharma Paints",
      phone: testPhone(),
      city: "Nagpur",
      kind: "customer",
      ownerId: telecaller.id,
      salesAmId: telecaller.id,
    } as never);

    const f = id("form");
    const b = id("brand");
    const fg = id("fg");
    await db.insert(productFormulations).values({ id: f, name: "Nano", slug: "nano" });
    await db.insert(productBrands).values({ id: b, name: "Nano", slug: "nano-b", formulationId: f });
    await db.insert(finishedGoods).values({ id: fg, name: "Nano 20 Liter", slug: "nano-20", brandId: b, formulationId: f, millilitres: 20000 });
    sku.length = 0;
    for (const name of LONG) {
      const s = id("sku");
      sku.push(s);
      await db.insert(products).values({ id: s, name, finishedGoodId: fg, brandId: b, formulationId: f, millilitresPerCan: 20000 } as never);
    }
  });

  after(async () => {
    setTestUser(null);
    await db.$client.end();
  });

  test("labels: whole names, cans, and nothing invented", () => {
    assert.equal(orderItemLabel({ product: LONG[0], cans: 1 }), `${LONG[0]} × 1 can`);
    assert.equal(orderItemLabel({ product: "Thinner", cans: 2.5 }), "Thinner × 2.5 cans");
    assert.equal(orderItemLabel({ product: "Thinner", cans: 0 }), "Thinner — quantity not recorded");
    assert.equal(orderItemLabel({ product: "", cans: 3 }), "Product name not recorded × 3 cans");
    assert.equal(orderStatusLabel("in_transit"), "In transit");
    assert.equal(orderStatusLabel("pending_approval"), "Pending approval");
  });

  test("own lines first, then the temporary order's, then the call's", async () => {
    const orderId = await callOrder({ [sku[0]]: 6 });
    assert.deepEqual((await shown(orderId)).items, [{ product: LONG[0], cans: 6 }]);

    await intakeFor(orderId, 9);
    assert.deepEqual((await shown(orderId)).items, [{ product: LONG[1], cans: 9 }]);

    await db.update(orders).set({ lineItems: [line("Own line", 2.5)] }).where(eq(orders.id, orderId));
    assert.deepEqual((await shown(orderId)).items, [{ product: "Own line", cans: 2.5 }]);
  });

  test("cancelled: one sentence, and never the requested, call or stale lines", async () => {
    const phone = await callOrder({ [sku[0]]: 6 });
    const hub = await callOrder({ [sku[0]]: 6 });
    await intakeFor(hub, 9);
    const emptied = await bareOrder([], { source: "erp" });
    const stale = await bareOrder([line("Old line", 3)], { source: "erp" });
    const nothing = await bareOrder();
    for (const o of [phone, hub, emptied, stale, nothing]) await setStatus(o, "cancelled");
    for (const o of [phone, hub, emptied, stale, nothing]) assert.deepEqual(await shown(o), note(ORDER_CANCELLED));
    assert.equal(ORDER_CANCELLED, "Order cancelled — no active products");
  });

  test("an empty ERP list says no active products; an empty list elsewhere is only a gap", async () => {
    const bySource = await bareOrder([], { source: "erp", status: "confirmed" });
    const byRef = await bareOrder([], { externalRef: "ERP-9001", status: "confirmed" });
    await intakeFor(byRef, 9);
    assert.deepEqual(await shown(bySource), note(NO_ACTIVE_PRODUCTS));
    assert.deepEqual(await shown(byRef), note(NO_ACTIVE_PRODUCTS));

    const phone = await callOrder({ [sku[0]]: 6 });
    await db.update(orders).set({ lineItems: [], status: "confirmed" }).where(eq(orders.id, phone));
    assert.deepEqual(await shown(phone), under(null, { product: LONG[0], cans: 6 }));
  });

  test("pending and declined are headed as requests", async () => {
    const orderId = await callOrder({ [sku[0]]: 6 });
    const items = [{ product: LONG[0], cans: 6 }];
    assert.deepEqual(await shown(orderId), under(REQUESTED_AWAITING, ...items));
    await setStatus(orderId, "declined");
    assert.deepEqual(await shown(orderId), under(REQUESTED_DECLINED, ...items));
    assert.equal(REQUESTED_AWAITING, "Requested — awaiting approval");
    assert.equal(REQUESTED_DECLINED, "Requested — declined");
  });

  test("approved or later: final lines, or said to be missing; a phone order stands as approved", async () => {
    for (const status of ["confirmed", "dispatched", "in_transit", "delivered", "captured"] as const) {
      const phone = await callOrder({ [sku[0]]: 6 });
      await setStatus(phone, status);
      assert.deepEqual(await shown(phone), under(null, { product: LONG[0], cans: 6 }), status);

      const hub = await callOrder({ [sku[0]]: 6 });
      await intakeFor(hub, 9);
      await setStatus(hub, status);
      assert.deepEqual(await shown(hub), under(FINAL_LINES_MISSING, { product: LONG[1], cans: 9 }), status);

      const booked = await callOrder({ [sku[0]]: 6 });
      await db.update(orders).set({ status, externalRef: `ERP-${booked}` }).where(eq(orders.id, booked));
      assert.deepEqual(await shown(booked), under(FINAL_LINES_MISSING, { product: LONG[0], cans: 6 }), status);

      await db.update(orders).set({ lineItems: [line("Final line", 2)] }).where(eq(orders.id, hub));
      assert.deepEqual(await shown(hub), under(null, { product: "Final line", cans: 2 }), status);
    }
    assert.equal(FINAL_LINES_MISSING, "Requested products — final lines not recorded");
  });

  test("a declined temporary order's own id answers, for the timeline entry that names it", async () => {
    const orderId = await bareOrder(null, { status: "declined" });
    const intake = await intakeFor(orderId, 4);
    assert.deepEqual(await shown(intake), under(REQUESTED_DECLINED, { product: LONG[1], cans: 4 }));
    await setStatus(orderId, "cancelled");
    assert.deepEqual(await shown(intake), note(ORDER_CANCELLED));
  });

  test("nothing recorded is said, never guessed", async () => {
    const nothing = await bareOrder();
    const empty = await bareOrder([]);
    assert.deepEqual(await shown(nothing), note(PRODUCTS_NOT_RECORDED));
    assert.deepEqual(await shown(empty), note(PRODUCTS_NOT_RECORDED));
    setTestUser(telecaller);
    const entry = (await customerTimeline(customerId, { kind: "Order" })).entries.find((e) => e.id === nothing)!;
    assert.deepEqual(entry.products, note(PRODUCTS_NOT_RECORDED));
  });

  test("a cancelled order lists no products on any screen", async () => {
    await db.update(customers).set({ kind: "lead", leadStage: "first_order", leadSalesType: "direct" } as never).where(eq(customers.id, customerId));
    const orderId = await callOrder({ [sku[0]]: 6 });
    await intakeFor(orderId, 9);
    await setStatus(orderId, "cancelled");
    const gone = note(ORDER_CANCELLED);

    setTestUser(telecaller);
    /* The record's Orders list, where "Add another order" sits. */
    const record = (await customerRecordDetail(customerId, TODAY)).orders.find((o) => o.id === orderId)!;
    assert.deepEqual(record.products, gone);
    assert.equal(record.canAddAnother, false);
    const threads = await customerOrderThreads(customerId);
    const taken = await ordersTakenBy(telecaller.id);
    assert.equal(threads.length, 1);
    assert.equal(taken.length, 1);
    for (const thread of [...threads, ...taken]) {
      assert.deepEqual(thread.products, gone);
      assert.deepEqual(thread.lines, []);
      assert.equal(thread.litres, null);
    }
    assert.deepEqual((await customerTimeline(customerId, { kind: "Order" })).entries.find((e) => e.id === orderId)!.products, gone);
    assert.deepEqual((await listInteractions()).find((r) => r.produced?.includes("Order"))!.orderProducts, gone);

    setTestUser(admin);
    assert.deepEqual((await leadOrders(customerId)).find((r) => r.id === orderId)!.products, gone);
    const events = (await leadTimelinePage(customerId, {})).rows.filter((r) => r.eventType === "order");
    assert.ok(events.length);
    for (const e of events) assert.deepEqual(e.products, gone);
    assert.deepEqual((await leadStream(customerId)).entries.find((e) => e.key === `order:${orderId}`)!.payload.products, gone);
    const first = (await firstOrderDesk(TODAY)).rows.find((r) => r.customerId === customerId)!;
    assert.deepEqual(first.latestOrderProducts, gone);
  });

  test("never another order's or another customer's products", async () => {
    const mine = await callOrder({ [sku[0]]: 1 });
    const secondMine = await callOrder({ [sku[1]]: 2 });
    const bare = await bareOrder();
    const first = customerId;
    const other = id("cus");
    await db.insert(customers).values({ id: other, name: "Verma Hardware", phone: testPhone(), city: "Nagpur", kind: "customer", ownerId: telecaller.id, salesAmId: telecaller.id } as never);
    customerId = other;
    const theirs = await callOrder({ [sku[2]]: 3 });
    await intakeFor(await bareOrder(), 8);
    customerId = first;

    /* A call that took no order but carries product lines belongs to nothing. */
    const stray = id("ixn");
    await db.execute(sql`insert into calls (id, customer_id, user_id, started_at, idempotency_key, interaction_type)
      values (${stray}, ${first}, ${telecaller.id}, now(), ${randomUUID()}, 'outbound_call')`);
    await db.execute(sql`insert into interaction_product_lines (id, interaction_id, product_id, quantity)
      values (${id("ipl")}, ${stray}, ${sku[3]}, 99)`);

    const found = await orderProductsFor([mine, secondMine, bare, theirs]);
    assert.deepEqual(found.get(mine)!.items, [{ product: LONG[0], cans: 1 }]);
    assert.deepEqual(found.get(secondMine)!.items, [{ product: LONG[1], cans: 2 }]);
    assert.deepEqual(found.get(theirs)!.items, [{ product: LONG[2], cans: 3 }]);
    assert.deepEqual(found.get(bare), note(PRODUCTS_NOT_RECORDED), "an order with none borrows none");
    assert.equal(found.size, 4);

    /* Asked alone, each answers as it did in the batch. */
    for (const orderId of [mine, secondMine, theirs]) {
      assert.deepEqual(await shown(orderId), found.get(orderId));
    }
    assert.equal((await orderProductsFor(["ord_nothing", "to_nothing", stray])).size, 0);

    /* One call takes one order, so the call fallback cannot double a line. */
    const [{ n }] = (await db.execute(sql`select count(*)::int as n from (select order_id from calls where order_id is not null group by order_id having count(*) > 1) d`)) as unknown as { n: number }[];
    assert.equal(n, 0);

    setTestUser(telecaller);
    const activity = (await customerTimeline(first, { kind: "Order" })).entries;
    assert.ok(activity.every((e) => (e.products?.items ?? []).every((i) => i.product !== LONG[2] && i.product !== LONG[3])));
  });

  test("first orders: the latest order's own products", async () => {
    await db.update(customers).set({ kind: "lead", leadStage: "first_order", leadSalesType: "direct" } as never).where(eq(customers.id, customerId));
    const older = await callOrder({ [sku[0]]: 1 });
    await db.update(orders).set({ orderedAt: new Date("2026-01-05T04:00:00Z") }).where(eq(orders.id, older));
    await callOrder({ [sku[1]]: 2 });
    setTestUser(admin);
    const row = (await firstOrderDesk(TODAY)).rows.find((r) => r.customerId === customerId)!;
    assert.deepEqual(row.latestOrderProducts, under(REQUESTED_AWAITING, { product: LONG[1], cans: 2 }));
  });

  test("Activity: status in words, every product, amount unchanged", async () => {
    const orderId = await callOrder(Object.fromEntries(sku.map((s, i) => [s, i + 1])));
    await db.update(orders).set({ status: "in_transit", totalAmount: 30_680_00 }).where(eq(orders.id, orderId));
    setTestUser(telecaller);
    const page = await customerTimeline(customerId, {});
    const entry = page.entries.find((e) => e.kind === "Order")!;
    assert.equal(entry.content, "Order in transit");
    assert.equal(entry.meta, "₹30,680");
    assert.equal(entry.actor, "Priya");
    assert.deepEqual(entry.products, under(null, ...LONG.map((product, i) => ({ product, cans: i + 1 }))));
    assert.ok(page.entries.filter((e) => e.kind !== "Order").every((e) => e.products === undefined));
  });

  test("customer record, order threads and My orders see call-saved lines; the handset's reading is unchanged", async () => {
    const orderId = await callOrder({ [sku[0]]: 6 });
    const expected = [{ product: LONG[0], cans: 6 }];
    setTestUser(telecaller);
    const pending = under(REQUESTED_AWAITING, ...expected);
    assert.deepEqual((await customerRecordDetail(customerId, TODAY)).orders[0].products, pending);
    assert.deepEqual((await customerOrderThreads(customerId))[0].products, pending);
    assert.deepEqual((await ordersTakenBy(telecaller.id))[0].products, pending);
    assert.deepEqual((await customerOrderThreads(customerId))[0].lines, expected);
    assert.deepEqual((await ordersTakenBy(telecaller.id))[0].lines, expected);
    assert.deepEqual((await journeysForOrders([orderId])).get(orderId)!.lines, []);
  });

  test("lead screens: orders, timeline entry, stage history", async () => {
    const orderId = await callOrder({ [sku[0]]: 6, [sku[1]]: 2 });
    const silent = await bareOrder();
    const expected = [
      { product: LONG[0], cans: 6 },
      { product: LONG[1], cans: 2 },
    ];
    setTestUser(admin);
    const rows = await leadOrders(customerId);
    const pending = under(REQUESTED_AWAITING, ...expected);
    assert.deepEqual(rows.find((r) => r.id === orderId)!.products, pending);
    assert.deepEqual(rows.find((r) => r.id === silent)!.products, note(PRODUCTS_NOT_RECORDED));

    /* An edit event is keyed `<order>:edit:…` and is the same order's. */
    const [written] = await db.select().from(timelineEvents).where(eq(timelineEvents.sourceRecordId, orderId));
    await db.insert(timelineEvents).values({ ...written, id: id("tle"), sourceRecordId: `${orderId}:edit:1` });
    const events = (await leadTimelinePage(customerId, {})).rows;
    const orderEvents = events.filter((e) => e.eventType === "order");
    assert.equal(orderEvents.length, 2);
    for (const e of orderEvents) assert.deepEqual(e.products, pending);
    assert.equal(orderEvents.find((e) => e.sourceRecordId === orderId)!.summary, written.summary, "stored text is untouched");
    assert.ok(events.filter((e) => e.eventType !== "order").every((e) => e.products === undefined));

    const story = (await leadStream(customerId)).entries.filter((e) => e.kind === "order");
    assert.deepEqual(story.find((e) => e.key === `order:${orderId}`)!.payload.products, pending);
    assert.deepEqual(story.find((e) => e.key === `order:${silent}`)!.payload.products, note(PRODUCTS_NOT_RECORDED));
  });

  test("call history carries the products only on calls that took an order", async () => {
    await callOrder({ [sku[0]]: 6 });
    setTestUser(telecaller);
    const other = await saveInteraction({ customerId, interactionType: "outbound_call", outcome: "casual_talk", idempotencyKey: randomUUID() });
    assert.ok(other.ok, other.ok ? "" : other.error);
    const rows = await listInteractions();
    assert.deepEqual(rows.find((r) => r.produced?.includes("Order"))!.orderProducts, under(REQUESTED_AWAITING, { product: LONG[0], cans: 6 }));
    assert.equal(rows.find((r) => r.id === other.data.interactionId)!.orderProducts, undefined);
  });

  test("the delivery picker names only the ERP order's live lines, and the saved call does not keep them", async () => {
    await erpLine(0, "Ready");
    await erpLine(1, "Cancel");
    setTestUser(telecaller);
    const [order] = await deliveryOrdersFor(customerId);
    assert.equal(order.lines, 2);
    assert.deepEqual(order.products, under(null, { product: LONG[0], cans: 4 }));
    const snapshot = await snapshotFor({ customerId, reason: "delivery_transport", reasonDetail: { erpOrderNo: "5001" } });
    assert.ok(snapshot?.delivery);
    assert.ok(!("products" in snapshot.delivery));
  });

  test("the delivery picker follows the same status rules", async () => {
    await erpLine(0, "Cancel", {}, 6001);
    await erpLine(1, "Cancel", {}, 6001);
    await erpLine(2, "Under Process", { accountsCheck: "Pending" }, 6002);
    await erpLine(3, "Under Process", { accountsCheck: "Declined" }, 6003);
    await erpLine(4, "Ready", {}, 6004);
    await bareOrder([], { source: "erp", status: "cancelled", externalRef: "ERP-6004" });
    setTestUser(telecaller);
    const byNo = new Map((await deliveryOrdersFor(customerId)).map((o) => [o.orderNo, o.products]));
    assert.equal(byNo.size, 4);
    assert.deepEqual(byNo.get(6001), note(ORDER_CANCELLED));
    assert.deepEqual(byNo.get(6002), under(REQUESTED_AWAITING, { product: LONG[2], cans: 4 }));
    assert.deepEqual(byNo.get(6003), under(REQUESTED_DECLINED, { product: LONG[3], cans: 4 }));
    assert.deepEqual(byNo.get(6004), note(ORDER_CANCELLED), "the book's decision stands over the lines");
  });
});

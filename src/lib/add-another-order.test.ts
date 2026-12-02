/**
 * "ADD ANOTHER ORDER", against a real database.
 *
 *   npm run test:integration
 *
 * The button belongs to ONE pending TeleCRM order. What this pins: which rows
 * offer it, that the save is judged against the exact order clicked, that a
 * refusal writes nothing, and that an ordinary Order Received is unchanged.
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
  orders,
  productBrands,
  productFormulations,
  products,
  finishedGoods,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { today } from "@/lib/format";
import { saveInteraction } from "@/lib/services/interaction-service";
import { declineIntake } from "@/lib/erp/order-hub";
import { approveOrder, declineOrder } from "@/lib/services/order-approval-service";
import { customerRecordDetail } from "@/lib/services/customer-record-service";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const TODAY = today();

let telecaller: typeof users.$inferSelect;
let accounts: typeof users.$inferSelect;
let customerId = "";
let otherCustomerId = "";
let productId = "";

async function makeUser(name: string, app: "crm" | "accounts", role: "associate" | "manager") {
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
  await db.insert(appAccess).values({ id: id("app"), userId: row.id, app, role });
  return row;
}

async function makeCustomer(name: string) {
  const [row] = await db
    .insert(customers)
    .values({
      id: id("cus"),
      name,
      contactPerson: "Ramesh",
      phone: testPhone(),
      city: "Nagpur",
      kind: "customer",
      ownerId: telecaller.id,
      salesAmId: telecaller.id,
    })
    .returning();
  return row.id;
}

/** An order taken the ordinary way: Call, Order Received. */
async function takeOrder(extra: Partial<Parameters<typeof saveInteraction>[0]> = {}, forCustomer = customerId) {
  setTestUser(telecaller);
  return saveInteraction({
    customerId: forCustomer,
    interactionType: "order_received",
    outcome: null,
    productQuantities: { [productId]: 6 },
    orderDate: TODAY,
    idempotencyKey: randomUUID(),
    ...extra,
  });
}

async function placed(extra: Partial<Parameters<typeof saveInteraction>[0]> = {}, forCustomer = customerId) {
  const result = await takeOrder(extra, forCustomer);
  assert.ok(result.ok, result.ok ? "" : result.error);
  const [call] = await db.select({ orderId: calls.orderId }).from(calls).where(eq(calls.id, result.data.interactionId));
  assert.ok(call.orderId);
  return call.orderId;
}

/** The rows of the record's Orders tab that draw the button. */
async function offering(forCustomer = customerId) {
  setTestUser(telecaller);
  const detail = await customerRecordDetail(forCustomer, TODAY);
  return detail.orders.filter((o) => o.canAddAnother).map((o) => o.id).sort();
}

const counts = async () => {
  const [row] = (await db.execute(
    sql`select (select count(*)::int from orders) as orders, (select count(*)::int from calls) as calls`,
  )) as unknown as { orders: number; calls: number }[];
  return row;
};

describe("add another order", () => {
  before(() => {
    assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run `npm run test:db` first.");
  });

  beforeEach(async () => {
    await db.execute(sql`
      truncate table calls, orders, reminders, timeline_events, notifications, audit_log,
        products, finished_goods, product_brands, product_formulations, customers, users, app_settings
      restart identity cascade`);
    invalidateConfig();
    await seedConfig();
    telecaller = await makeUser("Priya", "crm", "associate");
    accounts = await makeUser("Deepa", "accounts", "manager");
    customerId = await makeCustomer("Sharma Paints");
    otherCustomerId = await makeCustomer("Verma Hardware");

    const f = id("form");
    const b = id("brand");
    const fg = id("fg");
    productId = id("sku");
    await db.insert(productFormulations).values({ id: f, name: "Nano", slug: "nano" });
    await db.insert(productBrands).values({ id: b, name: "Nano", slug: "nano-b", formulationId: f });
    await db.insert(finishedGoods).values({ id: fg, name: "Nano 5 Liter", slug: "nano-5", brandId: b, formulationId: f, millilitres: 5000 });
    await db.insert(products).values({ id: productId, name: "Nano Thinner - 5 Liter (Loose)", finishedGoodId: fg, brandId: b, formulationId: f, millilitresPerCan: 5000 } as never);
  });

  after(async () => {
    setTestUser(null);
    await db.$client.end();
  });

  test("every pending TeleCRM order offers it, and the row names what was ordered", async () => {
    const a = await placed();
    const b = await placed();
    assert.deepEqual(await offering(), [a, b].sort());

    const detail = await customerRecordDetail(customerId, TODAY);
    assert.deepEqual(detail.orders[0].products.items, [{ product: "Nano Thinner - 5 Liter (Loose)", cans: 6 }]);
    assert.equal(detail.orders[0].products.heading, "Requested — awaiting approval");
  });

  test("every line is returned whole, however long the name or the order", async () => {
    const [first] = await db.select().from(products).where(eq(products.id, productId));
    const names = Array.from(
      { length: 12 },
      (_, i) => `Nano Universal Thinner Extra Long Industrial Grade Number ${String(i + 1).padStart(2, "0")} - 20 Liter (6 Can/Box)`,
    );
    const ids = names.map(() => id("sku"));
    await db.insert(products).values(
      names.map((name, i) => ({ id: ids[i], name, finishedGoodId: first.finishedGoodId, millilitresPerCan: 20000 })) as never,
    );
    await placed({ productQuantities: Object.fromEntries(ids.map((sku, i) => [sku, 1000 + i])) });

    const detail = await customerRecordDetail(customerId, TODAY);
    assert.deepEqual(
      detail.orders[0].products.items,
      names.map((product, i) => ({ product, cans: 1000 + i })),
    );
  });

  test("an order whose book lines carry part cans still draws", async () => {
    const a = await placed();
    await db
      .update(orders)
      .set({ lineItems: [{ product: "Loose thinner", quantity: 2.5, unitPrice: 0, amount: 0 }] })
      .where(eq(orders.id, a));
    const detail = await customerRecordDetail(customerId, TODAY);
    assert.deepEqual(detail.orders[0].products.items, [{ product: "Loose thinner", cans: 2.5 }]);
  });

  test("approving or declining one removes only that order's button", async () => {
    const a = await placed();
    const b = await placed();
    const c = await placed();

    setTestUser(accounts);
    assert.ok((await approveOrder(a)).ok);
    assert.deepEqual(await offering(), [b, c].sort());

    setTestUser(accounts);
    assert.ok((await declineOrder(b, "Over limit")).ok);
    assert.deepEqual(await offering(), [c]);
  });

  test("it makes a separate pending order with its own button", async () => {
    const a = await placed();
    const b = await placed({ addFromOrderId: a });
    assert.notEqual(a, b);
    assert.deepEqual(await offering(), [a, b].sort());

    const [row] = await db.select().from(orders).where(eq(orders.id, b));
    assert.equal(row.customerId, customerId);
    assert.equal(row.deliveryCustomerId, null);
    assert.equal(row.status, "pending_approval");
  });

  test("the exact order is judged: another still pending does not open a decided one", async () => {
    const decided = await placed();
    const stillPending = await placed();
    setTestUser(accounts);
    assert.ok((await approveOrder(decided)).ok);

    const before = await counts();
    const refused = await takeOrder({ addFromOrderId: decided });
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.error, /already been approved/);
    assert.deepEqual(await counts(), before, "a refusal writes no order and no call");

    assert.ok((await takeOrder({ addFromOrderId: stillPending })).ok);
  });

  test("a declined or cancelled order is refused", async () => {
    const declined = await placed();
    setTestUser(accounts);
    assert.ok((await declineOrder(declined, "Over limit")).ok);
    const first = await takeOrder({ addFromOrderId: declined });
    assert.match(first.ok ? "" : first.error, /already been declined/);

    const cancelled = await placed();
    await db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, cancelled));
    const second = await takeOrder({ addFromOrderId: cancelled });
    assert.match(second.ok ? "" : second.error, /cancelled/);
  });

  test("another customer's order, an unknown one, and a non-CRM one are refused", async () => {
    const theirs = await placed({}, otherCustomerId);
    const field = await placed();
    await db.update(orders).set({ source: "mbos" }).where(eq(orders.id, field));
    assert.deepEqual(await offering(), []);

    const before = await counts();
    for (const addFromOrderId of [theirs, "ord_nothing", field]) {
      assert.equal((await takeOrder({ addFromOrderId })).ok, false, addFromOrderId);
    }
    assert.deepEqual(await counts(), before);
  });

  test("a pending row Accounts have already stamped is closed", async () => {
    const a = await placed();
    await db.update(orders).set({ approvedAt: new Date(), approvedById: accounts.id }).where(eq(orders.id, a));
    assert.deepEqual(await offering(), []);
    assert.equal((await takeOrder({ addFromOrderId: a })).ok, false);
  });

  test("only as an order received, billed to the same customer", async () => {
    const a = await placed();
    const call = await takeOrder({
      addFromOrderId: a,
      interactionType: "outbound_call",
      outcome: "order_taken",
      orderDate: undefined,
    });
    assert.equal(call.ok, false);
    assert.equal((await takeOrder({ addFromOrderId: a, billingCustomerId: otherCustomerId })).ok, false);
  });

  test("the same save sent twice answers with the first, even after a decision", async () => {
    const a = await placed();
    const idempotencyKey = randomUUID();
    assert.ok((await takeOrder({ addFromOrderId: a, idempotencyKey })).ok);
    setTestUser(accounts);
    assert.ok((await approveOrder(a)).ok);

    const before = await counts();
    const again = await takeOrder({ addFromOrderId: a, idempotencyKey });
    assert.ok(again.ok);
    assert.equal(again.data.duplicate, true);
    assert.deepEqual(await counts(), before);
  });

  test("with the Order Hub on, it stays offered after the book adopts the row", async () => {
    await db.execute(sql`
      insert into app_settings (key, value, value_type, category, label)
      values ('erp.orders.live', 'true'::jsonb, 'boolean', 'erp', 'The ERP takes the orders')
      on conflict (key) do update set value = excluded.value`);
    invalidateConfig();

    const a = await placed();
    const [intake] = (await db.execute(
      sql`select id from erp_order_intakes where origin_order_id = ${a}`,
    )) as unknown as { id: string }[];
    assert.ok(intake, "the order became a TO");
    assert.deepEqual(await offering(), [a]);

    /* What `makeOrder` and the book write once both checks are made, before
       Accounts have decided. */
    await db.update(orders).set({ source: "erp", externalRef: "ERP-9001" }).where(eq(orders.id, a));
    assert.deepEqual(await offering(), [a]);

    const detail = await customerRecordDetail(customerId, TODAY);
    assert.equal(detail.orders[0].products.items[0]?.cans, 6, "products still named, from the TO");

    setTestUser(accounts);
    const declined = await declineIntake(accounts.id, intake.id, "Over limit");
    assert.ok(declined.ok, declined.ok ? "" : declined.error);
    assert.deepEqual(await offering(), []);
  });

  test("an ordinary Order Received is unaffected by decided orders", async () => {
    const a = await placed();
    setTestUser(accounts);
    assert.ok((await approveOrder(a)).ok);
    const next = await placed();
    assert.deepEqual(await offering(), [next]);
  });
});

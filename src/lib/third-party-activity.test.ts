/**
 * THIRD-PARTY SHOPS: ORDERS AND PAYMENTS ARE ACTIVITY ONLY, and no buying
 * cycle or automatic status. Through the real doors: the handset's sync, the
 * CRM call save, the ledger's receipt entry and the recomputes.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  bills,
  customerDistributors,
  customers,
  mbosUserTerritories,
  orders,
  paymentReceipts,
  products,
  sheetOrderRows,
  sheetSyncRuns,
  timelineEvents,
  users,
} from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import { saveInteraction } from "@/lib/services/interaction-service";
import { recordReceipt } from "@/lib/services/receipt-service";
import { recomputeAllBuyingCycles, recomputeBuyingCycle, recomputeInactivity } from "@/lib/recompute";
import { createIntake, editIntake } from "@/lib/erp/order-hub";
import { projectBillsFromOrders, projectOrders } from "@/lib/services/sheet-projection-service";
import { customerTimelineCounts } from "@/lib/queries";
import { buildBootstrap, type MbosPrincipal } from "@/lib/services/mbos-service";
import type { SyncItem } from "@/lib/mbos/types";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let salesman: typeof users.$inferSelect;
let accounts: typeof users.$inferSelect;
let principal: MbosPrincipal;
let shopId: string;
let distributorId: string;
let skuId: string;

function item(over: Partial<SyncItem> & Pick<SyncItem, "entityType" | "payload">): SyncItem {
  const entityId = over.entityId ?? `mbos_${over.entityType}_${randomUUID()}`;
  return {
    queueId: id("q"),
    entityId,
    op: "create",
    idempotencyKey: `${entityId}:${over.op ?? "create"}:${randomUUID()}`,
    clientCreatedAt: Date.now(),
    ...over,
  };
}

const orderItem = (customerId: string, extra: Record<string, unknown> = {}, over: Partial<SyncItem> = {}) =>
  item({
    entityType: "order",
    payload: { customerId, orderedAt: Date.now(), totalAmountPaise: 120000, lines: [{ productId: skuId, quantityCans: 5, ratePaise: 24000 }], ...extra },
    ...over,
  });

const payItem = (customerId: string, amountPaise = 50000) =>
  item({ entityType: "payment", payload: { customerId, amountPaise, mode: "Cash" } });

const count = async (table: "orders" | "bills" | "payment_receipts" | "third_party_activities") =>
  Number((await db.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.raw(table)}`))[0].n);

const shopRow = async () => (await db.select().from(customers).where(eq(customers.id, shopId)))[0];

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/);
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table payments, payment_receipts, bills, orders, mbos_sync_receipts, mbos_user_territories,
      timeline_events, audit_log, notifications, app_access, customers, users, app_settings, products
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();

  [salesman] = await db
    .insert(users)
    .values({ id: id("usr"), name: "Mahesh", email: `${id("m")}@test.local`, passwordHash: "x", role: "associate", initials: "MP" })
    .returning();
  await db.insert(appAccess).values({ id: id("acc"), userId: salesman.id, app: "field" });
  await db.insert(appAccess).values({ id: id("acc"), userId: salesman.id, app: "crm" });
  await db.insert(mbosUserTerritories).values({ id: id("ut"), userId: salesman.id, kind: "state", region: "Maharashtra" });
  [accounts] = await db
    .insert(users)
    .values({ id: id("usr"), name: "Deepa", email: `${id("d")}@test.local`, passwordHash: "x", role: "manager", initials: "DK" })
    .returning();
  await db.insert(appAccess).values({ id: id("acc"), userId: accounts.id, app: "accounts", role: "manager" });

  distributorId = id("cus");
  shopId = id("cus");
  const base = { city: "Nagpur", territoryRegion: "Maharashtra", ownerId: salesman.id, salesAmId: salesman.id } as const;
  await db.insert(customers).values([
    { id: distributorId, name: "Big Distributor", phone: "9822200001", kind: "customer", ...base },
    { id: shopId, name: "Corner Paint Shop", phone: "9822200002", kind: "customer", thirdParty: true, ...base },
  ]);
  await db.insert(customerDistributors).values({ id: id("cd"), customerId: shopId, distributorCustomerId: distributorId, isPrimary: true });
  [{ id: skuId }] = await db
    .insert(products)
    .values({ id: id("prd"), name: `Nano Thinner 5 L ${randomUUID().slice(0, 6)}`, packing: "Loose", millilitresPerCan: 5000, cansPerBox: 1 })
    .returning({ id: products.id });
  principal = { user: salesman, deviceId: "probe-device", role: "associate", scope: { kind: "own", userIds: [salesman.id] } } as MbosPrincipal;
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("A third-party shop's order is activity only", () => {
  test("the handset order is accepted, and no order, bill or conversion is made", async () => {
    const sent = orderItem(shopId);
    const [r] = await ingestSyncBatch(principal, [sent]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
    assert.equal(await count("orders"), 0);
    assert.equal(await count("bills"), 0);
    assert.equal(await count("third_party_activities"), 1);
    assert.equal((await shopRow()).lastOrderDate, null);

    const events = await db.select().from(timelineEvents).where(eq(timelineEvents.customerId, shopId));
    assert.match(events[0].summary, /not a Mahek sale/);
    assert.equal((await customerTimelineCounts(shopId)).Order, 1);
  });

  test("a resend, an edit and a cancel of it are all accepted", async () => {
    const sent = orderItem(shopId);
    await ingestSyncBatch(principal, [sent]);
    const [again] = await ingestSyncBatch(principal, [{ ...sent, queueId: id("q"), idempotencyKey: id("k") }]);
    assert.equal(again.status, "accepted", JSON.stringify(again));
    const [edit] = await ingestSyncBatch(principal, [
      item({ entityType: "order", entityId: sent.entityId, op: "update", payload: { id: sent.entityId, totalAmountPaise: 0, lines: [{ productId: skuId, quantityCans: 9 }] } }),
    ]);
    assert.equal(edit.status, "accepted", JSON.stringify(edit));
    const [cancel] = await ingestSyncBatch(principal, [
      item({ entityType: "order", entityId: sent.entityId, op: "update", payload: { cancelTo: true, cancelReason: "shop changed mind" } }),
    ]);
    assert.equal(cancel.status, "accepted", JSON.stringify(cancel));
    assert.equal(await count("third_party_activities"), 1);
    assert.equal(await count("orders"), 0);
  });

  test("the salesman is shown it as activity on the handset", async () => {
    const sent = orderItem(shopId);
    await ingestSyncBatch(principal, [sent]);
    const payload = await buildBootstrap(principal);
    const mine = (payload.myOrders as Array<Record<string, unknown>>).find((o) => o.id === sent.entityId);
    assert.equal(mine?.journeyStatus, "Activity only");
    assert.equal(mine?.status, "activity");
  });

  test("billed to the distributor and delivered to the shop, it is an ordinary order", async () => {
    const [r] = await ingestSyncBatch(principal, [orderItem(distributorId, { deliveryCustomerId: shopId })]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
    const [order] = await db.select().from(orders);
    assert.equal(order.customerId, distributorId);
    assert.equal(order.deliveryCustomerId, shopId);
    assert.equal(await count("third_party_activities"), 0);
  });

  test("a CRM call order raises no order and says so", async () => {
    setTestUser(salesman);
    const saved = await saveInteraction({
      customerId: shopId,
      interactionType: "order_received",
      orderDate: new Date().toISOString().slice(0, 10),
      productQuantities: { [skuId]: 5 },
      idempotencyKey: randomUUID(),
    });
    assert.equal(saved.ok, true, saved.ok ? "" : saved.error);
    assert.equal(await count("orders"), 0);
    assert.equal(await count("third_party_activities"), 1);
  });
});

describe("The office's own doors", () => {
  test("an ERP TO billed to a third-party shop cannot go on to an order", async () => {
    const to = await createIntake(accounts.id, {
      origin: "erp",
      orderSource: "Phone",
      orderDate: "2026-12-01",
      godownId: null,
      billingId: shopId,
      takenById: accounts.id,
      lines: [{ skuId, qtyCans: 5, ratePaise: 24000, discountBp: null }],
    });
    const edited = await editIntake(accounts.id, to.id, {}, null);
    assert.equal(edited.ok, false);
    assert.match(edited.ok ? "" : edited.error, /third-party shop/);
  });

  test("the order sheet raises no new order or bill on a third-party shop", async () => {
    await db.update(customers).set({ externalCode: "SHEET:CORNER PAINT SHOP" }).where(eq(customers.id, shopId));
    const [run] = await db
      .insert(sheetSyncRuns)
      .values({ id: id("syn"), source: "order_details", spreadsheetId: "test", tabTitle: "Order Details", mode: "reconcile", status: "ok" })
      .returning();
    await db.insert(sheetOrderRows).values({
      id: id("shr"),
      syncId: run.id,
      rowNumber: 2,
      lineKey: id("line"),
      orderNumber: "7001",
      raw: {},
      rowHash: randomUUID(),
      orderDate: "2026-12-01",
      billingPartyName: "Corner Paint Shop",
      description: "Nano Thinner",
      cans: 5,
      finalAmountPaise: 118000,
    });
    await projectOrders();
    await projectBillsFromOrders();
    assert.equal(await count("orders"), 0);
    assert.equal(await count("bills"), 0);
    assert.equal(await count("third_party_activities"), 1);
  });
});

describe("A third-party shop's payment", () => {
  test("with nothing owed to Mahek is activity, not a receipt, and can be marked deposited", async () => {
    const sent = payItem(shopId);
    const [r] = await ingestSyncBatch(principal, [sent]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
    assert.equal(await count("payment_receipts"), 0);
    assert.equal(await count("third_party_activities"), 1);
    const [dep] = await ingestSyncBatch(principal, [
      item({ entityType: "payment", entityId: sent.entityId, op: "update", payload: { deposited: true } }),
    ]);
    assert.equal(dep.status, "accepted", JSON.stringify(dep));
  });

  test("against a bill already raised to the shop is still a real receipt", async () => {
    await db.insert(bills).values({ id: id("bil"), customerId: shopId, billNo: "OLD-1", billDate: "2026-09-01", amount: 90000, paymentPosition: "stated" });
    const [r] = await ingestSyncBatch(principal, [payItem(shopId)]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
    const [receipt] = await db.select().from(paymentReceipts);
    assert.equal(receipt.customerId, shopId);
    assert.equal(await count("third_party_activities"), 0);
  });

  test("the ledger desk cannot raise a receipt where nothing is owed", async () => {
    setTestUser(accounts);
    const saved = await recordReceipt({
      customerId: shopId,
      amount: 50000,
      receivedAt: "2026-12-01",
      mode: "Cash",
      idempotencyKey: randomUUID(),
    });
    assert.equal(saved.ok, false);
    assert.equal(await count("payment_receipts"), 0);
  });
});

describe("No buying cycle and no automatic status", () => {
  beforeEach(async () => {
    /* Orders from before the shop was marked, a fortnight apart and long ago. */
    for (const [n, day] of ["2026-01-01", "2026-01-15", "2026-01-29"].entries()) {
      await db.insert(orders).values({
        id: id("ord"),
        customerId: shopId,
        source: "external",
        status: "dispatched",
        orderedAt: new Date(`${day}T09:00:00+05:30`),
        totalAmount: 100000 + n,
      });
    }
  });

  test("neither path writes a cycle or marks the shop inactive", async () => {
    await recomputeBuyingCycle(shopId);
    await recomputeAllBuyingCycles();
    await recomputeInactivity();
    const row = await shopRow();
    assert.equal(row.cycleIsDefault, true);
    assert.equal(row.status, "active");
    assert.equal(row.lastOrderDate, "2026-01-29");
  });

  test("the handset is sent no cycle, score, band or inactive status", async () => {
    await db.update(customers).set({ cycleDays: 14, cycleIsDefault: false, status: "inactive", healthScore: 20 }).where(eq(customers.id, shopId));
    const payload = await buildBootstrap(principal);
    const sent = (payload.customers as Array<Record<string, unknown>>).find((c) => c.id === shopId);
    assert.ok(sent);
    assert.equal(sent.cycleDays, null);
    assert.equal(sent.healthBand, null);
    assert.equal(sent.healthScore, null);
    assert.equal(sent.status, "active");
  });
});

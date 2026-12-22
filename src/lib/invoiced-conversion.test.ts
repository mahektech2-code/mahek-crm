import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  appAccess, bills, customers, erpCustomerReturns, erpOrders, orders, paymentReceipts, payments, products, users,
} from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { approveOrder } from "@/lib/services/order-approval-service";
import { countInvoicedOrders } from "@/lib/services/invoiced-orders";
import {
  convertIfNowQualified,
  convertLeadsWithInvoicedOrders,
  meetsConversionRule,
} from "@/lib/services/lead-conversion-service";
import { relationshipStageFor } from "@/lib/relationship-stage";
import { testPhone } from "@/lib/test-phone";

/* A lead converts on its first INVOICED order, and New / Regular Customer is
 * counted from distinct successful invoiced orders. One definition, every door. */

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
let owner: typeof users.$inferSelect, mgr: typeof users.$inferSelect, acct: typeof users.$inferSelect, productId: string;

async function makeUser(name: string, role: "associate" | "manager", app: "crm" | "accounts") {
  const [row] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${randomUUID().slice(0, 8)}@test.local`, phone: testPhone(), passwordHash: "x", role, initials: name.slice(0, 2).toUpperCase() })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app, role });
  return row;
}

const lead = async (over: Partial<typeof customers.$inferInsert> = {}) =>
  (
    await db
      .insert(customers)
      .values({
        id: id("cus"), name: `Lead ${randomUUID().slice(0, 6)}`, contactPerson: "Ganesh", phone: testPhone(), city: "Nashik",
        kind: "lead", leadStage: "prospect", leadSalesType: "direct", leadSource: "manual", customerType: "retailer",
        ownerId: owner.id, leadManagerId: mgr.id, salesManagerId: mgr.id, leadVerifiedAt: new Date(), leadVerifiedById: mgr.id,
        ...over,
      })
      .returning()
  )[0];

const customer = async (over: Partial<typeof customers.$inferInsert> = {}) =>
  lead({ kind: "customer", leadStage: null, leadSalesType: null, ...over });

const row = async (cid: string) => (await db.select().from(customers).where(eq(customers.id, cid)))[0];

async function order(customerId: string, over: Partial<typeof orders.$inferInsert> = {}) {
  const orderId = id("ord");
  await db.insert(orders).values({
    id: orderId, customerId, userId: owner.id, status: "dispatched", totalAmount: 100000, orderedAt: new Date(),
    approvedAt: new Date(), approvedById: acct.id, source: "crm", ...over,
  } as never);
  return orderId;
}
async function bill(customerId: string, orderId: string | null, amount = 100000) {
  const billId = id("bil");
  await db.insert(bills).values({ id: billId, customerId, billNo: `B-${randomUUID().slice(0, 8)}`, orderId, billDate: "2026-12-01", amount });
  return billId;
}
const invoiced = async (customerId: string, over: Partial<typeof orders.$inferInsert> = {}) => {
  const o = await order(customerId, over);
  const b = await bill(customerId, o);
  return { o, b };
};
async function creditNote(customerId: string, billId: string, amount: number) {
  const receiptId = id("rcp");
  const complaint = randomUUID().slice(0, 8);
  await db.insert(paymentReceipts).values({
    id: receiptId, customerId, amount, receivedAt: "2026-12-02", mode: "Adjustment", status: "confirmed", source: "accounts",
    idempotencyKey: `creditnote:${complaint}`,
  } as never);
  await db.insert(payments).values({ id: id("pay"), receiptId, billId, customerId, amount, paidAt: "2026-12-02", mode: "Adjustment" } as never);
}
const count = (cid: string) => countInvoicedOrders(db, cid);

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Integration tests must run against a mahekone_test database.");
});
beforeEach(async () => {
  await db.execute(sql`
    truncate table lead_stage_transitions, mbos_lead_validations, mbos_tasks, notifications, timeline_events,
      audit_log, orders, app_module_access, app_access, customers, products, users, app_settings
    restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  owner = await makeUser("Tara", "associate", "crm");
  mgr = await makeUser("Manoj", "manager", "crm");
  acct = await makeUser("Deepa", "manager", "accounts");
  productId = id("prd");
  await db.insert(products).values({ id: productId, name: "PU Thinner - 20 Liter (Loose)" });
});
after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("what counts as a successful invoiced order", () => {
  test("an approved order with no bill is not invoiced; its bill makes it one", async () => {
    const c = await customer();
    const o = await order(c.id);
    assert.equal(await count(c.id), 0);
    await bill(c.id, o);
    assert.equal(await count(c.id), 1);
  });

  test("several bills on one order count once", async () => {
    const c = await customer();
    const o = await order(c.id);
    await bill(c.id, o);
    await bill(c.id, o);
    assert.equal(await count(c.id), 1);
  });

  test("cancelled and declined orders do not count, even with a bill", async () => {
    const c = await customer();
    await invoiced(c.id, { status: "cancelled" });
    await invoiced(c.id, { status: "declined" });
    await invoiced(c.id, { status: "pending_approval", approvedAt: null });
    assert.equal(await count(c.id), 0);
  });

  test("a credit note covering the whole bill removes the order; a part one does not", async () => {
    const c = await customer();
    const full = await invoiced(c.id);
    const part = await invoiced(c.id);
    await creditNote(c.id, full.b, 100000);
    await creditNote(c.id, part.b, 40000);
    assert.equal(await count(c.id), 1);
    await creditNote(c.id, part.b, 60000);
    assert.equal(await count(c.id), 0);
  });

  test("an ERP order whose every line came back in full is not counted", async () => {
    const c = await customer();
    const o = await order(c.id, { source: "erp", externalRef: "ERP-9101" });
    await bill(c.id, o);
    const erpId = id("eor");
    await db.insert(erpOrders).values({
      id: erpId, orderNo: 9101, orderDate: "2026-12-01", godownId: "erpg_bhiwandi", billingCustomerId: c.id, deliveryCustomerId: c.id,
      skuId: productId, qtyCans: 10,
    } as never);
    assert.equal(await count(c.id), 1);
    const back = (qty: number, no: number) =>
      db.insert(erpCustomerReturns).values({
        id: id("ecr"), returnNo: no, returnDate: "2026-12-05", customerId: c.id, orderId: erpId, skuId: productId, lotFrom: "fg",
        lotCode: "L1", quantity: qty, unit: "Cans", litres: qty, reasonCode: "damaged", status: "open", receivedQty: qty,
        approvedAt: new Date(),
      } as never);
    await back(4, 9201);
    assert.equal(await count(c.id), 1, "a part return leaves the order counting");
    await back(6, 9202);
    assert.equal(await count(c.id), 0, "all ten cans back");
  });

  test("the same sale entered from two sources counts once; two from one source count twice", async () => {
    const c = await customer();
    const at = new Date("2026-12-03T10:00:00+05:30");
    await invoiced(c.id, { source: "crm", totalAmount: 555000, orderedAt: at });
    await invoiced(c.id, { source: "external", totalAmount: 555000, orderedAt: at });
    assert.equal(await count(c.id), 1, "app order and sheet order for one sale");
    await invoiced(c.id, { source: "crm", totalAmount: 555000, orderedAt: at });
    assert.equal(await count(c.id), 2, "a second order from the same source is a second order");
  });
});

describe("the relationship stage is derived from the count", () => {
  test("New at one, Regular at three; never for a lead or a third-party shop", () => {
    const stage = (n: number, over = {}) => relationshipStageFor({ kind: "customer", thirdParty: false, invoicedOrders: n, ...over });
    assert.equal(stage(0), null);
    assert.equal(stage(1), "new");
    assert.equal(stage(2), "new");
    assert.equal(stage(3), "regular");
    assert.equal(stage(5, { thirdParty: true }), null);
    assert.equal(stage(5, { kind: "lead" }), null);
  });
});

describe("one rule for every door", () => {
  test("Accounts approving an order with no bill does not convert; its bill does (the sweep and the shared call)", async () => {
    const l = await lead();
    const o = await order(l.id, { status: "pending_approval", approvedAt: null });
    setTestUser(acct);
    const r = await approveOrder(o);
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    assert.equal((await row(l.id)).kind, "lead", "approved is not invoiced");
    assert.equal(await meetsConversionRule(db, l.id), false);
    await bill(l.id, o);
    assert.equal(await meetsConversionRule(db, l.id), true);
    assert.equal(await convertLeadsWithInvoicedOrders(db, { actorId: null, how: "test sweep" }), 1);
    assert.equal((await row(l.id)).kind, "customer");
    assert.equal(await convertLeadsWithInvoicedOrders(db, { actorId: null, how: "test sweep" }), 0, "idempotent");
  });

  test("an unverified shop lead waits for its manager, whatever is invoiced", async () => {
    const l = await lead({ leadVerifiedAt: null, leadVerifiedById: null, leadStage: "qualification" });
    await invoiced(l.id);
    assert.equal(await convertIfNowQualified(db, l.id, "2026-12-01", null, "t"), false);
    assert.equal((await row(l.id)).kind, "lead");
  });

  test("a distributor keeps its exception: it converts on its second invoiced order", async () => {
    const l = await lead({ leadSalesType: "distributor", leadStage: "qualification", leadVerifiedAt: null, leadVerifiedById: null });
    await invoiced(l.id);
    assert.equal(await convertIfNowQualified(db, l.id, "2026-12-01", null, "t"), false);
    await invoiced(l.id);
    assert.equal(await convertIfNowQualified(db, l.id, "2026-12-01", null, "t"), true);
  });

  test("a third-party shop is never converted by an order", async () => {
    const l = await lead({ thirdParty: true, leadSalesType: "third_party" });
    await invoiced(l.id);
    assert.equal(await convertIfNowQualified(db, l.id, "2026-12-01", null, "t"), false);
    assert.equal((await row(l.id)).kind, "lead");
  });

  test("a converted lead is dated from its first invoiced order", async () => {
    const l = await lead();
    await invoiced(l.id, { orderedAt: new Date("2026-11-20T10:00:00+05:30") });
    await convertLeadsWithInvoicedOrders(db, { actorId: null, how: "t" });
    assert.equal((await row(l.id)).customerSince, "2026-11-20");
  });
});

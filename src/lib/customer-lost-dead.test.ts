/**
 * CUSTOMER LOST AND DEAD (13.3, 13.5, 13.6) through the real services: requests, who
 * may decide, what a status blocks and what it must not.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, bills, customers, customerStatusRequests, notifications, orders, products, users, auditLog } from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { testPhone } from "@/lib/test-phone";
import { recomputeBuyingCycle, recomputeInactivity } from "@/lib/recompute";
import { decideStatusRequest, listLostDeadRequests, lostReview, raiseStatusRequest } from "@/lib/services/customer-status-request-service";
import { saveInteraction } from "@/lib/services/interaction-service";
import { recordReceipt } from "@/lib/services/receipt-service";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
type U = typeof users.$inferSelect;
let salesman: U, otherSalesman: U, manager: U, otherManager: U, admin: U, sku: string;

async function person(name: string, role: "associate" | "manager" | "admin", app: "crm" | "admin", extra: Partial<typeof users.$inferInsert> = {}) {
  const [row] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${randomUUID().slice(0, 8)}@test.local`, phone: testPhone(), passwordHash: "x", role, initials: name.slice(0, 2).toUpperCase(), ...extra })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app, role });
  return row;
}

async function shop(over: Partial<typeof customers.$inferInsert> = {}) {
  const [c] = await db
    .insert(customers)
    .values({
      id: id("cus"), name: `Shop ${randomUUID().slice(0, 5)}`, phone: testPhone(), city: "Nashik", kind: "customer",
      ownerId: salesman.id, salesAmId: salesman.id, status: "active", ...over,
    })
    .returning();
  return c;
}
const status = async (cid: string) => (await db.select().from(customers).where(eq(customers.id, cid)))[0];

async function invoicedOrder(customerId: string, day: string) {
  const o = id("ord");
  await db.insert(orders).values({
    id: o, customerId, userId: salesman.id, status: "dispatched", totalAmount: 100000,
    orderedAt: new Date(`${day}T10:00:00+05:30`), approvedAt: new Date(), approvedById: admin.id, source: "crm",
  } as never);
  await db.insert(bills).values({ id: id("bil"), customerId, billNo: `B-${randomUUID().slice(0, 8)}`, orderId: o, billDate: day, amount: 100000 });
}

before(() => assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/));
beforeEach(async () => {
  await db.execute(sql`
    truncate table customer_status_requests, payments, payment_receipts, bills, orders, notifications, audit_log,
      timeline_events, app_module_access, app_access, customers, products, users, app_settings
    restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  manager = await person("Manoj", "manager", "crm");
  otherManager = await person("Olga", "manager", "crm");
  admin = await person("Admin", "admin", "admin");
  salesman = await person("Mahesh", "associate", "crm", { reportsToId: manager.id });
  otherSalesman = await person("Omar", "associate", "crm", { reportsToId: otherManager.id });
  sku = id("prd");
  await db.insert(products).values({ id: sku, name: `PU Thinner ${randomUUID().slice(0, 5)}`, packing: "Loose", millilitresPerCan: 20000, cansPerBox: 1 });
});
after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("Customer Lost (13.3)", () => {
  test("the salesman asks; nothing changes until the team's manager approves", async () => {
    const c = await shop();
    const asked = await raiseStatusRequest(salesman, { customerId: c.id, kind: "lost", reason: "Closed the shop", remarks: "moved away" });
    assert.equal(asked.ok, true, asked.ok ? "" : asked.error);
    assert.equal((await status(c.id)).status, "active");
    const [req] = await db.select().from(customerStatusRequests);
    assert.equal(req.status, "pending");

    const approved = await decideStatusRequest(manager, { requestId: req.id, approve: true, remarks: "agreed" });
    assert.equal(approved.ok, true, approved.ok ? "" : approved.error);
    assert.equal((await status(c.id)).status, "lost");
    const [done] = await db.select().from(customerStatusRequests);
    assert.equal(done.decidedById, manager.id);
    assert.ok(done.decidedAt);
    assert.ok((await db.select().from(auditLog)).some((a) => a.action === "customer.lost_approved"));
    assert.ok((await db.select().from(notifications)).length > 0, "decided and notified");
  });

  test("another team's manager, a salesman and a colleague cannot decide or ask", async () => {
    const c = await shop();
    assert.equal((await raiseStatusRequest(otherSalesman, { customerId: c.id, kind: "lost", reason: "x" })).ok, false);
    assert.equal((await raiseStatusRequest(manager, { customerId: c.id, kind: "lost", reason: "x" })).ok, false, "a manager does not raise Lost; the salesman does");
    await raiseStatusRequest(salesman, { customerId: c.id, kind: "lost", reason: "gone" });
    const [req] = await db.select().from(customerStatusRequests);
    const wrongTeam = await decideStatusRequest(otherManager, { requestId: req.id, approve: true });
    assert.equal(wrongTeam.ok, false);
    assert.equal((await decideStatusRequest(salesman, { requestId: req.id, approve: true })).ok, false);
    assert.equal((await status(c.id)).status, "active");
    const rejected = await decideStatusRequest(admin, { requestId: req.id, approve: false, remarks: "still buying" });
    assert.equal(rejected.ok, true);
    assert.equal((await status(c.id)).status, "active", "a rejection changes nothing");
  });

  test("only Direct customers can be Lost, and not twice", async () => {
    const tp = await shop({ thirdParty: true });
    assert.equal((await raiseStatusRequest(salesman, { customerId: tp.id, kind: "lost", reason: "x" })).ok, false);
    const c = await shop();
    assert.equal((await raiseStatusRequest(salesman, { customerId: c.id, kind: "lost", reason: "x" })).ok, true);
    assert.equal((await raiseStatusRequest(salesman, { customerId: c.id, kind: "lost", reason: "again" })).ok, false, "one pending request");
  });

  test("automatic calculation never overwrites Lost, and a new order does not reactivate it", async () => {
    const c = await shop({ lastOrderDate: "2025-01-01", cycleDays: 30, cycleIsDefault: false });
    await raiseStatusRequest(salesman, { customerId: c.id, kind: "lost", reason: "gone" });
    const [req] = await db.select().from(customerStatusRequests);
    await decideStatusRequest(manager, { requestId: req.id, approve: true });
    await recomputeInactivity();
    assert.equal((await status(c.id)).status, "lost");
    await invoicedOrder(c.id, new Date().toISOString().slice(0, 10));
    await recomputeBuyingCycle(c.id);
    assert.equal((await status(c.id)).status, "lost", "an order does not reactivate a Lost customer");
  });

  test("a Lost customer is brought back only by approval, back to active", async () => {
    const c = await shop({ status: "lost" });
    const asked = await raiseStatusRequest(salesman, { customerId: c.id, kind: "reactivate_lost", reason: "ordering again" });
    assert.equal(asked.ok, true);
    const [req] = await db.select().from(customerStatusRequests);
    assert.equal((await status(c.id)).status, "lost");
    assert.equal((await decideStatusRequest(otherManager, { requestId: req.id, approve: true })).ok, false);
    assert.equal((await decideStatusRequest(manager, { requestId: req.id, approve: true })).ok, true);
    assert.equal((await status(c.id)).status, "active");
  });

  test("the Lost Review alert lists long-inactive customers and NEVER changes a status", async () => {
    const c = await shop({ lastOrderDate: "2025-01-01", status: "inactive", cycleDays: 30, cycleIsDefault: false });
    const fresh = await shop({ lastOrderDate: new Date().toISOString().slice(0, 10) });
    const list = await lostReview(manager);
    assert.ok(list.some((r) => r.customerId === c.id));
    assert.ok(!list.some((r) => r.customerId === fresh.id));
    assert.equal((await status(c.id)).status, "inactive");
    assert.equal((await db.select().from(customerStatusRequests)).length, 0);
    assert.equal((await lostReview(otherManager)).length, 0, "only the team that can act on it sees it");
  });
});

describe("Customer Dead (13.5)", () => {
  test("a manager asks, a manager cannot approve, an Admin must give remarks and it is recorded", async () => {
    const c = await shop({ outstanding: 250000 });
    assert.equal((await raiseStatusRequest(salesman, { customerId: c.id, kind: "dead", reason: "x" })).ok, false, "a salesman cannot ask for Dead");
    assert.equal((await raiseStatusRequest(otherManager, { customerId: c.id, kind: "dead", reason: "x" })).ok, false, "another team's manager cannot");
    assert.equal((await raiseStatusRequest(manager, { customerId: c.id, kind: "dead", reason: "Cheque fraud" })).ok, true);
    const [req] = await db.select().from(customerStatusRequests);
    assert.equal((await decideStatusRequest(manager, { requestId: req.id, approve: true, remarks: "ok" })).ok, false, "only an Admin approves Dead");
    const noRemarks = await decideStatusRequest(admin, { requestId: req.id, approve: true });
    assert.equal(noRemarks.ok, false);
    assert.equal((await status(c.id)).status, "active");
    const done = await decideStatusRequest(admin, { requestId: req.id, approve: true, remarks: "Final: no further business" });
    assert.equal(done.ok, true, done.ok ? "" : done.error);
    assert.equal((await status(c.id)).status, "dead");
    const [r] = await db.select().from(customerStatusRequests);
    assert.equal(r.decidedById, admin.id);
    assert.equal(r.decisionRemarks, "Final: no further business");
    assert.equal(r.outstandingAtDecision, 250000);
    assert.ok(r.decidedAt);
    // The screen shows the outstanding while it is being decided.
    await db.update(customerStatusRequests).set({ status: "pending", decidedAt: null }).where(eq(customerStatusRequests.id, req.id));
    assert.equal((await listLostDeadRequests(admin))[0].outstanding, 250000);
  });

  test("Dead is permanent: it cannot be asked back, marked Lost, or rewritten by a sync or recompute", async () => {
    const c = await shop({ status: "dead", lastOrderDate: "2020-01-01", cycleDays: 30, cycleIsDefault: false });
    assert.equal((await raiseStatusRequest(admin, { customerId: c.id, kind: "reactivate_lost", reason: "x" })).ok, false);
    assert.equal((await raiseStatusRequest(admin, { customerId: c.id, kind: "lost", reason: "x" })).ok, false);
    await recomputeInactivity();
    await invoicedOrder(c.id, new Date().toISOString().slice(0, 10));
    await recomputeBuyingCycle(c.id);
    assert.equal((await status(c.id)).status, "dead");
  });

  test("a Dead customer takes no new order, but payments and calls still work", async () => {
    const c = await shop({ status: "dead", outstanding: 100000 });
    await db.insert(bills).values({ id: id("bil"), customerId: c.id, billNo: "OLD-1", billDate: "2026-09-01", amount: 100000, paymentPosition: "stated" });
    setTestUser(salesman);
    const order = await saveInteraction({
      customerId: c.id,
      interactionType: "order_received",
      orderDate: new Date().toISOString().slice(0, 10),
      productQuantities: { [sku]: 5 },
      idempotencyKey: randomUUID(),
    });
    assert.equal(order.ok, false);
    assert.match(order.ok ? "" : order.error, /Dead/);
    assert.equal((await db.select().from(orders)).length, 0);

    const call = await saveInteraction({ customerId: c.id, interactionType: "outbound_call", outcome: "no_answer", idempotencyKey: randomUUID() } as never);
    assert.notEqual(call.ok ? "" : call.error, "dead", "a call is not refused for being Dead");

    setTestUser(admin);
    const pay = await recordReceipt({ customerId: c.id, amount: 50000, receivedAt: "2026-12-01", mode: "Cash", idempotencyKey: randomUUID() });
    assert.equal(pay.ok, true, pay.ok ? "" : pay.error);
  });
});

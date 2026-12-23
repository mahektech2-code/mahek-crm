import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, appModuleAccess, bills, customers, orders, products, users } from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { recordLeadValidationCall } from "@/lib/actions/leads";
import { approveOrder } from "@/lib/services/order-approval-service";
import { convertLeadsWithInvoicedOrders } from "@/lib/services/lead-conversion-service";
import { verificationQueue } from "@/lib/services/lead-console-service";
import { CRM_SALES_MANAGER_WORKSPACE } from "@/proxy";
import { setTestWorkspace } from "@/lib/services/crm-sales-manager-scope";
import { testPhone } from "@/lib/test-phone";

/* A direct or third-party lead becomes a customer once BOTH are true: the Sales
 * Manager has verified it and Accounts has approved an order, in either order.
 * And every lead that still owes that verification is on the manager's list. */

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
        ownerId: owner.id, leadManagerId: mgr.id, salesManagerId: mgr.id,
        leadMonthlyVolumeLitres: 300, leadEstimatedPotentialPaise: 9_000_000, leadCompetitor: "Local thinner",
        leadRequiredProductId: productId, leadDecisionMaker: "Owner", gstin: "27ABCDE1234F1Z5", gstVerified: true,
        leadNextAction: "Call", leadNextActionDate: "2099-12-30", leadNextActionOwnerId: mgr.id,
        ...over,
      })
      .returning()
  )[0];

const row = async (leadId: string) => (await db.select().from(customers).where(eq(customers.id, leadId)))[0];
const verify = async (leadId: string) => {
  setTestUser(mgr);
  const r = await recordLeadValidationCall(leadId, { answers: { current_product: "Asian Paints PU" }, outcome: "verified" });
  assert.equal(r.ok, true, r.ok ? "" : r.error);
};
const order = async (customerId: string) => {
  const orderId = id("ord");
  await db.insert(orders).values({ id: orderId, customerId, userId: owner.id, status: "pending_approval", totalAmount: 100000, orderedAt: new Date() } as never);
  return orderId;
};
const approve = async (orderId: string) => {
  setTestUser(acct);
  const r = await approveOrder(orderId);
  assert.equal(r.ok, true, r.ok ? "" : r.error);
  /* An order converts a lead once it is INVOICED, and Accounts' approval is not an invoice: raise the bill, then ask the one shared rule. */
  const [o] = await db.select().from(orders).where(eq(orders.id, orderId));
  await db.insert(bills).values({ id: id("bil"), customerId: o.customerId, billNo: `B-${orderId}`, orderId, billDate: "2026-12-01", amount: 100000 });
  await convertLeadsWithInvoicedOrders(db, { actorId: acct.id, how: "test: bill raised" });
};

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
  await db.update(users).set({ reportsToId: mgr.id }).where(eq(users.id, owner.id));
  productId = id("prd");
  await db.insert(products).values({ id: productId, name: "PU Thinner - 20 Liter (Loose)" });
});
after(async () => {
  setTestUser(null);
  setTestWorkspace(null);
  await db.$client.end();
});

describe("verification and Accounts approval, in either order", () => {
  test("verified first, approved after: a customer", async () => {
    const l = await lead();
    await verify(l.id);
    assert.equal((await row(l.id)).kind, "lead");
    await approve(await order(l.id));
    assert.equal((await row(l.id)).kind, "customer");
  });

  test("approved first, verified after: a customer as well", async () => {
    const l = await lead();
    await approve(await order(l.id));
    assert.equal((await row(l.id)).kind, "lead", "not before the manager has verified it");
    await verify(l.id);
    const after_ = await row(l.id);
    assert.equal(after_.kind, "customer");
    assert.equal(after_.leadStage, "won");
  });

  test("verified, with an order Accounts has not decided yet: still a lead", async () => {
    const l = await lead();
    await order(l.id);
    await verify(l.id);
    assert.equal((await row(l.id)).kind, "lead");
  });

  test("an old unverified lead at Qualified with an approved order: a customer once verified", async () => {
    const l = await lead({ leadStage: "qualification" });
    await approve(await order(l.id));
    assert.equal((await row(l.id)).kind, "lead");
    await verify(l.id);
    assert.equal((await row(l.id)).kind, "customer");
  });
});

describe("the manager's verification list", () => {
  beforeEach(async () => {
    await db.insert(appModuleAccess).values({ id: id("ama"), userId: mgr.id, app: "crm", module: "crm.sales-manager" });
    setTestWorkspace(CRM_SALES_MANAGER_WORKSPACE);
  });
  const listed = async () => {
    setTestUser(mgr);
    return (await verificationQueue("2026-12-17")).rows.map((r) => r.customerId);
  };

  test("holds an old Qualified lead nobody verified, direct or third-party, until it is verified", async () => {
    const direct = await lead({ leadStage: "qualification" });
    const third = await lead({ leadStage: "qualification", leadSalesType: "third_party" });
    const ids = await listed();
    assert.ok(ids.includes(direct.id));
    assert.ok(ids.includes(third.id));
    await verify(direct.id);
    assert.ok(!(await listed()).includes(direct.id));
  });

  test("does not hold one already verified, one approved under the old review, or a distributor", async () => {
    const verified = await lead({ leadStage: "qualification", leadVerifiedAt: new Date(), leadVerifiedById: mgr.id });
    const reviewed = await lead({ leadStage: "qualification", leadQualificationReview: "verified" });
    const distributor = await lead({ leadStage: "qualification", leadSalesType: "distributor" });
    const ids = await listed();
    for (const l of [verified, reviewed, distributor]) assert.ok(!ids.includes(l.id));
  });

  test("still holds an unverified Prospect", async () => {
    const l = await lead();
    assert.ok((await listed()).includes(l.id));
  });
});

/**
 * Nine ways the shop lead flow could be walked round or broken, each driven
 * through the door it happened at: the web actions and `ingestSyncBatch`.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  customers,
  leadStageTransitions,
  mbosDevices,
  mbosLeadValidations,
  mbosTasks,
  mbosUserTerritories,
  bills,
  orders,
  products,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import { advanceLeadStage, recordLeadValidationCall, setLeadSalesType } from "@/lib/actions/leads";
import { migrateProspectiveDistributor } from "@/lib/actions/lead-distributor-migration";
import { convertIfNowQualified } from "@/lib/services/lead-conversion-service";
import type { MbosPrincipal } from "@/lib/services/mbos-service";
import type { SyncItem } from "@/lib/mbos/types";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let salesman: typeof users.$inferSelect;
let seat: typeof users.$inferSelect;
let manager: typeof users.$inferSelect;
let admin: typeof users.$inferSelect;
let productId: string;

async function makeUser(
  name: string,
  role: "associate" | "manager" | "admin",
  apps: ("crm" | "sales" | "field")[],
) {
  const [row] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase()}-${randomUUID().slice(0, 6)}@test.local`,
      phone: testPhone(),
      passwordHash: "x",
      role,
      initials: name.slice(0, 2).toUpperCase(),
    })
    .returning();
  for (const app of apps) await db.insert(appAccess).values({ id: id("aca"), userId: row!.id, app, role });
  return row!;
}

async function makeLead(over: Partial<typeof customers.$inferInsert> = {}) {
  const [row] = await db
    .insert(customers)
    .values({
      id: id("lead"),
      name: `Shop ${randomUUID().slice(0, 6)}`,
      contactPerson: "Ganesh",
      phone: testPhone(),
      city: "Nagpur",
      territoryRegion: "Maharashtra",
      kind: "lead",
      leadSalesType: "direct",
      leadStage: "suspect",
      leadStageSince: "2026-11-01",
      leadSource: "manual",
      customerType: "retailer",
      ownerId: salesman.id,
      salesManagerId: manager.id,
      leadMonthlyVolumeLitres: 300,
      leadEstimatedPotentialPaise: 9_000_000,
      leadCompetitor: "Local thinner",
      leadRequiredProductId: productId,
      leadDecisionMaker: "Owner",
      gstin: "27ABCDE1234F1Z5",
      gstVerified: true,
      ...over,
    })
    .returning();
  return row!;
}

const stored = async (leadId: string) => (await db.select().from(customers).where(eq(customers.id, leadId)))[0]!;
const moves = async (leadId: string) =>
  db.select().from(leadStageTransitions).where(eq(leadStageTransitions.customerId, leadId));

const principalFor = (user: typeof users.$inferSelect) =>
  ({
    user,
    deviceId: "probe-device",
    role: user.role,
    scope: { kind: "own", userIds: [user.id] },
  }) as MbosPrincipal;

async function send(
  user: typeof users.$inferSelect,
  entityType: SyncItem["entityType"],
  entityId: string,
  payload: Record<string, unknown>,
  op: "create" | "update" = "create",
) {
  const [result] = await ingestSyncBatch(principalFor(user), [
    {
      queueId: id("q"),
      entityType,
      entityId,
      op,
      payload,
      idempotencyKey: `${entityId}:${randomUUID()}`,
      clientCreatedAt: Date.now(),
    } as SyncItem,
  ]);
  return result!;
}

async function approvedOrder(customerId: string) {
  const orderId = id("ord");
  await db.insert(orders).values({
    id: orderId,
    customerId,
    totalAmount: 100_000,
    status: "captured",
    orderedAt: new Date(),
    approvedAt: new Date(),
  });
  /* An order converts a lead once it is INVOICED. */
  await db.insert(bills).values({ id: id("bil"), customerId, billNo: `B-${orderId}`, orderId, billDate: "2026-12-01", amount: 100_000 });
  return orderId;
}

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/);
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table lead_stage_transitions, mbos_lead_validations, mbos_tasks, notifications, timeline_events,
      audit_log, mbos_sync_receipts, mbos_user_territories, mbos_devices, orders, app_module_access, app_access,
      customers, products, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  salesman = await makeUser("Mahesh", "associate", ["field"]);
  seat = await makeUser("Sunita", "associate", ["crm", "field"]);
  manager = await makeUser("Vikram", "manager", ["crm", "sales"]);
  admin = await makeUser("Asha", "admin", ["crm", "sales", "field"]);
  await db.update(users).set({ reportsToId: manager.id }).where(eq(users.id, salesman.id));
  for (const u of [salesman, seat]) {
    await db.insert(mbosUserTerritories).values({ id: id("ut"), userId: u.id, kind: "state", region: "Maharashtra" });
  }
  await db.insert(mbosDevices).values({ id: id("dev"), userId: salesman.id, deviceId: "probe-device", active: true });
  productId = id("prd");
  await db.insert(products).values({ id: productId, name: "PU Thinner - 20 Liter (Loose)" });
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("7. moving a distributor lead never skips the verification", () => {
  test("unverified lands on Prospect; verified lands where asked", async () => {
    setTestUser(admin);
    const open = await makeLead({ leadSalesType: "distributor", leadStage: "management_review" });
    const verified = await makeLead({
      leadSalesType: "distributor",
      leadStage: "management_review",
      leadVerifiedAt: new Date(),
    });
    for (const lead of [open, verified]) {
      /* The action's page revalidation has no request here, so its result is
         not asked; the row is what was written. */
      await migrateProspectiveDistributor({
        customerId: lead.id,
        to: "direct",
        stage: "first_order",
        reason: "We invoice them",
      });
    }
    assert.equal((await stored(open.id)).leadStage, "prospect");
    assert.equal((await stored(verified.id)).leadStage, "first_order");
  });
});

describe("8 and 11. conversion", () => {
  test("a lead with no stage is not verified; a third-party shop is never converted by an order", async () => {
    const bare = await makeLead({ leadStage: null });
    const shop = await makeLead({ leadStage: null, thirdParty: true, leadSalesType: "third_party" });
    for (const lead of [bare, shop]) {
      await approvedOrder(lead.id);
      await convertIfNowQualified(db, lead.id, "2026-12-01", admin.id, "order_approved");
    }
    assert.equal((await stored(bare.id)).kind, "lead");
    assert.equal((await moves(bare.id)).length, 0);
    /* Third-party shops are activity only: an order never converts one. */
    assert.equal((await stored(shop.id)).kind, "lead");
    assert.equal((await moves(shop.id)).length, 0);
  });

  test("the history row names the rung it converted from", async () => {
    const lead = await makeLead({ leadStage: "qualification", leadVerifiedAt: new Date() });
    await approvedOrder(lead.id);
    await convertIfNowQualified(db, lead.id, "2026-12-01", admin.id, "order_approved");
    assert.deepEqual((await moves(lead.id)).map((m) => [m.fromStage, m.toStage]), [["qualification", "won"]]);
  });
});

describe("9. a change of sales type leaves the lead on a rung of its new ladder", () => {
  test("distributor to direct comes down to Prospect, with history, and can move again", async () => {
    setTestUser(admin);
    const lead = await makeLead({ leadSalesType: "distributor", leadStage: "commercial_discussion" });
    const r = await setLeadSalesType(lead.id, "direct", "We invoice them");
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    assert.equal((await stored(lead.id)).leadStage, "prospect");
    assert.deepEqual((await moves(lead.id)).map((m) => [m.fromStage, m.toStage, m.salesType]), [
      ["commercial_discussion", "prospect", "distributor"],
    ]);
  });
});

describe("13. a double submit writes once", () => {
  test("two advances at once write one transition", async () => {
    setTestUser(salesman);
    await db.insert(appAccess).values({ id: id("aca"), userId: salesman.id, app: "crm", role: "associate" });
    const lead = await makeLead();
    const move = () =>
      advanceLeadStage({
        customerId: lead.id,
        to: "prospect",
        reasonCode: "regular_requirement",
        nextAction: { action: "Visit again", date: "2026-12-28", ownerId: salesman.id },
      });
    await Promise.all([move(), move()]);
    assert.equal((await moves(lead.id)).length, 1);
  });

  test("two follow-up verifications at once record one call and one task", async () => {
    setTestUser(manager);
    const lead = await makeLead({ leadStage: "prospect" });
    const call = () =>
      recordLeadValidationCall(lead.id, { outcome: "follow_up", answers: {}, followUpNote: "Check the litres" });
    const both = await Promise.all([call(), call()]);
    for (const r of both) assert.equal(r.ok, true, r.ok ? "" : r.error);
    const calls = await db.select().from(mbosLeadValidations).where(eq(mbosLeadValidations.customerId, lead.id));
    const tasks = await db.select().from(mbosTasks).where(eq(mbosTasks.customerId, lead.id));
    assert.equal(calls.length, 1);
    assert.equal(tasks.length, 1);
  });
});

describe("14. a re-sent handset create keeps what has been answered since", () => {
  test("absent fields are left alone and a new GSTIN is unchecked", async () => {
    const lead = await makeLead();
    const create = (extra: Record<string, unknown>) =>
      send(salesman, "lead", lead.id, { name: lead.name, mobile: lead.phone, city: "Nagpur", ...extra });

    let r = await create({});
    assert.equal(r.status, "accepted", JSON.stringify(r));
    let now = await stored(lead.id);
    assert.equal(now.leadSalesType, "direct");
    assert.equal(now.gstin, "27ABCDE1234F1Z5");
    assert.equal(now.gstVerified, true);
    assert.equal(now.leadCompetitor, "Local thinner");
    assert.equal(now.contactPerson, "Ganesh");
    assert.equal(now.leadMonthlyVolumeLitres, 300);

    r = await create({ gstin: "27AAAAA0000A1Z5" });
    assert.equal(r.status, "accepted", JSON.stringify(r));
    now = await stored(lead.id);
    assert.equal(now.gstin, "27AAAAA0000A1Z5");
    assert.notEqual(now.gstVerified, true);
  });
});

describe("15 and 19. verifying from a phone", () => {
  test("a calling desk request is settled by the phone's confirmation", async () => {
    const lead = await makeLead({ prospectRequestState: "awaiting", prospectRequestedAt: new Date(), prospectRequestReason: "regular_requirement" });
    const r = await send(manager, "lead_validation", id("val"), {
      customerId: lead.id,
      reached: true,
      verdict: "confirmed",
    });
    assert.equal(r.status, "accepted", JSON.stringify(r));
    const now = await stored(lead.id);
    assert.equal(now.prospectRequestState, null);
    assert.ok(now.leadVerifiedAt);
    assert.notEqual(now.leadStage, "suspect");
  });

  test("the lead's Sales Manager seat holder may, without the capability", async () => {
    const lead = await makeLead({ leadStage: "prospect", salesManagerId: seat.id });
    const r = await send(seat, "lead_validation", id("val"), {
      customerId: lead.id,
      reached: true,
      verdict: "confirmed",
    });
    assert.equal(r.status, "accepted", JSON.stringify(r));
    assert.ok((await stored(lead.id)).leadVerifiedAt);
  });

  test("somebody who is neither still may not", async () => {
    const lead = await makeLead({ leadStage: "prospect" });
    const r = await send(salesman, "lead_validation", id("val"), {
      customerId: lead.id,
      reached: true,
      verdict: "confirmed",
    });
    assert.equal(r.status, "rejected", JSON.stringify(r));
  });
});

describe("23. an old phone changing the sales type", () => {
  test("the type is taken, the rung is kept and nothing is refused", async () => {
    const lead = await makeLead({ leadStage: "prospect" });
    const r = await send(salesman, "lead", lead.id, { id: lead.id, salesType: "third_party", stage: "suspect" }, "update");
    assert.notEqual(r.status, "rejected", JSON.stringify(r));
    const now = await stored(lead.id);
    assert.equal(now.leadStage, "prospect");
    assert.equal(now.leadSalesType, "third_party");
  });
});

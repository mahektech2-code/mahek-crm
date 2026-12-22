/**
 * DISTRIBUTOR PENDING and ONE DISTRIBUTOR PER SHOP (problem 2, commit a).
 *
 * Through the real doors: the web actions, the handset's sync, the lists and
 * the lead gate. Who may classify is the next commit's file; every web action
 * here is run by an Accounts manager, who may before and after.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, auditLog, customerDistributors, customers, mbosUserTerritories, products, users } from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import { createThirdPartyCustomer } from "@/lib/actions/third-party-customer";
import { addDistributor, convertToThirdParty, removeDistributor, updateDistributor } from "@/lib/actions/third-party";
import { impactReport } from "@/lib/impact/registry";
import { listCustomersPage } from "@/lib/queries";
import { leadGateInput } from "@/lib/services/lead-service";
import { gateTo } from "@/lib/engines/lead-gates";
import type { MbosPrincipal } from "@/lib/services/mbos-service";
import type { SyncItem } from "@/lib/mbos/types";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let telecaller: typeof users.$inferSelect;
let salesman: typeof users.$inferSelect;
let deepa: typeof users.$inferSelect;
let principal: MbosPrincipal;
let distA: string;
let distB: string;
let phoneSeq = 0;
const phone = () => `98222${String(10000 + phoneSeq++)}`;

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

async function shop(thirdParty: boolean, extra: Partial<typeof customers.$inferInsert> = {}) {
  const cid = id("cus");
  await db.insert(customers).values({
    id: cid,
    name: `Shop ${cid.slice(-4)}`,
    phone: phone(),
    kind: "customer",
    city: "Nagpur",
    territoryRegion: "Maharashtra",
    ownerId: salesman.id,
    salesAmId: salesman.id,
    thirdParty,
    ...extra,
  });
  return cid;
}

const links = (customerId: string) =>
  db.select().from(customerDistributors).where(eq(customerDistributors.customerId, customerId));

const pendingIds = async () => (await listCustomersPage({ thirdParty: "nodistributor", perPage: 200 })).rows.map((r) => r.id);
const assignedIds = async () => (await listCustomersPage({ thirdParty: "assigned", perPage: 200 })).rows.map((r) => r.id);
const thirdPartyIds = async () => (await listCustomersPage({ thirdParty: "yes", perPage: 200 })).rows.map((r) => r.id);

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/);
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table third_party_activities, payments, payment_receipts, bills, orders, mbos_sync_receipts,
      mbos_user_territories, timeline_events, audit_log, notifications, app_access, customer_distributors,
      customers, users, app_settings, products
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  const mk = async (name: string, role: "associate" | "manager") =>
    (await db.insert(users).values({ id: id("usr"), name, email: `${id("e")}@test.local`, passwordHash: "x", role, initials: name.slice(0, 2).toUpperCase() }).returning())[0];
  telecaller = await mk("Priya Tele", "associate");
  await db.insert(appAccess).values({ id: id("acc"), userId: telecaller.id, app: "crm", role: "associate" });
  salesman = await mk("Mahesh Field", "associate");
  await db.insert(appAccess).values({ id: id("acc"), userId: salesman.id, app: "field", role: "associate" });
  await db.insert(mbosUserTerritories).values({ id: id("ut"), userId: salesman.id, kind: "state", region: "Maharashtra" });
  deepa = await mk("Deepa Desk", "manager");
  await db.insert(appAccess).values({ id: id("acc"), userId: deepa.id, app: "accounts", role: "manager" });
  distA = await shop(false, { name: "Distributor A" });
  distB = await shop(false, { name: "Distributor B" });
  principal = { user: salesman, deviceId: "probe-device", role: "associate", scope: { kind: "own", userIds: [salesman.id] } } as MbosPrincipal;
  setTestUser(deepa);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("Distributor Pending: saving without one", () => {
  test("1. the web form saves a third-party shop with no distributor", async () => {
    setTestUser(telecaller);
    const r = await createThirdPartyCustomer({
      name: "Corner Paints",
      phone: phone(),
      city: "Nagpur",
      source: "salesman_prospecting",
    });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    const [row] = await db.select().from(customers).where(eq(customers.id, r.ok ? r.data.customerId : ""));
    assert.equal(row.thirdParty, true);
    assert.equal(row.kind, "customer");
    assert.equal((await links(row.id)).length, 0);
    setTestUser(deepa);
    assert.ok((await pendingIds()).includes(row.id), "it is not listed as Distributor Pending");
  });

  test("2. the handset's new shop with no distributor is accepted as Pending", async () => {
    const sent = item({ entityType: "customer", payload: { name: "Handset Shop", phone: phone(), city: "Nagpur", thirdParty: true } });
    const [r] = await ingestSyncBatch(principal, [sent]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
    const [row] = await db.select().from(customers).where(eq(customers.id, sent.entityId));
    assert.equal(row.thirdParty, true);
    assert.equal((await links(row.id)).length, 0);
    assert.ok((await pendingIds()).includes(row.id));
  });

  test("3. an older handset that names a distributor is still accepted, and Assigned (guard)", async () => {
    const sent = item({
      entityType: "customer",
      payload: { name: "Old App Shop", phone: phone(), city: "Nagpur", thirdParty: true, distributorCustomerId: distA },
    });
    const [r] = await ingestSyncBatch(principal, [sent]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
    const l = await links(sent.entityId);
    assert.equal(l.length, 1);
    assert.equal(l[0].distributorCustomerId, distA);
    assert.ok((await assignedIds()).includes(sent.entityId));
  });

  test("a handset lead marked third-party with no distributor is accepted, not refused", async () => {
    const lead = id("cus");
    await db.insert(customers).values({
      id: lead, name: "Field Lead", phone: phone(), kind: "lead", leadStage: "suspect", city: "Nagpur",
      territoryRegion: "Maharashtra", ownerId: salesman.id, salesAmId: salesman.id,
    });
    const [r] = await ingestSyncBatch(principal, [
      item({ entityType: "lead", entityId: lead, op: "update", payload: { name: "Field Lead", mobile: "9822299999", thirdParty: true } }),
    ]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
    const [row] = await db.select().from(customers).where(eq(customers.id, lead));
    assert.equal(row.thirdParty, true);
    assert.equal((await links(lead)).length, 0);
  });

  test("converting a lead with no distributor is allowed and leaves it Pending", async () => {
    const lead = await shop(false, { kind: "lead" });
    const r = await convertToThirdParty({ customerIds: [lead], distributors: [] });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    assert.ok((await pendingIds()).includes(lead));
  });
});

describe("One distributor per shop", () => {
  test("4. a distributor can be assigned to a Pending shop, same customer id", async () => {
    const s = await shop(true);
    const r = await addDistributor({ customerId: s, distributorId: distA });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    assert.equal((await links(s)).length, 1);
    assert.ok((await assignedIds()).includes(s));
    assert.ok(!(await pendingIds()).includes(s));
  });

  test("5. a second distributor is refused", async () => {
    const s = await shop(true);
    assert.equal((await addDistributor({ customerId: s, distributorId: distA })).ok, true);
    const second = await addDistributor({ customerId: s, distributorId: distB });
    assert.equal(second.ok, false, "a second distributor was added");
    assert.match(second.ok ? "" : second.error, /one|change/i);
    assert.equal((await links(s)).length, 1);
  });

  test("the database refuses it too, whatever the application does", async () => {
    const s = await shop(true);
    await db.insert(customerDistributors).values({ id: id("cd"), customerId: s, distributorCustomerId: distA, isPrimary: true });
    await assert.rejects(
      db.insert(customerDistributors).values({ id: id("cd"), customerId: s, distributorCustomerId: distB, isPrimary: false }),
    );
  });

  test("6. changing the distributor replaces the old one and the audit row holds both", async () => {
    const s = await shop(true);
    await addDistributor({ customerId: s, distributorId: distA });
    const [link] = await links(s);
    const r = await updateDistributor({ linkId: link.id, distributorId: distB });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    const now = await links(s);
    assert.equal(now.length, 1);
    assert.equal(now[0].distributorCustomerId, distB);
    const rows = await db.select().from(auditLog).where(eq(auditLog.action, "customer.updateDistributor"));
    assert.equal(rows.length, 1);
    assert.deepEqual((rows[0].beforeState as { distributorId: string }).distributorId, distA);
    assert.deepEqual((rows[0].afterState as { distributorId: string }).distributorId, distB);
  });

  test("7. removing the only distributor is allowed: Pending, and still third-party", async () => {
    const s = await shop(true);
    await addDistributor({ customerId: s, distributorId: distA });
    const [link] = await links(s);
    const impact = await impactReport("crm-distributor-link", link.id);
    assert.ok(impact.ok, impact.ok ? "" : impact.error);
    assert.equal(impact.data.blockers.length, 0);
    const r = await removeDistributor(link.id, { typed: impact.data.confirmWord, fingerprint: impact.data.fingerprint });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    assert.equal((await links(s)).length, 0);
    const [row] = await db.select().from(customers).where(eq(customers.id, s));
    assert.equal(row.thirdParty, true);
    assert.ok((await pendingIds()).includes(s));
  });

  test("8. deactivating the distributor shows its shops as Pending; none becomes Direct", async () => {
    const s = await shop(true);
    await addDistributor({ customerId: s, distributorId: distA });
    assert.ok((await assignedIds()).includes(s));
    await db.update(customers).set({ status: "deactivated" }).where(eq(customers.id, distA));
    assert.ok((await pendingIds()).includes(s), "its shop is not Pending");
    assert.ok(!(await assignedIds()).includes(s));
    const direct = (await listCustomersPage({ thirdParty: "customer", perPage: 200 })).rows.map((r) => r.id);
    assert.ok(!direct.includes(s), "the shop became a direct customer");
    assert.equal((await links(s)).length, 1, "history was deleted");
  });

  test("9. an ineligible distributor is refused: a third-party shop, a lead, a deactivated account (guard)", async () => {
    const s = await shop(true);
    const otherShop = await shop(true);
    const lead = await shop(false, { kind: "lead" });
    const dead = await shop(false, { status: "deactivated" });
    for (const bad of [otherShop, lead, dead]) {
      const r = await addDistributor({ customerId: s, distributorId: bad });
      assert.equal(r.ok, false, `${bad} was accepted as a distributor`);
    }
    assert.equal((await links(s)).length, 0);
  });
});

describe("The lists, the gate and orders", () => {
  test("14. an order for a Pending shop is activity only, no bill (guard)", async () => {
    const s = await shop(true);
    const [{ skuId }] = await db
      .insert(products)
      .values({ id: id("prd"), name: `Nano Thinner 5 L ${randomUUID().slice(0, 6)}`, packing: "Loose", millilitresPerCan: 5000, cansPerBox: 1 })
      .returning({ skuId: products.id });
    const [r] = await ingestSyncBatch(principal, [
      item({
        entityType: "order",
        payload: { customerId: s, orderedAt: Date.now(), totalAmountPaise: 120000, lines: [{ productId: skuId, quantityCans: 5, ratePaise: 24000 }] },
      }),
    ]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
    const n = async (t: string) => Number((await db.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.raw(t)}`))[0].n);
    assert.equal(await n("orders"), 0);
    assert.equal(await n("bills"), 0);
    assert.equal(await n("third_party_activities"), 1);
  });

  test("15. a third-party lead with no distributor is still blocked at the ladder gate (guard)", async () => {
    const lead = await shop(false, { kind: "lead", leadStage: "qualification", leadSalesType: "third_party" });
    const gate = gateTo((await leadGateInput(lead))!, "sample_trial");
    assert.ok(gate.missing.some((c) => c.id === "distributor_named"));
    // And a distributor that has been deactivated no longer counts.
    await db.insert(customerDistributors).values({ id: id("cd"), customerId: lead, distributorCustomerId: distA, isPrimary: true });
    assert.ok(!gateTo((await leadGateInput(lead))!, "sample_trial").missing.some((c) => c.id === "distributor_named"));
    await db.update(customers).set({ status: "deactivated" }).where(eq(customers.id, distA));
    assert.ok(gateTo((await leadGateInput(lead))!, "sample_trial").missing.some((c) => c.id === "distributor_named"));
  });

  test("16. Pending and Assigned add up to every third-party shop", async () => {
    const a = await shop(true);
    const b = await shop(true);
    const c = await shop(true);
    const d = await shop(true);
    await shop(false); // direct: in neither list
    await addDistributor({ customerId: a, distributorId: distA });
    await addDistributor({ customerId: b, distributorId: distB });
    await addDistributor({ customerId: c, distributorId: distA });
    await db.update(customers).set({ status: "deactivated" }).where(eq(customers.id, distA));
    const pending = await pendingIds();
    const assigned = await assignedIds();
    const all = await thirdPartyIds();
    assert.equal(all.length, 4);
    assert.deepEqual([...pending, ...assigned].sort(), [...all].sort());
    assert.deepEqual(assigned, [b]);
    assert.ok(pending.includes(a) && pending.includes(c) && pending.includes(d));
  });
});

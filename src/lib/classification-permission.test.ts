/**
 * ONLY ADMIN AND ACCOUNTS CHANGE DIRECT/THIRD-PARTY AND THE DISTRIBUTOR
 * (problem 2, commit b). A salesman may still CREATE a third-party shop; a
 * handset change to an existing shop is accepted, not applied, and recorded.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, auditLog, customerDistributors, customers, mbosUserTerritories, notifications, syncConflicts, users } from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { canAny, hatsFor } from "@/lib/access-control";
import { ingestSyncBatch } from "@/lib/actions/mbos";
import { createThirdPartyCustomer, linkCustomersAsThirdParty } from "@/lib/actions/third-party-customer";
import { addDistributor, convertToThirdParty, removeDistributor, revertThirdParty, updateDistributor } from "@/lib/actions/third-party";
import type { MbosPrincipal } from "@/lib/services/mbos-service";
import type { SyncItem } from "@/lib/mbos/types";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
type Level = "associate" | "manager" | "admin";
type U = typeof users.$inferSelect;

let crmManager: U;
let salesManager: U;
let telecaller: U;
let accountsManager: U;
let admin: U;
let salesman: U;
let principal: MbosPrincipal;
let distA: string;
let distB: string;
let phoneSeq = 0;
const phone = () => `98333${String(10000 + phoneSeq++)}`;

async function mk(name: string, role: Level, app: "crm" | "sales" | "accounts" | "admin" | "field", level: Level) {
  const [row] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${id("e")}@test.local`, passwordHash: "x", role, initials: name.slice(0, 2).toUpperCase() })
    .returning();
  await db.insert(appAccess).values({ id: id("acc"), userId: row.id, app, role: level });
  return row;
}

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

async function shop(over: Partial<typeof customers.$inferInsert> = {}) {
  const cid = id("cus");
  await db.insert(customers).values({
    id: cid,
    name: `Shop ${cid.slice(-4)}`,
    phone: phone(),
    kind: "lead",
    city: "Nagpur",
    territoryRegion: "Maharashtra",
    ownerId: salesman.id,
    salesAmId: salesman.id,
    ...over,
  });
  return cid;
}

const row = async (cid: string) => (await db.select().from(customers).where(eq(customers.id, cid)))[0];
const links = (cid: string) => db.select().from(customerDistributors).where(eq(customerDistributors.customerId, cid));

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/);
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table third_party_activities, mbos_sync_receipts, mbos_user_territories, sync_conflicts,
      timeline_events, audit_log, notifications, app_access, customer_distributors, customers, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  crmManager = await mk("Vikram CRM", "manager", "crm", "manager");
  salesManager = await mk("Sunil Sales", "manager", "sales", "manager");
  telecaller = await mk("Priya Tele", "associate", "crm", "associate");
  accountsManager = await mk("Deepa Desk", "manager", "accounts", "manager");
  admin = await mk("Ajay Admin", "admin", "admin", "admin");
  salesman = await mk("Mahesh Field", "associate", "field", "associate");
  await db.insert(mbosUserTerritories).values({ id: id("ut"), userId: salesman.id, kind: "state", region: "Maharashtra" });
  distA = await shop({ kind: "customer", name: "Distributor A" });
  distB = await shop({ kind: "customer", name: "Distributor B" });
  principal = { user: salesman, deviceId: "probe-device", role: "associate", scope: { kind: "own", userIds: [salesman.id] } } as MbosPrincipal;
  setTestUser(admin);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("Who may change the classification and the distributor", () => {
  test("10. a CRM manager, a Sales manager and a telecaller are refused, in every door", async () => {
    for (const who of [crmManager, salesManager, telecaller]) {
      setTestUser(who);
      assert.equal(canAny(await hatsFor(who), "customer.classify"), false, `${who.name} holds customer.classify`);

      const lead = await shop();
      assert.equal((await convertToThirdParty({ customerIds: [lead], distributors: [{ distributorId: distA }] })).ok, false, `${who.name} converted a shop`);
      assert.equal((await row(lead)).thirdParty, false);

      const tp = await shop({ thirdParty: true });
      assert.equal((await addDistributor({ customerId: tp, distributorId: distA })).ok, false, `${who.name} named a distributor`);
      assert.equal((await linkCustomersAsThirdParty({ parentId: distA, customerIds: [tp] })).ok, false, `${who.name} linked a shop`);
      assert.equal((await revertThirdParty([tp])).ok, false, `${who.name} reverted a shop`);
      assert.equal((await links(tp)).length, 0);
    }
  });

  test("10b. a change and a removal are refused to a manager once a distributor is there", async () => {
    const tp = await shop({ thirdParty: true });
    setTestUser(accountsManager);
    assert.equal((await addDistributor({ customerId: tp, distributorId: distA })).ok, true);
    const [link] = await links(tp);
    /* In his scope, so the refusal below is the capability and not the book. */
    await db.update(users).set({ reportsToId: crmManager.id }).where(eq(users.id, salesman.id));
    setTestUser(crmManager);
    assert.equal((await updateDistributor({ linkId: link.id, distributorId: distB })).ok, false);
    assert.equal((await removeDistributor(link.id)).ok, false);
    assert.equal((await links(tp))[0].distributorCustomerId, distA);
  });

  test("11. Accounts and Admin may change it", async () => {
    for (const who of [accountsManager, admin]) {
      setTestUser(who);
      const lead = await shop();
      const converted = await convertToThirdParty({ customerIds: [lead], distributors: [{ distributorId: distA }] });
      assert.equal(converted.ok, true, `${who.name}: ${converted.ok ? "" : converted.error}`);
      assert.equal((await row(lead)).thirdParty, true);
      const [link] = await links(lead);
      const changed = await updateDistributor({ linkId: link.id, distributorId: distB });
      assert.equal(changed.ok, true, `${who.name}: ${changed.ok ? "" : changed.error}`);
      const reverted = await revertThirdParty([lead]);
      assert.equal(reverted.ok, true, `${who.name}: ${reverted.ok ? "" : reverted.error}`);
      assert.equal((await row(lead)).thirdParty, false);
    }
  });

  test("12. a salesman and a telecaller may still CREATE a new third-party shop (guard)", async () => {
    setTestUser(telecaller);
    const web = await createThirdPartyCustomer({ name: "New Corner", phone: phone(), city: "Nagpur", source: "salesman_prospecting", parentId: distA });
    assert.equal(web.ok, true, web.ok ? "" : web.error);
    const sent = item({ entityType: "customer", payload: { name: "Field Shop", phone: phone(), city: "Nagpur", thirdParty: true, distributorCustomerId: distA } });
    const [r] = await ingestSyncBatch(principal, [sent]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
    assert.equal((await row(sent.entityId)).thirdParty, true);
    assert.equal((await links(sent.entityId)).length, 1);
  });
});

describe("A handset change to an existing shop", () => {
  test("13. is accepted, not applied, and recorded for Accounts", async () => {
    const lead = await shop({ leadStage: "suspect", leadNotes: "" });
    const [r] = await ingestSyncBatch(principal, [
      item({
        entityType: "lead",
        entityId: lead,
        op: "update",
        payload: { notes: "visited, wants thinner", thirdParty: true, distributorCustomerId: distA },
      }),
    ]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
    const after = await row(lead);
    assert.equal(after.thirdParty, false, "the classification was applied from a handset");
    assert.equal((await links(lead)).length, 0, "a distributor was applied from a handset");
    assert.match(after.leadNotes ?? "", /wants thinner/, "the rest of his work was lost");

    const asked = await db.select().from(syncConflicts).where(eq(syncConflicts.entityId, lead));
    assert.deepEqual(asked.map((c) => c.field).sort(), ["distributor", "third_party"]);
    assert.ok(asked.every((c) => c.decidedById === salesman.id && c.resolvedAt === null));
    const audit = await db.select().from(auditLog).where(and(eq(auditLog.entityId, lead), eq(auditLog.action, "customer.classificationRequested")));
    assert.equal(audit.length, 1);
    const bells = await db.select().from(notifications).where(eq(notifications.userId, accountsManager.id));
    assert.equal(bells.length, 1, "Accounts were not told");
  });

  test("13b. a distributor change on an existing third-party shop is not applied either; a resend records nothing", async () => {
    const tp = await shop({ thirdParty: true, leadStage: "suspect" });
    setTestUser(accountsManager);
    assert.equal((await addDistributor({ customerId: tp, distributorId: distA })).ok, true);
    const send = (extra: Record<string, unknown>) =>
      ingestSyncBatch(principal, [item({ entityType: "lead", entityId: tp, op: "update", payload: { notes: "x", ...extra } })]);

    // Same mark and same distributor, as an old app resends on every edit: nothing to record.
    await send({ thirdParty: true, distributorCustomerId: distA });
    assert.equal((await db.select().from(syncConflicts).where(eq(syncConflicts.entityId, tp))).length, 0);

    // A different one: kept as it was, and recorded.
    await send({ distributorCustomerId: distB });
    assert.equal((await links(tp))[0].distributorCustomerId, distA);
    const asked = await db.select().from(syncConflicts).where(eq(syncConflicts.entityId, tp));
    assert.deepEqual(asked.map((c) => c.field), ["distributor"]);
  });

  test("13c. an Admin who also holds the field app is not held back", async () => {
    await db.insert(appAccess).values({ id: id("acc"), userId: admin.id, app: "field", role: "associate" });
    const lead = await shop({ leadStage: "suspect" });
    const adminPrincipal = { ...principal, user: admin } as MbosPrincipal;
    await db.insert(mbosUserTerritories).values({ id: id("ut"), userId: admin.id, kind: "state", region: "Maharashtra" });
    await db.update(customers).set({ ownerId: admin.id, salesAmId: admin.id }).where(eq(customers.id, lead));
    const [r] = await ingestSyncBatch(adminPrincipal, [
      item({ entityType: "lead", entityId: lead, op: "update", payload: { thirdParty: true, distributorCustomerId: distA } }),
    ]);
    assert.equal(r.status, "accepted", JSON.stringify(r));
    assert.equal((await row(lead)).thirdParty, true);
    assert.equal((await links(lead)).length, 1);
  });
});

/**
 * ONE SHOP, ONE IDENTITY — the nightly check (`account-identity-service.ts`).
 *
 *   A  A half-saved conversion is finished, dated from its own stamp, once
 *   B  A dry run reports it and writes nothing
 *   C  What a person must decide is listed, never written: a direct customer
 *      carrying the mark, a won lead that never converted, a shared phone
 *   D  A third-party shop with an old stage is not a problem — it is the design
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { auditLog, customers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { checkAccountIdentity } from "@/lib/services/account-identity-service";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
let owner: typeof users.$inferSelect;

async function shop(values: Partial<typeof customers.$inferInsert> & { name: string }) {
  const cid = id("cus");
  await db.insert(customers).values({
    id: cid,
    kind: "lead",
    ownerId: owner.id,
    contactPerson: "",
    phone: "",
    city: "Nagpur",
    ...values,
  });
  return cid;
}
const row$ = async (cid: string) => (await db.select().from(customers).where(eq(customers.id, cid)))[0];

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run against mahekone_test.");
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table timeline_events, audit_log, mbos_deletions, orders, customers, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name: "Owner", email: `o-${randomUUID().slice(0, 4)}@t.local`, passwordHash: "x", role: "manager", initials: "OW" })
    .returning();
  owner = u;
  setTestUser(owner);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("A: a half-saved conversion is finished, keeps its date, and is finished once", async () => {
  const stamp = new Date("2026-10-03T06:00:00Z");
  const cid = await shop({ name: "Half Saved Paints", leadStage: "first_order", leadConvertedAt: stamp });

  const r = await checkAccountIdentity();
  assert.equal(r.repaired, 1);
  const after1 = await row$(cid);
  assert.equal(after1.kind, "customer");
  assert.equal(after1.leadStage, "won");
  assert.equal(after1.customerSince, "2026-10-03");
  assert.equal(after1.leadConvertedAt?.toISOString(), stamp.toISOString(), "the stamp is kept, not re-dated");
  assert.equal(after1.salesAmId, owner.id, "the lead's holder carries across");
  const audits = await db.select().from(auditLog).where(eq(auditLog.entityId, cid));
  assert.equal(audits.filter((a) => a.action === "customer.convertedFromLead").length, 1);

  const again = await checkAccountIdentity();
  assert.equal(again.repaired, 0);
  assert.equal(again.halfConverted.length, 0);
});

test("B: a dry run lists the half-saved conversion and writes nothing", async () => {
  const cid = await shop({ name: "Dry Run Paints", leadStage: "first_order", leadConvertedAt: new Date() });
  const r = await checkAccountIdentity({ dryRun: true });
  assert.equal(r.halfConverted.length, 1);
  assert.equal(r.repaired, 0);
  assert.equal((await row$(cid)).kind, "lead");
});

test("C: what needs a person is listed and left as it is", async () => {
  const marked = await shop({ name: "Marked With Nobody Billing", kind: "customer", thirdParty: true });
  const won = await shop({ name: "Won Never Converted", leadStage: "won" });
  const lead = await shop({ name: "Lead Twin", leadStage: "suspect", phone: "+91 98200 11001" });
  const cust = await shop({ name: "Customer Twin", kind: "customer", phone: "9820011001" });

  const r = await checkAccountIdentity();
  assert.deepEqual(r.thirdPartyWithoutParent.map((x) => x.id), [marked]);
  assert.deepEqual(r.wonNeverConverted.map((x) => x.id), [won]);
  assert.equal(r.phoneTwins.length, 1);
  assert.equal(r.phoneTwins[0].lead.id, lead);
  assert.equal(r.phoneTwins[0].customer.id, cust);
  assert.equal(r.repaired, 0);
  assert.equal((await row$(marked)).thirdParty, true);
  assert.equal((await row$(won)).kind, "lead");
});

test("D: a third-party shop that kept its old stage is the design, not a finding", async () => {
  await shop({ name: "Third Party Shop", thirdParty: true, leadStage: "prospect" });
  const r = await checkAccountIdentity();
  assert.equal(r.halfConverted.length + r.thirdPartyWithoutParent.length + r.wonNeverConverted.length + r.phoneTwins.length + r.sharedNumbers.length, 0);
});

test("E: a number on many shops is reported once as a number, not as pairs", async () => {
  for (let i = 0; i < 3; i++) await shop({ name: `Office Lead ${i}`, leadStage: "suspect", phone: "9000000001" });
  for (let i = 0; i < 3; i++) await shop({ name: `Office Customer ${i}`, kind: "customer", phone: "9000000001" });
  const r = await checkAccountIdentity();
  assert.equal(r.phoneTwins.length, 0, "six shops on one number are not nine twins");
  assert.deepEqual(r.sharedNumbers, [{ phone: "9000000001", shops: 6 }]);
});

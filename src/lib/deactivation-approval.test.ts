/**
 * DEACTIVATION AND DO NOT CONTACT NEED THE REQUESTER'S MANAGER (or an admin),
 * through the real actions.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, auditLog, customers, notifications, users } from "@/db/schema";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { setTestUser } from "@/lib/auth";
import { testPhone } from "@/lib/test-phone";
import { decideDeactivation, decideDoNotContact, requestDeactivation, updateCustomer } from "@/lib/actions/crm";
import { customerStatusRequestCount, listCustomerStatusRequests } from "@/lib/queries";
import { decidableStatusRequests } from "@/lib/services/status-approval";
import { saveInteraction } from "@/lib/services/interaction-service";
import { impactReport } from "@/lib/impact/registry";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
type U = typeof users.$inferSelect;
let pranavi: U, pritesh: U, otherManager: U, admin: U;

async function person(name: string, role: "associate" | "manager" | "admin", app: "crm" | "admin", extra: Partial<typeof users.$inferInsert> = {}) {
  const [row] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${randomUUID().slice(0, 8)}@test.local`, phone: testPhone(), passwordHash: "x", role, initials: name.slice(0, 2).toUpperCase(), ...extra })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app, role });
  return row;
}

async function shop() {
  const [c] = await db
    .insert(customers)
    .values({
      id: id("cus"), name: `Shop ${randomUUID().slice(0, 5)}`, phone: testPhone(), city: "Pune", kind: "customer",
      ownerId: pranavi.id, salesAmId: pranavi.id, status: "active",
    })
    .returning();
  return c;
}
const row = async (cid: string) => (await db.select().from(customers).where(eq(customers.id, cid)))[0];

/** Approve the way the screen does: read the impact, type the name. */
async function approve(as: U, cid: string) {
  setTestUser(as);
  const report = await impactReport("crm-customer-deactivate", cid);
  assert.ok(report.ok, report.ok ? "" : report.error);
  return decideDeactivation(cid, true, undefined, { typed: report.data.confirmWord, fingerprint: report.data.fingerprint });
}

const neverCall = (customerId: string) =>
  saveInteraction({
    customerId,
    interactionType: "outbound_call",
    outcome: "not_interested",
    outcomeDetail: { whyNotInterested: "permanently_not_interested", futureOpportunity: "never" },
    idempotencyKey: randomUUID(),
  });

before(() => assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/));
beforeEach(async () => {
  await db.execute(sql`
    truncate table calls, reminders, notifications, audit_log, timeline_events, app_module_access, app_access, customers, users, app_settings
    restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  pritesh = await person("Pritesh", "manager", "crm");
  otherManager = await person("Olga", "manager", "crm");
  admin = await person("Admin", "admin", "admin");
  pranavi = await person("Pranavi", "associate", "crm", { reportsToId: pritesh.id });
});
after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("deactivation", () => {
  test("the request goes to the requester's manager, who alone (with an admin) decides", async () => {
    const c = await shop();
    setTestUser(pranavi);
    assert.equal((await requestDeactivation([c.id], "Not interested")).ok, true);
    assert.equal((await row(c.id)).status, "active", "asking closes nothing");
    const told = await db.select().from(notifications);
    assert.deepEqual(told.map((n) => n.userId), [pritesh.id]);

    setTestUser(pranavi);
    assert.equal((await decideDeactivation(c.id, true)).ok, false, "a telecaller cannot approve");
    setTestUser(otherManager);
    const wrong = await decideDeactivation(c.id, false);
    assert.equal(wrong.ok, false);
    assert.match(wrong.ok ? "" : wrong.error, /Pritesh/);
    assert.equal((await decidableStatusRequests(otherManager)).deactivate.size, 0);
    assert.ok((await decidableStatusRequests(pritesh)).deactivate.has(c.id));

    const done = await approve(pritesh, c.id);
    assert.equal(done.ok, true, done.ok ? "" : done.error);
    assert.equal((await row(c.id)).status, "deactivated");
    assert.equal((await row(c.id)).deactivatedById, pritesh.id);
  });

  test("nobody but an admin decides their own, or deactivates without a request", async () => {
    const c = await shop();
    setTestUser(pritesh);
    assert.equal((await decideDeactivation(c.id, true, "Just close it")).ok, false, "no request behind it");
    await requestDeactivation([c.id], "Closing");
    const own = await decideDeactivation(c.id, true);
    assert.equal(own.ok, false);
    assert.match(own.ok ? "" : own.error, /yourself/);
    assert.equal((await row(c.id)).status, "active");
    assert.equal((await approve(admin, c.id)).ok, true);
  });

  test("a second ask does not move whose manager decides", async () => {
    const c = await shop();
    setTestUser(pranavi);
    await requestDeactivation([c.id], "First");
    setTestUser(otherManager);
    await requestDeactivation([c.id], "Second");
    assert.equal((await row(c.id)).deactivationRequestedById, pranavi.id);
  });
});

describe("never call again", () => {
  test("calls stop at once, and it stays a request until the manager approves", async () => {
    const c = await shop();
    setTestUser(pranavi);
    const saved = await neverCall(c.id);
    assert.equal(saved.ok, true, saved.ok ? "" : saved.error);
    let now = await row(c.id);
    assert.equal(now.doNotContact, true);
    assert.equal(now.dncRequested, true);
    assert.equal(now.dncRequestedById, pranavi.id);
    assert.ok((await db.select().from(notifications)).some((n) => n.userId === pritesh.id && n.title === "Do not contact requested"));

    setTestUser(pritesh);
    assert.ok((await listCustomerStatusRequests()).some((r) => r.kind === "do_not_contact" && r.customerId === c.id));
    assert.equal(await customerStatusRequestCount(), 1);
    setTestUser(otherManager);
    assert.equal((await decideDoNotContact(c.id, true)).ok, false);
    setTestUser(pritesh);
    assert.equal((await decideDoNotContact(c.id, true)).ok, true);
    now = await row(c.id);
    assert.equal(now.doNotContact, true);
    assert.equal(now.dncRequested, false);
    assert.ok((await db.select().from(auditLog)).some((a) => a.action === "customer.do_not_contact_approved"));
  });

  test("turning it down puts the customer back", async () => {
    const c = await shop();
    setTestUser(pranavi);
    await neverCall(c.id);
    setTestUser(pritesh);
    assert.equal((await decideDoNotContact(c.id, false)).ok, true);
    const now = await row(c.id);
    assert.equal(now.doNotContact, false);
    assert.equal(now.dncRequested, false);
  });

  test("it cannot be lifted by editing the customer", async () => {
    const c = await shop();
    setTestUser(pranavi);
    await neverCall(c.id);
    await updateCustomer(c.id, { doNotContact: false });
    assert.equal((await row(c.id)).doNotContact, true);
  });
});

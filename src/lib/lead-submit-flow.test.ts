import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, customers, products, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { advanceLeadStage, recordLeadValidationCall } from "@/lib/actions/leads";
import { submitForVerification } from "@/lib/actions/lead-submit";
import { awaitingManagerCheckSql } from "@/lib/services/lead-console-service";
import { QUAL_NEXT, SUBMIT_NEXT } from "@/lib/qualification-next";
import { PROSPECT_REVIEW_NEXT } from "@/lib/prospect-review";
import { testPhone } from "@/lib/test-phone";

/* ---------------------------------------------------------------------------
 * SUBMIT FOR VERIFICATION and RESUBMIT: a shop Prospect converted on the web is
 * held with its owner; only Submit puts it in front of the manager, and a
 * return takes it back until it is resubmitted. A conversion that does not ask
 * for the hold (every older phone) goes to the manager at once.
 * ------------------------------------------------------------------------- */

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
let owner: typeof users.$inferSelect;
let mgr: typeof users.$inferSelect;
let productId: string;

async function makeUser(name: string, role: "associate" | "manager") {
  const [row] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase().replace(/\W+/g, "")}-${randomUUID().slice(0, 4)}@test.local`,
      phone: testPhone(),
      passwordHash: "x",
      role,
      initials: name.slice(0, 2).toUpperCase(),
    })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app: "crm", role });
  await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app: "sales", role });
  return row;
}

const suspect = async () =>
  (
    await db
      .insert(customers)
      .values({
        id: id("cus"),
        name: `Lead ${randomUUID().slice(0, 6)}`,
        contactPerson: "Ganesh",
        phone: testPhone(),
        city: "Nashik",
        kind: "lead",
        leadStage: "suspect",
        leadSalesType: "direct",
        leadSource: "manual",
        customerType: "retailer",
        ownerId: owner.id,
        leadManagerId: mgr.id,
        salesManagerId: mgr.id,
        leadMonthlyVolumeLitres: 300,
        leadEstimatedPotentialPaise: 9_000_000,
        leadCompetitor: "Local thinner",
        leadRequiredProductId: productId,
        leadDecisionMaker: "Owner",
        gstin: "27ABCDE1234F1Z5",
        gstVerified: true,
      })
      .returning()
  )[0];

const row = async (leadId: string) => (await db.select().from(customers).where(eq(customers.id, leadId)))[0];

const waiting = async (leadId: string) => {
  const rows = (await db.execute(
    sql`select c.id from customers c where c.id = ${leadId} and ${awaitingManagerCheckSql()}`,
  )) as unknown as unknown[];
  return rows.length === 1;
};

async function convert(leadId: string, hold: boolean) {
  setTestUser(owner);
  const r = await advanceLeadStage({
    customerId: leadId,
    to: "prospect",
    reasonCode: "regular_requirement",
    nextAction: { action: "Visit again", date: "2026-12-28", ownerId: owner.id },
    holdForSubmit: hold,
  });
  assert.equal(r.ok, true, r.ok ? "" : r.error);
}

const verify = () => ({ outcome: "verified" as const, answers: { current_product: "Asian Paints PU" } });

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Integration tests must run against a mahekone_test database.");
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table lead_stage_transitions, mbos_lead_validations, mbos_tasks, notifications, timeline_events,
      audit_log, app_module_access, app_access, customers, products, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  owner = await makeUser("Tara Telecaller", "associate");
  mgr = await makeUser("Manoj Manager", "manager");
  await db.update(users).set({ reportsToId: mgr.id }).where(eq(users.id, owner.id));
  productId = id("prd");
  await db.insert(products).values({ id: productId, name: "PU Thinner - 20 Liter (Loose)" });
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("Submit for Verification", () => {
  test("a held Prospect is on no queue and cannot be verified until it is submitted", async () => {
    const lead = await suspect();
    await convert(lead.id, true);
    let now = await row(lead.id);
    assert.ok(now.leadSubmitHeldAt);
    assert.equal(now.leadNextAction, SUBMIT_NEXT);
    assert.equal(now.leadNextActionOwnerId, owner.id);
    assert.equal(await waiting(lead.id), false);

    setTestUser(mgr);
    const early = await recordLeadValidationCall(lead.id, verify());
    assert.equal(early.ok, false);
    assert.equal((await row(lead.id)).leadVerifiedAt, null);

    setTestUser(owner);
    const sent = await submitForVerification(lead.id);
    assert.equal(sent.ok, true, sent.ok ? "" : sent.error);
    now = await row(lead.id);
    assert.equal(now.leadSubmitHeldAt, null);
    assert.ok(now.leadSubmittedAt);
    assert.equal(now.leadNextAction, QUAL_NEXT.verify);
    assert.equal(now.leadNextActionOwnerId, mgr.id);
    assert.equal(await waiting(lead.id), true);
  });

  test("a return takes it off the queue until it is resubmitted, and then it can be approved", async () => {
    const lead = await suspect();
    await convert(lead.id, true);
    await submitForVerification(lead.id);

    setTestUser(mgr);
    const back = await recordLeadValidationCall(lead.id, {
      outcome: "follow_up",
      returnForCorrection: true,
      answers: {},
      followUpNote: "Wrong brand",
    });
    assert.equal(back.ok, true, back.ok ? "" : back.error);
    let now = await row(lead.id);
    assert.ok(now.leadReturnedAt);
    assert.ok(now.leadSubmitHeldAt);
    assert.equal(now.leadNextAction, PROSPECT_REVIEW_NEXT.returned);
    assert.equal(now.leadNextActionOwnerId, owner.id);
    assert.equal(await waiting(lead.id), false);

    setTestUser(owner);
    const again = await submitForVerification(lead.id);
    assert.equal(again.ok, true, again.ok ? "" : again.error);
    assert.equal((await row(lead.id)).leadReturnedAt, null);
    assert.equal(await waiting(lead.id), true);

    setTestUser(mgr);
    const approved = await recordLeadValidationCall(lead.id, verify());
    assert.equal(approved.ok, true, approved.ok ? "" : approved.error);
    now = await row(lead.id);
    assert.ok(now.leadVerifiedAt);
    assert.equal(now.leadStage, "qualification");
  });

  test("an older phone's conversion goes to the manager at once, and a return does not hold it", async () => {
    const lead = await suspect();
    await convert(lead.id, false);
    assert.equal((await row(lead.id)).leadSubmitHeldAt, null);
    assert.equal(await waiting(lead.id), true);

    setTestUser(mgr);
    await recordLeadValidationCall(lead.id, { outcome: "follow_up", returnForCorrection: true, answers: {}, followUpNote: "Check the litres" });
    const now = await row(lead.id);
    assert.ok(now.leadReturnedAt);
    assert.equal(now.leadSubmitHeldAt, null, "nothing at the other end can press Submit");
    assert.equal(await waiting(lead.id), true);

    setTestUser(owner);
    const again = await submitForVerification(lead.id);
    assert.equal(again.ok, true, again.ok ? "" : again.error);
    assert.equal((await row(lead.id)).leadReturnedAt, null);
  });
});

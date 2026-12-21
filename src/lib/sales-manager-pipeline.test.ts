/**
 * The Sales Manager lead pipeline, end to end: reads that are counted in SQL,
 * writes that persist, and authorisation that is the existing model and nothing
 * new.
 *
 * Runs against mahekone_test with the REAL services and the REAL actions — the
 * scope narrowing, the capability checks, the gate engine, the audit log and the
 * timeline are all the real thing, because this feature adds no rule of its own
 * and the way to prove that is to drive the ones that exist.
 *
 * What is pinned, in the order the brief asked for it:
 *
 *   R  the reads: the dashboard's figures are the SAME figures the lead tiles
 *      count, the list is one page of a book and never the whole of it, search
 *      and stage narrow in the database, and a lead outside a manager's
 *      territory is not there to open;
 *   M  every mutation persists, and what the screen is told afterwards is what
 *      the database holds — convert, verify (and its four outcomes, and the
 *      calling desk's request), the qualification checklist and its review, the
 *      whole sample journey, the commitment and the first order, lost, reassign,
 *      next action, communications;
 *   D  the distributor track, through the appointment chain that already exists;
 *   A  authorisation: who can open the module, who may verify or approve, and
 *      the one place read scope and write scope disagree — reported here as a
 *      test rather than fixed, because the brief forbids changing either.
 */
import { getConfig } from "@/lib/config/store";
import { appSettings } from "@/db/schema";
import { erpOrderIntakes } from "@/db/schema";
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  appModuleAccess,
  customers,
  distributorProfiles,
  leadStageTransitions,
  leadVerificationCorrections,
  mbosApprovals,
  mbosDocuments,
  mbosSamples,
  mbosUserTerritories,
  notifications,
  orders,
  products,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { canOpenModule } from "@/lib/access";
import { modulesForApp } from "@/lib/modules";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import {
  advanceLeadStage,
  askForFirstOrder,
  confirmFirstOrder,
  recordCommunication,
  saveLeadQualification,
  saveProspectFields,
  setLeadNextAction,
} from "@/lib/actions/leads";
import { reviewLeadQualification } from "@/lib/actions/lead-qualification-review";
import { QUALIFICATION_ANSWERS } from "@/lib/qualification-fixtures";
import { decideSample, dispatchSample, requestSample } from "@/lib/actions/lead-samples";
import {
  agreeCommercialTerms,
  decideDistributorAppointment,
  recordDistributorAgreement,
  submitForManagementReview,
} from "@/lib/actions/distributor-appointment";
import { bulkReassignLeads, reassignLead } from "@/lib/actions/sales";
import {
  convertProspect,
  markLeadLost,
  declineSampleForLead,
  receiveSampleForLead,
  requestSampleForLead,
  reviewSampleForLead,
  verifyProspect,
} from "@/lib/actions/sales-manager-pipeline";
import {
  pipelineDashboard,
  pipelineFunnel,
  pipelineLead,
  pipelineList,
  pipelineRefs,
} from "@/lib/sales-lead-pipeline/sales-manager-pipeline-service";
import { leadTileCounts } from "@/lib/services/lead-views-service";
import { VERIFICATION_FAILED_CODE } from "@/lib/lead-labels";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const DAY = "2026-09-24";
const YESTERDAY = "2026-09-23";
const NEXT_WEEK = "2026-10-01";
/** Inside the seven days `commitments` calls "due this week". */
const SOON = "2026-09-28";

let manager: typeof users.$inferSelect;
let salesA: typeof users.$inferSelect;
let salesB: typeof users.$inferSelect;
let telecaller: typeof users.$inferSelect;
let boss: typeof users.$inferSelect;
let productId: string;

async function makeUser(
  name: string,
  role: "associate" | "manager" | "admin",
  apps: { app: "sales" | "crm" | "field" | "admin"; role: "associate" | "manager" | "admin" }[],
  reportsToId: string | null = null,
) {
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
      reportsToId,
    })
    .returning();
  for (const a of apps) await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app: a.app, role: a.role });
  return row;
}

/** A lead with the eight Prospect answers already in, so a move is decided by the gate and not by an empty form. */
async function makeLead(over: Partial<typeof customers.$inferInsert> = {}) {
  const [row] = await db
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
      ownerId: salesA.id,
      leadManagerId: manager.id,
      leadStageSince: YESTERDAY,
      leadLastActivityDate: YESTERDAY,
      ...over,
    })
    .returning();
  return row;
}

const fullProspectFields = () => ({
  customerType: "retailer" as const,
  leadMonthlyVolumeLitres: 300,
  leadEstimatedPotentialPaise: 9_000_000,
  leadCompetitor: "Local thinner",
  leadRequiredProductId: productId,
  gstin: "27ABCDE1234F1Z5",
  gstVerified: true,
  contactPerson: "Ganesh",
  leadDecisionMaker: "Owner",
});

/** A lead that has passed verification and answered everything the SAMPLE gate reads, sitting at Qualification. */
async function qualifiedLead(over: Partial<typeof customers.$inferInsert> = {}) {
  return makeLead({
    leadStage: "qualification",
    ...fullProspectFields(),
    leadVerifiedAt: new Date(),
    leadVerifiedById: manager.id,
    leadNextAction: "Go back with the price list",
    leadNextActionDate: NEXT_WEEK,
    leadNextActionOwnerId: manager.id,
    gstin: "27ABCDE1234F1Z5",
    gstVerified: true,
    leadApplication: "Wood polish",
    leadCreditDaysWanted: 30,
    leadBuyer: "Ganesh's brother",
    leadFiguresConfirmedAt: new Date(),
    leadQualification: { ...QUALIFICATION_ANSWERS },
    /* THE MANAGER'S REVIEW IS MANDATORY FOR SAMPLE/TRIAL, so a lead that is
       "ready for a sample" carries a verified one. Tests about the review itself
       override these. */
    leadQualificationReview: "verified",
    leadQualificationReviewedAt: new Date(),
    leadQualificationReviewedById: manager.id,
    ...over,
  });
}

const row = async (leadId: string) => (await db.select().from(customers).where(eq(customers.id, leadId)))[0];

before(async () => {
  assert.match(
    process.env.DATABASE_URL ?? "",
    /mahekone_test/,
    "Integration tests must run against mahekone_test. Run `npm run test:db` first.",
  );
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table lead_stage_transitions, lead_verification_corrections, mbos_lead_validations, mbos_tasks,
      mbos_samples, sample_feedback, mbos_approvals, mbos_documents, distributor_profiles, orders, bills,
      calls, notifications, timeline_events, audit_log, app_module_access, app_access, mbos_user_territories,
      customers, products, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();

  manager = await makeUser("Sales Manager", "manager", [
    { app: "sales", role: "manager" },
    { app: "crm", role: "manager" },
  ]);
  salesA = await makeUser("Salesman A", "associate", [{ app: "field", role: "associate" }], manager.id);
  salesB = await makeUser("Salesman B", "associate", [{ app: "field", role: "associate" }], manager.id);
  telecaller = await makeUser("Tele Caller", "associate", [{ app: "crm", role: "associate" }]);
  boss = await makeUser("Big Boss", "admin", [
    { app: "sales", role: "admin" },
    { app: "admin", role: "admin" },
  ]);
  productId = id("prd");
  await db.insert(products).values({ id: productId, name: "PU Thinner - 20 Liter (Loose)" });
  setTestUser(manager);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

/* ══════════════════════════════════════════════════════════════════ reads */

describe("R — the reads are counted in the database", () => {
  test("the dashboard's figures are the lead tiles' figures, and the manager strip is real", async () => {
    await makeLead({ leadStage: "suspect" });
    await makeLead({ leadStage: "suspect" });
    await makeLead({ leadStage: "prospect", ...fullProspectFields() }); // waiting on verification
    await makeLead({ leadStage: "prospect", ...fullProspectFields(), leadVerifiedAt: new Date() }); // verified
    await makeLead({ leadStage: "sample_trial", ...fullProspectFields() });
    await makeLead({
      leadStage: "negotiation",
      ...fullProspectFields(),
      leadExpectedOrderDate: SOON,
      leadExpectedOrderCans: 40,
    });
    await makeLead({
      leadStage: "lost",
      leadLostReason: VERIFICATION_FAILED_CODE,
      leadStageSince: YESTERDAY,
    });
    await makeLead({
      leadStage: "suspect",
      leadNextAction: "Ring back",
      leadNextActionDate: YESTERDAY,
      leadNextActionOwnerId: manager.id,
    });

    const d = await pipelineDashboard(DAY);
    const tiles = await leadTileCounts(DAY);

    for (const key of ["mine", "today", "overdue", "suspects", "prospects", "sample", "negotiation", "expected", "lost30"] as const) {
      assert.equal(d.book[key], tiles[key], `tile ${key} is the same number the lead tiles count`);
    }
    assert.equal(d.book.suspects, 3);
    assert.equal(d.book.prospects, 2);
    assert.equal(d.book.overdue, 1);
    assert.equal(d.book.lost30, 1);

    assert.equal(d.manager.pendingVerification, 1, "only the unverified prospect waits on a call");
    assert.equal(d.manager.verifiedProspects, 1);
    assert.equal(d.manager.verificationFailed, 1, "the persisted verification_failed closure, not a flag");
    assert.equal(d.manager.negotiationsPending, 1);
    assert.equal(d.manager.awaitingActualOrder, 1, "a promise with no order is still a forecast");
    assert.equal(d.manager.expectedThisWeek, 1);

    assert.equal(d.attention.length, 1);
    assert.equal(d.attention[0].nextAction, "Ring back");
    assert.equal(d.attention[0].nextActionResp, "Sales Manager");
    assert.match(d.greeting, /^Good (morning|afternoon|evening), Sales$/);
    assert.ok(d.funnel.length > 0 && d.funnel.every((f) => typeof f.count === "number"));
  });

  test("the funnel folds a legacy lead onto the rung its stage stands for", async () => {
    await makeLead({ leadStage: "new", leadSalesType: null });
    await makeLead({ leadStage: "suspect" });
    const f = await pipelineFunnel(DAY);
    const suspects = f.direct.find((b) => b.stage === "suspect");
    assert.equal(suspects?.count, 2, "New (legacy) and Suspect are one bar, matching the tile beside it");
  });

  test("the list is ONE PAGE of the book, counted in SQL — never the whole of it", async () => {
    for (let i = 0; i < 60; i++) {
      await makeLead({ name: `Bulk ${String(i).padStart(2, "0")}`, leadStage: i % 2 ? "suspect" : "prospect" });
    }
    const p1 = await pipelineList(DAY, { page: 1, perPage: 25 });
    assert.equal(p1.rows.length, 25);
    assert.equal(p1.total, 60);
    assert.equal(p1.pageCount, 3);
    const p3 = await pipelineList(DAY, { page: 3, perPage: 25 });
    assert.equal(p3.rows.length, 10);
    const ids = new Set([...p1.rows, ...(await pipelineList(DAY, { page: 2, perPage: 25 })).rows, ...p3.rows].map((r) => r.id));
    assert.equal(ids.size, 60, "no lead is on two pages and none on none");

    const beyond = await pipelineList(DAY, { page: 99, perPage: 25 });
    assert.equal(beyond.page, 3, "a hand-typed page is clamped, not an empty screen");
  });

  test("search and stage narrow in the database, and an unmatched search says so", async () => {
    await makeLead({ name: "Zeta Paints", city: "Pune", leadStage: "prospect" });
    await makeLead({ name: "Alpha Hardware", city: "Nashik", leadStage: "suspect" });
    const byName = await pipelineList(DAY, { q: "zeta" });
    assert.deepEqual(byName.rows.map((r) => r.name), ["Zeta Paints"]);
    assert.equal(byName.listTotal, 2, "the whole book is still said, so a filter that empties the table says what it emptied");
    const byStage = await pipelineList(DAY, { stage: "suspect" });
    assert.deepEqual(byStage.rows.map((r) => r.name), ["Alpha Hardware"]);
    const none = await pipelineList(DAY, { q: "no such shop" });
    assert.equal(none.rows.length, 0);
    assert.equal(none.total, 0);
  });

  test("the overdue view is the overdue tile's list", async () => {
    await makeLead({ name: "Late One", leadNextAction: "Ring", leadNextActionDate: YESTERDAY, leadNextActionOwnerId: manager.id });
    await makeLead({ name: "On Time", leadNextAction: "Ring", leadNextActionDate: NEXT_WEEK, leadNextActionOwnerId: manager.id });
    const list = await pipelineList(DAY, { view: "overdue" });
    assert.deepEqual(list.rows.map((r) => r.name), ["Late One"]);
    assert.equal(list.total, list.book.overdue);
    /* the prototype's own URL is a view under another name */
    assert.equal((await pipelineList(DAY, { due: "overdue" })).total, 1);
  });

  test("a lost lead is a Lost row with no rung, and a legacy lead says 'not set' rather than guessing", async () => {
    await makeLead({ name: "Gone", leadStage: "lost", leadLostReason: "price" });
    await makeLead({ name: "Old", leadStage: "contacted", leadSalesType: null });
    const rows = (await pipelineList(DAY, {})).rows;
    const gone = rows.find((r) => r.name === "Gone")!;
    assert.equal(gone.lost, true);
    assert.equal(gone.stage, null);
    const old = rows.find((r) => r.name === "Old")!;
    assert.equal(old.salesType, null);
    assert.equal(old.lost, false);
  });

  test("the record: real fields, a real gate, real capabilities — and a missing id is not found", { skip: "Retired for direct and third-party leads: the Qualification checklist and its separate review were replaced by the Sales Manager verification call (PR #1404)." }, async () => {
    const lead = await qualifiedLead();
    const found = await pipelineLead(lead.id, DAY);
    assert.ok(found);
    const l = found.lead;
    assert.equal(l.id, lead.id);
    assert.equal(l.owner, "Salesman A");
    assert.equal(l.ownerId, salesA.id);
    assert.equal(l.manager, "Sales Manager");
    assert.equal(l.product, "PU Thinner - 20 Liter (Loose)");
    assert.equal(l.customerType, "retailer");
    assert.equal(l.stage, "qualification");
    assert.equal(l.gate.kind, "requestSample", "every sample condition is met, so the engine's own verdict opens it");
    assert.equal(l.caps.canVerify, true);
    assert.equal(l.caps.canApproveSample, true);
    assert.equal(l.qualItems.length, 7);
    assert.ok(l.qualItems.every((q) => q.done), "the checklist is the engine's — and it agrees with the gate");
    assert.deepEqual(l.orders, []);

    assert.equal(await pipelineLead(id("cus"), DAY), null, "an id that is not a lead is not found");
  });

  test("a checklist that is short says which conditions, from the engine, and draws the checklist button", { skip: "Retired for direct and third-party leads: the Qualification checklist and its separate review were replaced by the Sales Manager verification call (PR #1404)." }, async () => {
    const lead = await qualifiedLead({ leadQualification: { next_step: "Call after the trial", next_step_date: "2026-12-01" } });
    const l = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(l.gate.kind, "qualify");
    assert.ok(l.qualItems.some((q) => !q.done));
    assert.ok(l.qualItems.every((q) => !q.tickable), "the Sales Manager reads answers; nothing on her checklist is a tick");
    assert.equal(l.qualItems.find((q) => q.id === "price_discussed")!.done, false);
    assert.equal(l.qualItems.find((q) => q.id === "next_step_dated")!.done, true, "what was answered is shown, for the read-through");
  });

  test("a regional manager cannot open a lead outside the patch, and the list does not draw it", async () => {
    const north = await makeUser("North Man", "associate", [{ app: "field", role: "associate" }], manager.id);
    const south = await makeUser("South Man", "associate", [{ app: "field", role: "associate" }], manager.id);
    const inRegion = await makeLead({ name: "In Gujarat", ownerId: north.id, territoryRegion: "Gujarat" });
    await db.update(customers).set({ salesAmId: north.id }).where(eq(customers.id, inRegion.id));
    const outside = await makeLead({ name: "In Kerala", ownerId: south.id, territoryRegion: "Kerala" });
    await db.update(customers).set({ salesAmId: south.id }).where(eq(customers.id, outside.id));

    const regional = await makeUser("Regional Man", "manager", [{ app: "sales", role: "manager" }]);
    await db.insert(mbosUserTerritories).values({ id: id("ter"), userId: regional.id, kind: "region", region: "Gujarat" });
    setTestUser(regional);

    assert.equal(await pipelineLead(outside.id, DAY), null);
    assert.ok(await pipelineLead(inRegion.id, DAY));
    const names = (await pipelineList(DAY, {})).rows.map((r) => r.name);
    assert.ok(names.includes("In Gujarat"));
    assert.ok(!names.includes("In Kerala"));
  });

  test("the reference lists are configuration and real users, not typed into a screen", async () => {
    const refs = await pipelineRefs();
    assert.ok(refs.lostReasons.length > 0);
    assert.ok(refs.failureReasons.length > 0);
    assert.ok(refs.sampleReasons.length > 0);
    const ids = new Set(refs.salesmen.map((s) => s.id));
    assert.ok(ids.has(salesA.id) && ids.has(salesB.id), "salesmen can be given a lead");
    assert.ok(ids.has(telecaller.id), "and so can a telecaller - every active CRM or Salesman App person");
    assert.equal(refs.salesmen.length, ids.size, "each person once, by id");
    assert.equal(refs.me.id, manager.id);
  });
});

/* ═══════════════════════════════════════════════════════════════ mutations */

describe("M — every mutation persists, and the screen is told what the database holds", () => {
  test("convert: saves the answers, moves the rung, and sets the verification call as the next action", async () => {
    const lead = await makeLead({ leadStage: "suspect" });
    const r = await convertProspect({
      customerId: lead.id,
      reasonCode: "regular_requirement",
      fields: {
        customerType: "retailer",
        monthlyLitres: 300,
        potentialPaise: 9_000_000,
        competitor: "Local thinner",
        requiredProductId: productId,
        gstin: "27ABCDE1234F1Z5",
      },
    });
    assert.equal(r.ok, true, r.ok ? "" : r.error);

    const after = await row(lead.id);
    assert.equal(after.leadStage, "prospect");
    assert.equal(after.customerType, "retailer");
    assert.equal(after.leadMonthlyVolumeLitres, 300);
    assert.equal(after.leadNextAction, "Manager verification call");
    assert.equal(after.leadNextActionOwnerId, manager.id);

    const moves = await db.select().from(leadStageTransitions).where(eq(leadStageTransitions.customerId, lead.id));
    assert.equal(moves.length, 1);
    assert.equal(moves[0].toStage, "prospect");
    assert.equal(moves[0].reasonCode, "regular_requirement");

    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.stage, "prospect");
    assert.equal(rec.gate.kind, "awaitingVerification", "she asked for it herself, so somebody above her verifies - she is not offered the call");
  });

  test("convert refuses with the gate's own words, and the answers already typed are kept", async () => {
    const lead = await makeLead({ leadStage: "suspect" });
    const r = await convertProspect({
      customerId: lead.id,
      reasonCode: "regular_requirement",
      fields: { monthlyLitres: 120 }, // no customer type, no potential, no product ...
    });
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /saved, but the move to Prospect was refused/i);
    const after = await row(lead.id);
    assert.equal(after.leadStage, "suspect", "a refused move does not move the rung");
    assert.equal(after.leadMonthlyVolumeLitres, 120, "the figures somebody typed are real and are kept");
  });

  test("convert with an unknown reason is refused by the configured list, not by a literal", async () => {
    const lead = await makeLead({ leadStage: "suspect", ...fullProspectFields() });
    const r = await convertProspect({ customerId: lead.id, reasonCode: "made_up_reason", fields: {} });
    assert.equal(r.ok, false);
    assert.equal((await row(lead.id)).leadStage, "suspect");
  });

  test("verify (verified): stores the call, opens Qualification", async () => {
    const lead = await makeLead({
      leadStage: "prospect",
      ...fullProspectFields(),
      leadNextAction: "Manager verification call",
      leadNextActionDate: DAY,
      leadNextActionOwnerId: manager.id,
    });
    await db.insert(leadStageTransitions).values({
      id: id("lst"),
      customerId: lead.id,
      fromStage: "suspect",
      toStage: "prospect",
      kind: "passed",
      reasonCode: "regular_requirement",
    });
    const r = await verifyProspect({
      customerId: lead.id,
      outcome: "verified",
      answers: { current_product: "Asian Paints PU", visited: "Yes", explained: "Yes", genuine_interest: "Yes", ready_for_trial: "No" },
      corrections: [],
    });
    assert.equal(r.ok, true, r.ok ? "" : r.error);

    const after = await row(lead.id);
    assert.ok(after.leadVerifiedAt, "the verification is a stored fact");
    assert.equal(after.leadVerifiedById, manager.id);
    assert.equal(after.leadStage, "qualification");

    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.verification.done, true);
    assert.equal(rec.verification.result, "verified");
    assert.equal(rec.verification.visitedConfirmed, true);
    assert.equal(rec.verification.readyForTrial, false);
    assert.equal(rec.verification.by, "Sales Manager");
  });

  test("verified with corrections: a real correction row, the lead's own value untouched, and the label derived", async () => {
    const lead = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    const r = await verifyProspect({
      customerId: lead.id,
      outcome: "verified",
      expectCorrections: true,
      answers: { current_product: "Asian Paints PU", visited: "Yes", explained: "Yes" },
      corrections: [{ field: "competitor", original: "Local thinner", corrected: "Asian Paints", reason: "Shop said so on the phone" }],
    });
    assert.equal(r.ok, true, r.ok ? "" : r.error);

    const rows = await db.select().from(leadVerificationCorrections).where(eq(leadVerificationCorrections.customerId, lead.id));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].field, "competitor");
    assert.equal(rows[0].verdict, "corrected");
    assert.equal((await row(lead.id)).leadCompetitor, "Local thinner", "the salesman's answer stays beside the shop's");

    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.verification.result, "verified_with_corrections");
    assert.equal(rec.verificationCorrections?.[0].corrected, "Asian Paints");
  });

  test("'verified with corrections' with nothing corrected is refused before anything is written", async () => {
    const lead = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    const r = await verifyProspect({ customerId: lead.id, outcome: "verified", expectCorrections: true, answers: { current_product: "Asian Paints PU" }, corrections: [] });
    assert.equal(r.ok, false);
    assert.equal((await row(lead.id)).leadVerifiedAt, null);
  });

  test("verify (follow-up) needs a sentence, closes nothing, and lands a task on the salesman", async () => {
    const lead = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    const bare = await verifyProspect({ customerId: lead.id, outcome: "follow_up", answers: {}, corrections: [] });
    assert.equal(bare.ok, false);

    const ok = await verifyProspect({
      customerId: lead.id,
      outcome: "follow_up",
      answers: {},
      corrections: [],
      followUpNote: "The owner was away — call again after lunch.",
    });
    assert.equal(ok.ok, true, ok.ok ? "" : ok.error);
    const after = await row(lead.id);
    assert.equal(after.leadStage, "prospect", "a follow-up closes nothing");
    assert.equal(after.leadVerifiedAt, null);
    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.verification.result, "followup_required");
  });

  test("verify (failed): closes the lead as lost with the fixed reason, and the dashboard counts it", async () => {
    const lead = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    const refs = await pipelineRefs();

    const noFinding = await verifyProspect({ customerId: lead.id, outcome: "not_qualified", answers: {}, corrections: [], followUpNote: "Denied any visit" });
    assert.equal(noFinding.ok, false, "a failure with no finding behind it is refused");

    const r = await verifyProspect({
      customerId: lead.id,
      outcome: "not_qualified",
      answers: { visited: "No" },
      corrections: [],
      followUpNote: "The shop says nobody visited.",
      failureReasonCode: refs.failureReasons[0].code,
    });
    assert.equal(r.ok, true, r.ok ? "" : r.error);

    const after = await row(lead.id);
    assert.equal(after.leadStage, "lost");
    assert.equal(after.leadLostReason, VERIFICATION_FAILED_CODE);

    const d = await pipelineDashboard(DAY);
    assert.equal(d.manager.verificationFailed, 1);
    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.lost?.reason, VERIFICATION_FAILED_CODE);
    assert.equal(rec.verification.result, "verification_failed");
  });

  test("the calling desk's Prospect request: a verified call is what promotes it", async () => {
    const lead = await makeLead({
      leadStage: "suspect",
      ...fullProspectFields(),
      prospectRequestState: "awaiting",
      prospectRequestedAt: new Date(),
      prospectRequestReason: "regular_requirement",
      leadNextAction: "Sales manager verification",
      leadNextActionDate: DAY,
      leadNextActionOwnerId: manager.id,
    });
    const before = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(before.deskRequest, true);
    assert.equal(before.gate.kind, "verify");
    assert.equal((await pipelineDashboard(DAY)).manager.pendingVerification, 1, "the request waits in the same queue");

    const r = await verifyProspect({ customerId: lead.id, outcome: "verified", answers: { current_product: "Asian Paints PU", visited: "Yes" }, corrections: [] });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    const after = await row(lead.id);
    assert.notEqual(after.leadStage, "suspect", "verification is what makes the request a Prospect");
    assert.ok(after.leadVerifiedAt);
  });

  test("qualification: ticks persist and merge, and the manager's review is recorded and holds the lead", { skip: "Retired for direct and third-party leads: the Qualification checklist and its separate review were replaced by the Sales Manager verification call (PR #1404)." }, async () => {
    const lead = await qualifiedLead({ leadQualification: { next_step: "Call after the trial", next_step_date: "2026-12-01" } });
    const before = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(before.qualItems.find((q) => q.id === "price_discussed")!.done, false);

    const rest = Object.fromEntries(Object.entries(QUALIFICATION_ANSWERS).filter(([k]) => k !== "next_step" && k !== "next_step_date"));
    const saved = await saveLeadQualification(lead.id, rest);
    assert.equal(saved.ok, true, saved.ok ? "" : saved.error);
    assert.deepEqual(
      Object.keys((await row(lead.id)).leadQualification ?? {}).sort(),
      Object.keys(QUALIFICATION_ANSWERS).sort(),
      "a patch merges — it does not erase last week's answers",
    );
    const after = (await pipelineLead(lead.id, DAY))!.lead;
    assert.ok(after.qualItems.every((q) => q.done));
    assert.equal(after.gate.kind, "requestSample");

    const noNote = await reviewLeadQualification({ customerId: lead.id, verdict: "incomplete" });
    assert.equal(noNote.ok, false, "a refusal has to say what to do");
    const rev = await reviewLeadQualification({ customerId: lead.id, verdict: "incomplete", note: "Ask about the credit again." });
    /* That action calls `revalidatePath` outside a try, which throws with no
       request around it — after the write. What matters here is that the write
       landed, and the assertions below read it back from the database. */
    assert.ok(rev.ok || /static generation store/.test(rev.error), rev.ok ? "" : rev.error);
    const held = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(held.qualReview?.verdict, "incomplete");
    assert.equal(held.qualReview?.note, "Ask about the credit again.");
    assert.equal(held.gate.kind, "qualify", "a negative review holds the gate shut, and says why");
    assert.match(held.gate.kind === "qualify" ? (held.gate.note ?? "") : "", /marked this qualification incomplete/i);
  });

  test("the whole sample journey, each step a real row and each gate the engine's", async () => {
    const lead = await qualifiedLead();

    const asked = await requestSampleForLead({ customerId: lead.id, productId, sendingDate: "2099-12-31", sendingMode: "courier" });
    assert.equal(asked.ok, true, asked.ok ? "" : asked.error);
    let rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.stage, "sample_trial", "asking for a sample puts the lead at Sample / Trial — by the gate, not by fiat");
    assert.equal(rec.sample?.state, "requested");
    assert.equal(rec.gate.kind, "approveSample", "a manager holding sample.approve is offered the decision");

    const noReason = await decideSample(rec.sample!.id, { approve: false });
    assert.equal(noReason.ok, false, "a refusal needs a reason");
    /* A double-click: one decision lands, the other writes nothing. */
    const approvals = await Promise.all([decideSample(rec.sample!.id, { approve: true }), decideSample(rec.sample!.id, { approve: true })]);
    assert.equal(approvals.filter((r) => r.ok).length, 1, JSON.stringify(approvals));
    const decidedRows = (await db.execute(sql`select count(*)::int as n from audit_log where action = 'sample.approved' and entity_id = ${rec.sample!.id}`)) as unknown as { n: number }[];
    assert.equal(Number(decidedRows[0].n), 1, "one decision on the record, not two");
    rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.sample?.state, "approved");
    assert.equal(rec.gate.kind, "markDispatched");

    const dispatches = await Promise.all([
      dispatchSample(rec.sample!.id, { courierName: "Blue Dart", trackingNumber: "BD123", expectedDeliveryDate: NEXT_WEEK }),
      dispatchSample(rec.sample!.id, { courierName: "Blue Dart", trackingNumber: "BD123", expectedDeliveryDate: NEXT_WEEK }),
    ]);
    assert.equal(dispatches.filter((r) => r.ok).length, 1, JSON.stringify(dispatches));
    rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.sample?.state, "dispatched");
    assert.equal(rec.sample?.courier, "Blue Dart");
    assert.equal(rec.sample?.docket, "BD123");
    assert.equal(rec.gate.kind, "markReceived");

    const received = await receiveSampleForLead({ customerId: lead.id, sampleId: rec.sample!.id });
    assert.equal(received.ok, true, received.ok ? "" : received.error);
    rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.sample?.state, "received");
    assert.ok(rec.sample?.receivedAt);
    /* Step 2 happens INSIDE the one Sample / Trial rung: receipt moves the sample, never the lead. */
    /* Receipt puts the lead on its own rung: Sample received & review. */
    assert.equal(rec.stage, "sample_review");
    assert.equal(rec.gate.kind, "sampleReview");

    const blank = await reviewSampleForLead({ customerId: lead.id, sampleId: rec.sample!.id, fields: {}, trialOutcome: "approved" });
    assert.equal(blank.ok, false, "a review that says nothing is refused");
    const reviewed = await reviewSampleForLead({
      customerId: lead.id,
      sampleId: rec.sample!.id,
      fields: { quality: "Matched their benchmark" },
      trialOutcome: "approved",
    });
    assert.equal(reviewed.ok, true, reviewed.ok ? "" : reviewed.error);
    rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.stage, "sample_review", "the review is written on Sample received & review; Negotiation is its own move");
    assert.equal(rec.gate.kind, "moveToNegotiation", "an approved trial is what opens the commercial conversation");
    assert.equal(rec.gate.kind === "moveToNegotiation" && rec.gate.disabled, false);
    assert.equal(rec.sample?.feedbackRecorded, true);
    assert.equal(rec.sample?.trialOutcome, "approved");
    assert.match(rec.sample?.feedback ?? "", /Matched their benchmark/);
  });

  test("Sample requested? No starts no sample and is written on the lead's history", async () => {
    const lead = await qualifiedLead();
    const no = await declineSampleForLead({ customerId: lead.id });
    assert.equal(no.ok, true, no.ok ? "" : no.error);
    assert.equal((await db.select().from(mbosSamples).where(eq(mbosSamples.customerId, lead.id))).length, 0, "no sample row");
    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.sample, undefined, "Step 2 has nothing to be about, so it stays locked");
  });

  test("Step 1 stores the planned day and mode without approving, dispatching or receiving anything", async () => {
    const lead = await qualifiedLead();
    const asked = await requestSample(lead.id, { productId, sendingDate: "2099-12-31", sendingMode: "hand_delivery" });
    assert.equal(asked.ok, true, asked.ok ? "" : asked.error);
    const s = (await db.select().from(mbosSamples).where(eq(mbosSamples.customerId, lead.id)))[0];
    assert.equal(s.plannedSendDate, "2099-12-31");
    assert.equal(s.sendingMode, "hand_delivery");
    assert.equal(s.state, "requested");
    assert.equal(s.dispatchedAt, null);
    assert.equal(s.receivedAt, null);
    assert.equal(s.quantityCans, null, "removed questions are never invented");
    assert.equal(s.application, null);
    assert.equal(s.reasonCode, null);
  });

  test("Step 1 refuses a missing date, a missing mode, a third mode and a past date", async () => {
    const lead = await qualifiedLead();
    const bad = [
      { productId, sendingMode: "courier" },
      { productId, sendingDate: "2099-12-31" },
      { productId, sendingDate: "2099-12-31", sendingMode: "post" },
      { productId, sendingDate: "2001-01-01", sendingMode: "courier" },
    ] as never[];
    for (const input of bad) {
      const r = await requestSample(lead.id, input);
      assert.equal(r.ok, false, JSON.stringify(input));
    }
    assert.equal((await db.select().from(mbosSamples).where(eq(mbosSamples.customerId, lead.id))).length, 0);
  });

  test("a hand delivery needs no courier or docket; a courier still does", async () => {
    const lead = await qualifiedLead();
    await requestSample(lead.id, { productId, sendingDate: "2099-12-31", sendingMode: "hand_delivery" });
    const s = (await db.select().from(mbosSamples).where(eq(mbosSamples.customerId, lead.id)))[0];
    await decideSample(s.id, { approve: true });
    const ok = await dispatchSample(s.id, { courierName: "", trackingNumber: "", expectedDeliveryDate: NEXT_WEEK });
    assert.equal(ok.ok, true, ok.ok ? "" : ok.error);

    const other = await qualifiedLead();
    await requestSample(other.id, { productId, sendingDate: "2099-12-31", sendingMode: "courier" });
    const c = (await db.select().from(mbosSamples).where(eq(mbosSamples.customerId, other.id)))[0];
    await decideSample(c.id, { approve: true });
    const refused = await dispatchSample(c.id, { courierName: "", trackingNumber: "", expectedDeliveryDate: NEXT_WEEK });
    assert.equal(refused.ok, false, "a courier dispatch with no docket is still refused");
  });

  test("the review is locked until the sample is received, and only Approved opens Negotiation", async () => {
    const lead = await qualifiedLead();
    await requestSampleForLead({ customerId: lead.id, productId, sendingDate: "2099-12-31", sendingMode: "courier" });
    const s = (await db.select().from(mbosSamples).where(eq(mbosSamples.customerId, lead.id)))[0];
    const early = await reviewSampleForLead({ customerId: lead.id, sampleId: s.id, fields: { quality: "Looks fine" }, trialOutcome: "approved" });
    assert.equal(early.ok, false, "Sample Received = No keeps the review shut");
    await decideSample(s.id, { approve: true });
    await dispatchSample(s.id, { courierName: "Blue Dart", trackingNumber: "BD9", expectedDeliveryDate: NEXT_WEEK });
    await receiveSampleForLead({ customerId: lead.id, sampleId: s.id });
    const gone = await reviewSampleForLead({ customerId: lead.id, sampleId: s.id, fields: { drying: "Fast" }, trialOutcome: "approved" });
    assert.equal(gone.ok, false, "a question that is no longer asked is not an answer");
    const more = await reviewSampleForLead({ customerId: lead.id, sampleId: s.id, fields: { quality: "Try on teak" }, trialOutcome: "more_testing" });
    assert.equal(more.ok, true, more.ok ? "" : more.error);
    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.stage, "sample_review");
    assert.notEqual(rec.gate.kind, "moveToNegotiation", "More Testing Required does not advance the lead");
    assert.equal(rec.gate.kind, "requestSample", "another sample may be asked for; there is no lifetime limit");
  });

  test("a rejected trial has to say why, and an unapproved sample cannot be dispatched", async () => {
    const lead = await qualifiedLead();
    await requestSample(lead.id, { productId, sendingDate: "2099-12-31", sendingMode: "courier" });
    const waiting = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(waiting.stage, "sample_trial", "every door that asks for a sample moves the rung the same way");
    assert.equal(waiting.gate.kind, "approveSample", "a request in flight is never offered a second request");
    const s = (await db.select().from(mbosSamples).where(eq(mbosSamples.customerId, lead.id)))[0];
    const early = await dispatchSample(s.id, { courierName: "DTDC", trackingNumber: "X1", expectedDeliveryDate: NEXT_WEEK });
    assert.equal(early.ok, false, "the godown cannot pack what nobody approved");
  });

  test("negotiation: a commitment is a forecast, and confirming the first order creates a REAL order for Accounts", async () => {
    const lead = await qualifiedLead({ leadStage: "negotiation" });
    const before = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(before.gate.kind, "askOrder");

    const commitment = await askForFirstOrder(lead.id, {
      answers: { product: "PU Thinner", quantity: "450 Litres", when: NEXT_WEEK },
      expectedDate: NEXT_WEEK,
      expectedCans: 22,
    });
    assert.equal(commitment.ok, true, commitment.ok ? "" : commitment.error);
    let rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.commitment?.expectedOrderDate, NEXT_WEEK);
    assert.equal(rec.commitment?.cans, 22);
    assert.equal(rec.commitment?.confirmed, true);
    assert.deepEqual(rec.orders, [], "a forecast is not an order");
    assert.equal(rec.gate.kind, "confirmOrder");
    assert.match(rec.gate.kind === "confirmOrder" ? rec.gate.note : "", /pending approval/i, "the screen says a real order is created");

    const noRef = await confirmFirstOrder(lead.id, { orderedOn: DAY, valuePaise: 4_500_000, reference: "" });
    assert.equal(noRef.ok, false);
    const placed = await confirmFirstOrder(lead.id, { orderedOn: DAY, valuePaise: 4_500_000, reference: "PO-7781", cans: 22 });
    assert.equal(placed.ok, true, placed.ok ? "" : placed.error);

    const real = await db.select().from(orders).where(eq(orders.customerId, lead.id));
    assert.equal(real.length, 1);
    assert.equal(real[0].status, "pending_approval", "it goes to Accounts like every other order");
    assert.equal(real[0].totalAmount, 4_500_000);

    rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.orders.length, 1);
    assert.equal(rec.orders[0].status, "pending_approval");
    assert.equal(rec.orders[0].amountPaise, 4_500_000);
  });

  test("no stage jump gets past the manager's verification", async () => {
    for (const to of ["negotiation", "first_order", "delivery", "payment", "second_order", "customer"] as const) {
      const lead = await makeLead({ leadStage: "prospect", leadSalesType: "direct", ...fullProspectFields() });
      const r = await advanceLeadStage({
        customerId: lead.id,
        to,
        nextAction: { action: "Call them", date: SOON, ownerId: lead.ownerId! },
      });
      assert.equal(r.ok, false, to);
      const after = await row(lead.id);
      assert.equal(after.kind, "lead", to);
      assert.equal(after.leadStage, "prospect", to);
    }
  });

  test("no override makes a lead a customer", async () => {
    const lead = await qualifiedLead({ leadStage: "payment" });
    const reason = (await getConfig())["leads.overrideReasons"][0].code;
    const r = await advanceLeadStage({ customerId: lead.id, to: "second_order", override: { reasonCode: reason } });
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /cannot be passed by override/);
    assert.equal((await row(lead.id)).kind, "lead");
  });

  test("with the ERP taking orders, Confirm order opens a temporary order", async () => {
    await db
      .insert(appSettings)
      .values({ key: "erp.orders.live", value: true, valueType: "boolean", category: "erp", label: "The ERP takes the orders" })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: true } });
    invalidateConfig();
    try {
      const lead = await qualifiedLead({ leadStage: "negotiation" });
      const bare = await confirmFirstOrder(lead.id, { orderedOn: DAY, valuePaise: 600_000, reference: "PO-1", cans: 20 });
      assert.equal(bare.ok, false, "a temporary order needs a catalogue product");
      const placed = await confirmFirstOrder(lead.id, { orderedOn: DAY, valuePaise: 600_000, reference: "PO-1", cans: 20, productId, unitPricePaise: 30_000 });
      assert.equal(placed.ok, true, placed.ok ? "" : placed.error);
      const [order] = await db.select().from(orders).where(eq(orders.customerId, lead.id));
      const [to] = await db.select().from(erpOrderIntakes).where(eq(erpOrderIntakes.originOrderId, order.id));
      assert.ok(to, "a TO stands behind the order");
      assert.equal(order.orderNo, `TO-${to.toNo}`);
    } finally {
      await db.execute(sql`delete from app_settings where key = 'erp.orders.live'`);
      invalidateConfig();
    }
  });

  test("a day with no size is recorded as an expected order and not called a commitment", async () => {
    const lead = await qualifiedLead({ leadStage: "negotiation" });
    const r = await askForFirstOrder(lead.id, { answers: { product: "PU Thinner" }, expectedDate: SOON });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.commitment?.confirmed, false);
    assert.equal(rec.gate.kind, "askOrder", "there is still nothing to confirm");
    assert.equal((await pipelineDashboard(DAY)).manager.expectedThisWeek, 1, "a forecast date still counts as awaited");
  });

  test("lost: a Prospect closes through the ordinary door, and a Suspect answers Not-a-Prospect with the decision mark", async () => {
    const prospect = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    const r = await markLeadLost({ customerId: prospect.id, reasonCode: "price", note: "Too dear" });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    const gone = await row(prospect.id);
    assert.equal(gone.leadStage, "lost");
    assert.equal(gone.leadLostReason, "price");
    const rec = (await pipelineLead(prospect.id, DAY))!.lead;
    assert.equal(rec.lost?.reasonLabel.length ? true : false, true);
    assert.equal(rec.stage, "prospect", "a lost lead keeps the rung it was lost at");
    assert.equal(rec.gate.kind, "closed");

    const suspect = await makeLead({ leadStage: "suspect" });
    const s = await markLeadLost({ customerId: suspect.id, reasonCode: "price" });
    assert.equal(s.ok, true, s.ok ? "" : s.error);
    assert.ok((await row(suspect.id)).leadSuspectDecidedAt, "the question is not asked again tomorrow");

    const bogus = await markLeadLost({ customerId: (await makeLead()).id, reasonCode: "not_a_reason" });
    assert.equal(bogus.ok, false, "the reason list is configuration");
  });

  test("reassign: persists for a salesman AND a telecaller, notifies, and refuses an unknown account", async () => {
    const lead = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    const r = await reassignLead({ leadId: lead.id, salesmanId: salesB.id });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    assert.equal((await row(lead.id)).ownerId, salesB.id);
    assert.equal((await pipelineLead(lead.id, DAY))!.lead.owner, "Salesman B");

    const toTelecaller = await reassignLead({ leadId: lead.id, salesmanId: telecaller.id });
    assert.equal(toTelecaller.ok, true, toTelecaller.ok ? "" : toTelecaller.error);
    assert.equal((await row(lead.id)).ownerId, telecaller.id, "a telecaller is given it, by id");
    const told = await db.select().from(notifications).where(eq(notifications.userId, telecaller.id));
    assert.ok(told.some((n) => n.href === `/crm/leads/${lead.id}`), "told, with a web route they can open");

    const bad = await reassignLead({ leadId: lead.id, salesmanId: "usr_does_not_exist" });
    assert.equal(bad.ok, false, "an id that is nobody is refused");
    assert.equal((await row(lead.id)).ownerId, telecaller.id, "nothing moved");
  });

  test("reassign to a salesman with NO area says it will not show on the handset; with an area it will", async () => {
    const fresh = await makeUser("Fresh Salesman", "associate", [{ app: "field", role: "associate" }], manager.id);
    const lead = await makeLead({ leadStage: "prospect", ...fullProspectFields() });

    const noArea = await reassignLead({ leadId: lead.id, salesmanId: fresh.id });
    assert.equal(noArea.ok, true, noArea.ok ? "" : noArea.error);
    assert.equal((await row(lead.id)).ownerId, fresh.id, "assigned either way");
    assert.match(noArea.ok ? (noArea.message ?? "") : "", /will NOT show on their Salesman App handset/);

    await db.insert(mbosUserTerritories).values({ id: id("ter"), userId: fresh.id, kind: "state", region: "Maharashtra" });
    const other = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    const withArea = await reassignLead({ leadId: other.id, salesmanId: fresh.id });
    assert.equal(withArea.ok, true, withArea.ok ? "" : withArea.error);
    assert.match(withArea.ok ? (withArea.message ?? "") : "", /reaches their Salesman App handset at the next sync/);
  });

  test("bulk reassign: a telecaller and a salesman are each accepted, an unknown id is refused", async () => {
    const a = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    const b = await makeLead({ leadStage: "prospect", ...fullProspectFields() });

    const toTelecaller = await bulkReassignLeads({ leadIds: [a.id], salesmanId: telecaller.id });
    assert.equal(toTelecaller.ok, true, toTelecaller.ok ? "" : toTelecaller.error);
    assert.equal((await row(a.id)).ownerId, telecaller.id);

    const toSalesman = await bulkReassignLeads({ leadIds: [b.id], salesmanId: salesB.id });
    assert.equal(toSalesman.ok, true, toSalesman.ok ? "" : toSalesman.error);
    assert.equal((await row(b.id)).ownerId, salesB.id);

    const bad = await bulkReassignLeads({ leadIds: [a.id], salesmanId: "usr_does_not_exist" });
    assert.equal(bad.ok, false);
    assert.equal((await row(a.id)).ownerId, telecaller.id, "nothing moved");
  });

  test("next action: persists with its owner, and refuses an owner who cannot sign in", async () => {
    const lead = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    const r = await setLeadNextAction(lead.id, { action: "Send the price list", date: NEXT_WEEK, ownerId: salesA.id, outcome: "A yes" });
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.nextAction, "Send the price list");
    assert.equal(rec.nextActionDate, NEXT_WEEK);
    assert.equal(rec.nextActionResp, "Salesman A");
    assert.equal(rec.expectedOutcome, "A yes");

    await db.update(users).set({ active: false }).where(eq(users.id, salesB.id));
    const bad = await setLeadNextAction(lead.id, { action: "x", date: NEXT_WEEK, ownerId: salesB.id });
    assert.equal(bad.ok, false);
    assert.equal((await pipelineLead(lead.id, DAY))!.lead.nextActionResp, "Salesman A");
  });

  test("communications: each press is a counted timeline row, and moves nothing", async () => {
    const lead = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    const noDoc = await recordCommunication(lead.id, { actionCode: "price_list" });
    assert.equal(noDoc.ok, false, "a send that names no document is refused — so the screen must not draw it enabled");
    assert.deepEqual((await pipelineLead(lead.id, DAY))!.lead.commDocs, {}, "nothing published, so no send button is offered");

    const docId = id("mdoc");
    await db.insert(mbosDocuments).values({ id: docId, title: "Price list Sept", category: "price_list", active: true });
    const withDoc = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(withDoc.commDocs.price_list?.id, docId);
    for (let i = 0; i < 2; i++) {
      const sent = await recordCommunication(lead.id, { actionCode: "price_list", documentId: docId });
      assert.equal(sent.ok, true, sent.ok ? "" : sent.error);
    }
    const call = await recordCommunication(lead.id, { actionCode: "call" });
    assert.equal(call.ok, true, "a call needs no document");
    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.comms.price_list, 2, "counted over the whole history, so the badge cannot undercount");
    assert.equal(rec.stage, "prospect");
    assert.ok(rec.timeline.length >= 2);
    assert.ok(rec.timeline.every((t) => t.d && t.title));
  });

  test("a stage that is refused is not moved, and the refusal is the engine's sentence", async () => {
    const lead = await makeLead({ leadStage: "prospect", ...fullProspectFields() }); // unverified
    const r = await advanceLeadStage({ customerId: lead.id, to: "qualification" });
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /not open yet/i);
    assert.equal((await row(lead.id)).leadStage, "prospect");
    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.gate.kind, "verify", "the screen offers the step that unlocks it");
  });

  test("saveProspectFields refuses a made-up customer type", async () => {
    const lead = await makeLead();
    const bad = await saveProspectFields(lead.id, { customerType: "spaceship" as never });
    assert.equal(bad.ok, false);
  });
});

/* ═════════════════════════════════════════════════════════ the distributor */

describe("D — the distributor track runs through the appointment chain that exists", () => {
  async function distributorCandidate() {
    const lead = await makeLead({
      name: "Sharma Distributors",
      leadSalesType: "distributor",
      leadStage: "qualification",
      ...fullProspectFields(),
      leadVerifiedAt: new Date(),
      leadNextAction: "Send for review",
      leadNextActionDate: NEXT_WEEK,
      leadNextActionOwnerId: manager.id,
    });
    await db.insert(distributorProfiles).values({
      id: id("dpr"),
      customerId: lead.id,
      gstVerified: true,
      panNumber: "ABCDE1234F",
      panVerified: true,
      businessAddressVerified: true,
      businessType: "Wholesale",
      yearsInBusiness: 12,
      decisionMaker: "Mr Sharma",
      hasDealerNetwork: true,
      activeDealerCount: 40,
      territoryCovered: "Nashik",
      citiesCovered: "Nashik, Dhule",
      salesTeamSize: 6,
      deliveryCapability: "Own trucks",
      hasWarehouse: true,
      storageCapacityLitres: 20000,
      productPortfolio: "Paints",
      competitorBrands: "Asian",
      monthlyPotentialPaise: 90_000_000,
      initialOrderPotentialPaise: 20_000_000,
      investmentCapacityPaise: 50_000_000,
      expectedMonthlyPurchasePaise: 30_000_000,
      creditDaysRequired: 30,
      creditLimitRequiredPaise: 5_000_000,
      proposedTerritory: "North Maharashtra",
      existingDistributorChecked: true,
      territoryConflict: false,
      exclusivityRequested: false,
      initialStockCommitmentPaise: 10_000_000,
      monthlyPurchaseCommitmentPaise: 8_000_000,
      dealerDevelopmentCommitment: "Ten new dealers",
      expectedStartDate: NEXT_WEEK,
    });
    return lead;
  }

  test("the candidate is drawn with its profile, and 'send for review' is the engine's verdict", async () => {
    const lead = await distributorCandidate();
    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.salesType, "distributor");
    assert.equal(rec.distributorProfile?.businessType, "Wholesale");
    assert.equal(rec.distributorProfile?.activeDealers, 40);
    assert.equal(rec.gate.kind, "submitManagement");
    assert.equal(rec.approvalSteps.length, 0);
    assert.ok(rec.approvalThresholds && rec.approvalThresholds.discountPercent > 0);
  });

  test("put forward: a real approval row, and the record then offers the step to whoever may decide it", async () => {
    const lead = await distributorCandidate();
    const r = await submitForManagementReview(lead.id, "Looks solid");
    assert.equal(r.ok, true, r.ok ? "" : r.error);

    const approvals = await db.select().from(mbosApprovals).where(eq(mbosApprovals.subjectId, lead.id));
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].state, "pending");
    assert.equal(approvals[0].stepIndex, 0);

    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.approvalSteps.length, 1);
    assert.equal(rec.approvalSteps[0].state, "pending");
    assert.equal(rec.approval?.id, approvals[0].id);
    assert.equal(rec.gate.kind, "decideDistributor");

    const again = await submitForManagementReview(lead.id);
    assert.equal(again.ok, false, "already waiting for a decision");
  });

  test("the whole appointment: recommend, agree terms, management decides, the agreement, the last rung", async () => {
    const lead = await distributorCandidate();
    await submitForManagementReview(lead.id);
    const step0 = (await db.select().from(mbosApprovals).where(eq(mbosApprovals.subjectId, lead.id)))[0];

    /* Step one is the sales manager's. */
    const first = await decideDistributorAppointment(step0.id, { approve: true });
    assert.equal(first.ok, true, first.ok ? "" : first.error);
    let rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.stage, "commercial_discussion", "a recommendation opens the commercial conversation");
    assert.equal(rec.gate.kind, "agreeTerms");
    assert.equal(rec.gate.kind === "agreeTerms" && rec.gate.disabled, false);

    /* Terms are agreed, and THAT is what raises management's step. */
    const terms = await agreeCommercialTerms(lead.id, { discountPercent: 5, creditLimitPaise: 3_000_000, exclusivity: false, note: "Standard" });
    assert.equal(terms.ok, true, terms.ok ? "" : terms.error);
    rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.distributorProfile?.agreedDiscountPercent, 5);
    assert.equal(rec.distributorProfile?.agreedCreditLimitPaise, 3_000_000);
    assert.ok(rec.distributorProfile?.termsAgreedAt);
    const chain = await db.select().from(mbosApprovals).where(eq(mbosApprovals.subjectId, lead.id));
    const pending = chain.find((c) => c.state === "pending");
    assert.ok(pending && pending.stepIndex === 1, "agreeing terms raises management's step");
    assert.equal(rec.approval?.stepIndex, 1);

    /* A sales manager may recommend and may not appoint — drawn disabled, and refused by the action. */
    assert.equal(rec.gate.kind, "decideDistributor");
    assert.equal(rec.gate.kind === "decideDistributor" && rec.gate.disabled, true);
    const refused = await decideDistributorAppointment(pending!.id, { approve: true });
    assert.equal(refused.ok, false, "the action re-checks who may make the second decision");
    assert.equal((await db.select().from(mbosApprovals).where(eq(mbosApprovals.id, pending!.id)))[0].state, "pending");

    /* Management decides. */
    setTestUser(boss);
    assert.equal(((await pipelineLead(lead.id, DAY))!.lead.gate as { disabled?: boolean }).disabled, false, "management is offered it");
    const done = await decideDistributorAppointment(pending!.id, { approve: true });
    assert.equal(done.ok, true, done.ok ? "" : done.error);
    setTestUser(manager);
    rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.stage, "distributor_approval");
    assert.equal(rec.approvalSteps.length, 2);
    assert.ok(rec.approvalSteps.every((st) => st.state === "approved"));
    assert.equal(rec.gate.kind, "confirmAgreement");
    assert.match(rec.gate.kind === "confirmAgreement" ? (rec.gate.note ?? "") : "", /signed agreement/i, "the engine's own words about what the rung needs");

    /* The paper. Recording it is a fact; the rung is gated on a FILED agreement.
       KNOWN GAP, said by the screen rather than hidden: MahekOne has nowhere to
       file the signed agreement yet (see `recordDistributorAgreement`), so the
       ladder does not move, and the action says so. */
    const agreed = await recordDistributorAgreement(lead.id, {});
    assert.equal(agreed.ok && (agreed.warnings ?? []).length, 1, JSON.stringify(agreed));
    assert.equal((await pipelineLead(lead.id, DAY))!.lead.stage, "distributor_approval");
  });

  test("a refusal at step one needs a reason and leaves the candidate where it was", async () => {
    const lead = await distributorCandidate();
    await submitForManagementReview(lead.id);
    const step0 = (await db.select().from(mbosApprovals).where(eq(mbosApprovals.subjectId, lead.id)))[0];
    const bare = await decideDistributorAppointment(step0.id, { approve: false });
    assert.equal(bare.ok, false);
    const refused = await decideDistributorAppointment(step0.id, { approve: false, note: "Territory clash" });
    assert.equal(refused.ok, true, refused.ok ? "" : refused.error);
    const rec = (await pipelineLead(lead.id, DAY))!.lead;
    assert.equal(rec.approvalSteps[0].state, "rejected");
    assert.equal(rec.approvalSteps[0].note, "Territory clash");
    assert.equal(rec.stage, "qualification");
  });
});

/* ═══════════════════════════════════════════════════════ authorisation */

describe("A — authorisation is the existing model, asked in the existing order", () => {
  test("who may open the module: the Sales grant AND the module, and nobody else", async () => {
    assert.equal(await canOpenModule(manager.id, "sales.leads"), true);
    assert.equal(await canOpenModule(telecaller.id, "sales.leads"), false, "a telecaller holds only the CRM");
    assert.equal(await canOpenModule(salesA.id, "sales.leads"), false, "a field salesman's app is the handset");

    /* A sales grant narrowed away from this module is not a way in. */
    const narrowed = await makeUser("Narrowed", "manager", [{ app: "sales", role: "manager" }]);
    await db.insert(appModuleAccess).values({ id: id("ama"), userId: narrowed.id, app: "sales", module: "sales.lead-funnel" });
    assert.equal(await canOpenModule(narrowed.id, "sales.leads"), false);
  });

  test("sales.leads and sales.lead-pipeline are two separate locks: holding one is not holding the other", async () => {
    /* All Leads only, explicitly — never Sales Manager. This is the exact
       shape the whole reason for a standalone module exists to prove: sharing
       a key meant this workspace could not be withheld on its own. */
    const allLeadsOnly = await makeUser("All Leads Only", "manager", [{ app: "sales", role: "manager" }]);
    await db
      .insert(appModuleAccess)
      .values({ id: id("ama"), userId: allLeadsOnly.id, app: "sales", module: "sales.leads" });
    assert.equal(await canOpenModule(allLeadsOnly.id, "sales.leads"), true);
    assert.equal(
      await canOpenModule(allLeadsOnly.id, "sales.lead-pipeline"),
      false,
      "holding All Leads must not open the Sales Manager workspace",
    );

    /* And the reverse: Sales Manager only, never All Leads. */
    const pipelineOnly = await makeUser("Pipeline Only", "manager", [{ app: "sales", role: "manager" }]);
    await db
      .insert(appModuleAccess)
      .values({ id: id("ama"), userId: pipelineOnly.id, app: "sales", module: "sales.lead-pipeline" });
    assert.equal(await canOpenModule(pipelineOnly.id, "sales.lead-pipeline"), true);
    assert.equal(await canOpenModule(pipelineOnly.id, "sales.leads"), false);
  });

  test("an administrator on a whole-app grant does not inherit Sales Manager — the exact production shape", async () => {
    /* A: an admin-level Sales Dashboard grant with ZERO module rows — the shape
       a terminal grant or the provisioning endpoint writes, and the one an
       administrator's own account is routinely given. This is not a
       hypothetical: it is the account found in production that prompted this
       change. */
    const wholeAppAdmin = await makeUser("Whole App Admin", "admin", [{ app: "sales", role: "admin" }]);
    assert.equal(
      await canOpenModule(wholeAppAdmin.id, "sales.lead-pipeline"),
      false,
      "an administrator must not inherit Sales Manager from a whole-app grant",
    );
    // The rest of the app is untouched by the same grant.
    assert.equal(await canOpenModule(wholeAppAdmin.id, "sales.leads"), true);

    /* B: the same account, after Sales Manager is explicitly ticked — the way
       the Access screen actually does it, by writing back every module it
       already showed as granted plus the new one. A bare single row inserted
       directly, bypassing that convention, legitimately narrows the rest of
       the app too — that is `moduleAllowed`'s ordinary rule for ANY module
       row and is not specific to `explicitOnly`, so the test reproduces the
       real write rather than an artificial partial one. */
    const everyOtherSalesModule = modulesForApp("sales")
      .map((m) => m.key)
      .filter((k) => k !== "sales.lead-pipeline");
    await db.insert(appModuleAccess).values([
      ...everyOtherSalesModule.map((module) => ({ id: id("ama"), userId: wholeAppAdmin.id, app: "sales" as const, module })),
      { id: id("ama"), userId: wholeAppAdmin.id, app: "sales" as const, module: "sales.lead-pipeline" },
    ]);
    assert.equal(await canOpenModule(wholeAppAdmin.id, "sales.lead-pipeline"), true);
    assert.equal(await canOpenModule(wholeAppAdmin.id, "sales.leads"), true, "everything held before is still held");

    /* F, restated against a real account: Calling desk is unaffected by any of
       this — an administrator's whole-CRM grant still carries it, exactly as
       before this change. */
    const wholeCrmAdmin = await makeUser("Whole CRM Admin", "admin", [{ app: "crm", role: "admin" }]);
    assert.equal(await canOpenModule(wholeCrmAdmin.id, "crm.lead-calling-desk"), true);
  });

  test("a telecaller cannot verify, and a salesman cannot approve a sample", async () => {
    const lead = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    setTestUser(telecaller);
    const v = await verifyProspect({ customerId: lead.id, outcome: "verified", answers: { current_product: "Asian Paints PU" }, corrections: [] });
    assert.equal(v.ok, false);
    assert.equal((await row(lead.id)).leadVerifiedAt, null, "nothing was written");

    const qualified = await qualifiedLead();
    setTestUser(manager);
    await requestSample(qualified.id, { productId, sendingDate: "2099-12-31", sendingMode: "courier" });
    const s = (await db.select().from(mbosSamples).where(eq(mbosSamples.customerId, qualified.id)))[0];
    setTestUser(salesA);
    const d = await decideSample(s.id, { approve: true });
    assert.equal(d.ok, false, "sample.approve is a manager's");
    assert.equal((await db.select().from(mbosSamples).where(eq(mbosSamples.id, s.id)))[0].state, "requested");
  });

  test("the capability flags the screen draws from are the ones the actions check", async () => {
    const lead = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    setTestUser(manager);
    const asManager = (await pipelineLead(lead.id, DAY))!.lead.caps;
    assert.equal(asManager.canVerify, true);
    assert.equal(asManager.canApproveSample, true);
    assert.equal(asManager.canApproveDistributor, false, "management's own step is not a sales manager's");
    setTestUser(boss);
    assert.equal((await pipelineLead(lead.id, DAY))!.lead.caps.canApproveDistributor, true);
  });

  test("READ SCOPE AND WRITE SCOPE AGREE for a Sales Dashboard ASSOCIATE — neither shows another person's lead", async () => {
    /* This used to be reported here as a known disagreement, and not fixed:
       `managerScope` (what every screen here reads through) was NATIONAL for
       anybody with no region row and never asked the LEVEL, so an associate
       granted the Sales Dashboard saw every lead in the company, while
       `assertCustomerInScope` (what every action writes through) resolved
       scope by level and refused them. A lead was visible and not workable.

       `managerScope` now reads the level first: an associate's scope is their
       own book on the read side too. So a lead somebody else owns is not on
       their screen at all, and the write side still refuses it — the two
       answer the same question the same way. */
    const assoc = await makeUser("Sales Associate", "associate", [{ app: "sales", role: "associate" }]);
    const lead = await makeLead({ leadStage: "prospect", ...fullProspectFields() });
    setTestUser(assoc);

    const visible = await pipelineLead(lead.id, DAY);
    assert.equal(visible, null, "the read side no longer shows another person's lead to an associate");

    const refused = await setLeadNextAction(lead.id, { action: "Try to change it", date: NEXT_WEEK, ownerId: salesA.id });
    assert.equal(refused.ok, false, "the write side keeps its own check");
    assert.ok(!refused.ok && refused.error.length > 0);
    assert.equal((await row(lead.id)).leadNextAction, null, "nothing was written");
  });
});

import { isShortFunnel } from "@/lib/engines/lead-gates";
import { canonicalState, stateKey, stateVariants } from "@/lib/india-states";
import { matchesTerritory, type TerritoryKind } from "@/lib/territory-rules";
import { treeNamesFor } from "@/lib/place-tree";
import { placeIndexFor } from "@/lib/services/place-tree-service";
import "server-only";
import { READINESS_OVERRIDE_REASONS } from "@/lib/verification-readiness";
import { STAGE_SKIP_REASONS } from "@/lib/lead-stage-skip";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  auditLog,
  customerDistributors,
  customers,
  distributorProfiles,
  mbosLeadValidations,
  leadStageTransitions,
  mbosApprovals,
  mbosDocuments,
  mbosUserTerritories,
  mbosSamples,
  mbosTasks,
  mbosVisits,
  products,
  sampleFeedback,
  users,
} from "@/db/schema";
import { notifyEvent } from "../notify-event";
import { orderCountsSql, orderDeliveredSql } from "../order-status";
import { getConfig } from "../config/store";
import { CRM_EVENT, MBOS_EVENT, writeTimelineEvent } from "../timeline";
import { QUAL_NEXT, SUBMIT_NEXT } from "../qualification-next";
import { addDays } from "../format";
import { liftLeadTombstones, tombstoneLeadFor } from "./lead-tombstone";
import { canAny, hatsFor, type Hat } from "../access-control";
import {
  gateTo,
  PROSPECT_CONDITIONS,
  type Condition,
  type LeadGateInput,
} from "../engines/lead-gates";
import {
  directionOf,
  foldStage,
  isOnTheBookAt,
  isParked,
  ladderFor,
  type MoveDirection,
} from "../engines/lead-ladder";
import { NURTURE_SOURCE_TYPE } from "../engines/lead-nurture";
import { skippedSentence, stageSelection } from "../engines/lead-stage-select";
import { PROSPECT_ANSWERS, prospectAnswerFaults } from "../engines/lead-prospect-answers";
import {
  stageLabel,
  verificationAnswers,
  verificationVerdict,
  type LeadSalesType,
  type LeadStage,
} from "../lead-labels";

/* ---------------------------------------------------------------------------
 * Reading one lead — the engines' half of it, and the record page's half.
 *
 * `lib/engines/lead-gates.ts` is pure and takes an argument list rather than a
 * `customers` row, which is what lets the handset compile it and answer with no
 * signal. THIS is the file that pays for that: somebody has to go and get the
 * eleven facts the gates read, and there is exactly one such assembler because
 * a second one would answer a slightly different question. The console draws a
 * checklist from a gate verdict, `advanceLeadStage` refuses on one, and the
 * sync handler refuses a move arriving from a phone on the same one — three
 * callers, one reading of the book, or the screen and the save disagree about
 * whether a lead may move and the screen is the half somebody is working from.
 *
 * Reads only. Every write is in `lib/actions/leads.ts`.
 * ------------------------------------------------------------------------- */

/** The lead columns every reader here wants, selected once. */
const LEAD_COLUMNS = {
  leadFastTrack: customers.leadFastTrack,
  id: customers.id,
  name: customers.name,
  companyName: customers.companyName,
  phone: customers.phone,
  city: customers.city,
  area: customers.area,
  kind: customers.kind,
  status: customers.status,
  thirdParty: customers.thirdParty,
  territoryRegion: customers.territoryRegion,
  customerType: customers.customerType,
  contactPerson: customers.contactPerson,
  gstin: customers.gstin,
  ownerId: customers.ownerId,
  salesAmId: customers.salesAmId,
  backOfficeAmId: customers.backOfficeAmId,
  amDecidedAt: customers.amDecidedAt,

  leadSalesType: customers.leadSalesType,
  leadStage: customers.leadStage,
  leadStageSince: customers.leadStageSince,
  leadSource: customers.leadSource,
  leadNotes: customers.leadNotes,
  leadLostReason: customers.leadLostReason,
  leadArchived: customers.leadArchived,
  leadConvertedAt: customers.leadConvertedAt,
  leadEstimatedPotentialPaise: customers.leadEstimatedPotentialPaise,
  leadMonthlyVolumeLitres: customers.leadMonthlyVolumeLitres,
  leadCompetitor: customers.leadCompetitor,
  leadRequiredProductId: customers.leadRequiredProductId,
  leadDecisionMaker: customers.leadDecisionMaker,
  /* §4.2 / §11.6 — the buyer, and somebody else's check on the GST number.
     Both are read by the qualification gate. */
  leadBuyer: customers.leadBuyer,
  gstVerified: customers.gstVerified,
  gstVerifiedAt: customers.gstVerifiedAt,
  gstVerifiedById: customers.gstVerifiedById,
  /* §5.3 — read by the gate through `figuresAreStale` and by the record page,
     which prints the date so somebody can see how old the figures are rather
     than only being refused by them. */
  leadFiguresConfirmedAt: customers.leadFiguresConfirmedAt,
  leadQualificationReview: customers.leadQualificationReview,
  leadQualificationReviewNote: customers.leadQualificationReviewNote,
  leadQualificationReviewedAt: customers.leadQualificationReviewedAt,
  leadQualificationReviewedById: customers.leadQualificationReviewedById,
  leadPriority: customers.leadPriority,
  leadHoldResumeDate: customers.leadHoldResumeDate,
  leadCreditDaysWanted: customers.leadCreditDaysWanted,
  leadApplication: customers.leadApplication,
  leadQualification: customers.leadQualification,
  leadSuspectDecidedAt: customers.leadSuspectDecidedAt,
  leadNextAction: customers.leadNextAction,
  leadNextActionDate: customers.leadNextActionDate,
  leadNextActionOwnerId: customers.leadNextActionOwnerId,
  leadNextActionOutcome: customers.leadNextActionOutcome,
  leadManagerId: customers.leadManagerId,
  /* The Sales Manager seat. Read by the CRM Sales Manager workspace's scope
     check (`assertCustomerInScope`) and by nothing else. */
  salesManagerId: customers.salesManagerId,
  /* Whether a PERSON set that seat (a Sales Manager raising the lead, or `assignSalesManager`)
     rather than the nightly org-chart pass. Read by the Telecaller routing, which must not
     mistake a derived seat for a Sales Manager being involved. */
  salesManagerDecidedAt: customers.salesManagerDecidedAt,
  leadManagerDecidedAt: customers.leadManagerDecidedAt,
  leadVerifiedAt: customers.leadVerifiedAt,
  leadVerifiedById: customers.leadVerifiedById,
  leadSubmitHeldAt: customers.leadSubmitHeldAt,
  leadSubmittedAt: customers.leadSubmittedAt,
  leadReturnedAt: customers.leadReturnedAt,
  leadExpectedOrderDate: customers.leadExpectedOrderDate,
  leadExpectedOrderValuePaise: customers.leadExpectedOrderValuePaise,
  leadDistributorSalesmanId: customers.leadDistributorSalesmanId,
} as const;

export type LeadRow = {
  [K in keyof typeof LEAD_COLUMNS]: (typeof LEAD_COLUMNS)[K]["_"]["data"];
};

/** The row itself, unadorned. `advanceLeadStage` needs it for the scope check. */
export async function leadRow(customerId: string): Promise<LeadRow | null> {
  const [row] = await db
    .select(LEAD_COLUMNS)
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  return (row as LeadRow | undefined) ?? null;
}

/* --------------------------------------------------------- the gate input */

/**
 * Everything `gateTo` reads about this lead, assembled from the book.
 *
 * The counts are DERIVED on every read and stored nowhere. That is deliberate
 * for the visit count in particular — §4 gives a Suspect two visits and a cap
 * of three, and a column holding the number would drift the first time a visit
 * arrived late off a handset or was deleted, which is exactly the population
 * this gate is hardest on. Counting is a `count(*)` on an indexed column and
 * costs nothing beside being right.
 *
 * The ledger counts go through `lib/order-status.ts` rather than
 * `status <> 'cancelled'`: an order sitting at `pending_approval` is the
 * customer having ordered and NOT the business having sold anything, and §18's
 * gate is about the second. Counting the first would walk a lead onto the book
 * on the strength of an order accounts were about to decline.
 */
/**
 * §5.3 — are the four conversion figures old enough to need standing behind?
 *
 * ONE definition, because three different screens ask it and a second reading
 * would let the lead record and the gate disagree about the same shop on the
 * same afternoon. It is computed HERE rather than in the engine for the reason
 * every engine here takes precomputed facts: the engine is pure and has no
 * clock, and whether sixty days have passed is a question about the calendar.
 *
 * A window of 0 switches the check off entirely, which is what the setting's
 * own minimum is for. Never confirmed and past the window are the SAME answer
 * — stale — because a figure nobody has ever stood behind is exactly the case
 * this exists to catch, and it is every lead raised before the column existed.
 */
export function figuresAreStale(
  confirmedAt: Date | null | undefined,
  freshDays: number,
  now: Date = new Date(),
): boolean {
  if (!freshDays || freshDays <= 0) return false;
  if (!confirmedAt) return true;
  const age = now.getTime() - confirmedAt.getTime();
  return age > freshDays * 24 * 60 * 60 * 1000;
}

/**
 * When the figures were last stood behind. The manager's verification call is
 * made on them, so it counts as much as the confirm button; without it every
 * newly Qualified lead read as stale and no sample could be asked for.
 */
export function figuresLastConfirmed(confirmedAt: Date | null, verifiedAt: Date | null): Date | null {
  if (!confirmedAt) return verifiedAt;
  if (!verifiedAt) return confirmedAt;
  return confirmedAt > verifiedAt ? confirmedAt : verifiedAt;
}

export async function leadGateInput(customerId: string): Promise<LeadGateInput | null> {
  const lead = await leadRow(customerId);
  if (!lead) return null;
  const gateConfig = await getConfig();

  const [
    visitCount,
    distributorCount,
    prospectReasonRows,
    sample,
    profile,
    approvals,
    ledger,
    agreement,
  ] = await Promise.all([
    /* §4 — how many times somebody has actually stood in this shop. */
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(mbosVisits)
      .where(eq(mbosVisits.customerId, customerId)),

    /* §23 — who invoices this shop. A list, because a shop on a territory
       boundary is served by two distributors and storing one of them makes the
       other unrecordable. */
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(customerDistributors)
      .innerJoin(customers, eq(customers.id, customerDistributors.distributorCustomerId))
      .where(and(eq(customerDistributors.customerId, customerId), sql`${customers.status} <> 'deactivated'`)),

    /* §5 — the reason is recorded ON the transition that made it a Prospect,
       so the gate reads that row rather than a column nothing would ever
       clear. A lead moved to Prospect and then back down still has it, which is
       right: the answer was given, and giving it again would be theatre. */
    db
      .select({ id: leadStageTransitions.id })
      .from(leadStageTransitions)
      .where(
        and(
          eq(leadStageTransitions.customerId, customerId),
          eq(leadStageTransitions.toStage, "prospect"),
          sql`${leadStageTransitions.reasonCode} is not null`,
        ),
      )
      .limit(1),

    /* The NEWEST sample, because §15 and §16 are about the trial in progress.
       An older one that was refused is history and must not hold the lead. */
    db
      .select({
        id: mbosSamples.id,
        state: mbosSamples.state,
        trialOutcome: mbosSamples.trialOutcome,
        feedbackId: sampleFeedback.id,
      })
      .from(mbosSamples)
      .leftJoin(sampleFeedback, eq(sampleFeedback.sampleId, mbosSamples.id))
      .where(eq(mbosSamples.customerId, customerId))
      .orderBy(desc(mbosSamples.serverCreatedAt), desc(mbosSamples.id))
      .limit(1),

    /* §11 — the thirty answers, as a row rather than a checklist. The gate
       reads the VALUES, so a condition cannot be ticked without the answer
       that satisfies it. */
    db
      .select()
      .from(distributorProfiles)
      .where(eq(distributorProfiles.customerId, customerId))
      .limit(1),

    /* §12 — the two approval steps. `stepIndex` 0 is the sales manager putting
       them forward, 1 is management appointing them; the subject's position is
       the state of its highest step, which is the same rule every other
       approval chain in MBOS follows. */
    db
      .select({ stepIndex: mbosApprovals.stepIndex, state: mbosApprovals.state })
      .from(mbosApprovals)
      .where(
        and(
          eq(mbosApprovals.type, "distributor_appointment"),
          eq(mbosApprovals.subjectType, "customers"),
          eq(mbosApprovals.subjectId, customerId),
        ),
      ),

    ledgerCounts(customerId),

    /* The signed agreement is a document in the library filed against this
       account, which is what `recordDistributorAgreement` writes. Deriving it
       from the library rather than a boolean on the customer keeps "is it on
       file" answerable by opening the file. */
    db
      .select({ id: mbosDocuments.id })
      .from(mbosDocuments)
      .where(
        and(
          eq(mbosDocuments.customerId, customerId),
          eq(mbosDocuments.category, "agreement"),
          eq(mbosDocuments.active, true),
        ),
      )
      .limit(1),
  ]);

  const approvedAt = (step: number) =>
    approvals.some((a) => a.stepIndex === step && a.state === "approved");

  return {
    salesType: lead.leadSalesType as LeadSalesType | null,
    stage: (lead.leadStage ?? "suspect") as LeadStage,

    customerType: lead.customerType,
    monthlyLitres: lead.leadMonthlyVolumeLitres,
    potentialPaise: lead.leadEstimatedPotentialPaise,
    competitor: lead.leadCompetitor,
    requiredProductId: lead.leadRequiredProductId,
    contactPerson: lead.contactPerson,
    decisionMaker: lead.leadDecisionMaker,
    /* §4.2 — who PLACES the order, where that is somebody other than who
       approves it. The qualification gate asks for it only in that case. */
    buyer: lead.leadBuyer,
    creditDaysWanted: lead.leadCreditDaysWanted,
    application: lead.leadApplication,
    gstin: lead.gstin,
    /* §11.6 — the back office's own answer, and NOT the salesman's checklist
       tick, which is what the gate used to read. The number and the check are
       two different people's statements and the gate wants both. */
    gstVerified: lead.gstVerified,
    gstRefused: lead.gstVerified === false && lead.gstVerifiedAt != null,
    /* §5.3 — the two halves of what replaced the four questions that were cut
       out of the qualification checklist: the figures still holding, and a
       manager who said the checklist was not finished being listened to. */
    figuresStale: figuresAreStale(
      figuresLastConfirmed(lead.leadFiguresConfirmedAt, lead.leadVerifiedAt),
      gateConfig["leads.figuresFreshDays"],
    ),
    qualificationReview: lead.leadQualificationReview,

    nextAction: lead.leadNextAction,
    nextActionDate: lead.leadNextActionDate,
    nextActionOwnerId: lead.leadNextActionOwnerId,

    qualification: lead.leadQualification,

    suspectVisitCount: Number(visitCount[0]?.n ?? 0),
    suspectDecidedAt: lead.leadSuspectDecidedAt,
    prospectReasonRecorded: prospectReasonRows.length > 0,

    verifiedAt: lead.leadVerifiedAt,

    thirdParty: lead.thirdParty,
    distributorCount: Number(distributorCount[0]?.n ?? 0),

    sample: sample[0]
      ? {
          state: sample[0].state,
          trialOutcome: sample[0].trialOutcome,
          feedbackRecorded: sample[0].feedbackId !== null,
        }
      : null,

    distributorProfile: (profile[0] as Record<string, unknown> | undefined) ?? null,
    managementReviewApproved: approvedAt(0),
    distributorApprovalApproved: approvedAt(1),
    commercialTermsAgreed: profile[0]?.commercialTermsAgreedAt != null,
    agreementOnFile: agreement.length > 0,

    countingOrderCount: ledger.countingOrders,
    deliveredOrderCount: ledger.deliveredOrders,
    confirmedPaymentCount: ledger.confirmedPayments,
    expectedOrderDate: lead.leadExpectedOrderDate,
    /*
     * §21 — the initial stock order a distributor committed to IS an order on
     * their account, not a second kind of record. There is no separate flag to
     * read and there should not be one: a boolean somebody ticks beside an
     * order book that disagrees with it is how the two come apart.
     */
    initialStockOrderPlaced: ledger.countingOrders >= 1,
  };
}

/**
 * What the ledger says about this account: orders that count, orders that
 * arrived, and money accounts found in the bank.
 *
 * Three `count(*)`s rather than one join, because a join across orders and
 * receipts multiplies the rows and the number it produces is wrong in a way
 * nobody notices until a lead walks up two rungs it had not earned.
 */
async function ledgerCounts(customerId: string): Promise<{
  countingOrders: number;
  deliveredOrders: number;
  confirmedPayments: number;
}> {
  const [row] = await db.execute<{
    counting_orders: number;
    delivered_orders: number;
    confirmed_payments: number;
  }>(sql`
    select
      (select count(*)::int from orders
        where orders.customer_id = ${customerId}
          and ${orderCountsSql("orders")}) as counting_orders,
      /* DERIVED, never retyped. dispatched alone was the whole of this, and
         §N's in_transit and delivered are exactly the statuses a lead reaches
         AFTER it -- so an order the shop had confirmed arrived did not satisfy
         a gate refusing with "the material has not reached them yet". See
         DELIVERY_STATUSES; orderCountsSql two lines up is the precedent, and
         the reason is the same one it gives. */
      (select count(*)::int from orders
        where orders.customer_id = ${customerId}
          and ${orderDeliveredSql("orders")}) as delivered_orders,
      (select count(*)::int from payment_receipts
        where payment_receipts.customer_id = ${customerId}
          and payment_receipts.status = 'confirmed') as confirmed_payments
  `);

  return {
    countingOrders: Number(row?.counting_orders ?? 0),
    deliveredOrders: Number(row?.delivered_orders ?? 0),
    confirmedPayments: Number(row?.confirmed_payments ?? 0),
  };
}

/* ---------------------------------------------------------- the history */

export type LeadTransitionRow = {
  id: string;
  fromStage: LeadStage | null;
  toStage: LeadStage;
  salesType: LeadSalesType | null;
  kind: "passed" | "overridden" | "reverted";
  reasonCode: string | null;
  note: string | null;
  overriddenConditions: string[];
  actorId: string | null;
  actorName: string | null;
  actorRole: string | null;
  at: Date;
};

export type LeadTransitionPage = {
  rows: LeadTransitionRow[];
  /** Feed straight back as `cursor`. Null when there is nothing older. */
  nextCursor: string | null;
};

const TRANSITION_PAGE = 20;

/**
 * How this lead got where it is, newest first, a page at a time.
 *
 * KEYSET, not an offset, and the sort carries a TIEBREAKER — `at desc, id
 * desc`. Several transitions of one lead share a second routinely: a manager
 * clearing a backlog moves a lead three rungs in one sitting, and with
 * `order by at desc` alone their order is left to the planner. That is
 * invisible until it is paged, and then it is a row appearing on two pages
 * while another appears on none. The cursor is the pair, compared as a pair.
 */
export async function leadTransitions(
  customerId: string,
  options?: { limit?: number; cursor?: string | null },
): Promise<LeadTransitionPage> {
  const limit = Math.min(Math.max(options?.limit ?? TRANSITION_PAGE, 1), 100);
  const cursor = decodeCursor(options?.cursor);

  const rows = await db
    .select({
      id: leadStageTransitions.id,
      fromStage: leadStageTransitions.fromStage,
      toStage: leadStageTransitions.toStage,
      salesType: leadStageTransitions.salesType,
      kind: leadStageTransitions.kind,
      reasonCode: leadStageTransitions.reasonCode,
      note: leadStageTransitions.note,
      overriddenConditions: leadStageTransitions.overriddenConditions,
      actorId: leadStageTransitions.actorId,
      actorName: users.name,
      actorRole: leadStageTransitions.actorRole,
      at: leadStageTransitions.at,
    })
    .from(leadStageTransitions)
    .leftJoin(users, eq(users.id, leadStageTransitions.actorId))
    .where(
      and(
        eq(leadStageTransitions.customerId, customerId),
        cursor
          ? /* The cursor instant is passed as an ISO STRING, never as a JS
               Date: `postgres` serialises a Date by asking Node to measure it
               as text, and on Node 25 that throws inside the driver where no
               type check sees it. */
            sql`(${leadStageTransitions.at}, ${leadStageTransitions.id}) < (${cursor.at}::timestamptz, ${cursor.id})`
          : undefined,
      ),
    )
    .orderBy(desc(leadStageTransitions.at), desc(leadStageTransitions.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit) as LeadTransitionRow[];
  const last = page[page.length - 1];
  return {
    rows: page,
    nextCursor:
      rows.length > limit && last ? `${last.at.toISOString()}|${last.id}` : null,
  };
}

function decodeCursor(raw: string | null | undefined): { at: string; id: string } | null {
  if (!raw) return null;
  const cut = raw.lastIndexOf("|");
  if (cut <= 0) return null;
  const at = raw.slice(0, cut);
  const id = raw.slice(cut + 1);
  /* A cursor that does not parse is treated as no cursor rather than as an
     error: it comes back off a page the reader is holding, and the honest
     failure is to show them the newest page again, not a stack trace. */
  return Number.isNaN(Date.parse(at)) || !id ? null : { at, id };
}

/* ------------------------------------------------- §8 the verification calls */

export type LeadManagerCallRow = {
  id: string;
  managerId: string;
  managerName: string | null;
  calledAt: Date;
  verified: boolean | null;
  answers: Record<string, string>;
  followUpNote: string | null;
};

/**
 * Every verification call on this lead, newest first.
 *
 * Not just the latest one. §8's call can fail — "he never came" — and that
 * raises a follow-up rather than closing anything, so the second call is the
 * interesting one precisely because there was a first. A screen showing only
 * the newest would present a passed verification with no sign that it took two
 * attempts to get there.
 *
 * READ OFF `mbos_lead_validations`, which is where a verification call lives.
 * This branch built `lead_manager_calls` for the same act at the same time main
 * built that one, and two tables meant the web form's calls and the handset's
 * were two histories of one lead — with each screen showing whichever half it
 * happened to read. The twelve answers are reassembled from their columns by
 * `verificationAnswers`, the same mapping the form writes through.
 */
export async function leadManagerCallsFor(customerId: string): Promise<LeadManagerCallRow[]> {
  const rows = await db
    .select()
    .from(mbosLeadValidations)
    .leftJoin(users, eq(users.id, mbosLeadValidations.calledByUserId))
    .where(eq(mbosLeadValidations.customerId, customerId))
    .orderBy(desc(mbosLeadValidations.calledAt), desc(mbosLeadValidations.id));

  return rows.map((r) => {
    const call = r.mbos_lead_validations;
    return {
      id: call.id,
      managerId: call.calledByUserId,
      managerName: r.users?.name ?? null,
      calledAt: call.calledAt,
      verified: verificationVerdict(call.verdict),
      answers: verificationAnswers(call as unknown as Record<string, unknown>),
      /* The reason a verdict was reached is what the follow-up task carried,
         and `notes` is where a call made from the handset puts its prose. Both
         are the same sentence to a reader, so neither is dropped. */
      followUpNote: call.verdictReason ?? call.notes ?? null,
    };
  });
}

/* --------------------------------------------------------- the record page */

export type LeadRecord = {
  lead: LeadRow;
  gate: LeadGateInput;
  /** Names, because an id in a "who owes the next action" line is unreadable. */
  people: {
    owner: string | null;
    salesAm: string | null;
    leadManager: string | null;
    nextActionOwner: string | null;
    verifiedBy: string | null;
  };
  requiredProductName: string | null;
  transitions: LeadTransitionPage;
  managerCalls: LeadManagerCallRow[];
};

/**
 * The whole lead, for the record page — and it is CAPPED like every other
 * fixed-length page in this product.
 *
 * The transitions come back as the first page rather than the lot. A lead
 * worked for a year through a manager clearing backlogs carries a long history,
 * and it is the leads with the most history whose record somebody most needs to
 * read before ringing — which is exactly the page that would otherwise
 * serialise two hundred rows into the DOM and put the qualification answers a
 * hundred screens below the fold.
 */
export async function leadRecord(customerId: string): Promise<LeadRecord | null> {
  const [lead, gate] = await Promise.all([leadRow(customerId), leadGateInput(customerId)]);
  if (!lead || !gate) return null;

  const personIds = [
    lead.ownerId,
    lead.salesAmId,
    lead.leadManagerId,
    lead.leadNextActionOwnerId,
    lead.leadVerifiedById,
  ].filter((v): v is string => Boolean(v));

  const [people, product, transitions, managerCalls] = await Promise.all([
    personIds.length
      ? db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(or(...personIds.map((id) => eq(users.id, id))))
      : Promise.resolve([] as { id: string; name: string }[]),
    lead.leadRequiredProductId
      ? db
          .select({ name: products.name })
          .from(products)
          .where(eq(products.id, lead.leadRequiredProductId))
          .limit(1)
      : Promise.resolve([] as { name: string }[]),
    leadTransitions(customerId),
    leadManagerCallsFor(customerId),
  ]);

  const nameOf = (id: string | null) =>
    id ? (people.find((p) => p.id === id)?.name ?? null) : null;

  return {
    lead,
    gate,
    people: {
      owner: nameOf(lead.ownerId),
      salesAm: nameOf(lead.salesAmId),
      leadManager: nameOf(lead.leadManagerId),
      nextActionOwner: nameOf(lead.leadNextActionOwnerId),
      verifiedBy: nameOf(lead.leadVerifiedById),
    },
    requiredProductName: product[0]?.name ?? null,
    transitions,
    managerCalls,
  };
}

/* ═══════════════════════════════════════════════ moving a lead up its ladder */

/**
 * THE ONE READING OF §28, AND THE ONE WRITE THAT FOLLOWS IT.
 *
 * These two functions are the only thing in this file that is not a read, and
 * they are here rather than in `lib/actions/leads.ts` for a reason worth
 * stating plainly, because it bends the house rule.
 *
 * A stage move arrives from two places: a manager pressing a button in the
 * console, authenticated by a session cookie, and a salesman's handset, whose
 * outbox drains through `ingestSyncBatch` and carries a bearer token instead.
 * Those two are authenticated completely differently and must be, but what they
 * DO is one act — the same gate, the same transition row, the same promotion of
 * `kind` at the same rung, the same lead manager released to the same
 * relationship owner. Written twice, the phone and the console would come apart
 * on exactly the case that matters: the salesman's move promotes an account and
 * the console's does not, or the other way round, and nothing on either screen
 * would say so.
 *
 * `lib/actions/leads.ts` cannot hold it, because a `"use server"` module
 * exports server ACTIONS: a function there taking "who is doing this" as an
 * argument is a URL anybody can post an arbitrary user id to. So the shared
 * half lives here, behind `server-only`, and the two callers each do their own
 * capability check before reaching it — which is where a capability check
 * belongs anyway.
 */

export type LeadMoveKind = "passed" | "overridden" | "reverted" | "skipped";

/** Rungs a lead has finished at. None of them can be paused. */
const ENDED_STAGES: readonly LeadStage[] = ["lost", "won", "customer", "active_distributor"];

export type LeadMoveRefusalCode =
  | "not_on_funnel"
  | "same_stage"
  | "cannot_park"
  | "off_ladder"
  | "gate_shut"
  | "override_not_offered"
  | "override_not_permitted"
  | "override_reason"
  | "lost_reason"
  | "prospect_reason"
  | "prospect_answers"
  | "prospect_no_override"
  | "revert_not_permitted"
  | "select_not_offered"
  | "select_use_move"
  | "skip_reason";

export type LeadMoveDecision =
  | { ok: true; kind: LeadMoveKind; overriddenConditions: string[]; skippedStages?: LeadStage[] }
  | { ok: false; code: LeadMoveRefusalCode; message: string; missing: Condition[] };

/**
 * The rung a lead was parked FROM — the `from_stage` of its newest transition into
 * `on_hold`. That transition is the only place it is recorded: the stage column
 * is taken by On hold itself. Null where there is no such transition.
 */
export async function parkedFromRung(customerId: string): Promise<LeadStage | null> {
  const [row] = await db
    .select({ fromStage: leadStageTransitions.fromStage })
    .from(leadStageTransitions)
    .where(
      and(
        eq(leadStageTransitions.customerId, customerId),
        eq(leadStageTransitions.toStage, "on_hold"),
      ),
    )
    .orderBy(desc(leadStageTransitions.at), desc(leadStageTransitions.id))
    .limit(1);
  return (row?.fromStage as LeadStage | null | undefined) ?? null;
}

/** Which way a move OUT of `on_hold` goes, judged from the rung the park came from. */
async function resumeDirection(
  customerId: string | undefined,
  to: LeadStage,
  salesType: LeadSalesType | null,
): Promise<MoveDirection> {
  const ladder = ladderFor(salesType);
  if (!ladder.includes(to)) return "off_ladder";
  const parked = customerId ? await parkedFromRung(customerId) : null;
  if (!parked || !ladder.includes(foldStage(parked))) return "up";
  return to === parked ? "same" : directionOf(parked, to, salesType);
}

/**
 * A SALES MANAGER CHOOSING A LATER STAGE FROM QUALIFICATION.
 *
 * Its own evaluator rather than a flag on `evaluateLeadStageMove`, because that
 * one is shared with the handset and an APK cannot be recalled: nothing a phone
 * queues can ask for this. What is allowed, what is never lifted and why this is
 * not an override are all in `engines/lead-stage-select.ts`, which the screen
 * reads too, so what the picker offers and what this accepts cannot differ.
 *
 * The caller has already asked the capability (`lead.verify`); this answers
 * about the lead and the reason.
 */
export async function evaluateStageSelection(input: {
  lead: Pick<LeadRow, "leadStage" | "leadSalesType">;
  gate: LeadGateInput;
  to: LeadStage;
  reasonCode?: string | null;
}): Promise<LeadMoveDecision> {
  const config = await getConfig();
  const selection = stageSelection(input.gate, { requireNextAction: config["leads.requireNextAction"] });
  if (!selection.applies) {
    return {
      ok: false,
      code: "select_not_offered",
      message:
        "Choosing a later stage is offered from Qualification only, on the direct and third-party ladders.",
      missing: [],
    };
  }
  if (input.to === "sample_trial") {
    return {
      ok: false,
      code: "select_use_move",
      message: "Sample / Trial is the next rung, so it is an ordinary move rather than a skip.",
      missing: [],
    };
  }
  const choice = selection.choices.find((c) => c.to === input.to);
  if (!choice) {
    return {
      ok: false,
      code: "off_ladder",
      message: `${stageLabel(input.to)} is not a stage this lead can be moved to from Qualification.`,
      missing: [],
    };
  }
  if (!choice.available) {
    return {
      ok: false,
      code: "gate_shut",
      message: choice.missing.length === 0
        ? choice.reasons[0] ?? `${stageLabel(input.to)} is not open.`
        : `${stageLabel(input.to)} is not open yet. ${choice.missing.length} thing${
            choice.missing.length === 1 ? "" : "s"
          } still to do.`,
      missing: choice.missing,
    };
  }
  /* A stored list is a snapshot of the defaults, so the default codes are accepted
     whatever list a deployment has stored — a code that is not in it would turn a
     legitimate, audited move into a refusal for want of a word. */
  const codes = [...config["leads.stageSkipReasons"].map((r) => r.code), ...STAGE_SKIP_REASONS.map((r) => r.code)];
  if (!input.reasonCode || !codes.includes(input.reasonCode)) {
    return {
      ok: false,
      code: "skip_reason",
      message: `Say why ${skippedSentence(choice.skips)} ${choice.skips.length === 1 ? "is" : "are"} not needed. Pick one of the reasons.`,
      missing: [],
    };
  }
  return { ok: true, kind: "skipped", overriddenConditions: [], skippedStages: choice.skips };
}

/**
 * May this lead go to that rung — the whole of it, including the parts §28
 * leaves to configuration and the parts the engine deliberately does not know
 * about.
 *
 * The gate engine answers about CONDITIONS and nothing else, which is what
 * keeps it pure and compilable on a handset. Three things sit outside it and
 * are settled here:
 *
 *   - `leads.requireNextAction`. The engine adds §24's condition to every
 *     upward move on a real ladder, unconditionally, because it reads no
 *     configuration. Where a manager has turned the rule off, that one
 *     condition is lifted back out — and only that one, by id, so turning the
 *     setting off never quietly opens a gate it was not aimed at.
 *   - the reason codes. "Say why" is a field on a form rather than a condition,
 *     and the lists are configuration, so they are validated against
 *     `getConfig()` and never against a literal in this file.
 *   - who may pass a shut gate, and who may walk a lead back down. Both are a
 *     manager's; the caller has already asked its own auth layer and passes the
 *     answer in.
 */
export async function evaluateLeadStageMove(input: {
  /**
   * `id` is optional so a caller holding only a rung and a sales type still
   * compiles, and it is what lets a PARKED lead be resumed: where the lead is
   * on `on_hold` and an id is given, the rung it was parked from is read.
   */
  lead: Pick<LeadRow, "leadStage" | "leadSalesType"> & { id?: string; kind?: LeadRow["kind"] };
  gate: LeadGateInput;
  to: LeadStage;
  reasonCode?: string | null;
  override?: { reasonCode: string } | null;
  /** Whether the caller holds `lead.override`. Asked by the caller, not here. */
  canOverride: boolean;
}): Promise<LeadMoveDecision> {
  const { lead, to } = input;
  const from = lead.leadStage as LeadStage | null;
  const salesType = lead.leadSalesType as LeadSalesType | null;
  const config = await getConfig();

  if (!from) {
    return {
      ok: false,
      code: "not_on_funnel",
      message:
        "This account is not on the lead funnel, so there is no rung to move it to. Raise it as a lead first.",
      missing: [],
    };
  }
  if (from === to) {
    return {
      ok: false,
      code: "same_stage",
      message: `This lead is already at ${stageLabel(to)}.`,
      missing: [],
    };
  }

  /*
   * §— A PARK IS NOT A MOVE ALONG A LADDER, so the ladder is not asked about it.
   *
   * `on_hold` is on no ladder — `lead-ladder.ts` says so in as many words, and
   * `isParked` exists because of it — so `directionOf` answers `off_ladder` for
   * every park ever attempted, and the refusal below reads "On hold is not a
   * rung on this lead's ladder". Which is true and is the wrong question: a
   * pause displaces the rung rather than being one. Every park through the
   * console was refused on it for as long as the control existed, and the
   * salesman recording a genuine plant shutdown was told the app disagreed.
   *
   * It is answered HERE rather than by teaching `directionOf` a fifth
   * direction, because that function is a pure statement about ladders and a
   * park is the thing that is not on one.
   *
   * **NO REASON CODE IS DEMANDED HERE, and that is deliberate rather than an
   * omission.** This function is shared with the HANDSET — `dispatchItem` runs
   * the same evaluation over a payload a phone queued — and an APK cannot be
   * recalled. A build in somebody's pocket parks a lead with its own free-text
   * reason and no code, and rejecting that would put a real plant shutdown in
   * `/rejections` and lose the sentence with it. `advanceLeadStage` demands the
   * code from the console door, where the picker that offers it is on the
   * screen: the same split the resume date and the next action already live
   * under, two blocks down in that file.
   */
  /*
   * §— A LEAD THAT HAS ENDED CANNOT BE PAUSED. Asked BEFORE the park shortcut
   * below, which answers "passed" for any lead and any stage: parking a Lost
   * lead would walk it out of Lost by a side door that is not a reopen, and
   * parking a Won or Customer lead does not record a pause - it overwrites the
   * record of a sale. The record's own Park control was withheld on these four
   * stages for exactly that reason ("the server would cheerfully accept"), which
   * left the server itself unguarded for every other door - the All Leads bulk
   * action among them. A pause belongs to a lead that is still being worked.
   */
  if (isParked(to) && ENDED_STAGES.includes(from)) {
    return {
      ok: false,
      code: "cannot_park",
      message:
        from === "lost"
          ? "A Lost lead is reopened, not put on hold. Reopen it first if it is being worked again."
          : `${stageLabel(from)} is a sale on the record, so it cannot be put on hold. On hold is a pause for a lead that is still being worked.`,
      missing: [],
    };
  }

  if (isParked(to)) {
    return { ok: true, kind: "passed", overriddenConditions: [] };
  }

  let direction: MoveDirection = directionOf(from, to, salesType);

  /*
   * §— RESUMING A PARKED LEAD IS NOT A MOVE FROM A RUNG THAT DOES NOT EXIST.
   *
   * `on_hold` is on no ladder, so `directionOf(on_hold, anything)` answers
   * `off_ladder` and the refusal below read "Qualification is not a rung on
   * this lead's ladder" about a rung that plainly is — every resume
   * through this evaluator — the record, the board and the handset all share it —
   * was refused on it. The park DOES remember where it came from: the newest transition into
   * `on_hold` carries it as `from_stage`, and that is the only place it exists.
   *
   * So a resume is judged from the PARKED-FROM rung: back to it is `same`, up
   * from it is `up`, and below it is `down` — which demands a manager and a
   * reason like any step backwards. Everything after this block is untouched,
   * so the target's own gate is asked exactly as for any other move (including
   * §24's next action), and no business rule is bypassed.
   *
   * Where the parked-from rung is unknown (a park written before the
   * transitions table) or is no longer on this lead's ladder (the sales type
   * changed while it was parked) there is nothing to walk back from, so the
   * target is treated as an ordinary move up and its gate decides. A target not
   * on the CURRENT ladder is refused as before.
   */
  if (direction === "off_ladder" && isParked(from)) {
    direction = await resumeDirection(lead.id, to, salesType);
  }

  /*
   * §— `new` AND `contacted` ARE THE OLD SPELLING OF SUSPECT, and a lead still
   * spelled that way can be moved to the Suspect it already is.
   *
   * A lead raised before the funnel, or imported, sits at `new` or `contacted`.
   * Give it a sales type and it is judged against the funnel ladder, which
   * starts at `suspect` — so `directionOf` answered `off_ladder` and the move to
   * Suspect was refused with "Suspect is not a rung on this lead's ladder.
   * Change the sales type first", about a lead whose sales type was already set.
   * `setLeadSalesType` leaves the stage alone on the stated understanding that
   * the lead then moves to the foot of its new ladder; this is the move that
   * understanding promised. The calling desk's convert-to-Prospect already
   * treats the three as one thing (`funnelStageFor`).
   *
   * Narrow on purpose: only `new`/`contacted`, only to `suspect`, only onto a
   * ladder that has it. Nothing is established at those rungs that the move
   * could throw away and it is not a step forward, so no gate is asked — the
   * transition row is written like any other move. `lost`, `on_hold`, `won` and
   * the legacy `qualified` all stay off the ladder, as does every other target.
   */
  /* A lead still stored under a retired word (`new`, `contacted`, `qualified`)
     moved to the rung that word now means is a real write — it puts the
     ladder's own word on the row — so it passes rather than reading as a move
     to where the lead already stands. */
  if (
    (direction === "off_ladder" || direction === "same") &&
    from !== to &&
    foldStage(from) === to &&
    ladderFor(salesType).includes(to) &&
    /* Rewording a stored `won` must not be what puts a lead on the book. */
    !(lead.kind === "lead" && isOnTheBookAt(to, salesType))
  ) {
    return { ok: true, kind: "passed", overriddenConditions: [] };
  }

  /* Walking a lead back DOWN undoes work somebody recorded, which is why the
     ladder engine's own `previousStage` says in as many words that it is for a
     manager reverting one. A reason is demanded with it for the same reason a
     loss demands one: a lead that went backwards and nobody explained teaches
     nothing to whoever picks it up next. */
  if (direction === "down") {
    if (!input.canOverride) {
      return {
        ok: false,
        code: "revert_not_permitted",
        message:
          "Putting a lead back down its ladder is a manager's. Ask yours to do it, and say what changed.",
        missing: [],
      };
    }
    if (!input.reasonCode && !input.override?.reasonCode) {
      return {
        ok: false,
        code: "override_reason",
        message: "Say why this lead is going back down. A step backwards nobody explained teaches nothing.",
        missing: [],
      };
    }
    return { ok: true, kind: "reverted", overriddenConditions: [] };
  }

  if (direction === "off_ladder") {
    return {
      ok: false,
      code: "off_ladder",
      message: `${stageLabel(to)} is not a rung on this lead's ladder. Change the sales type first if that is what you meant.`,
      missing: [],
    };
  }

  /* §26 — a loss is allowed at every rung and always demands a code. The gate
     engine says so too, and it answers `open` for `lost` on purpose: the
     conditions are met by definition, and "say why" is a form field. */
  if (to === "lost") {
    const codes = config["leads.lostReasons"].map((r) => r.code);
    if (!input.reasonCode || !codes.includes(input.reasonCode)) {
      return {
        ok: false,
        code: "lost_reason",
        message:
          "A loss nobody explained teaches nothing. Pick one of the reasons before closing this lead.",
        missing: [],
      };
    }
    return { ok: true, kind: "passed", overriddenConditions: [] };
  }

  /* §5 — the reason a Suspect became a Prospect is recorded ON this move, so
     it is validated here and fed into the gate below. Without it the gate's
     own `prospect_reason` condition refuses, which is the same refusal said
     less usefully. */
  if (to === "prospect") {
    const codes = config["leads.prospectReasons"].map((r) => r.code);
    /* The reason is OPTIONAL: blank passes. One that is given must still be a
       listed code — a free-text reason is how "good potential" got recorded. */
    if (input.reasonCode && !codes.includes(input.reasonCode)) {
      return {
        ok: false,
        code: "prospect_reason",
        message:
          "Say why this is worth pursuing. A free-text box answers that question with 'good potential' every time, so pick one of the reasons.",
        missing: PROSPECT_CONDITIONS.filter((c) => c.id === "prospect_reason"),
      };
    }

    /*
     * ALL SEVEN, VALID, ON EVERY DOOR — and NO WAY ROUND THEM.
     *
     * This function is the one every route to Prospect passes: the stage
     * button, the calling desk's conversion, the Sales Manager's verification,
     * the board and the handset. So the rule is enforced HERE and not only in
     * the dialog that happens to ask: the gate below asks whether each answer is
     * PRESENT (and calls any finite number an answer, zero litres included),
     * this asks whether each is a real one. And for a Prospect two of the
     * gate's own escape hatches are shut:
     *   - a manager's override, which passes a gate that is closed, and
     *   - `leads.requireNextAction` switched off, which lifts the next action.
     * Both exist for the later rungs; neither applies to the first promotion.
     */
    if (input.override) {
      return {
        ok: false,
        code: "prospect_no_override",
        message:
          "A Suspect cannot be moved to Prospect past a closed gate, whoever asks. Answer the required questions first.",
        missing: [],
      };
    }
    const faults = prospectAnswerFaults(
      {
        customerType: input.gate.customerType ?? null,
        monthlyLitres: input.gate.monthlyLitres ?? null,
        competitor: input.gate.competitor ?? null,
        requiredProductId: input.gate.requiredProductId ?? null,
        contactPerson: input.gate.contactPerson ?? null,
        gstin: input.gate.gstin ?? null,
        nextAction: input.gate.nextAction ?? null,
        nextActionDate: input.gate.nextActionDate ?? null,
        reasonCode: input.reasonCode ?? null,
      },
      { reasonCodes: codes },
    );
    if (faults.length > 0) {
      return {
        ok: false,
        code: "prospect_answers",
        message: `A Prospect needs its required answers, each a real one. ${faults.map((f) => f.message).join(" ")}`,
        missing: faults.map((f) => ({
          id: PROSPECT_ANSWERS.find((a) => a.field === f.field || (f.field === "nextActionDate" && a.field === "nextAction"))?.id ?? f.field,
          says: f.message,
        })),
      };
    }
  }

  const verdict = gateTo(
    {
      ...input.gate,
      prospectReasonRecorded: input.gate.prospectReasonRecorded || to === "prospect",
    },
    to,
  );

  /* §24 is the engine's, the SETTING is a manager's, and lifting it is done by
     id rather than by rebuilding the list — a filter on "conditions about the
     next action" would take out anything that ever mentions one. */
  const missing =
    config["leads.requireNextAction"] || to === "prospect"
      ? verdict.missing
      : verdict.missing.filter((c) => c.id !== "next_action");

  if (missing.length === 0) {
    return { ok: true, kind: "passed", overriddenConditions: [] };
  }

  /* THE VERIFICATION OF A SHOP LEAD CANNOT BE OVERRIDDEN. It is the only check
     between a Prospect and an order (the GST check is inside it), and a lead
     moved past it by override would read as verified to every later gate,
     conversion to a customer included. */
  const unverified = missing.find((c) => c.id === "manager_verified");
  if (unverified && isShortFunnel(salesType)) {
    return { ok: false, code: "gate_shut", message: `${stageLabel(to)} is not open yet. ${unverified.says}.`, missing };
  }

  /* NOBODY BECOMES A CUSTOMER BY OVERRIDE. A stage that puts the account on the
     book converts it, and conversion is earned by an approved order. Accounts'
     own "convert directly" is a separate, audited action and does not pass here. */
  if (input.override && lead.kind !== "customer" && isOnTheBookAt(to, salesType)) {
    return {
      ok: false,
      code: "gate_shut",
      message: `${stageLabel(to)} makes this lead a customer, so it cannot be passed by override. ${missing.map((c) => c.says).join("; ")}.`,
      missing,
    };
  }

  if (!input.override) {
    return {
      ok: false,
      code: "gate_shut",
      message: `${stageLabel(to)} is not open yet. ${missing.length} thing${
        missing.length === 1 ? "" : "s"
      } still to do.`,
      missing,
    };
  }

  if (!config["leads.allowManagerOverride"]) {
    return {
      ok: false,
      code: "override_not_offered",
      message:
        "Passing a gate that is shut has been switched off for this deployment. The conditions have to be met.",
      missing,
    };
  }
  if (!input.canOverride) {
    return {
      ok: false,
      code: "override_not_permitted",
      message: "Only a manager can move a lead past a gate that is shut.",
      missing,
    };
  }
  /* The three reasons a verifying call uses when readiness asks for a move are
     accepted whatever list a deployment has stored: a stored list is a
     snapshot of the defaults, and a code that is not in it would turn a
     legitimate, audited move into a refusal for want of a word. */
  const overrideCodes = [
    ...config["leads.overrideReasons"].map((r) => r.code),
    ...READINESS_OVERRIDE_REASONS.map((r) => r.code),
  ];
  if (!overrideCodes.includes(input.override.reasonCode)) {
    return {
      ok: false,
      code: "override_reason",
      message:
        "An override has to say why. The commonest honest answer is that the work was done and recorded afterwards.",
      missing,
    };
  }

  return { ok: true, kind: "overridden", overriddenConditions: missing.map((c) => c.id) };
}

/** Thrown by `applyLeadStageMove` when `expectFrom` no longer matches the lead. */
export class StageAlreadyMoved extends Error {
  constructor() {
    super("The lead has already moved off the rung this move was made from.");
    this.name = "StageAlreadyMoved";
  }
}

export type LeadMoveActor = {
  userId: string;
  /**
   * The hat that carried it — level AND app, for `actor_role` and `actor_app`.
   * Null is not recorded. The app half became load-bearing when roles stopped
   * being job titles: `associate` on its own no longer says who acted.
   */
  hat: Hat | null;
  sourceApp: "crm" | "mbos";
};

/**
 * Write the move: the transition, the rung, the promotion, and who to tell.
 *
 * ONE TRANSACTION, and the promotion is the reason it has to be. A lead that
 * reached its first order with `kind` still reading `lead` is a row about
 * thirty readers get wrong — the calling queue's prospect cadence, the owner's
 * funnel, sales attribution, the buying cycle — and a lead promoted with no
 * transition row behind it is a `kind` nobody can account for. Half of this is
 * worse than none of it.
 */
export async function applyLeadStageMove(
  actor: LeadMoveActor,
  lead: LeadRow,
  to: LeadStage,
  o: {
    decision: Extract<LeadMoveDecision, { ok: true }>;
    reasonCode?: string | null;
    note?: string | null;
    nextAction?: {
      action: string;
      date: string;
      ownerId: string;
      outcome?: string | null;
    } | null;
    /**
     * §— PARKING A LEAD, and the two facts that make it a pause rather than a
     * quiet death.
     *
     * OPTIONAL here on purpose, and demanded by the WEB action instead. An APK
     * cannot be recalled, so handsets in the field go on parking leads the way
     * the build in somebody's pocket knows how — and refusing those would turn
     * a salesman recording a real plant shutdown into a rejection he cannot
     * act on. The handset has always demanded its own reason; the resume date
     * is asked where it can be asked.
     */
    hold?: { reason?: string; resumeDate: string } | null;
    /** The reason's wording, for the timeline sentence of a skipped move only. */
    reasonLabel?: string | null;
    /** The business date, resolved by the caller — engines read no clock. */
    day: string;
    /**
     * The rung the caller read the lead on. Where it is given, the move is made
     * only if the lead is STILL there when the transaction takes its lock —
     * otherwise `StageAlreadyMoved` is thrown and nothing is written. It is what
     * makes a move that two doors can both attempt (a verification arriving from
     * the console and from a phone at the same moment) happen once, with one
     * transition row, instead of twice. Optional and additive: no existing
     * caller passes it, and the handset's own moves are unaffected.
     */
    expectFrom?: LeadStage | null;
    /**
     * A conversion that knows about Submit for Verification: a shop Prospect is
     * held with its owner instead of being routed to the manager now. Absent is
     * the old behaviour, which is what every older handset gets.
     */
    holdForSubmit?: boolean;
  },
): Promise<{ transitionId: string; promoted: boolean; held: boolean }> {
  const salesType = lead.leadSalesType as LeadSalesType | null;
  const from = lead.leadStage as LeadStage | null;
  const transitionId = `lst_${randomUUID().slice(0, 12)}`;

  /*
   * §22 — reaching the promoting rung puts the account on the book.
   *
   * `isOnTheBookAt` answers about the rung and UPWARDS, not the exact rung, so
   * a lead a manager moved straight from qualification to payment is promoted
   * too: it has plainly ordered, and asking only about the exact rung would
   * leave it a lead for ever. It is guarded on `kind` still being `lead`
   * because a repeat customer climbing to the ladder's own `customer` rung
   * must not be "promoted" a second time and have its converted date rewritten.
   */
  const promoted = lead.kind === "lead" && isOnTheBookAt(to, salesType);

  /*
   * A NEW PROSPECT IS HANDED TO ITS VERIFIER, whichever door made it.
   *
   * The Calling desk's Convert to Prospect always did this; the stage button,
   * the board, a bulk move and the handset did not, so their Prospects sat
   * with the next action still on whoever moved them and nobody told to
   * verify. The same resolver answers here (`resolveProspectVerifier`), and the
   * next action becomes the verification call, owed to that person. Skipped
   * where it is already routed (the caller's next action IS the verification)
   * or already verified (a verified request being settled). Where nobody can
   * be named the move still happens — refusing it here would turn a handset's
   * move into a rejection — and the lead's history says why nobody was told.
   */
  let nextAction = o.nextAction ?? null;
  let routed: { managerId: string; fallbackNote: string | null } | null = null;
  let unrouted: string | null = null;
  const held =
    Boolean(o.holdForSubmit) && to === "prospect" && from !== "prospect" && !lead.leadVerifiedAt && isShortFunnel(salesType);
  if (held) {
    nextAction = {
      action: SUBMIT_NEXT,
      date: o.day,
      ownerId: lead.ownerId ?? actor.userId,
      outcome: "Check the answers, then send it to the Sales Manager",
    };
  } else if (to === "prospect" && from !== "prospect" && !lead.leadVerifiedAt && nextAction?.action !== QUAL_NEXT.verify) {
    const { resolveProspectVerifier } = await import("./prospect-verifier-route");
    const r = await resolveProspectVerifier(lead, actor.userId);
    if (r.ok) {
      routed = r;
      const cfg = await getConfig();
      nextAction = {
        action: QUAL_NEXT.verify,
        date: addDays(o.day, cfg["leads.verificationDueDays"]),
        ownerId: r.managerId,
        outcome:
          "Verify the visit and what was collected, then Qualification opens" + (r.fallbackNote ? ` — ${r.fallbackNote}` : ""),
      };
    } else {
      unrouted = r.message;
    }
  }

  await db.transaction(async (tx) => {
    if (o.expectFrom !== undefined) {
      const [current] = await tx
        .select({ stage: customers.leadStage })
        .from(customers)
        .where(eq(customers.id, lead.id))
        .for("update");
      if (current?.stage !== o.expectFrom) throw new StageAlreadyMoved();
    }

    await tx.insert(leadStageTransitions).values({
      id: transitionId,
      customerId: lead.id,
      fromStage: from,
      toStage: to,
      salesType,
      kind: o.decision.kind,
      reasonCode: o.reasonCode ?? null,
      note: o.note ?? null,
      overriddenConditions: o.decision.overriddenConditions,
      skippedStages: o.decision.skippedStages ?? null,
      actorId: actor.userId,
      actorRole: actor.hat?.role ?? null,
      actorApp: actor.hat?.app ?? null,
    });

    const set: Partial<typeof customers.$inferInsert> = {
      leadStage: to,
      leadStageSince: o.day,
      /* Any move is work on the lead, and staleness is measured from the last
         thing that happened rather than from the last note somebody typed. */
      leadLastActivityDate: o.day,
      updatedAt: new Date(),
    };

    if (to === "prospect" && from !== "prospect") {
      set.leadSubmitHeldAt = held ? new Date() : null;
      set.leadSubmittedAt = null;
      set.leadReturnedAt = null;
    }

    if (nextAction) {
      set.leadNextAction = nextAction.action;
      set.leadNextActionDate = nextAction.date;
      set.leadNextActionOwnerId = nextAction.ownerId;
      set.leadNextActionOutcome = nextAction.outcome ?? null;
    }

    /* The column has held free text since before the funnel existed and now
       holds a CODE, which is the whole point of §26: "how many did we lose on
       credit terms this quarter" is a question somebody can ask of a code and
       cannot ask of a grep. Old rows keep their sentences and still read. */
    if (to === "lost" && o.reasonCode) set.leadLostReason = o.reasonCode;

    /*
     * §— A LOST LEAD OWES NOBODY ANYTHING FURTHER.
     *
     * §24's next action is a promise about WORKING this lead — the day, the
     * person, and what they are expected to come back with — and a lead closed
     * lost has nothing left to come back about. Left standing, it would go on
     * reading as an active promise on the one screen (Next actions & nurture,
     * the Lost list itself) that exists to say who is owed what: a lead that
     * closed lost yesterday would still show tomorrow's call as outstanding,
     * to a telecaller who has no reason to make it.
     *
     * All four are cleared together, the same way they are written together in
     * `o.nextAction` above — an owner or an outcome left behind describes a
     * promise that no longer exists.
     */
    if (to === "lost") {
      set.leadNextAction = null;
      set.leadNextActionDate = null;
      set.leadNextActionOwnerId = null;
      set.leadNextActionOutcome = null;
    }

    /*
     * §— ON HOLD IS A PAUSE, AND A PAUSE HAS TO SAY WHEN IT ENDS.
     *
     * Parking already demanded a reason, and a reason alone is how a lead sits
     * for six months: "back after Diwali" is a sentence nobody is watching, so
     * a parked lead stayed parked until somebody happened to scroll past it. A
     * DATE is a thing a worklist can be built from, which is the difference
     * between a pause and a quiet death.
     *
     * Both written together or neither, because a resume date with no reason
     * says a lead comes back and not why anybody stopped, and a reason with no
     * date is what this exists to end.
     */
    if (to === "on_hold" && o.hold) {
      set.leadHoldReason = o.hold.reason ?? null;
      set.leadHoldResumeDate = o.hold.resumeDate;
      /*
       * WHICH of the six, beside the sentence — and read off `o.reasonCode`
       * rather than out of the hold object, so the code on the customer row
       * and the code on the transition row this same transaction writes are
       * ONE value read once. Two fields would be two answers to "why was this
       * parked" about one park, and the half that drifts is whichever the
       * screen somebody is reading happens to use.
       *
       * The customer column is the CURRENT park and the transition is the
       * history, which is exactly the split `leadLostReason` lives under two
       * blocks up. It matters more here than there, because a park ENDS: the
       * block below clears these columns when the lead comes back, and the
       * transition is then the only surviving statement that this lead was
       * ever stopped for a plant shutdown.
       *
       * A handset park arrives with no code at all and writes null rather than
       * being refused — see the option's own note above. Null here is "nobody
       * picked one", which every screen draws as itself rather than guessing.
       */
      set.leadHoldReasonCode = o.reasonCode ?? null;
    }

    /*
     * COMING BACK CLEARS THEM. A lead moved off `on_hold` to any rung is no
     * longer parked, and a stale resume date left on the row would keep it on
     * the resume worklist for ever — a list that shows leads nobody needs to
     * resume is one people stop opening. The REASON goes with it: it answered
     * "why is this stopped", and it is not stopped.
     */
    if (from === "on_hold" && to !== "on_hold") {
      set.leadHoldReason = null;
      set.leadHoldResumeDate = null;
      /* The code goes with the sentence and for the same reason: it answered
         "why is this stopped" about a lead that is no longer stopped. Left
         behind it would be the one column on the row that still describes a
         park somebody ended, and the counting question this list exists for is
         asked of the transitions, which keep every park this lead ever had. */
      set.leadHoldReasonCode = null;
    }

    if (promoted) {
      set.kind = "customer";
      set.leadConvertedAt = new Date();
      /*
       * Scope has to resolve to somebody who can sign in and see the work.
       * `ASSIGNED_TO_SQL` reads a lead through `owner_id` and a customer
       * through `sales_am_id`, so a promotion that left the sales seat empty
       * would take the account off the very person who won it — on the day
       * they won it. It is only ever FILLED here, never moved: reassignment is
       * `customer.reassign`, which is accounts' and admin's for reasons that do
       * not stop applying because a lead was promoted.
       */
      set.salesAmId = lead.salesAmId ?? lead.ownerId;
      /*
       * §22 — the lead manager hands over to the relationship owner.
       *
       * That seat is the person who owed the verification call, the nurture
       * tasks and the files, and every one of those is about WINNING the
       * account. Left in place it would go on generating a lead's worklist
       * against a customer who has been buying for a year. `leadManagerDecidedAt`
       * is left alone: when they were given it is a fact about the past, and
       * the empty seat is what says they no longer hold it.
       */
      set.leadManagerId = null;
    }

    await tx.update(customers).set(set).where(eq(customers.id, lead.id));

    /*
     * A LOST LEAD LEAVES THE HANDSETS, and a reopened one comes back.
     *
     * `openLeads` stops sending a lead the moment it is `lost`, and a pull
     * only says what exists — so without a tombstone it sat under Leads on
     * every phone that held it, at the rung it was lost from, for ever.
     * Everybody (`null`): it is a fact about the lead, and a phone that never
     * held it archives nothing. Leaving `lost` withdraws it, and the moved
     * `updated_at` above sends the lead again (`upsertLeads` un-archives).
     */
    if (to === "lost" && from !== "lost") {
      await tombstoneLeadFor(tx, lead.id, null, "lead_lost");
    } else if (from === "lost" && to !== "lost") {
      await liftLeadTombstones(tx, lead.id, null, ["lead_lost"]);
    }

    /*
     * §13's NURTURE SEQUENCE STOPS CHASING A LEAD THAT IS CLOSED.
     *
     * `raiseNurtureTasks` fires these off `mbos_tasks`, keyed on
     * `sourceType = NURTURE_SOURCE_TYPE`, `customerId = <this lead>` — a task
     * asking a lead manager to chase a sample review, or a salesman to make a
     * repeat visit, on a lead that has just been told to stop. Closed rather
     * than deleted, exactly as `closeNurtureTasks` in `mbos-jobs.ts` already
     * closes these for the same reason a sample review is: a task somebody
     * already completed is a record of them doing it, and `cancelled` is the
     * honest status for one the world overtook rather than one that was done.
     *
     * SCOPED TO THIS LEAD AND THIS SOURCE TYPE ALONE. Verification calls,
     * validation calls, sample chases and negotiation/requirement visits raise
     * their own task rows under their own `sourceType`s — a different kind of
     * work with its own reason to still be open — and closing those was never
     * asked for and is not done here: "close only the relevant nurture tasks,
     * never unrelated ones" is the rule, and the source type is what tells
     * them apart.
     */
    if (to === "lost") {
      await tx
        .update(mbosTasks)
        .set({
          status: "cancelled",
          completionNote: "The lead this task chases was closed lost.",
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(mbosTasks.customerId, lead.id),
            eq(mbosTasks.sourceType, NURTURE_SOURCE_TYPE),
            inArray(mbosTasks.status, ["open", "in_progress"]),
          ),
        );
    }

    /*
     * §25 — the shared stream, which leads have written nothing to until now.
     *
     * A telecaller opening the record and a salesman standing in the shop read
     * the same timeline, and a lead that climbed six rungs without leaving a
     * mark on it looked like an account nobody had touched. The source record
     * is the transition, so a replayed sync lands on the row that is already
     * there rather than a second sentence about one move.
     */
    await writeTimelineEvent(tx, {
      customerId: lead.id,
      eventType: o.decision.kind === "skipped" ? MBOS_EVENT.leadStageSkipped : MBOS_EVENT.leadStage,
      sourceApp: actor.sourceApp,
      sourceRecordId: transitionId,
      occurredAt: new Date(),
      actorUserId: actor.userId,
      summary: stageMoveSummary(from, to, o.decision, promoted, o.reasonLabel),
    });

    if (promoted) {
      /*
       * Both people are told, and the incoming one especially: an account has
       * arrived in their book without them asking, and the first they would
       * otherwise know is a list that grew overnight. One notification each,
       * never one per event, and never one to the person who did it — they are
       * looking at the screen that says so.
       */
      const notMe = (id: string | null | undefined) => (id && id !== actor.userId ? id : null);
      const href = `/crm/customers/${lead.id}`;
      const onBook = `${lead.name} reached ${stageLabel(to)} and is on the book.`;
      await notifyEvent(
        "leads.lead.promoted",
        {
          message: { title: `${lead.name} is now a customer`, body: onBook, kind: "info", href },
          to: {
            leadManager: notMe(lead.leadManagerId) && {
              userId: lead.leadManagerId!,
              title: `${lead.name} is now a customer`,
              body: `${onBook} The lead manager seat is released — the account is now the relationship owner's.`,
              kind: "info",
              href,
            },
            sales: notMe(set.salesAmId) && {
              userId: set.salesAmId!,
              title: `${lead.name} is now a customer`,
              body: `${onBook} It is in your book from today.`,
              kind: "info",
              href,
            },
          },
          actorId: actor.userId,
        },
        { tx },
      );
    }

    await tx.insert(auditLog).values({
      id: `aud_${randomUUID().slice(0, 12)}`,
      actorId: actor.userId,
      action: promoted ? "lead.stage.promote" : "lead.stage.move",
      entityType: "customer",
      entityId: lead.id,
      actorRole: actor.hat?.role ?? null,
      actorApp: actor.hat?.app ?? null,
      beforeState: { stage: from, kind: lead.kind, leadManagerId: lead.leadManagerId },
      afterState: {
        stage: to,
        kind: promoted ? "customer" : lead.kind,
        transitionKind: o.decision.kind,
        overriddenConditions: o.decision.overriddenConditions,
        reasonCode: o.reasonCode ?? null,
        source: actor.sourceApp,
      },
    });
  });

  /* After the commit, and never able to undo it: tell the verifier, and say on
     the lead's history why the settings were used or why nobody was named. */
  if (routed || unrouted) {
    try {
      if (routed?.fallbackNote || unrouted) {
        await writeTimelineEvent(db, {
          customerId: lead.id,
          eventType: CRM_EVENT.verifierFallback,
          sourceApp: actor.sourceApp,
          sourceRecordId: `${transitionId}:verifier`,
          occurredAt: new Date(),
          actorUserId: actor.userId,
          summary: routed?.fallbackNote ?? `Nobody could be named to verify this Prospect: ${unrouted}`,
        });
      }
      if (routed) {
        const href = `/crm/leads/${lead.id}/review`;
        await notifyEvent("leads.prospect.created", {
          message: {
            title: `${lead.name} is ready to verify`,
            body: `${lead.name} was made a Prospect. Qualification opens when the Sales Manager verifies it.`,
            kind: "info",
            href,
          },
          to: {
            verifier: routed.managerId !== actor.userId && {
              userId: routed.managerId,
              title: `${lead.name} is ready to verify`,
              body: `${lead.name} was made a Prospect. Qualification opens when you verify it.`,
              kind: "info",
              href,
            },
          },
          actorId: actor.userId,
        });
      }
    } catch {
      /* a courtesy on top of a completed move */
    }
  }

  return { transitionId, promoted, held };
}

/** One line for the shared stream. Short enough to sit in a list on a phone. */
function stageMoveSummary(
  from: LeadStage | null,
  to: LeadStage,
  decision: Extract<LeadMoveDecision, { ok: true }>,
  promoted: boolean,
  reasonLabel?: string | null,
): string {
  /* A skipped move names what was NOT climbed and why, so the stream cannot
     read like an ordinary climb. */
  if (decision.kind === "skipped") {
    const skipped = decision.skippedStages?.length
      ? ` — ${skippedSentence(decision.skippedStages)} not climbed`
      : "";
    const why = reasonLabel ? `. Reason: ${reasonLabel}` : "";
    return `Lead moved from ${from ? stageLabel(from) : "Qualification"} to ${stageLabel(to)}${skipped}${why}`;
  }
  const head =
    decision.kind === "reverted"
      ? `Lead moved back to ${stageLabel(to)}`
      : `Lead moved to ${stageLabel(to)}`;
  const whence = from ? ` from ${stageLabel(from)}` : "";
  /* An override says so on the stream itself. A move that skipped conditions
     and read identically to one that met them is precisely the record §28
     exists to prevent. */
  const how = decision.kind === "overridden" ? " — passed a gate that was shut" : "";
  const book = promoted ? ". They are on the book from today." : "";
  return `${head}${whence}${how}${book}`;
}

/* ------------------------------------------------------ §7 the lead manager */

/**
 * Who covers this lead's region, for the default `assignLeadManager` offers.
 *
 * **No rows for a manager means national**, which is the rule
 * `mbos_manager_territories` already carries and the reason this could ship
 * without changing the meaning of a single existing row. So the answer is
 * whoever names this region, and failing that whoever names no region at all —
 * a permission model that silently narrows what people already hold is one
 * nobody can deploy, and the same is true of a worklist.
 */
export async function leadManagerCandidates(
  region: string | null,
  city: string | null = null,
): Promise<{ id: string; name: string; national: boolean }[]> {
  const [managers, territories] = await Promise.all([
    db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(and(eq(users.role, "manager"), eq(users.active, true))),
    db
      .select({
        userId: mbosUserTerritories.userId,
        kind: mbosUserTerritories.kind,
        region: mbosUserTerritories.region,
        parent: mbosUserTerritories.parent,
      })
      .from(mbosUserTerritories),
  ]);

  const covered = new Map<string, typeof territories>();
  for (const t of territories) {
    covered.set(t.userId, [...(covered.get(t.userId) ?? []), t]);
  }

  /* The lead's place, read the way `territoryClause` reads a shop's: a state on
     every spelling of it, a city plain, trimmed and case-insensitive. The
     sheet also writes whole postal addresses into `city`, so the first
     comma-separated field is what is compared. */
  const leadState = stateKey(region);
  const leadCity = (city ?? "").split(",")[0].trim().toLowerCase();
  /* A district or town row is matched on the reviewed tree, so the lead's
     town is placed there first — read only when somebody holds such a row. */
  const index = await placeIndexFor(territories);
  const onTree = index
    ? treeNamesFor(index, { state: canonicalState(region) || null, city: leadCity || null })
    : null;
  const covers = (t: (typeof territories)[number]): boolean => {
    if (t.kind === "district" || t.kind === "town") {
      return (
        !!onTree &&
        matchesTerritory(
          { kind: t.kind as TerritoryKind, value: t.region, parent: t.parent ?? "" },
          { state: onTree.state, district: onTree.district, town: onTree.town },
        )
      );
    }
    if (t.kind === "state" || t.kind === "region") {
      return leadState !== "" && stateVariants(t.region).includes(leadState);
    }
    if (t.kind === "city") {
      if (!leadCity || t.region.trim().toLowerCase() !== leadCity) return false;
      /* A city picked under a state only matches inside it. */
      return !t.parent?.trim() || (leadState !== "" && stateVariants(t.parent).includes(leadState));
    }
    return false;
  };

  const out: { id: string; name: string; national: boolean }[] = [];
  for (const m of managers) {
    /* A candidate has to be somebody who can actually DO the verification.
       `users.role` is the widest level held under any hat, so an Accounts-only
       manager reads as "manager" here and would be handed a verification call
       the capability check then refuses - a Prospect nobody can verify, with the
       cause in a matrix nobody is looking at. `lead.verify` is asked of the
       hats, which is the same question the verification action itself asks. */
    if (!canAny(await hatsFor({ id: m.id, role: "manager" }), "lead.verify")) continue;
    const mine = covered.get(m.id);
    /* No rows at all is national. Rows that are all somewhere else is a
       manager who covers a different part of the country, and offering them
       here would make the default meaningless. A state, region or city row is
       all matched — the lead's real geography, not only `territory_region`,
       which is empty on most of the book. */
    if (!mine) out.push({ id: m.id, name: m.name, national: true });
    else if (mine.some(covers)) out.push({ id: m.id, name: m.name, national: false });
  }
  /* Whoever names this region sorts above whoever covers everywhere: a
     regional answer is the better default and the picker is read top-down. */
  return out.sort((a, b) => Number(a.national) - Number(b.national));
}

/**
 * The same answer, asked about a LEAD rather than about a region.
 *
 * `assignLeadManager` reads the region off the row it has already fetched and
 * calls `leadManagerCandidates` with it. The record page has no region on it —
 * `LeadRecord` carries the five seats and not the geography behind them — so a
 * screen offering the same default would otherwise have to work out who covers
 * this lead a second way, and the half that drifts is always the half somebody
 * is reading. This is one column read and a delegation: the picker and the
 * action cannot name different people, and the head of this list is exactly who
 * the action picks when nobody names anybody.
 *
 * An unknown id answers with an empty list rather than throwing. Whether this
 * person may see this lead is `reachableLead`'s question, asked in the action
 * and asked again before the page draws; a candidate list is not the place to
 * answer it, and a thrown error here would take a whole record page down over a
 * picker.
 */
export async function leadManagerCandidatesFor(
  customerId: string,
): Promise<{ id: string; name: string; national: boolean }[]> {
  const [row] = await db
    .select({ territoryRegion: customers.territoryRegion, region: customers.region, city: customers.city })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  if (!row) return [];
  return leadManagerCandidates(row.territoryRegion?.trim() || row.region?.trim() || null, row.city);
}

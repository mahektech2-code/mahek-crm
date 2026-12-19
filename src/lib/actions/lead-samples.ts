"use server";

import { assertLeadInScope } from "@/lib/services/lead-scope";
import { revalidatePath } from "next/cache";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import {
  auditLog,
  customers,
  mbosApprovals,
  mbosSamples,
  mbosTasks,
  products,
  sampleFeedback,
} from "@/db/schema";
import {
  requireCapability,
} from "@/lib/access-control";
import { getConfig } from "@/lib/config/store";
import { businessDate } from "@/lib/business-date";
import type { NurtureConfig } from "@/lib/engines/lead-nurture";
import { qualifiedForSample } from "@/lib/engines/lead-ladder";
import {
  ACTIVE_FEEDBACK_FIELDS,
  REASON_CODE_NEEDING_REMARKS,
  SAMPLE_SENDING_MODES,
  isMeaningfulAnswer,
  trialReviewProblem,
  type LeadSalesType,
  type LeadStage,
  type SampleState,
} from "@/lib/lead-labels";
import {
  closeNurtureTasks,
  closeSampleTasks,
  openNurtureTaskIdsFor,
  raiseNurtureTasks,
} from "@/lib/mbos-jobs";
import { today } from "@/lib/recompute";
import { moveLeadForSample } from "@/lib/services/sample-stage";
import { sampleEligibility } from "@/lib/services/lead-qualification-flow-service";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { writeTimelineEvent, MBOS_EVENT } from "@/lib/timeline";
import { confirmImpact } from "@/lib/impact/registry";
import type { ImpactConfirmation } from "@/lib/impact/types";

/* ---------------------------------------------------------------------------
 * §15 and §16 — a sample, from the asking to the answer.
 *
 * A sample is the most expensive thing a lead can ask for. It costs stock, it
 * costs a courier, and every bit of its value is in an opinion somebody has to
 * go and collect afterwards. So the journey is recorded step by step —
 * requested, approved, dispatched, received, tried, reviewed — and each step is
 * a date with a name against it, because with one status column "approved three
 * weeks ago and never sent" and "under evaluation on a customer's bench" looked
 * identical, and only one of those is stock nobody gave away.
 *
 * TWO RECORDS, ONE DECISION, ONE TRANSACTION.
 *
 * The approval lives in `mbos_approvals` with `type = 'sample'` — the one table
 * every approval in MBOS uses, so that "who asked, who decided, when, and what
 * did they say" is answered the same way for a sample as for an expense claim.
 * `AGENTS.md` is explicit that a subject's state is DERIVED from that table and
 * never written beside it, and this file bends that rule in exactly one
 * direction and no further: `mbos_samples.state` is the sample's own POSITION
 * ON ITS JOURNEY, of which the approval decides only the second rung. The other
 * five — dispatched, received, tried, reviewed, cancelled — are not approvals
 * of anything and there is no approval row that could carry them.
 *
 * What keeps the two honest is that they move in ONE TRANSACTION and in one
 * function: `decideSample` writes the approval row and the state together, so
 * there is no window in which a sample is approved and unapproved at once, and
 * nothing else in the codebase writes either. A screen showing a rejection
 * beside a dispatch is what two writers would produce, and it is the exact
 * failure the original rule was written about.
 *
 * Reads are `lib/services/sample-service.ts`. Writes are here.
 * ------------------------------------------------------------------------- */

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

/**
 * Saying yes to a sample is a manager's, and it is `sample.approve`.
 *
 * The capability had to be ADDED rather than borrowed, and the reason is worth
 * keeping: `can()` falls through to `!MANAGER_ONLY.has(...)` for a capability it
 * does not recognise, so one that does not exist is one EVERYBODY holds. Casting
 * a string into `Capability` to get moving would not have been a stopgap, it
 * would have been a hole — the salesman approving the stock he had just asked
 * for, silently, with an audit row naming a permission nobody had granted.
 *
 * It is manager-and-admin rather than "anybody but the requester". A manager who
 * raised a sample for one of his own people and then approves it is doing an
 * ordinary day's work at nine people, and refusing that is defeated in a minute
 * by asking a colleague to click the button — the combination is allowed and the
 * audit row names the hat that carried it.
 */

/** The desk writes `mbos_samples` and the handset writes `sample` — one approval either way. */
const SAMPLE_APPROVAL_SUBJECTS = ["mbos_samples", "sample"] as const;

function refresh() {
  try {
    revalidatePath("/sales/samples");
    revalidatePath("/sales/leads/[id]", "page");
    revalidatePath("/crm/customers/[id]", "page");
  } catch {
    /* no request context — a job or a test, where nothing is cached */
  }
}

/**
 * §15's machine, written down rather than left to whichever action ran last.
 *
 * Every transition this app allows, and nothing else. A sample cannot go back
 * a rung: "it did not really arrive" is not an edit, it is a fact about the
 * delivery, and the honest way to record it is to cancel with the reason and
 * send another. Rewinding would leave the timeline reading as though the first
 * delivery never happened, on a record somebody has already been told about.
 */
const ALLOWED: Record<SampleState, readonly SampleState[]> = {
  requested: ["approved", "rejected", "cancelled"],
  approved: ["dispatched", "cancelled"],
  dispatched: ["received", "cancelled"],
  /* `trial_done` is optional: plenty of reviews are recorded straight off the
     phone call without anybody marking the trial finished first. */
  received: ["trial_done", "reviewed", "cancelled"],
  trial_done: ["reviewed", "cancelled"],
  reviewed: [],
  rejected: [],
  cancelled: [],
};

const STATE_WORDS: Record<SampleState, string> = {
  requested: "still waiting to be approved",
  approved: "approved and waiting to go out",
  rejected: "refused",
  dispatched: "on its way",
  received: "with the customer",
  trial_done: "tried, and waiting for the verdict",
  reviewed: "reviewed",
  cancelled: "cancelled",
};

/** The refusal names where the sample actually is, not just that it is wrong. */
function refuseTransition(from: SampleState, to: SampleState): string {
  return `This sample is ${STATE_WORDS[from]}, so it cannot be marked ${STATE_WORDS[to]}.`;
}

/**
 * Load the sample, check the caller may touch its customer, and check the move
 * is one the machine allows. Every action begins this way, and doing it in one
 * place is what stops the fifth one being written without the scope check.
 */
async function loadForTransition(
  sampleId: string,
  to: SampleState | null,
): Promise<
  | { ok: false; error: ReturnType<typeof err> }
  | {
      ok: true;
      sample: typeof mbosSamples.$inferSelect;
      customer: { id: string; name: string; kind: "lead" | "customer"; ownerId: string | null; salesAmId: string | null; backOfficeAmId: string | null; salesManagerId: string | null };
    }
> {
  const [row] = await db
    .select({
      sample: mbosSamples,
      customer: {
        id: customers.id,
        name: customers.name,
        kind: customers.kind,
        ownerId: customers.ownerId,
        salesAmId: customers.salesAmId,
        backOfficeAmId: customers.backOfficeAmId,
        salesManagerId: customers.salesManagerId,
      },
    })
    .from(mbosSamples)
    .innerJoin(customers, eq(customers.id, mbosSamples.customerId))
    .where(eq(mbosSamples.id, sampleId));

  if (!row) return { ok: false, error: err("That sample no longer exists.", "not_found") };
  await assertLeadInScope(row.customer.id, row.customer);

  if (to) {
    const from = row.sample.state as SampleState;
    if (from === to) {
      /* A double-click, not a mistake. Saying so is kinder than "cannot" and
         it is also true: the record already says what the caller wanted. */
      return {
        ok: false,
        error: err(`This sample is already ${STATE_WORDS[to]}.`, "conflict"),
      };
    }
    if (!ALLOWED[from].includes(to)) {
      return { ok: false, error: err(refuseTransition(from, to), "rule_violation") };
    }
  }

  return { ok: true, sample: row.sample, customer: row.customer };
}

/** The engine's configuration, read once per action. */
async function nurtureConfig(): Promise<NurtureConfig> {
  const config = await getConfig();
  return { sampleReviewChaseDays: config["leads.sampleReviewChaseDays"] };
}

/* ------------------------------------------------------------ §15 requesting */

const SENDING_MODE_CODES = SAMPLE_SENDING_MODES.map((m) => m.code) as [string, ...string[]];

/**
 * STEP 1 OF SAMPLE / TRIAL ASKS THREE THINGS, and answering "Sample requested?"
 * No is a different action (`declineSampleRequest`) because it writes no sample.
 *
 * The product is the catalogue's; the sending date is the day it is PLANNED to
 * go, not a dispatch; the mode is Courier or Hand Delivery and nothing else.
 *
 * Quantity, application and reason are NOT asked any more and are not required.
 * They stay optional here for exactly one reason: a handset in the field cannot
 * be recalled and goes on sending them, and refusing a request that carries
 * extra answers would lose a sample somebody really asked for. Nothing invents
 * them when they are absent: the columns are nullable and read as "not asked".
 */
const requestSchema = z.object({
  productId: z.string().min(1),
  /** A plain `YYYY-MM-DD`: the day it is planned to go. */
  sendingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  sendingMode: z.enum(SENDING_MODE_CODES),
  /** Legacy, optional, never asked. CANS when present. */
  quantityCans: z.number().int().positive().max(10000).optional(),
  application: z.string().trim().max(500).optional(),
  reasonCode: z.string().trim().max(60).optional(),
  /** Optional: the day to ring about the trial. */
  followUpDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

function isRealDate(ymd: string): boolean {
  /* Compared field by field in UTC: a calendar check, not a zone conversion. */
  const [y, m, day] = ymd.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1, day));
  return d.getUTCFullYear() === y && d.getUTCMonth() === m - 1 && d.getUTCDate() === day;
}

/**
 * A salesman asking for stock to give away.
 *
 * The application is required and it is not paperwork: a trial on the wrong
 * substrate produces an opinion about the wrong thing, and the customer
 * remembers the opinion rather than the substrate. The reason is a code from
 * `leads.sampleReasons` for the same purpose §5's list serves — a free-text box
 * answers "why?" with "good potential" every time.
 *
 * The approval row is written in the SAME transaction as the sample, pending.
 * A sample that exists with nothing asking anybody to decide it is a sample
 * that sits in `requested` until somebody notices it by eye.
 */
export async function requestSample(
  customerId: string,
  input: z.infer<typeof requestSchema>,
): Promise<Result<{ id: string }>> {
  try {
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return err(
        "A sample needs a product, the day it is to be sent and whether it goes by courier or by hand.",
        "validation",
        first ? [{ field: String(first.path[0] ?? "productId"), message: first.message }] : undefined,
      );
    }
    if (!isRealDate(parsed.data.sendingDate)) {
      return err("That is not a date MahekOne can read.", "validation", [
        { field: "sendingDate", message: "Pick the day it is to be sent." },
      ]);
    }
    const ctx = await requireCapability("lead.work");
    if (parsed.data.sendingDate < (await today())) {
      return err("The sending date cannot be in the past.", "validation", [
        { field: "sendingDate", message: "Pick today or a day to come." },
      ]);
    }

    const [customer] = await db
      .select({
        id: customers.id,
        name: customers.name,
        kind: customers.kind,
        ownerId: customers.ownerId,
        salesAmId: customers.salesAmId,
        backOfficeAmId: customers.backOfficeAmId,
        salesManagerId: customers.salesManagerId,
        leadStage: customers.leadStage,
        salesType: customers.leadSalesType,
      })
      .from(customers)
      .where(eq(customers.id, customerId));
    if (!customer) return err("That customer no longer exists.", "not_found");
    await assertLeadInScope(customerId, customer);

    /*
     * A SAMPLE IS ASKED FOR ONLY WHEN THE LEAD MAY ENTER SAMPLE / TRIAL.
     *
     * On a funnel ladder this is the same gate the rung move asks — the eight
     * Qualification conditions, fresh figures, and a Sales Manager's review that
     * is `verified` — checked HERE, on the server, before a single row is
     * written. Disabling the button is a courtesy to the person pressing it; this
     * is what stops a direct post to the action from putting stock in motion for
     * a lead nobody has reviewed. A refused request leaves no sample, no
     * approval and no task behind.
     *
     * This reverses "Answer 05" (a sample on a Suspect is marked, not refused)
     * for funnel-ladder leads only: Mahek's rule is that only a reviewed
     * Qualification is eligible. Legacy leads and distributors have no such rung
     * and are exactly as before, and the manager's approval is still required.
     */
    const eligible = await sampleEligibility(customerId);
    if (eligible.applies && !eligible.eligible) {
      return err(
        eligible.message,
        "rule_violation",
        eligible.missing.map((m) => ({ field: m.id, message: m.says })),
      );
    }

    /* The catalogue is the only thing that may name a product. A sample of
       something we do not sell is a promise nobody can keep. */
    const [product] = await db
      .select({ id: products.id, name: products.name, active: products.active })
      .from(products)
      .where(eq(products.id, parsed.data.productId));
    if (!product) return err("That product is not in the catalogue.", "not_found");
    if (!product.active) {
      return err(`${product.name} is retired, so it cannot be sent as a sample.`, "rule_violation");
    }

    /*
     * ANSWER 05 — NOT QUALIFIED IS A MARK ON THE REQUEST, NEVER A REFUSAL.
     *
     * Mahek's rule is that a sample normally wants the lead at Prospect or
     * beyond first, because by then we know the product, the approximate
     * monthly requirement, the potential value, the competitor and the basic
     * requirement — and a trial with none of those behind it has nothing to be
     * measured against. But the same answer carries its own exception in as
     * many words: a salesman who believes a can in a shopkeeper's hand is what
     * opens the relationship may ask for one on a Suspect, and the Sales
     * Manager decides.
     *
     * So this REFUSES NOTHING. Refusing would cost what §4's visit cap says
     * refusing always costs — the request simply stops being recorded, and the
     * salesman hands a can over off the books rather than being told no. What
     * it does instead is make the difference visible to the person who is
     * already deciding: every sample needs an approval under answer 01, so
     * this is not a second approval, it is the SAME one carrying the fact that
     * this lead had not answered the questions yet. Approving an unqualified
     * sample is a different decision from approving an ordinary one, and a
     * manager who cannot tell the two apart is not making either.
     *
     * NOTHING NEW IS STORED FOR IT. `leadStageAtRequest` below is the rung the
     * lead was standing on when somebody asked, written since the column
     * existed, and `qualifiedForSample` reads it. A second boolean beside it
     * would be a cache of a pure function over a column already on the row —
     * and the half that drifts is always the half somebody reads.
     */
    const qualified = qualifiedForSample(
      customer.leadStage as LeadStage | null,
      customer.salesType as LeadSalesType | null,
    );

    const sampleId = id("smp");
    const now = new Date();
    const day = await today();
    const config = await nurtureConfig();

    await db.transaction(async (tx) => {
      await tx.insert(mbosSamples).values({
        id: sampleId,
        customerId,
        /* Whoever raised it. On the handset that is the salesman standing in
           the shop; from the console it is the manager raising it for him, and
           either way it is the person who has to answer for the stock. */
        salesmanId: ctx.user.id,
        productId: parsed.data.productId,
        quantityCans: parsed.data.quantityCans ?? null,
        application: parsed.data.application?.trim() || null,
        reasonCode: parsed.data.reasonCode?.trim() || null,
        plannedSendDate: parsed.data.sendingDate,
        followUpDate: parsed.data.followUpDate ?? null,
        sendingMode: parsed.data.sendingMode,
        requestedDate: day,
        leadStageAtRequest: customer.leadStage,
        state: "requested",
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      });

      await tx.insert(mbosApprovals).values({
        id: id("apr"),
        type: "sample",
        requestedByUserId: ctx.user.id,
        subjectType: "mbos_samples",
        subjectId: sampleId,
        /* The subject in one line, for a screen that has not joined the lead.
           The rung is NOT restated here: it is on the sample row, and a
           sentence frozen into an approval at request time would go on saying
           "Suspect" long after the lead had moved. */
        reason: `${product.name}, to go by ${modeWord(parsed.data.sendingMode)} on ${parsed.data.sendingDate}`,
        requestedAt: now,
        /* §15 is one step. Unlike a distributor appointment there is nothing
           here that could route past the manager — the cost is stock, and the
           person who holds the team's targets is the right person to weigh it. */
        stepIndex: 0,
        routeReason: "normal",
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      });

      await writeTimelineEvent(tx, {
        customerId,
        eventType: MBOS_EVENT.sampleRequested,
        sourceApp: "crm",
        sourceRecordId: sampleId,
        occurredAt: now,
        actorUserId: ctx.user.id,
        summary: `Sample asked for: ${product.name}, to go by ${modeWord(parsed.data.sendingMode)} on ${parsed.data.sendingDate}`,
      });

      await raiseNurtureTasks(tx, {
        customerId,
        events: [{ trigger: "sample_requested", sourceId: sampleId, on: day }],
        today: day,
        config,
        salesmanId: ctx.user.id,
      });

      await tx.insert(auditLog).values({
        id: id("aud"),
        actorId: ctx.user.id,
        actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
        action: "sample.requested",
        entityType: "mbos_samples",
        entityId: sampleId,
        afterState: { customerId, ...parsed.data } as never,
      });
    });

    const stuck = await moveLeadForSample(
      customerId,
      "sample_trial",
      { userId: ctx.user.id, hat: ctx.authorisedBy ? { role: ctx.authorisedBy, app: ctx.authorisedIn } : null, sourceApp: "crm" },
    );
    refresh();
    return ok(
      { id: sampleId },
      qualified
        ? "Sample requested. It is waiting for approval." + (stuck ? ` The stage did not move yet: ${stuck}` : "")
        : /* Said back the way the form said it before the button was pressed,
             so the salesman is not told something new AFTER committing. He was
             warned, he asked anyway, and this confirms that is what happened
             rather than reading as a fresh objection. */
          "Sample requested. The lead is not qualified yet, so the manager is " +
            "asked to approve it knowing that.",
    );
  } catch (e) {
    return fromThrown(e);
  }
}

function modeWord(code: string): string {
  return SAMPLE_SENDING_MODES.find((m) => m.code === code)?.label ?? code;
}

/* ------------------------------------------- Step 1, "Sample requested?" No */

/**
 * THE LEAD'S ANSWER TO "SAMPLE REQUESTED?" WAS NO.
 *
 * It starts no sample, raises no approval and moves nothing: Step 2 stays
 * locked because there is no sample for it to be about. What it does is leave a
 * dated, attributed line on the lead's history, because "nobody has asked for a
 * sample yet" and "somebody asked and the customer said no" are different
 * stories to whoever picks the lead up next. Asking again later is always
 * possible: there is no lifetime limit on samples and this is not one.
 */
export async function declineSampleRequest(customerId: string): Promise<Result<null>> {
  try {
    const ctx = await requireCapability("lead.work");
    const [customer] = await db
      .select({
        id: customers.id,
        kind: customers.kind,
        ownerId: customers.ownerId,
        salesAmId: customers.salesAmId,
        backOfficeAmId: customers.backOfficeAmId,
        salesManagerId: customers.salesManagerId,
      })
      .from(customers)
      .where(eq(customers.id, customerId));
    if (!customer) return err("That customer no longer exists.", "not_found");
    await assertLeadInScope(customerId, customer);

    const now = new Date();
    await db.transaction(async (tx) => {
      await writeTimelineEvent(tx, {
        customerId,
        eventType: MBOS_EVENT.sampleNotRequested,
        sourceApp: "crm",
        sourceRecordId: `${customerId}:${now.toISOString()}`,
        occurredAt: now,
        actorUserId: ctx.user.id,
        summary: "Sample requested? No: no sample is being asked for",
      });
      await tx.insert(auditLog).values({
        id: id("aud"),
        actorId: ctx.user.id,
        actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
        action: "sample.not_requested",
        entityType: "customers",
        entityId: customerId,
        afterState: { requested: false } as never,
      });
    });
    refresh();
    return ok(null, "Recorded: no sample is being asked for.");
  } catch (e) {
    return fromThrown(e);
  }
}

/* ------------------------------------------------------------- §15 deciding */

const decideSchema = z.object({
  approve: z.boolean(),
  note: z.string().trim().max(1000).optional(),
});

/**
 * Yes or no to giving the stock away.
 *
 * **The approval row and the sample's state move together, here and nowhere
 * else.** That is the whole answer to `AGENTS.md`'s rule about a subject's
 * state being derived from `mbos_approvals` and never written beside it: two
 * writers would be two chances to disagree, so there is one, it is a
 * transaction, and if either write fails neither happened.
 *
 * A refusal REQUIRES a note. Somebody in a shop asked for this and has to be
 * told something, and "rejected" on its own is a message the salesman cannot
 * pass on.
 */
export async function decideSample(
  sampleId: string,
  input: z.infer<typeof decideSchema>,
): Promise<Result<null>> {
  try {
    const parsed = decideSchema.safeParse(input);
    if (!parsed.success) return err("Say whether this is approved.", "validation");
    const { approve, note } = parsed.data;
    if (!approve && !note) {
      return err(
        "A refusal needs a reason — the salesman has to tell the customer something.",
        "validation",
        [{ field: "note", message: "Say why it was refused." }],
      );
    }

    /* `requireCapability` refuses on its own and logs the refusal, so there is
       no second check to forget — and `authorisedBy` is the narrowest hat that
       carried it, which is what the audit row records. */
    const ctx = await requireCapability("sample.approve");
    const loaded = await loadForTransition(sampleId, approve ? "approved" : "rejected");
    if (!loaded.ok) return loaded.error;

    const now = new Date();
    const state: SampleState = approve ? "approved" : "rejected";

    const moved = await db.transaction(async (tx) => {
      /* THE STATE IS CLAIMED FIRST, and only from the state it was read in.
         `loadForTransition` read it outside this transaction, so two clicks
         (or an approve and a refuse at once) both passed it and both wrote —
         the second decision over the first, a second timeline row and a
         second audit row. The loser now writes nothing. */
      const claimed = await tx
        .update(mbosSamples)
        .set({
          state,
          approvedAt: approve ? now : null,
          approvedById: approve ? ctx.user.id : null,
          updatedAt: now,
          updatedById: ctx.user.id,
        })
        .where(and(eq(mbosSamples.id, sampleId), eq(mbosSamples.state, loaded.sample.state)))
        .returning({ id: mbosSamples.id });
      if (!claimed.length) return false;

      /* The pending row of the highest step, which for a sample is always step
         0 — but reading it rather than assuming it is what keeps this correct
         the day somebody gives samples a second step. */
      const [approval] = await tx
        .select({ id: mbosApprovals.id })
        .from(mbosApprovals)
        .where(
          and(
            eq(mbosApprovals.type, "sample"),
            inArray(mbosApprovals.subjectType, [...SAMPLE_APPROVAL_SUBJECTS]),
            eq(mbosApprovals.subjectId, sampleId),
            eq(mbosApprovals.state, "pending"),
          ),
        )
        .orderBy(desc(mbosApprovals.stepIndex), desc(mbosApprovals.requestedAt))
        .limit(1);

      if (approval) {
        await tx
          .update(mbosApprovals)
          .set({
            state: approve ? "approved" : "rejected",
            approverUserId: ctx.user.id,
            decidedAt: now,
            decisionNote: note ?? null,
            updatedAt: now,
            updatedById: ctx.user.id,
          })
          .where(eq(mbosApprovals.id, approval.id));
      } else {
        /* A sample raised before the approvals path existed, or one whose row
           was cleared. The decision is still a decision and it still has to be
           recorded — writing the row now rather than refusing is what keeps a
           screen from having a button that can never work. */
        await tx.insert(mbosApprovals).values({
          id: id("apr"),
          type: "sample",
          requestedByUserId: loaded.sample.salesmanId,
          subjectType: "mbos_samples",
          subjectId: sampleId,
          requestedAt: loaded.sample.serverCreatedAt ?? now,
          state: approve ? "approved" : "rejected",
          approverUserId: ctx.user.id,
          decidedAt: now,
          decisionNote: note ?? null,
          stepIndex: 0,
          routeReason: "recorded_late",
          createdById: ctx.user.id,
          updatedById: ctx.user.id,
        });
      }

      await writeTimelineEvent(tx, {
        customerId: loaded.customer.id,
        eventType: MBOS_EVENT.sampleDecided,
        sourceApp: "crm",
        sourceRecordId: sampleId,
        occurredAt: now,
        actorUserId: ctx.user.id,
        summary: approve
          ? "Sample approved — it can go out"
          : `Sample refused: ${note ?? "no reason recorded"}`,
      });

      if (!approve) {
        /* Nothing left to chase. The tasks raised when it was asked for are
           cancelled rather than left to come due against a sample that is
           never going anywhere. */
        await closeSampleTasks(tx, sampleId, "The sample request was refused.");
      }

      await tx.insert(auditLog).values({
        id: id("aud"),
        actorId: ctx.user.id,
        actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
        action: approve ? "sample.approved" : "sample.rejected",
        entityType: "mbos_samples",
        entityId: sampleId,
        afterState: { state, note: note ?? null } as never,
      });
      return true;
    });
    if (!moved) return err("This sample was decided a moment ago — open it again.", "conflict");

    refresh();
    return ok(null, approve ? "Approved. It can go out now." : "Refused, and the reason is on the record.");
  } catch (e) {
    return fromThrown(e);
  }
}

/* ----------------------------------------------------------- §15 dispatching */

const dispatchSchema = z.object({
  /* Required for a courier and meaningless for a sample carried by hand: see
     the check in `dispatchSample`, which reads the mode Step 1 recorded. */
  courierName: z.string().trim().max(120).default(""),
  trackingNumber: z.string().trim().max(120).default(""),
  /** A plain `YYYY-MM-DD`. What was promised, not what happened. */
  expectedDeliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

/**
 * It has gone. The docket is required and that is the point of the step.
 *
 * A dispatch with no docket cannot be chased, and a sample nobody can chase is
 * a sample nobody will ever review. The expected date is what the courier
 * promised, which is what makes "it has not arrived" a fact rather than an
 * impression — `flagSamplesPastDelivery` reads exactly this column.
 */
export async function dispatchSample(
  sampleId: string,
  input: z.infer<typeof dispatchSchema>,
): Promise<Result<null>> {
  try {
    const parsed = dispatchSchema.safeParse(input);
    if (!parsed.success) {
      return err("A dispatch needs the courier, the docket and the date they promised.", "validation");
    }
    const ctx = await requireCapability("lead.work");
    const loaded = await loadForTransition(sampleId, "dispatched");
    if (!loaded.ok) return loaded.error;

    /* A COURIER LEAVES A DOCKET; A SAMPLE CARRIED BY HAND DOES NOT. Step 1 records
       which, and the docket is demanded only where there is one to write. A
       sample with no recorded mode (everything raised before the question
       existed) is read as a courier, exactly as it always was. */
    const byHand = loaded.sample.sendingMode === "hand_delivery";
    if (!byHand && (!parsed.data.courierName || !parsed.data.trackingNumber)) {
      return err("A courier dispatch needs the courier and the docket.", "validation", [
        { field: "courierName", message: "Name the courier and give the docket number." },
      ]);
    }

    const now = new Date();
    const day = await today();
    const config = await nurtureConfig();

    const moved = await db.transaction(async (tx) => {
      /* Guarded on the state it was read in, as `decideSample` is: a
         double-clicked dispatch used to write twice and raise the nurture
         tasks twice. */
      const claimed = await tx
        .update(mbosSamples)
        .set({
          state: "dispatched",
          dispatchedAt: now,
          dispatchedById: ctx.user.id,
          courierName: parsed.data.courierName || null,
          trackingNumber: parsed.data.trackingNumber || null,
          expectedDeliveryDate: parsed.data.expectedDeliveryDate,
          updatedAt: now,
          updatedById: ctx.user.id,
        })
        .where(and(eq(mbosSamples.id, sampleId), eq(mbosSamples.state, loaded.sample.state)))
        .returning({ id: mbosSamples.id });
      if (!claimed.length) return false;

      await writeTimelineEvent(tx, {
        customerId: loaded.customer.id,
        eventType: MBOS_EVENT.sampleDispatched,
        sourceApp: "crm",
        sourceRecordId: sampleId,
        occurredAt: now,
        actorUserId: ctx.user.id,
        summary: byHand
          ? `Sample handed over by hand, due ${parsed.data.expectedDeliveryDate}`
          : `Sample sent with ${parsed.data.courierName}, docket ${parsed.data.trackingNumber}, due ${parsed.data.expectedDeliveryDate}`,
      });

      await raiseNurtureTasks(tx, {
        customerId: loaded.customer.id,
        events: [{ trigger: "sample_dispatched", sourceId: sampleId, on: day }],
        today: day,
        config,
        salesmanId: loaded.sample.salesmanId,
      });
      return true;
    });
    if (!moved) return err("This sample was marked as sent a moment ago.", "conflict");

    refresh();
    return ok(null, "Marked as sent.");
  } catch (e) {
    return fromThrown(e);
  }
}

/* -------------------------------------------------------------- §15 arrival */

const receivedSchema = z.object({
  /** A full ISO instant. Absent means now, which is the ordinary case. */
  at: z.string().datetime().optional(),
});

/**
 * The customer has it — confirmed by them or by the salesman, never by the
 * courier's website.
 *
 * `at` exists because this is routinely recorded a day late: the salesman rang
 * on Tuesday and got round to the app on Wednesday, and dating the delivery
 * from the app moves §16's whole chase ladder a day out. It is a full instant
 * rather than a date, so nothing here has to invent a midnight.
 */
export async function confirmSampleReceived(
  sampleId: string,
  input: z.infer<typeof receivedSchema> = {},
): Promise<Result<null>> {
  try {
    const parsed = receivedSchema.safeParse(input);
    if (!parsed.success) return err("That is not a date MahekOne can read.", "validation");

    const ctx = await requireCapability("lead.work");
    const loaded = await loadForTransition(sampleId, "received");
    if (!loaded.ok) return loaded.error;

    const at = parsed.data.at ? new Date(parsed.data.at) : new Date();
    if (Number.isNaN(at.getTime())) return err("That is not a date MahekOne can read.", "validation");

    const now = new Date();
    if (at.getTime() > now.getTime() + 60_000) {
      return err("A sample cannot have arrived in the future.", "validation", [
        { field: "at", message: "Pick the day it actually arrived." },
      ]);
    }

    /* The chase ladder counts from the day it ARRIVED, so the event's day is
       taken from that instant in the business's own zone and against the
       configured day boundary — never from the server's clock, and never by
       slicing an ISO string, which answers in UTC and dates a 2am arrival to
       the previous day. `businessDate` rather than `calendarDate` because
       every other date in the sequence is a working day and subtracting the
       two kinds is how a call ends up dated to the future. */
    const settings = await getConfig();
    const arrivedOn = businessDate(at, {
      timezone: settings["workingDay.timezone"],
      dayBoundaryHour: settings["workingDay.dayBoundaryHour"],
      workingDays: settings["workingDay.workingDays"],
    });
    const day = await today();
    const config = await nurtureConfig();

    await db.transaction(async (tx) => {
      await tx
        .update(mbosSamples)
        .set({
          state: "received",
          /*
           * `receivedAt` ALONE, and `deliveredAt` is deliberately not stamped
           * beside it.
           *
           * The three dates are three parties' words: we say it went, the
           * carrier says it arrived, the SHOP says it is in their hands. This
           * action is the third of those and only the third. Writing both from
           * one instant asserts that the carrier delivered at the exact moment
           * the shop confirmed — which nobody established, and which makes the
           * two dates permanently indistinguishable on every screen that reads
           * them. A sample that sat in a courier office for four days and one
           * handed over the same afternoon then look identical, and the gap
           * between despatch and receipt is the whole reason there are three
           * columns rather than one.
           *
           * The handset's own `markReceived` has always written only this one.
           * The console was the path that collapsed them.
           */
          receivedAt: at,
          updatedAt: now,
          updatedById: ctx.user.id,
        })
        .where(eq(mbosSamples.id, sampleId));

      await writeTimelineEvent(tx, {
        customerId: loaded.customer.id,
        eventType: MBOS_EVENT.sampleReceived,
        sourceApp: "crm",
        sourceRecordId: sampleId,
        occurredAt: at,
        actorUserId: ctx.user.id,
        summary: "Sample delivered — the trial can start",
      });

      /* The parcel arrived, so chasing the courier is over. */
      const chasing = await openNurtureTaskIdsFor(tx, sampleId);
      await closeNurtureTasks(
        tx,
        chasing.filter((s) => s.startsWith("sample_dispatched:") || s === `sample_late:${sampleId}`),
        "The sample arrived.",
      );

      await tx
        .update(mbosTasks)
        .set({ status: "done", completedAt: now, updatedById: ctx.user.id, updatedAt: now })
        .where(
          and(
            eq(mbosTasks.sourceType, "sample_in_transit"),
            eq(mbosTasks.sourceId, sampleId),
            eq(mbosTasks.status, "open"),
          ),
        );

      await raiseNurtureTasks(tx, {
        customerId: loaded.customer.id,
        events: [{ trigger: "sample_received", sourceId: sampleId, on: arrivedOn }],
        today: day,
        config,
        salesmanId: loaded.sample.salesmanId,
      });
    });

    const stuck = await moveLeadForSample(
      loaded.customer.id,
      "sample_review",
      { userId: ctx.user.id, hat: ctx.authorisedBy ? { role: ctx.authorisedBy, app: ctx.authorisedIn } : null, sourceApp: "crm" },
    );
    refresh();
    return ok(null, "Marked as delivered." + (stuck ? ` The stage did not move yet: ${stuck}` : ""));
  } catch (e) {
    return fromThrown(e);
  }
}

/* --------------------------------------------------------------- §16 the answer */

const feedbackSchema = z.object({
  fields: z.record(z.string(), z.string().trim().max(2000)),
  /**
   * §15's three answers. `more_testing` is a real third answer rather than a
   * shrug: "they want to try it again on a different substrate" is neither a
   * yes nor a no, and filing it as pending loses the fact that a trial
   * actually happened and produced an opinion.
   */
  trialOutcome: z.enum(["approved", "rejected", "more_testing"]),
});

/**
 * What the customer actually said, in seven answers rather than one box.
 *
 * The whole point of a trial is the comparison, and "good" in a notes field
 * cannot be read back six weeks later as "better drying than what they use,
 * price is the problem" — which is the sentence the negotiation call needs.
 * The seven ids are `FEEDBACK_FIELDS`, shared with the form, so the screen and
 * this action cannot disagree about what was asked.
 *
 * Recorded ONCE. A second opinion is a second sample, and letting this be
 * overwritten would quietly replace what the customer said with what somebody
 * remembers them saying.
 */
export async function recordSampleFeedback(
  sampleId: string,
  input: z.infer<typeof feedbackSchema>,
): Promise<Result<null>> {
  try {
    const parsed = feedbackSchema.safeParse(input);
    if (!parsed.success) return err("Pick the verdict and say how the trial went.", "validation");

    /* ONLY THE THREE QUESTIONS A REVIEW ASKS TODAY. Performance, Application,
       Drying and Price are not asked any more and a web form cannot send them;
       the answers already stored under them stay readable (`FEEDBACK_FIELDS`). */
    const known = new Set(ACTIVE_FEEDBACK_FIELDS.map((f) => f.id as string));
    const unknown = Object.keys(parsed.data.fields).find((k) => !known.has(k));
    if (unknown) {
      return err(`"${unknown}" is not one of the trial questions.`, "validation");
    }
    /* An empty form is not feedback. Somebody pressing save on blank boxes has
       recorded that a call happened, which is a different fact and one this table
       cannot tell apart from an answer of "no comment". The rule is the pure
       `trialReviewProblem`, which the forms and the handset read too. */
    const problem = trialReviewProblem(parsed.data.fields, parsed.data.trialOutcome);
    if (problem) {
      return err(problem, "validation", [{ field: "quality", message: "Something they said." }]);
    }

    /*
     * A REJECTED SAMPLE HAS TO SAY WHY, and this path was not asking.
     *
     * The rule is the same one a lost lead and an On Hold follow, for the same
     * reason: the next sample goes out exactly the same otherwise. NEITHER END
     * was asking — this comment used to say the handset had enforced it from
     * the day it shipped, which was simply not true: `recordFeedback` there
     * checked that ANY ONE of the seven answers was filled in, exactly as the
     * console did, and the assertion went unread for as long as it was wrong.
     * A claim that a rule is kept somewhere else is the cheapest thing in a
     * codebase to write and the most expensive to rely on. Both ends check it
     * now, on the same three fields.
     *
     * The rejection reason here is DERIVED from whichever of three fields
     * happens to be filled in. So a reviewer who wrote only about quality,
     * performance, drying and application — four perfectly good answers —
     * saved a rejection with `rejection_reason` null, and the record page then
     * drew its "a rejected trial with no reason on it" banner about a form
     * that had never asked.
     *
     * Checked against the SAME three fields the reason is derived from, because
     * a check that passes on a field the derivation ignores would refuse the
     * save and still store nothing.
     */
    if (parsed.data.trialOutcome === "rejected") {
      const f = parsed.data.fields;
      const why = [f.otherComments, f.competitorComparison, f.quality].some((v) =>
        isMeaningfulAnswer(v),
      );
      if (!why) {
        return err(
          "A rejected trial has to say why: the quality, how it compares with the brand they use, or in your own words. Without it the next sample goes out exactly the same.",
          "validation",
          [{ field: "otherComments", message: "Why did they turn it down?" }],
        );
      }
    }

    const ctx = await requireCapability("lead.work");
    const loaded = await loadForTransition(sampleId, "reviewed");
    if (!loaded.ok) return loaded.error;

    const now = new Date();
    const day = await today();
    const config = await nurtureConfig();
    const f = parsed.data.fields;

    await db.transaction(async (tx) => {
      const [written] = await tx
        .insert(sampleFeedback)
        .values({
          id: id("sfb"),
          sampleId,
          customerId: loaded.customer.id,
          quality: f.quality ?? null,
          performance: f.performance ?? null,
          application: f.application ?? null,
          drying: f.drying ?? null,
          competitorComparison: f.competitorComparison ?? null,
          priceFeedback: f.priceFeedback ?? null,
          otherComments: f.otherComments ?? null,
          recordedById: ctx.user.id,
          recordedAt: now,
        })
        /* One row per sample, said by the unique index and honoured here: a
           second save is a double-click and must not silently replace the
           first answer with the second. */
        .onConflictDoNothing({ target: sampleFeedback.sampleId })
        .returning({ id: sampleFeedback.id });

      await tx
        .update(mbosSamples)
        .set({
          state: "reviewed",
          trialOutcome: parsed.data.trialOutcome,
          reviewedAt: now,
          /*
           * ONE WRITER, TWO READERS.
           *
           * §16 asks the trial seven named questions and they live in
           * `sample_feedback`, because "better drying than what they use,
           * price is the problem" cannot be recovered from one box. Main's own
           * sample screens read `mbos_samples.satisfaction` and
           * `rejection_reason` — two columns holding the same event at a
           * coarser grain — and they were shipped first.
           *
           * So this writes both rather than either. Leaving main's null would
           * make a reviewed sample read as never reviewed on the screens that
           * ask those columns; deleting them would break screens outside this
           * feature. What must NOT happen is a second writer keeping them in
           * step, which is how the two come to disagree about one trial.
           *
           * The coarse columns are DERIVED from the fine ones here and never
           * typed separately: satisfaction is what they said about quality and
           * performance, and a rejection reason is only meaningful on a
           * rejection.
           */
          satisfaction: f.quality?.trim() || null,
          rejectionReason:
            parsed.data.trialOutcome === "rejected"
              ? [f.otherComments, f.competitorComparison, f.quality]
                  .find((v) => isMeaningfulAnswer(v))
                  ?.trim() || null
              : null,
          reviewedById: ctx.user.id,
          updatedAt: now,
          updatedById: ctx.user.id,
        })
        .where(eq(mbosSamples.id, sampleId));

      await writeTimelineEvent(tx, {
        customerId: loaded.customer.id,
        eventType: MBOS_EVENT.sampleReview,
        sourceApp: "crm",
        sourceRecordId: sampleId,
        occurredAt: now,
        actorUserId: ctx.user.id,
        summary:
          parsed.data.trialOutcome === "approved"
            ? "Sample reviewed — the customer is happy with it"
            : parsed.data.trialOutcome === "rejected"
              ? "Sample reviewed — the customer did not take to it"
              : "Sample reviewed — they want to test it further",
      });

      /* The asking is over, whatever the answer was. */
      await closeSampleTasks(tx, sampleId, "The customer has given their verdict.");

      /* §13's "Call about the order" hangs off the customer approving, not the
         office approving. They liked it; ask what they want and when. */
      if (parsed.data.trialOutcome === "approved") {
        await raiseNurtureTasks(tx, {
          customerId: loaded.customer.id,
          events: [{ trigger: "sample_approved", sourceId: sampleId, on: day }],
          today: day,
          config,
          salesmanId: loaded.sample.salesmanId,
        });
      }

      await tx.insert(auditLog).values({
        id: id("aud"),
        actorId: ctx.user.id,
        actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
        action: "sample.reviewed",
        entityType: "mbos_samples",
        entityId: sampleId,
        afterState: {
          trialOutcome: parsed.data.trialOutcome,
          /* Whether the feedback row was NEW. A second save that changed
             nothing is worth being able to tell apart later from the one that
             recorded the answer. */
          feedbackWritten: Boolean(written),
        } as never,
      });
    });

    refresh();
    return ok(null, "Recorded. That is the trial closed.");
  } catch (e) {
    return fromThrown(e);
  }
}

/* ------------------------------------------------------------ §15 cancelling */

/**
 * The trial is off, and why — A CODE NOW, with the words beside it.
 *
 * A reason was always required here, for the purpose §26's list serves: a
 * sample that simply disappears from the desk teaches nobody anything, and
 * "customer moved premises" and "we could not source it" are different
 * problems with different fixes. What it could not do was let anybody COUNT
 * those problems, and that is what Mahek asked for.
 *
 * **The eight exist to separate three problems one box could not tell apart.**
 * A product we could not source is a SUPPLY problem; a customer who stopped
 * answering is a CUSTOMER problem; a price objection is a SALES problem. All
 * three read as "trial cancelled" until somebody can count them, and each one
 * is somebody else's to fix — so "cancelled: 14" was a number that sent nobody
 * anywhere. The code says WHICH; `cancel_reason` keeps its old job and says
 * what actually happened, which no list of eight can.
 *
 * **The list is read from CONFIGURATION, never from the literal.** Mahek can
 * reword these without a deploy, and a check against `SAMPLE_CANCEL_REASONS`
 * would refuse a code the screen had just offered — the refusal reading as the
 * app being broken rather than as the list having moved.
 *
 * **`other` demands the remarks, and the action is where that holds.** A code
 * meaning "something else" with nothing after it is the one row nobody can act
 * on, and it is the code people reach for when a list does not fit — so it has
 * to cost a sentence. Enforced here as well as on the form, because a server
 * action is a URL and a required field on a screen is not a rule.
 *
 * Cancelling closes every task raised for the sample — a chase against a sample
 * nobody is sending is the definition of noise.
 */
export async function cancelSample(
  sampleId: string,
  input: { reasonCode: string; remarks?: string | null },
  confirmation?: ImpactConfirmation,
): Promise<Result<null>> {
  try {
    const reasonCode = (input?.reasonCode ?? "").trim();
    const said = (input?.remarks ?? "").trim();

    const config = await getConfig();
    const offered = config["leads.sampleCancelReasons"];
    const chosen = offered.find((r) => r.code === reasonCode);
    if (!chosen) {
      return err("Pick why the trial is being called off.", "validation", [
        {
          field: "reasonCode",
          message:
            "One of the eight — a product we could not source, a shop that stopped answering and a price objection are three different problems, and only a code can tell them apart afterwards.",
        },
      ]);
    }
    /* The one code that costs a sentence. Everything else may carry remarks
       and none of them has to: the code has already said which problem it is,
       and demanding prose after an answer somebody has already given is how
       people learn to type a full stop into the box. */
    if (reasonCode === REASON_CODE_NEEDING_REMARKS && !said) {
      return err("Say what happened.", "validation", [
        {
          field: "remarks",
          message:
            "“Other” with nothing behind it is the one cancellation nobody can act on. A sentence, however short.",
        },
      ]);
    }

    const ctx = await requireCapability("lead.work");
    const loaded = await loadForTransition(sampleId, "cancelled");
    if (!loaded.ok) return loaded.error;
    /* The approval it refuses and the chases it closes are what the person saw. */
    const refusal = await confirmImpact("lead-sample-cancel", sampleId, confirmation);
    if (refusal) return refusal;

    const now = new Date();
    /* The wording comes off the CONFIGURED option that was matched above, so a
       reworded list reads with its new words. Only the CODE is stored on the
       sample: a label written into the column would stop being true the day
       somebody edited the list. What the label is used for here is prose —
       the approval's note and the timeline line, which are records of what was
       said at the time and are never re-read as data. */
    const chosenLabel = chosen.label;

    await db.transaction(async (tx) => {
      await tx
        .update(mbosSamples)
        .set({
          state: "cancelled",
          cancelledAt: now,
          cancelReasonCode: reasonCode,
          /* The remarks keep their own job and are NOT made to carry the
             code's label. A row whose remarks read "Commercial or price issue"
             says nothing the code does not, and it would be indistinguishable
             later from a sentence somebody actually typed — which is the half
             of a cancellation nothing else can reconstruct. Null where nobody
             typed one, because an empty string reads on a record as a person
             who was asked and had nothing to say. */
          cancelReason: said ? said.slice(0, 500) : null,
          updatedAt: now,
          updatedById: ctx.user.id,
        })
        .where(eq(mbosSamples.id, sampleId));

      /* A pending approval for a sample nobody is sending is a decision
         waiting to be made about nothing. It is rejected with the cancellation
         as its note, so the approvals queue empties honestly rather than by
         somebody clicking through requests that no longer exist. */
      await tx
        .update(mbosApprovals)
        .set({
          state: "rejected",
          approverUserId: ctx.user.id,
          decidedAt: now,
          decisionNote: `Cancelled before a decision: ${chosenLabel}${said ? ` — ${said.slice(0, 340)}` : ""}`,
          updatedAt: now,
          updatedById: ctx.user.id,
        })
        .where(
          and(
            eq(mbosApprovals.type, "sample"),
            inArray(mbosApprovals.subjectType, [...SAMPLE_APPROVAL_SUBJECTS]),
            eq(mbosApprovals.subjectId, sampleId),
            eq(mbosApprovals.state, "pending"),
          ),
        );

      await writeTimelineEvent(tx, {
        customerId: loaded.customer.id,
        eventType: MBOS_EVENT.sampleCancelled,
        sourceApp: "crm",
        sourceRecordId: sampleId,
        occurredAt: now,
        actorUserId: ctx.user.id,
        /* The code's words FIRST and the remarks after, because a timeline is
           read down a column: "Sample cancelled: Product not available" is
           legible at a glance and "Sample cancelled: he said the 20L was out
           of stock in Nagpur" takes a sentence to reach the same fact. */
        summary: `Sample cancelled: ${chosenLabel}${said ? ` — ${said.slice(0, 120)}` : ""}`,
      });

      await closeSampleTasks(tx, sampleId, "The sample was cancelled.");

      await tx.insert(auditLog).values({
        id: id("aud"),
        actorId: ctx.user.id,
        actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
        action: "sample.cancelled",
        entityType: "mbos_samples",
        entityId: sampleId,
        /* BOTH, and the code on its own line: "which of the eight" is the
           question an audit is asked months later, and reading it back out of
           a sentence is the grep this list exists to abolish. */
        afterState: { reasonCode, remarks: said || null } as never,
      });
    });

    refresh();
    return ok(null, "Cancelled, with the reason on the record.");
  } catch (e) {
    return fromThrown(e);
  }
}

/* ------------------------------------------------- §15 editing the request */

const editSchema = z.object({
  productId: z.string().min(1),
  /** Cans, where somebody counted. Null clears it — the column reads "not asked". */
  quantityCans: z.number().int().positive().max(10000).nullable(),
  /** What it is to be tried on — the sample's one note. Null clears it. */
  application: z.string().trim().max(500).nullable(),
  sendingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  sendingMode: z.enum(SENDING_MODE_CODES),
});

/** The states an edit is still honest in: nothing has left the godown. */
const EDITABLE_STATES: SampleState[] = ["requested", "approved"];

/**
 * FIX WHAT WAS ASKED FOR, BEFORE IT GOES OUT.
 *
 * A request with the wrong product or the wrong can count used to have one
 * exit — cancel it with a reason and ask again — which put a cancellation on
 * the record that was really a typo. This corrects it in place while nothing
 * has been sent: the requester or the lead's manager, while the sample is
 * `requested` or `approved`. Once dispatched it is refused: the courier has
 * what was packed, and the record has to say what was packed.
 *
 * **An approved sample keeps its product and quantity.** The manager approved
 * THAT stock; changing it underneath the approval would make the approval say
 * something nobody decided. The date, the mode and the note may still move,
 * because none of them is what was weighed. A different product after
 * approval is cancel-and-ask-again, and the refusal says so.
 *
 * The pending approval's one-line subject is rewritten with the request, so
 * the manager deciding it reads what is now being asked for. Audited with
 * before and after. Who may is `sampleEditableBy` in sample-service, which the
 * record page reads to draw the button.
 */
export async function editSampleRequest(
  sampleId: string,
  input: z.infer<typeof editSchema>,
): Promise<Result<null>> {
  try {
    const parsed = editSchema.safeParse(input);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return err(
        "A sample needs a product, the day it is to be sent and whether it goes by courier or by hand.",
        "validation",
        first ? [{ field: String(first.path[0] ?? "productId"), message: first.message }] : undefined,
      );
    }
    if (!isRealDate(parsed.data.sendingDate)) {
      return err("That is not a date MahekOne can read.", "validation", [
        { field: "sendingDate", message: "Pick the day it is to be sent." },
      ]);
    }
    const ctx = await requireCapability("lead.work");
    const loaded = await loadForTransition(sampleId, null);
    if (!loaded.ok) return loaded.error;
    const before = loaded.sample;
    const state = before.state as SampleState;

    const [lead] = await db
      .select({ leadManagerId: customers.leadManagerId })
      .from(customers)
      .where(eq(customers.id, loaded.customer.id));
    const leadManagerId = lead?.leadManagerId ?? null;
    if (before.salesmanId !== ctx.user.id && leadManagerId !== ctx.user.id) {
      return err(
        "Only the person who asked for this sample, or the lead's manager, can change the request.",
        "not_permitted",
      );
    }
    if (!EDITABLE_STATES.includes(state)) {
      return err(
        `This sample is ${STATE_WORDS[state]}, so the request can no longer be changed — the record has to say what was actually sent.`,
        "rule_violation",
      );
    }

    const next = parsed.data;
    const productChanged = next.productId !== before.productId;
    const quantityChanged = (next.quantityCans ?? null) !== (before.quantityCans ?? null);
    if (state === "approved" && (productChanged || quantityChanged)) {
      return err(
        "The manager approved this product and quantity. To send something else, cancel this sample and ask for the right one, so the approval says what was decided.",
        "rule_violation",
      );
    }
    /* Not in the past — unless it is the date already there, which an edit of
       only the note must be able to keep. */
    if (next.sendingDate !== before.plannedSendDate && next.sendingDate < (await today())) {
      return err("The sending date cannot be in the past.", "validation", [
        { field: "sendingDate", message: "Pick today or a day to come." },
      ]);
    }

    const [product] = await db
      .select({ id: products.id, name: products.name, active: products.active })
      .from(products)
      .where(eq(products.id, next.productId));
    if (!product) return err("That product is not in the catalogue.", "not_found");
    if (productChanged && !product.active) {
      return err(`${product.name} is retired, so it cannot be sent as a sample.`, "rule_violation");
    }

    const application = next.application?.trim() || null;
    const now = new Date();
    await db.transaction(async (tx) => {
      await tx
        .update(mbosSamples)
        .set({
          productId: next.productId,
          quantityCans: next.quantityCans ?? null,
          application,
          plannedSendDate: next.sendingDate,
          sendingMode: next.sendingMode,
          updatedAt: now,
          updatedById: ctx.user.id,
        })
        .where(eq(mbosSamples.id, sampleId));

      await tx
        .update(mbosApprovals)
        .set({
          reason: `${product.name}, to go by ${modeWord(next.sendingMode)} on ${next.sendingDate}`,
          updatedAt: now,
          updatedById: ctx.user.id,
        })
        .where(
          and(
            eq(mbosApprovals.type, "sample"),
            inArray(mbosApprovals.subjectType, [...SAMPLE_APPROVAL_SUBJECTS]),
            eq(mbosApprovals.subjectId, sampleId),
            eq(mbosApprovals.state, "pending"),
          ),
        );

      await tx.insert(auditLog).values({
        id: id("aud"),
        actorId: ctx.user.id,
        actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
        action: "sample.edited",
        entityType: "mbos_samples",
        entityId: sampleId,
        beforeState: {
          productId: before.productId,
          quantityCans: before.quantityCans,
          application: before.application,
          sendingDate: before.plannedSendDate,
          sendingMode: before.sendingMode,
        } as never,
        afterState: {
          customerId: loaded.customer.id,
          productId: next.productId,
          productName: product.name,
          quantityCans: next.quantityCans ?? null,
          application,
          sendingDate: next.sendingDate,
          sendingMode: next.sendingMode,
        } as never,
      });
    });

    refresh();
    return ok(null, "Sample request updated.");
  } catch (e) {
    return fromThrown(e);
  }
}

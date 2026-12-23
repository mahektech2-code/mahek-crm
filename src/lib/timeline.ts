import "server-only";
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { timelineEvents } from "@/db/schema";
import type { db } from "@/db";

/* ---------------------------------------------------------------------------
 * The shared stream, §1.1.
 *
 * `timeline_events` is what makes a salesman walking into a shop able to see
 * that a telecaller rang yesterday, and a telecaller able to see that somebody
 * stood in the shop this morning. It only works if BOTH apps write it — a
 * stream one app fills and the other reads is that app's own log wearing a
 * shared name, and the salesman standing in the shop learns nothing from it.
 *
 * It is a PROJECTION. Every row points back at the record that is the actual
 * truth through `sourceRecordId`, nothing is derived from this table that is
 * not already derivable from its sources, and a write happens in the SAME
 * transaction as the record it describes — a timeline entry for a call that
 * rolled back is a call that never happened, on a screen somebody believes.
 *
 * One helper, called from the few places that write, rather than an insert
 * scattered at each of them: the id shape, the conflict target and the
 * summary style are all things twenty call sites would each get slightly
 * differently.
 * ------------------------------------------------------------------------- */

/** Anything that can insert: `db` itself, or a transaction handle. */
export type TimelineWriter = { insert: typeof db.insert };

export type TimelineEventInput = {
  customerId: string;
  /** `call`, `visit`, `order`, `payment`, `complaint`, `sample`… */
  eventType: string;
  sourceApp: "crm" | "mbos" | "hrms";
  /** The row this describes, in whichever table owns it. */
  sourceRecordId: string | null;
  /** When it HAPPENED, not when it was projected. */
  occurredAt: Date;
  actorUserId?: string | null;
  summary: string;
};

const newId = () => `tl_${randomUUID().slice(0, 12)}`;

/**
 * Write one event, or do nothing if this source row already has one.
 *
 * The conflict target is the natural key — app, kind, source row — so a
 * re-run of a backfill and a retried sync both land on the same single row.
 * Doing nothing rather than updating is deliberate: the summary is a sentence
 * about what happened at the time, and rewriting it later would quietly
 * change what the reader was told.
 */
export async function writeTimelineEvent(
  tx: TimelineWriter,
  event: TimelineEventInput,
): Promise<void> {
  await writeTimelineEvents(tx, [event]);
}

/**
 * The same, in one statement, for a backfill that has thousands of them.
 *
 * Returns how many rows were actually WRITTEN, which is not how many were
 * offered: the ones already there are the whole point of the conflict clause,
 * and a backfill that reported the offered count would claim to have done work
 * on every re-run.
 */
export async function writeTimelineEvents(
  tx: TimelineWriter,
  events: TimelineEventInput[],
): Promise<number> {
  if (!events.length) return 0;
  const written = await tx
    .insert(timelineEvents)
    .values(
      events.map((event) => ({
        id: newId(),
        customerId: event.customerId,
        eventType: event.eventType,
        sourceApp: event.sourceApp,
        sourceRecordId: event.sourceRecordId,
        occurredAt: event.occurredAt,
        actorUserId: event.actorUserId ?? null,
        summary: event.summary,
      })),
    )
    .onConflictDoNothing({
      target: [
        timelineEvents.sourceApp,
        timelineEvents.eventType,
        timelineEvents.sourceRecordId,
      ],
    })
    .returning({ id: timelineEvents.id });
  return written.length;
}

/* --------------------------------------------------------------- sentences */

/**
 * The event types the CRM writes. Named here rather than typed at each call
 * site, because the natural key is built from this string and a typo makes a
 * second, silently duplicated stream.
 */
export const CRM_EVENT = {
  call: "telecaller_call",
  order: "order",
  payment: "payment",
  /**
   * §R — whose account this is, changing.
   *
   * `crm` rather than `mbos` because that is where reassignment happens: the
   * capability is accounts' and admin's and the screen is the customer list, so
   * the app that wrote it is the CRM whoever pressed the button was in.
   */
  ownerChange: "owner_change",
  /**
   * A sales opportunity somebody spotted on a call.
   *
   * `call_opportunities` has no screen of its own to be worked on yet, and
   * this is what stops that being a record nobody can see: the opportunity
   * lands on the customer record, where the next person to read the account
   * finds it. The row is still the truth — this points back at it, like every
   * other entry in this table.
   */
  opportunity: "sales_opportunity",
  /**
   * Somebody asked, in the call form, for a product image, the brochure or the
   * price list to go to a lead. A REQUEST, never a send: the source id carries the
   * material, and the wording never says "sent" because only the WhatsApp screen
   * can confirm that.
   */
  followUp: "lead_followup",
  /**
   * A verification that went through the named-person settings because the Org
   * Chart could not name a verifier. It exists so the people who still need linking
   * in HRMS can be read off the leads themselves.
   */
  verifierFallback: "verifier_fallback",
  /** Two records of one customer joined by an Admin (`customer_merges` holds the detail). */
  customerMerged: "customer_merged",
} as const;

/**
 * The event types MBOS writes, named here beside the CRM's for the same reason.
 *
 * The natural key is built from this string, so a typo makes a second, silently
 * duplicated stream — and worse, one nothing will ever deduplicate, because the
 * conflict target will never match. Five of these existed as literals at their
 * call sites before §R was worked through; the rest are new, and all of them
 * live here now so the set can be read in one place and compared against what
 * the brief asks for.
 *
 * §R asks for twenty-three kinds. `quotation` is deliberately absent: there is
 * no quotation record in MahekOne to project FROM, and a timeline entry with no
 * source row is not a projection of anything — it is a sentence somebody typed,
 * in a table whose whole discipline is that every row points back at the record
 * that is the actual truth.
 */
/* HRMS's Sales desk wrote `hrms_call_planned`, `hrms_call` and `hrms_activity`.
   The desk was taken out (Nov 2026) and nothing writes them now; rows already
   on a customer's timeline stay there and read as they always did. */

export const MBOS_EVENT = {
  /* Already written before §R was completed. */
  visit: "visit",
  order: "order",
  payment: "payment",
  complaint: "complaint",
  sample: "sample",

  /* The lead's own life. */
  leadCreated: "lead_created",
  leadAssigned: "lead_assigned",
  leadConverted: "lead_converted",
  /** A negotiation on a Qualified lead, from either app. This row is how it reaches the other one. */
  leadNegotiation: "lead_negotiation",
  ownerChange: "owner_change",
  /**
   * §Q — the relationship passing to whoever runs the account from here.
   *
   * Its own kind rather than a second use of `ownerChange`, which the CRM
   * already writes when an account MANAGER moves. The two would read
   * identically on a customer's history and mean different things: one is the
   * sales or back-office seat moving, the other is the moment a lead somebody
   * won in the field became somebody else's account to run. Reading a history
   * to find out when that happened is the whole reason the marker exists.
   */
  relationshipHandover: "relationship_handover",

  /* What was learnt, and from whom. */
  requirement: "requirement",
  competitor: "competitor",
  validation: "validation_call",
  internalNote: "internal_note",
  /**
   * A note or a next action the salesman queued on a LEAD that had become a
   * customer by the time it reached the office. The lead columns mean nothing
   * on a customer, so what he said is kept here instead of being refused —
   * see `lib/mbos/converted-lead-note.ts`.
   */
  fieldNote: "field_note",

  /* The sample, at each point somebody's word changes. */
  sampleDispatched: "sample_dispatched",
  sampleReceived: "sample_received",
  sampleReview: "sample_review",

  delivery: "delivery",

  /** Where a shop actually is, recorded the first time somebody stood in it. */
  gps: "gps",

  /* ---- the funnel §5 §12 §15 §25 ----
   *
   * Four of the funnel's writes have NO entry here and deliberately reuse the
   * ones above: a stage move writes `leadStage`, but a dispatched sample writes
   * `sampleDispatched`, a delivered one `sampleReceived`, a reviewed one
   * `sampleReview`, and the manager's §8 verification call writes `validation`.
   * Those four already existed for the same events under slightly different
   * spellings, and a second constant beside each would have produced exactly
   * what this whole map exists to prevent — two streams for one event, neither
   * able to deduplicate against the other, because the natural key is built
   * from this string.
   */

  /** Every move up, down or out of a ladder. §25's timeline is built on it. */
  leadStage: "lead_stage",
  /**
   * A Sales Manager chose a later stage from Qualification and the rungs between
   * were not climbed. Its own kind rather than a `leadStage` with a different
   * sentence, so "when did anybody skip a trial" is a filter and not a search.
   */
  leadStageSkipped: "lead_stage_skipped",

  /**
   * A Lost lead's Dead request, and its outcome. NOT a stage move — Dead is a
   * permanent marker on a Lost lead, so it never writes `leadStage`. The
   * request's stage goes in the source id (`<id>:requested`, `<id>:approved`,
   * `<id>:rejected`) so the three never collapse onto one natural key.
   */
  leadDead: "lead_dead",

  /**
   * §5.3 — the sales manager's verdict on a qualification checklist.
   *
   * Its own kind rather than a second use of `validation`, which is the §8
   * verification CALL to the customer. The two are different people answering
   * different questions — one asks the shop whether the visit happened, the
   * other asks whether the twelve answers the salesman wrote down stand up —
   * and folding them together would make "when was this lead sent back" a
   * question nobody could answer off the record. It matters because the two
   * negative verdicts HOLD the lead at qualification: a reader working out why
   * a lead sat still for a fortnight needs the day the block went on and the
   * day it came off, and both are rows of this kind.
   */
  qualificationReview: "lead_qualification_review",

  /** §15 — the points where somebody's word about a sample changes. */
  sampleRequested: "sample_requested",
  sampleDecided: "sample_request_decided",
  sampleCancelled: "sample_cancelled",
  /** Step 1's first question answered No: recorded, because "nobody asked" and "somebody decided not to" differ. */
  sampleNotRequested: "sample_not_requested",

  /* §12 — appointing a distributor, at each signature. */
  distributorSubmitted: "distributor_submitted",
  distributorTerms: "distributor_terms_agreed",
  distributorAgreement: "distributor_agreement",
  /*
   * Sent back for correction, which is neither of the two decisions either
   * side of it. It earns a kind of its own because a record that showed only
   * the eventual approval would say the application went through first time —
   * and "this was turned back twice before anybody signed it" is precisely
   * what somebody reading a distributor's history months later wants to know.
   * The source row is the approval, and a step is sent back more than once, so
   * the stage rides in the source id the way a sample's three dates do.
   */
  distributorSentBack: "distributor_sent_back",

  /** §14 — a file sent or a call placed from the manager's lead page. */
  leadCommunication: "lead_communication",
  /**
   * The calling desk asking for a lead to be put forward as a Prospect, and the
   * sales manager sending it back.
   *
   * Their own kinds rather than `leadStage`, because neither is a stage move —
   * the lead stays a Suspect through both, which is the whole point of the
   * request. A reader scanning a history for "when did it go to the manager, and
   * when did it come back" is looking for these two sentences, and a stage move
   * would have said something that did not happen. The source row is the request
   * or the return, so the moment goes in the source id: one lead can be sent
   * back and resubmitted more than once.
   */
  prospectRequested: "prospect_requested",
  prospectReturned: "prospect_returned",
  /** §18 — the eight questions, and the date they produced. */
  firstOrderAsk: "lead_first_order_ask",

  /**
   * §8 — ONE FIELD THE VERIFICATION CALL CORRECTED, on its own row.
   *
   * Not a second use of `validation`, which is the CALL: one call produces one
   * of those and says what the call established. A correction is a different
   * statement — the shop contradicting the salesman about one thing — and a
   * reader scanning a history for "when did anybody find out the competitor was
   * wrong" is looking for that sentence rather than for the call it happened
   * on. Folded into the call's own summary it would be one line saying four
   * things, which is a line people stop reading.
   *
   * A call corrects several fields, so the FIELD goes in the source id —
   * `<callId>:correction:<field>` — exactly as a sample's three dates ride the
   * sample's. Left as the bare call id the natural key would collapse every
   * correction from one call onto one row, the first written would win, and the
   * other three would never appear at all.
   */
  verificationCorrection: "lead_verification_correction",
} as const;

/**
 * THE SOURCE ID IS A COLON-SEPARATED LIST, AND FIELD TWO IS THE STAGE.
 *
 * Several kinds above put more than a record id in `sourceRecordId`, because
 * one record legitimately produces several events and the natural key is
 * (app, kind, source row) — a sample writes `<id>:dispatched`, a
 * communication writes `<id>:<action code>`, a verification call writes
 * `<id>:correction:<field>`. Reading that back is a thing two services do, and
 * they had grown two readings of it: `split_part(id, ':', 2)` in one and
 * "everything after the first colon" in JS in the other.
 *
 * FIELD TWO IS THE READING, and the third example above is why rather than a
 * coin toss. Everything-after-the-first-colon answers `correction:competitor`
 * on a correction row, which is not a stage, is not a field, and is not
 * anything a caller asked for — it is two fields glued together, and it looks
 * right until the day somebody counts by it. Field two is the same answer on
 * all three shapes. A generated id contains no colon, which is what makes
 * field one the record and field two the stage in every case.
 *
 * `nullif` is not decoration: `split_part` answers an empty string rather than
 * null where there is no such field, and a row written before a kind grew its
 * suffix is an UNKNOWN stage and not a blank one. Every caller draws those
 * apart, and an empty string would quietly fold them in with the rest.
 *
 * `column` is a qualified column name from the call site — `e.source_record_id`
 * — rather than a Drizzle column, for the house reason: Drizzle renders
 * `${timelineEvents.sourceRecordId}` as a bare `"source_record_id"`, which
 * inside a correlated subquery binds to the inner table and silently answers
 * about the wrong row.
 */
export function sourceIdField(column: string, field: number): SQL {
  return sql`nullif(split_part(${sql.raw(column)}, ':', ${sql.raw(String(Math.trunc(field)))}), '')`;
}

/**
 * What each outcome is called on a screen. There is no other label map for
 * these — the stored enum is not a label, and `no_order` reaching a salesman's
 * handset unchanged is the sort of thing that makes a shared stream read like
 * a database dump.
 */
const OUTCOME_LABELS: Record<string, string> = {
  order_taken: "Order taken",
  no_order: "No order",
  no_answer: "No answer",
  payment_promised: "Payment promised",
  follow_up: "Follow-up agreed",
  not_interested: "Not interested",
  complaint: "Complaint raised",
  transport_follow_up: "Transport follow-up",
  casual_talk: "General conversation",
};

const TYPE_LABELS: Record<string, string> = {
  outbound_call: "Telecaller called",
  inbound_call: "Customer called in",
  order_received: "Order received without a call",
};

/** One line, and short enough to sit in a list on a handset. */
function trim(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The sentence a salesman reads. Built from the outcome and the note, because
 * those two together are what the call actually was — a line saying only
 * "call" tells somebody standing in the shop nothing they did not know.
 */
export function callTimelineSummary(call: {
  interactionType: string;
  outcome: string | null;
  notes: string | null;
}): string {
  const head = TYPE_LABELS[call.interactionType] ?? "Telecaller called";
  const outcome = call.outcome ? OUTCOME_LABELS[call.outcome] : null;
  const opening = outcome ? `${head} — ${outcome}` : head;
  const note = call.notes?.trim();
  return trim(note ? `${opening}: ${note}` : opening);
}

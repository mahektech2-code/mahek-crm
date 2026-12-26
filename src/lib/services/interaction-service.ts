import "server-only";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { TakenTo } from "@/lib/order-journey";
import { z } from "zod";
import { db } from "@/db";
import {
  auditLog,
  callAiDrafts,
  callOpportunities,
  calls,
  complaints,
  complaintStatusHistory,
  customers,
  followUpAttempts,
  followUpStates,
  interactionProductLines,
  orders,
  products,
  quickNotes,
  reminders,
  users,
} from "@/db/schema";
import { OUTCOMES_BY_TYPE, type InteractionTypeKey, type OutcomeKey } from "@/db/catalogue";
import { resolveScope, assertCustomerInScope, assignedUserId, isPlatformAdmin, levelInApp } from "../access-control";
import { approverIds } from "./status-approval";
import type { NotifyEntry, NotifyMessage } from "../notify";
import { notifyEvent } from "../notify-event";
import { ROUTE_LABEL, routeNextActions } from "../engines/next-action-routing";
import { snapshotFor } from "./call-context-service";
import { getConfig } from "../config/store";
import {
  recomputeBuyingCycle,
  recomputeFollowUpState,
  recomputeOutstanding,
  today,
} from "../recompute";
import { isThirdPartyShop, recordThirdPartyActivity } from "./third-party-activity";
import { DEAD_NO_NEW_ORDERS } from "../customer-status";
import { isAttemptAllowed } from "../engines/escalation";
import { discountAuthority } from "../engines/price-math";
import { shopRates } from "./price-list-service";
import type { NextStep, NextStepKind } from "../engines/next-step";
import { consecutiveNoAnswerSql, nextStepForCustomer } from "./queue-service";
import { closeRemindersOnEvidence } from "./worklist-services";
import { addDays, onOrAfterWorkingDay } from "../business-date";
import { addAnotherOrderSql } from "../order-status";
import { err, ok, type Result } from "../result";
import { money, shortDate } from "../format";
import { CRM_EVENT, callTimelineSummary, writeTimelineEvents } from "../timeline";
import {
  conversionColumns,
  meetsConversionRule,
  recordConversion,
} from "./lead-conversion-service";
import {
  deskForAction,
  NEVER_CALL_AGAIN,
  outcomeFieldRequired,
  outcomeFieldsVisible,
} from "../call-outcomes";
import {
  CALL_REASON_CODES,
  CALL_REASON_LABEL,
  EXCLUSIVE_ACTION,
  type CallReason,
  NEXT_ACTION_LABEL,
  nextActionCoveredByOutcome,
  nextActionsFor,
  reasonFieldsFor,
  reminderTypeFor,
  wantsDate,
} from "../call-reasons";

/**
 * Zod wants a non-empty tuple and the vocabulary is a plain array, because
 * everything else that reads it wants a list. Asserted rather than retyped: a
 * second copy of ten codes is a second answer to "what may be stored", and the
 * one that drifts is always the one the server checks.
 */
const CALL_REASON_CODES_TUPLE = CALL_REASON_CODES as [CallReason, ...CallReason[]];

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

/**
 * The sentence an opportunity reads as on the customer record.
 *
 * Built from what was actually answered rather than a fixed template with gaps
 * in it: "Opportunity: Nano Thinner — about ₹40,000" and "Opportunity: Nano
 * Thinner" are both true sentences, and "Opportunity: Nano Thinner — ₹0 —
 * (no date)" is a record that reads as somebody having judged it worthless.
 */
function opportunitySummary(o: {
  product: string;
  estimatedQuantity?: string;
  estimatedValueRupees?: number;
  expectedOrderDate?: string;
}): string {
  const parts = [`Opportunity: ${o.product.trim()}`];
  if (o.estimatedQuantity?.trim()) parts.push(o.estimatedQuantity.trim());
  if (o.estimatedValueRupees !== undefined) {
    parts.push(money(Math.round(o.estimatedValueRupees * 100)));
  }
  if (o.expectedOrderDate) parts.push(`expected ${shortDate(o.expectedOrderDate)}`);
  return parts.join(" — ");
}

/* ---------------------------------------------------------------------------
 * The save operation. One entry point for all thirteen workflows.
 *
 * The module logs INTERACTIONS, not calls. A record may be an outbound call,
 * an inbound call, or an order that arrived with nobody speaking to anybody.
 * That last one is the hazard: counted naively it inflates calls attempted,
 * the connect rate and every per-call conversion figure — so it is excluded
 * from all of them, here and in the EOD aggregator.
 *
 * Everything is one transaction. Half-saved interactions are how telecaller
 * data goes wrong.
 * ------------------------------------------------------------------------- */

export const saveInteractionSchema = z.object({
  customerId: z.string().min(1),
  interactionType: z.enum(["outbound_call", "inbound_call", "order_received"]),
  outcome: z
    .enum([
      "order_taken",
      "no_order",
      "no_answer",
      "payment_promised",
      "follow_up",
      "not_interested",
      "complaint",
      "transport_follow_up",
      "casual_talk",
    ])
    .nullish(),

  notes: z.string().optional(),
  /** References, not just the merged text — this is what makes them analysable. */
  quickNoteIds: z.array(z.string()).default([]),

  /** Product id → quantity. Zero and blank are dropped, never stored. */
  productQuantities: z.record(z.string(), z.coerce.number()).default({}),

  /**
   * Product id → discount in BASIS POINTS, where the caller gave one.
   *
   * Checked here against the caller's own authority and NOT against whatever
   * the form drew: a server action is a URL, and the ceiling that only exists
   * in a browser is the ceiling a posted payload walks straight past. The rate
   * it applies to is resolved on this side too — a rate arriving from a client
   * is a price the client chose.
   */
  lineDiscounts: z.record(z.string(), z.coerce.number()).default({}),

  followUpDate: z.string().optional(),

  /*
   * NO ORDER HAS TO END WITH A DATE, or with somebody saying there isn't one.
   *
   * "No order today" is the most common answer on the phone and it used to
   * end the call with nothing: the customer dropped into a flat cooldown and
   * came back when a number said so, whatever they had actually said. A
   * customer who says "call me after Diwali" and one who says nothing at all
   * were treated identically, and the first is the one worth getting right —
   * ringing them early is the call that annoys, and ringing them late is the
   * order that goes somewhere else.
   *
   * So it is asked, and answering is mandatory. A date becomes a reminder,
   * which already outranks every cooldown in the queue engine, so the call
   * lands on the day the customer named. No date means the customer would not
   * commit, and only then does the `no_order` cooldown decide.
   *
   * The two are separate fields rather than a nullable date because "they
   * said the 20th" and "they would not say" are different answers, and a
   * blank box cannot tell them apart from a telecaller who simply skipped it.
   */
  noOrderNextCallDate: z.string().optional(),
  /** Explicitly: the customer committed to nothing. Lets the default apply. */
  noOrderNoCommitment: z.boolean().default(false),
  paymentPromiseDate: z.string().optional(),
  complaintCategory: z
    .enum([
      "product_quality",
      "packaging_damage",
      "dispatch_delay",
      "billing_issue",
      "delivery",
      "pricing",
      "service",
      "shortage",
      "wrong_product",
      "other",
    ])
    .optional(),

  /**
   * The complaint as the customer put it. The call notes are about the call;
   * this is the text the resolver reads, so it is captured separately rather
   * than borrowed from them.
   */
  complaintDescription: z.string().optional(),
  /** A credit note the customer asked for, and the bill it is against. */
  complaintRequestCn: z.boolean().default(false),
  /** Whole rupees from the form; stored as paise. Only ever with a Yes. */
  complaintCnAmount: z.coerce.number().positive().optional(),
  complaintBillId: z.string().optional(),
  complaintGoodsDescription: z.string().optional(),

  /* ------------------------------------------------- who rang, and why --
   *
   * INBOUND'S QUESTIONS. The panel asked one — "what was the outcome?" — and
   * made it do two jobs: an outcome is how a call ENDED, and these are what
   * the customer wanted when they picked up the phone. On an inbound call the
   * two are routinely different, so the first half simply was not recorded.
   *
   * All of it is optional in the SCHEMA and conditionally required in the
   * rules below, because an outbound call and an order that arrived by
   * WhatsApp legitimately carry none of it — a nullable field and a rule that
   * knows when it applies, rather than three schemas.
   */
  callerRole: z
    .enum(["owner", "purchase", "accounts", "store", "production", "other"])
    .optional(),
  /** A role with nobody's name against it cannot be rung back. */
  callerName: z.string().optional(),
  callReason: z.enum(CALL_REASON_CODES_TUPLE).optional(),
  /**
   * The answers the chosen reason asked for. Validated against
   * `reasonFieldsFor` — the SAME function the form draws its boxes from, so a
   * field that is mandatory on the screen is mandatory in the rule and the two
   * cannot drift apart.
   */
  reasonDetail: z.record(z.string(), z.string()).default({}),
  /**
   * The answers the OUTCOME asked for — why no order, why no answer, what we
   * are waiting for, why not interested, a complaint's priority and what the
   * customer wants done about it.
   *
   * Validated against `outcomeFieldsVisible`/`outcomeFieldRequired`, the same
   * two functions the form draws its boxes from, so a box that is mandatory on
   * the screen is mandatory in the rule.
   */
  outcomeDetail: z.record(z.string(), z.string()).default({}),
  /** Codes from `nextActionsFor`, checked against the reason that was given. */
  nextActions: z.array(z.string()).default([]),
  nextActionDate: z.string().optional(),

  /**
   * §Sales opportunity — did this call turn up something worth chasing.
   *
   * Absent means nobody was asked, which on an outbound call is the truth.
   * Present with `yes: false` means somebody WAS asked and said no, and that
   * is a different fact worth keeping apart from silence.
   */
  opportunity: z
    .object({
      product: z.string().min(1),
      estimatedQuantity: z.string().optional(),
      /** Whole rupees from the form. Stored as paise, like all money here. */
      estimatedValueRupees: z.coerce.number().nonnegative().optional(),
      expectedOrderDate: z.string().optional(),
    })
    .optional(),
  /**
   * "No" — the other half of the question. `opportunity` above is the Yes and
   * carries its details; this is somebody being asked and answering No, which
   * used to leave no trace and so read as a call nobody asked on. Absent still
   * means nobody was asked. Sent with an `opportunity` it is a contradiction
   * and is refused.
   */
  opportunityAnswer: z.enum(["yes", "no"]).optional(),

  /** Order-received only. User-entered, may be in the past, never the future. */
  orderDate: z.string().optional(),

  /* ---------------------------------------------------- the two parties --
   *
   * WHO WE INVOICE and WHERE THE GOODS GO are two questions, and on a shop
   * served through a distributor they have different answers. The model has
   * held both since `orders.delivery_customer_id` arrived; what it has never
   * had is anybody ASKING. `linkDeliveryParties()` reconstructs the delivery
   * party nightly by matching the order sheet's names against the book, which
   * is why it reports `unresolved` and `ambiguous` — it is guessing after the
   * fact at something the person taking the order knew at the time.
   *
   * Both are OPTIONAL and both default to the customer the call is with, so
   * every existing caller keeps its exact behaviour: bill them, deliver to
   * them, `deliveryCustomerId` null.
   */

  /**
   * Who gets invoiced. Defaults to the customer being called.
   *
   * It can differ from them: a call with a third-party shop produces an order
   * billed to its distributor, because that is who buys from us. Money follows
   * this one — credit, term, outstanding, receipts and collections — which is
   * why it is checked against the caller's scope like any other write.
   */
  billingCustomerId: z.string().optional(),
  /**
   * Where the goods go, when that is not where the bill goes.
   *
   * Null means the billing party received them, which is the ordinary case and
   * what every order written before this existed means. Never send the billing
   * party's own id here: "delivered to themselves" and "delivered elsewhere"
   * must not both be expressible, or two rows describing one arrangement read
   * differently.
   */
  deliveryCustomerId: z.string().optional(),


  sourceModule: z
    .enum([
      "call_queue",
      "payment_follow_up",
      "inactive_watch",
      "customer_record",
      "ad_hoc",
    ])
    .default("ad_hoc"),
  queuePosition: z.number().int().optional(),
  durationSeconds: z.number().int().min(0).optional(),

  /** Telecallers double-click, and a duplicate corrupts three figures at once. */
  idempotencyKey: z.string().min(8),

  /**
   * The call assistant's reading this call was filled from, when it was.
   *
   * Written onto that reading in this transaction — what the call was SAVED
   * as, beside what the assistant suggested — which is how anybody finds out
   * how often the suggestion was right, and what the next training run learns
   * from. It changes nothing about the call itself.
   */
  aiDraftId: z.string().optional(),

  /* ------------------------------------------- the duplicate order check --
   *
   * Asked BEFORE this save (`checkCallOrderDuplicateAction`), because a
   * refusal inside the call's transaction would lose the call. The panel
   * sends back what the telecaller answered:
   *
   * `sameOrderAs` - "Same order - don't create": the call is still saved, its
   * outcome still says an order was received, and no order or TO is made; the
   * person who punched the first one is told. `duplicateDecision` - "Different
   * order - create it", with the reason, which the TO carries for Accounts.
   * Both only mean anything while the ERP takes the orders.
   */
  sameOrderAs: z.string().min(1).optional(),
  duplicateDecision: z
    .object({ decision: z.literal("different"), ofId: z.string().min(1), reason: z.string().trim().min(1).max(300) })
    .optional(),

  /**
   * "Add another order", pressed beside one pending order on the customer
   * record: THAT order's id. The save is refused unless it is still a TeleCRM
   * order of the billed customer that Accounts have not decided. It makes an
   * ordinary separate order; absent on every other save.
   */
  addFromOrderId: z.string().min(1).optional(),
});

/** Thrown inside the save's transaction so that nothing of the call is written. */
class AddAnotherRefused extends Error {}

export type SaveInteractionInput = z.input<typeof saveInteractionSchema>;

export type SaveInteractionResult = {
  interactionId: string;
  produced: string[];
  /** Promises the evidence of this call closed. Never fewer than zero. */
  remindersClosed?: number;
  duplicate: boolean;
  orderId: string | null;
  reminderId: string | null;
  complaintId: string | null;
  /** True when an existing open complaint was updated instead of a new one. */
  complaintUpdated: boolean;
  /**
   * What happens next with this customer, as the telecaller is about to be
   * told. Null only where the customer has gone — deactivated between the save
   * and the read — because a screen with nothing to say is better than one
   * inventing something.
   */
  nextStep: NextStep | null;
  /** The TO number an order on this call became, with what it holds — the
      "Order taken" dialog. Null where no order went to the Order Hub. */
  takenTo: TakenTo | null;
};

export type { TakenTo } from "@/lib/order-journey";

/** What the "Order taken" dialog lists: each line's product, cans and litres. */
async function takenToFor(toNo: number, intakeId: string, takenBy: string): Promise<TakenTo> {
  const rows = (await db.execute(sql`
    select p.name as product, l.qty_cans as cans,
           l.qty_cans * coalesce(p.millilitres_per_can, fg.millilitres)::float8 / 1000 as litres
      from erp_order_intake_lines l join products p on p.id = l.sku_id
      left join finished_goods fg on fg.id = p.finished_good_id
     where l.intake_id = ${intakeId} order by l.position`)) as unknown as { product: string; cans: number; litres: number | null }[];
  return {
    toNo,
    intakeId,
    takenBy,
    lines: rows.map((r) => ({ product: r.product, cans: Number(r.cans), litres: r.litres == null ? null : Math.round(Number(r.litres)) })),
  };
}

function fieldError(field: string, message: string): Result<never> {
  return err(message, "validation", [{ field, message }]);
}

/**
 * The six stored columns back into the shape the screen renders.
 *
 * Null where nothing was stored — calls logged before this existed, and the
 * handful whose computation failed. A missing sentence is shown as a missing
 * sentence; nothing here reconstructs one, because a reconstruction would be
 * today's answer wearing the date of an old call.
 */
function storedNextStep(row: {
  nextStepKind: NextStepKind | null;
  nextStepDate: string | null;
  nextStepReason: string | null;
  nextStepHeadline: string | null;
  nextStepDetail: string | null;
  nextStepHeldToday: string | null;
}): NextStep | null {
  if (!row.nextStepKind || !row.nextStepHeadline) return null;
  return {
    kind: row.nextStepKind,
    date: row.nextStepDate,
    daysAway: null,
    reasonKind: (row.nextStepReason as NextStep["reasonKind"]) ?? null,
    headline: row.nextStepHeadline,
    detail: row.nextStepDetail ?? "",
    heldToday: row.nextStepHeldToday,
    // Never stored — the hold action only makes sense against a LIVE
    // promise, not one replayed from a past call's six stored columns.
    promise: null,
  };
}

export async function saveInteraction(
  raw: SaveInteractionInput,
): Promise<Result<SaveInteractionResult>> {
  const parsed = saveInteractionSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return fieldError(issue.path.join("."), issue.message);
  }
  const input = parsed.data;

  const ctx = await resolveScope();
  const config = await getConfig();
  const day = await today();
  const isOrderReceived = input.interactionType === "order_received";

  const [customer] = await db
    .select()
    .from(customers)
    .where(eq(customers.id, input.customerId));
  if (!customer) return err("That customer no longer exists.", "not_found");
  await assertCustomerInScope(customer);

  /* ------------------------------------------------------- the two parties */

  /*
   * Who we invoice, and where the goods go.
   *
   * Both default to the customer the call is with, so a caller that sends
   * neither gets exactly the behaviour every order written before this had:
   * billed to them, delivered to them, `deliveryCustomerId` null.
   *
   * Resolved BEFORE validation and outside the transaction, because a party
   * that does not exist or is out of scope must fail the save rather than roll
   * one back — and because the credit term below is read from whoever is
   * actually being billed.
   */
  let billingCustomer = customer;
  if (input.billingCustomerId && input.billingCustomerId !== customer.id) {
    const [biller] = await db
      .select()
      .from(customers)
      .where(eq(customers.id, input.billingCustomerId));
    if (!biller) return fieldError("billingCustomerId", "That billing party no longer exists.");
    /*
     * Scoped like any other write. Billing somebody else's account is exactly
     * the move that would otherwise put an order — and its money — on a book
     * the caller cannot see.
     */
    await assertCustomerInScope(biller);
    /*
     * A LEAD cannot be billed. It has never ordered, carries no credit term
     * and no outstanding, and invoicing one silently turns a prospect into a
     * debtor without anybody converting it.
     */
    if (biller.kind === "lead") {
      return fieldError(
        "billingCustomerId",
        "That account has never ordered, so there is nothing to bill against. Convert it first.",
      );
    }
    billingCustomer = biller;
  }

  /* A DEAD customer takes no new order (13.5). Calls, notes and payment
     follow-up on the account are still saved. */
  if ((isOrderReceived || input.outcome === "order_taken") && billingCustomer.status === "dead") {
    return err(`${billingCustomer.name} ${DEAD_NO_NEW_ORDERS}`, "rule_violation");
  }

  /*
   * The delivery party, where it is not the billing party.
   *
   * Naming the biller here is folded to null rather than refused: the two
   * spellings of "they received it themselves" must not both reach the column,
   * or one arrangement is stored two ways and every read has to know both.
   */
  let deliveryCustomerId: string | null = null;
  if (input.deliveryCustomerId && input.deliveryCustomerId !== billingCustomer.id) {
    const [shop] = await db
      .select({ id: customers.id, status: customers.status })
      .from(customers)
      .where(eq(customers.id, input.deliveryCustomerId));
    if (!shop) return fieldError("deliveryCustomerId", "That delivery party no longer exists.");
    /*
     * NOT scope-checked, and deliberately. A delivery party is an ADDRESS on
     * somebody else's order — the shop a distributor's goods go to — and it
     * routinely sits in another telecaller's book or in nobody's. Refusing it
     * on scope would make the common case unrecordable, which is the state
     * this field exists to end. Nothing about it moves money, and no figure on
     * this order is read from it.
     */
    if (shop.status === "deactivated" || shop.status === "dead") {
      return fieldError(
        "deliveryCustomerId",
        "That account is deactivated, so goods should not be sent there.",
      );
    }
    deliveryCustomerId = shop.id;
  }

  /* Another order from a pending one is an order received, billed to the
     customer whose record it was pressed on. Whether that order is still open
     to it is asked inside the transaction. */
  if (input.addFromOrderId && (!isOrderReceived || billingCustomer.id !== customer.id)) {
    return err("Another order is added for the same customer, as an order received.", "rule_violation");
  }

  /* ------------------------------------------------------------ validation */

  // 1. The outcome must belong to the interaction type. The interface will not
  //    produce a mismatch, but the boundary has to enforce it anyway.
  if (isOrderReceived) {
    if (input.outcome) {
      return fieldError("outcome", "An order received has no outcome.");
    }
  } else {
    if (!input.outcome) {
      return fieldError("outcome", "Pick what came of the call.");
    }
    const legal = OUTCOMES_BY_TYPE[input.interactionType as InteractionTypeKey];
    if (!legal.includes(input.outcome as OutcomeKey)) {
      return fieldError(
        "outcome",
        `"${input.outcome}" is not a possible outcome for that kind of call.`,
      );
    }
  }

  // 2. Follow-up needs a date, and it cannot be in the past.
  //
  //    THE FORM NO LONGER ASKS FOR ONE. A Follow-up with no date is given the
  //    configured default (tomorrow, on the next working day) rather than
  //    saved with no reminder — the reminder is what brings the customer back,
  //    and an outcome that promises a follow-up and writes nothing to follow is
  //    how a customer drops out of the calling workflow without anybody
  //    deciding it. The one exception is a call whose Next Action carries a
  //    date of its own: that already writes a reminder, so a second one for
  //    tomorrow would be a promise nobody made. A date that IS sent (the call
  //    assistant, the Command Centre) is used as given and checked exactly as
  //    before.
  const hasDatedNextAction =
    (input.nextActions ?? []).length > 0 && !!input.nextActionDate;
  if (input.outcome === "follow_up" && !input.followUpDate && !hasDatedNextAction) {
    input.followUpDate = onOrAfterWorkingDay(
      addDays(day, config["interactions.followUpDefaultDays"]),
      {
        timezone: config["workingDay.timezone"],
        dayBoundaryHour: config["workingDay.dayBoundaryHour"],
        workingDays: config["workingDay.workingDays"],
      },
    );
  }
  if (input.outcome === "follow_up" && input.followUpDate) {
    if (input.followUpDate < day) {
      return fieldError("followUpDate", "The follow-up date cannot be in the past.");
    }
  }

  // 3. No order has to say when to call back, or that the customer would not
  //    say. Enforced here and not only on the form: a mandatory field that is
  //    only mandatory in the browser is not mandatory.
  if (input.outcome === "no_order") {
    if (!input.noOrderNextCallDate && !input.noOrderNoCommitment) {
      return fieldError(
        "noOrderNextCallDate",
        "Say when to call back, or that they would not commit to a date.",
      );
    }
    if (input.noOrderNextCallDate) {
      if (input.noOrderNoCommitment) {
        return fieldError(
          "noOrderNextCallDate",
          "Either they gave a date or they did not - not both.",
        );
      }
      if (input.noOrderNextCallDate < day) {
        return fieldError(
          "noOrderNextCallDate",
          "The next call cannot be in the past.",
        );
      }
    }
  }

  // 4. Inbound payment promises must carry the date they committed to, and it
  //    cannot be behind us.
  //
  //    THE FLOOR IS THE HALF THAT WAS MISSING. The other two date fields on
  //    this form both reject the past and this one did not, so a mistyped year
  //    produced a `payment_promise` reminder already overdue — which puts the
  //    customer at `reminderOverdue`, the strongest tier in the queue, the next
  //    morning, for a promise they had just made. `onOrAfterWorkingDay` shifts
  //    off a Sunday and deliberately never clamps forward, so nothing
  //    downstream was going to catch it.
  //
  //    THE FORM NO LONGER ASKS FOR THE DATE, and a promise with none cannot be
  //    left undated: the date is what writes the payment reminder AND what the
  //    collections attempt holds the customer back until. So a Pay Promise —
  //    inbound or outbound, since the form cannot tell the server which it
  //    wanted — is given the configured default day. It is a stand-in, said so
  //    in the setting's own description; a date that IS sent (the call
  //    assistant, the Command Centre) is used as given and checked as below.
  if (input.outcome === "payment_promised" && !input.paymentPromiseDate) {
    input.paymentPromiseDate = onOrAfterWorkingDay(
      addDays(day, config["interactions.paymentPromiseDefaultDays"]),
      {
        timezone: config["workingDay.timezone"],
        dayBoundaryHour: config["workingDay.dayBoundaryHour"],
        workingDays: config["workingDay.workingDays"],
      },
    );
  }
  if (input.paymentPromiseDate && input.paymentPromiseDate < day) {
    return fieldError(
      "paymentPromiseDate",
      "A payment date cannot be in the past.",
    );
  }

  /* ------------------------------------------------ 4b. who rang, and why
   *
   * INBOUND ONLY, and required there.
   *
   * An outbound call's reason is already recorded — it is whatever the queue
   * put the customer in front of us for — and asking the telecaller to restate
   * it would be a second answer that can disagree with the first. An order
   * that arrived by WhatsApp had no caller at all.
   *
   * Enforced HERE and not only on the form, like every other mandatory field
   * in this file: a server action is a URL, and a rule that lives in a browser
   * is not a rule.
   */
  if (input.interactionType === "inbound_call") {
    if (!input.callerRole) {
      return fieldError("callerRole", "Say who rang — it changes what the call is worth.");
    }
    if (!input.callReason) {
      return fieldError("callReason", "Say why they rang.");
    }
  } else if (input.callReason || input.callerRole) {
    // Not a refusal of work somebody did: there is no screen that can send
    // this, so anything arriving here came from something other than the form.
    return fieldError(
      "callReason",
      "Who rang and why is asked on inbound calls only.",
    );
  }

  /*
   * The detail the chosen reason asks for, checked against the SAME function
   * the form draws its boxes from. Two lists would be a box that is mandatory
   * on screen and optional in the rule, or the reverse — and the reverse is
   * the one that refuses a save nobody can fix.
   */
  const reasonDetail: Record<string, string> = {};
  if (input.callReason) {
    const fields = reasonFieldsFor(input.callReason);
    const allowed = new Set(fields.map((f) => f.key));
    for (const [key, value] of Object.entries(input.reasonDetail ?? {})) {
      if (!allowed.has(key)) continue; // a field from a reason they changed off
      const trimmed = value.trim();
      if (trimmed) reasonDetail[key] = trimmed;
    }
    for (const f of fields) {
      /* A SYSTEM field is one the screen fills — the ERP order tapped, the SKU
         checked. It is never required, and where it is present it must be what
         it claims to be, because the snapshot is read FROM it: a malformed
         order number is dropped rather than refusing a call somebody has
         already finished. */
      if (f.system) {
        if (f.key === "erpOrderNo" && reasonDetail[f.key] && !/^\d{1,9}$/.test(reasonDetail[f.key])) {
          delete reasonDetail[f.key];
        }
        continue;
      }
      if (f.required && !reasonDetail[f.key]) {
        return fieldError(
          `reasonDetail.${f.key}`,
          `${f.label} is needed for a ${CALL_REASON_LABEL[input.callReason]} call.`,
        );
      }
      if (f.kind === "choice" && reasonDetail[f.key]) {
        const codes = new Set((f.options ?? []).map((o) => o.code));
        if (!codes.has(reasonDetail[f.key])) {
          return fieldError(`reasonDetail.${f.key}`, `Pick a valid ${f.label.toLowerCase()}.`);
        }
      }
      if (f.kind === "date" && reasonDetail[f.key] && !/^\d{4}-\d{2}-\d{2}$/.test(reasonDetail[f.key])) {
        return fieldError(`reasonDetail.${f.key}`, `${f.label} is not a date.`);
      }
    }
  }

  /* ------------------------------------- what the OUTCOME asked for
   *
   * Both directions. `reasonDetail` above is inbound's "why did they ring";
   * this is "what does this ending need to record", and a No Order is worth the
   * same answer whoever dialled.
   *
   * The visible set is computed from the answers themselves, because two of
   * the fields are conditional and neither can say so on the field: the
   * competitor name belongs to one answer of the question above it, and the
   * recall date to one answer of the question below. Validating against the
   * full list would demand a recall date from somebody who said there is no
   * later.
   */
  const outcomeDetail: Record<string, string> = {};
  if (input.outcome) {
    const answers = Object.fromEntries(
      Object.entries(input.outcomeDetail ?? {}).map(([k, v]) => [k, v.trim()]),
    );
    const visible = outcomeFieldsVisible(input.outcome, answers);
    const allowed = new Set(visible.map((f) => f.key));
    for (const [key, value] of Object.entries(answers)) {
      /* A field belonging to a branch they answered their way out of. Kept, it
         would store a competitor against a customer who said they have no
         requirement. */
      if (allowed.has(key) && value) outcomeDetail[key] = value;
    }
    for (const f of visible) {
      if (outcomeFieldRequired(f, answers) && !outcomeDetail[f.key]) {
        return fieldError(`outcomeDetail.${f.key}`, `${f.label} is needed.`);
      }
      if (f.kind === "choice" && outcomeDetail[f.key]) {
        const codes = new Set((f.options ?? []).map((o) => o.code));
        if (!codes.has(outcomeDetail[f.key])) {
          return fieldError(`outcomeDetail.${f.key}`, `Pick a valid ${f.label.toLowerCase()}.`);
        }
      }
      if (f.kind === "number" && outcomeDetail[f.key]) {
        const n = Number(outcomeDetail[f.key].replace(/,/g, ""));
        if (!Number.isFinite(n) || n < 0) {
          return fieldError(`outcomeDetail.${f.key}`, `${f.label} has to be a number.`);
        }
        outcomeDetail[f.key] = String(Math.round(n));
      }
      if (f.kind === "date" && outcomeDetail[f.key]) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(outcomeDetail[f.key])) {
          return fieldError(`outcomeDetail.${f.key}`, `${f.label} is not a date.`);
        }
        if (outcomeDetail[f.key] < day) {
          return fieldError(`outcomeDetail.${f.key}`, `${f.label} cannot be in the past.`);
        }
      }
    }
  }

  /*
   * What somebody undertook to do. A code from this reason's own list — a
   * picker is not a permission, and "Arrange stock" against a price enquiry is
   * an answer to a question nobody asked.
   */
  const nextActions = [...new Set(input.nextActions ?? [])];
  /*
   * AN ORDER TAKEN ANSWERS THIS ON BOTH DIRECTIONS, and it is the one place
   * the list comes off the OUTCOME rather than the reason.
   *
   * Once the call has ended in an order, what happens next is about the order:
   * somebody who rang to ask a price and ended up ordering needs chasing for
   * payment or dispatch, not sending a quotation. And an order taken on a call
   * WE made needs exactly the same four answers as one taken on a call they
   * made — the goods and the money do not care who dialled — so this is the
   * one question on the form that an outbound call is also asked.
   */
  const offeredActions = nextActionsFor(input.callReason, input.outcome);
  if (nextActions.length) {
    if (!offeredActions.length) {
      return fieldError(
        "nextActions",
        "Pick why they rang before saying what happens next.",
      );
    }
    const offered = new Set(offeredActions.map((a) => a.code));
    const stray = nextActions.find((a) => !offered.has(a));
    if (stray) {
      return fieldError("nextActions", "That next action does not belong to this call.");
    }
    /*
     * "Nothing further is needed, and also chase the payment" is not a
     * sentence. Refused rather than silently resolved one way, because either
     * resolution stores something nobody said.
     */
    if (nextActions.includes(EXCLUSIVE_ACTION) && nextActions.length > 1) {
      return fieldError(
        "nextActions",
        "Either nothing further is needed, or something is — not both.",
      );
    }
  }
  /*
   * A DATE IS DEMANDED WHERE THE ACTION MEANS ONE, and refused where it does
   * not. "Send the quotation" with no day against it is the definition of how
   * a call gets forgotten; "Payment already made" is a statement about the
   * past and a date box beside it is a question nobody can answer.
   */
  if (wantsDate(nextActions) && !input.nextActionDate) {
    return fieldError("nextActionDate", "Say which day this is for.");
  }
  if (input.nextActionDate) {
    if (!wantsDate(nextActions)) {
      return fieldError("nextActionDate", "None of the chosen actions needs a date.");
    }
    if (input.nextActionDate < day) {
      return fieldError("nextActionDate", "The next action cannot be in the past.");
    }
  }

  if (input.opportunity && input.opportunityAnswer === "no") {
    return fieldError(
      "opportunityAnswer",
      "An opportunity is described, so the answer cannot be No.",
    );
  }
  if (input.opportunityAnswer && isOrderReceived) {
    return fieldError(
      "opportunityAnswer",
      "An order that arrived with no call has nobody to ask about an opportunity.",
    );
  }

  /* An opportunity with a date on it must be a date somebody can still act on. */
  if (input.opportunity?.expectedOrderDate && input.opportunity.expectedOrderDate < day) {
    return fieldError(
      "opportunity.expectedOrderDate",
      "An expected order date cannot be in the past.",
    );
  }

  // 4. A complaint without a category cannot be routed, without a description
  //    cannot be worked, and a credit note with no bill behind it is not
  //    actionable by accounts. The same three rules as the complaints screen —
  //    a complaint raised mid-call is not a lesser record.
  if (input.outcome === "complaint") {
    if (!input.complaintCategory) {
      return fieldError("complaintCategory", "Pick the complaint category.");
    }
    // The description is its own field, but a complaint whose words were typed
    // into the call note is still a described complaint — what must never
    // happen is a resolver opening one that says nothing.
    if (!input.complaintDescription?.trim() && !input.notes?.trim()) {
      return fieldError(
        "complaintDescription",
        "Describe the complaint in the customer's words.",
      );
    }
    // A credit-note request is a yes, and nothing more. Naming the bill and
    // the amount is accounts' work — they hold the ledger, and asking a
    // telecaller mid-call to pick the right bill produced either a wrong one
    // or a request nobody made. `bill_id` stays on the row for whoever fills
    // it in later, and for the requests taken while the form asked.
    // §6.2 — an amount without a Yes is rejected. A figure sitting on a
    // complaint nobody asked a credit note for reads as an approved amount to
    // whoever opens it later.
    if (input.complaintCnAmount && !input.complaintRequestCn) {
      return fieldError(
        "complaintCnAmount",
        "There is a credit note amount but no credit note request. Choose Yes, or clear the amount.",
      );
    }
  }

  // 5. Order received: the date is required and cannot be in the future.
  if (isOrderReceived) {
    if (!input.orderDate) {
      return fieldError("orderDate", "Choose the date the order came in.");
    }
    if (input.orderDate > day) {
      return fieldError("orderDate", "The order date cannot be in the future.");
    }
  }

  // 6. Products are OPTIONAL on an order, taken or received: the call is the
  //    record that the customer ordered, and the order goes to accounts either
  //    way (the approval queue shows an order with no lines as 0 items). What
  //    IS given still has to be valid.
  const lines = Object.entries(input.productQuantities)
    .map(([productId, qty]) => ({ productId, quantity: Number(qty) }))
    .filter((l) => l.quantity > 0);

  for (const l of lines) {
    if (!Number.isInteger(l.quantity) || l.quantity <= 0) {
      return fieldError("productQuantities", "Quantities must be whole numbers above zero.");
    }
  }

  // 7. Quick notes must belong to this type and outcome.
  if (input.quickNoteIds.length) {
    const found = await db
      .select()
      .from(quickNotes)
      .where(inArray(quickNotes.id, input.quickNoteIds));
    if (found.length !== input.quickNoteIds.length) {
      return fieldError("quickNoteIds", "One of those quick notes no longer exists.");
    }
    const wrong = found.find(
      (n) =>
        n.interactionType !== input.interactionType ||
        (n.outcome ?? null) !== (input.outcome ?? null),
    );
    if (wrong) {
      return fieldError(
        "quickNoteIds",
        `"${wrong.label}" does not belong to that outcome.`,
      );
    }
  }

  /* 7b. An order says what was ordered, once the ERP takes the orders. An
     order with no products cannot become a TO in the Order Hub, so it went
     straight to Accounts as a ₹0 order they could only decline — and could
     not hold, because a hold is the Order Hub's (2026-11-17: four of
     Poonam's, ten more declined that week). */
  if ((isOrderReceived || input.outcome === "order_taken") && config["erp.orders.live"] === true && !lines.length) {
    return fieldError("productQuantities", "Add what they ordered — an order needs at least one product.");
  }

  // 8. Products must be active.
  let productRows: Array<typeof products.$inferSelect> = [];
  if (lines.length) {
    productRows = await db
      .select()
      .from(products)
      .where(inArray(products.id, lines.map((l) => l.productId)));
    if (productRows.length !== lines.length) {
      return fieldError("productQuantities", "One of those products no longer exists.");
    }
    const inactive = productRows.find((p) => !p.active);
    if (inactive) {
      return fieldError("productQuantities", `${inactive.name} is discontinued.`);
    }
  }

  /* ------------------------------------------------------------ pricing */

  /*
   * WHAT THE LIST SAYS THESE CANS ARE WORTH, resolved HERE.
   *
   * The form shows a rate and the form is not where a rate is decided: it is
   * resolved for whoever is being BILLED, as of today's business date, from
   * the scopes on the published lists. A rate that arrived in the payload
   * would be a price the caller chose, which is the whole thing price lists
   * exist to stop.
   *
   * A discount above what this person may give on their own is REFUSED rather
   * than flagged. The order has not happened yet — nothing is lost by saying
   * no, the message names the way forward, and the alternative is a rate given
   * away with nobody's name against it, which is what the order sheet already
   * shows happening at 10%.
   */
  /* Priced at each line's own cans, so a slabbed SKU takes the slab the
     quantity falls in — the same `rateAtQuantity` the form draws with. The
     order is FILED under the list that applies to the shop, not under
     whichever list one line happened to fall through to. */
  const priced = lines.length
    ? await shopRates(
        billingCustomer.id,
        lines.map((l) => l.productId),
        day,
        Object.fromEntries(lines.map((l) => [l.productId, l.quantity])),
      )
    : { resolution: null, rates: {} };
  const lineRates = priced.rates;
  const priceListId = priced.resolution?.listId ?? null;

  /*
   * THE CEILING IS THE CRM LEVEL, because this is the CRM's order form.
   *
   * It read `users.role`, the widest level held anywhere — so a telecaller who
   * was also made a manager of Reports, or of HRMS, could give the manager's
   * discount on a call, and a platform admin with an associate's CRM grant could
   * give any discount at all. What somebody may take off a price on a call is a
   * fact about their standing in the calling book. Asked of the grant itself,
   * not the request header, so the save and the screen that offered the rate
   * (both read the same function) cannot disagree.
   */
  const level = (await levelInApp(ctx.user, "crm")) ?? "associate";
  const ceilings = {
    associateMaxBp: config["pricing.associateMaxDiscountBp"],
    managerMaxBp: config["pricing.managerMaxDiscountBp"],
  };
  const discounts: Record<string, number> = {};
  for (const l of lines) {
    const raw = input.lineDiscounts[l.productId];
    const bp = Number.isFinite(raw) ? Math.round(Number(raw)) : 0;
    if (!bp) continue;
    const verdict = discountAuthority(bp, level, ceilings);
    if (!verdict.allowed) {
      return err(
        verdict.reason ?? "That discount is above what you may give on your own.",
        "not_permitted",
      );
    }
    discounts[l.productId] = bp;
  }

  // 9. Notes length.
  const maxNotes = config["interactions.maxNotesLength"];
  if (input.notes && input.notes.length > maxNotes) {
    return fieldError("notes", `Keep the notes under ${maxNotes} characters.`);
  }

  /* ---------------------------------------------------------- idempotency */

  const [existing] = await db
    .select({
      id: calls.id,
      orderId: calls.orderId,
      reminderId: calls.reminderId,
      complaintId: calls.complaintId,
      nextStepKind: calls.nextStepKind,
      nextStepDate: calls.nextStepDate,
      nextStepReason: calls.nextStepReason,
      nextStepHeadline: calls.nextStepHeadline,
      nextStepDetail: calls.nextStepDetail,
      nextStepHeldToday: calls.nextStepHeldToday,
    })
    .from(calls)
    .where(eq(calls.idempotencyKey, input.idempotencyKey));
  if (existing) {
    return ok(
      {
        interactionId: existing.id,
        produced: [],
        duplicate: true,
        orderId: existing.orderId,
        reminderId: existing.reminderId,
        complaintId: existing.complaintId,
        complaintUpdated: false,
        // The STORED one, not a fresh reading. A double-click has to show the
        // same screen as the first click — this is precisely what keeping the
        // sentence on the row buys.
        nextStep: storedNextStep(existing),
        takenTo: null,
      },
      "Already logged",
    );
  }

  /* ------------------------------------------------------- the transaction */

  const now = new Date();
  const interactionId = id("ixn");
  const produced: string[] = [];
  const warnings: string[] = [];
  /** A "never call again" now waiting on the caller's manager. */
  let dncAsked = false;

  let orderId: string | null = null;
  /** When the order was PLACED — user-entered for an order received. */
  let orderedAtTs: Date | null = null;
  let reminderId: string | null = null;
  let complaintId: string | null = null;
  let complaintUpdated = false;
  let orderValue = 0;
  /** Promises this call settled, counted so the save can say so. */
  let remindersClosed = 0;

  // §6 — which of the three dates each outcome touches.
  // A ringing phone is not contact: No Answer moves last CALL but never last
  // CONTACT, or a customer nobody has spoken to keeps falling out of the queue.
  const updatesLastCall = !isOrderReceived;
  const updatesLastContact = !isOrderReceived && input.outcome !== "no_answer";

  /* ---------------------------------------------- read once, before the write
   *
   * THE SNAPSHOT of the figures behind this conversation — the ledger, the ERP
   * order, the stock figure — read by the SERVER from the ids the panel named,
   * never from numbers the browser sends back. Inbound only: those are the
   * reasons that have anything to snapshot. A failure drops the part that
   * failed and nothing else; the call is saved either way.
   */
  const contextSnapshot =
    input.interactionType === "inbound_call"
      ? await snapshotFor({
          customerId: customer.id,
          reason: input.callReason,
          reasonDetail,
        }).catch(() => null)
      : null;

  /* THE SEATS an action can be handed to, restricted to people who can still
     sign in. A seat holding somebody who has left is an empty seat. */
  const seatCandidates = [
    assignedUserId(customer),
    customer.backOfficeAmId,
    customer.salesManagerId,
  ].filter((x): x is string => Boolean(x));
  const liveSeatUsers = new Map<string, string>();
  if (seatCandidates.length) {
    const rows = await db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(and(inArray(users.id, seatCandidates), eq(users.active, true)));
    for (const r of rows) liveSeatUsers.set(r.id, r.name);
  }
  const liveSeat = (uid: string | null | undefined) =>
    uid && liveSeatUsers.has(uid) ? uid : null;
  /** Said to people after the commit, never inside it — a bell that could not
      be written must not undo a call that already happened. */
  const handedTo: NotifyEntry[] = [];
  /** The opportunity's account owner, in their own words, and what anybody else added is told. */
  // Cast, not annotated: it is filled inside the transaction's callback, which
  // narrowing cannot see, and an annotated null would read as never below.
  let opportunityNote = null as { owner: NotifyEntry | null; message: NotifyMessage } | null;
  /** What the record keeps of who the next actions were handed to. */
  const routingRecord: Array<{ action: string; to: string; note: string }> = [];

  /* Whether orders go through the ERP's Order Hub: only once the ERP is the order book. */
  const hubLive = config["erp.orders.live"] === true;
  let toNumber: number | null = null;
  /*
   * SAME ORDER: the telecaller was shown a TO already punched for the same
   * parties, the same day and the same items, and said it is that order. The
   * call is saved as an order received; no `orders` row and no TO are made,
   * because a second row would put the order in front of Accounts twice.
   * Checked again here - the first one may have been cancelled meanwhile, and
   * then nothing would stand for this order at all.
   */
  /*
   * A THIRD-PARTY SHOP BILLED TO ITSELF IS ACTIVITY ONLY: no order, TO, bill or
   * conversion. The same call billed to its distributor is an ordinary order.
   */
  const asActivity =
    (isOrderReceived || input.outcome === "order_taken") && isThirdPartyShop(billingCustomer);
  let activityId: string | null = null;
  let sameOrderToNo: number | null = null;
  if (input.sameOrderAs && !asActivity && hubLive && (isOrderReceived || input.outcome === "order_taken")) {
    const { sameOrdersFor } = await import("../erp/order-hub");
    const found = await sameOrdersFor(db, {
      billingId: billingCustomer.id,
      deliveryId: deliveryCustomerId ?? billingCustomer.id,
      date: isOrderReceived ? input.orderDate! : day,
      lines: lines.map((l) => ({ skuId: l.productId, qtyCans: l.quantity })),
    });
    const match = found.find((f) => f.id === input.sameOrderAs);
    if (!match) {
      return err("The order it looked like has changed or been cancelled. Save again to check.", "rule_violation");
    }
    sameOrderToNo = match.toNo;
  }
  let toIntakeId: string | null = null;
  const write = db.transaction(async (tx) => {
    /* ------------------------------------------- the order it was added from
     *
     * THAT row, locked until this save commits: Accounts' approve and decline
     * both update it `where status = 'pending_approval'`, so a decision made a
     * moment earlier is seen here and one made now waits its turn.
     */
    if (input.addFromOrderId) {
      const [from] = (await tx.execute(sql`
        select o.customer_id as "customerId", o.status::text as status, ${addAnotherOrderSql("o")} as eligible
          from orders o
         where o.id = ${input.addFromOrderId}
           for update`)) as unknown as { customerId: string; status: string; eligible: boolean }[];
      if (!from || from.customerId !== customer.id) {
        throw new AddAnotherRefused("That order is not one of this customer's orders.");
      }
      if (!from.eligible) {
        throw new AddAnotherRefused(
          from.status === "declined"
            ? "That order has already been declined by Accounts, so another cannot be added from it."
            : from.status === "cancelled"
              ? "That order has been cancelled, so another cannot be added from it."
              : from.status === "pending_approval"
                ? "Another order cannot be added from that one. It is only for pending TeleCRM orders Accounts have not decided."
                : "That order has already been approved by Accounts, so another cannot be added from it.",
        );
      }
    }

    /* ------------------------------------------------------------- order */
    if (asActivity) {
      activityId = id("tpa");
      await recordThirdPartyActivity(tx, {
        id: activityId,
        customerId: billingCustomer.id,
        kind: "order",
        source: "crm",
        userId: ctx.user.id,
        occurredAt: new Date(`${isOrderReceived ? input.orderDate! : day}T09:00:00+05:30`),
        lineItems: lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
        note: input.notes?.trim() || null,
      });
      produced.push("activity-order");
      warnings.push(
        `${billingCustomer.name} is a third-party shop, so this was saved as activity only: no Mahek order or bill. To sell it, bill its distributor.`,
      );
    } else if ((isOrderReceived || input.outcome === "order_taken") && sameOrderToNo == null) {
      // Rates are not held in the system yet, so an order records quantities
      // and a zero value. Flagged, because it leaves target achievement,
      // EOD order value and shortfall analysis all reading zero.
      orderValue = 0;
      orderId = id("ord");
      const orderedOn = isOrderReceived ? input.orderDate! : day;
      orderedAtTs = new Date(`${orderedOn}T09:00:00+05:30`);
      // The term is no longer agreed call by call — it comes from the standing
      // one on the customer, or the configured default. Still recorded on the
      // order, so the bill raised against it inherits a due date nobody has to
      // remember or retype.
      /*
       * The term of whoever is BILLED, not of whoever was called. On an order
       * delivered to a shop and invoiced to its distributor, the due date is
       * the distributor's to meet — reading the shop's term here would put a
       * date on the bill that nobody agreed with the person paying it.
       */
      const creditDays =
        billingCustomer.creditDays ?? config["customers.defaultCreditDays"];
      await tx.insert(orders).values({
        id: orderId,
        customerId: billingCustomer.id,
        // Null where the billing party received them, which is the ordinary
        // case and every order written before this was asked.
        deliveryCustomerId,
        userId: ctx.user.id,
        source: "crm",
        orderedAt: orderedAtTs,
        totalAmount: orderValue,
        // Not a sale until accounts say so. The customer HAS ordered, which
        // is what stops the queue chasing them, but nothing about money moves
        // until this is approved.
        status: "pending_approval",
        /* Which list priced it, written once. A revision published next month
           must not rewrite what was quoted today. */
        priceListId,
        creditDays,
        paymentDueDate: addDays(orderedOn, creditDays),
      });
      produced.push("order");
      warnings.push(
        "Order value is zero - the system does not hold product rates yet, so quantities were saved without a value.",
      );
    }

    /* ---------------------------------------------------------- reminder */
    /*
     * What the OUTCOME wrote, kept so the Next Action below can see it. A day
     * is compared after the same move off a non-working day the Next Action's
     * own reminder gets, so a Sunday and the Monday it becomes are one day.
     */
    const workingDayOf = (d: string) =>
      onOrAfterWorkingDay(d, {
        timezone: config["workingDay.timezone"],
        dayBoundaryHour: config["workingDay.dayBoundaryHour"],
        workingDays: config["workingDay.workingDays"],
      });
    const outcomeReminders: Array<{ type: string; day: string }> = [];
    if (input.outcome === "follow_up" && input.followUpDate) {
      outcomeReminders.push({ type: "call_back", day: workingDayOf(input.followUpDate) });
      reminderId = id("rem");
      await tx.insert(reminders).values({
        id: reminderId,
        customerId: customer.id,
        createdByUserId: ctx.user.id,
        assignedUserId: ctx.user.id,
        callId: interactionId,
        dueDate: input.followUpDate!,
        note: input.notes?.trim() || "Follow up",
        type: "call_back",
        systemGenerated: true,
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      });
      produced.push("reminder");
    }

    /*
     * The date the customer gave becomes a reminder, which is the whole point:
     * the queue engine checks reminders BEFORE it consults any cooldown, so
     * the call surfaces on the day they named rather than on day five. Where
     * they committed to nothing, no reminder is written and the `no_order`
     * cooldown is left to decide — which is what it is for.
     */
    if (input.outcome === "no_order" && input.noOrderNextCallDate) {
      outcomeReminders.push({
        type: "call_back",
        day: workingDayOf(input.noOrderNextCallDate),
      });
      reminderId = id("rem");
      await tx.insert(reminders).values({
        id: reminderId,
        customerId: customer.id,
        createdByUserId: ctx.user.id,
        assignedUserId: ctx.user.id,
        callId: interactionId,
        dueDate: input.noOrderNextCallDate,
        // Says what the call is FOR. "Follow up" on its own tells whoever
        // picks it up nothing about why they are ringing.
        note: input.notes?.trim() || "No order last time - ask again",
        type: "call_back",
        systemGenerated: true,
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      });
      produced.push("reminder");
    }

    if (input.outcome === "payment_promised" && input.paymentPromiseDate) {
      outcomeReminders.push({
        type: "payment_promise",
        day: workingDayOf(input.paymentPromiseDate),
      });
      reminderId = id("rem");
      await tx.insert(reminders).values({
        id: reminderId,
        customerId: customer.id,
        createdByUserId: ctx.user.id,
        assignedUserId: ctx.user.id,
        callId: interactionId,
        dueDate: onOrAfterWorkingDay(input.paymentPromiseDate, {
          timezone: config["workingDay.timezone"],
          dayBoundaryHour: config["workingDay.dayBoundaryHour"],
          workingDays: config["workingDay.workingDays"],
        }),
        note: [
          Number(outcomeDetail.promisedAmount) > 0
            ? `Promised ${money(Math.round(Number(outcomeDetail.promisedAmount) * 100))}.`
            : "",
          input.notes?.trim() || (Number(outcomeDetail.promisedAmount) > 0 ? "" : "Payment promised"),
        ]
          .filter(Boolean)
          .join(" "),
        type: "payment_promise",
        systemGenerated: true,
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      });
      produced.push("reminder");
    }

    /* -------------------------------------------- which attempt this was
     *
     * Stamped at the moment of the call, from the SAME ladder the queue reads —
     * one definition, or the screen saying "attempt 3" and the record saying
     * something else. The count is of the attempts BEFORE this one, so the call
     * being written is that plus one.
     *
     * It has to be a stamp rather than a read: the counter is consecutive no-
     * answers since the last answered call, so it resets the moment somebody
     * picks up, and a call logged as attempt 3 would read as attempt 0 a week
     * later — the one question this outcome exists to answer with no answer
     * left anywhere.
     */
    let callAttempt: number | null = null;
    if (input.outcome === "no_answer") {
      const [prior] = await tx.execute<{ n: number }>(
        sql`select ${consecutiveNoAnswerSql(customer.id)} as n`,
      );
      callAttempt = Number(prior?.n ?? 0) + 1;
    }

    /* ---------------------------------------------- a later they named
     *
     * "Possible later" with a date is the only thing standing between a
     * customer who said no this quarter and a customer nobody ever rings
     * again. It becomes a reminder, which outranks every cooldown in the
     * queue, so the call lands on the day rather than whenever the cadence
     * next gets round to them.
     */
    if (outcomeDetail.recallDate) {
      outcomeReminders.push({
        type: "call_back",
        day: workingDayOf(outcomeDetail.recallDate),
      });
      const recallId = id("rem");
      await tx.insert(reminders).values({
        id: recallId,
        customerId: customer.id,
        createdByUserId: ctx.user.id,
        assignedUserId: ctx.user.id,
        callId: interactionId,
        dueDate: onOrAfterWorkingDay(outcomeDetail.recallDate, {
          timezone: config["workingDay.timezone"],
          dayBoundaryHour: config["workingDay.dayBoundaryHour"],
          workingDays: config["workingDay.workingDays"],
        }),
        note: outcomeDetail.competitorName
          ? `Not interested for now - buying from ${outcomeDetail.competitorName}. They said to try again.`
          : "Not interested for now - they said to try again",
        type: "call_back",
        systemGenerated: true,
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      });
      produced.push("reminder");
      reminderId = reminderId ?? recallId;
    }

    /* ------------------------------------------ what we said we would do
     *
     * A NEXT ACTION WITH A DATE BECOMES A REMINDER, which is what stops it
     * being a dropdown nobody acts on. It is the same mechanism a promised
     * payment already uses rather than a second one beside it, so everything
     * that already knows how to surface a reminder — the queue (where one
     * outranks every cooldown), the reminders screen, the next-step
     * sentence — surfaces this for free.
     *
     * `send_information` and `check_stock` have been in `reminderTypeEnum`
     * since the CRM shipped with nothing ever writing one. These are what they
     * were for.
     *
     * ONE PROMISE IS ONE REMINDER. Where this call's outcome already wrote the
     * same call-back (or promise chase) for the same working day, the Next
     * Action is the same errand said a second time and writes nothing —
     * `nextActionCoveredByOutcome` is the exact condition. The action itself
     * is still stored on the call; only the duplicate reminder is not made.
     */
    const actionDay = input.nextActionDate
      ? workingDayOf(input.nextActionDate)
      : null;
    if (
      nextActions.length &&
      input.nextActionDate &&
      !(actionDay && nextActionCoveredByOutcome(nextActions, actionDay, outcomeReminders))
    ) {
      /*
       * WHO IT IS FOR. A visit is the salesperson's, a call to logistics the
       * back office person's, an escalation the sales manager's — read off the
       * seats the account already has, never a user named in code. Where every
       * action is the caller's own (which is every call on an account with no
       * seats, and every call that picks only callbacks and quotations) this
       * produces exactly the one reminder it always did.
       *
       * A call that asks for two things for two people writes two reminders on
       * the same day, one each, so that each person's list carries only what is
       * theirs to do.
       */
      const groups = routeNextActions(
        nextActions,
        {
          salesUserId: liveSeat(assignedUserId(customer)),
          backOfficeUserId: liveSeat(customer.backOfficeAmId),
          salesManagerUserId: liveSeat(customer.salesManagerId),
        },
        ctx.user.id,
      );
      const dueDate = onOrAfterWorkingDay(input.nextActionDate, {
        timezone: config["workingDay.timezone"],
        dayBoundaryHour: config["workingDay.dayBoundaryHour"],
        workingDays: config["workingDay.workingDays"],
      });
      for (const g of groups) {
        const actionReminderId = id("rem");
        const handedOver = g.assigneeId !== ctx.user.id;
        const what = g.actions.map((a) => NEXT_ACTION_LABEL[a] ?? a).join(", ");
        await tx.insert(reminders).values({
          id: actionReminderId,
          customerId: customer.id,
          createdByUserId: ctx.user.id,
          assignedUserId: g.assigneeId,
          callId: interactionId,
          dueDate,
          /*
           * The note says WHAT, because "follow up" tells whoever picks it up
           * nothing about why they are ringing — the same reasoning the
           * no-order callback note carries one line down. A handed-over one
           * also says by whom and what call it came out of, since its new owner
           * was not on the phone.
           */
          note: handedOver
            ? `${what} — handed over by ${ctx.user.name} from a call with ${customer.name}${
                input.callReason ? ` about ${CALL_REASON_LABEL[input.callReason] ?? input.callReason}` : ""
              }`
            : what,
          type: reminderTypeFor(g.actions),
          systemGenerated: true,
          createdById: ctx.user.id,
          updatedById: ctx.user.id,
        });
        produced.push("reminder");
        /*
         * The call row names ONE reminder and a call can legitimately owe two
         * things on two different days — a payment promised for Friday and a
         * quotation to send tomorrow. The column keeps whichever the call
         * produced first, exactly as before; both rows are on the reminders
         * list, which is where either of them actually gets worked.
         * Overwriting would silently repoint the promise at the errand. The
         * caller's own group is always first, so a call that has one keeps
         * pointing at the reminder it always pointed at.
         */
        reminderId = reminderId ?? actionReminderId;

        if (handedOver) {
          const to = liveSeatUsers.get(g.assigneeId) ?? "Someone";
          for (const a of g.actions) {
            routingRecord.push({
              action: a,
              to,
              note: `${ROUTE_LABEL[g.routedTo]}, by ${shortDate(dueDate)}`,
            });
          }
          handedTo.push({
            userId: g.assigneeId,
            title: "A call has handed you something to do",
            body: `${ctx.user.name} took a call from ${customer.name}${
              input.callReason ? ` about ${CALL_REASON_LABEL[input.callReason] ?? input.callReason}` : ""
            }: ${what}, by ${shortDate(dueDate)}.`,
            kind: "info",
            href: `/crm/customers/${customer.id}`,
          });
        } else if (g.fellBack) {
          /* Said to the person saving, in the toast: an action that belonged to
             somebody else and stayed with them must not look as though it had
             been handed on. */
          warnings.push(`Part of that was for someone else, but ${g.fellBack}.`);
        }
      }
    }


    /* --------------------------------------------------------- complaint */
    if (input.outcome === "complaint") {
      const complaintText =
        input.complaintDescription?.trim() ||
        input.notes?.trim() ||
        "Reported on a call";

      // An existing open complaint in the same category is updated, not
      // duplicated — and the caller is told which happened.
      const [open] = await tx
        .select()
        .from(complaints)
        .where(
          and(
            eq(complaints.customerId, customer.id),
            eq(complaints.category, input.complaintCategory!),
            sql`${complaints.status} in ('open','in_progress','awaiting_customer')`,
          ),
        )
        .orderBy(desc(complaints.createdAt))
        .limit(1);

      if (open) {
        complaintId = open.id;
        complaintUpdated = true;
        await tx.insert(complaintStatusHistory).values({
          id: id("csh"),
          complaintId,
          fromStatus: open.status,
          toStatus: open.status,
          changedById: ctx.user.id,
          note: `Raised again on a call: ${complaintText}`,
        });
        // Asking for a credit note is new information about a complaint we
        // already knew about, so it lands on the existing row rather than
        // being lost with the duplicate. An existing request is never
        // withdrawn here — that is the resolver's decision, not this call's.
        if (input.complaintRequestCn && !open.requestCn) {
          await tx
            .update(complaints)
            .set({
              requestCn: true,
              billId: input.complaintBillId ?? null,
              goodsDescription:
                input.complaintGoodsDescription?.trim() || null,
              updatedById: ctx.user.id,
            })
            .where(eq(complaints.id, complaintId));
        }
        produced.push("complaint-updated");
      } else {
        complaintId = id("cmp");
        /* The priority a telecaller is told — and the severity it sets — is
           PR #358's (`complaint-vocabulary`), which gives `severity` a
           `critical` member of its own and recomputes the SLA from when the
           complaint was raised. Until that lands this stays the configured
           default, exactly as it always was. */
        const severity = config["complaints.defaultSeverity"];
        const slaHours = config["complaints.slaHours"][severity];
        /*
         * AND WHAT THEY ARE ASKING FOR IS WHAT ROUTES IT.
         *
         * `assigned_to` has defaulted to "Operations" on every complaint ever
         * raised, which is not a routing decision but the absence of one. A
         * replacement is the godown's, a credit note accounts', a technical
         * visit technical — so the desk is DERIVED from the action rather than
         * asked as a second question the telecaller cannot answer. Where no
         * action was given the old default stands, so nothing that does not ask
         * changes behaviour.
         */
        const desk = deskForAction(outcomeDetail.requiredAction);
        await tx.insert(complaints).values({
          id: complaintId,
          customerId: customer.id,
          loggedByUserId: ctx.user.id,
          callId: interactionId,
          category: input.complaintCategory!,
          description: complaintText,
          severity,
          requiredAction: outcomeDetail.requiredAction ?? null,
          ...(desk ? { assignedTo: desk } : {}),
          slaDueAt: new Date(now.getTime() + slaHours * 3_600_000),
          mobileNumber: customer.phone,
          requestCn: input.complaintRequestCn,
          billId: input.complaintRequestCn
            ? (input.complaintBillId ?? null)
            : null,
          goodsDescription: input.complaintRequestCn
            ? input.complaintGoodsDescription?.trim() || null
            : null,
          cnAmount:
            input.complaintRequestCn && input.complaintCnAmount
              ? Math.round(input.complaintCnAmount * 100)
              : null,
          // Requested is where every request starts and, until something
          // outside the CRM moves it, where it stays.
          cnStatus: input.complaintRequestCn ? "requested" : null,
          createdById: ctx.user.id,
          updatedById: ctx.user.id,
        });
        await tx.insert(complaintStatusHistory).values({
          id: id("csh"),
          complaintId,
          fromStatus: null,
          toStatus: "open",
          changedById: ctx.user.id,
          note: `Logged on a call by ${ctx.user.name}`,
        });
        produced.push("complaint");
      }
    }

    /* ------------------------------------------------- the interaction row */
    await tx.insert(calls).values({
      id: interactionId,
      customerId: customer.id,
      userId: ctx.user.id,
      direction: input.interactionType === "inbound_call" ? "inbound" : "outbound",
      interactionType: input.interactionType,
      outcome: input.outcome ?? null,
      startedAt: now,
      orderDate: isOrderReceived ? input.orderDate! : null,
      durationSeconds: input.durationSeconds ?? null,
      notes: input.notes?.trim() || null,
      quickNoteIds: input.quickNoteIds,
      callerRole: input.callerRole ?? null,
      callerName: input.callerName?.trim() || null,
      callReason: input.callReason ?? null,
      /*
       * An empty object and null are different answers: null is a reason that
       * asks nothing (Place an Order, Follow-up on Previous Discussion), and
       * `{}` would read as a reason that asked and got nothing back.
       */
      reasonDetail: Object.keys(reasonDetail).length ? reasonDetail : null,
      outcomeDetail: Object.keys(outcomeDetail).length ? outcomeDetail : null,
      /* Yes where a record was written, No where somebody was asked and said
         so, null where nobody was — and null stays the answer for every call
         that predates the column. */
      opportunityAnswer: input.opportunity ? "yes" : input.opportunityAnswer === "no" ? "no" : null,
      contextSnapshot:
        contextSnapshot || routingRecord.length
          ? ({
              ...(contextSnapshot ?? {}),
              takenAt: contextSnapshot?.takenAt ?? now.toISOString(),
              ...(routingRecord.length ? { routing: routingRecord } : {}),
            } as Record<string, unknown>)
          : null,
      callAttempt,
      nextActions,
      nextActionDate: input.nextActionDate ?? null,
      sourceModule: input.sourceModule,
      queuePosition: input.queuePosition ?? null,
      orderId,
      reminderId,
      complaintId,
      idempotencyKey: input.idempotencyKey,
      createdById: ctx.user.id,
      updatedById: ctx.user.id,
    });

    /* -------------------------------------------- the opportunity it found
     *
     * Written BEFORE the timeline block below, because that block names this
     * row as its source and a timeline entry pointing at a record that is not
     * there yet is the whole thing `sourceRecordId` exists to prevent.
     *
     * Deliberately NOT a lead: a lead here is an account that has never
     * ordered, and about thirty readers of `customers.kind` are built on
     * exactly that — so an opportunity spotted on a call with a customer of
     * four years cannot be one without making every one of them wrong.
     */
    let opportunityId: string | null = null;
    if (input.opportunity) {
      opportunityId = id("opp");
      /*
       * WHO WORKS IT: the person whose book the account is in — the one
       * definition of that, `assignedUserId` — falling back to whoever took the
       * call. Not a lead and not a new owner concept: it is the same seat every
       * list and every target already reads, so the opportunity lands on the
       * list of the person who will actually be asked about the account.
       */
      const opportunityOwner = liveSeat(assignedUserId(customer)) ?? ctx.user.id;
      await tx.insert(callOpportunities).values({
        id: opportunityId,
        customerId: customer.id,
        callId: interactionId,
        userId: ctx.user.id,
        assignedUserId: opportunityOwner,
        status: "open",
        product: input.opportunity.product.trim(),
        estimatedQuantity: input.opportunity.estimatedQuantity?.trim() || null,
        /*
         * Rupees in, paise stored — money is paise everywhere here. Null and
         * zero are different answers: null is nobody having put a figure on
         * it, and zero would read as an opportunity judged worthless.
         */
        estimatedValuePaise:
          input.opportunity.estimatedValueRupees === undefined
            ? null
            : Math.round(input.opportunity.estimatedValueRupees * 100),
        expectedOrderDate: input.opportunity.expectedOrderDate || null,
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      });
      produced.push("opportunity");
      {
        const rang = `${customer.name} rang${
          input.callReason ? ` about ${CALL_REASON_LABEL[input.callReason] ?? input.callReason}` : ""
        } and may buy ${input.opportunity.product.trim()}.`;
        opportunityNote = {
          owner:
            opportunityOwner !== ctx.user.id
              ? {
                  userId: opportunityOwner,
                  title: "A call turned up an opportunity on your account",
                  body: `${rang} It is on your Opportunities list.`,
                  kind: "info",
                  href: "/crm/opportunities",
                }
              : null,
          message: { title: "A call turned up an opportunity", body: rang, kind: "info", href: "/crm/opportunities" },
        };
      }
    }

    /* ------------------------------------------ what the assistant read
     *
     * Only the caller's own reading, and only one not already spent on another
     * call — a draft id replayed from a stale tab must not relabel a call it
     * never described.
     */
    if (input.aiDraftId) {
      await tx
        .update(callAiDrafts)
        .set({
          callId: interactionId,
          savedOutcome: input.outcome ?? (input.interactionType === "order_received" ? "order_taken" : null),
          savedDetail: {
            outcomeDetail,
            followUpDate: input.followUpDate ?? null,
            noOrderNextCallDate: input.noOrderNextCallDate ?? null,
            paymentPromiseDate: input.paymentPromiseDate ?? null,
            /* Added with the assistant's Next Action. Older drafts simply do
               not carry the two keys; nothing reads them as required. */
            nextActions,
            nextActionDate: input.nextActionDate ?? null,
            products: Object.keys(input.productQuantities ?? {}),
            opportunity: input.opportunity ?? null,
          },
          savedAt: new Date(),
        })
        .where(
          and(
            eq(callAiDrafts.id, input.aiDraftId),
            eq(callAiDrafts.userId, ctx.user.id),
            sql`${callAiDrafts.callId} is null`,
          ),
        );
    }

    /* ------------------------------------- the promises this call settles */
    /*
     * A reminder is closed by the evidence that it was kept, and this is the
     * commonest piece of evidence there is — see
     * `lib/engines/reminder-closure.ts` for the rule and why the manual
     * button was not good enough.
     *
     * In THIS transaction, for the same reason the timeline entry below is:
     * a promise closed by a call that rolled back is a promise nobody is
     * chasing and a conversation that never happened.
     *
     * `no_answer` closes nothing. The customer still owes us the
     * conversation, and a list that can be emptied by dialling and hanging up
     * is the button we just took away wearing a different hat.
     *
     * `reminderId` is excluded because the branches above may have just
     * written tomorrow's promise from this very call, and an event must never
     * close the thing it created.
     *
     * AND AN ORDER RECEIVED IS NOT A CALL, which this file's own enum says in
     * as many words: it arrived by WhatsApp or the ERP with nobody speaking to
     * anybody. "He said he will ring me at three" is not answered by a
     * WhatsApp order landing, and treating it as one would close promises on
     * conversations that never happened — the exact failure the manual button
     * produced. The order itself still closes what an order settles, below.
     */
    if (!isOrderReceived) {
      remindersClosed = await closeRemindersOnEvidence(tx, {
        customerId: customer.id,
        event: {
          kind: "call",
          on: day,
          answered: input.outcome !== "no_answer",
        },
        sourceId: interactionId,
        actorId: ctx.user.id,
        exclude: [reminderId],
      });
    }

    /*
     * AND AN ORDER CLOSES THE PROMISE TO CONFIRM ONE, whatever day it was due.
     *
     * Separate from the call above rather than folded into it: the call rule
     * needs the reminder to be DUE, and this one deliberately does not. An
     * order confirmation promised for Friday is met by the order arriving on
     * Tuesday, and holding it open until Friday would put a call on somebody's
     * list about an order already on the book.
     */
    if (orderId ?? activityId) {
      remindersClosed += await closeRemindersOnEvidence(tx, {
        customerId: customer.id,
        event: { kind: "order", on: day },
        sourceId: (orderId ?? activityId)!,
        actorId: ctx.user.id,
        exclude: [reminderId],
      });
    }

    /* ------------------------------------------------- the shared timeline */
    /*
     * §1.1 — the stream both apps write. In THIS transaction, because a
     * timeline entry for a call that rolled back is a call that never
     * happened, on a screen somebody standing in the shop believes.
     *
     * The order gets its own entry rather than being folded into the call's
     * sentence: a salesman scanning a customer wants "they ordered" to be its
     * own line, and the order is a different source row with a different life.
     * No value is quoted, because the CRM holds no rates and every one of
     * these orders is worth a confident zero.
     */
    await writeTimelineEvents(tx, [
      {
        customerId: customer.id,
        eventType: CRM_EVENT.call,
        sourceApp: "crm",
        sourceRecordId: interactionId,
        occurredAt: now,
        actorUserId: ctx.user.id,
        summary: callTimelineSummary({
          interactionType: input.interactionType,
          outcome: input.outcome ?? null,
          notes: input.notes ?? null,
        }),
      },
      ...(opportunityId && input.opportunity
        ? [
            {
              customerId: customer.id,
              eventType: CRM_EVENT.opportunity,
              sourceApp: "crm" as const,
              sourceRecordId: opportunityId,
              occurredAt: now,
              actorUserId: ctx.user.id,
              /*
               * `call_opportunities` has no screen of its own to be worked on
               * yet. This is what stops it being a record nobody can see — the
               * opportunity lands on the customer record, where the next
               * person to read the account finds it.
               */
              summary: opportunitySummary(input.opportunity),
            },
          ]
        : []),
      ...(orderId
        ? [
            {
              customerId: customer.id,
              eventType: CRM_EVENT.order,
              sourceApp: "crm" as const,
              sourceRecordId: orderId,
              // The date the order was PLACED, which for an order logged on
              // Monday for Friday's WhatsApp is not today.
              occurredAt: orderedAtTs ?? now,
              actorUserId: ctx.user.id,
              summary: hubLive ? `Order taken by ${ctx.user.name} - waiting for Accounts to approve it` : `Order taken by ${ctx.user.name} — awaiting approval by accounts`,
            },
          ]
        : []),
    ]);

    /* ------------------------------------------------------ product lines */
    for (const l of lines) {
      const rate = lineRates[l.productId] ?? null;
      const bp = discounts[l.productId] ?? null;
      await tx.insert(interactionProductLines).values({
        id: id("ipl"),
        interactionId,
        productId: l.productId,
        quantity: l.quantity,
        /* Null and not zero where no list resolved — which reads on a screen
           as "no list rate" rather than as a can worth nothing. */
        listRateExGstPaise: rate?.rateExGstPaise ?? null,
        discountBp: bp,
        /*
         * Who ALLOWED it, and only where somebody had to. A discount inside
         * what an associate may give on their own needed nobody's permission,
         * so naming a person there would invent an approval that never
         * happened; above it, the caller is the person whose authority it was.
         */
        discountAuthorisedById:
          bp != null && bp > ceilings.associateMaxBp ? ctx.user.id : null,
      });
    }

    /*
     * THE ORDER HUB: with the ERP taking the orders, an order taken on a call
     * is a TO number in the ERP's Order Hub until the back office and the
     * Production Head have both checked it. This `orders` row stays the
     * customer's order (the Call Log already reads it as "ordered"); the hub
     * keeps it out of Accounts' queue until it has its order number, and then
     * adopts it, so it is counted once.
     */
    if (orderId && lines.length && hubLive) {
      const { createIntake } = await import("../erp/order-hub");
      const made = await createIntake(
        ctx.user.id,
        {
          origin: "crm",
          originOrderId: orderId,
          orderSource: "TeleCRM",
          orderDate: isOrderReceived ? input.orderDate! : day,
          godownId: null,
          billingId: billingCustomer.id,
          deliveryId: deliveryCustomerId ?? billingCustomer.id,
          remark: input.notes?.trim() || null,
          takenById: ctx.user.id,
          lines: lines.map((l) => ({
            skuId: l.productId,
            qtyCans: l.quantity,
            ratePaise: lineRates[l.productId]?.rateExGstPaise ?? null,
            discountBp: discounts[l.productId] ?? null,
            listRatePaise: lineRates[l.productId]?.rateExGstPaise ?? null,
            discountAuthorisedById: (discounts[l.productId] ?? 0) > ceilings.associateMaxBp ? ctx.user.id : null,
          })),
        },
        tx as never,
        /* Inside the call's transaction a duplicate never stops the save: what
           the telecaller answered is carried, and an unanswered one (an older
           page, or a TO punched since the check) is marked possible. */
        { duplicate: input.duplicateDecision ?? null, onDuplicate: "flag" },
      );
      toNumber = made.toNo;
      toIntakeId = made.id;
      await tx.update(orders).set({ orderNo: `TO-${made.toNo}` }).where(eq(orders.id, orderId));
    }

    /* ---------------------------------------------- customer date rollups */
    const set: Partial<typeof customers.$inferInsert> = { updatedAt: now };
    let converted = false;
    if (updatesLastCall) set.lastCallDate = day;
    if (updatesLastContact) set.lastContactDate = day;

    /*
     * "DO NOT CALL US AGAIN" IS A STANDING INSTRUCTION, not an outcome.
     *
     * `do_not_contact` outranks every reason the queue can produce — including
     * a reminder, which outranks everything else — so this is the single most
     * consequential thing a telecaller can write from this panel, and it is the
     * one the customer asked for in as many words. It is written here rather
     * than left to somebody to set afterwards precisely because "somebody will
     * do it later" is how a customer who asked to be left alone gets rung again
     * next Tuesday.
     *
     * It is set and never CLEARED: the other two answers are this call's
     * verdict, and a customer who asked to be left alone last year did not
     * change their mind by being marked "possible later" today. Lifting it is a
     * deliberate act on the customer record, where somebody can see what they
     * are undoing.
     */
    const askedNotToBeCalled =
      outcomeDetail.futureOpportunity === NEVER_CALL_AGAIN;
    if (askedNotToBeCalled && !customer.doNotContact) {
      /* Nobody rings or messages them from this moment, and it stays a REQUEST
         until the caller's manager approves it. An admin's own is decided. */
      set.doNotContact = true;
      if (!(await isPlatformAdmin(ctx.user))) {
        set.dncRequested = true;
        set.dncRequestedById = ctx.user.id;
        set.dncRequestedAt = now;
        dncAsked = true;
      }
      produced.push("do-not-contact");
    }

    if (orderId) {
      // The user-entered order date is the order date. And a backdated order
      // must never drag the last-order date backwards.
      //
      // Set on CAPTURE, not on approval: this is the signal that stops the
      // calling queue chasing them, and nobody should ring a customer
      // tomorrow asking for an order they placed today, whatever accounts
      // decide afterwards. If the order is declined, `recomputeLastOrder`
      // pulls it back to the last one that actually counted.
      const orderedOn = isOrderReceived ? input.orderDate! : day;
      if (!customer.lastOrderDate || orderedOn > customer.lastOrderDate) {
        set.lastOrderDate = orderedOn;
      }

      // A lead becomes a customer on its first INVOICED order. The order just
      // written has no bill, so this only converts a lead that already has the
      // invoices the rule wants (`meetsConversionRule`, the one count every door
      // shares); otherwise it converts when its first bill lands.
      //
      // The person who found them becomes the sales account manager. Back
      // office is deliberately left unassigned: who handles the dispatch and
      // billing is a decision, not something to guess at.
      if (customer.kind === "lead" && (await meetsConversionRule(tx, customer.id))) {
        /*
         * Through `lead-conversion-service`, which is the ONE definition of
         * what happens when a lead orders. MBOS converts on its own order path
         * too, and two copies of this would drift within a release — the half
         * that drifts being whichever nobody is watching.
         *
         * Spread into the update this function is already building rather than
         * issued as a second statement: twenty other fields are going in the
         * same write.
         */
        Object.assign(set, conversionColumns(customer, orderedOn));
        converted = true;
      }
    }
    await tx.update(customers).set(set).where(eq(customers.id, customer.id));

    // Converting a lead changes who the record answers to and what every
    // screen shows for it. That is worth its own audit line rather than
    // hiding inside the interaction's.
    if (converted) {
      produced.push("converted-to-customer");
      /* The audit line AND the timeline entry, both from the shared service —
         a conversion the customer record cannot show is one nobody reading
         their history would ever know happened. */
      await recordConversion(
        tx,
        customer,
        ctx.user.id,
        set.salesAmId ?? null,
        "ordered on a call",
      );
    }

    /* ----------------------------------------------------- quick note use */
    if (input.quickNoteIds.length) {
      await tx
        .update(quickNotes)
        .set({ usageCount: sql`${quickNotes.usageCount} + 1` })
        .where(inArray(quickNotes.id, input.quickNoteIds));
    }

    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId: ctx.user.id,
      action: "interaction.save",
      entityType: "interaction",
      entityId: interactionId,
      afterState: {
        interactionType: input.interactionType,
        outcome: input.outcome ?? null,
        /* The one record that this order was added beside another. */
        ...(input.addFromOrderId ? { addedFromOrderId: input.addFromOrderId } : {}),
        /* The two answers with consequences beyond this call: a standing
           instruction that silences every future one, and the coded reason a
           report is going to be built on. Both belong in the audit row rather
           than only on the call, because "who marked this customer do-not-
           contact, and when" is asked about the customer, not the call. */
        ...(askedNotToBeCalled ? { doNotContact: true } : {}),
        ...(Object.keys(outcomeDetail).length ? { outcomeDetail } : {}),
        produced,
        // Promises this call closed. The reminders themselves point back at
        // this interaction; this is the same fact from the other end, so
        // "which promises did that call settle" is answerable without a join.
        remindersClosed,
      } as never,
    });
  });

  try {
    await write;
  } catch (e) {
    if (e instanceof AddAnotherRefused) return err(e.message, "conflict");
    throw e;
  }

  if (dncAsked) {
    try {
      await notifyEvent("customers.do_not_contact.requested", {
        message: {
          title: "Do not contact requested",
          body: `${ctx.user.name} recorded that ${customer.name} asked never to be called again. Calls are stopped until you decide.`,
          kind: "warn",
          href: "/crm/status-requests",
        },
        to: { managers: await approverIds(ctx.user.id) },
        actorId: ctx.user.id,
      });
    } catch (e) {
      console.error("do not contact: notification failed", e);
    }
  }

  /* ------------------------------------- telling the people it was handed to
   *
   * After the commit and never inside it: the call and the reminders are in the
   * ledger, and a bell that could not be written must not undo any of them.
   * Nobody is told who took the call themselves — the slots only ever hold
   * somebody else.
   */
  if (handedTo.length) {
    try {
      await notifyEvent("customers.call.handed_on", {
        message: {
          title: "A call handed something on",
          body: `${ctx.user.name} took a call from ${customer.name} and handed part of what it owes to somebody else.`,
          kind: "info",
          href: `/crm/customers/${customer.id}`,
        },
        to: { assignees: handedTo },
        actorId: ctx.user.id,
      });
    } catch {
      /* The reminder is on their list either way. */
    }
  }
  if (opportunityNote) {
    try {
      await notifyEvent("customers.call.opportunity", {
        message: opportunityNote.message,
        to: { accountOwner: opportunityNote.owner },
        actorId: ctx.user.id,
      });
    } catch {
      /* The opportunity is on the list either way. */
    }
  }

  /* --------------------------------------------- post-commit recomputation */

  if (orderId) {
    // Re-evaluates THIS customer's inactivity too, from the date it writes.
    await recomputeBuyingCycle(customer.id);
  }

  // A payment promise on either leg is a collections attempt by call. Stage 1
  // is WhatsApp-only, so record the interaction but refuse the attempt and say
  // so — silently breaking the stage rule would be worse than the warning.
  if (input.outcome === "payment_promised") {
    const [state] = await db
      .select()
      .from(followUpStates)
      .where(eq(followUpStates.customerId, customer.id));

    // isAttemptAllowed returns a verdict object, not a boolean — negating the
    // object itself would silently allow every stage-1 call through.
    const verdict = state
      ? isAttemptAllowed(state.stage as 1 | 2 | 3, "call")
      : { allowed: true as const };

    if (state && !verdict.allowed) {
      warnings.push(
        `${customer.name} is at stage ${state.stage}, which is WhatsApp-only - the call was logged, but not counted as a collections attempt.`,
      );
    } else if (state) {
      await db.insert(followUpAttempts).values({
        id: id("fua"),
        customerId: customer.id,
        stage: state.stage,
        channel: "call",
        attemptedAt: now,
        userId: ctx.user.id,
        outcome: "promised",
        promisedDate: input.paymentPromiseDate ?? null,
        reminderId,
        idempotencyKey: `${input.idempotencyKey}:fua`,
      });
      await db
        .update(followUpStates)
        .set({ lastChannel: "call", lastFollowUpAt: now, updatedAt: now })
        .where(eq(followUpStates.customerId, customer.id));
      await recomputeFollowUpState(customer.id);
    }
  }

  if (orderId) await recomputeOutstanding(customer.id);
  if (toNumber != null) {
    const { tellNewIntake } = await import("../erp/order-hub");
    await tellNewIntake(toNumber).catch(() => undefined);
  }
  if (sameOrderToNo != null && input.sameOrderAs) {
    const { tellSameOrder } = await import("../erp/order-hub");
    await tellSameOrder(input.sameOrderAs, ctx.user.id).catch(() => undefined);
  }

  /* ------------------------------------------------ what happens next
   *
   * AFTER every recompute above, never before. The call that was just logged
   * is what moves the cycle, the last-contact date, the follow-up stage and
   * the cooldown — read a moment earlier and this would describe the world as
   * it stood before the call, which is the one answer that is certainly wrong.
   *
   * Failing to work it out must not fail the save. The call is in the ledger;
   * the sentence is a courtesy on top of it.
   */
  let step: NextStep | null = null;
  try {
    step = await nextStepForCustomer(customer.id);
    if (step) {
      await db
        .update(calls)
        .set({
          nextStepKind: step.kind,
          nextStepDate: step.date,
          nextStepReason: step.reasonKind,
          nextStepHeadline: step.headline,
          nextStepDetail: step.detail,
          nextStepHeldToday: step.heldToday,
        })
        .where(eq(calls.id, interactionId));
    }
  } catch {
    step = null;
  }

  return ok(
    {
      interactionId,
      produced,
      duplicate: false,
      orderId,
      reminderId,
      complaintId,
      complaintUpdated,
      remindersClosed,
      nextStep: step,
      takenTo: toNumber != null && toIntakeId ? await takenToFor(toNumber, toIntakeId, ctx.user.name).catch(() => null) : null,
    },
    /*
     * SAID OUT LOUD, because a promise disappearing off a list without a word
     * is indistinguishable from one that was lost. The telecaller closed it by
     * making the call, which is the whole point, and being told so is what
     * teaches them the list keeps itself.
     */
    toNumber != null
      ? `Order taken: TO-${toNumber}. Accounts approve it; approving gives it its order number`
      : sameOrderToNo != null
      ? `Call saved. It is the same order as TO-${sameOrderToNo}, so no new order was made`
      : complaintUpdated
      ? "Added to the open complaint"
      : remindersClosed
        ? `Interaction saved - ${remindersClosed} reminder${remindersClosed === 1 ? "" : "s"} closed`
        : "Interaction saved",
    warnings,
  );
}

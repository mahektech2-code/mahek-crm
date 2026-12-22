/**
 * §28 — no lead moves forward only because somebody pressed a button.
 *
 * This is the whole of that rule, in one pure function, and it is the reason
 * the rest of the funnel can be trusted. Every stage has conditions; this
 * answers whether they are met and, where they are not, WHICH ONES — because a
 * refusal that does not say what is missing teaches a salesman to press the
 * button again rather than to do the work.
 *
 * THREE CALLERS, ONE ANSWER. The handset draws the next rung disabled with the
 * missing list underneath it; the server action refuses on the same function
 * before it writes; the console shows a manager what a lead is stuck behind. A
 * second copy of these conditions typed into a screen would drift inside one
 * release, and the half that drifts is the half a salesman is reading.
 *
 * It performs no I/O and reads no clock, so the handset compiles it and answers
 * offline — which it must, because the salesman deciding whether he can request
 * a sample is standing in a shop with no signal.
 */

import type { LeadSalesType, LeadStage } from "../lead-labels";
import { isParked, isTerminal, ladderFor, nextStage } from "./lead-ladder";

/* ------------------------------------------------------------- conditions */

/**
 * One thing that has to be true, and the sentence a salesman reads when it is
 * not.
 *
 * `says` is written as an instruction rather than a complaint — "Get their GST
 * number" rather than "GST missing" — because it is displayed as a list of what
 * to go and do, and a list of faults reads as an accusation about work already
 * done.
 */
export type Condition = {
  id: string;
  says: string;
  /** Which of §11's five groups it belongs to. Absent on customer conditions. */
  group?: "legal" | "capability" | "commercial" | "territory" | "commitment";
  /** Asked and editable, but never blocks the rung it belongs to when blank. */
  optional?: boolean;
};

/**
 * §6 — the seven answers a Suspect owes before it may be a Prospect.
 *
 * These are columns rather than checklist ticks, so the gate reads real values.
 * "Decision maker, if known" in the specification is deliberately NOT here: the
 * word "if" makes it an invitation, and a gate that refuses on an optional
 * field is a gate nobody can pass.
 *
 * There is no "what could they be worth in rupees" condition. The monthly
 * requirement in litres is the one monthly figure asked of a lead; the rupee
 * estimate (`lead_estimated_potential_paise`) is still stored and shown, but
 * nothing here refuses a Prospect for want of it.
 */
export const PROSPECT_CONDITIONS: readonly Condition[] = [
  { id: "customer_type", says: "Say what kind of business this is" },
  { id: "monthly_litres", says: "How many litres a month do they use?" },
  { id: "competitor", says: "Which brand are they using now?" },
  { id: "required_product", says: "Which of our products do they need?" },
  { id: "gstin", says: "What is their GST number?" },
  { id: "contact_person", says: "Who should we ask for when we call?", optional: true },
  { id: "next_action", says: "What happens next, and when?" },
  { id: "prospect_reason", says: "Say why this lead is worth following up", optional: true },
] as const;

/**
 * §5 — THE EIGHT a shop answers before anybody may send it a sample.
 *
 * These are the conditions that make a trial mean something: a sample given to
 * somebody whose application we do not understand cannot be reviewed, because
 * nobody knows what a good result would look like.
 *
 * ---------------------------------------------------------------------------
 * IT WAS TWELVE, AND FOUR WERE REMOVED ON THE SPECIFICATION'S OWN INSTRUCTION.
 *
 * `monthly_requirement`, `monthly_potential`, `required_product` and
 * `competitor_identified` are gone from this list. They are not unimportant —
 * they are SECTION 4 CONVERSION FIELDS, asked and answered at Suspect →
 * Prospect, and `PROSPECT_CONDITIONS` above still refuses that move without
 * them. The specification excludes them here in as many words, and the
 * principle it excludes them under is its first one: a fact captured once by
 * whoever was in the shop is never re-asked of the customer by another role.
 * Checking them again at Qualification is the checklist asking the salesman to
 * re-certify work a gate has already refused to let him skip.
 *
 * WHAT THIS COSTS IS REAL AND IS WORTH NAMING. A lead can now reach Sample /
 * Trial with a monthly requirement that was true in March and is stale in
 * September, because nothing on this rung looks at it again. That is the trade
 * the specification makes deliberately: the alternative is a gate that blocks a
 * sample over a field the lead could not have got this far without, which
 * teaches people that the checklist is furniture. The staleness is a question
 * for the verification call, which re-asks exactly these four of the CUSTOMER
 * and records the answer beside the salesman's rather than over it.
 *
 * Removing rather than reinterpreting: a stored tick against one of the four
 * stays in `lead_qualification` and is simply never read. Nothing is rewritten,
 * so a lead somebody qualified last week does not change what it means.
 *
 * `buyer_confirmed` is the eighth and it is CONDITIONAL — see its satisfier.
 */
/*
 * ---------------------------------------------------------------------------
 * THE EIGHT QUESTIONS, AS MAHEK FINALISED THEM — a Salesman collects, the
 * responsible Sales Manager validates the GST number and reviews.
 *
 * The earlier eight were ticks for four of them (price, delivery, willingness,
 * next step), which proved a conversation was claimed and nothing about what
 * was said. These eight each read a stored ANSWER, so a tick beside an empty
 * field cannot happen and a reviewer reads what was actually agreed.
 *
 *   gst_verified          the GSTIN, AND the Sales Manager's validation of it
 *   application_understood  what they will use it on — and nothing more
 *   trial_plan            product, pack, quantity, who tests it, for how long
 *   people_identified     decision maker, buyer, payer (or "the same person")
 *   price_and_credit      price or range discussed, credit days, how they took it
 *   delivery_workable     where, the lead time quoted, and whether it suits them
 *   willing_to_test       still yes, asked AFTER price, credit and delivery
 *   next_step_dated       what happens if the trial goes well, and by when
 *
 * Monthly litres, competitor, required product and contact person are NOT here:
 * they are Prospect answers, still mandatory there, and the freshness check on
 * the Sample/Trial gate (`figures_fresh`) still confirms them.
 *
 * `gst_verified` and `application_understood` keep their ids, and the columns
 * behind them (`gstin`, `gst_verified`, `lead_application`, `lead_credit_days_
 * wanted`, `lead_buyer`, `lead_decision_maker`) are unchanged. The answers
 * that had no column live in the existing `lead_qualification` jsonb under the
 * keys in `QUALIFICATION_ANSWER_KEYS`. An old tick stored against a retired id
 * stays where it is and is simply never read.
 * ---------------------------------------------------------------------------
 */
/*
 * THE SEVEN QUESTIONS (Nov 2026) — these replace the eight above on the
 * Qualification page. They are SEPARATE from the fourteen the Sales Manager
 * verifies before Qualification opens: GST, the decision maker and the buyer are
 * asked there and are not asked again here.
 *
 *   product_wanted        the product chosen at Prospect, shown and not re-asked,
 *                         with room for another
 *   price_discussed       what price was discussed, and how they took it
 *   credit_days           the credit days agreed
 *   application_understood  what they will use it on
 *   delivery_workable     OPTIONAL — where, how long, and does that suit them
 *   trial_plan            OPTIONAL — product and pack, quantity, who tests, how long
 *   next_step_dated       the follow-up: a date and a note
 *
 * An `optional` question is drawn and saved like the rest but never holds the
 * Sample / Trial gate. The retired ids (`gst_verified`, `people_identified`,
 * `price_and_credit`, `willing_to_test`) are simply no longer read: the answers
 * stay where they were stored and nothing is rewritten.
 */
export const QUALIFICATION_CONDITIONS: readonly Condition[] = [
  { id: "product_wanted", says: "Confirm the product they want, and add another if they need one" },
  { id: "price_discussed", says: "Discuss the price, and note how they took it" },
  { id: "credit_days", says: "Agree the credit days" },
  { id: "application_understood", says: "Find out what they will use it on" },
  { id: "delivery_workable", says: "Say where we deliver, how long it takes and whether that suits them", optional: true },
  { id: "trial_plan", says: "Plan the trial: the product and pack, the quantity, who will test it and for how long", optional: true },
  { id: "next_step_dated", says: "Set the follow-up date and note" },
] as const;

/**
 * The answers Qualification keeps in `lead_qualification` (jsonb), by key. The
 * save action accepts exactly these plus the condition ids, so a key invented
 * by a stale screen is dropped rather than stored.
 */
export const QUALIFICATION_ANSWER_KEYS = [
  /* product_wanted — the product itself is a Prospect column; this is the rest */
  "other_products",
  /* trial_plan */
  "trial_product",
  "trial_pack",
  "trial_quantity",
  "trial_tester",
  "trial_duration",
  "trial_notes",
  /* people_identified — the decision maker is a Prospect column. The buyer's name
     is the web's `lead_buyer` column OR `buyer_name` here: the handset has no
     way to write that column, and the Salesman works on the handset. */
  "buyer_name",
  "buyer_same",
  "buyer_phone",
  "decision_maker_phone",
  "payer",
  "payer_same",
  "payer_phone",
  /* price_and_credit — credit days is a Prospect column */
  "price_range",
  "price_reaction",
  /* delivery_workable */
  "delivery_location",
  "delivery_lead_time",
  "delivery_suits",
  /* willing_to_test, next_step_dated */
  "willing_to_test",
  "next_step",
  "next_step_date",
] as const;

/** How the customer took the price. */
const PRICE_REACTIONS = ["accepted", "negotiating", "objecting"] as const;

/** The answers that are a stated yes or no, and nothing else. */
const YES_NO_ANSWERS: readonly string[] = ["buyer_same", "payer_same", "delivery_suits", "willing_to_test"];

/** The longest any free-text Qualification answer may be. */
const QUALIFICATION_ANSWER_MAX = 500;

/**
 * Whether one Qualification answer is something the gate can read, in words for
 * a person — or null where it is fine. An empty value is always fine: it is how
 * an answer is taken back. Shared by the server action that stores the answers
 * and the screens that draw the boxes, so a value a form can send is a value the
 * gate understands.
 */
export function qualificationAnswerFault(key: string, value: string): string | null {
  const v = value.trim();
  if (v === "") return null;
  if (v.length > QUALIFICATION_ANSWER_MAX) return "That answer is too long.";
  if (YES_NO_ANSWERS.includes(key) && v !== "yes" && v !== "no") return "Answer yes or no.";
  if (key === "price_reaction" && !(PRICE_REACTIONS as readonly string[]).includes(v)) {
    return "Say whether they accepted, are negotiating or are objecting.";
  }
  if (key === "next_step_date") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
    if (!m || !d || d.getUTCMonth() !== Number(m[2]) - 1) return "Give the date as year-month-day.";
  }
  return null;
}

/**
 * §11 — the thirty a distributor answers, in the specification's five groups.
 *
 * A shop is asked twelve; a distributor is asked thirty, because appointing one
 * is a commercial arrangement rather than a sale. Every one of these is a column
 * on `distributor_profiles` — the gate reads the row, not a checklist, so a
 * condition cannot be ticked without the answer that satisfies it.
 */
export const DISTRIBUTOR_CONDITIONS: readonly Condition[] = [
  /* business and legal */
  { id: "gst_verified", says: "Check their GST", group: "legal" },
  { id: "pan_verified", says: "Check their PAN", group: "legal" },
  { id: "address_verified", says: "Check the business address", group: "legal" },
  { id: "business_type", says: "Write down what kind of business it is", group: "legal" },
  { id: "years_in_business", says: "How many years have they been in business?", group: "legal" },
  { id: "decision_maker", says: "Who makes the decisions?", group: "legal" },

  /* distribution capability */
  { id: "dealer_network", says: "Do they have a dealer network?", group: "capability" },
  { id: "active_dealers", says: "How many dealers are really active?", group: "capability" },
  { id: "territory_covered", says: "What area do they cover?", group: "capability" },
  { id: "cities_covered", says: "Which cities and markets?", group: "capability" },
  { id: "sales_team", says: "How many people do they have selling?", group: "capability" },
  { id: "delivery_capability", says: "How do they deliver?", group: "capability" },
  { id: "warehouse", says: "Do they have a godown?", group: "capability" },
  { id: "storage_capacity", says: "How much can they hold, in litres?", group: "capability" },

  /* commercial capability */
  { id: "product_portfolio", says: "What do they carry now?", group: "commercial" },
  { id: "competitor_brands", says: "Which other brands do they sell?", group: "commercial" },
  { id: "monthly_potential", says: "What could they do in a month?", group: "commercial" },
  { id: "initial_order_potential", says: "What would the first order be?", group: "commercial" },
  { id: "investment_capacity", says: "How much money can they invest?", group: "commercial" },
  { id: "expected_monthly_purchase", says: "What will they buy each month?", group: "commercial" },
  { id: "credit_days_required", says: "How many credit days do they want?", group: "commercial" },
  { id: "credit_limit_required", says: "What credit limit do they want?", group: "commercial" },

  /* territory */
  { id: "proposed_territory", says: "Which area are they asking for?", group: "territory" },
  { id: "existing_checked", says: "Check if we already have a distributor there", group: "territory" },
  { id: "conflict_checked", says: "Check if that clashes with anyone", group: "territory" },
  { id: "exclusivity", says: "Do they want to be our only distributor there?", group: "territory" },

  /* commitment */
  { id: "initial_stock", says: "How much stock will they promise to buy?", group: "commitment" },
  { id: "monthly_commitment", says: "How much will they promise to buy each month?", group: "commitment" },
  { id: "dealer_development", says: "How will they add more dealers?", group: "commitment" },
  { id: "expected_start", says: "When would they start?", group: "commitment" },
] as const;

/* ------------------------------------------------------------------ input */

/**
 * Everything the gates read, and nothing they do not.
 *
 * Explicit rather than a `Customer` row, for the usual reason every engine here
 * takes an argument list: the handset has no `customers` table of that shape,
 * and a function that takes a database row cannot be called from a phone.
 */
export type LeadGateInput = {
  salesType: LeadSalesType | null | undefined;
  stage: LeadStage;

  /* §6 — the prospect answers */
  customerType?: string | null;
  monthlyLitres?: number | null;
  potentialPaise?: number | null;
  competitor?: string | null;
  requiredProductId?: string | null;
  contactPerson?: string | null;
  decisionMaker?: string | null;
  /**
   * §4.2 — who PLACES the order, where that is not who approves it. Null on
   * the ordinary shop where one man does both, which is why the condition
   * reading it accepts a confirmed decision maker instead.
   */
  buyer?: string | null;
  /**
   * §5.3 — TRUE where the four conversion figures are older than
   * `leads.figuresFreshDays` and nobody has said they still hold.
   *
   * A BOOLEAN the caller works out, not a date and a threshold and a clock
   * handed to an engine that is pure and means to stay that way. It is the same
   * shape as `prospectReasonRecorded` below, and for the same reason: the
   * engine answers "may this move", and whether sixty days have passed is a
   * question about the calendar rather than about the lead.
   *
   * `false` and `undefined` are the same answer here — not stale — because a
   * deployment with the check switched off, and one where somebody confirmed
   * the figures this morning, should both simply pass.
   */
  figuresStale?: boolean;
  /**
   * §5.3 — the sales manager's verdict on the qualification checklist.
   *
   * ONLY `verified` PASSES Sample/Trial. `incomplete`, `clarification`, null and
   * undefined all hold: a qualification nobody has reviewed is not reviewed.
   * (It used to be that undefined passed, so the book did not stop on the day
   * the gate shipped. That was a transition rule, not a business rule.)
   */
  qualificationReview?: "verified" | "incomplete" | "clarification" | null;
  /**
   * §11.6 — the BACK OFFICE's answer, not the salesman's tick. `gstin` above
   * is the number somebody wrote down; this is whether anybody checked it.
   */
  gstVerified?: boolean | null;
  /**
   * The Sales Manager looked at the GST number and REFUSED it: `gst_verified` is
   * false with a date and a name on it. Never-validated is the same `false` with
   * both empty, and the two are different facts — a refused number is a
   * correction the Salesman owes, so the lead is not ready for review until the
   * number changes, while a number nobody has looked at yet is exactly what the
   * review is for. Absent on the handset, which is never told: it reads as "not
   * refused", and the office's own verdict stands.
   */
  gstRefused?: boolean | null;
  creditDaysWanted?: number | null;
  application?: string | null;
  gstin?: string | null;

  /* §24 — the next action, which every active lead owes */
  nextAction?: string | null;
  nextActionDate?: string | null;
  nextActionOwnerId?: string | null;

  /* §9 §11 — the ticked conditions */
  qualification?: Record<string, boolean | string> | null;

  /* §4 — the suspect window */
  suspectVisitCount?: number;
  suspectDecidedAt?: Date | string | null;

  /* §5 — the reason recorded on the move to Prospect */
  prospectReasonRecorded?: boolean;

  /* §8 — the manager's verification */
  verifiedAt?: Date | string | null;

  /* §23 — a third-party shop has to say who invoices it */
  thirdParty?: boolean;
  distributorCount?: number;

  /* §15 §16 — the sample, where there is one */
  sample?: {
    state: string;
    trialOutcome: string;
    feedbackRecorded: boolean;
  } | null;

  /* §11 §12 — the distributor's application and its approvals */
  distributorProfile?: Record<string, unknown> | null;
  managementReviewApproved?: boolean;
  distributorApprovalApproved?: boolean;
  commercialTermsAgreed?: boolean;
  agreementOnFile?: boolean;

  /* §18–§22 — what the ledger says, read rather than re-derived */
  countingOrderCount?: number;
  deliveredOrderCount?: number;
  confirmedPaymentCount?: number;
  expectedOrderDate?: string | null;
  initialStockOrderPlaced?: boolean;
};

/** What a gate answers. `missing` is empty exactly when `open` is true. */
export type GateVerdict = {
  /** The rung being asked about. */
  to: LeadStage;
  open: boolean;
  missing: Condition[];
  /**
   * Why there is no answer rather than a negative one — a lead already at the
   * top of its ladder, or one on a terminal rung. The screen says this instead
   * of drawing a disabled button that could never be enabled.
   */
  noNextRung?: boolean;
};

/* --------------------------------------------------------------- helpers */

function has(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === "string") return v.trim().length > 0;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v === "boolean") return v;
  return true;
}

/** The trimmed text stored under a Qualification answer key, or "". */
function textOf(q: Record<string, boolean | string> | null | undefined, key: string): string {
  const v = q?.[key];
  return typeof v === "string" ? v.trim() : "";
}

/** A Qualification answer somebody actually wrote. */
function answered(q: Record<string, boolean | string> | null | undefined, key: string): boolean {
  return textOf(q, key).length > 0;
}

/** A stated yes, in words. Anything else — no, blank, a stray tick — is not one. */
function isYes(q: Record<string, boolean | string> | null | undefined, key: string): boolean {
  const v = q?.[key];
  return typeof v === "string" && v.trim().toLowerCase() === "yes";
}

function missingFrom(
  conditions: readonly Condition[],
  met: (c: Condition) => boolean,
): Condition[] {
  return conditions.filter((c) => !met(c));
}

/* ----------------------------------------- the short funnel: verified = Qualified */

/**
 * THE ONE LEAD FLOW: Suspect, Prospect, manager verification, Qualified, an
 * optional sample or negotiation, and the first approved order makes a
 * customer. Every lead follows it, one with no sales type included. A
 * distributor is the only exception: it needs an appointment to be approved.
 * Ask this function; never write the comparison out again.
 */
export function isShortFunnel(salesType: LeadSalesType | null | undefined): boolean {
  return salesType !== "distributor";
}

/**
 * The rungs a lead can only be standing on because it was already let past
 * verification. A lead that got here before this rule shipped is not sent back
 * for a verification it may have been given in another form.
 */
const PAST_VERIFICATION: readonly LeadStage[] = [
  "sample_trial",
  "sample_received",
  "sample_review",
  "negotiation",
  "first_order",
  "delivery",
  "payment",
  "second_order",
  "customer",
];

/** Asked on the way INTO every rung past Qualified, so no jump skips the manager. */
function unverified(i: LeadGateInput): Condition[] {
  if (has(i.verifiedAt) || PAST_VERIFICATION.includes(i.stage)) return [];
  /* Qualification itself is not in that list: before this rule a lead could be
     moved there unverified, and the manager check it is still owed must not be
     skipped. One the manager already reviewed under the old flow has had it. */
  if (i.stage === "qualification" && i.qualificationReview === "verified") return [];
  return [{ id: "manager_verified", says: "Your sales manager must check this customer first" }];
}

/* -------------------------------------------------------- the §24 rule */

/**
 * §24 — an active lead may not sit with nothing owed by anybody.
 *
 * Applied to every upward move rather than to one stage, which is what makes it
 * the standing rule the specification asks for rather than a field on a form.
 * Terminal rungs are exempt: there is nothing left to do about a lead that is
 * lost, and demanding a next action on one would be a box somebody types a full
 * stop into.
 */
const NEXT_ACTION_CONDITION: Condition = {
  id: "next_action",
  says: "Say what happens next, on which day, and who will do it",
};

function nextActionMet(i: LeadGateInput): boolean {
  return has(i.nextAction) && has(i.nextActionDate) && has(i.nextActionOwnerId);
}

/* --------------------------------------------------- per-stage conditions */

/**
 * What has to be true to ENTER a given rung.
 *
 * Keyed by destination, never by origin: the question a screen asks is "may
 * this go to Prospect", and answering it from where the lead happens to be
 * standing would give two different answers for one rung depending on the route
 * taken to it.
 */
function conditionsToEnter(to: LeadStage, i: LeadGateInput): Condition[] {
  const q = i.qualification;
  const p = (i.distributorProfile ?? {}) as Record<string, unknown>;
  const out: Condition[] = [];

  switch (to) {
    /* ------------------------------------------------------------ §5 §6 */
    case "prospect": {
      out.push(
        /* OPTIONAL conditions (who to ask for, why it is worth following up) are
           drawn and editable everywhere but never block a Prospect. */
        ...missingFrom(PROSPECT_CONDITIONS.filter((c) => !c.optional), (c) => {
          switch (c.id) {
            case "customer_type": return has(i.customerType);
            case "monthly_litres": return has(i.monthlyLitres);
            case "competitor": return has(i.competitor);
            case "required_product": return has(i.requiredProductId);
            case "gstin": return has(i.gstin);
            case "contact_person": return has(i.contactPerson);
            case "next_action": return nextActionMet(i);
            case "prospect_reason": return Boolean(i.prospectReasonRecorded);
            default: return true;
          }
        }),
      );
      return out;
    }

    /* --------------------------------------------------------------- §9 */
    case "qualification": {
      /* Entering qualification is entering the WORK of qualifying, so the
         twelve are not asked here — they are what it produces. What is asked is
         the manager's verification, because §7 makes that the first thing that
         happens to a prospect and the whole point is that it happens BEFORE the
         salesman goes any further. */
      if (!has(i.verifiedAt)) {
        out.push({
          id: "manager_verified",
          says: "Your sales manager must check this customer first",
        });
      }
      return out;
    }

    /* ---------------------------------------------------- §9 §10 the trial */
    case "sample_trial": {
      const isDistributorLadder = i.salesType === "distributor";
      const short = isShortFunnel(i.salesType);
      if (short) out.push(...unverified(i));
      if (!isDistributorLadder && !short) {
        out.push(
          ...missingFrom(QUALIFICATION_CONDITIONS.filter((c) => !c.optional), (c) => {
            switch (c.id) {
              case "product_wanted": return has(i.requiredProductId);
              case "price_discussed":
                return (
                  answered(q, "price_range") &&
                  (PRICE_REACTIONS as readonly string[]).includes(textOf(q, "price_reaction"))
                );
              case "credit_days": return has(i.creditDaysWanted);
              /* EVERY ONE OF THE EIGHT READS A STORED ANSWER. A ticked box beside
                 an empty field is exactly the state this engine exists to stop,
                 so the gate reads the value and there is no tick to satisfy it.

                 GST reads a column the Sales Manager writes: the number is the
                 Salesman's, the validation (`customers.gst_verified`, with who
                 and when) is the responsible Sales Manager's. The old tick is
                 not read at all — carrying it forward would import the
                 self-certification into the column that exists to end it. */
              case "gst_verified": return has(i.gstin) && i.gstVerified === true;
              case "application_understood": return has(i.application);
              case "trial_plan":
                return (
                  answered(q, "trial_product") &&
                  answered(q, "trial_pack") &&
                  answered(q, "trial_quantity") &&
                  answered(q, "trial_tester") &&
                  answered(q, "trial_duration")
                );
              /* THE SAME PERSON IS A REAL ANSWER. Where the decision maker also
                 places the order, or also pays, saying so once is the whole
                 answer — and being asked to type the name three times is how a
                 form gets three different spellings of one man. The Prospect
                 columns carry the decision maker and the buyer; the payer has
                 no column and lives with the other answers. */
              case "people_identified":
                return (
                  has(i.decisionMaker) &&
                  (has(i.buyer) || answered(q, "buyer_name") || isYes(q, "buyer_same")) &&
                  (answered(q, "payer") || isYes(q, "payer_same"))
                );
              case "price_and_credit":
                return (
                  answered(q, "price_range") &&
                  has(i.creditDaysWanted) &&
                  (PRICE_REACTIONS as readonly string[]).includes(textOf(q, "price_reaction"))
                );
              /* Yes AND no both answer "does the timing suit them". The
                 condition is that somebody asked; whether a "no" is acceptable
                 is the Sales Manager's judgement at review. */
              case "delivery_workable":
                return (
                  answered(q, "delivery_location") &&
                  answered(q, "delivery_lead_time") &&
                  ["yes", "no"].includes(textOf(q, "delivery_suits"))
                );
              /* ONLY A YES PASSES. A "no" is recorded and held: a shop that will
                 not test is a lead for the next-step conversation, not a sample. */
              case "willing_to_test": return isYes(q, "willing_to_test");
              case "next_step_dated":
                return answered(q, "next_step") && /^\d{4}-\d{2}-\d{2}$/.test(textOf(q, "next_step_date"));
              default: return false;
            }
          }),
        );
      }
      /*
       * §5.3 — THE FIGURES HAVE TO BE CURRENT, which is the other half of
       * cutting the checklist from twelve questions to eight.
       *
       * Those four — the monthly requirement, the potential, the product and
       * the competitor — are captured once at Suspect to Prospect and
       * deliberately not re-asked here. Mahek chose that AND asked for the gap
       * it leaves to be closed: a sample must not go out on a requirement that
       * was true in March. So nothing is re-asked and one thing is confirmed.
       *
       * It refuses the SAMPLE rather than the stage below it, because that is
       * where the cost is. A stale figure costs nothing while somebody is
       * still talking to the shop; it costs stock, a courier and a review
       * nobody can interpret the moment a can leaves the godown.
       */
      if (i.figuresStale) {
        out.push({
          id: "figures_fresh",
          says: "Check that the monthly need, how much they can buy, the product and the other brand are still correct",
        });
      }

      /*
       * THE MANAGER'S REVIEW IS MANDATORY, AND ONLY `verified` PASSES IT.
       *
       * This was §5.3's "the two negative verdicts hold, an unreviewed checklist
       * passes" — chosen so shipping the gate would not stop the whole book on
       * the day it landed. Mahek's answer is the opposite and it is permanent:
       * the Telecaller completes Qualification and a Sales Manager reads it
       * before anything leaves the godown, so a checklist nobody has reviewed
       * is one that has not been checked.
       *
       * Three states, three sentences, one rule. `incomplete` and
       * `clarification` still carry the manager's own instruction; no review at
       * all says the review is what is missing. A `verified` verdict that a
       * Telecaller's later edit took away (`reviewVoidPatch`) is a null here, so
       * it reads as no review — which is exactly what it now is.
       *
       * Leads already sitting at Qualification with no review are subject to it
       * too. Nothing is backfilled: the gate evaluates what is stored.
       */
      if (short) {
        /* No review on the short funnel: the verification above is the gate. */
      } else if (i.qualificationReview === "incomplete" || i.qualificationReview === "clarification") {
        out.push({
          id: "manager_review_open",
          says:
            i.qualificationReview === "incomplete"
              ? "Your sales manager marked this qualification incomplete, so answer the note to send it back for review"
              : "Your sales manager asked for a clarification, so answer it to send it back for review",
        });
      } else if (i.qualificationReview !== "verified") {
        out.push({
          id: "manager_review_pending",
          says: "Your sales manager must review and check this qualification",
        });
      }

      /* §23 — a shop we do not invoice has to say who does, before it is given
         anything. A sample sent to a counter nobody bills is stock nobody can
         account for.

         A THIRD-PARTY SALE IS ONE SOMEBODY ELSE INVOICES, WHICHEVER WAY IT WAS
         SAID. The customer's `third_party` mark is what a manager sets on an
         account; the lead's sales type is what the Telecaller chose on the desk.
         Reading only the mark left every desk-raised third-party lead exempt
         from the very question that ladder exists to ask. */
      if (
        (i.thirdParty || i.salesType === "third_party") &&
        !(i.distributorCount && i.distributorCount > 0)
      ) {
        out.push({
          id: "distributor_named",
          says: "Say which distributor bills this shop",
        });
      }
      return out;
    }

    /* --------------------------------------------------------------- §15 */
    case "sample_received": {
      if (isShortFunnel(i.salesType)) out.push(...unverified(i));
      if (i.sample?.state !== "dispatched" && i.sample?.state !== "received") {
        out.push({ id: "sample_dispatched", says: "The sample must be sent first" });
      }
      return out;
    }

    case "sample_review": {
      if (isShortFunnel(i.salesType)) out.push(...unverified(i));
      const s = i.sample?.state;
      if (s !== "received" && s !== "trial_done" && s !== "reviewed") {
        out.push({ id: "sample_delivered", says: "Check that they really got it" });
      }
      return out;
    }

    /* --------------------------------------------------------- §17 §9 §16 */
    case "negotiation": {
      /* Negotiation does not wait for a sample: it can come first, or alone. */
      if (isShortFunnel(i.salesType)) return unverified(i);
      /* The two halves used to disagree about what a MISSING sample meant: no
         sample pushed `sample_reviewed`, so it was never negotiable, while
         `sample_approved` fired only where a row existed. One condition rather
         than a contradictory pair — the trial is a rung on both ladders that
         reach here, so no sample is one fact and deserves one sentence. */
      if (!i.sample) {
        out.push({ id: "sample_sent", says: "No sample has been sent to them yet" });
        return out;
      }
      if (!i.sample.feedbackRecorded) {
        out.push({ id: "sample_reviewed", says: "Write down what they thought of the sample" });
      }
      if (i.sample.trialOutcome !== "approved") {
        out.push({
          id: "sample_approved",
          says: "They must be happy with the trial before you talk price",
        });
      }
      return out;
    }

    /* --------------------------------------------------------------- §18 */
    case "first_order": {
      if (isShortFunnel(i.salesType)) {
        out.push(...unverified(i));
      } else if (!has(i.expectedOrderDate)) {
        out.push({
          id: "expected_order_date",
          says: "Ask when they will place the order, and write down the date",
        });
      }
      if (!(i.countingOrderCount && i.countingOrderCount >= 1)) {
        out.push({ id: "order_placed", says: "This customer has no order yet" });
      }
      return out;
    }

    case "delivery": {
      if (isShortFunnel(i.salesType)) out.push(...unverified(i));
      if (!(i.deliveredOrderCount && i.deliveredOrderCount >= 1)) {
        out.push({ id: "order_delivered", says: "The goods have not reached them yet" });
      }
      return out;
    }

    case "payment": {
      if (isShortFunnel(i.salesType)) out.push(...unverified(i));
      if (!(i.confirmedPaymentCount && i.confirmedPaymentCount >= 1)) {
        out.push({
          id: "payment_confirmed",
          says: "Accounts have not seen the money in the bank yet",
        });
      }
      return out;
    }

    /* ----------------------------------------------------------- §21 §22 */
    case "second_order": {
      if (isShortFunnel(i.salesType)) out.push(...unverified(i));
      if (!(i.countingOrderCount && i.countingOrderCount >= 2)) {
        out.push({ id: "second_order_placed", says: "They have not placed a second order yet" });
      }
      return out;
    }

    case "customer": {
      if (isShortFunnel(i.salesType)) out.push(...unverified(i));
      if (!(i.countingOrderCount && i.countingOrderCount >= 2)) {
        out.push({
          id: "two_orders",
          says: "A customer must order twice, not just once",
        });
      }
      return out;
    }

    /* ----------------------------------------------------------- §11 §12 */
    case "management_review": {
      out.push(
        ...missingFrom(DISTRIBUTOR_CONDITIONS, (c) => {
          switch (c.id) {
            case "gst_verified": return p.gstVerified === true;
            case "pan_verified": return p.panVerified === true;
            case "address_verified": return p.businessAddressVerified === true;
            case "business_type": return has(p.businessType);
            case "years_in_business": return has(p.yearsInBusiness);
            case "decision_maker": return has(p.decisionMaker);
            /* Answered, not affirmative. See the note on these two columns in
               `distributor_profiles`: a candidate with no godown is ordinary,
               and a gate demanding `true` could only ever be passed by lying. */
            case "dealer_network": return p.hasDealerNetwork !== null && p.hasDealerNetwork !== undefined;
            case "active_dealers": return has(p.activeDealerCount);
            case "territory_covered": return has(p.territoryCovered);
            case "cities_covered": return has(p.citiesCovered);
            case "sales_team": return has(p.salesTeamSize);
            case "delivery_capability": return has(p.deliveryCapability);
            case "warehouse": return p.hasWarehouse !== null && p.hasWarehouse !== undefined;
            case "storage_capacity": return has(p.storageCapacityLitres);
            case "product_portfolio": return has(p.productPortfolio);
            case "competitor_brands": return has(p.competitorBrands);
            case "monthly_potential": return has(p.monthlyPotentialPaise);
            case "initial_order_potential": return has(p.initialOrderPotentialPaise);
            case "investment_capacity": return has(p.investmentCapacityPaise);
            case "expected_monthly_purchase": return has(p.expectedMonthlyPurchasePaise);
            case "credit_days_required": return has(p.creditDaysRequired);
            case "credit_limit_required": return has(p.creditLimitRequiredPaise);
            case "proposed_territory": return has(p.proposedTerritory);
            case "existing_checked": return p.existingDistributorChecked === true;
            /* A conflict that IS recorded as true still satisfies the check —
               the condition is that somebody looked, not that the answer was
               convenient. A real clash is management's to weigh, not the
               gate's to hide. */
            case "conflict_checked": return p.territoryConflict !== null && p.territoryConflict !== undefined;
            case "exclusivity": return p.exclusivityRequested !== null && p.exclusivityRequested !== undefined;
            case "initial_stock": return has(p.initialStockCommitmentPaise);
            case "monthly_commitment": return has(p.monthlyPurchaseCommitmentPaise);
            case "dealer_development": return has(p.dealerDevelopmentCommitment);
            case "expected_start": return has(p.expectedStartDate);
            default: return false;
          }
        }),
      );
      return out;
    }

    case "commercial_discussion": {
      if (!i.managementReviewApproved) {
        out.push({
          id: "manager_recommended",
          says: "Your sales manager must send them forward first",
        });
      }
      return out;
    }

    case "distributor_approval": {
      if (!i.commercialTermsAgreed) {
        out.push({
          id: "terms_agreed",
          says: "First agree the discount, credit limit and area",
        });
      }
      if (!i.distributorApprovalApproved) {
        out.push({
          id: "management_approved",
          says: "Only management can appoint a distributor",
        });
      }
      return out;
    }

    case "distributor_agreement": {
      if (!i.agreementOnFile) {
        out.push({ id: "agreement_signed", says: "Add the signed agreement to the file" });
      }
      return out;
    }

    case "initial_stock_order": {
      if (!i.initialStockOrderPlaced) {
        out.push({
          id: "stock_ordered",
          says: "They have not placed the stock order they promised",
        });
      }
      return out;
    }

    case "active_distributor": {
      if (!i.initialStockOrderPlaced) {
        out.push({ id: "stock_ordered", says: "The first stock order is not placed yet" });
      }
      return out;
    }

    /* `suspect` is the foot of every ladder and has no gate — a lead is raised
       onto it. `won` and `lost` are answered by `gateTo` below rather than
       here: losing one is always allowed, and `won` is the legacy ladder's
       terminal rung, which the funnel does not gate. */
    default:
      return out;
  }
}

/* ------------------------------------------------------------ the answer */

/**
 * §4 — the suspect window, which is the one gate that pushes rather than holds.
 *
 * Two visits to decide, three at the outside. Past the cap the specification
 * FORCES a decision, so this is reported separately from a gate: nothing is
 * being refused, something is being demanded. The screen turns the lead into a
 * single question, and `advanceLeadStage` is not what enforces it — a salesman
 * who has run out of visits has to answer Prospect or Not Prospect, and both of
 * those are moves this engine allows.
 */
export function mustDecideSuspect(i: LeadGateInput, maxVisits: number): boolean {
  if (i.stage !== "suspect") return false;
  if (has(i.suspectDecidedAt)) return false;
  return (i.suspectVisitCount ?? 0) >= maxVisits;
}

/**
 * May this lead move to that rung, and if not, what is missing.
 *
 * `lost` is always open — §26 puts it at every rung, and a lead that cannot be
 * closed is a lead that gets abandoned instead, which is the same outcome with
 * no reason recorded. The reason itself is demanded by the action, not here:
 * this engine answers about conditions, and "say why" is a field on a form.
 */
export function gateTo(i: LeadGateInput, to: LeadStage): GateVerdict {
  if (to === "lost") return { to, open: true, missing: [] };

  const missing = conditionsToEnter(to, i);

  /* §24, applied to every upward move on a real ladder. Not to the legacy one:
     those leads predate the rule, and demanding a next action to move a
     four-year-old lead would freeze the book the rule was meant to unstick.

     Skipped where the destination's own list already carries it — the move to
     Prospect asks for a next action among its eight, and pushing this as well
     printed the same instruction twice in one refusal, worded differently. A
     salesman reading a list of what to go and do counts the items. */
  const alreadyAsked = missing.some((c) => c.id === NEXT_ACTION_CONDITION.id);
  if (i.salesType && to !== "won" && !alreadyAsked && !nextActionMet(i)) {
    missing.push(NEXT_ACTION_CONDITION);
  }

  return { to, open: missing.length === 0, missing };
}

/** The two conditions that are the MANAGER's, and never the Telecaller's to satisfy. */
const REVIEW_CONDITION_IDS: readonly string[] = [
  "manager_review_pending",
  "manager_review_open",
];

/**
 * Has the Telecaller finished the Qualification — every condition met except
 * the manager's own review?
 *
 * This is DERIVED from the gate on every read and stored nowhere, so it cannot
 * drift from what the gate refuses on. It is what the manager's "Review
 * qualification" is waiting for, and what the Telecaller's "Complete
 * qualification" is counting down. §24's next action is left out deliberately:
 * the workflow itself hands the next action from one person to the other, so it
 * is the workflow's to supply and not a condition somebody has to remember.
 *
 * False for a distributor, whose Qualification leads to management review
 * rather than to a sample.
 */
export function qualificationComplete(i: LeadGateInput): boolean {
  if (i.salesType === "distributor" || !i.salesType || isShortFunnel(i.salesType)) return false;
  return gateTo(i, "sample_trial").missing.every(
    (c) => REVIEW_CONDITION_IDS.includes(c.id) || c.id === "next_action",
  );
}

/**
 * Has the SALESMAN finished — is this lead ready to be put in front of the
 * Sales Manager?
 *
 * Everything `qualificationComplete` asks except the GST validation, which is
 * the Sales Manager's own act and happens AS PART OF the review. If the number
 * had to be validated before the review was even asked for, the lead would sit
 * waiting for a validation nobody had been told to make. A number that has been
 * entered and not refused is ready; one the Sales Manager has refused
 * (`gstRefused`) is not, because the Salesman owes a correction.
 *
 * `qualificationComplete` stays the strict test — it is what a "verified"
 * verdict and the Sample/Trial gate itself require.
 */
export function qualificationReadyForReview(i: LeadGateInput): boolean {
  if (i.salesType === "distributor" || !i.salesType || isShortFunnel(i.salesType)) return false;
  return gateTo(i, "sample_trial").missing.every(
    (c) =>
      REVIEW_CONDITION_IDS.includes(c.id) ||
      c.id === "next_action" ||
      (c.id === "gst_verified" && has(i.gstin) && !i.gstRefused),
  );
}

/**
 * WHAT WAS ANSWERED, in one line a reviewer can read — or "" where nothing has
 * been. The Sales Manager's review is a read-through of exactly these lines, so
 * they are drawn from the same stored answers the gate reads and cannot say
 * something the gate does not.
 */
export function qualificationAnswerSummary(id: string, i: LeadGateInput): string {
  const q = i.qualification;
  const t = (key: string) => textOf(q, key);
  const join = (parts: Array<string | null | undefined>) => parts.filter((p): p is string => Boolean(p && p.trim())).join(" · ");
  const yesNo = (key: string) => (t(key) === "yes" ? "yes" : t(key) === "no" ? "no" : "");
  switch (id) {
    case "gst_verified":
      return (i.gstin ?? "").trim();
    case "application_understood":
      return (i.application ?? "").trim();
    case "trial_plan":
      return join([
        t("trial_product"),
        t("trial_pack"),
        t("trial_quantity"),
        t("trial_tester") ? `tested by ${t("trial_tester")}` : "",
        t("trial_duration"),
        t("trial_notes"),
      ]);
    case "people_identified":
      return join([
        i.decisionMaker ? `decides: ${i.decisionMaker.trim()}` : "",
        i.buyer?.trim()
          ? `orders: ${i.buyer.trim()}`
          : t("buyer_name")
            ? `orders: ${t("buyer_name")}`
            : isYes(q, "buyer_same")
              ? "orders: the same person"
              : "",
        t("payer") ? `pays: ${t("payer")}` : isYes(q, "payer_same") ? "pays: the same person" : "",
      ]);
    case "product_wanted":
      return join([i.requiredProductId ? "the product chosen at Prospect" : "", t("other_products") ? `also: ${t("other_products")}` : ""]);
    case "price_discussed":
      return join([t("price_range"), t("price_reaction")]);
    case "credit_days":
      return i.creditDaysWanted !== null && i.creditDaysWanted !== undefined ? `${i.creditDaysWanted} days` : "";
    case "delivery_workable":
      return join([
        t("delivery_location"),
        t("delivery_lead_time"),
        yesNo("delivery_suits") ? `suits them: ${yesNo("delivery_suits")}` : "",
      ]);
    case "willing_to_test":
      return yesNo("willing_to_test");
    case "next_step_dated":
      return join([t("next_step"), t("next_step_date")]);
    default:
      return "";
  }
}

/** The ordinary question: may it go UP one, and what is in the way. */
export function gateForNext(i: LeadGateInput): GateVerdict {
  /* `nextStage` answers with the foot of the ladder for a stage that is not on
     it, which is right for a lead whose sales type somebody has just changed and
     wrong for a terminal one — without this guard a LOST lead was offered "move
     to Suspect". Terminal is checked here rather than there because the ladder
     engine is a map, and being finished with it is not a place on it. */
  /* A PARKED lead is refused here too, and not because it is finished. `on_hold`
     is on no ladder, so `nextStage` would answer with the FOOT of one — parking
     a qualified lead offered to move it back to Suspect. Coming back is a move
     to a NAMED rung, read from the transition that parked it. */
  const to =
    isTerminal(i.stage) || isParked(i.stage) ? null : nextStage(i.stage, i.salesType);
  if (!to) {
    return { to: i.stage, open: false, missing: [], noNextRung: true };
  }
  return gateTo(i, to);
}

/**
 * Which conditions a stage is made of, for a screen that draws the checklist.
 *
 * The same list the gate refuses on, so a salesman ticking his way down it
 * cannot arrive at the bottom and still be refused — which is the failure that
 * makes people stop trusting a checklist entirely.
 */
export function checklistFor(
  salesType: LeadSalesType | null | undefined,
  stage: LeadStage,
): readonly Condition[] {
  if (salesType === "distributor" && stage === "qualification") return DISTRIBUTOR_CONDITIONS;
  if (stage === "qualification") return isShortFunnel(salesType) ? [] : QUALIFICATION_CONDITIONS;
  if (stage === "suspect") return PROSPECT_CONDITIONS;
  return [];
}

/**
 * §12 — whether anything about this appointment is out of the ordinary.
 *
 * The specification names three things: a special discount, a credit limit, and
 * territory exclusivity. Anything out of the ordinary in those is a decision
 * with a cost attached, and the person carrying the target should not be the
 * person allowing it.
 *
 * Returns the trigger's own name, or null where none of the three applies. It
 * does NOT answer whether management see the appointment — they always do, and
 * `managementRouteReason` below is the function that says so. This one is read
 * by the screens that draw the escalation callout, where "nothing forced this
 * upstairs" is the whole point of the paragraph.
 */
export function approvalRouteReason(
  profile: Record<string, unknown> | null | undefined,
  thresholds: { discountPercent: number; creditLimitPaise: number },
): string | null {
  if (!profile) return null;
  const discount = Number(profile.specialDiscountPercent ?? 0);
  const limit = Number(profile.agreedCreditLimitPaise ?? 0);
  /* `exclusivityGranted`, NOT `exclusivityRequested` — one letter apart in the
     same object and opposite in meaning. Asking for exclusivity is a candidate's
     opening position and routes nowhere; GRANTING it is the term that cannot be
     walked back without taking something away from somebody, so it always goes
     to management whatever the numbers beside it say. */
  if (profile.exclusivityGranted === true) return "exclusivity";
  if (discount > thresholds.discountPercent) return "over_discount";
  if (limit > thresholds.creditLimitPaise) return "over_credit_limit";
  return null;
}

/**
 * The word an unescalated appointment reaches management under.
 *
 * It is a stored `routeReason` like `exclusivity` or `over_discount`, and it
 * exists so that "nothing forced this upstairs" is a thing the row can SAY
 * rather than a row that is absent. A missing row and an ordinary one look
 * alike in a queue and are opposite answers to "has anybody been asked".
 */
export const STANDARD_ROUTE_REASON = "standard";

/**
 * Why this appointment is in front of management — and it always is.
 *
 * MANAGEMENT ALWAYS REVIEWS, AND THAT IS A REVERSAL. `approvalRouteReason`
 * above used to decide whether a second signature was needed AT ALL, and a
 * routine candidate — no exclusivity, discount and credit limit both under the
 * thresholds — got no `stepIndex` 1 row written for it. But the gate on
 * `distributor_approval` asks for `distributorApprovalApproved` unconditionally
 * and always has, so there was nothing anybody could ever approve: an ordinary
 * candidate reached `commercial_discussion` and stayed there for ever, with the
 * checklist complete, the terms agreed and the refusal naming a signature that
 * no screen could produce. The specification settles it in as many words — "Who
 * acts: Management only" against BOTH `management_review` and
 * `distributor_approval` — and it names the fallback wording itself: the
 * escalation callout lists whichever trigger applies, or falls back to
 * "standard review" where none do.
 *
 * So `approvalRouteReason` no longer answers WHETHER management see it. It
 * answers WHY it reached them, and this function is the whole of that change:
 * a trigger where there is one, `standard` where there is not. The two are kept
 * as separate functions deliberately — the record screen's escalation callout
 * still needs to know whether anything was ABOVE A THRESHOLD, which is a
 * different question from which words go on the row, and folding them together
 * would make an ordinary appointment read as an escalated one on the one screen
 * where the difference is the point.
 */
export function managementRouteReason(
  profile: Record<string, unknown> | null | undefined,
  thresholds: { discountPercent: number; creditLimitPaise: number },
): string {
  return approvalRouteReason(profile, thresholds) ?? STANDARD_ROUTE_REASON;
}

/**
 * Every rung of this lead's ladder with its verdict, for the record page.
 *
 * Drawn as the whole climb rather than only the next step, because a manager
 * looking at a stalled lead wants to see where it stopped and what it is
 * waiting on — and a salesman learns the process from seeing the rungs above
 * him, not from being told one at a time.
 */
export function ladderVerdicts(i: LeadGateInput): GateVerdict[] {
  return ladderFor(i.salesType).map((stage) => gateTo(i, stage));
}

/* ---------------------------------------------------------------------------
 * The configuration registry.
 *
 * Every business threshold in this product is a stored setting, never a
 * constant in code. The numbers below are PLACEHOLDERS — each one must be
 * confirmed with Mahek before go-live, and each is expected to change during
 * migration tuning without a code change or a redeploy.
 *
 * This file is pure data and pure validation. It has no storage, no clock and
 * no network, so engines and tests can use it directly.
 * ------------------------------------------------------------------------- */

import { COMPLAINT_CATEGORIES } from "../constants";
import { DEFAULT_PO_TERMS } from "../erp/engines/po-print";
import { imageSettingError } from "./image-value";
import { STAGE_SKIP_REASONS } from "../lead-stage-skip";
import { DEAD_REASONS } from "../lead-dead";
import {
  LOST_REASONS,
  HOLD_REASONS,
  REOPEN_REASONS,
  SAMPLE_CANCEL_REASONS,
  VERIFICATION_FAILURE_REASONS,
  OVERRIDE_REASONS,
  BYPASS_REASONS,
  ORDER_BLOCKERS,
  PROSPECT_REASONS,
  SAMPLE_REASONS,
} from "../lead-labels";
import { LEAVE_TYPES, PAID_LEAVE_TYPES, type PaidLeaveType } from "../mbos/types";

export type SettingType = "integer" | "decimal" | "text" | "boolean" | "structured";

export type SettingCategory =
  | "queue"
  /** How the Meetings app reads a meeting, and the defaults for a suggested task. */
  | "meetings"
  /** The Ola Maps pool: how long a key refused for quota rests before it is tried again. */
  | "maps"
  | "buying-cycle"
  | "inactive-watch"
  | "escalation"
  | "bills"
  | "payments"
  | "targets"
  /** How a salesman is measured: the six weights, the bands and the ceiling. */
  | "performance"
  /** The owner's five KPIs: the lead cohort window and the health bands. */
  | "owner"
  | "working-day"
  | "reminders"
  | "complaints"
  | "products"
  /** Price lists: GST, validity, discount authority and the parser's thresholds. */
  | "pricing"
  | "attachments"
  | "interactions"
  | "whatsapp"
  | "voice"
  /** Who accounts answer to, and how the screens that change that behave. */
  | "people"
  /** The sign-in code sent to a work number, and its provider. */
  | "auth"
  /** The oldest handset build the office still accepts as current. */
  | "releases"
  /** How long a server error is kept for its code to be looked up. */
  | "errors"
  /* ---- MBOS, the field sales app. Same rule: no threshold is a constant. ---- */
  | "mbos-location"
  /**
   * How a day's stops are put in order. Four numbers that only mean anything
   * together — publishing one of them is half a control.
   */
  | "mbos-route"
  | "mbos-orders"
  | "mbos-credit"
  | "mbos-payments"
  | "mbos-expenses"
  | "mbos-attendance"
  | "mbos-leave"
  | "mbos-health"
  | "mbos-sync"
  /** The handsets themselves: how many a person may be signed in on. */
  | "mbos-devices"
  /** Reaching a handset that is not open. */
  | "mbos-push"
  | "mbos-leads"
  | "mbos-tasks"
  /** Maps on the handset, and how much of one it may keep for no signal. */
  | "mbos-maps"
  /**
   * Travel and expense — the PLATFORM behaviour, not the reimbursement terms.
   *
   * Every rate, limit, time rule and approval rule lives in `expense_policies`
   * instead, because those need versions and effective dates and these do not.
   * The test for which belongs here: would changing it restate what an old
   * claim was worth? If yes it is policy; if no it is a setting.
   */
  | "expenses"
  /**
   * The ERP's AI features (AI-1 to AI-8): one switch per feature, and the
   * thresholds the deterministic alert rules and suggestions read. AI drafts
   * and a person decides, so none of these changes a record on its own.
   */
  | "erp-ai"
  /** The ERP as an operations system: whether it is where orders are taken. */
  | "erp"
  /** HRMS: attendance, leave, payroll, performance and tasks (docs/hrms spec §24). */
  | "hrms"
  /** Hire: the AI layer's models, thresholds and budget, and the pipeline's review windows. */
  | "hire";

export type SettingDefinition = {
  key: string;
  type: SettingType;
  category: SettingCategory;
  label: string;
  description: string;
  default: unknown;
  /** Inclusive bounds for integer and decimal settings. */
  min?: number;
  max?: number;
  /** Allowed values for text settings behaving as an enum. */
  options?: readonly string[];
  /**
   * Structured settings only: null is a real answer rather than an empty box.
   *
   * The ordinary structured setting is a map of weights or a list of reasons,
   * and a null one is a value somebody cleared by accident — refusing it is
   * right. It is wrong where the ABSENCE is the statement:
   * `mbos.attendance.baseLocation` null means nobody has said where the office
   * is, which is the shipped state and the state a deployment that typed the
   * wrong coordinates has to be able to get back to. Without this flag the
   * only way back from a bad pin would be a database write.
   */
  nullable?: boolean;
  /** Text settings only: a small PNG or JPEG as a data: URL, or a YYYY-MM-DD date. */
  format?: "image" | "date";
};

/**
 * The ranking, as data, and the ONE definition of it.
 *
 * Exported because the engine needs somewhere to fall back to. A stored
 * `queue.tierWeights` replaces this object wholesale rather than merging into
 * it, so a blob written before a reason kind existed — or before one was
 * renamed — leaves that kind with no weight at all, and `undefined` arithmetic
 * does not throw, it quietly poisons a sort.
 */
export const DEFAULT_TIER_WEIGHTS: Record<QueueReasonKind, number> = {
  /* P1 — money, and promises made to a customer. */
  paymentOverdue: 110,
  reminderOverdue: 100,
  reminderDueToday: 90,
  /* P2 — the order that should have happened by now. */
  orderOverdueFullCycle: 80,
  orderDue: 70,
  /* P3 — routine work. */
  routineCall: 60,
  prospect: 55,
  checkInOverdue: 50,
  /*
   * P3.5 — the customer who stopped.
   *
   * Past the same multiple of their own cycle that earns the Inactive badge,
   * and deliberately BELOW every call about an order that is merely due. This
   * is the "why did you stop" conversation, which is worth having and is not
   * worth having first: there are 322 of these against 198 active customers,
   * and at `orderOverdueFullCycle`'s weight they filled every 60-row list and
   * pushed the people about to reorder off the bottom of it. Ranked here, they
   * are worked when the day's real chasing is done.
   */
  orderLongOverdue: 45,
  checkInDue: 40,
  /* P4 — chasing a ring nobody answered, and the state after it. */
  unreachable: 35,
  noAnswerRetry: 30,
  /* Not a call for an order at all: an order already on its way. */
  orderStatus: 10,
};

export const SETTINGS = [
  /* ----------------------------------------------------------- call log */
  {
    key: "queue.checkInIntervalDays",
    type: "integer",
    category: "queue",
    label: "Routine check-in interval",
    description:
      "Days since last contact before a check-in becomes due. Applies only to customers whose buying cycle could not be measured \u2014 once there is enough order history, the cycle drives the call instead.",
    default: 7,
    min: 1,
    max: 365,
  },
  {
    key: "queue.whatsappCooldownDays",
    type: "integer",
    category: "queue",
    label: "WhatsApp cooldown",
    description:
      "Hold a customer back from the queue for this many days after a CONFIRMED WhatsApp send. A copied-but-unconfirmed message never counts.",
    default: 3,
    min: 0,
    max: 60,
  },
  {
    key: "queue.quietDaysAfterOrder",
    type: "integer",
    category: "queue",
    label: "Quiet days after an order",
    description:
      "Never chase an order inside this many days of the last one. Somebody who ordered days ago is serving themselves and a call asking for another adds nothing. CAPPED AT THE CUSTOMER\u2019S OWN CYCLE where that is shorter and measured \u2014 a flat window longer than somebody\u2019s cycle held the people who order most often off the list until after their order was due, which is backwards and lost real orders. Reminders still fire: a callback the customer asked for is not chasing.",
    default: 15,
    min: 0,
    max: 90,
  },
  {
    key: "queue.routineCallPercent",
    type: "integer",
    category: "queue",
    label: "Routine call, as a percentage of the cycle",
    description:
      "The stock-check call, placed before the order is due. 70 means a 30-day customer is rung on day 21, three weeks after their last order and nine days before the next is expected. It replaces the old lead-days calculation, which worked backwards from the due date and produced a later call on every cycle length.",
    default: 70,
    min: 10,
    max: 100,
  },
  {
    key: "queue.routineConfidenceSwing",
    type: "integer",
    category: "queue",
    label: "How far confidence moves the stock-check call",
    description:
      "Percentage points, either way. The stock check lands at the routine percentage of the cycle, moved later for a customer whose cycle is predictable and earlier for one whose is not — a swing of 10 puts a perfectly regular customer at 80% of their cycle and an erratic one at 60%. A date computed from 29, 30, 31 days is worth calling on; one computed from 15, 45, 22, 60 is a guess, and a guess is worth a wider net. Zero keeps the flat percentage for everybody.",
    default: 10,
    min: 0,
    max: 40,
  },
  {
    key: "queue.orderValueLookbackDays",
    type: "integer",
    category: "queue",
    label: "Order history read for what a call is worth",
    description:
      "Days of order history behind the typical order value that ranks the call list. A year covers a seasonal book without letting a customer’s size three years ago decide today’s order of calling.",
    default: 365,
    min: 30,
    max: 1825,
  },
  {
    key: "queue.routineMinCycleDays",
    type: "integer",
    category: "queue",
    label: "Shortest cycle that earns a routine call",
    description:
      "Above this many days, a customer gets a stock-check call before their order is due. At or below it they do not, and that is the ONLY thing a short cycle costs them \u2014 their order is still chased on their own due date like everybody else\u2019s. The call they lose asks what they have left on the shelf, and somebody buying every week already knows.",
    default: 15,
    min: 0,
    max: 120,
  },
  {
    key: "queue.outcomeCooldownDays",
    type: "structured",
    category: "queue",
    label: "How long each answer buys",
    description:
      "What the customer said, and how many days before they are asked again. Asking for an order and being told no has to buy quiet, or a customer past their call day returns to the top of the list every day until they order — which punishes the telecaller for working it. A missing outcome means no cooldown at all.",
    default: {
      /*
       * Five, and it is a FLOOR rather than the usual answer. A no-order call
       * now has to end with the telecaller saying when to ring back, so most
       * of these carry a date the customer gave and this never applies to
       * them — a reminder outranks every cooldown. What is left is the case
       * where the customer would not commit to anything, and five days is how
       * long that silence buys.
       */
      no_order: 5,
      not_interested: 30,
      casual_talk: 3,
    },
  },
  {
    key: "queue.noAnswerRetryHours",
    type: "integer",
    category: "queue",
    label: "Same-day retry, in hours",
    description:
      "A ring nobody answered is worth one more attempt the same day — people are driving, or in the shop, or at lunch. Counted from the attempt, not from the start of the day.",
    default: 1,
    min: 0,
    max: 12,
  },
  {
    key: "queue.noAnswerRetryDays",
    type: "structured",
    category: "queue",
    label: "The retry ladder after the first day",
    description:
      "Working days to wait before each further attempt once the same-day retry has failed. [1, 3] means: try the next working day, then three working days after that. The ladder ends at the attempt limit, where the customer stops being retried and somebody has to decide what happens next.",
    default: [1, 3],
  },
  {
    key: "queue.noAnswerMaxAttempts",
    type: "integer",
    category: "queue",
    label: "Attempts before a customer is unreachable",
    description:
      "After this many unanswered attempts in a row the customer is not retried again. They appear as unreachable, which is a decision for a person: a different number, a different time of day, a visit, or leaving them alone.",
    default: 5,
    min: 2,
    max: 10,
  },
  {
    key: "queue.includePaymentDue",
    type: "boolean",
    category: "queue",
    label: "Show payment calls in the Call Log",
    description:
      "Customers the collections cadence says are due a payment call appear at the top of the calling list rather than only on the payment screen. The collections engine still decides WHEN — this only decides whether the call log shows what it decided. Off by default: a payment call is collections' own worklist, at /crm/payments, and folding it into the Call Log put it in front of telecallers who cannot act on it.",
    default: false,
  },
  {
    key: "queue.showOrderStatus",
    type: "boolean",
    category: "queue",
    label: "Show orders in progress",
    description:
      "An order already placed and still being processed, held or waiting for dispatch is NOT a reason to ask for another order — but it is worth seeing. On, the customer appears with the order's status and no order-chasing reason. Off, they are simply held back.",
    default: true,
  },
  {
    key: "queue.leadPercent",
    type: "integer",
    category: "queue",
    label: "Call this far before the expected order",
    description:
      "As a percentage of the customer's own cycle, so a slow bulk buyer gets more notice than a fast one. A 22-day cycle at 20% is called on day 18.",
    default: 20,
    min: 0,
    max: 60,
  },
  {
    key: "queue.leadMinDays",
    type: "integer",
    category: "queue",
    label: "Shortest lead",
    description: "Floor for the percentage above, so short cycles still get some notice.",
    default: 3,
    min: 0,
    max: 30,
  },
  {
    key: "queue.leadMaxDays",
    type: "integer",
    category: "queue",
    label: "Longest lead",
    description:
      "Ceiling for the percentage above. Without it a 90-day cycle would be called nearly three weeks early.",
    default: 10,
    min: 1,
    max: 60,
  },
  {
    key: "queue.noOrderCooldownDays",
    type: "integer",
    category: "queue",
    label: "Quiet days after \u201cno order\u201d",
    description:
      "Hold a customer back for this many days after a call that produced no order. Without it, a customer past their call day returns to the top of the list every single day until they order \u2014 which punishes the telecaller for working it.",
    default: 7,
    min: 0,
    max: 60,
  },
  {
    key: "queue.prospectIntervalDays",
    type: "integer",
    category: "queue",
    label: "Prospect calling interval",
    description:
      "Days between calls to a customer who has never ordered. Deliberately shorter than the check-in interval: converting a first order is the growth work.",
    default: 3,
    min: 1,
    max: 90,
  },
  {
    key: "queue.excludeActiveInOrderSystem",
    type: "boolean",
    category: "queue",
    label: "Exclude customers active in the order system",
    description: "Hold back customers with live activity in the external order system.",
    default: true,
  },
  {
    key: "queue.excludeCalledToday",
    type: "boolean",
    category: "queue",
    label: "Exclude customers already called today",
    description: "Held back if any user has already called them today.",
    default: true,
  },
  {
    key: "queue.maxSizePerUser",
    type: "integer",
    category: "queue",
    label: "Maximum queue size per user",
    description: "Truncate the ranked queue to this length. 0 means unlimited.",
    default: 60,
    min: 0,
    max: 500,
  },
  {
    key: "queue.snapshotHour",
    type: "integer",
    category: "queue",
    label: "Hour the queue is snapshotted",
    description:
      "The queue is rebuilt on every read, so this does not schedule the rebuild. It records who was on the list when the day opened, which is the only way \u201cN carried over from yesterday\u201d can be answered. Shown to telecallers as the time the queue settles for the day.",
    default: 8,
    min: 0,
    max: 23,
  },
  {
    key: "queue.tierWeights",
    type: "structured",
    category: "queue",
    label: "Priority tier weights",
    description:
      "Relative ranking of the reasons a customer can enter the queue. Highest weight wins. Inferred - confirm against the existing system during migration diffing.",
    default: DEFAULT_TIER_WEIGHTS,
  },

  /* --------------------------------------------------------- buying cycle */
  {
    key: "buyingCycle.method",
    type: "text",
    category: "buying-cycle",
    label: "Calculation method",
    description:
      "Median resists a single bulk order or a festival gap; mean does not. Median is the default for that reason.",
    default: "median",
    options: ["median", "mean"],
  },
  {
    key: "buyingCycle.lookbackOrders",
    type: "integer",
    category: "buying-cycle",
    label: "Lookback orders",
    description: "How many of the most recent orders to consider.",
    default: 6,
    min: 2,
    max: 50,
  },
  {
    key: "buyingCycle.minIntervals",
    type: "integer",
    category: "buying-cycle",
    label: "Minimum intervals required",
    description: "Below this many intervals, fall back to the default cycle.",
    default: 3,
    min: 1,
    max: 20,
  },
  {
    key: "buyingCycle.defaultDays",
    type: "integer",
    category: "buying-cycle",
    label: "Default cycle",
    description: "Applied to customers with insufficient order history.",
    default: 30,
    min: 1,
    max: 365,
  },
  {
    key: "buyingCycle.minDays",
    type: "integer",
    category: "buying-cycle",
    label: "Minimum cycle",
    description:
      "Floor under a computed cycle. It was 7, which was not a clamp against an absurd figure but a policy nobody had stated: a customer genuinely ordering every two days was recorded as ordering every seven, so their order was chased five days late and every screen reading the cycle was wrong about them. Two orders on the same day are already excluded as one purchase split across bills, so the shortest interval that can reach this is a real one. Raise it only to say “nobody is chased faster than this” — and say it here rather than in the queue, because it changes what the cycle MEANS.",
    default: 1,
    min: 1,
    max: 365,
  },
  {
    key: "buyingCycle.maxDays",
    type: "integer",
    category: "buying-cycle",
    label: "Maximum cycle",
    description: "Clamp against absurdly long computed cycles.",
    default: 180,
    min: 1,
    max: 730,
  },

  {
    key: "buyingPredictability.minOrders",
    type: "integer",
    category: "buying-cycle",
    label: "Predictability: minimum invoiced orders",
    description:
      "A Direct customer needs at least this many successful invoiced orders before a Predictable / Variable / Unpredictable label is shown. Below it the screens say there is not enough history.",
    default: 4,
    min: 3,
    max: 50,
  },
  {
    key: "buyingPredictability.predictableMaxPct",
    type: "integer",
    category: "buying-cycle",
    label: "Predictable up to (spread %)",
    description:
      "Spread = standard deviation of the gaps between consecutive invoiced orders, as a percentage of their average (coefficient of variation). At or below this the customer is Predictable.",
    default: 25,
    min: 1,
    max: 200,
  },
  {
    key: "buyingPredictability.variableMaxPct",
    type: "integer",
    category: "buying-cycle",
    label: "Variable up to (spread %)",
    description: "Above the Predictable limit and at or below this the customer is Variable; above it, Unpredictable.",
    default: 50,
    min: 2,
    max: 500,
  },
  {
    key: "customerStatus.atRiskPct.predictable",
    type: "integer",
    category: "buying-cycle",
    label: "At Risk from (Predictable)",
    description:
      "Percent of the customer's representative buying cycle, counted from their last INVOICED order, at which a Direct customer with enough history becomes At Risk. One central setting for the CRM, the handset, the ERP and every report (requirement 13.1).",
    default: 150,
    min: 100,
    max: 1000,
  },
  {
    key: "customerStatus.inactivePct.predictable",
    type: "integer",
    category: "buying-cycle",
    label: "Inactive from (Predictable)",
    description:
      "Percent of the customer's representative buying cycle, counted from their last INVOICED order, at which a Direct customer with enough history becomes Inactive. One central setting for the CRM, the handset, the ERP and every report (requirement 13.1).",
    default: 200,
    min: 100,
    max: 1000,
  },
  {
    key: "customerStatus.atRiskPct.variable",
    type: "integer",
    category: "buying-cycle",
    label: "At Risk from (Variable)",
    description:
      "Percent of the customer's representative buying cycle, counted from their last INVOICED order, at which a Direct customer with enough history becomes At Risk. One central setting for the CRM, the handset, the ERP and every report (requirement 13.1).",
    default: 175,
    min: 100,
    max: 1000,
  },
  {
    key: "customerStatus.inactivePct.variable",
    type: "integer",
    category: "buying-cycle",
    label: "Inactive from (Variable)",
    description:
      "Percent of the customer's representative buying cycle, counted from their last INVOICED order, at which a Direct customer with enough history becomes Inactive. One central setting for the CRM, the handset, the ERP and every report (requirement 13.1).",
    default: 250,
    min: 100,
    max: 1000,
  },
  {
    key: "customerStatus.atRiskPct.unpredictable",
    type: "integer",
    category: "buying-cycle",
    label: "At Risk from (Unpredictable)",
    description:
      "Percent of the customer's representative buying cycle, counted from their last INVOICED order, at which a Direct customer with enough history becomes At Risk. One central setting for the CRM, the handset, the ERP and every report (requirement 13.1).",
    default: 200,
    min: 100,
    max: 1000,
  },
  {
    key: "customerStatus.inactivePct.unpredictable",
    type: "integer",
    category: "buying-cycle",
    label: "Inactive from (Unpredictable)",
    description:
      "Percent of the customer's representative buying cycle, counted from their last INVOICED order, at which a Direct customer with enough history becomes Inactive. One central setting for the CRM, the handset, the ERP and every report (requirement 13.1).",
    default: 300,
    min: 100,
    max: 1000,
  },
  {
    key: "lostReview.afterDays",
    type: "integer",
    category: "inactive-watch",
    label: "Lost Review: days without an order",
    description:
      "Customers with no order for this many days appear in the Lost Review list on Status requests so somebody can decide whether to ask for Lost. It NEVER changes a status by itself. 0 switches this test off.",
    default: 180,
    min: 0,
    max: 3650,
  },
  {
    key: "lostReview.afterCycles",
    type: "decimal",
    category: "inactive-watch",
    label: "Lost Review: buying cycles without an order",
    description:
      "The same list, measured in the customer's own measured buying cycles (ignored where the cycle is only a default). 0 switches this test off.",
    default: 6,
    min: 0,
    max: 100,
  },

  /* -------------------------------------------------------- inactive watch */
  {
    key: "inactive.cycleMultiplier",
    type: "decimal",
    category: "inactive-watch",
    label: "Cycle multiplier",
    description:
      "Flag at this multiple of the customer's OWN buying cycle. The source document states 2.0 precisely - the one threshold that is not a guess.",
    default: 2.0,
    min: 1,
    max: 10,
  },
  {
    key: "inactive.decisionAgeWarningDays",
    type: "integer",
    category: "inactive-watch",
    label: "Decision age warning",
    description: "Highlight watch rows sitting this long without an outcome.",
    default: 14,
    min: 1,
    max: 365,
  },

  /* --------------------------------------------------------- top customers */
  {
    key: "topCustomers.count",
    type: "integer",
    category: "targets",
    label: "How many top customers",
    description:
      "The length of the Top customers list, ranked across the WHOLE company. A telecaller sees the ones of these that are in their own book, never a top list of their own book - so a name on it means the same thing on every screen it appears on. The report itself is generated on the 1st of every month at 10:00 IST for 3, 6 and 12 whole months; this only decides how many of it are listed.",
    default: 60,
    min: 5,
    max: 500,
  },


  /* ------------------------------------------------------------ escalation */
  {
    key: "escalation.stage1Days",
    type: "integer",
    category: "escalation",
    label: "Stage 1 threshold",
    description:
      "Days overdue at which the gentle WhatsApp nudge begins. Zero, because it begins the day the bill falls due: the reminder interval decides when the first message actually goes, and `stageFor` puts everything below stage 2 in stage 1 regardless. A seven here described a band the engine never had.",
    default: 0,
    min: 0,
    max: 365,
  },
  {
    key: "escalation.stage2Days",
    type: "integer",
    category: "escalation",
    label: "Stage 2 threshold",
    description:
      "Days overdue at which calling begins and channels start alternating. This is the first day a payment call may be logged, so it must be the day after the quiet window closes.",
    default: 16,
    min: 0,
    max: 365,
  },
  {
    key: "escalation.stage3Days",
    type: "integer",
    category: "escalation",
    label: "Stage 3 threshold",
    description: "Days overdue at which the urgent call stage begins.",
    default: 30,
    min: 0,
    max: 730,
  },
  {
    key: "escalation.stageDriver",
    type: "text",
    category: "escalation",
    label: "Stage driver",
    description: "Which overdue bill anchors the days-overdue measurement.",
    default: "oldest",
    options: ["oldest", "largest"],
  },
  {
    key: "escalation.partialPaymentResetsClock",
    type: "boolean",
    category: "escalation",
    label: "Partial payment resets the clock",
    description: "When false, a part payment reduces the balance but not the age.",
    default: false,
  },
  {
    key: "escalation.disputeHoldsEscalation",
    type: "boolean",
    category: "escalation",
    label: "Disputes hold escalation",
    description: "Hold a disputed account at its current stage instead of escalating.",
    default: true,
  },
  {
    key: "escalation.quietCallDays",
    type: "integer",
    category: "escalation",
    label: "Quiet days after the due date",
    description:
      "Days after a bill falls due during which the customer is messaged but never called. A bill one day late is usually paperwork, not refusal, and a call that early costs goodwill. Calls begin the day after this window closes.",
    default: 15,
    min: 0,
    max: 180,
  },
  {
    key: "escalation.messageIntervalDays",
    type: "integer",
    category: "escalation",
    label: "Payment reminder interval",
    description:
      "Days between payment reminder messages, counted from the due date and then from each message actually sent. Messages continue after calling begins.",
    default: 4,
    min: 1,
    max: 90,
  },
  {
    key: "escalation.callIntervalDays",
    type: "integer",
    category: "escalation",
    label: "Payment call interval",
    description:
      "Days a customer rests after a logged payment call before returning to the calling list. Without it a customer past the quiet window is called every single day.",
    default: 3,
    min: 1,
    max: 90,
  },
  {
    key: "escalation.slowPayerLookbackMonths",
    type: "integer",
    category: "escalation",
    label: "Slow payer lookback",
    description: "Months of payment history examined for the slow-payer flag.",
    default: 6,
    min: 1,
    max: 60,
  },
  {
    key: "escalation.slowPayerGraceDays",
    type: "integer",
    category: "escalation",
    label: "Slow payer grace period",
    description:
      "Days past the due date a payment may arrive without counting as late. A bill settled a day or two after its term is ordinary business - a cheque in the post, a bank holiday, an accounts department that runs on Fridays - and counting it marks customers who pay reliably. The flag is meant to name the ones who genuinely do not.",
    default: 7,
    min: 0,
    max: 90,
  },
  {
    key: "escalation.slowPayerLateCount",
    type: "integer",
    category: "escalation",
    label: "Slow payer threshold",
    description: "Late payments within the lookback needed to earn the flag.",
    default: 3,
    min: 1,
    max: 100,
  },

  /* ---------------------------------------------------------------- bills */
  {
    key: "bills.agingBuckets",
    type: "structured",
    category: "bills",
    label: "Aging bucket boundaries",
    description:
      "Lower bounds in days overdue, EXCLUSIVE: a boundary of 15 opens a band on day 16. MUST align with the escalation thresholds, or the bills screen and the follow-up screen will disagree about how overdue an account is. The defaults trace the follow-up policy: the quiet window, then calling, then urgent.",
    default: [0, 15, 29],
  },
  {
    key: "bills.defaultCreditDays",
    type: "integer",
    category: "bills",
    label: "Default credit period",
    description:
      "The last fallback for a bill with no due date, used when neither the order that produced it nor the customer's record states a term.",
    default: 30,
    min: 0,
    max: 365,
  },
  {
    key: "bills.creditDayOptions",
    type: "structured",
    category: "bills",
    label: "Payment terms offered",
    description:
      "The terms a telecaller can pick from when taking an order, in days. Any other number can still be typed in - this list is the shortcut, not the limit.",
    default: [15, 30, 45],
  },

  /* -------------------------------------------------------------- payments */
  {
    key: "payments.reportedQuietDays",
    type: "integer",
    category: "payments",
    label: "Quiet days after a payment is reported",
    description:
      "Days a customer is left alone about money after somebody reports a payment that accounts have not yet confirmed. Chasing a customer who has just paid is the fastest way to lose one. It expires so that an unconfirmed claim cannot silence an account for ever - once it does, the bill is still open and the customer returns to the list.",
    default: 3,
    min: 0,
    max: 60,
  },
  {
    key: "payments.paidCoolingDays",
    type: "integer",
    category: "payments",
    label: "Cooling days after a customer pays",
    description:
      "Days after the day a customer pays (any amount, against any bill) on which they get no payment reminder message and no payment call - automated or from the collections list. At 1, somebody who pays on Monday is left alone on Monday and Tuesday and is chased again from Wednesday if anything is still overdue. Counts money reported, held or confirmed by its received date; credit notes and adjustments are not the customer paying and buy nothing. 0 switches it off.",
    default: 1,
    min: 0,
    max: 30,
  },
  {
    key: "payments.defaultAllocation",
    type: "text",
    category: "payments",
    label: "Where a payment goes when nobody chooses",
    description:
      "The option a new payment starts on in Accounts, and what the server does when a payment arrives with none chosen. On account holds the money against no bill until somebody points it at one; oldest and newest settle open bills from that end. The person entering it can always choose differently, and money already recorded is not moved.",
    default: "on-account",
    options: ["on-account", "oldest", "newest"],
  },
  {
    key: "payments.allowOnAccountRemainder",
    type: "boolean",
    category: "payments",
    label: "Allow money on account",
    description:
      "Let a receipt carry more than its bills, holding the difference against the next one. Switched off, the whole amount must be split across open bills - which is how a receipt gets recorded for the wrong amount to make the screen accept it.",
    default: true,
  },
  {
    key: "people.amChangeReasons",
    type: "structured",
    category: "people",
    label: "Reasons an account manager changes",
    description:
      "Why an account moved to a different account manager, offered as a list so the answer can be counted rather than read. Somebody leaving is the common one and the reason the list exists - when a salesperson resigns, whoever picks up their accounts needs to know which moved and why. `other` always requires a note. Retiring a reason here does not touch the history: stored codes keep resolving, because a reason nobody can read any more is a row nobody can explain.",
    default: [
      "Salesperson left",
      "Back office staff left",
      "Territory reassigned",
      "Workload rebalanced",
      "Customer requested",
      "Correcting a mistake",
      "Other",
    ],
  },
  {
    key: "people.companyName",
    type: "text",
    category: "people",
    label: "Company name",
    description:
      "The organisation everybody ultimately belongs to. It sits at the top of the org chart, above whoever has nobody above them, so the tree has one head instead of several loose ones. It is configuration rather than a constant for the ordinary reason: a name on a screen is a thing somebody eventually wants to change, and this one is already written out as a literal in four other places.",
    default: "Mahek Marketing India",
  },
  {
    key: "people.pickerSearchThreshold",
    type: "integer",
    category: "people",
    label: "When a person picker becomes a search box",
    description:
      "How many people a picker will list plainly before it leads with a search box instead. A short list is faster to read than to type into; a long one is the opposite, and scrolling ninety names to find a colleague mid-task is how the wrong one gets picked. Both are the same control - this only decides whether the search field takes focus.",
    default: 10,
    min: 3,
    max: 100,
  },
  /* -------------------------------------------------------------- sign-in */
  /*
   * Passwords and the Admin Console. A password could be guessed as fast as
   * somebody could post the form; the console, which can sign in as anybody
   * and grant anybody anything, opened for any session up to thirty days old.
   */
  {
    key: "auth.password.maxFailures",
    type: "integer",
    category: "auth",
    label: "Wrong passwords before an account pauses",
    description: "How many wrong passwords one account tolerates inside the window below before sign-in is refused for it until the window passes. The pause is on the account, not the person: somebody locked out can still sign in with a WhatsApp code, which has its own limits.",
    default: 5,
    min: 3,
    max: 20,
  },
  {
    key: "auth.password.failureWindowMinutes",
    type: "integer",
    category: "auth",
    label: "Window for counting wrong passwords",
    description: "Minutes over which wrong passwords are counted, for one account and for one network address. It is also how long a paused account waits.",
    default: 15,
    min: 5,
    max: 240,
  },
  {
    key: "auth.password.maxFailuresPerAddress",
    type: "integer",
    category: "auth",
    label: "Wrong passwords from one address",
    description: "How many wrong passwords one network address may send across every account inside the window. The per-account limit stops somebody guessing one password; this stops them guessing one common password against everybody. An office shares one address, so it is set well above the per-account figure.",
    default: 30,
    min: 10,
    max: 500,
  },
  {
    key: "auth.console.confirmMinutes",
    type: "integer",
    category: "auth",
    label: "Admin Console: ask for the password again after",
    description: "Minutes a session may sit idle before the Admin Console asks for the password again. 0 means never: switching to the console from another app opens it straight away, on the strength of the sign-in alone. Every console page opened moves it forward, so somebody working in the console is not interrupted. The rest of MahekOne is unaffected; a session stays signed in for thirty days, and only the console asks.",
    default: 0,
    min: 0,
    max: 240,
  },
  /*
   * NOTHING READS THESE YET, and a reader should know it before tuning one.
   * They were written for a sign-in where a work number and a code sent to it
   * are the whole credential. That flow is not built: `otp_channel` is an enum
   * in the schema with no table, no sender and no route behind it, and `signIn`
   * asks for a work number or an email AND a password. They are kept because
   * the thresholds are the right ones for the day it is built and none of them
   * may be a constant then — but until then, changing one changes nothing.
   */
  {
    key: "auth.otp.codeLength",
    type: "integer",
    category: "auth",
    label: "Code length",
    description: "Digits in a sign-in code. Six is the ordinary length for an SMS/WhatsApp OTP — short enough to read off a notification, long enough that guessing it is not a real attack within the attempt limit below.",
    default: 6,
    min: 4,
    max: 8,
  },
  {
    key: "auth.otp.ttlMinutes",
    type: "integer",
    category: "auth",
    label: "Code lifetime",
    description: "Minutes a code stays live after it is sent. Long enough for a message to actually arrive and be typed back; short enough that a code somebody glimpsed on a shared phone is useless an hour later.",
    default: 10,
    min: 1,
    max: 60,
  },
  {
    key: "auth.otp.maxVerifyAttempts",
    type: "integer",
    category: "auth",
    label: "Wrong-code attempts before a code is dead",
    description: "How many wrong guesses one sent code tolerates before it stops working, whether or not it has expired yet. Without a limit, a six-digit code sent once is a million guesses away from anybody with the time.",
    default: 5,
    min: 1,
    max: 20,
  },
  {
    key: "auth.otp.resendCooldownSeconds",
    type: "integer",
    category: "auth",
    label: "Wait before another code",
    description: "Seconds somebody must wait after one code before the screen will send another. Stops a slow network turning “Resend” into three SMS credits spent on one login.",
    default: 30,
    min: 10,
    max: 300,
  },
  {
    key: "auth.otp.maxRequestsPerWindow",
    type: "integer",
    category: "auth",
    label: "Codes allowed per window",
    description: "How many codes one account may be sent inside the window below. This is the guard against a number being used to run up an SMS bill rather than to sign in — the resend cooldown alone only slows that down.",
    default: 5,
    min: 1,
    max: 50,
  },
  {
    key: "auth.otp.requestWindowMinutes",
    type: "integer",
    category: "auth",
    label: "Request window",
    description: "The window the request limit above counts against, in minutes.",
    default: 60,
    min: 5,
    max: 1440,
  },
  {
    key: "auth.otp.defaultChannel",
    type: "text",
    category: "auth",
    label: "Default delivery channel",
    description: "Which channel the login screen offers first. Both are always offered — this only decides which one somebody sees without having to choose.",
    default: "sms",
    options: ["sms", "whatsapp"],
  },
  {
    key: "auth.otp.smsSenderId",
    type: "text",
    category: "auth",
    label: "SMS sender ID",
    description: "The six-character DLT-registered sender ID an SMS OTP is sent from. Set once the MSG91 account and its DLT entity are approved — until then SMS delivery cannot go out for real, and the code is written to the server log instead.",
    default: "",
  },
  {
    key: "auth.otp.smsTemplateId",
    type: "text",
    category: "auth",
    label: "SMS DLT template ID",
    description: "The DLT-approved template ID the OTP message is sent under. Indian carriers silently drop commercial SMS sent outside a registered template, so this has to name a real one before SMS delivery can work.",
    default: "",
  },
  {
    key: "auth.otp.whatsappTemplateName",
    type: "text",
    category: "auth",
    label: "WhatsApp template name",
    description: "The name of the approved AUTHENTICATION template in Wati that sign-in codes are sent with (a copy-code template, one variable: the code). Naming one here is what switches WhatsApp codes on — for signing in on the web and on the MBOS handset, for changing a password and for resetting one. Blank, or not yet approved in Wati, and every screen offers the password alone.",
    default: "",
  },
  {
    key: "auth.otp.whatsappTemplateNamespace",
    type: "text",
    category: "auth",
    label: "WhatsApp template namespace",
    description: "The namespace Meta assigned the WhatsApp Business account the template lives in, alongside the template name above.",
    default: "",
  },
  {
    key: "auth.otp.whatsappTemplateLanguage",
    type: "text",
    category: "auth",
    label: "WhatsApp template language code",
    description: "The language the WhatsApp template was approved in, e.g. \"en\". Sending the wrong code is refused by Meta rather than sent in the wrong language.",
    default: "en",
  },
  {
    key: "auth.otp.whatsappIntegratedNumber",
    type: "text",
    category: "auth",
    label: "WhatsApp business number",
    description: "The WhatsApp Business number MSG91 has integrated for this account, in international format with no leading +. A code cannot go out over WhatsApp without one.",
    default: "",
  },
  {
    key: "payments.modes",
    type: "structured",
    category: "payments",
    label: "Payment modes",
    description:
      "How money is received. The first is the default on the form. Two of them are not money arriving at all: an adjustment settles a bill against something already on the account, and a credit note settles it against goods returned or a claim allowed. Both close a bill the same way a transfer does, and leaving them off the list is how they get recorded as cash that nobody can find in the bank.",
    default: ["Bank transfer", "UPI", "Cheque", "Cash", "Adjustment", "Credit note"],
  },
  {
    key: "payments.referenceRequiredModes",
    type: "structured",
    category: "payments",
    label: "Modes needing a reference",
    description:
      "Modes that cannot be CONFIRMED without a UTR, cheque number or equivalent. Empty by default, so a reference is asked for and never demanded: accounts confirm money they are already looking at in the bank statement, so the entry is the cross-check and the string is a convenience for finding it again. Refusing the save turned a receipt somebody could see into one nobody could record. Naming a mode here brings the old rule back for it, and it is asked of whoever asserts the money arrived - never of a telecaller repeating what a customer said.",
    default: [],
  },
  {
    key: "accountsSla.enabled",
    type: "boolean",
    category: "payments",
    label: "Accounts approval deadline",
    description:
      "When on, anything waiting on the accounts team — an order to approve, a payment to confirm, a credit note or an order change to decide — that is still waiting after the deadline below is reported to the admins, put on HQ's Accounts deadlines page, and the accounts team is asked for a reason until it is decided.",
    default: true,
  },
  {
    key: "accountsSla.hours",
    type: "integer",
    category: "payments",
    label: "Deadline (working hours)",
    description:
      "How many working hours accounts have to decide something before the admins are told. Sundays (or whichever days are not in the working week) and company holidays are not counted.",
    default: 24,
    min: 1,
    max: 240,
  },
  {
    key: "accountsSla.clock",
    type: "text",
    category: "payments",
    label: "How working hours are counted",
    description:
      "working_days: every hour of a working day counts (Saturday 4 pm is due Monday 4 pm). office_hours: only the hours between shift start and shift end count, so 24 hours of a ten-hour shift is two and a half days.",
    default: "working_days",
    options: ["working_days", "office_hours"],
  },
  {
    key: "accountsSla.escalateEveryHours",
    type: "integer",
    category: "payments",
    label: "Tell the admins again every (working hours)",
    description:
      "After the first notice, the admins are told again each time something has waited this many further working hours, with the accounts team's latest reason. 0 tells them once only.",
    default: 24,
    min: 0,
    max: 240,
  },
  {
    key: "accountsSla.includeHeldPayments",
    type: "boolean",
    category: "payments",
    label: "Count held payments",
    description:
      "A held payment is one somebody in accounts is already looking for in the bank statement. Off, holds are left to their own ageing on the payments queue; on, a hold past the deadline is reported like any other payment.",
    default: false,
  },
  {
    key: "payments.confirmationAgeWarningHours",
    type: "integer",
    category: "payments",
    label: "Confirmation age warning",
    description:
      "Hours after which a reported payment still waiting on accounts is flagged on the queue. The customer has been left alone on the strength of it, so it going stale is a problem worth showing.",
    default: 24,
    min: 1,
    max: 720,
  },
  {
    key: "payments.datedModes",
    type: "structured",
    category: "payments",
    label: "Modes that carry a date of their own",
    description:
      "Modes where the instrument has a date written on it, separate from the day we received it. A cheque handed over on the 3rd and dated the 20th cannot reach the bank until the 20th, and those are two different facts - collapsing them into one loses whichever answer somebody needed. The date may be in the past or the future: one dated last week should have been banked already, and one dated next month is a customer who must not be chased until then.",
    default: ["Cheque"],
  },
  {
    key: "payments.holdStaleDays",
    type: "integer",
    category: "payments",
    label: "When a held payment starts to look forgotten",
    description:
      "Days after which a payment accounts have put on hold is flagged on their own list. A hold does NOT expire - it was somebody's decision and only somebody undoes it - so this is the whole of what stops one being forgotten. The customer behind it is getting no calls and no messages the entire time, which is exactly what makes an old hold expensive.",
    default: 7,
    min: 1,
    max: 90,
  },
  {
    key: "payments.matchWindowDays",
    type: "integer",
    category: "payments",
    label: "How far back to look for the same money",
    description:
      "When accounts record a payment from the bank statement, how many days back to search the customer's own reported and held receipts for the same money. A telecaller writes down what the customer said days before the transfer shows up on a statement, so too short a window offers no match and the payment gets recorded twice.",
    default: 45,
    min: 1,
    max: 365,
  },
  {
    key: "payments.matchTolerancePercent",
    type: "integer",
    category: "payments",
    label: "How far off an amount can be and still be the same money",
    description:
      "A customer says fifty thousand and fifty thousand and forty rupees of bank charges arrive. Anything inside this percentage is offered as a possible match rather than hidden - it is offered, never applied, and the amount that counts is always the one accounts entered from the statement. Zero means only an exact amount is ever suggested.",
    default: 2,
    min: 0,
    max: 25,
  },
  {
    key: "payments.vendorPayoutDays",
    type: "structured",
    category: "payments",
    label: "Days vendor payments go out",
    description:
      "The weekdays accounts pay suppliers on, in IST. A purchase is planned for the first of these on or after its due date, and the Vendor payouts calendar refuses a payout dragged onto any other day. Tuesday and Friday by default. Changing the days moves every payout planned for a day still to come that is no longer a payment day to the next one that is, unless somebody chose that day by hand.",
    default: ["Tuesday", "Friday"],
  },
  {
    key: "payments.cashflowLookbackMonths",
    type: "integer",
    category: "payments",
    label: "How far back a customer's paying habit is read",
    description:
      "Cash flow predicts when each open bill will be paid from how that customer has actually paid - the average days from bill to confirmed money over this many months - never from the credit term on the bill. Longer is steadier; shorter follows a customer who has changed.",
    default: 12,
    min: 1,
    max: 36,
  },
  {
    key: "payments.cashflowMinPayments",
    type: "integer",
    category: "payments",
    label: "Payments needed before a customer has a habit of their own",
    description:
      "Below this many confirmed payments in the window, a customer's bills are predicted from the company's average instead, and every such prediction says so.",
    default: 3,
    min: 1,
    max: 50,
  },
  {
    key: "payments.vendorDefaultCreditDays",
    type: "integer",
    category: "payments",
    label: "Supplier credit days when none is recorded",
    description:
      "How many days after the purchase a supplier's bill falls due, where the supplier's own record in the ERP names no credit days. Zero means due on the day of purchase.",
    default: 30,
    min: 0,
    max: 365,
  },

  /* ------------------------------------------------ bank statement management */
  {
    key: "bankStatements.enabled",
    type: "boolean",
    category: "payments",
    label: "Read bank statement PDFs with AI",
    description:
      "Accounts → Bank statement management sends each uploaded PDF to OpenAI to read its lines. Off, the upload is refused and says so. Needs the OpenAI key on the Admin Console.",
    default: true,
  },
  {
    key: "bankStatements.model",
    type: "text",
    category: "payments",
    label: "Bank statement reading model",
    description: "The OpenAI model that reads a statement PDF into lines. It must accept PDF files.",
    default: "gpt-5-mini",
  },
  {
    key: "bankStatements.pdfRetentionDays",
    type: "integer",
    category: "payments",
    label: "Days a statement PDF is kept",
    description:
      "An uploaded bank statement PDF is kept this many days so a line can be checked against it, then deleted by the hourly clean-up. The lines read from it are kept for good.",
    default: 7,
    min: 1,
    max: 90,
  },
  /* ----------------------------------------------------------- Tally */
  {
    key: "tally.enabled",
    type: "boolean",
    category: "payments",
    label: "Read Tally",
    description:
      "Every half hour MahekOne reads the ledgers, vouchers and stock items from TallyPrime on the office PCs, over Tailscale. Reading writes nothing to Tally (only Confirm creates the bill in Tally does, and only when it is on). Off, the sync does nothing and says so.",
    default: true,
  },
  {
    key: "tally.settleSuppliers",
    type: "boolean",
    category: "payments",
    label: "Settle supplier bills from Tally",
    description:
      "After each read, every purchase bill of a supplier linked to Tally is marked paid, or part paid, so that what is still to pay comes to Tally's balance for that supplier. Payments a person recorded are never changed. Off, bills change only when somebody presses Match to Tally.",
    default: true,
  },
  {
    key: "tally.hosts",
    type: "text",
    category: "payments",
    label: "Tally PCs, in order",
    description:
      "The Tally PCs' Tailscale addresses as host:port, separated by commas. The first that answers is read, so put the PC that holds the books first and the others as standbys.",
    default: "100.113.96.54:9000, 100.125.119.81:9000",
  },
  {
    key: "tally.readFrom",
    type: "text",
    category: "payments",
    label: "Read Tally from (India time)",
    description:
      "The half-hourly cycle reads Tally only between this time and the next one, 24-hour clock, e.g. 10:00 — the hours the office PCs are on. Outside them nothing is asked and nothing is recorded. Read Tally now works at any hour. Blank, or a time that cannot be read, means read round the clock.",
    default: "10:00",
  },
  {
    key: "tally.readUntil",
    type: "text",
    category: "payments",
    label: "Read Tally until (India time)",
    description:
      "The last time of day the half-hourly cycle reads Tally, 24-hour clock, e.g. 17:30. The cycle runs at 7 and 37 minutes past each hour, so with 17:30 the last read is at 17:07.",
    default: "17:30",
  },
  {
    key: "tally.company",
    type: "text",
    category: "payments",
    label: "Tally company",
    description:
      "The company to read, exactly as Tally names it. Blank reads whichever open company has the newest books — this year's, not last year's left open beside it.",
    default: "",
  },
  {
    key: "tally.otherCompanies",
    type: "text",
    category: "payments",
    label: "Other Tally companies to read",
    description:
      "Companies kept beside the main one, separated by commas, as Tally names them (the start of the name is enough). Each is read when it is open in Tally, for Money in and out only. None of these is ever taken as the main company, so a bill is never created in one.",
    default: "MELODY MARKETING",
  },
  {
    key: "expenses.adjustPercent",
    type: "decimal",
    category: "payments",
    label: "Expense matching: difference Accounts may adjust (% of the bank amount)",
    description:
      "When a bank payment and its expense differ by a genuine rounding or bank charge, Accounts may record the difference with a reason — up to this share of the bank amount, and never more than the rupee limit below, counting every adjustment on that payment together. Anything larger needs the Admin Head.",
    default: 2,
    min: 0,
    max: 10,
  },
  {
    key: "expenses.adjustCapPaise",
    type: "integer",
    category: "payments",
    label: "Expense matching: largest difference Accounts may adjust (paise)",
    description: "The rupee ceiling on adjustments to one bank payment, whatever its size. In paise: 10,000 is ₹100.",
    default: 10_000,
    min: 0,
  },
  {
    key: "expenses.matchWindowDays",
    type: "integer",
    category: "payments",
    label: "Expense matching: days either side to look for the payment",
    description: "Payments suggested for an expense are those this many days before or after the date it was spent.",
    default: 45,
    min: 1,
    max: 400,
  },
  {
    key: "expenses.matchFrom",
    type: "text",
    category: "payments",
    label: "Expense matching: Tally payments from this date",
    description:
      "Accounts → Expenses → Payments to match lists Tally payments from this date (YYYY-MM-DD). Blank: from the day the first expense was entered, because a payment from before anybody entered expenses here is not missing one.",
    default: "",
  },
  {
    key: "expenses.regularBillCategories",
    type: "text",
    category: "payments",
    label: "Regular bills: categories to look in",
    description:
      "Accounts → Expenses → Regular bills finds ledgers of these categories that Tally shows paid every month. Category or subcategory codes, separated by commas. Any other ledger can be added on the screen.",
    default: "EXP-01, EXP-02, EXP-09, EXP-07-01, EXP-22-03",
  },
  {
    key: "expenses.regularBillMaxPerMonth",
    type: "integer",
    category: "payments",
    label: "Regular bills: most payments in a month",
    description:
      "A ledger paid more often than this in any month is ordinary spending, not a regular bill.",
    default: 4,
    min: 1,
    max: 31,
  },
  {
    key: "expenses.regularBillHigherPercent",
    type: "integer",
    category: "payments",
    label: "Regular bills: higher than usual by (percent)",
    description:
      "Accounts are told when a regular bill comes to this much more than its usual amount. A bill whose last months differ by more than this has no usual amount.",
    default: 25,
    min: 1,
    max: 1000,
  },
  {
    key: "expenses.regularBillGraceDays",
    type: "integer",
    category: "payments",
    label: "Regular bills: days of grace",
    description:
      "A regular bill is late this many days after the day it is usually paid by.",
    default: 2,
    min: 0,
    max: 28,
  },
  {
    key: "expenses.managerApprovalCapPaise",
    type: "integer",
    category: "payments",
    label: "Expense limits: largest extra a manager may approve (paise)",
    description:
      "When an expense goes past its department's monthly limit, the person's manager on the org chart approves the extra amount — up to this much. A larger extra goes to Accounts or an administrator instead, either one. 0 means a manager may approve any amount. In paise: 500,000 is ₹5,000.",
    default: 0,
    min: 0,
  },
  {
    key: "expenses.approvalReminderHours",
    type: "integer",
    category: "payments",
    label: "Expense approvals: remind the approver after (hours)",
    description: "A request still waiting this many hours reminds whoever can approve it, and again every this many hours until it is decided. 0: no reminders.",
    default: 24,
    min: 0,
    max: 720,
  },
  {
    key: "expenses.aiMatching",
    type: "boolean",
    category: "payments",
    label: "Expense matching: let AI read the payments",
    description:
      "AI reads each Tally payment nothing explains yet, with the expenses entered around it, and suggests the match or drafts the missing expense. A person still confirms every one. Off: the same screens work from the rules alone, and nothing is sent to an AI provider.",
    default: true,
  },
  {
    key: "expenses.aiModel",
    type: "text",
    category: "payments",
    label: "Expense matching: OpenAI model",
    description: "Used when OpenAI answers. It must accept images, because it also reads bills. The Claude model is under AI.",
    default: "gpt-5-mini",
  },
  {
    key: "expenses.aiStrongConfidence",
    type: "integer",
    category: "payments",
    label: "Expense matching: how sure AI must be for a strong match (percent)",
    description:
      "Only strong matches are included in the one-press match. The amounts must also agree to the paisa, something besides the amount must agree, and no other expense may fit as well.",
    default: 85,
    min: 50,
    max: 100,
  },
  {
    key: "expenses.conflictEscalateDays",
    type: "integer",
    category: "payments",
    label: "Expense conflicts: go to the founders after (days)",
    description: "A conflict that has waited this many days with the same person or with Accounts goes to the founders by itself. 0: never.",
    default: 5,
    min: 0,
    max: 60,
  },
  {
    key: "tally.timeoutSeconds",
    type: "integer",
    category: "payments",
    label: "Seconds to wait for Tally",
    description:
      "How long one report may take before the PC is treated as not answering. A year of vouchers takes about two seconds; a PC that is off is known at once.",
    default: 60,
    min: 5,
    max: 240,
  },
  {
    key: "tally.salesVoucherTypes",
    type: "text",
    category: "payments",
    label: "Tally voucher types that are bills",
    description:
      "Which Tally voucher types are compared with MahekOne's bills, separated by commas. Cancelled and optional vouchers are never compared.",
    default: "Sales",
  },
  {
    key: "tally.amountTolerancePaise",
    type: "integer",
    category: "payments",
    label: "Difference ignored when comparing (paise)",
    description:
      "A Tally voucher and a MahekOne bill that differ by this much or less are the same amount. 100 is one rupee — the round off either side may put on a bill.",
    default: 100,
    min: 0,
    max: 100000,
  },
  {
    key: "tally.receiptsFrom",
    type: "text",
    category: "payments",
    label: "Compare Tally's receipts from this date",
    description:
      "Accounts → Tally → Receipts starts here (YYYY-MM-DD). Payments before October 2026 came from the sheet, which kept them another way.",
    default: "2026-10-01",
  },
  {
    key: "tally.receiptTolerancePaise",
    type: "integer",
    category: "payments",
    label: "Receipts this close are the same amount (paise)",
    description:
      "Tally's receipts are often in whole rupees and MahekOne's keep the paise. A receipt that differs by this much or less is the same amount. 500 is five rupees.",
    default: 500,
    min: 0,
    max: 100000,
  },
  {
    key: "tally.receiptSameDays",
    type: "integer",
    category: "payments",
    label: "Days apart the same receipt may be",
    description:
      "A Tally receipt and a payment here of the same amount are the same money when their dates are this many days apart or fewer.",
    default: 7,
    min: 0,
    max: 60,
  },
  {
    key: "tally.receiptNearDays",
    type: "integer",
    category: "payments",
    label: "Days apart a different amount may be",
    description:
      "A payment here of another amount is read as the same money, with its amount wrong, only when it is this many days or fewer from Tally's receipt. Also how close a receipt must be before Record a payment points at it.",
    default: 3,
    min: 0,
    max: 30,
  },
  {
    key: "tally.cashWarnPaise",
    type: "integer",
    category: "payments",
    label: "Cash box to be counted above (paise)",
    description:
      "Cash flow → Position asks for a cash box to be counted when Tally says it holds more than this and more than any other box. In paise: 50,000,000 is ₹5 lakh.",
    default: 50000000,
    min: 0,
    max: 100000000000,
  },
  {
    key: "tally.bankCheckDays",
    type: "integer",
    category: "payments",
    label: "Bank not checked for (days)",
    description:
      "Cash flow → Position says so when a bank account was reconciled in Tally before but not within this many days.",
    default: 45,
    min: 1,
    max: 3650,
  },
  {
    key: "tally.expectedByHour",
    type: "integer",
    category: "payments",
    label: "Tally should have answered by (hour)",
    description:
      "On a working day, if Tally has not been read since this hour (24-hour clock, India time), the Tally screen says so in red so somebody checks the PC is on and Tally is open.",
    default: 12,
    min: 0,
    max: 23,
  },
  {
    key: "tally.createBills",
    type: "boolean",
    category: "payments",
    label: "Confirm opens on Create in Tally",
    description:
      "Confirm on Bills to make in Tally always offers both: Create in Tally (MahekOne makes the Sales voucher with the next number and records the bill with it) and Made it in Tally myself (Accounts make it there and type its number). On, it opens on Create in Tally, and making one by hand asks why. It opens on the hand tab anyway when Tally was offline on its last read, a name is not linked, or the bill is Mylac. Off, it opens on the hand tab and asks no reason.",
    default: true,
  },
  {
    key: "tally.onlineWithinMinutes",
    type: "integer",
    category: "payments",
    label: "Tally counts as online for (minutes) after a good read",
    description:
      "Bills to make in Tally shows Tally online when it was read successfully this recently, and older than that as last read at a time. It is only a hint: Create in Tally asks Tally itself. Tally is read every 30 minutes in office hours, so 45 allows one late read.",
    default: 45,
    min: 5,
    max: 1440,
  },
  {
    key: "tally.handBillsWhileOnline",
    type: "text",
    category: "payments",
    label: "Made it in Tally myself while Tally is online",
    description:
      "Who may record a bill made in Tally by hand while Tally is online. everyone: any biller. managers: only the Accounts manager; anybody else uses Create in Tally. Either way anybody may when Tally is off, a name isn't linked yet, the bill was already made in Tally, or it is a Mylac bill — so billing never stops.",
    default: "everyone",
    options: ["everyone", "managers"],
  },
  {
    key: "tally.seenWithinMinutes",
    type: "integer",
    category: "payments",
    label: "Billed today: flag a bill Tally hasn't shown after (minutes)",
    description:
      "Accounts → Bills to make in Tally › Billed today marks a confirmed bill red when no read of Tally has found its number this long after it was confirmed — a number typed wrong, or a bill never actually saved in Tally. Tally is read every 30 minutes in office hours.",
    default: 120,
    min: 30,
    max: 1440,
  },
  {
    key: "tally.einvoiceDays",
    type: "integer",
    category: "payments",
    label: "Read e-invoice and e-way bill numbers for the last (days)",
    description:
      "Each read of Tally also asks for the sales bills of these last days in full, to bring back the e-invoice IRN, its acknowledgement number and date, and the e-way bill number once Accounts make them in Tally. 0 stops it. Larger asks Tally for more each half hour.",
    default: 10,
    min: 0,
    max: 60,
  },
  {
    key: "tally.billNumberFormat",
    type: "text",
    category: "payments",
    label: "Bill number series",
    description:
      "The bill numbers MahekOne gives, with {fy} for the financial year — MMI/{fy}/ numbers bills MMI/26-27/2199, MMI/26-27/2200 … and starts again at 1 each April.",
    default: "MMI/{fy}/",
  },
  {
    key: "tally.billVoucherType",
    type: "text",
    category: "payments",
    label: "Voucher type for bills",
    description:
      "The Tally voucher type a bill is created as, exactly as Tally names it.",
    default: "Sales",
  },
  {
    key: "tally.creditNoteVoucherType",
    type: "text",
    category: "payments",
    label: "Voucher type for credit notes",
    description: "The Tally voucher type an approved credit note is created as, exactly as Tally names it.",
    default: "Credit Note",
  },
  {
    key: "tally.creditNoteNumberFormat",
    type: "text",
    category: "payments",
    label: "Credit note number series",
    description: "{fy} becomes the financial year. The next number is one past the highest Tally holds in this series.",
    default: "CN/{fy}/",
  },
  {
    key: "tally.creditNoteLedger",
    type: "text",
    category: "payments",
    label: "Credit note (discount) ledger",
    description: "The Tally ledger a credit note is booked to. Blank: approved credit notes wait, and nothing is sent to Tally.",
    default: "",
  },
  {
    key: "tally.salesLedger",
    type: "text",
    category: "payments",
    label: "Sales ledger",
    description:
      "The Tally ledger every bill line is sold into, exactly as Tally names it.",
    default: "GST Sales",
  },
  {
    key: "tally.cgstLedger",
    type: "text",
    category: "payments",
    label: "CGST ledger",
    description:
      "Where the CGST half of a bill to a party in the company's own state goes.",
    default: "CGST Outward",
  },
  {
    key: "tally.sgstLedger",
    type: "text",
    category: "payments",
    label: "SGST ledger",
    description:
      "Where the SGST half of a bill to a party in the company's own state goes.",
    default: "SGST Outward",
  },
  {
    key: "tally.igstLedger",
    type: "text",
    category: "payments",
    label: "IGST ledger",
    description:
      "Where the GST of a bill to a party in another state goes.",
    default: "IGST Outward",
  },
  {
    key: "tally.roundOffLedger",
    type: "text",
    category: "payments",
    label: "Round off ledger",
    description:
      "Where the bill's rounding to the rupee goes.",
    default: "R/off",
  },
  {
    key: "tally.freightLedger",
    type: "text",
    category: "payments",
    label: "Freight ledger",
    description:
      "Where transport charged on a bill goes. Blank: a bill carrying transport is refused rather than created without it.",
    default: "",
  },
  {
    key: "tally.godown",
    type: "text",
    category: "payments",
    label: "Godown",
    description:
      "The Tally godown bills are sold from.",
    default: "Main Location",
  },
  {
    key: "tally.batch",
    type: "text",
    category: "payments",
    label: "Batch",
    description:
      "The Tally batch bill lines are taken from.",
    default: "Primary Batch",
  },
  {
    key: "tally.companyStateCode",
    type: "text",
    category: "payments",
    label: "Company's GST state code",
    description:
      "The first two digits of the company's GSTIN: a party in the same state is billed CGST and SGST, any other IGST. 27 is Maharashtra.",
    default: "27",
  },
  {
    key: "bankStatements.maxPdfMb",
    type: "integer",
    category: "payments",
    label: "Largest statement PDF (MB)",
    description: "A bank statement PDF larger than this is refused at upload. The page count does not matter — a long statement is read a few pages at a time. The server takes at most 32 MB in one upload.",
    default: 20,
    min: 1,
    max: 30,
  },
  {
    key: "bankStatements.lowConfidencePercent",
    type: "integer",
    category: "payments",
    label: "Flag a line read below this certainty (%)",
    description:
      "Where the AI says it is less sure than this of a line's figures, the line is highlighted before import and flagged after it, for a person to check against the PDF.",
    default: 80,
    min: 0,
    max: 100,
  },
  {
    key: "bankStatements.largeCreditPaise",
    type: "integer",
    category: "payments",
    label: "Flag money in above this with no match (paise)",
    description:
      "Money into a bank account above this, with nothing in MahekOne to explain it, is flagged for a person to look at. In paise: 5,00,00,000 is ₹5,00,000.",
    default: 50_000_000,
    min: 0,
  },
  {
    key: "bankStatements.matchWindowDays",
    type: "integer",
    category: "payments",
    label: "Days either side a bank line is matched within",
    description:
      "A bank line is suggested against a receipt, a payout or a Petty Cash transaction dated within this many days of it. A matching UTR or cheque number is suggested whatever the date.",
    default: 5,
    min: 0,
    max: 60,
  },

  /* --------------------------------------------------------------- targets */
  {
    key: "targets.defaultMethod",
    type: "text",
    category: "targets",
    label: "Default target method",
    description: "How an unset monthly target is filled automatically.",
    default: "trailing-average",
    options: ["trailing-average", "last-month", "fixed"],
  },
  {
    key: "targets.trailingMonths",
    type: "integer",
    category: "targets",
    label: "Trailing months",
    description: "Months of achievement averaged for a defaulted target.",
    default: 3,
    min: 1,
    max: 24,
  },
  {
    key: "targets.defaultUpliftPercent",
    type: "decimal",
    category: "targets",
    label: "Default uplift percentage",
    description: "Applied on top of the computed default target.",
    default: 0,
    min: -100,
    max: 500,
  },
  {
    key: "targets.proRateNewCustomers",
    type: "boolean",
    category: "targets",
    label: "Pro-rate new customers",
    description: "Scale the first month's target by the portion of the month they existed.",
    default: true,
  },

  /* ------------------------------------------------------ salesman scoring */
  /*
   * The six weights. They must total 100, which `checkConsistency` enforces —
   * a score "out of 100" computed from weights totalling 95 is a different
   * number wearing the same label, and nothing on any screen would say so.
   */
  {
    key: "performance.weightRevenue",
    type: "integer",
    category: "performance",
    label: "Weight: revenue",
    description:
      "How many of the hundred points revenue is worth. It is the largest single weight and deliberately not the only one - a salesman measured on rupees alone is rewarded for a price rise he had no part in.",
    default: 35,
    min: 0,
    max: 100,
  },
  {
    key: "performance.weightVolume",
    type: "integer",
    category: "performance",
    label: "Weight: volume",
    description:
      "How many points litres sold are worth. This is the half of the score a price revision cannot move, which is the whole reason it sits beside revenue.",
    default: 20,
    min: 0,
    max: 100,
  },
  {
    key: "performance.weightMix",
    type: "integer",
    category: "performance",
    label: "Weight: product mix",
    description:
      "How many points selling the strategic products is worth. Without it the easy-selling lines carry the month and Universal, PU and Nano are nobody's problem.",
    default: 20,
    min: 0,
    max: 100,
  },
  {
    key: "performance.weightNewCustomers",
    type: "integer",
    category: "performance",
    label: "Weight: new customers",
    description:
      "How many points acquisition is worth. It stops an excellent score being reachable by billing the same book harder every month.",
    default: 10,
    min: 0,
    max: 100,
  },
  {
    key: "performance.weightCollection",
    type: "integer",
    category: "performance",
    label: "Weight: collection",
    description:
      "How many points collected money is worth. A sale that is never paid for is not a sale, and this is where that shows up in the score.",
    default: 10,
    min: 0,
    max: 100,
  },
  {
    key: "performance.weightActivity",
    type: "integer",
    category: "performance",
    label: "Weight: activity",
    description:
      "How many points visits and calls are worth. The smallest weight on purpose - it measures effort rather than result, and a score that pays well for effort is one people learn to farm.",
    default: 5,
    min: 0,
    max: 100,
  },
  {
    key: "performance.maxAchievementPercent",
    type: "integer",
    category: "performance",
    label: "Scoring ceiling",
    description:
      "The most any one component may score, as a percentage of its target. 400% of a small revenue target would otherwise pay out more than every other component put together. The ceiling applies to the SCORE only - the screens print the real achievement beside it.",
    default: 120,
    min: 100,
    max: 300,
  },
  {
    key: "performance.mixScoreAtMinimum",
    type: "integer",
    category: "performance",
    label: "Mix: what the minimum share pays",
    description:
      "What a product category earns when its share lands exactly on the minimum, as a percentage of what that category is worth. Below the minimum it falls away to nothing; above it, it climbs to the target.",
    default: 60,
    min: 0,
    max: 100,
  },
  {
    key: "performance.mixScoreAtTarget",
    type: "integer",
    category: "performance",
    label: "Mix: what the target share pays",
    description: "What a product category earns when its share lands on the target.",
    default: 100,
    min: 0,
    max: 200,
  },
  {
    key: "performance.mixScoreAtStretch",
    type: "integer",
    category: "performance",
    label: "Mix: what the stretch share pays",
    description:
      "What a category earns at or above its stretch share. Above 100 it rewards exceptional depth in one line; the mix component as a whole is still capped at 100%, so stretch can never pay for another category being absent.",
    default: 110,
    min: 0,
    max: 200,
  },
  {
    key: "performance.ratingBands",
    type: "structured",
    category: "performance",
    label: "Rating bands",
    description:
      "The word printed beside the score. Read highest first, so the lowest band catches everything beneath the one above it.",
    default: [
      { min: 90, label: "Excellent" },
      { min: 80, label: "Very good" },
      { min: 70, label: "Good" },
      { min: 60, label: "Needs improvement" },
      { min: 0, label: "Poor" },
    ],
  },
  {
    key: "performance.volumeDivergencePoints",
    type: "integer",
    category: "performance",
    label: "Revenue-vs-volume divergence",
    description:
      "How many percentage points volume may sit below revenue before the month is flagged. Revenue at target with volume well under it means the money came from the price list rather than from selling more - which is the single most important thing this module was built to make visible, and the month in which somebody would otherwise be congratulated.",
    default: 10,
    min: 0,
    max: 100,
  },
  {
    key: "performance.paceWarningPercent",
    type: "integer",
    category: "performance",
    label: "Pace warning",
    description:
      "How far behind the month's own pace revenue may fall before it is flagged, as a percentage of the elapsed share of working days. At 80, a salesman half way through the working month is flagged below 40% of target. Measured in WORKING days, so a fortnight with three holidays does not read as a slow start.",
    default: 80,
    min: 0,
    max: 100,
  },
  {
    key: "performance.newCustomerBasis",
    type: "text",
    category: "performance",
    label: "What makes a customer new",
    description:
      "Whether a customer counts as won on their first order or on their first bill. Creating a lead never counts either way - a name in a list is not a customer, and counting it would make the acquisition target reachable from a desk.",
    default: "first-order",
    options: ["first-order", "first-bill"],
  },
  {
    key: "performance.revisionReasons",
    type: "structured",
    category: "performance",
    label: "Why a target was revised",
    description:
      "The reasons a manager may pick from when changing a published target. A list rather than free text, because the question people actually ask months later is which targets moved for a price revision and which moved because somebody was struggling.",
    default: [
      "Price revision",
      "Territory change",
      "Product discontinued",
      "New product launch",
      "Customer transferred",
      "Salesman transferred",
      "Market disruption",
      "Correction",
    ],
  },

  /* ------------------------------------------------------- the owner's five */
  /*
   * The health bands. `dormant` is deliberately absent: it IS
   * `inactive.cycleMultiplier`, which is the one threshold the source document
   * states precisely and the point at which `customers.status` becomes
   * inactive. A second dormant number would be two answers to "has this
   * customer gone quiet", and the day they drift the Call Log is chasing
   * somebody the owner's screen has written off.
   */
  {
    key: "health.atRiskCycleMultiplier",
    type: "decimal",
    category: "owner",
    label: "At risk after",
    description:
      "How many of the customer's OWN buying cycles may pass before they are called at risk. A fortnightly buyer and a twice-a-year buyer are both a quarter late at 1.25 of their own cycle; a flat 30/60/90 would call the first lost and the second fine. Must sit below the inactive multiplier, which is where dormant begins.",
    default: 1.25,
    min: 1,
    max: 10,
  },
  {
    key: "health.lostCycleMultiplier",
    type: "decimal",
    category: "owner",
    label: "Lost after",
    description:
      "Beyond this many of their own cycles a customer is treated as lost rather than dormant. It changes no other screen - dormant is already where the inactive flag falls - but it separates somebody worth one more call from somebody worth a campaign.",
    default: 3.0,
    min: 1,
    max: 20,
  },
  {
    key: "owner.conversionWindowDays",
    type: "integer",
    category: "owner",
    label: "Conversion window",
    description:
      "How long a lead has to place its first order before the cohort it belongs to stops waiting for it. Conversion is measured by COHORT - the leads created in a month, and how many of them ordered within this window - because dividing this month's first orders by this month's leads asks a lead created on the 29th to have ordered by the 31st.",
    default: 90,
    min: 1,
    max: 730,
  },
  {
    key: "owner.frequencyMediumOrders",
    type: "integer",
    category: "owner",
    label: "Medium frequency from",
    description: "Orders in the period at which a customer stops being low frequency.",
    default: 4,
    min: 1,
    max: 100,
  },
  {
    key: "owner.frequencyHighOrders",
    type: "integer",
    category: "owner",
    label: "High frequency from",
    description: "Orders in the period at which a customer counts as high frequency.",
    default: 8,
    min: 1,
    max: 200,
  },
  {
    key: "owner.conversionTargetPercent",
    type: "decimal",
    category: "owner",
    label: "Conversion rate target",
    description:
      "The lead-to-order conversion the owner expects. Below it the dashboard raises an alert - it is the only one of the five KPIs with an absolute target rather than a comparison against the period before.",
    default: 15,
    min: 0,
    max: 100,
  },
  {
    key: "owner.kpiAlertChangePercent",
    type: "decimal",
    category: "owner",
    label: "Movement worth an alert",
    description:
      "How far a KPI must move against the period before it to be worth saying out loud. Too low and every month raises six alerts, which is the same as raising none.",
    default: 10,
    min: 0,
    max: 100,
  },

  /* ------------------------------------------------- the founder's margins */
  {
    key: "margins.healthyAtOrAbove",
    type: "decimal",
    category: "owner",
    label: "Healthy margin from",
    description:
      "A line, product or customer earning at least this margin % (margin over sales after discount, before GST) is drawn green on the founder's Margins desk.",
    default: 20,
    min: -100,
    max: 100,
  },
  {
    key: "margins.fairAtOrAbove",
    type: "decimal",
    category: "owner",
    label: "Fair margin from",
    description: "From this margin % up to the healthy line a row is drawn blue. Below it is thin.",
    default: 12,
    min: -100,
    max: 100,
  },
  {
    key: "margins.thinAtOrAbove",
    type: "decimal",
    category: "owner",
    label: "Thin margin from",
    description: "From this margin % up to the fair line a row is drawn amber. Anything below it is drawn red.",
    default: 8,
    min: -100,
    max: 100,
  },
  {
    key: "margins.floorPercent",
    type: "decimal",
    category: "owner",
    label: "Margin floor",
    description:
      "A billed line earning less than this margin % is counted as under the floor and raised on the Margins desk. A line with no lot cost is never under it: its margin is unknown, not low.",
    default: 12,
    min: -100,
    max: 100,
  },
  {
    key: "margins.targetPercent",
    type: "decimal",
    category: "owner",
    label: "Company margin target",
    description: "The margin % the Margins desk measures the company and each salesman against.",
    default: 20,
    min: -100,
    max: 100,
  },
  {
    key: "margins.productDropPoints",
    type: "decimal",
    category: "owner",
    label: "Product margin drop worth an alert",
    description:
      "How many percentage points a product's margin must fall against the period before it to be raised on the Margins desk.",
    default: 5,
    min: 0,
    max: 100,
  },
  {
    key: "margins.customerDropPercent",
    type: "decimal",
    category: "owner",
    label: "Customer margin fall worth an alert",
    description:
      "How far, in percent, the margin ₹ of one of the twenty largest customers must fall against the period before it to be raised on the Margins desk.",
    default: 30,
    min: 0,
    max: 100,
  },

  /* ----------------------------------------------------------- working day */
  {
    key: "workingDay.shiftStart",
    type: "text",
    category: "working-day",
    label: "Shift start",
    description: "Local start of the telecalling shift, HH:MM.",
    default: "09:00",
  },
  {
    key: "workingDay.shiftEnd",
    type: "text",
    category: "working-day",
    label: "Shift end",
    description: "Local end of the telecalling shift, HH:MM.",
    default: "19:00",
  },
  {
    key: "workingDay.dayBoundaryHour",
    type: "integer",
    category: "working-day",
    label: "Day boundary hour",
    description:
      "The hour at which 'today' flips, in the working-day timezone. 0 is midnight — the day changes when the date does, which is what everybody outside the building means by the word. Raise it only if calls are logged after midnight and should count towards the shift that started the previous morning.",
    default: 0,
    min: 0,
    max: 23,
  },
  {
    key: "tasks.routineGraceMinutes",
    type: "integer",
    category: "working-day",
    label: "Grace time for routine tasks",
    description:
      "Minutes after a routine task's due time during which it can still be done. It shows as Grace time with the minute it will be missed, and is marked Missed only once these have passed. 15 at most; 0 turns grace time off.",
    default: 15,
    min: 0,
    max: 15,
  },
  {
    key: "workingDay.workingDays",
    type: "structured",
    category: "working-day",
    label: "Working days",
    description: "ISO weekday numbers, Monday is 1 and Sunday is 7.",
    default: [1, 2, 3, 4, 5, 6],
  },
  {
    key: "workingDay.timezone",
    type: "text",
    category: "working-day",
    label: "Timezone",
    description: "Every business date decision is evaluated in this zone.",
    default: "Asia/Kolkata",
  },

  /* ------------------------------------------------------------- reminders */
  {
    key: "reminders.rollForwardOnNonWorkingDays",
    type: "boolean",
    category: "reminders",
    label: "Roll forward on non-working days",
    description: "Move a reminder falling on a non-working day to the next working day.",
    default: true,
  },
  {
    key: "reminders.rescheduleWarningCount",
    type: "integer",
    category: "reminders",
    label: "Reschedule warning count",
    description: "Flag a reminder rescheduled at least this many times.",
    default: 3,
    min: 1,
    max: 50,
  },

  /* ------------------------------------------------------------ complaints */
  {
    key: "complaints.slaHours",
    type: "structured",
    category: "complaints",
    label: "Resolution SLA",
    description:
      "Hours to resolution by priority - Normal, Urgent and Critical are stored as medium, high and critical. `low` is no longer offered on any form and is kept for complaints that already carry it.",
    default: { low: 120, medium: 48, high: 24, critical: 8 },
  },
  {
    key: "complaints.defaultSeverity",
    type: "text",
    category: "complaints",
    label: "Default priority",
    description:
      "The priority a complaint takes when nobody picks one - on the sheet import, the handset, and any form that does not ask. Normal is `medium`, which is what every complaint raised before the field existed carries.",
    default: "medium",
    options: ["low", "medium", "high", "critical"],
  },
  {
    key: "interactions.maxNotesLength",
    type: "integer",
    category: "complaints",
    label: "Maximum note length",
    description:
      "Longest note accepted when logging an interaction. A dictated note is as long as the call was, so this is set well above anything typed.",
    default: 20000,
    min: 200,
    max: 100000,
  },
  {
    key: "interactions.followUpDefaultDays",
    type: "integer",
    category: "queue",
    label: "Follow-up call back after",
    description:
      "A Follow-up call no longer asks the telecaller for a date. It becomes a call-back reminder this many days ahead, moved on to the next working day if that lands on a day off - so the customer is never left with a follow-up nobody is reminded of. A date the customer actually named, supplied by the call assistant or HQ, is used as given.",
    default: 1,
    min: 0,
    max: 30,
  },
  {
    key: "interactions.paymentPromiseDefaultDays",
    type: "integer",
    category: "queue",
    label: "Promised payment date when none is given",
    description:
      "A Pay Promise no longer asks the telecaller for a payment date. Saved with none, the promise is dated this many days ahead (moved on to the next working day), so it still writes its payment reminder and still holds the customer back from collections until it passes. It is a stand-in, not something the customer said: a date they actually named, supplied by the call assistant or HQ, is used as given.",
    default: 3,
    min: 1,
    max: 30,
  },
  {
    key: "customers.defaultCreditDays",
    type: "integer",
    category: "bills",
    label: "Default credit days",
    description:
      "Shown on a customer's information tab where no per-customer value is set.",
    default: 30,
    min: 0,
    max: 180,
  },
  {
    key: "customers.birthdayHeadsUpDays",
    type: "integer",
    category: "interactions",
    label: "Birthday heads-up",
    description:
      "How many days ahead a contact's birthday is called out on the customer record, the call drawer and the customer list. 0 shows it on the day only.",
    default: 7,
    min: 0,
    max: 60,
  },
  {
    key: "dashboard.reminderOverdueFlagDays",
    type: "integer",
    category: "reminders",
    label: "Reminder red-flag age",
    description:
      "A reminder overdue by more than this many days is counted on the manager's red-flag strip.",
    default: 3,
    min: 1,
    max: 30,
  },
  {
    key: "dashboard.complaintUnresolvedFlagDays",
    type: "integer",
    category: "complaints",
    label: "Complaint red-flag age",
    description:
      "A complaint still open after this many days is counted on the manager's red-flag strip.",
    default: 5,
    min: 1,
    max: 60,
  },
  {
    key: "complaints.categories",
    type: "structured",
    category: "complaints",
    label: "Complaint categories",
    description:
      "The list offered wherever a complaint is raised - the Complaints dialog, the customer record and the call panel all read this, so they cannot drift apart. Edit it here rather than in code.",
    default: [...COMPLAINT_CATEGORIES],
  },

  /* -------------------------------------------------------------- products */
  {
    key: "products.frequentCount",
    type: "integer",
    category: "products",
    label: "Frequent products shown",
    description:
      "How many of a customer's regular products the order form offers before anybody searches. Enough to cover the usual order without becoming a list to read.",
    default: 6,
    min: 1,
    max: 24,
  },
  {
    key: "products.frequentRanking",
    type: "text",
    category: "products",
    label: "Frequent products ranked by",
    description:
      "Total orders puts their staples first and is stable week to week. Recency surfaces what they have moved onto, and reorders more often.",
    default: "orders",
    options: ["orders", "recency"],
  },
  {
    key: "products.starterListCount",
    type: "integer",
    category: "products",
    label: "Products offered before anybody searches",
    description:
      "The best sellers the picker shows when the search box is empty and the customer has no history of their own. The catalogue runs to two hundred SKUs, which is a search box's job rather than a list's - this is the handful worth offering unprompted. Zero shows nothing until something is typed.",
    default: 12,
    min: 0,
    max: 50,
  },
  {
    key: "products.priceSource",
    type: "text",
    category: "products",
    label: "Where a line's price comes from",
    description:
      "The product master arrived with no prices in it, so this is unanswered until somebody answers it. Until then an order is worth what the telecaller typed and nothing computes a value from the catalogue - a packing cost is the cost of an empty box, and valuing orders with it would put believable wrong numbers on every target screen. Not set: order value stays manual and the screens that would derive it say so.",
    default: "unset",
    options: ["unset", "manual", "product", "pricelist"],
  },
  {
    key: "products.searchOnOrderForms",
    type: "boolean",
    category: "products",
    label: "Product search on order forms",
    description:
      "Off, a telecaller can only pick from the frequent list - which is a deliberate constraint for a new team, and a wall for an experienced one.",
    default: true,
  },
  {
    key: "products.searchMinChars",
    type: "integer",
    category: "products",
    label: "Characters before the catalogue is searched",
    description:
      "One letter matches most of the catalogue, so the answer is a list nobody can read produced by the most expensive query in the app - trigram similarity plus a leading-wildcard match on eight columns. Two characters is where the answer starts being an answer. Raise it on a much larger catalogue; one means search from the first keystroke.",
    default: 2,
    min: 1,
    max: 5,
  },

  /* --------------------------------------------------------------- pricing */
  {
    key: "pricing.gstBp",
    type: "integer",
    category: "pricing",
    label: "GST on a price list, in basis points",
    description:
      "1800 is 18%. A list is stored ex-GST and printed inclusive, and this is the rate between the two where a document does not state its own. Every list Mahek has issued prints 18%; change this only if the law does.",
    default: 1800,
    min: 0,
    max: 5000,
  },
  {
    key: "pricing.defaultValidityDays",
    type: "integer",
    category: "pricing",
    label: "How long a list is valid, where the list does not say",
    description:
      "Mahek's own terms say 30 days from the effective date or until the next revision, whichever is earlier. What a list past this does - go on pricing, said as past its validity, or stop pricing - is pricing.expiredListsKeepPricing.",
    default: 30,
    min: 1,
    max: 365,
  },
  {
    key: "pricing.expiredListsKeepPricing",
    type: "boolean",
    category: "pricing",
    label: "Keep pricing from a list past its validity",
    description:
      "On, a published list past its validity days goes on pricing shops until it is replaced or withdrawn, and every screen says it is past its validity and still pricing. Off, a list past its validity stops pricing the day after - its shops fall to the next list that names them, or to none - and the screens say it has expired and is not pricing. A list ended by its successor or withdrawn stops pricing whatever this says. On is the shipped default so that no shop loses its prices the day this setting arrived.",
    default: true,
  },
  {
    key: "pricing.associateMaxDiscountBp",
    type: "integer",
    category: "pricing",
    label: "Discount a telecaller or salesman may give on their own",
    description:
      "Basis points: 300 is 3%. Above this the order form asks for a manager to authorise the discount and records who did. Zero, the shipped default, means every discount is somebody senior's decision - the sample lists state 3% and 2% under named conditions and nothing else, and the order sheet shows 10% being given with nobody's name against it.",
    default: 0,
    min: 0,
    max: 5000,
  },
  {
    key: "pricing.managerMaxDiscountBp",
    type: "integer",
    category: "pricing",
    label: "Discount a manager may authorise",
    description:
      "Basis points: 1000 is 10%. Above this only an admin may authorise. It has to sit at or above the associate ceiling, or an associate could give what a manager could not sign off.",
    default: 1000,
    min: 0,
    max: 10000,
  },
  {
    key: "pricing.parseConfidenceFloor",
    type: "integer",
    category: "pricing",
    label: "Confidence below which a parsed list waits for a person",
    description:
      "0 to 100. The parser scores how sure it is of a document - a clean text PDF in Mahek's own layout scores in the nineties, a photograph read by a model scores lower. Below this the document is marked as needing review rather than ready, and it is never published without somebody opening it either way.",
    default: 80,
    min: 0,
    max: 100,
  },
  {
    key: "pricing.derivationTolerancePaise",
    type: "integer",
    category: "pricing",
    label: "How far a derived list may drift from its rule, per can",
    description:
      "Paise. A list derived from a parent by a rule is checked against that rule on publish; a cell further out than this is flagged. 100 is one rupee, which is the rounding the office prints at.",
    default: 100,
    min: 0,
    max: 100000,
  },
  {
    key: "pricing.useListForOrderValue",
    type: "boolean",
    category: "pricing",
    label: "Price CRM order lines from the customer's list",
    description:
      "On, the order form fills each line's rate from the list that resolves for the customer and shows the order's worth; the telecaller can still change a rate inside their discount authority. Off, the form shows the list rate for reference and values nothing. It is separate from the products.priceSource switch on purpose - that one decides what the reports count an order as worth, and flipping it is a deliberate act that should follow, not precede, the lists being complete.",
    default: true,
  },
  {
    key: "pricing.oneListPerShop",
    type: "boolean",
    category: "pricing",
    label: "A shop is on one price list only",
    description:
      "On, an edit that would put a shop on a second price list is refused: adding who a list applies to, publishing a list or a change, or giving a shop its own list. The screen asks which list keeps the shop instead. Standard (the list for everybody) and a shop's special prices never count as a second list. Shops already on two lists keep pricing as before and are listed on Coverage to settle. Off, two lists may name one shop and the narrower one prices it.",
    default: true,
  },
  {
    key: "pricing.changes.makerChecker",
    type: "boolean",
    category: "pricing",
    label: "A price change is approved by somebody other than its maker",
    description:
      "On, whoever edited a price book cannot approve the change - somebody else on the Price Desk does, and the database refuses the same person in both seats. Off is for a desk run by one person, where a second pair of eyes does not exist; every approval still records who made and who approved it.",
    default: true,
  },
  {
    key: "pricing.changes.secondApproverAbovePaise",
    type: "integer",
    category: "pricing",
    label: "Monthly effect above which a change needs a second approver",
    description:
      "Paise a month, at the last months' volume of the book's shops: 10000000 is one lakh rupees. A change worth more than this, up or down, needs two approvers, neither of them its maker. Zero turns the money test off.",
    default: 10000000,
    min: 0,
    max: 1000000000,
  },
  {
    key: "pricing.changes.secondApproverDropPercent",
    type: "integer",
    category: "pricing",
    label: "Price cut, in percent, that needs a second approver",
    description:
      "Any one price cut deeper than this percent puts the whole change in front of a second approver - a cut is the move most often typed by mistake and the one a shop never gives back. Zero turns the test off.",
    default: 10,
    min: 0,
    max: 100,
  },
  {
    key: "pricing.changes.bigMovePercent",
    type: "integer",
    category: "pricing",
    label: "A price move larger than this percent is flagged",
    description:
      "Either way. A flag stops the change being sent until its maker fixes the price or writes why it is intended; the note travels to the approver.",
    default: 15,
    min: 1,
    max: 1000,
  },
  {
    key: "pricing.changes.typoFactor",
    type: "integer",
    category: "pricing",
    label: "How many times off the other books a price is a likely typo",
    description:
      "A price this many times more, or less, than the same product in every other live book is flagged as a likely slipped digit, with the nearest ten-times figure offered as the fix. 5 catches ₹625 typed for ₹6,258.",
    default: 5,
    min: 2,
    max: 100,
  },
  {
    key: "pricing.changes.effectVolumeMonths",
    type: "integer",
    category: "pricing",
    label: "Months of volume a change's money effect is measured on",
    description:
      "The effect of a change is its price moves times what the book's shops bought, as cans a month averaged over this many whole months.",
    default: 3,
    min: 1,
    max: 24,
  },
  {
    key: "pricing.ai.enabled",
    type: "boolean",
    category: "pricing",
    label: "Use AI to read, review and explain prices",
    description:
      "On, the Price Desk can describe a change in words, have it reviewed independently by OpenAI and Anthropic, get a second opinion before approving, and see a recommendation on special-price requests. AI never writes a price or approves anything: every figure is computed by code and every decision is a person's. Off, every screen works without it.",
    default: true,
  },
  {
    key: "pricing.ai.openaiModel",
    type: "text",
    category: "pricing",
    label: "OpenAI model for prices",
    description: "The OpenAI model that reads instructions and reviews changes. Needs the OpenAI key on Admin Console → Integrations.",
    default: "gpt-5-mini",
  },
  {
    key: "pricing.ai.anthropicModel",
    type: "text",
    category: "pricing",
    label: "Anthropic model for prices",
    description:
      "The Anthropic model that reviews changes independently of OpenAI - the two never see each other's answer, and a disagreement is shown rather than averaged. Needs the Anthropic key on Admin Console → Integrations.",
    default: "claude-sonnet-5-5",
  },
  {
    key: "meetings.ai.enabled",
    type: "boolean",
    category: "meetings",
    label: "Read meetings with AI",
    description:
      "On, a pasted or uploaded meeting is read by AI into its title, time, people, summary, decisions, action items and suggested tasks. Off, a meeting is saved with its words only and nothing is suggested. AI never adds a task: a suggestion waits in Tasks until somebody adds it.",
    default: true,
  },
  {
    key: "meetings.ai.provider",
    type: "text",
    category: "meetings",
    label: "Which AI reads meetings",
    description:
      "Anthropic (Claude) or OpenAI. If the chosen one has no key or cannot answer, the other is asked. Keys are on Admin Console → Integrations.",
    default: "anthropic",
    options: ["anthropic", "openai"],
  },
  {
    key: "meetings.ai.anthropicModel",
    type: "text",
    category: "meetings",
    label: "Anthropic model for meetings",
    description: "The Claude model that reads a meeting and answers Ask AI.",
    default: "claude-sonnet-5-5",
  },
  {
    key: "meetings.ai.openaiModel",
    type: "text",
    category: "meetings",
    label: "OpenAI model for meetings",
    description: "The OpenAI model that reads a meeting and answers Ask AI.",
    default: "gpt-5-mini",
  },
  {
    key: "meetings.suggest.dueDays",
    type: "integer",
    category: "meetings",
    label: "Days to do a suggested task",
    description: "When the meeting named no day, a suggested task is due this many days after the meeting. Whoever adds it can change it.",
    default: 2,
    min: 0,
    max: 30,
  },
  {
    key: "meetings.suggest.priority",
    type: "text",
    category: "meetings",
    label: "Priority of a suggested task",
    description: "When the meeting did not make it plain how urgent a task is.",
    default: "normal",
    options: ["urgent", "high", "normal", "low"],
  },
  {
    key: "meetings.read.maxChars",
    type: "integer",
    category: "meetings",
    label: "Longest meeting read",
    description: "Characters of a meeting's text sent to AI. A longer transcript is read up to here and the screen says so.",
    default: 200000,
    min: 5000,
    max: 600000,
  },
  {
    key: "pricing.overrides.reminderDays",
    type: "integer",
    category: "pricing",
    label: "Days before a special price ends that the desk is reminded",
    description: "The desk and whoever asked for it are told this many days before an override's end date, once.",
    default: 7,
    min: 0,
    max: 90,
  },
  {
    key: "pricing.today.expiringDays",
    type: "integer",
    category: "pricing",
    label: "A book expiring within this many days with nothing scheduled is on Today",
    description: "Price Desk Today lists a live book whose validity runs out within this many days and that has no change scheduled to follow it.",
    default: 14,
    min: 1,
    max: 120,
  },

  /* ---------------------------------------------------------- interactions */
  {
    key: "interactions.singleSelectOutcomes",
    type: "structured",
    category: "interactions",
    label: "Single-select outcomes",
    description:
      "Outcomes whose quick notes are one choice rather than several. A second pick replaces the first. Every outcome not listed here takes as many notes as apply.",
    default: ["no_order"],
  },

  /* ----------------------------------------------------------------- studio */
  {
    key: "studio.publishImmediately",
    type: "boolean",
    category: "attachments",
    label: "Studio: publish templates immediately",
    description:
      "On: whoever uploads a poster template publishes it to everybody in the Studio the moment every check passes — the artwork fits, every language it declares has its own wording and every one draws without overflow. Off: an uploaded template waits for somebody who approves designs, as before. Templates already published stay published either way.",
    default: true,
  },
  {
    key: "studio.whatsapp.number",
    type: "text",
    category: "attachments",
    label: "Studio: the WhatsApp number the Inbox is for",
    description:
      "The company WhatsApp number whose conversations the Studio's WhatsApp Inbox shows, digits with the country code. The Inbox only treats Kapso as connected when a LIVE (not sandbox) number in the Kapso project matches this one — a sandbox number is never shown as the company's WhatsApp. Changing it points the Inbox at a different number; conversations already stored stay readable.",
    default: "919137466424",
  },
  {
    key: "studio.inbox.posterTemplate",
    type: "text",
    category: "attachments",
    label: "Studio: the approved WhatsApp template a poster is sent with",
    description:
      "The NAME of an approved WhatsApp message template (as it is in Kapso) that has an IMAGE header and a body. WhatsApp does not let a free message or picture go to somebody who has not written in the last 24 hours; an approved template is the only way. With a name here, a poster's page can send the poster to such a customer as that template, and the chat then lives in the Inbox. Blank: that is off and only a customer who wrote in the last 24 hours can be sent a poster from the Studio.",
    default: "",
  },
  {
    key: "studio.inbox.posterTemplateLanguage",
    type: "text",
    category: "attachments",
    label: "Studio: language code of that template",
    description: "The language code the template was approved in, as Kapso shows it - for example en, en_US or hi.",
    default: "en",
  },
  {
    key: "studio.inbox.posterTemplateParams",
    type: "text",
    category: "attachments",
    label: "Studio: what fills the template's body variables, in order",
    description:
      "A comma-separated list for {{1}}, {{2}} ... of the template body: name (the person the poster greets), company (their business) and sender (the person sending it). Example: name,company. A template with no variables takes an empty list.",
    default: "name",
  },
  {
    key: "studio.productShare.template",
    type: "text",
    category: "attachments",
    label: "Studio: the approved WhatsApp template a product is shared with",
    description:
      "The NAME of the approved WhatsApp message template (as it is in Kapso) that Product Sharing in Upload & Bulk Forward sends. It must have an IMAGE header and a body whose {{1}} is the customer's name and {{2}} the product's name, in that order. Blank: Product Sharing sends nothing.",
    default: "product_sharing",
  },
  {
    key: "studio.productShare.templateLanguage",
    type: "text",
    category: "attachments",
    label: "Studio: language code of the product sharing template",
    description: "The language code the product sharing template was approved in, exactly as Kapso shows it - for example en_US.",
    default: "en_US",
  },
  {
    key: "studio.approvalByOrgChart",
    type: "boolean",
    category: "attachments",
    label: "Studio: route design approvals through the Org Chart",
    description:
      "Reserved for a later release and OFF. When approvals are switched on, the nearest person above the uploader on the CRM Org Chart who has been explicitly given Approve designs will be the one asked. Nothing reads this today: publishing is not held back, no request is made and nobody is notified, whichever way it is set.",
    default: false,
  },
  /* ----------------------------------------------------------- attachments */
  {
    key: "attachments.maxSizeMb",
    type: "integer",
    category: "attachments",
    label: "Maximum file size",
    description:
      "Megabytes per file. A photograph from a phone is usually under three; the ceiling is there to stop a video being attached by accident.",
    default: 5,
    min: 1,
    max: 50,
  },
  {
    key: "attachments.acceptedTypes",
    type: "structured",
    category: "attachments",
    label: "Permitted file types",
    description:
      "Checked against the bytes of the file, never its extension — anything can be renamed .jpg. A type removed here stops being accepted immediately; files already stored keep working.",
    default: ["image/jpeg", "image/png", "application/pdf"],
  },
  {
    key: "attachments.maxPerComplaint",
    type: "integer",
    category: "attachments",
    label: "Attachments per complaint",
    description:
      "Photographs and documents supporting one complaint. Six covers a pallet photographed from every side.",
    default: 6,
    min: 0,
    max: 20,
  },
  {
    key: "attachments.maxPerFollowUp",
    type: "integer",
    category: "attachments",
    label: "Attachments per payment follow-up",
    description:
      "Proof of payment against one follow-up attempt. Three covers a slip, a screenshot and a bank reference.",
    default: 3,
    min: 0,
    max: 20,
  },
  {
    key: "attachments.maxPerFeedback",
    type: "integer",
    category: "attachments",
    label: "Attachments per feedback message",
    description:
      "Screenshots on one report or one reply in its thread. Three covers the screen that is wrong, what was expected, and the error itself — which is usually the whole bug report.",
    default: 3,
    min: 0,
    max: 20,
  },
  {
    key: "attachments.removedRetentionDays",
    type: "integer",
    category: "attachments",
    label: "Keep a removed file for",
    description:
      "A file somebody takes off a record is kept this many days, so the Admin Console's recycle bin can put it back. After that its bytes are deleted and it cannot come back.",
    default: 90,
    min: 1,
    max: 3650,
  },
  {
    key: "releases.salesmanMinimumVersion",
    type: "text",
    category: "releases",
    label: "Salesman App: ask to update below",
    description:
      "Phones on a build older than this are marked behind on App releases and Handsets. Blank asks nobody. It is the office's floor, read by the console; a handset acts on it only from a build that reads it.",
    default: "",
  },
  {
    key: "releases.factoryMinimumVersion",
    type: "text",
    category: "releases",
    label: "Factory app: ask to update below",
    description:
      "Phones on a build older than this are marked behind on App releases and Handsets. Blank asks nobody.",
    default: "",
  },
  /*
   * ASKING A SALESMAN TO UPDATE, BY ITSELF.
   *
   * The handset puts the "new update" sheet in front of him on a launch or a
   * resume, recommended and never forced, and only at a safe moment — not at a
   * shop, not on a journey, not moving at a vehicle's speed, nothing half typed
   * (`mbos-app/src/engines/update-moment.ts`). These are the office's levers on
   * it. `mbos.` so the pull carries them to the phone.
   */
  {
    key: "mbos.update.remindAfterHours",
    type: "integer",
    category: "releases",
    label: "\"Remind me later\" waits",
    description:
      "Hours. After he presses Remind me later, the update is not offered again for at least this long — it comes back on the first launch or resume after, at a safe moment. Mahek asked for six: long enough that a morning's \"later\" lands in the evening, not at the next shop.",
    default: 6,
    min: 1,
    max: 72,
  },
  {
    key: "mbos.update.movingKmh",
    type: "integer",
    category: "releases",
    label: "Treat him as on the road above",
    description:
      "km/h, measured along the phone's last five minutes of positions. At or above this the update waits, even with no journey open — a salesman riding between shops without starting a journey is still on a bike. Walking is about five.",
    default: 10,
    min: 3,
    max: 60,
  },
  {
    key: "mbos.update.forVersion",
    type: "text",
    category: "releases",
    label: "The release these notes are for",
    description:
      "The version name of the Salesman App release the three settings below describe, as the phone shows it (1.20.0). They are applied only when the phone is offered exactly this version, so notes written for one release are never shown beside the next. Blank: no release is being announced, and an update is offered as soon as it is published.",
    default: "",
  },
  {
    key: "mbos.update.notes",
    type: "text",
    category: "releases",
    label: "What's new",
    description:
      "One line per change, in plain words — shown in the update sheet under \"What's new\". Three lines read well on a phone; five is the most shown.",
    default: "",
  },
  {
    key: "mbos.update.announceAt",
    type: "text",
    category: "releases",
    label: "Start asking from",
    description:
      "A date and time with its zone (2026-11-29T19:00:00+05:30). Before it the release is published but no phone is asked to install it — upload at two, announce at seven, after the field day. Blank: at once.",
    default: "",
  },
  {
    key: "mbos.update.rolloutPct",
    type: "integer",
    category: "releases",
    label: "Ask this share of salesmen first",
    description:
      "Per cent. Only this share of salesmen is asked to install the release; raise it to 100 once the first ones are fine. The same people are \"first\" for the whole rollout, so raising it only ever adds people.",
    default: 100,
    min: 0,
    max: 100,
  },
  {
    key: "attachments.orphanCleanupHours",
    type: "integer",
    category: "attachments",
    label: "Orphan cleanup window",
    description:
      "An upload starts the moment a file is chosen, so a form abandoned before saving leaves a file belonging to nothing. Swept after this many hours. Long enough that a telecaller interrupted mid-call still finds their file.",
    default: 24,
    min: 1,
    max: 720,
  },
  {
    key: "errors.retentionDays",
    type: "integer",
    category: "errors",
    label: "Keep server errors for",
    description:
      "Days a server error is kept on Admin Console → Server errors, where the code a person quotes from \"This screen could not be drawn\" is looked up. Older ones are removed nightly.",
    default: 30,
    min: 1,
    max: 365,
  },
  /* ------------------------------------------------- errors, and fixing them */
  {
    key: "errorFix.enabled",
    type: "boolean",
    category: "errors",
    label: "Read and act on errors",
    description:
      "Every error MahekOne catches is grouped into problems. On: each problem is read — by rule, or by Claude — and acted on by its kind (a code bug to GitHub, a wrong cached figure rebuilt, an outside service or a strained server told to the administrators). Off: errors are still kept and listed, and nothing is done with them.",
    default: true,
  },
  {
    key: "errorFix.autoFix",
    type: "boolean",
    category: "errors",
    label: "Ask Claude to write the fix",
    description:
      "A problem read as a code bug goes to GitHub with the label Claude's fix workflow starts on: Claude writes the fix and a test and opens a pull request. Nothing is ever merged automatically — a person reviews and merges. Off: the issue is opened for a developer, and Claude is asked only from the console.",
    default: true,
  },
  {
    key: "errorFix.autoRebuild",
    type: "boolean",
    category: "errors",
    label: "Rebuild a wrong cached figure by itself",
    description:
      "When a problem is read as a derived figure gone wrong (outstanding, buying cycles, follow-up stages, slow payers, order holds), rebuild it from the records at once, as Data health's button does. Off: the administrators are told and press the button. A figure that goes wrong again after a rebuild is treated as a code bug.",
    default: false,
  },
  {
    key: "errorFix.minOccurrences",
    type: "integer",
    category: "errors",
    label: "Read a problem after this many occurrences",
    description:
      "A problem nobody signed in has hit is read once it has happened this many times — one bot or one blip is not a fault. A problem a signed-in person hits is read at once.",
    default: 2,
    min: 1,
    max: 50,
  },
  {
    key: "errorFix.confidenceFloor",
    type: "integer",
    category: "errors",
    label: "Claude writes the fix only above this certainty",
    description:
      "How sure the read must be (0–100) that a problem is a code bug before Claude is asked without a person. Below it the issue is opened for a developer, and a platform administrator can still ask Claude from the console.",
    default: 50,
    min: 0,
    max: 100,
  },
  {
    key: "errorFix.dailyReadLimit",
    type: "integer",
    category: "errors",
    label: "AI reads a day",
    description: "At most this many problems are read by a model in one day (India time). Problems a rule can read cost nothing and are not counted.",
    default: 40,
    min: 0,
    max: 500,
  },
  {
    key: "errorFix.dailyFixLimit",
    type: "integer",
    category: "errors",
    label: "Fixes Claude is asked for a day",
    description:
      "At most this many times a day (India time) is Claude asked to write a fix, counting second attempts. Each is one run of the fix workflow on GitHub, paid from the Anthropic key there. Past it, issues are still opened and wait.",
    default: 5,
    min: 0,
    max: 50,
  },
  {
    key: "errorFix.maxAttempts",
    type: "integer",
    category: "errors",
    label: "Attempts per problem",
    description:
      "How many times Claude may be asked to fix one problem. A fix that went live and the error came back is a failed attempt: the issue reopens with the new evidence and Claude is asked again, until this many — then it waits for a person.",
    default: 2,
    min: 1,
    max: 5,
  },
  {
    key: "errorFix.quietHours",
    type: "integer",
    category: "errors",
    label: "Quiet hours before a fix counts",
    description:
      "After a fix goes live, the problem must not happen again for this many hours before it is called resolved and its GitHub issue closed.",
    default: 48,
    min: 1,
    max: 720,
  },
  {
    key: "errorFix.protectedPaths",
    type: "text",
    category: "errors",
    label: "Never sent to Claude",
    description:
      "Comma-separated pieces of an address, a route file, a table or a message. A problem matching any of them is read and sent to GitHub for a developer, never to Claude. The Live map and the handset's location tracking are here by the owner's standing order.",
    default: "/sales/live, live-map, mbos_positions, /api/mbos/positions, location-tracking, /mbos-control",
  },
  {
    key: "errorFix.browserErrors",
    type: "boolean",
    category: "errors",
    label: "Keep errors from browsers too",
    description:
      "Errors that happen in a browser — a screen that breaks after it loads, a button that throws — are sent back and kept beside the server's. They show no code to the person, so this is the only record of them.",
    default: true,
  },
  {
    key: "errorFix.model",
    type: "text",
    category: "errors",
    label: "Reading errors · OpenAI model",
    description: "The OpenAI model that reads a problem when Claude cannot answer. Claude is asked first (AI assistants → provider order).",
    default: "gpt-5-mini",
  },
  {
    key: "attachments.retentionDays",
    type: "integer",
    category: "attachments",
    label: "Retention after removal",
    description:
      "Days a removed attachment's bytes are kept before purging. 0 keeps them indefinitely. A payment proof may have accounting relevance long after somebody tidied it off a screen — confirm this with the business before lowering it.",
    default: 0,
    min: 0,
    max: 3650,
  },

  /* -------------------------------------------------------------- whatsapp */
  {
    key: "whatsapp.mode",
    type: "text",
    category: "whatsapp",
    label: "Mode (retired)",
    description:
      "No longer read. Sending through the WhatsApp API is switched on and off by the founder, on HQ's WhatsApp desk — a setting anybody holding the Settings screen could flip was the wrong home for that decision. Kept so a stored value still resolves.",
    default: "manual",
    options: ["manual", "automatic"],
  },
  {
    key: "whatsapp.contactsPerWeekLimit",
    type: "integer",
    category: "whatsapp",
    label: "Contact frequency limit",
    description: "Maximum messages to one customer within a rolling week.",
    default: 3,
    min: 0,
    max: 50,
  },
  {
    key: "whatsapp.unconfirmedExpiryHours",
    type: "integer",
    category: "whatsapp",
    label: "Unconfirmed copy expiry",
    description: "How long a copied-but-unconfirmed message waits before the sweep acts.",
    default: 12,
    min: 1,
    max: 168,
  },
  {
    key: "whatsapp.receiptsPollHourly",
    type: "boolean",
    category: "whatsapp",
    label: "Check missing delivery ticks every hour",
    description:
      "Every hour, ask Wati once about each message still showing one grey tick after the wait below. Ticks should come from Wati's webhook (switch on the delivered, read and failed events in Wati's webhook settings); this only catches the ones it missed. It counts as a background read, so it stops at the background cap. It used to read every recent number every hour, which spent the month's quota by 17 November 2026.",
    default: true,
  },
  {
    key: "whatsapp.receiptsCheckAfterHours",
    type: "integer",
    category: "whatsapp",
    label: "Check a missing tick after",
    description:
      "Hours a message may sit at one grey tick before the hourly check asks Wati about it, once. Long enough for the webhook to have brought the tick if it was coming.",
    default: 24,
    min: 1,
    max: 168,
  },
  {
    key: "whatsapp.chatTicksEveryMinutes",
    type: "integer",
    category: "whatsapp",
    label: "Refresh an open chat's ticks at most every",
    description:
      "Minutes between Wati reads when a chat is opened or left open. Each read is one API call per number.",
    default: 10,
    min: 1,
    max: 1440,
  },
  {
    key: "whatsapp.watiMonthlyQuota",
    type: "integer",
    category: "whatsapp",
    label: "Wati API calls a month",
    description:
      "The plan's monthly API quota. Growth is 10,000, reset on the 1st; unused calls do not carry over.",
    default: 10000,
    min: 100,
    max: 10000000,
  },
  {
    key: "whatsapp.watiBackgroundMonthlyCap",
    type: "integer",
    category: "whatsapp",
    label: "Background reads a month",
    description:
      "Most calls a month for background work: missing ticks and reply backfill. Sends, sign-in codes and chats being opened are never counted against it.",
    default: 1000,
    min: 0,
    max: 1000000,
  },
  {
    key: "whatsapp.watiBackgroundStopPercent",
    type: "integer",
    category: "whatsapp",
    label: "Stop background work at",
    description:
      "Per cent of the monthly quota after which background work stops for the month, to keep the rest for sends.",
    default: 80,
    min: 0,
    max: 100,
  },
  {
    key: "whatsapp.watiReadsPer10s",
    type: "integer",
    category: "whatsapp",
    label: "Wati reads per 10 seconds",
    description:
      "Most history, contact and template reads in any ten seconds. Wati publishes 10 for its message history.",
    default: 10,
    min: 1,
    max: 100,
  },
  {
    key: "whatsapp.watiSendsPer10s",
    type: "integer",
    category: "whatsapp",
    label: "Wati sends per 10 seconds",
    description:
      "Most messages sent in any ten seconds. Wati publishes 30 for template sends on Growth. A send over this waits its turn rather than failing.",
    default: 30,
    min: 1,
    max: 300,
  },
  {
    key: "whatsapp.watiAlertPercents",
    type: "text",
    category: "whatsapp",
    label: "Warn admins at",
    description:
      "Per cent of the monthly Wati quota at which platform admins are told, comma-separated. Each is said once a month.",
    default: "50,75,90",
  },
  {
    key: "whatsapp.autoConfirmAfterHours",
    type: "integer",
    category: "whatsapp",
    label: "Auto-confirm after",
    description:
      "0 means never auto-confirm. Defaulted off - auto-confirming asserts a message was sent when the system cannot know that.",
    default: 0,
    min: 0,
    max: 168,
  },

  /*
   * Dictation. These govern the microphone on every prose field in MahekOne,
   * not just the CRM's — it is a property of the text box rather than of an
   * app, and this is the only settings surface there is.
   */
  {
    key: "ai.provider",
    type: "text",
    category: "voice",
    label: "Which AI answers first",
    description:
      "Anthropic (Claude) or OpenAI, for every assistant that reads, writes or answers in words: the call and visit assistants, task drafting, Ask the CRM, Ask the docs, the ERP's readers and Ask, lead and bank-statement scans, price-list and Hire document reads. If the chosen one has no key or cannot answer, the other is asked. Hearing (voice to text), live voice interviews and search embeddings stay on OpenAI or Sarvam: Anthropic does not offer them. Meetings and the Price Desk keep their own choice. Keys are on Admin Console → Integrations.",
    default: "anthropic",
    options: ["anthropic", "openai"],
  },
  {
    key: "ai.anthropicModel",
    type: "text",
    category: "voice",
    label: "Claude model",
    description:
      "The Claude model every assistant uses when Anthropic answers. Each assistant's own model setting names the OpenAI model it uses when OpenAI answers.",
    default: "claude-sonnet-5-5",
  },
  {
    key: "voice.enabled",
    type: "boolean",
    category: "voice",
    label: "Dictate by voice",
    description:
      "Puts a microphone on every box where somebody writes a sentence. Off hides it everywhere immediately; nothing already typed is affected. The recording is never stored — it is transcribed and dropped.",
    default: true,
  },
  {
    key: "voice.maxSeconds",
    type: "integer",
    category: "voice",
    label: "Longest recording",
    description:
      "Recording stops itself here. Two minutes is a long note read aloud; the limit exists so a phone left in a pocket does not send ten minutes of a live call to a transcription provider.",
    default: 120,
    min: 10,
    max: 600,
  },
  {
    key: "voice.maxSizeMb",
    type: "integer",
    category: "voice",
    label: "Largest recording",
    description:
      "Megabytes of audio the server will accept. Opus speech runs about half a megabyte a minute, so this is a backstop against a browser that ignores the time limit rather than a limit anybody meets.",
    default: 15,
    min: 1,
    max: 50,
  },
  {
    key: "voice.transcriptionProvider",
    type: "text",
    category: "voice",
    label: "Who hears the speech",
    description:
      "Sarvam's saaras is built for Indian languages and code-mixed speech — Hindi with English words dropped in mid-sentence is what it is FOR, rather than something it copes with. Its synchronous endpoint refuses audio over 30 seconds, which is what the OpenAI fallback below is for.",
    default: "sarvam",
    options: ["sarvam", "openai"],
  },
  {
    key: "voice.fallbackToOpenai",
    type: "boolean",
    category: "voice",
    label: "Fall back to OpenAI",
    description:
      "Send the recording to OpenAI when Sarvam cannot take it — anything over its 30-second ceiling, and anything it refuses or fails on. This is what lets a telecaller record for a minute and still get a note back. Turning it off keeps every recording with Sarvam and caps them at 30 seconds, which is the setting for a deployment that wants audio kept inside India. It has no effect where there is no Sarvam key: OpenAI serves the whole feature on its own rather than switching itself off on behalf of a provider nothing was going to ask.",
    default: true,
  },
  {
    key: "voice.noiseSuppression",
    type: "boolean",
    category: "voice",
    label: "Browser noise suppression",
    description:
      "OFF by default, and deliberately. The browser turns this on unless told otherwise, and it is built for conference calls: it gates low-level signal, which is exactly what a whisper, a tired voice at the end of a shift, or somebody speaking quietly because the customer is still on the other line all look like. It removed the words along with the fan. Turn it on only for a floor loud enough that the noise costs more than the whispers.",
    default: false,
  },
  {
    key: "voice.autoGainControl",
    type: "boolean",
    category: "voice",
    label: "Automatic gain",
    description:
      "Lifts a quiet voice towards a usable level before it is ever encoded, which is the half of the problem noise suppression was making worse. On by default. Turn it off only if recordings come back pumping or breathing between words.",
    default: true,
  },
  {
    key: "voice.echoCancellation",
    type: "boolean",
    category: "voice",
    label: "Echo cancellation",
    description:
      "For a two-way call, where the far end coming back through the speaker has to be subtracted. Dictation has no far end, so this is off: it is a filter on the voice being recorded, buying nothing.",
    default: false,
  },
  {
    key: "voice.transcriptionModel",
    type: "text",
    category: "voice",
    label: "Sarvam model",
    description:
      "Sarvam's speech model. It is asked for the same audio twice — once to write down what was said, once for the English — so the two can be shown side by side and a bad translation can be caught against the sentence it came from.",
    default: "saaras:v3",
  },
  {
    key: "voice.openaiTranscriptionModel",
    type: "text",
    category: "voice",
    label: "OpenAI transcription model",
    description:
      "Used when OpenAI is the chosen provider, and whenever the fallback takes over. It writes the speech down in whatever language it was spoken in; the English is a second pass by the writing model below.",
    default: "gpt-4o-transcribe",
  },
  {
    key: "voice.languageModel",
    type: "text",
    category: "voice",
    label: "Writing model",
    description:
      "An OpenAI text model. It renders the transcript into English without summarising, and does the tightening and rewriting the person asks for.",
    default: "gpt-5-mini",
  },

  /* ------------------------------------------------ the call assistant
   *
   * The telecaller speaks about the call and the assistant proposes the form
   * it would have produced. It never saves anything; these decide how much it
   * is trusted to fill before it has to ask.
   */
  {
    key: "callIntel.enabled",
    type: "boolean",
    category: "voice",
    label: "Understand the call",
    description:
      "After a telecaller speaks or types about a call, suggest the outcome, dates, products and reminders it implies. Suggestions fill the call form for the telecaller to check — nothing is saved without them. Off removes the button everywhere immediately.",
    default: true,
  },
  /*
   * THE VISIT ASSISTANT — the call assistant's counterpart on the handset.
   * Its own switch, because the two are used by different people on different
   * devices and a team may want one without the other. It shares the call
   * assistant's confidence floor: "ask when less sure than" is one judgement
   * about how often a person should be asked, not two.
   */
  /*
   * THE TASK BRAIN — the Sales Dashboard's AI while a task is being set.
   * OpenAI only: it drafts a form from a sentence, says which customer field
   * each question is really asking for, and summarises what came back. Every
   * suggestion is a suggestion — nothing is assigned or written to a record
   * until a manager presses the button.
   */
  {
    key: "taskIntel.enabled",
    type: "boolean",
    category: "voice",
    label: "AI on task assignment",
    description:
      "On the Sales Dashboard's task builder: draft the questions from a description, suggest which customer field each answer should update, and summarise the answers. Needs an OpenAI key. Off hides every AI button on the Tasks screens.",
    default: true,
  },
  {
    key: "taskIntel.model",
    type: "text",
    category: "voice",
    label: "Task AI model",
    description: "The OpenAI model the task builder and the answer summary use.",
    default: "gpt-5-mini",
  },
  {
    key: "visitIntel.enabled",
    type: "boolean",
    category: "voice",
    label: "Understand the visit",
    description:
      "On the MBOS handset, after a salesman speaks or types about a visit, suggest the outcome, the day to come back, and the order, payment, complaint or sample the visit implies. Suggestions fill the visit for the salesman to check — nothing is saved without him. Off removes the button from every handset on its next sync.",
    default: true,
  },
  {
    key: "visitIntel.model",
    type: "text",
    category: "voice",
    label: "Visit assistant model",
    description:
      "The OpenAI model that reads a visit. Where OpenAI cannot answer, Sarvam is asked instead; where neither can, the salesman fills the visit as usual.",
    default: "gpt-5-mini",
  },
  /*
   * READING A VISITING CARD — the New lead form's scan button on the MBOS
   * handset. OpenAI only: reading a photograph needs a model that can see, so
   * unlike the assistants above there is no Sarvam fallback, and without an
   * OpenAI key the button is simply not drawn.
   */
  {
    key: "leadScan.enabled",
    type: "boolean",
    category: "voice",
    label: "Read a visiting card",
    description:
      "On the MBOS handset's New lead form, let a salesman photograph a visiting card, shop board or bill head and have the shop name, contact person, mobile, town, address and GSTIN filled in for him to check. The photographs are read and discarded, never stored. Off removes the button from every handset on its next sync.",
    default: true,
  },
  {
    key: "leadScan.model",
    type: "text",
    category: "voice",
    label: "Visiting card model",
    description:
      "The OpenAI model that reads the photographs. It must accept images.",
    default: "gpt-5-mini",
  },
  {
    key: "leadScan.maxImages",
    type: "integer",
    category: "voice",
    label: "Photos per scan",
    description:
      "How many photographs a salesman may send in one scan — a card's front and back and the shop board are three views of one business, read together.",
    default: 3,
    min: 1,
    max: 6,
  },
  /*
   * WHO READS FIRST, AND THE TRIAL THAT DECIDES IT. Sarvam is built for India
   * and may read a Marathi board better than OpenAI; that is a hypothesis, so
   * OpenAI stays first until the trial on Admin Console → Integrations says
   * otherwise. Sarvam first still falls back to OpenAI on any failure. See
   * `lib/services/read-trial-service.ts`.
   */
  {
    key: "leadScan.provider",
    type: "text",
    category: "voice",
    label: "Who reads the card first",
    description:
      "OpenAI reads the photographs and takes a second, closer look at a GSTIN it missed. Sarvam is built for Indian scripts; with it first, anything Sarvam fails on or finds nothing in goes to OpenAI, and a reading left in an Indian script is put into English by OpenAI. Change this only once the reading trial on Admin Console → Integrations shows Sarvam doing better. Sarvam keeps the photographs it is sent for its account's retention (eight days), where OpenAI is asked to keep none.",
    default: "openai",
    options: ["openai", "sarvam"],
  },
  {
    key: "leadScan.trial",
    type: "boolean",
    category: "voice",
    label: "Trial the other reader on every scan",
    description:
      "After a scan has been answered, read the same photographs with the provider that did not read them and record how the two compared, field by field — never what either read. The salesman waits for nothing extra. Off by default because it sends every card photo to a second company, and Sarvam keeps what it is sent for eight days; the results are on Admin Console → Integrations.",
    default: false,
  },
  {
    key: "readTrial.expenseBills",
    type: "integer",
    category: "voice",
    label: "Bills per reading trial",
    description:
      "How many of the latest expense bill photos one press of \"Read bills with both\" on Admin Console → Integrations sends to OpenAI and to Sarvam, to score each against the amount, bill number and date the salesman typed. A bill already in the trial is not read again. Each bill costs one read from each provider.",
    default: 20,
    min: 1,
    max: 100,
  },
  /*
   * FILLING A LEAD BY VOICE — the New lead form's "Speak about the shop" on
   * the MBOS handset. Reading words needs no eyes, so unlike the card scan it
   * takes the OpenAI-then-Sarvam ladder the visit assistant uses. How long a
   * recording may run is NOT here: it is `voice.maxSeconds`, the one ceiling
   * every microphone on the handset shares.
   */
  {
    key: "leadVoice.enabled",
    type: "boolean",
    category: "voice",
    label: "Fill a lead by voice",
    description:
      "On the MBOS handset's New lead form, let a salesman say everything he learned about a shop, in any language, and have every answer on the form filled in for him to check — the shop, the person, the number, the town, what they buy and how much, who they buy from, when to come back. Nothing is saved until he presses Add lead, and what he said is not stored. Off removes the button from every handset on its next sync.",
    default: true,
  },
  {
    key: "leadVoice.model",
    type: "text",
    category: "voice",
    label: "Lead by voice model",
    description:
      "The OpenAI model that reads what the salesman said into the form. Where OpenAI cannot answer, Sarvam is asked instead; where neither can, he fills the form as usual.",
    default: "gpt-5-mini",
  },
  {
    key: "callIntel.model",
    type: "text",
    category: "voice",
    label: "Call assistant model",
    description:
      "The OpenAI model that reads the call. Where OpenAI cannot answer, Sarvam is asked instead, and where neither can, the assistant still points at a form using what it has learned from past calls — and asks rather than fills.",
    default: "gpt-5-mini",
  },
  /*
   * THE LEAD CALLING DESK'S OWN ASSISTANT — Call 1/2/3's counterpart to the
   * call assistant above. Its own switch, because a team may want the ordinary
   * call assistant without this one: this reads a QUALIFICATION conversation
   * into whichever of the twelve desk answers the current call is asking for,
   * never an outcome. It shares the call assistant's own confidence floor
   * (`callIntel.confirmBelowPercent`) rather than a second number — how often
   * a person should be asked is one judgement, not two per feature.
   */
  {
    key: "leadCallIntel.enabled",
    type: "boolean",
    category: "voice",
    label: "Understand the lead calling desk's call",
    description:
      "After a telecaller speaks or types about a Call 1/2/3 qualification call, suggest answers for whichever of the twelve desk questions that call is currently asking. Suggestions fill the call's own form for the telecaller to check — nothing is saved without them. Off removes the button everywhere immediately.",
    default: true,
  },
  {
    key: "leadCallIntel.model",
    type: "text",
    category: "voice",
    label: "Lead calling desk assistant model",
    description:
      "The OpenAI model that reads a Call 1/2/3 conversation. Where OpenAI cannot answer, Sarvam is asked instead; where neither can, the telecaller fills the call as usual.",
    default: "gpt-5-mini",
  },
  /*
   * THE LEAD INTAKE FORM'S OWN ASSISTANT — the Calling Desk assistant's
   * counterpart for a lead that does not exist yet. Its own switch, because a
   * team may want one without the other. It reads a call into the Intake form's
   * boxes and proposes; it saves nothing, and the sales type is never one of
   * the things it proposes. It shares the call assistant's confidence floor
   * (`callIntel.confirmBelowPercent`) rather than a third number.
   */
  /*
   * THE MANAGER VERIFICATION DIALOG'S OWN ASSISTANT — the Sales Manager's
   * counterpart to the Calling Desk's. It reads what the manager says about the
   * verification call into the dialog's answers and the shop's own figures, and
   * proposes; it never chooses a verification result, a failure reason, a note
   * or a correction's reason, and saves nothing. Its own switch, because a team
   * may want one assistant without the others. It shares the call assistant's
   * confidence floor (`callIntel.confirmBelowPercent`).
   */
  {
    key: "verifyIntel.enabled",
    type: "boolean",
    category: "voice",
    label: "Understand the verification call",
    description:
      "After a Sales Manager speaks or types about a verification call in the CRM Sales Manager workspace, suggest answers for the Manager verification dialog and mark where the shop's figures differ from the salesman's. The manager reviews and applies each one and still chooses the result, writes every reason and note, and presses Save verification. Needs a language model key like the other assistants; without one the dialog works as usual.",
    default: true,
  },
  {
    key: "verifyIntel.model",
    type: "text",
    category: "voice",
    label: "Verification call assistant model",
    description:
      "The OpenAI model that reads a verification call. Where OpenAI cannot answer, Sarvam is asked instead; where neither can, the manager fills the dialog in as usual.",
    default: "gpt-5-mini",
  },
  /*
   * THE CONVERT-TO-PROSPECT DIALOG'S OWN ASSISTANT. It reads what a Sales Manager
   * says about a shop into the facts the dialog asks, and proposes: it fills
   * only what the lead has nothing for, flags anything the lead already holds as
   * a conflict for the manager to resolve, and never chooses the conversion
   * reason or converts. Its own switch, separate from the verification
   * assistant's, because the two do different jobs and a team may want one.
   */
  {
    key: "convertIntel.enabled",
    type: "boolean",
    category: "voice",
    label: "Understand the Convert to Prospect conversation",
    description:
      "After a Sales Manager speaks or types about a shop in the CRM Sales Manager workspace's Convert to Prospect dialog, suggest values for the facts it asks. It fills only what the lead has nothing for, shows anything different from the salesman's entry as a conflict for the manager to resolve, and never replaces his value, chooses the reason or converts. Needs a language model key like the other assistants; without one the dialog works as usual.",
    default: true,
  },
  {
    key: "convertIntel.model",
    type: "text",
    category: "voice",
    label: "Convert to Prospect assistant model",
    description:
      "The OpenAI model that reads a Convert to Prospect conversation. Where OpenAI cannot answer, Sarvam is asked instead; where neither can, the manager fills the dialog in as usual.",
    default: "gpt-5-mini",
  },
  {
    key: "intakeIntel.enabled",
    type: "boolean",
    category: "voice",
    label: "Understand the lead intake call",
    description:
      "After a telecaller speaks or types about the call on the Lead Intake form, suggest values for the form's boxes. A person reviews and applies each one, and the existing Raise the lead button is still the only thing that creates a lead. It never suggests or changes the sales type. Needs a language model key like the other assistants; without one the form works as usual.",
    default: true,
  },
  {
    key: "intakeIntel.model",
    type: "text",
    category: "voice",
    label: "Lead intake assistant model",
    description:
      "The OpenAI model that reads a lead intake call. Where OpenAI cannot answer, Sarvam is asked instead; where neither can, the telecaller fills the form in as usual.",
    default: "gpt-5-mini",
  },
  {
    key: "callIntel.confirmBelowPercent",
    type: "integer",
    category: "voice",
    label: "Ask when less sure than",
    description:
      "Below this confidence the assistant does not fill the form — it asks the telecaller which it was. Higher asks more often and guesses less.",
    default: 70,
    min: 30,
    max: 100,
  },
  {
    key: "callIntel.classifierVetoPercent",
    type: "integer",
    category: "voice",
    label: "When past calls disagree",
    description:
      "The assistant also checks how calls worded like this one were logged before. When that check is at least this sure of a DIFFERENT outcome, the telecaller is asked instead of the form being filled.",
    default: 85,
    min: 50,
    max: 100,
  },
  {
    key: "callIntel.noAnswerRetryWorkingDays",
    type: "integer",
    category: "voice",
    label: "Try a missed call again after",
    description:
      "Working days. On a call nobody answered, the assistant offers a reminder this far ahead. The Call Log's own retry rules are unaffected.",
    default: 1,
    min: 1,
    max: 10,
  },
  {
    key: "callIntel.duplicateWindowDays",
    type: "integer",
    category: "voice",
    label: "Same reminder if within",
    description:
      "Days. An open reminder due this close to a new one is treated as the same one — the assistant offers to move it rather than add a second.",
    default: 7,
    min: 0,
    max: 60,
  },
  {
    key: "callIntel.exampleCalls",
    type: "integer",
    category: "voice",
    label: "Past calls shown to the model",
    description:
      "How many similar calls from this company's own history the model is shown as examples of how the office logs things. Zero sends none.",
    default: 6,
    min: 0,
    max: 20,
  },
  {
    key: "callIntel.trainingMonths",
    type: "integer",
    category: "voice",
    label: "Learn from calls of the last",
    description:
      "Months of logged calls the nightly pass learns the office's shorthand from. Longer is steadier; shorter follows a change in how people write notes sooner.",
    default: 12,
    min: 1,
    max: 60,
  },

  /* ═══════════════════════════════════════════════ MBOS — field sales, §9
   *
   * Every one of these is a number somebody in the field will argue with, and
   * every argument is a settings change rather than a deploy. Distances are
   * metres, money is paise, and anything measured in hours says so in its key.
   */

  /* ------------------------------------------------------- where they are */
  {
    key: "mbos.location.gpsAccuracyThresholdM",
    type: "integer",
    category: "mbos-location",
    label: "Usable GPS accuracy",
    description:
      "Metres. A fix the handset itself rates worse than this is not evidence of where anybody was standing, so the handset refuses to start a check-in on one — he steps outside and tries again. A visit that arrives from an older handset on such a fix is still saved, but it is not marked verified and it never counts as a location mismatch.",
    default: 50,
    min: 5,
    max: 1000,
  },
  {
    key: "mbos.location.visitMismatchM",
    type: "integer",
    category: "mbos-location",
    label: "How close a check-in has to be",
    description:
      "Metres between the salesman and the shop's own pin. Inside it the check-in goes ahead; outside it the handset refuses, and he can only pass by saying in writing that the pin is wrong — which reaches you as an unverified visit. It is ALSO the distance a saved visit is flagged at, because the distance a check-in is refused at and the distance one is questioned at are one fact. Keep it comfortably larger than the accuracy above: a fix that is itself 50 m wide cannot tell a doorway from the tea shop across the road, and every refusal it produces falls on somebody standing in the right place.",
    default: 100,
    min: 20,
    max: 5000,
  },
  {
    key: "mbos.visit.forgotCheckoutMetres",
    type: "integer",
    category: "mbos-location",
    label: "Remind to check out past",
    description:
      "Metres from where he checked in. When the trail shows a salesman this far from a shop he is still checked into, his phone asks — once, with a sound — whether he forgot to check out, and tapping it opens the check-out for that shop with no distance check. The visit closes at the time he was seen leaving. Measured after taking off the reading's own error, so a vague fix never raises it while he is still at the counter.",
    default: 500,
    min: 200,
    max: 5000,
  },
  {
    key: "mbos.location.routeDeviationM",
    type: "integer",
    category: "mbos-location",
    label: "Route deviation distance",
    description:
      "Metres a salesman may stray from the planned beat before the day is flagged as a deviation. Not a fence — nothing is blocked by it; it decides what a manager is told about.",
    default: 2000,
    min: 100,
    max: 50000,
  },
  {
    key: "mbos.location.unplannedVisitsPerDay",
    type: "integer",
    category: "mbos-location",
    label: "Unplanned visits before the manager is told",
    description:
      "An unplanned visit is ordinary — a shop that called, a walk-in on the way past. A day made entirely of them is a plan nobody worked. This is how many are allowed before the day is raised, not how many are permitted.",
    default: 3,
    min: 0,
    max: 50,
  },

  {
    key: "mbos.location.trackWhileWorking",
    type: "boolean",
    category: "mbos-location",
    label: "Follow the route while somebody is checked in",
    description:
      "The handset reports its position every few minutes between the check-in and the check-out, and not one second either side — a track that ran after the day was closed would be following somebody home. Off here means no handset reports at all, and the Live map falls back to the handful of fixes a check-in and each visit already leave.",
    default: true,
  },
  {
    key: "mbos.location.trackEverySeconds",
    type: "integer",
    category: "mbos-location",
    label: "How often a position is taken",
    description:
      "Seconds between fixes while the day is open. At this density the line connecting them hugs the actual road on its own, without needing a map-matching service to snap it there — the tighter the interval, the closer the shape gets to the road actually walked. Every few seconds is close to exact and costs real battery over a full field day; a minute or more is back to a line that cuts corners through buildings. Three is close to exact — the shape of the road, not just the shape of the beat — and worth the extra battery once a salesman is checked in rather than idle. It is a ceiling on how often the HANDSET tries, not a promise: a dropped signal or a backgrounded app still leaves real gaps no interval fixes, which is what the Live map's own gap line is for.",
    default: 3,
    min: 3,
    max: 300,
  },
  {
    key: "mbos.location.trailKeepEverySeconds",
    type: "integer",
    category: "mbos-location",
    label: "How far apart two points on the trail may be",
    description:
      "Seconds. The one above is a CEILING on how often the handset asks the OS for a position; this is the floor on how often one is actually kept, and it is the number that decides what the trail looks like and what it costs to upload. The two are not the same question and must not be collapsed: Android delivers on its own schedule whatever it is asked for, so the app keeps what it wants and discards the rest. It is stated in SECONDS because the thing it is measured against is: in MINUTES the finest it could express was sixty seconds while the ask beside it ran at three, so every value in the gap between them — which is the whole of the useful range — was unreachable, and the densest trail the office could ask for still cut corners through buildings. It defaults to the SAME three seconds as the ask above, which is what makes the trail road-by-road: every fix the handset pays the battery to take is a fix that is kept, and the shape that comes back is the road actually ridden rather than the corners between the places somebody stopped. Raising it discards fixes already taken — it saves upload and storage and NOT battery, because the cost is paid at the ask — so raise it only if a market lane genuinely cannot drain the queue.",
    default: 3,
    min: 3,
    max: 3600,
  },
  {
    key: "mbos.location.trailStalledAfterMisses",
    type: "integer",
    category: "mbos-location",
    label: "Missed fixes before the handset stops believing it is tracking",
    description:
      "Android accepts the background tracking task and then, on a vivo, an Oppo or a Xiaomi, the battery manager quietly kills the service behind it — the handset is told it started and is never told otherwise. Silence is the only evidence there is, so this is how many of its own position intervals may pass with nothing recorded before the phone concludes it is not tracking, falls back to taking fixes while the app is open, and tells the office what it is really doing. Too low and a salesman walking through a basement godown is demoted off real background tracking for the rest of the day; too high and a handset that will never deliver a fix spends a morning believing it is.",
    default: 4,
    min: 2,
    max: 60,
  },
  {
    key: "mbos.location.queueRetentionDays",
    type: "integer",
    category: "mbos-location",
    label: "How long a handset keeps a fix it could not send",
    description:
      "Days. Every position waits in a queue on the phone until this server confirms it, which is why a lost connection costs nothing — and this is the one boundary past which an unsent fix is finally dropped. It only ever bites a handset the server cannot file fixes against at all, which in practice means a check-in still stuck in the outbox; a phone that simply has no signal keeps everything and sends it when it can. It was a constant in the handset for the life of the module, which made the durability of somebody's working day a number nobody could see or change. Longer is safer and costs storage on the phone; shorter risks throwing away a day that would have arrived.",
    default: 7,
    min: 1,
    max: 90,
  },
  {
    key: "mbos.location.queuedPositionsWorthSaying",
    type: "integer",
    category: "mbos-location",
    label: "Unsent fixes before the team list mentions a backlog",
    description:
      "A queue is the design working rather than a fault — the connection went, nothing was lost, and it arrives on its own. So the team list says nothing at all until a handset is this far behind, for the same reason a healthy phone says nothing anywhere else on that panel: a row that always has something on it is a row nobody reads. At the three-second cadence a fix is three seconds of somebody's route, so 200 is about ten minutes of work and 1,000 is about an hour.",
    default: 200,
    min: 10,
    max: 100_000,
  },
  {
    key: "mbos.location.trailStalledMinSilenceSeconds",
    type: "integer",
    category: "mbos-location",
    label: "Shortest silence that may count as a stopped tracker",
    description:
      "Seconds, and it is a FLOOR under the setting above rather than a second opinion about it. That one counts missed intervals, which was the right shape while a fix was kept every five minutes — four of those is twenty minutes, and twenty minutes of silence really does mean a battery manager has killed the service. At the three-second cadence the trail now runs at, the same four misses come to twelve seconds, which a walk indoors or one deferred batch clears without anything being wrong. What it cost is not a note on a screen: concluding the tracker has stopped switches background tracking off for the rest of the app's run, so a dense cadence had the watchdog disabling real tracking on healthy handsets within a minute of check-in. How long silence must last before the OS is disbelieved is a fact about battery managers, not about how often we sample, and the two were only ever the same number by coincidence. Lower it and a basement godown demotes somebody for the day; raise it and a phone that will never deliver a fix spends longer believing it is.",
    default: 300,
    min: 30,
    max: 7200,
  },
  {
    key: "mbos.location.trackerRetryAfterMinutes",
    type: "integer",
    category: "mbos-location",
    label: "How long a stopped tracker is left alone before trying again",
    description:
      "Minutes. When the watchdog above catches the tracker accepted and silent it drops to a foreground timer — which only advances while the app is the thing on screen, so a phone that goes back in a pocket records nothing at all. That verdict used to stand for the life of the app's run: the first stall of the morning was the last word on the subject, and every later attempt — the afternoon check-in, every time he opened the app — was skipped without asking. Trying again on every one of those is the other extreme and is what the permanent verdict was avoiding: each attempt clears the timer and hands a dead task another whole silent window to prove itself, so the day comes back punched full of holes exactly that size. This is the rate in between, and the cost of being wrong is bounded by it. A new calendar day and a check-in both re-open the question for free, whatever this says — overnight is when somebody is told to go into Settings, and a check-in is a man who has just been walked to the switch. Lower it on a fleet whose phones sometimes relent; raise it where they never do. It governs the BORROWED tracker only: where MahekOne's own recorder starts, that one holds itself up and none of this is reached.",
    default: 30,
    min: 0,
    max: 1440,
  },
  {
    key: "mbos.location.trackingSetupRemindDays",
    type: "integer",
    category: "mbos-location",
    label: "How often a salesman is reminded to set his phone up for tracking",
    description:
      "Days. The two OEM switches that decide whether a route is recorded at all — autostart and the battery manager — cannot be set by this app and cannot even be read: no Android has an API for the first, on anybody's phone. So the only thing available is putting the screen that walks somebody through them in front of him, and until now nothing did: the rule for when to offer it was written, tested, and never called, so the sole way to reach that screen was a card on the Sync screen, which people open when they think their WORK is stuck rather than when their location has gone quiet. This is the gap between offers to a handset that has been asked and has not acted on it. Two things override it outright and neither is governed by this number: a handset that has never been asked is asked immediately, and a handset the watchdog has just caught with the tracker silenced is asked whatever it says, because that is evidence the switches are not holding and it is the one moment the steps are worth reading again. Lower it and a salesman who has decided not to bother is nagged; raise it and a phone that quietly lost the setting in an OS update goes a season without being asked. It does not gate the start-of-day screen, which is its own rule.",
    default: 14,
    min: 1,
    max: 365,
  },
  {
    key: "mbos.location.serviceWatchdogMinutes",
    type: "integer",
    category: "mbos-location",
    label: "How often the phone checks that its own tracker is still running",
    description:
      "Minutes. MahekOne now runs its own recorder on the handset rather than borrowing the one the location library provides, and the recorder holds itself up once it has started. This is the safety net under it: a periodic wake-up that starts the recorder again if the phone's battery manager has force-stopped it. Fifteen is Android's own floor and anything shorter is silently rounded up by the OS, so a smaller number here would mean something different on the phone from what it says on this screen. It is a NET and not the mechanism — the same wake-up scheduler has been measured going as long as fifteen hours between runs on these handsets, which is why the recorder does not depend on it.",
    default: 15,
    min: 15,
    max: 180,
  },
  {
    key: "mbos.location.serviceBufferCap",
    type: "integer",
    category: "mbos-location",
    label: "Fixes the recorder may hold before the oldest are dropped",
    description:
      "The recorder writes to its own store on the phone because it runs with the app shut, and the app moves those fixes into the upload queue the next time it is alive. This is how many may pile up in between. It only ever bites where the app has not run for a very long time while the day stayed open — at the three-second cadence 50,000 is about forty hours of somebody's route — and when it does, the OLDEST go first, which is the opposite of the upload queue's own rule: a manager looking for where somebody is now is not helped by the first hour of a week-old silence. Raising it costs storage on the handset and nothing else.",
    default: 50_000,
    min: 1_000,
    max: 500_000,
  },
  {
    key: "mbos.location.serviceMaxDayHours",
    type: "integer",
    category: "mbos-location",
    label: "Longest a handset may record without hearing from the app again",
    description:
      "Hours, and it is a privacy deadline rather than a tuning knob. The route is recorded between the check-in and the check-out and not one second either side — but the recorder now survives the app being killed and the phone being rebooted, so a check-out is no longer the only way a day can end. A phone switched off at four and turned on at eleven has no check-out coming and no app running to notice; without a deadline it would start recording again and follow its owner home. The app pushes this out every few minutes for as long as it is alive and the day is open, so a genuine working day never reaches it. Set it longer than the longest day anybody actually works and shorter than an evening.",
    default: 16,
    min: 1,
    max: 24,
  },
  {
    key: "mbos.location.serviceUploadEverySeconds",
    type: "integer",
    category: "mbos-location",
    label: "How often the recorder sends what it has taken",
    description:
      "Seconds, and it is a SEPARATE question from how often a position is taken. Capture decides what the trail LOOKS like; this decides only how fresh the pin on the Live map is and how often the radio wakes. Every fix that is captured is sent either way, so the drawn route is identical at any value here — a longer interval simply sends two or three fixes in one go instead of one at a time. Six is the default rather than three because it is roughly half the radio wakes for a difference on the map nobody watching it can perceive, on a phone that has to survive a full field day. Below about three there is nothing new to send between one post and the next and the radio is spent for an empty batch, which is why the floor is the capture cadence itself and `checkConsistency` refuses a value under it. Longer than a minute and 'where is he now' stops being a live answer. ZERO turns the recorder's own sending off entirely: the fixes then wait for the app to be alive and are uploaded by it, which is exactly what this app did before the recorder could send for itself — the escape hatch, not a tuning value, because a phone Android has killed has no app to do that with.",
    default: 6,
    min: 0,
    max: 120,
  },
  {
    key: "mbos.location.startOfDayGate",
    type: "text",
    category: "mbos-location",
    options: ["block", "warn", "off"],
    label: "What happens when a handset cannot record the day",
    description:
      "A salesman checked in at 04:16 on a vivo and posted not one position all day: every permission on the phone read correct, the tracking service started properly, and the handset's own battery manager killed it within minutes. Nothing looked broken at either end and the day was gone by the time anybody noticed — a trail cannot be reconstructed afterwards. Block means the day does not open until the phone can show it will record, with the steps to fix it on the screen and, where the phone genuinely cannot, a plain dead end rather than a button that leads nowhere. Warn opens the day anyway and still records what was wrong, which is how to turn this on for a team without a morning of nobody being able to mark attendance — the office can count who would have been stopped first. Off is no gate at all. There is no skip a salesman can reach in any of the three: a day that opened on a phone that could not record it, filed beside one that could, is exactly the pair nobody can tell apart a week later.",
    default: "block",
  },
  {
    key: "mbos.location.nearbyBookRadiusKm",
    type: "integer",
    category: "mbos-location",
    label: "How far around the team the Live map draws the book",
    description:
      "Kilometres from each salesman's last known position within which the Live map draws the shops and leads he could be standing next to. It is a catchment and not a territory: the point of drawing the book under a trail is to read the day against what he went past, and the whole book at national scale is a wash of dots that answers nothing. Ten is about a morning's reach on a bike. Raising it puts more on the screen and more on the wire; the Territory screen is where the whole book is read.",
    default: 10,
    min: 1,
    max: 50,
  },
  {
    key: "mbos.location.dwellRadiusMeters",
    type: "integer",
    category: "mbos-location",
    label: "How far counts as \"still there\"",
    description:
      "Metres a run of consecutive fixes may drift from each other and still count as one stop rather than movement — GPS drifts even standing still, so this has to clear ordinary drift without also swallowing a slow walk down one street. Sized off the accuracy a handset actually reports, not off the road: a tighter number here reads a slow walk as a stop, a looser one misses a real one.",
    default: 60,
    min: 15,
    max: 300,
  },
  {
    key: "mbos.location.dwellMinMinutes",
    type: "integer",
    category: "mbos-location",
    label: "How long counts as a stop worth marking",
    description:
      "Minutes a salesman has to stay within the radius above before the Live map marks it as a stop rather than a red light or a moment fishing for change. A few minutes is long enough to mean something was actually happening there.",
    default: 5,
    min: 1,
    max: 60,
  },
  {
    key: "mbos.location.tripBreakMinutes",
    type: "integer",
    category: "mbos-location",
    label: "How long a stop has to be before the trail changes colour",
    description:
      "Minutes. The Live map draws a day as coloured legs, and a stop longer than this is what ends one leg and begins the next. Deliberately longer than the stop-marking threshold above: every pause worth a mark on the map is not a new journey, and colouring it as one turns a morning in a single market into a rainbow nobody can read. A shop visit ends a leg; waiting at a counter does not.",
    default: 10,
    min: 2,
    max: 120,
  },
  {
    key: "mbos.location.trailGapMeters",
    type: "integer",
    category: "mbos-location",
    label: "How far apart counts as no path recorded",
    description:
      "Metres between two consecutive fixes before the Live map stops drawing a confident line between them and draws an honest gap instead — a straight, dashed line saying nothing is known about what happened in between, rather than a solid one that looks like the road was walked. Below this, two fixes are close enough that a straight line between them already is the road, at the sampling density this app uses; above it, the fixes are far enough apart that the road actually taken is a guess, most often a stretch driven rather than walked, or a stretch where the handset's signal dropped.",
    default: 200,
    min: 50,
    max: 2000,
  },
  {
    key: "mbos.location.gapRouteMaxMinutes",
    type: "integer",
    category: "mbos-location",
    label: "How long a gap may be before the map stops guessing the road across it",
    description:
      "Minutes of silence. A gap shorter than this is drawn following the roads between its two ends rather than as a straight line through whatever buildings lie between them — still dashed, still faint, still labelled an estimate, because it is one. The reasoning is that at the sampling this app uses a fix arrives every few seconds, so a gap of a minute or two is a tunnel, a lift, a signal shadow or Android reaping the tracker mid-ride: the man was travelling the whole time and there is very nearly one way he can have got from the fix before to the fix after. Past this the guess stops being nearly determined — given twenty minutes somebody can park, walk somewhere, have a conversation and come back, and the two ends look exactly the same as if he had driven straight through. Real days on this book carry single gaps of 437, 456 and 999 minutes, which are days the handset was off and about which nothing should be drawn at all. Raise it and the map starts asserting routes across periods somebody might be asked to account for; set it to the minimum and only the shortest dropouts are filled in.",
    default: 8,
    min: 1,
    max: 60,
  },
  {
    key: "mbos.location.gapRouteMaxKm",
    type: "integer",
    category: "mbos-location",
    label: "How far apart a gap's ends may be before the map stops guessing the road",
    description:
      "Kilometres, straight-line, between the two ends of a gap. The cheap second check the clock cannot make: a handset that went quiet in one town and spoke again in the next a few minutes later did not travel that road, it lost and regained a signal across a batch upload, and drawing the highway between them would put a journey on the map that nobody made. It is also what refuses an ANSWER that is not believable — a route back across a river with no bridge for fifteen kilometres is perfectly correct routing and is not what happened in ninety seconds — so the same number governs the question and the answer rather than two that could drift apart. Every gap above this keeps the straight dashed line the map has always drawn.",
    default: 3,
    min: 1,
    max: 50,
  },

  {
    key: "mbos.location.snapRefreshSeconds",
    type: "integer",
    category: "mbos-location",
    label: "How often the Live map's road line may be bought again",
    description:
      "Seconds. The road line under a trail is bought from Ola Maps, which is metered — and a day grows at one end, so the first eight hours of a trail have not changed and only the walking since the last look has to be asked about. This is how recently we may have asked before a grown trail is left to draw its newest stretch as the raw fixes instead of buying it. It never shortens a line: the newest stretch is always drawn, and this decides only whether it is drawn on the road or as the fixes themselves, which is what every trail looks like anyway until its snap lands. Raise it if the monthly request quota is tight; lower it towards zero for a map that is road-matched to the last minute at a higher bill.",
    default: 120,
    min: 0,
    max: 3_600,
  },

  {
    key: "mbos.location.logActivityLocation",
    type: "boolean",
    category: "mbos-location",
    label: "Record where each activity was done",
    description:
      "An order, a payment, a complaint and a sample all happen somewhere, and until now only visits and the check-in recorded where. It costs no battery and adds no delay: the position used is almost always one the day's tracking had already taken, and a save is never held up waiting for a fix. Off here means no handset attaches one, checked in the server as well as on the phone.",
    default: true,
  },
  {
    key: "mbos.location.activityFixMaxAgeSeconds",
    type: "integer",
    category: "mbos-location",
    label: "How old a position may be before it is called stale",
    description:
      "Seconds. This changes what the screens CALL a position, never what is stored — the age is recorded either way and a reader can judge it. A fix from four minutes ago is evidence of where somebody was standing; one from four hours ago is evidence of nothing, and a screen that showed them alike would be the more misleading of the two.",
    default: 900,
    min: 60,
    max: 86_400,
  },
  {
    key: "mbos.location.handsetQuietMinutes",
    type: "integer",
    category: "mbos-location",
    label: "How long a working handset may go silent before the Live map says so",
    description:
      "Minutes. A phone that cannot reach us cannot tell us it cannot reach us, so silence is the only evidence there is that a salesman is out of signal, out of battery or has closed the app — and this is where that silence starts being worth saying out loud. It changes what the Live map SAYS and nothing a handset does. It is deliberately not the same number as the Sync health screen's quiet hours: that one asks whether a phone has stopped syncing at all, over days, and this one asks whether a man who checked in this morning has gone quiet since — which on an open working day is a question measured in minutes.",
    default: 30,
    min: 5,
    max: 720,
  },
  {
    key: "mbos.location.noTrailMinutes",
    type: "integer",
    category: "mbos-location",
    label: "How long an open day may run with no trail at all before the Live map says so",
    description:
      "Minutes since the check-in. A day four minutes old with no fix yet is a phone still starting its tracking task; one four hours old with not a single position is a handset whose trail is dead, and until this existed nothing on any screen said so — the map simply drew him at his check-in point and the only note he got was that he had gone quiet, which sent managers looking for a signal problem on a phone that was syncing perfectly. It is deliberately not the same number as the silence above: that one asks whether we are hearing from the phone at all, and this one asks whether the phone that IS reporting has produced a trail.",
    default: 90,
    min: 10,
    max: 720,
  },
  {
    key: "mbos.location.lowBatteryPercent",
    type: "integer",
    category: "mbos-location",
    label: "Battery level the Live map calls low",
    description:
      "Per cent, at or below which a salesman's handset is flagged on the team list. A flat phone in the middle of a beat is the commonest reason a trail simply stops, and it is the one cause a manager can still do something about while the day is running. The reading is never live — it is whatever the phone last reported — so the screen always prints the time it was taken beside it.",
    default: 20,
    min: 5,
    max: 50,
  },

  /* ------------------------------------------- what the phone itself was doing
   *
   * Battery, network, signal and whether calls could reach him, read by the
   * phone on a clock of its own while he works and kept as a day's history
   * (`mbos_phone_readings`) — see `docs/agents/location-tracking.md`. Speed on
   * each trip, and Ola's own time for the same journey, beside it.
   * --------------------------------------------------------------------- */
  {
    key: "mbos.location.phoneReadingEverySeconds",
    type: "integer",
    category: "mbos-location",
    label: "How often the phone records its battery, signal and sound mode",
    description:
      "Seconds between two readings while a salesman is punched in. Each reading is a few bytes and costs no battery of its own — the phone is already awake for the trail — and it keeps being taken with no signal, which is what lets the day screen say \"no signal from 14:02 to 14:48\" afterwards. Nothing is read after punch-out. Reaches a phone with the next app build.",
    default: 60,
    min: 15,
    max: 900,
  },
  {
    key: "mbos.location.speedLimitKmh",
    type: "integer",
    category: "mbos-location",
    label: "Speed the day screen calls speeding",
    description:
      "Kilometres an hour. A stretch of a trip above this, for at least the seconds below, is counted as speeding and drawn in orange on the route. Set it for the vehicles the team actually rides: most are two-wheelers on state highways.",
    default: 70,
    min: 30,
    max: 150,
  },
  {
    key: "mbos.location.speedingMinSeconds",
    type: "integer",
    category: "mbos-location",
    label: "How long over the limit counts as speeding",
    description:
      "Seconds above the speed limit before a stretch is counted. Shorter than this is an overtake or a GPS jump, and flagging it would teach managers to ignore the flag.",
    default: 20,
    min: 5,
    max: 300,
  },
  {
    key: "mbos.location.phoneEventMinMinutes",
    type: "integer",
    category: "mbos-location",
    label: "Shortest phone spell shown in the day's timeline",
    description:
      "Minutes a phone stays silent, on Do Not Disturb or without signal before the salesman's day timeline gives it a line. Shorter spells still show in Phone today and its readings.",
    default: 10,
    min: 1,
    max: 120,
  },
  {
    key: "mbos.location.tripSlowerMinMinutes",
    type: "integer",
    category: "mbos-location",
    label: "Minutes over Ola's time before a trip is flagged",
    description:
      "A vehicle trip is called slower than Ola when it took at least this many minutes longer than Ola's own time for the same start and end, AND the percentage below. Both, so a 5-minute ride that took 9 is not a finding and neither is a 3-hour drive 15 minutes behind.",
    default: 15,
    min: 5,
    max: 120,
  },
  {
    key: "mbos.location.tripSlowerPercent",
    type: "integer",
    category: "mbos-location",
    label: "Per cent over Ola's time before a trip is flagged",
    description:
      "How much longer than Ola's time, in per cent, a vehicle trip must take before it is flagged — together with the minutes above. Ola's time is for its own fastest route at that hour: a yardstick, not proof of a detour.",
    default: 40,
    min: 10,
    max: 300,
  },
  {
    key: "mbos.location.tripEtaRequestsPerView",
    type: "integer",
    category: "mbos-location",
    label: "Ola requests one day screen may spend on trip times",
    description:
      "Each vehicle trip asks Ola once for its expected time and the answer is cached for ninety days, so a day costs this many requests at most the first time anybody opens it and nothing after. A trip beyond the limit shows no Ola time rather than spending more of the month's quota.",
    default: 20,
    min: 0,
    max: 100,
  },

  /* ------------------------------------------------- the map is TOLD, not asked
   *
   * The Live map used to re-run its whole Server Component every thirty
   * seconds and redraw from the answer. That made the POLL the binding
   * constraint on the word "live": a handset uploading every six seconds could
   * not move a pin faster than the browser next thought to ask, and every one
   * of those asks paid for the team read, both trail reads, the activity read
   * and a full RSC serialisation of all of it — for every open tab, whether or
   * not anything had changed.
   *
   * It is a stream now, and these four numbers are what it is made of. They are
   * here rather than as constants in the route for the ordinary reason: they
   * decide what a screen ASSERTS is happening now, they are the first thing
   * anybody would reach for if the box were struggling, and a cadence nobody
   * can see is a cadence nobody can turn down. The same argument
   * `mbos.location.activityFixMaxAgeSeconds` already makes one category above.
   */
  {
    key: "mbos.location.livePushSeconds",
    type: "integer",
    category: "mbos-location",
    label: "How often the Live map is told about new positions",
    description:
      "Seconds between the server looking for fixes that have arrived since it last spoke, and pushing them down the open connection to whoever is watching. This is the number that decides how live \u201clive\u201d is: a handset uploading every six seconds cannot move a pin sooner than this, and nothing is gained by setting it faster than the handsets actually upload. What it costs is one small indexed query per watching manager per tick — the fixes that arrived, and nothing else — so it is cheap in a way the old thirty-second page refresh was not.",
    default: 6,
    min: 2,
    max: 120,
  },
  {
    key: "mbos.location.liveSpeedMinKmh",
    type: "integer",
    category: "mbos-location",
    label: "Slowest speed the Live map prints",
    description:
      "km/h. The Live map prints how fast a salesman is moving beside his name, worked out from his last minute of positions \u2014 and prints nothing below this. Walking pace and standing still are where GPS noise lives: a man at a counter drifts tens of metres between fixes, and a figure of 3 km/h about him would be the noise, not the man. Above it the figure is real; below it the row says nothing rather than something false.",
    default: 5,
    min: 1,
    max: 60,
  },
  {
    key: "mbos.location.liveTeamSeconds",
    type: "integer",
    category: "mbos-location",
    label: "How often the whole team panel is read again",
    description:
      "Seconds. A position is a handful of numbers; the row beside it is the check-in, the battery, the device, the permission and the place name, and reading all of that for every salesman is much the more expensive of the two queries. So the pin moves at the cadence above and the row catches up at this one — which is the cadence the whole screen used to run at, and nobody found that panel slow. Lowering it towards the push cadence is the one setting here that can genuinely cost this server something.",
    default: 30,
    min: 5,
    max: 600,
  },
  {
    key: "mbos.location.liveStreamMinutes",
    type: "integer",
    category: "mbos-location",
    label: "How long one live connection is allowed to run",
    description:
      "Minutes, after which the server closes the connection and the browser opens another — which it does by itself, carrying the cursor, so nothing is missed and nobody sees anything. It is deliberately SHORT. A connection held open for hours is one nobody is reading, one whose signed-in session may have been ended an hour ago, and one that has to survive every timeout between here and the browser; a connection that ends and is remade is re-authenticated, re-scoped, and re-priced against whatever the proxy in front of this app believes about long responses. Keep it under five minutes: that is the read timeout Caddy is configured with for this deployment, and a stream that outlives it would be cut at a moment nobody chose.",
    default: 4,
    min: 1,
    max: 4,
  },
  {
    key: "mbos.location.livePollSeconds",
    type: "integer",
    category: "mbos-location",
    label: "How often the Live map asks, when it cannot be told",
    description:
      "Seconds. A corporate proxy, an antivirus that buffers responses, or a browser that has run out of connections can all leave a stream that never delivers anything, and a map that silently stops updating is worse than one that never claimed to. So the screen falls back to asking for the same small delta on this cadence and SAYS which of the two it is doing. It is still far cheaper than the page refresh this replaced, because what comes back is the fixes that arrived rather than the whole day.",
    default: 15,
    min: 5,
    max: 300,
  },
  {
    key: "mbos.sync.currentAppVersion",
    type: "text",
    category: "mbos-sync",
    label: "The handset build currently published",
    description:
      "The version of the MBOS app the office has released — 1.8.0, say. Anybody whose phone reports an older one is said so on the Live map's team list, and nothing at all is said while this is blank, which is the honest reading of nobody having stated a release. It is typed rather than worked out: the server cannot read an APK, and taking the newest version any handset happens to report would call a fleet where nobody has updated entirely up to date. Set it when you publish a build — see DEPLOY.md, \"Releasing the handset app\". An old build still records a full day; what it loses is the newest of what a phone can report about itself, which is why a stale handset's row on that screen is quieter than it deserves.",
    default: "",
  },
  {
    key: "mbos.sync.quietHours",
    type: "integer",
    category: "mbos-sync",
    label: "How long a handset may go unheard before it is called quiet",
    description:
      "Hours since a device last spoke to MahekOne. This only changes what the Sync health screen highlights, never what any handset does — a salesman whose phone has had no signal for a morning is not the same as one whose phone has stopped syncing, and this is where a manager draws that line.",
    default: 24,
    min: 1,
    max: 168,
  },

  /* ------------------------------------------------------- route ordering
   *
   * The four arguments `engines/route.ts` takes, and it takes them as
   * arguments precisely so they can be these. They ran as compiled defaults on
   * every handset in the field until they were published here — which is the
   * silent failure `getConfig` is built to make safe and which is invisible
   * exactly because the numbers it fell back to were the numbers everybody
   * assumed were in force. Each default below is what has actually been
   * running, so publishing them changed nobody's route.
   *
   * They are one category because they are one control. Two of them bound the
   * work the phone is allowed to do and two of them price a day in minutes;
   * on their own, each reads as a knob nobody can predict the effect of.
   */
  {
    key: "mbos.route.averageSpeedKmph",
    type: "integer",
    category: "mbos-route",
    label: "Average speed on the road",
    description:
      "Kilometres an hour, used to turn the straight-line distance between two shops into minutes. The honest number differs by a factor of three between a city beat on a two-wheeler and a district tour in a car, which is the whole reason it is a setting. It changes the day's estimated finishing time, never the order the stops are visited in — that is decided by distance alone.",
    default: 22,
    min: 5,
    max: 120,
  },
  {
    key: "mbos.route.minutesPerStop",
    type: "integer",
    category: "mbos-route",
    label: "Minutes budgeted inside a shop",
    description:
      "Added to every stop on the day, including the ones with no location on file. Travel time alone under-reads a day badly enough to be useless for planning — a beat of twenty shops is mostly time spent in them. Like the speed above, it moves the estimate and not the order.",
    default: 20,
    min: 1,
    max: 240,
  },
  {
    key: "mbos.route.maxStopsForTwoOpt",
    type: "integer",
    category: "mbos-route",
    label: "Longest list the tidy-up pass will take",
    description:
      "Above this many located stops the improvement pass is skipped and the nearest-neighbour order stands. It is a ceiling on work a mid-range Android has to do on the spot, not a judgement about route quality: the pass is O(n²) per sweep, and a pathological list would lock the screen. A day's beat is twenty to thirty shops, so raising it affects almost nobody and lowering it quietly stops the tidy-up happening at all.",
    default: 40,
    min: 0,
    max: 500,
  },
  {
    key: "mbos.route.maxTwoOptPasses",
    type: "integer",
    category: "mbos-route",
    label: "Sweeps of the tidy-up pass",
    description:
      "How many times the route may be swept for a pair of legs worth swapping — what removes the long dash back across the territory that nearest-neighbour leaves behind. It is a CEILING and rarely reached: a sweep that improves nothing ends the pass, because every later sweep would improve nothing either. Zero turns the tidy-up off.",
    default: 4,
    min: 0,
    max: 50,
  },

  /* ------------------------------------------------------------ ordering */
  {
    key: "mbos.orders.approvalThresholdPaise",
    type: "integer",
    category: "mbos-orders",
    label: "Order value needing approval",
    description:
      "Paise. An order at or above this waits for a manager before dispatch. Below it, accounts still check the customer — this threshold governs the manager's sign-off, not the credit check.",
    default: 5000000,
    min: 0,
    max: 1000000000,
  },
  {
    key: "mbos.orders.secondTierThresholdPaise",
    type: "integer",
    category: "mbos-orders",
    label: "Order value needing the second approver",
    description:
      "Paise. Above this the approval goes a level further up the reporting hierarchy. Must exceed the first threshold, or the two tiers are one.",
    default: 25000000,
    min: 0,
    max: 1000000000,
  },
  {
    key: "mbos.orders.minimumQuantityCans",
    type: "integer",
    category: "mbos-orders",
    label: "Minimum order quantity",
    description:
      "Cans, per line, because cans are what a salesman counts and what the customer says. 0 means no minimum.",
    default: 0,
    min: 0,
    max: 1000,
  },

  /* -------------------------------------------------------------- credit */
  {
    key: "mbos.credit.blockOnLimitExceeded",
    type: "boolean",
    category: "mbos-credit",
    label: "Refuse orders over the credit limit",
    description:
      "On, an order taking a customer past `creditLimitPaise` is rejected at sync with `credit_exceeded` and the salesman is told, naming the customer. Off, it is accepted and flagged for accounts. Rejecting is the safer default and the more painful one — the salesman was standing in the shop when they promised it.",
    default: true,
  },
  {
    key: "mbos.credit.outstandingStaleHours",
    type: "integer",
    category: "mbos-credit",
    label: "Outstanding figure goes stale after",
    description:
      "Hours. The handset carries a cached outstanding per customer, and a credit decision taken against a figure older than this is refused with `outstanding_stale` rather than taken on a number from last week. The screen shows the age wherever the decision hangs on it.",
    default: 24,
    min: 1,
    max: 720,
  },
  {
    key: "mbos.credit.overdueDaysBlockOrders",
    type: "integer",
    category: "mbos-credit",
    label: "Days overdue that block new orders",
    description:
      "A customer with a bill this far past its due date stops being offered new orders in the field. 0 switches the rule off. This is a policy about debt, not about the credit limit — an account inside its limit can still be months late. The handset says so before the order is taken, and `handleOrder` refuses one that gets through with `overdue_blocked`. Unstated and disputed bills never block.",
    default: 0,
    min: 0,
    max: 365,
  },
  {
    key: "mbos.credit.openOrderWindowDays",
    type: "integer",
    category: "mbos-credit",
    label: "Open orders counted against credit for",
    description:
      "Days. What a billing party has ORDERED and not yet been billed for — field and CRM orders pending approval or approved, with no bill against them — is sent to the handset and added to what they owe when an order is judged against the limit. Orders older than this are left out, so one that was never billed does not count against the shop for ever.",
    default: 60,
    min: 1,
    max: 365,
  },
  {
    key: "mbos.credit.accountsPhone",
    type: "text",
    category: "mbos-credit",
    label: "Accounts phone number for the field",
    description:
      "The number a salesman's handset rings from \"Call accounts\" when an order is stopped — a credit block, the limit or an overdue bill. Empty hides the button and the screen says to ring accounts instead.",
    default: "",
  },

  /* ------------------------------------------------------------ payments */
  {
    key: "mbos.payments.cashDepositSlaHours",
    type: "integer",
    category: "mbos-payments",
    label: "Cash deposit SLA",
    description:
      "Hours a salesman may hold cash collected in the field before it is deposited or handed over. Past it the collection is shown as undeposited on a manager's screen — tracked separately from the payment itself, because the customer has paid either way.",
    default: 48,
    min: 1,
    max: 720,
  },
  {
    key: "mbos.payments.managerNotifyThresholdPaise",
    type: "integer",
    category: "mbos-payments",
    label: "Collection value the manager is told about",
    description:
      "Paise. A collection at or above this notifies the manager when it syncs. Money reported from the field is still money the business has not seen — confirming it stays accounts' work.",
    default: 10000000,
    min: 0,
    max: 1000000000,
  },

  /* ------------------------------------------------------------ expenses */
  {
    key: "mbos.expenses.billPhotoThresholdPaise",
    type: "integer",
    category: "mbos-expenses",
    label: "Expense needing a bill photograph",
    description:
      "Paise. At or above this a bill photograph is required before the line can be claimed. 0 requires one on every expense.",
    default: 20000,
    min: 0,
    max: 100000000,
  },
  {
    key: "mbos.expenses.maxAttachments",
    type: "integer",
    category: "mbos-expenses",
    label: "Files on one expense",
    description:
      "How many photographs or PDFs a salesman may attach to one claim — a long bill, a second page, the payment screenshot. The handset stops offering more at this number.",
    default: 6,
    min: 1,
    max: 20,
  },
  /*
   * `mbos.expenses.categoryCapsPaise` WAS HERE, and it is retired.
   *
   * One key, read three contradictory ways: this entry called it a DAILY cap
   * and said in as many words that a claim above one "is not refused";
   * `handleExpense` read it PER CLAIM and rejected the sync outright; the
   * handset read it as a MONTHLY running total and flagged the claim. Three
   * answers to "what am I allowed", and the salesman met whichever of them the
   * screen he was standing on happened to hold. It also never carried
   * `local_transport`, so the one kind a man claims several times a day was
   * capped by nothing on any path.
   *
   * The policy is the single authority now. `expense_policies` carries
   * `capPerInstancePaise` and `capPerDayPaise`, `computeDay` honours both, and
   * `claim-preview.ts` runs that same engine on the handset so what he is told
   * before he spends is what the office pays. 0089 already moved these four
   * numbers across as daily `actuals` rules on a draft version, so nothing was
   * lost by retiring them here.
   *
   * The rejection went with it, because the engine's own header states the
   * principle the whole module rests on: it never refuses anything. The money
   * is already spent, and a system that refuses to record it has not saved the
   * money — it has only made sure nobody finds out. A sync rejection is the
   * worst available shape of that, since the claim dies in an outbox on a
   * phone rather than arriving as something somebody has to decide about.
   *
   * A stored `app_settings` row for it needs no migration: `getConfig` layers
   * a stored value only where `definition(key)` still answers, so a row for a
   * key the registry has forgotten is already unreadable by every path here,
   * and `configDrift` walks SETTINGS rather than the table. 0089 deliberately
   * READ that row and left it — it is the provenance of the draft policy's
   * figures, and deleting it would destroy that to tidy away something nothing
   * can see.
   */
  {
    key: "mbos.expenses.backdatedDaysAllowed",
    type: "integer",
    category: "mbos-expenses",
    label: "How far back an expense may be dated",
    description:
      "Days. An expense dated further back than this cannot be entered without a manager. A future date is never accepted at all.",
    default: 30,
    min: 0,
    max: 365,
  },

  {
    key: "mbos.expenses.tourMealsFrom",
    type: "text",
    nullable: true,
    format: "date",
    category: "mbos-expenses",
    label: "Meals follow tour times from this date",
    description:
      "YYYY-MM-DD. From this date, where a manager has recorded when a tour started and ended, meals are worked out from those times instead of punch-in and punch-out. Blank keeps the old rule on every day.",
    default: "",
  },

  {
    key: "mbos.tours.rulesFrom",
    type: "text",
    nullable: true,
    format: "date",
    category: "mbos-expenses",
    label: "New tour expense rules start on",
    description:
      "YYYY-MM-DD. A tour starting on or after this date uses the tour rules: meals from the timings below, hotel and fresh-up at cost up to each policy's limit, HR approves, and accounts settles it apart from salary. Blank keeps every tour on the old rules. Earlier tours are never repriced.",
    default: "",
  },
  {
    key: "mbos.tours.breakfastLeftBefore",
    type: "text",
    category: "mbos-expenses",
    label: "Tour breakfast: left before",
    description: "On a tour, breakfast needs him to have left before this time (24-hour, HH:MM).",
    default: "08:00",
  },
  {
    key: "mbos.tours.lunchLeftBefore",
    type: "text",
    category: "mbos-expenses",
    label: "Tour lunch: left before",
    description: "On a tour, lunch needs him to have left before this time.",
    default: "13:00",
  },
  {
    key: "mbos.tours.dinnerLeftBefore",
    type: "text",
    category: "mbos-expenses",
    label: "Tour dinner: left before",
    description: "On a tour, dinner needs him to have left before this time.",
    default: "19:00",
  },
  {
    key: "mbos.tours.breakfastBackAt",
    type: "text",
    category: "mbos-expenses",
    label: "Tour breakfast: back at or after",
    description: "On the last day, breakfast needs him to return at this time or later.",
    default: "08:00",
  },
  {
    key: "mbos.tours.lunchBackAt",
    type: "text",
    category: "mbos-expenses",
    label: "Tour lunch: back at or after",
    description: "On the last day, lunch needs him to return at this time or later.",
    default: "13:00",
  },
  {
    key: "mbos.tours.dinnerBackAfter",
    type: "text",
    category: "mbos-expenses",
    label: "Tour dinner: back after",
    description: "On the last day, dinner needs him to return after this time.",
    default: "22:30",
  },

  {
    key: "mbos.tours.pastEntryDays",
    type: "integer",
    category: "mbos-expenses",
    label: "How late HR may add a past tour",
    description:
      "Days after a salesman came back within which HR may still add the tour he did not record. Older than this is refused.",
    default: 15,
    min: 1,
    max: 90,
  },

  /* --------------------------------------------- travel and expense policy */
  {
    key: "expenses.policyFallbackToConfig",
    type: "boolean",
    category: "expenses",
    label: "Fall back to the old caps where no policy covers a date",
    description:
      "THERE IS NOTHING LEFT TO FALL BACK TO, and this switch does nothing. It was written for `mbos.expenses.categoryCapsPaise`, which is retired — 0089 moved those four figures into a draft policy version, and the policy is the single authority on what a claim is worth. Nothing reads this setting. It is kept only because deleting a key and the thing it named in one change is how a reader a year from now ends up unable to work out what either of them meant; a day with no published policy is recorded and reported as unpriced, which is what the off position always described and is now simply the behaviour.",
    default: true,
  },
  {
    key: "expenses.gpsRoadFactorBps",
    type: "integer",
    category: "expenses",
    label: "Straight line to estimated road distance",
    description:
      "Basis points. 12500 means a road is assumed to be 25% longer than the crow flies. Used ONLY where the day's track did not cover a leg, and the result is labelled an estimate on every screen that shows it — never presented as a measurement.",
    default: 12500,
    min: 10000,
    max: 30000,
  },
  {
    key: "expenses.gpsMinCoveragePct",
    type: "integer",
    category: "expenses",
    label: "Track coverage below which GPS is evidence rather than a distance",
    description:
      "Per cent. A leg the phone reported through is measurable; a leg it saw twice is not. Below this the trail figure is still shown — it is the cross-check against the odometer — but the leg falls back to a labelled estimate rather than being paid on a line that cut every corner.",
    default: 60,
    min: 0,
    max: 100,
  },
  {
    key: "expenses.odometerPhotoRandomPct",
    type: "integer",
    category: "expenses",
    label: "Share of days asked for an odometer photograph at random",
    description:
      "Per cent. The draw is made in the office and sent to the handset, never rolled on the device — a random check a phone can decline to roll is not a check. Only read where the active policy's odometer rule says 'random'.",
    default: 10,
    min: 0,
    max: 100,
  },
  {
    key: "expenses.duplicateWindowDays",
    type: "integer",
    category: "expenses",
    label: "How far either side a duplicate claim is looked for",
    description:
      "Days. A bill number or a bill photograph matching inside this window raises a question at the point of entry. It is a suggestion and never a gate: two salesmen claiming the same fare on one Tuesday is an ordinary Tuesday.",
    default: 30,
    min: 1,
    max: 365,
  },
  {
    key: "expenses.anomalyLookbackDays",
    type: "integer",
    category: "expenses",
    label: "History a day is compared against",
    description:
      "Days. The person's own recent days and the team's, as medians rather than means — one enormous day in a month drags a mean up far enough to hide the next one.",
    default: 90,
    min: 7,
    max: 730,
  },
  {
    key: "expenses.anomalyMinHistoryDays",
    type: "integer",
    category: "expenses",
    label: "Days of history before anybody is compared to themselves",
    description:
      "Below this nothing is flagged against a person's own average. Three days is not a pattern, and a flag raised in somebody's second week is a flag raised against not having been here long — which nobody can act on and everybody learns to ignore.",
    default: 5,
    min: 1,
    max: 60,
  },
  {
    key: "expenses.odometerVarianceMinMetres",
    type: "integer",
    category: "expenses",
    label: "Smallest odometer and track gap that is flagged",
    description:
      "Metres. The odometer and the day's track are only questioned when they differ by at least this much AND by more than the policy's percentage. Without it, a phone drifting 300 m beside an unmoved meter reads as 100% apart.",
    default: 1000,
    min: 0,
    max: 20000,
  },
  {
    key: "expenses.eodReopenWindowDays",
    type: "integer",
    category: "expenses",
    label: "How long a submitted day may be reopened",
    description:
      "Days. Past this a locked day cannot be corrected at all, which is deliberate: an authorised correction is a real thing and an authorised correction to a quarter that has been reported on is not. Reopening always takes a reason.",
    default: 7,
    min: 0,
    max: 90,
  },
  {
    key: "expenses.trendMonths",
    type: "integer",
    category: "expenses",
    label: "Months of expense trend the owner is shown",
    description: "Requirement 72. Read from the monthly snapshot, not from live data — a trend rebuilt from live rows restates history every time an old claim is corrected.",
    default: 12,
    min: 3,
    max: 36,
  },

  /* ---------------------------------------------------------- attendance */
  {
    key: "mbos.attendance.baseLocation",
    type: "structured",
    category: "mbos-attendance",
    nullable: true,
    label: "Where the geofence is drawn around",
    description:
      'The office\'s own coordinates, as {"lat": 21.1458, "lng": 79.0882}. Read them off a map — right-click the building in Google Maps and the pair is the first line of the menu — or leave the box EMPTY, which means nobody has said, and a check-in is then never measured against anything rather than being measured against a guess. It is a JSON box and not a map to click on because the radius beside it was published without it for the life of the module: a distance with no centre is half a control, and half a control that works today beats a whole one nobody has built. A map picker writes this same key and can arrive without anybody re-entering anything.',
    default: null,
  },
  {
    key: "mbos.attendance.geofenceRadiusM",
    type: "integer",
    category: "mbos-attendance",
    label: "Check-in geofence radius",
    description:
      "Metres from the designated start location within which a check-in counts as on-site. Outside it the check-in still SAVES, with the distance recorded and the day flagged — a salesman starting at a customer's factory is doing his job, and a refused check-in is a day's work with no record of it.",
    default: 500,
    min: 25,
    max: 20000,
  },
  {
    key: "mbos.attendance.tourMaxDayHours",
    type: "integer",
    category: "mbos-attendance",
    label: "Longest a day may stay open on an outstation tour",
    description:
      "Hours. On a day covered by an APPROVED outstation tour that has not ended, this replaces the recorder's ordinary deadline (Longest a handset may record without hearing from the app again): a salesman on the overnight bus from Wardha to Amravati is still working, and the ordinary deadline would stop his trail at the depot. It applies only on tour days, on the handset and on the server's positions route alike — every other day keeps the shorter deadline. Must be at least the ordinary one.",
    default: 30,
    min: 16,
    max: 48,
  },
  {
    key: "mbos.attendance.fullDayHours",
    type: "decimal",
    category: "mbos-attendance",
    label: "Full day",
    description: "Hours between check-in and check-out that count as a full day.",
    default: 8,
    min: 1,
    max: 24,
  },
  {
    key: "mbos.attendance.halfDayHours",
    type: "decimal",
    category: "mbos-attendance",
    label: "Half day threshold",
    description:
      "Hours below which a day is a half day rather than a full one. Below it entirely and the day is absent unless leave says otherwise. Must be under the full day, or every full day is also a half one.",
    default: 4,
    min: 0.5,
    max: 24,
  },
  {
    key: "mbos.attendance.autoCheckOutHour",
    type: "integer",
    category: "mbos-attendance",
    label: "Hour a missed check-out is closed",
    description:
      "A day nobody checked out of is closed at this hour and flagged for regularisation, rather than left open for ever. Local hour, in the working-day timezone.",
    default: 22,
    min: 0,
    max: 23,
  },
  {
    key: "mbos.attendance.punchOutPromptHour",
    type: "integer",
    category: "mbos-attendance",
    label: "Hour the handset asks for a punch-out",
    description:
      "From this local hour, a salesman still punched in sees Punch out as the main button on Home and a bar across every other screen asking him to close the day. Before it, Punch out stays a quiet secondary button, because a prompt shown all day stops being read.",
    default: 18,
    min: 0,
    max: 23,
  },
  {
    key: "mbos.attendance.punchOutSecondReminderMinutes",
    type: "integer",
    category: "mbos-attendance",
    label: "Second punch-out reminder, minutes after the first",
    description:
      "A salesman still punched in gets a phone notification at the punch-out prompt hour, and a second one this many minutes later. Zero sends only the first. There is no third: a reminder that repeats until midnight gets its notifications switched off.",
    default: 90,
    min: 0,
    max: 360,
  },
  /* --------------------------------------------------------- home time */
  {
    key: "mbos.sync.pingEverySeconds",
    type: "integer",
    category: "mbos-sync",
    label: "How often an open app asks whether the office changed anything",
    description:
      "Seconds. While MBOS is open on screen, the phone asks the office this often whether anything it holds has changed — one tiny request that reads one row — and pulls only when something has. This is what makes a manager's approval, a reassigned shop or an approved home pin appear on the phone within seconds instead of at the next minute's sync. With the app closed, a silent push does the same job. Zero switches the asking off and leaves the once-a-minute sync.",
    default: 15,
    min: 0,
    max: 300,
  },
  {
    key: "mbos.sync.nudgeThrottleSeconds",
    type: "integer",
    category: "mbos-sync",
    label: "Fewest seconds between two silent refresh pushes to one person",
    description:
      "An office change a salesman's phone holds sends that phone a silent push so it refreshes even with the app closed. Several changes inside this many seconds send one push, not several — ten approvals in a row are one refresh.",
    default: 5,
    min: 1,
    max: 300,
  },
  {
    key: "mbos.app.minimumVersion",
    type: "text",
    category: "mbos-sync",
    label: "Oldest MBOS app version allowed to work",
    description:
      "An installed app older than this — 1.9.0, say — shows a full-screen \"Update MBOS\" with the download below and does nothing else until it is updated. Builds too old to know about this screen get an update banner on Home instead, and keep recording their day: an app cannot be switched off from here without losing the work already on it. Blank means no version is too old. Set it only after the new APK is published at the link below.",
    default: "",
  },
  {
    key: "mbos.app.updateUrl",
    type: "text",
    category: "mbos-sync",
    label: "Where an out-of-date phone downloads MBOS",
    description:
      "The https link the Update MBOS screen and banner open — the published APK. Without one the screen says to ask the office for the new app.",
    default: "",
  },
  {
    key: "mbos.attendance.homeNotLeftNudgeMinutes",
    type: "integer",
    category: "mbos-attendance",
    label: "Minutes after punch-in before \"you have not left home\"",
    description:
      "A salesman still inside his home circle this long after punching in gets one notification on the phone saying the time is not being counted. Zero sends none. Once a day, never repeated.",
    default: 30,
    min: 0,
    max: 240,
  },
  {
    key: "mbos.attendance.homeBackNudgeMinutes",
    type: "integer",
    category: "mbos-attendance",
    label: "Minutes back home before \"you are home, punch out\"",
    description:
      "A salesman who came home and is still punched in this long gets one notification saying his day is counted only to the minute he got back, and when the app will close it. Zero sends none. Must be shorter than the auto-close minutes.",
    default: 15,
    min: 0,
    max: 240,
  },
  {
    key: "mbos.integrity.fakeLocation",
    type: "text",
    category: "mbos-attendance",
    label: "What a fake-location reading does",
    description:
      "Android marks every reading that came from a fake-location (\"mock location\") app. FLAG records it on the day for the manager, with how many readings and when the first was — the day still saves. REFUSE also refuses a punch-in or a shop check-in taken from such a reading, with words, on phones that can tell. Readings from a fake app are never used to measure home time either way.",
    default: "flag",
    options: ["flag", "refuse"],
  },
  {
    key: "mbos.integrity.signingCertSha256",
    type: "text",
    category: "mbos-attendance",
    label: "MBOS release signing certificate (SHA-256)",
    description:
      "MBOS is a private app, not on Google Play, so Google cannot vouch for it from the Play Store. What it does report is the certificate the installed APK was signed with, and only the office holds the release key, so a modified copy cannot match. Paste the SHA-256 of the release key — keytool prints it as SHA256: AB:CD:… (run keytool -list -v -keystore <your release keystore>), and either spelling is accepted. Several, separated by commas, while moving to a new key. Blank checks only the phone, not the app.",
    default: "",
  },
  {
    key: "mbos.integrity.playIntegrityProject",
    type: "text",
    category: "mbos-attendance",
    label: "Google Cloud project number for Play Integrity",
    description:
      "The NUMBER (not the name) of the Google Cloud project that has the Play Integrity API switched on. MBOS is not on Google Play, so this needs no Play Store listing. With it, the phone asks Google once a day whether it is a genuine, unmodified MBOS on a real, unrooted phone, and the office records the answer on the Handsets screen. The service-account key that lets the office read Google's answer is a secret, set as PLAY_INTEGRITY_SERVICE_ACCOUNT on the server. Blank switches the check off.",
    default: "",
  },
  {
    key: "mbos.attendance.homeRadiusM",
    type: "integer",
    category: "mbos-attendance",
    label: "Home circle radius",
    description:
      "Metres around a salesman's approved home pin that count as being at home. A reading counts as HOME only when it lands inside this circle, and as AWAY only when it is outside it even after its own accuracy is taken off — so a wide, drifting reading indoors never makes a man look as if he left. Too small and a big house or a ground-floor shop next door reads as leaving; too large and the lane outside reads as home.",
    default: 150,
    min: 50,
    max: 1000,
  },
  {
    key: "mbos.attendance.homeGraceMinutes",
    type: "integer",
    category: "mbos-attendance",
    label: "Minutes at home before it stops counting",
    description:
      "At each end of a punched-in stretch, this many minutes at home are still counted — getting ready to leave after punching in, and parking and walking in before punching out. Past it, every minute at home comes off the hours worked. It is taken off each stretch rather than being a cliff, so 16 minutes at home costs 1, not 16.",
    default: 15,
    min: 0,
    max: 120,
  },
  {
    key: "mbos.attendance.homeAutoPunchOutMinutes",
    type: "integer",
    category: "mbos-attendance",
    label: "Minutes at home before the day closes itself",
    description:
      "A salesman still punched in who has been home this long has his day closed at the minute he got home. On the phone it is a real punch-out; in the office the same instant ends the counted day even if the phone never says so. It fires ONLY at the approved home pin — a man on the road, travelling overnight between cities, is never closed, which is why the old midnight close was removed and this is not it.",
    default: 60,
    min: 15,
    max: 480,
  },
  {
    key: "mbos.attendance.homeMaxGapMinutes",
    type: "integer",
    category: "mbos-attendance",
    label: "Longest silence in the trail that still counts as one place",
    description:
      "Two readings further apart than this prove nothing about the time between them — the phone was off, out of signal or killed. Such a gap is counted as neither home nor work: it is reported on the day as unaccounted time for the manager to see, and it never stretches a stay at home or a stay away across it.",
    default: 15,
    min: 3,
    max: 120,
  },
  {
    key: "mbos.attendance.homeLeaveConfirmFixes",
    type: "integer",
    category: "mbos-attendance",
    label: "Readings outside home that prove he left",
    description:
      "How many readings in a row must land outside the home circle before he is taken to have left. One stray reading in a concrete building can land two hundred metres away; two in a row a few seconds apart almost never do by accident. The time he left is the FIRST of them.",
    default: 2,
    min: 1,
    max: 10,
  },
  {
    key: "mbos.attendance.nearHomeKm",
    type: "decimal",
    category: "mbos-attendance",
    label: "Distance from home a field day must reach",
    description:
      "Kilometres, straight line from the home pin. A day whose trail never goes this far from home — or goes there for less than the minutes below — is flagged \"stayed near home\", and every visit that day inside the circle is listed for the manager. It FLAGS and does not deduct: the manager decides. Set per salesman on the Home pins screen where somebody's beat really is his own neighbourhood; 0 switches it off.",
    default: 3,
    min: 0,
    max: 100,
  },
  {
    key: "mbos.attendance.nearHomeMinMinutesBeyond",
    type: "integer",
    category: "mbos-attendance",
    label: "Minutes a field day must spend past that distance",
    description:
      "Riding just past the line and straight back is not a day in the field. The day must spend at least this many minutes in total beyond the near-home distance, counted between consecutive readings both outside it, or it is flagged all the same. Zero means crossing the line once is enough.",
    default: 60,
    min: 0,
    max: 600,
  },
  {
    key: "mbos.attendance.nearHomeBeatShare",
    type: "decimal",
    category: "mbos-attendance",
    label: "Share of planned shops near home that excuses the day",
    description:
      "A salesman whose planned shops for the day mostly sit inside his near-home circle is doing his job by staying there. When at least this share of the day's planned stops (with a pin) are inside it, the day is marked exempt rather than flagged. 1 means every planned stop must be near home; 0 would excuse every day, so the minimum is 0.1.",
    default: 0.5,
    min: 0.1,
    max: 1,
  },
  {
    key: "mbos.attendance.clockSkewFlagSeconds",
    type: "integer",
    category: "mbos-attendance",
    label: "Phone clock error that is flagged",
    description:
      "Every request from the phone says what its clock reads, and the office compares it with its own. A phone further out than this has its day flagged and its times corrected by the difference before home time is worked out — a phone set an hour fast would otherwise show a man leaving home an hour before he did.",
    default: 120,
    min: 30,
    max: 3600,
  },
  {
    key: "mbos.attendance.missedPunchOutWindowDays",
    type: "integer",
    category: "mbos-attendance",
    label: "Days counted for missed punch-outs",
    description:
      "How far back the attendance screen and the salesman's own handset count days he punched in to and never punched out of. One number for both, so the manager and the salesman see the same figure.",
    default: 30,
    min: 7,
    max: 90,
  },
  {
    key: "mbos.attendance.selfieRequired",
    type: "boolean",
    category: "mbos-attendance",
    label: "Selfie on check-in",
    description:
      "A photograph at check-in. Off where the team finds it intrusive and the geofence is enough; it changes what the check-in asks for, never whether it is allowed.",
    default: true,
  },
  {
    key: "mbos.attendance.selfieRetentionHours",
    type: "integer",
    category: "mbos-attendance",
    label: "Keep an attendance photograph for",
    description:
      "Hours before a check-in or check-out photograph is deleted. It is EVIDENCE OF A MOMENT, not a record to keep: it exists so a manager can verify that the person who marked the day is the person who worked it, and that question is asked within a day or two or not at all. Held longer it stops being verification and becomes a collection of photographs of employees, which is a different thing to hold and a worse one to lose. Only the image goes — the check-in, its time, its place and the fact that a photograph was taken are all kept for ever. This is ALSO how far back the Attendance screen can show one, because they are the same fact: a screen offering a photograph the sweep has already destroyed is a screen that appears broken.",
    default: 72,
    min: 1,
    max: 8760,
  },

  /* --------------------------------------------------------------- leave */
  {
    key: "mbos.leave.noticeDays",
    type: "integer",
    category: "mbos-leave",
    label: "Notice for planned leave",
    description:
      "Days ahead a casual or earned leave should be applied for. Sick leave is exempt, because nobody schedules it. Applying later is allowed and flagged, never blocked.",
    default: 2,
    min: 0,
    max: 90,
  },
  {
    key: "mbos.leave.allowLossOfPay",
    type: "boolean",
    category: "mbos-leave",
    label: "Allow leave beyond the balance",
    description:
      "On, an employee out of balance may still apply, as loss of pay. Off, the application is refused — which turns a conversation with a manager into an error message.",
    default: true,
  },
  {
    key: "mbos.leave.annualEntitlementDays",
    type: "structured",
    category: "mbos-leave",
    label: "Leave a person gets in a year",
    description:
      "Days per kind, for everybody, per calendar year. This is what the handset builds its list of leave kinds from — a kind missing from here cannot be applied for at all, and with none of them set the only thing the form can offer is loss of pay. A person on different terms gets a row in `mbos_leave_balances`, which overrides this for them alone. `loss_of_pay` does not belong here: it is what leave becomes once the balance is gone, and there is no balance of unpaid days to keep.",
    /*
     * Twenty-four days, which is the two a month the employee sheet states
     * on 54 of its 64 filled rows — the only leave figure Mahek has written
     * down anywhere, so it is the one to default to.
     *
     * The sheet's `yearly_maximum_leave` says 60 and is NOT this number: it
     * only reconciles with two days a month if it means the most absence
     * allowed in a year including unpaid, which is a different question to
     * what somebody is entitled to. Six rows carry 24 in the MONTHLY column,
     * which is the annual figure typed into the wrong cell — that is why the
     * sheet is read for the number once, here, by a person, rather than
     * projected into balances every night by a job.
     *
     * The split across the three kinds is not in the sheet at all. It is a
     * decision, and this is where it is recorded rather than in anybody's
     * memory.
     */
    default: { casual: 12, sick: 6, earned: 6 },
  },


  /* -------------------------------------------------------- health score */
  {
    key: "mbos.health.componentWeights",
    type: "structured",
    category: "mbos-health",
    label: "Health score weights",
    description:
      "How much each part counts towards a customer's health score, out of 100. The score is a DERIVED cache like outstanding and the buying cycle: change these and re-run the recompute, never edit a customer's score. Every weight together should come to 100, or the score is out of something nobody stated.",
    default: {
      orderRecency: 25,
      orderValueTrend: 20,
      paymentBehaviour: 25,
      visitEngagement: 15,
      complaints: 15,
    },
  },
  {
    key: "mbos.health.atRiskBelow",
    type: "integer",
    category: "mbos-health",
    label: "Watch below this score",
    description:
      "A customer scoring below this is worth a look, and the screens say which of the five components is dragging. Deliberately NOT called at risk any more: that phrase belongs to the retention band, which asks whether somebody has stopped BUYING, and a customer ordering perfectly on time can still score badly for late payments or open complaints. Two settings using one phrase for two questions is what B3-16 was raised about. Advisory - nothing is blocked by a score. The key keeps its old name so no stored setting has to be migrated.",
    default: 40,
    min: 0,
    max: 100,
  },
  {
    key: "mbos.health.strongAtOrAbove",
    type: "integer",
    category: "mbos-health",
    label: "Strong at or above this score",
    description:
      "At or above this a customer's score reads as strong. It existed as a literal 70 inside the handset's health pill, with 50 beside it, which made two business thresholds invisible to the one screen a manager would go to change them. Nothing business-critical is a constant.",
    default: 70,
    min: 0,
    max: 100,
  },
  {
    key: "mbos.health.staleAfterHours",
    type: "integer",
    category: "mbos-health",
    label: "Score goes stale after",
    description:
      "Hours after which a health score is shown with its age rather than as a current figure. A cache nobody has rebuilt is a number that was true once.",
    default: 24,
    min: 1,
    max: 720,
  },

  /* ---------------------------------------------------------------- sync */
  {
    key: "mbos.sync.imageMaxDimensionPx",
    type: "integer",
    category: "mbos-sync",
    label: "Image longest side",
    description:
      "Pixels. Photographs are resized on the handset before they are queued — a shop front at 4000px costs a salesman on 2G several minutes and tells a manager nothing a 1600px one does not.",
    default: 1600,
    min: 320,
    max: 4096,
  },
  {
    key: "mbos.sync.imageQualityPercent",
    type: "integer",
    category: "mbos-sync",
    label: "Image quality",
    description:
      "JPEG quality after the resize above. Low enough to move on a bad connection, high enough that a damaged can is still legible in the photograph.",
    default: 70,
    min: 30,
    max: 100,
  },
  {
    key: "mbos.sync.offlineLoginValidityDays",
    type: "integer",
    category: "mbos-sync",
    label: "Offline sign-in validity",
    description:
      "Days a handset may be signed in without ever reaching the server. Past it the app asks for a real sign-in — which is what stops a device that left the company from staying open indefinitely on a book of customers.",
    default: 7,
    min: 1,
    max: 90,
  },
  {
    key: "mbos.sync.reassignedWorkGraceHours",
    type: "integer",
    category: "mbos-sync",
    label: "Work accepted after a shop moves away",
    description:
      "A visit, order or payment on a shop that has since been reassigned away from the salesman is accepted — and the new owner and his manager are told — when it was done before the move, or within this many hours after it. The hours cover a phone that had not synced yet when the office moved the shop, and a handset clock that runs a little wrong. A shop that was never his is refused whatever this says. 0 accepts only work dated before the move.",
    default: 24,
    min: 0,
    max: 168,
  },
  {
    key: "mbos.sync.retryBackoffSeconds",
    type: "structured",
    category: "mbos-sync",
    label: "Retry backoff",
    description:
      "For reference only — the handset does not read it. A record that could not be sent waits about 5 seconds, then twice as long after each failure, up to 15 minutes, with a random part so phones do not retry together; it never gives up on its own. A record the server keeps failing on is held on Sync health instead (see the setting for that).",
    default: [2, 8, 30, 120, 600, 1800],
  },
  {
    key: "mbos.sync.statementMonths",
    type: "integer",
    category: "mbos-sync",
    label: "How many months of the ledger a handset carries",
    description:
      "A salesman standing in a shop is asked what was billed and what was paid, and the answer has to be on the phone — there is no signal in a paint market. This is how far back the bills and receipts behind that answer are synced. Thirteen covers the widest filter the record screen offers (this financial year) at any point in the year, plus the three months before it. Raising it puts more of the ledger on every handset and more on the wire; lowering it makes the older end of a statement unanswerable in the field rather than merely slow.",
    default: 13,
    min: 1,
    max: 60,
  },
  {
    key: "mbos.sync.maxItemsPerRequest",
    type: "integer",
    category: "mbos-sync",
    label: "Queue items per sync request",
    description:
      "How many outbox items one request carries. Small enough that thirty seconds of signal between two shops is enough for a round trip.",
    default: 50,
    min: 1,
    max: 500,
  },
  {
    key: "mbos.sync.handoverIgnoreDays",
    type: "integer",
    category: "mbos-sync",
    label: "Stuck entries ignored at handover after",
    description:
      "Days after which an entry the phone gave up on (failed, or blocked behind one) no longer stops somebody else signing in on that phone. Entries the phone is still sending always count.",
    default: 14,
    min: 1,
    max: 365,
  },
  {
    key: "mbos.sync.holdRefusals",
    type: "boolean",
    category: "mbos-sync",
    label: "Keep refused records for the office",
    description:
      "On: a record from a handset that a rule would refuse (credit, an inactive product, a dead shop, a bad field) is taken off the phone anyway and held on Sales → Held from handsets for the back office to correct and apply, or discard. Off: it is refused back to the phone, as before, and waits there.",
    default: true,
  },
  {
    key: "mbos.sync.holdAfterServerErrors",
    type: "integer",
    category: "mbos-sync",
    label: "Hold a record the server keeps failing on, after this many tries",
    description:
      "A record whose save throws on the server is answered \"try again\", and one that throws every time would be resent from the phone for ever. After this many failures in a row it is held on Sales → Sync health like a refused record, so the phone lets it go and the error can be fixed and the record applied. Kept below the six tries older handsets make before they give up.",
    default: 4,
    min: 2,
    max: 50,
  },
  {
    key: "mbos.sync.holdMissingParentHours",
    type: "integer",
    category: "mbos-sync",
    label: "Hold a record whose parent never arrives, after this many hours",
    description:
      "An order sent before the visit it belongs to waits for the visit. If the visit has still not reached the office after this many hours of the phone asking, the order is held on Sales → Sync health instead of waiting on the phone for ever.",
    default: 24,
    min: 1,
    max: 720,
  },
  {
    key: "mbos.sync.maxConcurrent",
    type: "integer",
    category: "mbos-sync",
    label: "Handset syncs handled at once",
    description:
      "When more phones than this are syncing at the same moment, the next one is told the server is busy and when to come back (see the next setting), instead of every phone piling onto the database together — which is what happens when a tower comes back or the server restarts. Nothing a phone sent is lost: it is simply sent again a little later.",
    default: 12,
    min: 1,
    max: 200,
  },
  {
    key: "mbos.sync.busyRetrySeconds",
    type: "integer",
    category: "mbos-sync",
    label: "When a busy server tells phones to come back",
    description:
      "Seconds a phone is asked to wait when the server is busy. Each phone adds a random part of this on top, so they do not all come back on the same second.",
    default: 45,
    min: 5,
    max: 900,
  },
  {
    key: "mbos.sync.outboxWakeMinutes",
    type: "integer",
    category: "mbos-sync",
    label: "Wake a quiet phone that is still holding records, after",
    description:
      "Minutes a handset may be silent while its last report said records were waiting to send before the server sends it a silent push to wake its sync. Checked every half hour, and at most once per this many minutes per phone.",
    default: 30,
    min: 10,
    max: 1440,
  },
  {
    key: "mbos.sync.outboxAlertHours",
    type: "integer",
    category: "mbos-sync",
    label: "Tell the salesman and his manager about unsent records after",
    description:
      "Hours the oldest record on a phone may wait to reach the office before the salesman's own phone reminds them to open MBOS where there is signal (it works with no signal at all), and their line manager is told. Repeated at most once per this many hours.",
    default: 4,
    min: 1,
    max: 72,
  },
  {
    key: "mbos.sync.accessTokenMinutes",
    type: "integer",
    category: "mbos-sync",
    label: "Access token life",
    description:
      "Minutes an access token is good for. Short, because it carries no revocation of its own — moving somebody off the field app takes effect when the next one is asked for. The refresh token, which does check the database, lives for the offline login validity above.",
    default: 60,
    min: 5,
    max: 1440,
  },
  /* ------------------------------------------------------------- handsets */
  {
    key: "mbos.devices.onePerPerson",
    type: "boolean",
    category: "mbos-devices",
    label: "One handset per person",
    description:
      "On, somebody signed in on one phone is refused on a second until the first is released — brief §2.2, and the reason is that a field account is a person's own: two live handsets on one login means a day's visits, orders and cash-in-hand that nobody can attribute, and a phone that has quietly left the company still holding a book of customers. Off, the same login opens on as many handsets as it is typed into. Turn it off deliberately and for a reason — a salesman whose phone broke on a Tuesday, a shared handset between shifts — because nothing else in the app distinguishes the two devices afterwards. It does NOT let one person take over a handset registered to somebody else; that stays refused either way.",
    default: true,
  },
  {
    key: "mbos.devices.appLockGraceSeconds",
    type: "integer",
    category: "mbos-devices",
    label: "App lock grace period",
    description:
      "Seconds the app may sit in the background before the fingerprint is asked for again. The lock exists because a field handset carries the whole book — every customer, what each owes, and the ability to place an order — and it spends the day on shop counters. But the app hands off constantly and deliberately: the system camera for a shop photo, WhatsApp to send a receipt, the dialler to ring a customer. Locking on every return would make the salesman prove himself twenty times a morning to finish jobs he was in the middle of, which is how a lock gets turned off. Long enough for a hand-off, short enough that a phone left on a counter closes itself. A cold start always asks, whatever this says.",
    default: 180,
    min: 0,
    max: 3600,
  },

  /* ----------------------------------------------------------------- push */
  {
    key: "mbos.push.enabled",
    type: "boolean",
    category: "mbos-push",
    label: "Send push notifications",
    description:
      "Off, MahekOne still writes every notification — the bell in the app is unaffected and nothing is lost. What stops is the message arriving on a handset that is closed, which is the only way somebody learns about a declined order or a task before they next open the app. Turn it off to silence the field team's phones without losing the record of what they were told.",
    default: true,
  },
  {
    key: "mbos.push.expoProjectId",
    type: "text",
    category: "mbos-push",
    label: "Expo project id",
    description:
      "The id `getExpoPushTokenAsync` asks Expo's service for a token against — a UUID from `eas init`, or from the project's page on expo.dev. It lives HERE rather than only in `app.json` because a value baked into the bundle is a value that needs a new APK on every handset to change, and the last thing this setting should be is another reason to rebuild. The handset reads it from its synced configuration and falls back to `app.json` where this is blank. Empty means no token can be requested at all, and every screen that mentions push says so rather than pretending.",
    default: "",
  },
  {
    key: "mbos.push.quietHours",
    type: "structured",
    category: "mbos-push",
    label: "Quiet hours",
    description:
      "The window a push waits out, as `[from, to]` in 24-hour local time. A field salesman's phone is his own phone, and an order approval at half past eleven at night is a notification that teaches him to turn them off — which costs the ones that matter. `[22, 7]` is ten at night until seven in the morning; equal values mean no quiet hours at all. The notification row is still written immediately either way: what waits is the buzz, not the record.",
    default: [22, 7],
  },
  {
    key: "mbos.push.failureRetentionDays",
    type: "integer",
    category: "mbos-push",
    label: "How long a failed push is kept",
    description:
      "A delivered push is deleted the moment its receipt confirms it — the notification row is the record and a second copy of it is not worth keeping. A FAILED one is kept this long, because it is the only evidence of why somebody never heard about a decision, and it is the list to read before concluding that push does not work.",
    default: 30,
    min: 1,
    max: 365,
  },

  {
    key: "mbos.orders.numberSeriesPrefix",
    type: "text",
    category: "mbos-orders",
    label: "Order number series",
    description:
      "The prefix of a field order's display number — `MBOS/26-27/0041`. The financial year and the sequence are added by the server, in a transaction, because two salesmen offline must never produce the same number.",
    default: "MBOS",
  },
  {
    key: "mbos.payments.receiptSeriesPrefix",
    type: "text",
    category: "mbos-payments",
    label: "Receipt number series",
    description:
      "The prefix of a field receipt's display number — `MRCP/26-27/0041`. Allocated server-side for the same reason the order series is.",
    default: "MRCP",
  },

  /* --------------------------------------------------------------- leads */
  {
    key: "mbos.leads.staleDays",
    type: "integer",
    category: "mbos-leads",
    label: "Lead goes stale after",
    description:
      "Days with no activity before a lead is tagged stale and surfaced to its owner and their manager.",
    default: 30,
    min: 1,
    max: 365,
  },
  {
    key: "mbos.leads.recentDays",
    type: "integer",
    category: "mbos-leads",
    label: "A lead is marked Recently for",
    description:
      "Calendar days (today counts as the first) a newly raised lead carries the Recently badge on the Sales Manager desk. 7 means a lead raised today or in the six days before it.",
    default: 7,
    min: 1,
    max: 90,
  },
  {
    key: "mbos.leads.archiveDays",
    type: "integer",
    category: "mbos-leads",
    label: "Lead is archived after",
    description:
      "Days with no activity and no conversion before a lead archives itself. Archiving is a flag, never a delete — a cold lead is exactly who next year's campaign goes back to. Must be longer than the stale window, or nothing is ever merely stale.",
    default: 90,
    min: 2,
    max: 1095,
  },
  {
    key: "mbos.leads.escalateAfterDays",
    type: "integer",
    category: "mbos-leads",
    label: "Untouched lead escalates after",
    description:
      "Days with no activity before the manager is told. Deliberately shorter than the stale window: the point is to save the lead, not to record that it died.",
    default: 7,
    min: 1,
    max: 90,
  },
  {
    key: "mbos.leads.pinPlaceMaxAccuracyM",
    type: "integer",
    category: "mbos-leads",
    label: "Trust a shop's GPS for its town within",
    description:
      "Metres. A lead or shop whose typed town cannot be placed is placed from its GPS instead, but only where the phone's fix was at least this accurate. A wide fix can sit in the next town.",
    default: 150,
    min: 10,
    max: 2000,
  },
  {
    key: "mbos.leads.pinPlaceMaxAgeMinutes",
    type: "integer",
    category: "mbos-leads",
    label: "Trust a shop's GPS for its town when fresher than",
    description:
      "Minutes. The phone sends its latest known position rather than waiting for a new one; an older reading may have been taken on the road to the shop, so it is not used to place it.",
    default: 10,
    min: 1,
    max: 240,
  },
  {
    key: "mbos.leads.visitsBeforeDecision",
    type: "integer",
    category: "mbos-leads",
    label: "Warn about a Suspect after",
    description:
      "Visits to a lead that is still a Suspect before the handset starts asking the salesman to decide. A warning, never a refusal — he is told the next visit needs an answer, and the visit itself is never blocked.",
    default: 2,
    min: 1,
    max: 10,
  },
  {
    key: "mbos.leads.maxSuspectVisits",
    type: "integer",
    category: "mbos-leads",
    label: "Suspect decision required at",
    description:
      "The visit on which a Prospect-or-not answer becomes mandatory before the visit can be closed. It does NOT stop the visit being made or recorded — a cap that refuses the save is a cap that produces unlogged visits, and the company loses the GPS, the competitor note and the reason to prevent a number reaching four. Beyond it the lead is escalated to the manager instead.",
    default: 3,
    min: 1,
    max: 10,
  },

  {
    key: "mbos.leads.validationScript",
    type: "structured",
    category: "mbos-leads",
    label: "Validation call script",
    description:
      "What the caller reads out and asks on the Prospect validation call. Configuration rather than code because it is CONTENT — the wording will be argued about, improved after a bad call, and translated, and none of that should need a deploy. Each section is a heading and the lines under it; the caller sees them in this order, on the handset and in the console.",
    default: {
      sections: [
        {
          heading: "Introduce yourself — 30 seconds",
          lines: [
            "Good morning, my name is ___ from Mahek Marketing India.",
            "I look after this area with ___, who came to see you on ___.",
            "Is this a good moment, or shall I call back?",
          ],
        },
        {
          heading: "Introduce the company — 30 seconds",
          lines: [
            "We make thinners and coatings and supply shops and factories across the region.",
            "We deliver ourselves, and we can hold stock for a regular customer.",
          ],
        },
        {
          heading: "Check the visit",
          lines: [
            "Did our man explain the products clearly?",
            "What did you make of the quality?",
            "Any thoughts on how we dispatch and how quickly?",
            "And was he alright with you — anything we should know?",
          ],
        },
        {
          heading: "Confirm what they need",
          lines: [
            "What is it you are actually looking for?",
            "Roughly how much do you get through in a month?",
            "Who are you buying from at the moment?",
          ],
        },
      ],
    },
  },

  {
    key: "mbos.samples.reviewAfterDays",
    type: "integer",
    category: "mbos-leads",
    label: "Sample review call after",
    description:
      "Days after the customer CONFIRMS they have the sample before the review call is due. Dated from confirmed receipt and never from dispatch: a review timed from the day we posted it rings somebody still waiting for the parcel, and that call teaches them we do not know where our own stock is.",
    default: 3,
    min: 1,
    max: 30,
  },

  {
    key: "mbos.samples.transitChaseAfterDays",
    type: "integer",
    category: "mbos-leads",
    label: "Chase a sample in transit after",
    description:
      "Days after DISPATCH before somebody is asked to find out where the sample got to. It is the mirror of the review call: that one is dated from confirmed receipt because the customer has it, and this one from dispatch because they do not. A sample that never arrives is the quietest way a lead dies - the salesman assumes it is being tried, the shop assumes we forgot, and nothing on either screen says otherwise.",
    default: 4,
    min: 1,
    max: 30,
  },

  {
    key: "mbos.location.nearbyRadiusOptions",
    type: "structured",
    category: "mbos-location",
    label: "Nearby search radii",
    description:
      "The distances the handset offers when a salesman asks what is near him, in metres. Configuration because a city beat and a district tour do not mean the same thing by 'nearby' — five kilometres is the next lane in Nagpur and half a day in Vidarbha.",
    default: { metres: [1000, 3000, 5000, 10000, 25000] },
  },
  {
    key: "mbos.location.nearbyPerKilometreCost",
    type: "integer",
    category: "mbos-location",
    label: "What a kilometre is worth",
    description:
      "How much a kilometre of travel counts AGAINST a reason to visit, when the handset orders what is nearby. This is the whole trade-off in one number: raise it and the list stays local, lower it and a good reason will send somebody across town. It is configuration and not a constant because a kilometre on a two-wheeler through a market and a kilometre on a district tour are not the same kilometre.",
    default: 12,
    min: 0,
    max: 200,
  },

  /* ------------------------------------------------- maps, kept for offline

     A salesman in a market lane has no signal, and a map that is blank exactly
     where he is standing is worse than no map at all. These decide what a
     handset may download to answer that, and every one of them is a trade
     between the size of the download and how much of the map survives it. */
  /* ------------------------------------------------------------------ maps */
  {
    key: "maps.olaKeyCooldownHours",
    type: "integer",
    category: "maps",
    label: "How long an Ola Maps key rests after Ola refuses it for quota",
    description:
      "Hours. MahekOne can hold several Ola Maps accounts' keys and spends them in order, moving to the next only once Ola has actually refused the one in force — never on a count kept here, which would either abandon a key with quota left on it or go on calling with one that is already dead. A refusal can mean the month is spent or merely that a burst was too fast, and the two arrive looking identical, so a refused key is tried again after this long: too short and a finished account is asked repeatedly for nothing, too long and a key that was only rate-limited for a minute sits out the rest of the day. A key refused in an earlier month is available again whatever this says, because a quota is monthly. It does nothing at all on a deployment holding one key.",
    default: 24,
    min: 1,
    max: 336,
  },
  /* ----------------------------------------------------------- mbos-maps */
  {
    key: "mbos.maps.offlineEnabled",
    type: "boolean",
    category: "mbos-maps",
    label: "Let handsets download maps to work offline",
    description:
      "On, a salesman can save the streets around the places he works so the map still draws with no signal. Off, the screen is not offered at all rather than offered and refused — a control that fails when pressed is worse than one never drawn. Nothing already downloaded is deleted by turning this off; it stops new downloads.",
    default: true,
  },
  {
    key: "mbos.maps.maxZoom",
    type: "integer",
    category: "mbos-maps",
    label: "Closest zoom saved",
    description:
      "How far in a saved map still has streets. THIS IS THE SETTING THAT DECIDES THE SIZE — each step closer is four times the tiles, so 17 is roughly four times the download of 16 and sixteen times that of 15. At 16 a market lane has its name on it, which is the point of the whole feature; at 14 the download is small and the salesman is looking at a map of the town he already knows.",
    default: 16,
    min: 10,
    max: 18,
  },
  {
    key: "mbos.maps.minZoom",
    type: "integer",
    category: "mbos-maps",
    label: "Furthest zoom saved",
    description:
      "How far out a saved map still draws. Costs almost nothing — the whole of a district is four tiles at zoom 9 — and without it the map is blank the moment somebody pinches out to see where an area sits.",
    default: 9,
    min: 0,
    max: 14,
  },
  {
    key: "mbos.maps.areaSeparationKm",
    type: "integer",
    category: "mbos-maps",
    label: "How far apart two places are",
    description:
      "Kilometres between shops before the handset treats them as two places to download rather than one. This is what stops a book spread over a state becoming a single box with three hundred kilometres of farmland in it. Raise it and a salesman downloads fewer, larger maps; lower it and he downloads more, smaller ones, and has to remember which. Shops link in a chain, so a beat running down a highway stays one map however long it is, as long as each step is under this.",
    default: 25,
    min: 1,
    max: 200,
  },
  {
    key: "mbos.maps.paddingMetres",
    type: "integer",
    category: "mbos-maps",
    label: "Margin around the shops",
    description:
      "Metres of map saved beyond the outermost shop. A map that stops at the shop's own doorstep is no use for getting there — this is the road he arrives on, the junction he turns at and the lane behind. It is also what keeps a download useful as the book grows: a shop added next month just outside the old edge is still inside what was saved.",
    default: 2000,
    min: 0,
    max: 20000,
  },
  {
    key: "mbos.maps.bytesPerTileEstimate",
    type: "integer",
    category: "mbos-maps",
    label: "Assumed size of one map tile",
    description:
      "Bytes, used ONLY to tell a salesman what a download will cost before he starts it. A tile over a paint market is several times one over farmland, so this is an estimate and every screen calls it one — but the decision it informs is \"tens of megabytes or hundreds\", and it is right about that. Tune it once somebody has watched a few real downloads finish against what this predicted.",
    default: 45000,
    min: 1000,
    max: 500000,
  },
  {
    key: "mbos.maps.maxPackMegabytes",
    type: "integer",
    category: "mbos-maps",
    label: "Largest map a handset may save",
    description:
      "Megabytes. An area estimated above this is shown with its size and NOT offered — a download that fills a salesman's phone is a phone that stops taking photographs of cheques. If a place somebody genuinely works is over the limit, the fix is to lower \"How far apart two places are\" so it splits into towns, or to save one zoom level less.",
    default: 500,
    min: 20,
    max: 4000,
  },
  {
    key: "mbos.maps.tileCountLimit",
    type: "integer",
    category: "mbos-maps",
    label: "Tiles a handset may hold in total",
    description:
      "A ceiling MapLibre itself enforces across every saved map on the phone, and it ABORTS a download rather than trimming it — so it is deliberately set well above what the megabyte limit above allows. The two are different units and the phone cannot convert between them; if this one binds first, a download the size check had already approved stops part-way with an error about tiles that means nothing to the person reading it. Its own shipped default is 6,000, which is a few square kilometres and no use here at all.",
    default: 250000,
    min: 1000,
    max: 5000000,
  },
  {
    key: "mbos.maps.downloadOnWifiOnly",
    type: "boolean",
    category: "mbos-maps",
    label: "Only download maps on Wi-Fi",
    description:
      "On, the download button says why it is off while the phone is on mobile data. Several hundred megabytes out of a salesman's own data allowance is a real cost to him, and it is the kind he only finds out about at the end of the month. Off, he decides — the size is on the screen either way.",
    default: true,
  },
  {
    key: "mbos.maps.refreshAfterDays",
    type: "integer",
    category: "mbos-maps",
    label: "Call a saved map old after",
    description:
      "Days before a saved map is marked as worth refreshing. Roads do not change quickly, so this is a nudge and never an expiry — nothing is deleted and the old map goes on working. Refreshing re-checks each tile against the server and downloads only what actually changed, so it costs far less than saving the area again.",
    default: 120,
    min: 7,
    max: 1095,
  },

  /* ------------------------------------------------------ the lead funnel */
  {
    key: "leads.suspectMaxVisits",
    type: "integer",
    category: "mbos-leads",
    label: "Visits before a Suspect must be decided (retired)",
    description:
      "No longer read. The cap is \"Suspect decision required at\" (mbos.leads.maxSuspectVisits) — there were two settings for one number, the handset's visit screen and the office's sync read one while the lead record and the command centre read this, and a manager who changed either made the two ends disagree about the same lead. Every reader now uses the other key, and the handset is sent its value under this name too. Kept so a stored value still resolves.",
    default: 3,
    min: 1,
    max: 10,
  },
  {
    key: "leads.duplicateNameSimilarity",
    type: "decimal",
    category: "mbos-leads",
    label: "How alike two shop names must be to be called a possible duplicate",
    description:
      "The Duplicates screen matches a phone and a GSTIN exactly, and it cannot match a name exactly - two records of one shop are two spellings of it. So a name is compared by trigram similarity within the same town, and this is the line. pg_trgm's own default of 0.3 is far too loose here: at 0.3 every second paint shop in a town matches every other on the word \"Paints\", and a list nobody believes is a list nobody opens. Raise it and the screen shows fewer, surer pairs; lower it and somebody has more to read. It decides how much work lands on a person's screen, which is exactly the kind of number a manager wants to turn down after a week of using it.",
    default: 0.55,
    min: 0.1,
    max: 1,
  },
  {
    key: "leads.requireNextAction",
    type: "boolean",
    category: "mbos-leads",
    label: "Every active lead must have a next action",
    description:
      "§24. An upward move is refused unless the lead names what happens next, on what day, and who is doing it. Off, a lead may move with none of the three - which is how a lead sits for six weeks with everybody assuming somebody else is holding it. It never applies to a lead raised before the funnel existed: those carry no sales type and are exempt by design.",
    default: true,
  },
  {
    key: "leads.allowManagerOverride",
    type: "boolean",
    category: "mbos-leads",
    label: "A manager may move a lead past a gate",
    description:
      "§28 with its escape hatch. A system that refuses everything is defeated in a week by people recording the work after the event, and the record then says the process was followed when it was not - which is worse than the gate being open. An override is a manager's alone, it demands a reason, and it stores exactly which conditions were still missing. Off, nobody may pass a gate that is shut.",
    default: true,
  },
  {
    key: "leads.callingDeskDirectPromotion",
    type: "boolean",
    category: "mbos-leads",
    label: "The calling desk converts a Suspect to Prospect directly",
    description:
      "On, the telecaller's own 'Convert to Prospect' promotes the lead the moment the five required answers are on the record - the same gated move a Sales Manager verification would otherwise make, run under the telecaller's own hat, with no verification call in between. Off, completing the five still only asks for a Prospect: it goes to `prospect_request_state = 'awaiting'` and a Sales Manager's own verification call is what promotes it, exactly as it did before this setting existed. Both paths read the same five-answer readiness and the same §28 gate; this decides only who is trusted to press the button that promotes.",
    default: true,
  },
  {
    key: "leads.prospectReasons",
    type: "structured",
    category: "mbos-leads",
    label: "Why a Suspect becomes a Prospect",
    description:
      "§5. A closed list rather than a text box, because the question exists to stop a shop being promoted on the strength of having been walked past - and a free-text field answers it with 'good potential' every time, which is not an answer and cannot be counted. Each entry is a code and a label; the code is what is stored, so rewording a label never orphans the leads already carrying it.",
    default: PROSPECT_REASONS.map((r) => ({ ...r })),
  },
  {
    key: "leads.sampleReasons",
    type: "structured",
    category: "mbos-leads",
    label: "Why the customer wants a trial",
    description:
      "§10. Asked at the moment the sample is requested, for the same reason as the list above: a sample is stock given away, and 'they asked for one' has to be distinguishable from 'they are comparing us against the incumbent'.",
    default: SAMPLE_REASONS.map((r) => ({ ...r })),
  },
  {
    key: "leads.lostReasons",
    type: "structured",
    category: "mbos-leads",
    label: "Why a lead was lost",
    description:
      "§26. A loss nobody explained teaches nothing, which the handset and the server have both refused to accept for as long as the field has existed. What this adds is that the answer is a CODE - so 'how many did we lose on credit terms this quarter' becomes a question somebody can ask, rather than a grep over free text.",
    default: LOST_REASONS.map((r) => ({ ...r })),
  },
  {
    key: "leads.reopenReasons",
    type: "structured",
    category: "mbos-leads",
    label: "Why a lost lead was reopened",
    description:
      "Reversing a Lost lead puts the same record back on its ladder and demands a code, for the reason a loss does: 'how many of the leads we closed came back, and what brought them back' is a question somebody can ask of a code and not of a sentence. Picking 'Other' makes the note mandatory.",
    default: REOPEN_REASONS.map((r) => ({ ...r })),
  },
  {
    key: "leads.deadReasons",
    type: "structured",
    category: "mbos-leads",
    label: "Why a lost lead was marked dead",
    description:
      "Marking a Lost lead Dead is permanent once the requester's reporting manager approves it, so the reason is a code - 'how many did we write off for no response' is a question somebody can ask of a code and not of a sentence. Picking 'Other' makes the note mandatory.",
    default: DEAD_REASONS.map((r) => ({ ...r })),
  },
  {
    key: "leads.verificationFailureReasons",
    type: "structured",
    category: "mbos-leads",
    label: "What the verification call found",
    description:
      "§8. When a sales manager's verification call closes a lead, the loss reason is always 'Verification failed' - this is the second question, and it is the half anybody can act on. 'Verification failed: 18' is a number; 'customer denied the visit: 6, wrong business: 4, duplicate: 3' points at three different fixes. A customer who did not ANSWER the phone is not on this list and never should be: that is an unfinished verification, not a failed one, and folding it in would make every count here read high and mean nothing.",
    default: VERIFICATION_FAILURE_REASONS.map((r) => ({ ...r })),
  },
  {
    key: "leads.holdReasons",
    type: "structured",
    category: "mbos-leads",
    label: "Why a lead was parked",
    description:
      "The six answers to 'why has this stopped'. Coded rather than free text so 'how many genuine opportunities are we parking a quarter, and for what' is a question somebody can ask - four of the six are the customer's doing and two are ours to chase, and that split is the value of counting them. Picking 'Other' makes the remarks mandatory: a code meaning 'something else' with nothing behind it is the one row nobody can act on.",
    default: HOLD_REASONS.map((r) => ({ ...r })),
  },
  {
    key: "leads.stageSkipReasons",
    type: "structured",
    category: "mbos-leads",
    label: "Why a lead skipped Sample / Trial",
    description:
      "The answers a Sales Manager picks when they move a lead from Qualification straight to a later stage and the Sample / Trial rungs are not climbed. Coded rather than free text so 'how many leads skipped the trial, and why' is a question somebody can ask. 'Other' makes the remarks mandatory.",
    default: STAGE_SKIP_REASONS.map((r) => ({ ...r })),
  },
  {
    key: "leads.sampleCancelReasons",
    type: "structured",
    category: "mbos-leads",
    label: "Why a trial was called off",
    description:
      "The eight answers, and they exist to separate THREE different problems one free-text box could not tell apart: a product we could not source is a supply problem, a customer who stopped answering is a customer problem, a price objection is a sales problem. All three read as 'trial cancelled' until somebody can count them, and each is somebody else's to fix. 'Other' makes the remarks mandatory.",
    default: SAMPLE_CANCEL_REASONS.map((r) => ({ ...r })),
  },
  {
    key: "leads.orderBlockers",
    type: "structured",
    category: "mbos-leads",
    label: "What is stopping the first order",
    description:
      "§5.5. Asked as the commitment is taken, beside the day and the size. A forecast with no blocker on it is a number; one with a blocker on it is a number and somebody's work - and coded rather than typed so 'how much are we forecasting behind credit terms this quarter' is a question somebody can ask. 'No blocker' is first and is the default, because it is the ordinary answer and a list whose default is an obstacle teaches a salesman to record one.",
    default: ORDER_BLOCKERS.map((r) => ({ ...r })),
  },
  {
    key: "leads.overrideReasons",
    type: "structured",
    category: "mbos-leads",
    label: "Why a manager overrode a gate",
    description:
      "Only offered where the override setting above is on. The commonest honest answer is the first one - the work was done and recorded afterwards - and naming it is what keeps the override from being used as a shrug.",
    default: OVERRIDE_REASONS.map((r) => ({ ...r })),
  },
  {
    key: "leads.bypassReasons",
    type: "structured",
    category: "mbos-leads",
    label: "Why Accounts converted a lead directly",
    description:
      "Asked on Accounts › Customers › Convert a lead, which turns a lead into a customer we invoice without it climbing the funnel. Stored as a code on the audit row and the stage history, so how often the funnel is skipped, and why, can be counted.",
    default: BYPASS_REASONS.map((r) => ({ ...r })),
  },
  {
    key: "leads.sampleReviewChaseDays",
    type: "structured",
    category: "mbos-leads",
    label: "Chasing a sample review",
    description:
      "§16. Days after the sample was received to ask what they thought, in order. The specification's own ladder is day 2, then 4, then 6, and it does not stop: the LAST interval repeats until there is an answer, because a trial nobody reviewed is stock given away for nothing. The count of times it has been asked is on the sample, and a screen showing 'asked three times' is what tells a manager to ring themselves.",
    default: [2, 4, 6],
  },
  {
    key: "leads.verificationDueDays",
    type: "integer",
    category: "mbos-leads",
    label: "Verification call is due within",
    description:
      "§7, §8. Days from a lead reaching Prospect before the sales manager's verification call is overdue. Deliberately short: the call checks that the visit happened and that Mahek was explained, and both answers decay fast in the customer's memory.",
    default: 2,
    min: 1,
    max: 30,
  },
  {
    key: "leads.selfRaisedVerifierEmail",
    type: "text",
    category: "mbos-leads",
    label: "Who approves a lead its own Sales Manager raised",
    description:
      "The work email of the person who verifies the Prospect, validates the GST number and reviews the Qualification on a lead a Sales Manager raised herself — one she holds the seat on and owns, or that nobody owns. She still collects its answers; the approvals are theirs, so nobody approves their own work. Blank switches the rule off and the Sales Manager approves her own leads as before. A name that matches no active account does the same, so a typo cannot lock a lead.",
    default: "",
  },
  {
    key: "leads.telecallerVerifierEmail",
    type: "text",
    category: "mbos-leads",
    label: "Who verifies a lead a Telecaller converts",
    description:
      "The work email of the person who verifies the Prospect when a Telecaller converts a lead a Calling-desk worker owns. The Telecaller chooses nobody - it goes to this person, whether or not the org chart has filled the lead's Sales Manager seat, and with no regional coverage needed. A lead a salesman owns, a lead somebody personally set a Sales Manager seat on or chose a lead manager for, and a lead a Sales Manager raised herself (that is the setting above) are not affected. Blank switches the rule off and routing is exactly as before. If a name is set but matches no active account, or that person cannot verify, converting such a lead is refused with a message saying so - it is never quietly routed elsewhere.",
    default: "",
  },
  {
    key: "leads.fieldVerifierEmail",
    type: "text",
    category: "mbos-leads",
    label: "Who verifies a lead a Salesman raised or holds",
    description:
      "The work email of the person who verifies the Prospect on a lead a Salesman raised on the handset, and on ANY lead a Salesman currently holds, whoever raised it — a Telecaller's or a Sales Manager's lead that has been given to a Salesman is theirs. They are seated as that lead's Sales Manager, so the seat-based permission and the Sales Manager workspace already reach it; nothing about their level changes. A lead they raised themselves is never theirs to verify: it stays with the desk verifier. Blank switches the rule off and routing is exactly as before. A name that matches no active account refuses conversion of such a lead in words rather than routing it elsewhere.",
    default: "",
  },
  {
    key: "leads.figuresFreshDays",
    type: "integer",
    category: "mbos-leads",
    label: "Conversion figures go stale after",
    description:
      "Days. The monthly requirement, the potential, the product and the competitor are captured once when a suspect becomes a prospect and the qualification checklist deliberately stops re-asking them. Past this many days somebody has to say they still hold before a sample may be sent - one confirmation on one screen, not four fields retyped. 0 switches the check off.",
    default: 60,
    min: 0,
    max: 365,
  },
  {
    key: "leads.sources",
    type: "structured",
    category: "mbos-leads",
    label: "Where a lead came from",
    description:
      "The only answers to 'how did we find this one'. A CODE and a label, like every other list here, so a source can be reworded without every lead raised before today losing its answer - and so 'which sources actually produce customers' is a question somebody can ask, which free text could never answer. Editing this list is how Mahek adds a channel; nothing in the code names a source.",
    default: [
      { code: "salesman_prospecting", label: "Salesman Prospecting" },
      /*
       * role-name-ok — and this is the second marked exception in the
       * codebase, beside the WhatsApp template variable.
       *
       * The guard forbids the word because `telecaller` was a ROLE value that
       * no longer exists: in TypeScript it is silently false, in SQL it is a
       * 500. This is neither. It is a lead SOURCE — the name Mahek gives the
       * channel a lead arrived through — and it is the word he used when he
       * wrote the list out. The code is `telecalling` rather than `telecaller`
       * so that nothing stored anywhere reads like the dead role; only the
       * LABEL keeps his word, which is the half a person reads.
       */
      // role-name-ok — a lead SOURCE's label, not a role value. See above.
      { code: "telecalling", label: "Telecaller" },
      { code: "customer_reference", label: "Existing Customer Reference" },
      { code: "dealer_reference", label: "Dealer / Distributor Reference" },
      { code: "website", label: "Website / Online Enquiry" },
      { code: "whatsapp", label: "WhatsApp Enquiry" },
      { code: "phone", label: "Phone Enquiry" },
      { code: "exhibition", label: "Exhibition / Trade Fair" },
      { code: "walk_in", label: "Walk-in" },
      /*
       * `other` is the only one that ASKS A SECOND QUESTION, and that is
       * Mahek's own instruction: picking it demands Source Details in words.
       *
       * Without it "Other" is where a list goes to die — it is the easiest
       * answer on every dropdown, it costs the person filling the form
       * nothing, and a year later it is the largest bar on the chart with
       * nothing behind it. Made to cost a sentence, it is picked when it is
       * true, and the sentences themselves are what tell Mahek which
       * eleventh source is worth adding to this list.
       */
      { code: "other", label: "Other" },
    ],
  },
  {
    key: "leads.distributorDiscountApprovalPercent",
    type: "integer",
    category: "mbos-leads",
    label: "Discount needing management approval",
    description:
      "§12. A special discount above this routes the distributor appointment past the sales manager to management. The person carrying the target must not be the person allowing the discount that hits it - the same reasoning that keeps order approval away from managers entirely.",
    default: 5,
    min: 0,
    max: 100,
  },
  {
    key: "leads.distributorCreditLimitApprovalPaise",
    type: "integer",
    category: "mbos-leads",
    label: "Credit limit needing management approval",
    description:
      "§12, in paise. A credit limit above this routes the appointment to management. Territory exclusivity always does, whatever the numbers say, because it is the one term that cannot be walked back without taking something away from somebody.",
    /*
     * ₹3,00,000, and it moved from ₹5,00,000 on the owner's own answer.
     *
     * THE SPECIFICATION CONTRADICTS ITSELF HERE, so the number could not be
     * read off it. Its prose says "a credit limit above ₹30,00,000" in two
     * places; the expression it gives beside that prose is
     * `creditLimitRequestedPaise > 30000000`, which in paise is ₹3,00,000 — a
     * hundredth of what the sentence says. One of the two is a typing slip and
     * nothing in the document says which.
     *
     * Mahek settled it: ₹3,00,000. So the EXPRESSION was right and the prose
     * was the slip, which is the opposite of the way that mistake usually
     * runs — rupees typed into a paise field is the common one, and this was
     * an extra zero in a sentence.
     *
     * Worth keeping the whole story rather than just the figure, because the
     * next person to read the specification will hit the same contradiction
     * and needs to know it was asked and answered rather than overlooked.
     *
     * A distributor asking for more than three lakh of credit goes to
     * management. Below it the sales manager's own step still applies —
     * management sign every appointment regardless, which is a separate rule
     * this threshold does not govern; all this decides is whether the routing
     * NAMES the credit limit as the reason.
     */
    default: 30000000,
    min: 0,
  },

  /* --------------------------------------------------------------- tasks */
  {
    key: "mbos.tasks.escalationHours",
    type: "integer",
    category: "mbos-tasks",
    label: "Overdue task escalates after",
    description:
      "Hours past its due date before a task is escalated to the assignee's manager. Escalation is a notification and a flag; the task stays with whoever it was given to.",
    default: 24,
    min: 1,
    max: 720,
  },
  {
    key: "mbos.tasks.requireCompletionNote",
    type: "boolean",
    category: "mbos-tasks",
    label: "Require a note to close a task",
    description:
      "On, a task cannot be marked done without saying what was done. A closed task with nothing against it tells the person who raised it nothing at all.",
    default: true,
  },
  {
    key: "mbos.approvals.escalationHours",
    type: "integer",
    category: "mbos-tasks",
    label: "Approval escalates after",
    description:
      "Hours a request may sit undecided before it escalates. An approval with nowhere to go is a salesman waiting in a shop for an answer nobody is coming with.",
    default: 24,
    min: 1,
    max: 720,
  },

  /* --------------------------------------------------------------- visits */
  {
    key: "mbos.visits.minimumDwellSeconds",
    type: "integer",
    category: "mbos-location",
    label: "A visit must last at least",
    description:
      "Seconds in the shop before a visit counts as verified. Under it the visit still saves — it is marked unverified with the salesman's reason, because refusing the save teaches people to stop logging visits at all.",
    default: 120,
    min: 0,
    max: 3600,
  },
  {
    key: "mbos.visits.minimumNoteChars",
    type: "integer",
    category: "mbos-location",
    label: "Visit notes must be at least",
    description:
      "Characters the salesman writes (or speaks) about a visit before he can check out — what was discussed, what they said, what happens next. It is all the manager and the next visitor get. A shop found closed is exempt. Unlike the dwell floor this is never waived by an unverified save: only he can answer it. 0 turns it off.",
    default: 20,
    min: 0,
    max: 500,
  },
  {
    key: "fieldActivity.cutoverDate",
    type: "text",
    category: "mbos-location",
    label: "First day MBOS is the only record of a visit",
    description:
      "A date, YYYY-MM-DD. Before it, the Activity history screen shows the old field app's sheet (the Activity tab of Mahek EMP 2.0) beside MBOS; from it onwards only MBOS. A sheet row dated on or after it is not stored, not put on a customer's timeline and not counted anywhere — the old app is retired and its past stays exactly as it was read. Moving it later lets a straggler's late entries in; moving it earlier hides rows already stored without deleting them.",
    default: "2026-10-10",
  },
  {
    key: "mbos.travel.maxLegKilometres",
    type: "integer",
    category: "mbos-location",
    label: "Longest single journey to one shop",
    description:
      "Kilometres. A guard against a mistyped odometer, not a limit on how far anybody may travel: 41,208 entered as 4,120 turns one journey into a claim for thirty-seven thousand kilometres, and the policy engine would price it without a murmur. Above this the handset refuses the reading while he is still standing at the meter and can look again — which is the only moment anybody can. It applies to a journey opened from Start visit; a leg typed up afterwards on the Travel screen is a different kind of evidence and is not held to it.",
    default: 400,
    min: 1,
    max: 5000,
  },

  /* ------------------------------------------------------------------ sync */
  {
    key: "mbos.sync.mediaWifiOnly",
    type: "boolean",
    category: "mbos-sync",
    label: "Upload photos on Wi-Fi only",
    description:
      "On, photographs and audio wait for Wi-Fi. Records NEVER wait — a payment reaches the office the moment there is any signal. What waits is the picture of the cheque, not the fact of it.",
    default: false,
  },
  {
    key: "mbos.ai.retainAudioAfterTranscription",
    type: "boolean",
    category: "mbos-sync",
    label: "Keep the recording after transcription",
    description:
      "On, voice notes are kept on the handset once transcribed. Off, they are deleted — but only ever after the transcript is confirmed stored, never merely because the upload finished.",
    default: false,
  },
  {
    key: "hrms.attendance.graceMinutes",
    type: "integer",
    category: "hrms",
    label: "Late check-in grace",
    description:
      "Minutes after the official in-time that still count as on time for the late / early remark. It never refuses a punch-in: people may punch in at any time, and past it the day is only remarked as late.",
    default: 30,
    min: 0,
    max: 240,
  },
  {
    key: "hrms.attendance.fullDayPercent",
    type: "integer",
    category: "hrms",
    label: "Full day at this share of duty",
    description:
      "A checked-out day is a Full Day when the hours worked reach this percentage of the day's duty duration; below it, a Half Day.",
    default: 60,
    min: 1,
    max: 100,
  },
  {
    key: "hrms.attendance.privilegedRangeM",
    type: "integer",
    category: "hrms",
    label: "Office range for HR and admin",
    description:
      "How far from the office, in metres, a person holding the attendance-all power may check in or out.",
    default: 9000,
    min: 0,
    max: 50000,
  },
  {
    key: "hrms.attendance.defaultWindowDays",
    type: "integer",
    category: "hrms",
    label: "Attendance lists open on",
    description:
      "How many days back the attendance lists show before a date filter is chosen.",
    default: 400,
    min: 1,
    max: 3650,
  },
  {
    key: "hrms.attendance.qrEnabled",
    type: "boolean",
    category: "hrms",
    label: "QR-code check-in",
    description:
      "Off in the source for everyone. On, the home card offers scanning the office's QR code instead of the location check.",
    default: false,
  },
  {
    key: "hrms.attendance.qrGraceMinutes",
    type: "integer",
    category: "hrms",
    label: "QR check-in grace",
    description:
      "Grace for QR check-ins (the source's QR rows had none).",
    default: 0,
    min: 0,
    max: 240,
  },
  {
    key: "hrms.attendance.qrFullDayPercent",
    type: "integer",
    category: "hrms",
    label: "QR full day above this share",
    description:
      "A QR day is a Full Day above this percentage of duty (the source used more than 70%).",
    default: 70,
    min: 1,
    max: 100,
  },
  {
    key: "hrms.attendance.presentHours",
    type: "decimal",
    category: "hrms",
    label: "Present when worked at least",
    description:
      "Hours worked, breaks left out, for a day to count as Present (a Full Day on payroll). The same rule as the MBOS handset. A weekday can ask for different hours on People → Working hours.",
    default: 8,
    min: 0.5,
    max: 24,
  },
  {
    key: "hrms.attendance.halfDayHours",
    type: "decimal",
    category: "hrms",
    label: "Half day when worked at least",
    description:
      "Hours worked for a day to count as a Half Day. Below it the day is Absent. Sundays and other week-off days, holidays and approved leave are never Absent.",
    default: 4,
    min: 0.5,
    max: 24,
  },
  {
    key: "hrms.workday.lockEnabled",
    type: "boolean",
    category: "hrms",
    label: "Lock MahekOne until people punch in",
    description:
      "On, every app is locked for an office employee before they punch in, while they are on a break and after they punch out: no page opens (they are sent to the lock screen) and saves are refused on the server. Field salesmen (who punch in on the MBOS handset), people not linked to an employee record, and days off are never locked.",
    default: true,
  },
  {
    key: "hrms.workday.exemptPlatformAdmins",
    type: "boolean",
    category: "hrms",
    label: "Platform administrators are never locked",
    description:
      "On, a platform administrator can use MahekOne without punching in. Off (the default), everybody punches in, administrators included — the lock screen always offers Punch in, so nobody is ever locked out for good.",
    default: false,
  },
  {
    key: "hrms.workday.idleWarnMinutes",
    type: "integer",
    category: "hrms",
    label: "Ask “are you still working?” after",
    description: "Minutes with no activity in any MahekOne tab before the warning appears. Any movement cancels it.",
    default: 25,
    min: 1,
    max: 600,
  },
  {
    key: "hrms.workday.idleBreakMinutes",
    type: "integer",
    category: "hrms",
    label: "Start a break after idle",
    description: "Minutes with no activity before the time becomes a break. It is dated from the last activity, not from this minute.",
    default: 30,
    min: 2,
    max: 600,
  },
  {
    key: "hrms.workday.idleOutMinutes",
    type: "integer",
    category: "hrms",
    label: "Punch out after idle",
    description: "Minutes with no activity before the day is closed, at the last activity. The idle time is never counted as work.",
    default: 60,
    min: 3,
    max: 1440,
  },
  {
    key: "hrms.workday.idleFromHour",
    type: "integer",
    category: "hrms",
    label: "Idle rules start at (hour, 24-hour clock)",
    description: "Before this hour nobody is put on an automatic break or punched out for being idle — they may be in the field. From it, the idle clock counts from this hour or the last activity, whichever is later. 18 is 6 PM; 0 runs the idle rules all day.",
    default: 18,
    min: 0,
    max: 23,
  },
  {
    key: "hrms.workday.breakOutMinutes",
    type: "integer",
    category: "hrms",
    label: "Punch out if a break goes on longer than",
    description: "Minutes. Somebody who starts a break and never comes back is punched out at the start of the break rather than left on a break all night.",
    default: 120,
    min: 1,
    max: 1440,
  },
  {
    key: "hrms.workday.breakReasons",
    type: "text",
    category: "hrms",
    label: "Break reasons",
    description: "Offered when somebody starts a break, separated by commas. Picking one is optional, and no reason has a time limit of its own.",
    default: "Lunch, Tea, Prayer, Personal, Meeting outside, Other",
  },
  {
    key: "hrms.attendance.graceReasons",
    type: "text",
    category: "hrms",
    label: "Grace time reasons",
    description: "Offered when HR adds grace time to an attendance day, separated by commas. One must be picked.",
    default: "Office closed early, Official work outside, Power or internet failure, System problem, Transport delay, Medical or emergency, Permission from manager, Other",
  },
  {
    key: "hrms.office.maxRangeM",
    type: "integer",
    category: "hrms",
    label: "Largest office radius",
    description:
      "The largest check-in radius an office may be given, in metres.",
    default: 20000,
    min: 10,
    max: 50000,
  },
  {
    key: "hrms.ot.enabled",
    type: "boolean",
    category: "hrms",
    label: "Overtime",
    description:
      "Off in the source for everyone. On, the Overtime screen appears in HRMS.",
    default: false,
  },
  {
    key: "hrms.ot.minMinutes",
    type: "integer",
    category: "hrms",
    label: "Shortest overtime",
    description:
      "Overtime of this many minutes or fewer is refused as not overtime.",
    default: 10,
    min: 0,
    max: 240,
  },
  {
    key: "hrms.reports.lateOverMinutes",
    type: "integer",
    category: "hrms",
    label: "Late beyond, on monthly reports",
    description:
      "Monthly reports count check-ins more than this many minutes after the official in-time separately.",
    default: 10,
    min: 0,
    max: 240,
  },
  {
    key: "hrms.payroll.pfRatePercent",
    type: "decimal",
    category: "hrms",
    label: "Employee PF rate",
    description:
      "Percent of half the basic salary deducted as employee PF.",
    default: 12,
    min: 0,
    max: 100,
  },
  {
    key: "hrms.payroll.pfCapPaise",
    type: "integer",
    category: "hrms",
    label: "Employee PF cap",
    description:
      "The most employee PF deducted in a month, in paise (₹1,800).",
    default: 180000,
    min: 0,
    max: 100000000,
  },
  {
    key: "hrms.payroll.employerPfExtraPercent",
    type: "decimal",
    category: "hrms",
    label: "Employer PF extra",
    description:
      "Percent of half the basic added on top of the capped PF for the employer's share (the source's 13% = 12% + 1%).",
    default: 1,
    min: 0,
    max: 100,
  },
  {
    key: "hrms.payroll.esicEmployeePercent",
    type: "decimal",
    category: "hrms",
    label: "Employee ESIC rate",
    description:
      "Percent of gross deducted as ESIC while gross is under the ceiling.",
    default: 0.75,
    min: 0,
    max: 100,
  },
  {
    key: "hrms.payroll.esicEmployerPercent",
    type: "decimal",
    category: "hrms",
    label: "Employer ESIC rate",
    description:
      "Percent of gross the employer adds as ESIC while gross is under the ceiling.",
    default: 3.25,
    min: 0,
    max: 100,
  },
  {
    key: "hrms.payroll.esicCeilingPaise",
    type: "integer",
    category: "hrms",
    label: "ESIC ceiling",
    description:
      "ESIC applies only while gross earning is below this, in paise (₹21,000).",
    default: 2100000,
    min: 0,
    max: 1000000000,
  },
  {
    key: "hrms.payroll.februaryDays",
    type: "integer",
    category: "hrms",
    label: "Days in February",
    description:
      "The source always paid February on 28 days.",
    default: 28,
    min: 28,
    max: 29,
  },
  {
    key: "hrms.performance.dailyDivisor",
    type: "integer",
    category: "hrms",
    label: "Working days in a month (daily targets)",
    description:
      "Monthly sales targets are divided by this to give a day's target.",
    default: 25,
    min: 1,
    max: 31,
  },
  {
    key: "hrms.performance.periodDivisor",
    type: "integer",
    category: "hrms",
    label: "Days in a month (performance points)",
    description:
      "Monthly targets are divided by this and multiplied by the days in the period for performance points.",
    default: 30,
    min: 1,
    max: 31,
  },
  {
    key: "hrms.performance.standardHours",
    type: "integer",
    category: "hrms",
    label: "Standard working hours",
    description:
      "Average hours a day that earn a full working-hour point.",
    default: 8,
    min: 1,
    max: 24,
  },
  {
    key: "hrms.performance.financialYearStart",
    type: "text",
    category: "hrms",
    label: "Financial year start",
    description:
      "The date sales and payment days are counted from, for the daily sales score and for period review points alike. The source kept two dates for one question (2023-04-01 for the score, 2024-04-01 for the points); there is one now.",
    default: "2023-04-01",
  },
  {
    key: "hrms.performance.gstPercent",
    type: "decimal",
    category: "hrms",
    label: "GST added to total sale",
    description:
      "The daily score adds this percentage of GST to the KPI sales amount (the source's 18%).",
    default: 18,
    min: 0,
    max: 100,
  },
  {
    key: "hrms.performance.employeeOfMonthPercent",
    type: "integer",
    category: "hrms",
    label: "Employee of the Month at",
    description:
      "Overall monthly performance at or above this percentage.",
    default: 90,
    min: 0,
    max: 100,
  },
  {
    key: "hrms.tasks.eodWhatsappNumber",
    type: "text",
    category: "hrms",
    label: "Task EOD goes to",
    description:
      "The WhatsApp number Send Task EOD opens, with country code.",
    default: "919822824973",
  },
  {
    key: "hrms.calling.historyDays",
    type: "integer",
    category: "hrms",
    label: "Calling history",
    description:
      "How many days the Calling history tab shows.",
    default: 10,
    min: 1,
    max: 365,
  },
  {
    key: "hrms.calling.suggestionFactor",
    type: "integer",
    category: "hrms",
    label: "Suggestion: calls per order",
    description:
      "How many calls one order is worth when deciding whether to keep following a customer up: calls − this × orders.",
    default: 7,
    min: 0,
    max: 100,
  },
  {
    key: "hrms.calling.suggestionThreshold",
    type: "integer",
    category: "hrms",
    label: "Suggestion: deactivate above",
    description:
      "Where calls − factor × orders is at or below this, the suggestion is “Keep following up”; above it, “Consider deactivating”.",
    default: 7,
    min: 0,
    max: 1000,
  },
  {
    key: "hrms.sales.activityWindowDays",
    type: "integer",
    category: "hrms",
    label: "Sales activity lists open on",
    description:
      "How many days back the sales activity list shows by default.",
    default: 500,
    min: 1,
    max: 3650,
  },
  {
    key: "hrms.holidays.editWindowDays",
    type: "integer",
    category: "hrms",
    label: "Holidays editable for",
    description:
      "A holiday more than this many days in the past can no longer be edited.",
    default: 366,
    min: 1,
    max: 3650,
  },
  {
    key: "hrms.payroll.ptSlabs",
    type: "structured",
    category: "hrms",
    label: "Professional tax slabs",
    description:
      "Maharashtra PT by gender: up to each gross (paise) the tax is the figure beside it; above the last, the rest. February uses the February figure.",
    default: { female: [{ upToPaise: 2500000, pt: 0 }], male: [{ upToPaise: 750000, pt: 0 }, { upToPaise: 1000000, pt: 17500 }], rest: 20000, february: 30000 },
  },
  {
    key: "hrms.payroll.lateBands",
    type: "structured",
    category: "hrms",
    label: "Late marks to half-days",
    description:
      "Late check-ins in a month, and the half-days of salary deducted for them: at least the first number gives the second.",
    default: [[25, 5], [20, 4], [15, 3], [10, 2], [5, 1]],
  },
  {
    key: "hrms.payroll.cycles",
    type: "structured",
    category: "hrms",
    label: "Payroll cycles",
    description:
      "Each cycle is its own payroll run: its key, the name HR reads, and the day of the following month it pays. Who is in which cycle is the cycle rule, unless HR moves a person on the Payroll tab.",
    default: [
      { key: "probation", label: "Probation", payDay: 18 },
      { key: "regular", label: "Regular", payDay: 7 },
    ],
  },
  {
    key: "hrms.payroll.cycleRule",
    type: "structured",
    category: "hrms",
    label: "Who is paid in which cycle",
    description:
      "Somebody who joined fewer than newJoinerMonths months before the end of the month being paid is in the newJoinerCycle; everybody else in otherwise. A person HR moves on the Payroll tab stays where they were moved.",
    default: { newJoinerCycle: "probation", newJoinerMonths: 6, otherwise: "regular" },
  },
  {
    key: "hrms.payroll.payingBank",
    type: "text",
    category: "hrms",
    label: "Bank salaries are paid from",
    description: "Named on the Payroll tab and the bank transfer file. A beneficiary whose IFSC starts with this bank's code is paid within the bank; everybody else by NEFT.",
    default: "HDFC",
  },
  {
    key: "hrms.payroll.journalLedgers",
    type: "structured",
    category: "hrms",
    label: "Payroll journal ledgers",
    description: "The Tally ledger names the payroll journal file books each part of a run to.",
    default: {
      salaries: "Salaries & Wages",
      employerPf: "Employer PF Contribution",
      employerEsic: "Employer ESIC Contribution",
      reimbursements: "Staff Reimbursements",
      pfPayable: "PF Payable",
      esicPayable: "ESIC Payable",
      ptPayable: "Professional Tax Payable",
      advances: "Staff Advances",
      net: "Salary Payable",
    },
  },
  {
    key: "hrms.advance.capTiers",
    type: "structured",
    category: "hrms",
    label: "Salary advance limit by service",
    description:
      "How many months of salary a person may owe in advances at once, by months of service: from each number of months, the multiple beside it. Covers old balances, requests waiting and the new one together.",
    default: [{ fromMonths: 0, times: 0 }, { fromMonths: 6, times: 1 }, { fromMonths: 12, times: 2 }],
  },
  {
    key: "hrms.advance.maxMonths",
    type: "integer",
    category: "hrms",
    label: "Longest advance repayment",
    description: "The most months a person may ask to repay a salary advance over. Advances are interest-free.",
    default: 6,
    min: 1,
    max: 24,
  },
  {
    key: "hrms.exit.standardNoticeDays",
    type: "integer",
    category: "hrms",
    label: "Standard notice period",
    description:
      "Calendar days of notice the company expects from somebody who resigns. It proposes the last working day on a resignation; the contract, the employee's category and the law can all differ, and HR decides the real date when it accepts the resignation.",
    default: 30,
    min: 0,
    max: 365,
  },
  {
    key: "hrms.inbox.slaDays",
    type: "integer",
    category: "hrms",
    label: "Days a decision may wait",
    description: "How many days a request may wait in the Approvals inbox before the HR desk shows it as past its time.",
    default: 2,
    min: 1,
    max: 30,
  },
  {
    key: "hrms.performance.weights",
    type: "structured",
    category: "hrms",
    label: "Daily score weights",
    description:
      "The nine components of the daily sales score and their maximum points (they total 100).",
    default: { visits: 10, timeCust: 5, noteLen: 5, hours: 10, km: 5, amount: 20, litres: 20, outstanding: 20, tasks: 5 },
  },
  {
    key: "hrms.performance.staffOffices",
    type: "structured",
    category: "hrms",
    label: "Staff performance offices",
    description:
      "Monthly staff performance is worked out for active employees of these offices (the source: Mahek Marketing India).",
    default: ["Mahek Marketing India"],
  },
  {
    key: "hrms.performance.timeGivenBase",
    type: "integer",
    category: "hrms",
    label: "Minutes a visit for full time marks",
    description: "Time with customers earns its full daily mark at this many minutes per visit.",
    default: 5,
    min: 1,
    max: 240,
  },
  {
    key: "hrms.performance.descriptionBase",
    type: "integer",
    category: "hrms",
    label: "Note characters a visit for full marks",
    description: "Meeting notes earn their full daily mark at this many characters per visit, not counting spaces and commas.",
    default: 25,
    min: 1,
    max: 1000,
  },
  {
    key: "hrms.performance.outstandingBands",
    type: "structured",
    category: "hrms",
    label: "Average payment days bands",
    description: "Average payment days under the first earn the full outstanding mark, under the second half, under the third a quarter, beyond it nothing.",
    default: [15, 30, 45],
  },
  {
    key: "hrms.performance.pointBands",
    type: "structured",
    category: "hrms",
    label: "Performance point bands",
    description: "Minutes a day with customers and note characters a visit: above the first number a full point, above the second half a point.",
    default: { time: [180, 90], description: [25, 15] },
  },
  {
    key: "erp.purchase.ownVehicleRatePerKmPaise",
    type: "integer",
    category: "erp",
    label: "Own vehicle rate per km",
    description:
      "Paise per kilometre. A purchase inward brought in on Mahek's own vehicle is costed at kilometres × this rate, so nobody prices our own tempo by hand. The rate is copied onto each inward as it is saved, so changing it later never reprices a journey already made. Zero means no rate is approved yet, and an own-vehicle inward is refused until one is.",
    default: 0,
    min: 0,
    max: 100000,
  },
  {
    key: "erp.billRequests.amberMinutes",
    type: "integer",
    category: "erp",
    label: "Bill request waiting: amber after (minutes)",
    description:
      "On Accounts → Bills to make in Tally, a bill the factory asked for turns amber once it has waited this long without being confirmed. It changes nothing but the colour: the request stays where it is.",
    default: 60,
    min: 1,
    max: 10080,
  },
  {
    key: "erp.billRequests.redMinutes",
    type: "integer",
    category: "erp",
    label: "Bill request waiting: red after (minutes)",
    description:
      "The same page turns a request red once it has waited this long, and the oldest waiting time at the top turns red with it. Read as the amber limit if it is set lower.",
    default: 120,
    min: 1,
    max: 10080,
  },
  {
    key: "erp.money.approvalAbovePaise",
    type: "integer",
    category: "erp",
    label: "Office expense needing the accountant's review (paise)",
    description:
      "An office expense on Petty Cash → Expenses worth more than this goes to the accountant's review list after it is recorded. Petty cash and bills against an advance are always reviewed, whatever their size. It never stops the expense being recorded: an expense is entered when it is paid. 0 sends no office expense for review. In paise: 50,00,000 is ₹50,000.",
    default: 5_000_000,
    min: 0,
  },
  {
    key: "erp.money.advanceBillsDays",
    type: "integer",
    category: "erp",
    label: "Days an employee has to submit bills against an advance",
    description:
      "When an advance is given, the day its bills are due is this many days later, unless the person giving it chooses another day. An advance with no bills past that day is flagged on Petty Cash → Advances and the overview.",
    default: 7,
    min: 1,
    max: 90,
  },
  {
    key: "erp.money.bankMatchDays",
    type: "integer",
    category: "erp",
    label: "Days either side a bank line may match a transaction",
    description:
      "On Petty Cash → Bank statement, a transaction is offered as a match for a bank line when the amount agrees and their dates are within this many days. A line that names the transaction's UTR or cheque number is offered whatever the dates.",
    default: 7,
    min: 0,
    max: 60,
  },
  {
    key: "erp.returns.ownerApprovalPaise",
    type: "integer",
    category: "erp",
    label: "Material return needing the owner's approval (paise)",
    description:
      "A purchase return or customer return worth more than this, with GST, needs the owner (an ERP administrator) to approve it as well, after the ordinary approval. 0 switches the second approval off. In paise: 1,00,00,000 is ₹1,00,000.",
    default: 10_000_000,
    min: 0,
  },
  {
    key: "erp.returns.unallocatedDays",
    type: "integer",
    category: "erp",
    label: "Customer returns: how far back a line with no lot can be returned (days)",
    description:
      "A customer return is raised against the order line the goods went out on. A line that went out with no lot allocated — the Taken Order history, or stock dispatched before batch codes — is offered when its order is no older than this, and the batch is read off the returned cans. Lines with a lot allocated are offered whatever their age.",
    default: 180,
    min: 0,
    max: 3650,
  },
  {
    key: "erp.stockCheck.onRequirement",
    type: "boolean",
    category: "erp",
    label: "Count stock before every purchase requirement (retired)",
    description:
      "RETIRED — nothing reads this. A purchase requirement used to open a blind count of its item and wait until the count was entered; that step was taken out of the purchase flow in November 2026, and a requirement now goes straight to its purchase method whatever this says. Stock is counted on Stock accuracy instead. Kept so a stored value has a name.",
    default: true,
  },
  {
    key: "erp.stockCheck.tolerancePercent",
    type: "decimal",
    category: "erp",
    label: "Count tolerance (% of the book)",
    description:
      "How far a physical count may sit from the reconciled book before it is a red flag, as a percentage of the book. An item can carry its own tolerance on its master record.",
    default: 2,
    min: 0,
    max: 50,
  },
  {
    key: "erp.stockCheck.toleranceFloor",
    type: "decimal",
    category: "erp",
    label: "Smallest tolerance (litres or pieces)",
    description:
      "A tolerance never smaller than this, so an item whose book is near zero does not flag on a single can or a cupful.",
    default: 1,
    min: 0,
    max: 1000,
  },
  {
    key: "erp.stockCheck.unexpectedQtyPercent",
    type: "integer",
    category: "erp",
    label: "Quantity above what the count justifies (retired)",
    description:
      "RETIRED — nothing reads this. It flagged a requirement \"More than the shelf needs\" against the blind count raised with it, which is no longer raised. Kept so a stored value has a name.",
    default: 25,
    min: 0,
    max: 1000,
  },
  {
    key: "erp.stockCheck.dailyCount",
    type: "integer",
    category: "erp",
    label: "Cycle counts a day",
    description:
      "How many items the daily cycle count picks, ranked by ABC class, how overdue, how much they move and how often they were wrong. Zero stops the daily cycle count.",
    default: 10,
    min: 0,
    max: 500,
  },
  {
    key: "erp.stockCheck.cycleDaysA",
    type: "integer",
    category: "erp",
    label: "Count class A items every (days)",
    description: "The items making up the first 80% of the value that moved over the last 90 days. Halved while an item has a recent discrepancy.",
    default: 30,
    min: 1,
    max: 365,
  },
  {
    key: "erp.stockCheck.cycleDaysB",
    type: "integer",
    category: "erp",
    label: "Count class B items every (days)",
    description: "The items making up the next 15% of the value that moved.",
    default: 60,
    min: 1,
    max: 365,
  },
  {
    key: "erp.stockCheck.cycleDaysC",
    type: "integer",
    category: "erp",
    label: "Count class C items every (days)",
    description: "Everything else, including items that did not move.",
    default: 90,
    min: 1,
    max: 730,
  },
  {
    key: "erp.stockCheck.fullCountDays",
    type: "integer",
    category: "erp",
    label: "Full count every (days)",
    description:
      "A comprehensive count of every item with stock is due this often; the dashboard says when it is due. Zero turns the reminder off.",
    default: 180,
    min: 0,
    max: 730,
  },
  {
    key: "erp.purchase.receiptTolerancePercent",
    type: "integer",
    category: "erp",
    label: "Quantity difference that is flagged",
    description:
      "A goods receipt is never refused for its quantity: whatever arrives is received, and the person making the GRN corrects the PO with a correction line (the extra, or a shortfall when nothing more is coming), at the line's own rate. This is how far, in percent of what was ordered and in either direction, a PO line may end up from its original quantity before the PO is flagged \"Quantity differs from PO\" for the purchase desk. The flag stops nothing.",
    default: 10,
    min: 0,
    max: 100,
  },
  {
    key: "erp.purchase.testWaitingHours",
    type: "integer",
    category: "erp",
    label: "Lot testing · waiting too long after (hours)",
    description:
      "A chemical lot routed to testing is held out of stock until it is tested and verified. On Lot testing, a lot still waiting (to be tested, or for the verifier) longer than this many hours since it arrived at the gate has its Waiting figure drawn in red. 0 never flags. It stops nothing.",
    default: 24,
    min: 0,
    max: 720,
  },
  {
    key: "erp.purchase.rmStockHideBelow",
    type: "decimal",
    category: "erp",
    label: "Raw material stock · hide what is below",
    description:
      "On Stock on hand → Raw material, a lot (or a can/box item's total) holding less than this, in its own unit, is a remainder rather than stock to act on and is not listed — it still counts in every total and in an item's lots. An item drawn below zero is always shown. 0 lists everything above zero.",
    default: 1,
    min: 0,
    max: 1000,
  },
  {
    key: "erp.purchase.poWatiTemplate",
    type: "text",
    category: "erp",
    label: "Purchase orders · Wati template",
    description:
      "The name of the APPROVED Wati template a PO goes out as when it is shared on WhatsApp. It may use {{name}} (who it is sent to), {{vendor}}, {{po}}, {{items}}, {{total}}, {{deliver_to}}, {{delivery}}, {{link}} (the PO's PDF) and {{message}} (what the sender wrote, link included). A template asking for anything else is not used. Blank, or WhatsApp switched off in HQ: WhatsApp opens on the sender's own phone with the message written.",
    default: "",
  },
  {
    key: "erp.purchase.poCompanyName",
    type: "text",
    category: "erp",
    nullable: true,
    label: "Printed PO · company name",
    description:
      "The company name on the printed purchase order's letterhead and above its signature.",
    default: "Mahek Marketing India",
  },
  {
    key: "erp.purchase.poCompanyOffice",
    type: "text",
    category: "erp",
    nullable: true,
    label: "Printed PO · office address",
    description:
      "The office address on the printed purchase order's letterhead. Blank: the line is left off.",
    default: "",
  },
  {
    key: "erp.purchase.poCompanyFactory",
    type: "text",
    category: "erp",
    nullable: true,
    label: "Printed PO · factory address",
    description:
      "The factory address on the printed purchase order's letterhead. Blank: the line is left off.",
    default: "",
  },
  {
    key: "erp.purchase.poCompanyPhone",
    type: "text",
    category: "erp",
    nullable: true,
    label: "Printed PO · phone",
    description:
      "The phone number on the printed purchase order's letterhead. Blank: it is left off.",
    default: "",
  },
  {
    key: "erp.purchase.poCompanyEmail",
    type: "text",
    category: "erp",
    nullable: true,
    label: "Printed PO · email",
    description:
      "The email address on the printed purchase order's letterhead. Blank: it is left off.",
    default: "",
  },
  {
    key: "erp.purchase.poCompanyWebsite",
    type: "text",
    category: "erp",
    nullable: true,
    label: "Printed PO · website",
    description:
      "The website on the printed purchase order's letterhead. Blank: it is left off.",
    default: "",
  },
  {
    key: "erp.purchase.poCompanyGstin",
    type: "text",
    category: "erp",
    nullable: true,
    label: "Printed PO · company GSTIN",
    description:
      "The company's own GSTIN on the printed purchase order. Blank: it is left off.",
    default: "",
  },
  {
    key: "erp.purchase.poCompanyMsme",
    type: "text",
    category: "erp",
    nullable: true,
    label: "Printed PO · MSME details",
    description:
      "Printed beside the GSTIN as typed, for example a registration number. Blank: it is left off.",
    default: "",
  },
  {
    key: "erp.purchase.poSignatoryName",
    type: "text",
    category: "erp",
    nullable: true,
    label: "Printed PO · authorised signatory",
    description:
      "The name printed under the blank signature line of a purchase order. Blank: only the designation prints.",
    default: "",
  },
  {
    key: "erp.purchase.poSignatoryTitle",
    type: "text",
    category: "erp",
    nullable: true,
    label: "Printed PO · signatory designation",
    description:
      "The designation printed under the signatory's name on a purchase order. Blank: it is left off.",
    default: "Authorised Signatory",
  },
  {
    key: "erp.purchase.poSignatureType",
    type: "text",
    category: "erp",
    label: "Printed PO · signature type",
    description:
      "How a printed purchase order is signed. Written name: the authorised signatory's name in handwriting. Uploaded photo: the signature photo below. Where the name or the photo has not been filled in, the space is left blank.",
    options: ["Written name", "Uploaded photo"],
    default: "Written name",
  },
  {
    key: "erp.purchase.poSignatureImage",
    type: "text",
    category: "erp",
    nullable: true,
    format: "image",
    label: "Printed PO · signature photo",
    description:
      "A photo or scan of the authorised signature, printed on every purchase order when the signature type is Uploaded photo. A PNG with a transparent background looks best. Everybody who can open Print PO prints it.",
    default: "",
  },
  {
    key: "erp.purchase.poTerms",
    type: "text",
    category: "erp",
    nullable: true,
    label: "Printed PO · terms and conditions",
    description:
      "The terms printed on every purchase order, one per line, numbered in order. {delivery_location} becomes the PO's delivery godown and {payment_period} becomes the PO's payment terms. Blank: the terms section is left off.",
    default: DEFAULT_PO_TERMS,
  },
  {
    key: "erp.purchase.poGstPercent",
    type: "integer",
    category: "erp",
    label: "GST on a PO from a requirement",
    description:
      "The GST rate written on a PO line made from a requirement — linked from the Quotation manager, or created at the item's price. Neither the sheet nor the raw material holds a GST rate, so this is the rate the ERP PO, the register and the vendor payout read.",
    default: 18,
    min: 0,
    max: 28,
  },
  {
    key: "erp.production.recipeTolerancePercent",
    type: "integer",
    category: "erp",
    label: "Recipe tolerance",
    description:
      "How far above its product's recipe a batch line may use a raw material before the SFG batches list flags it, in percent. The flag asks somebody to look; it never refuses a batch.",
    default: 5,
    min: 0,
    max: 100,
  },
  {
    key: "erp.factory.packBatchBoxes",
    type: "integer",
    category: "erp",
    label: "Factory app · boxes in a packing batch",
    description:
      "How many boxes make one packing batch on the factory floor. The factory app opens an ERP packing batch of this many boxes and fills it from what the packers count; a batch short of it stays incomplete and is not packing stock until it is full.",
    default: 50,
    min: 1,
    max: 1000,
  },
  {
    key: "erp.factory.mixTolerancePercent",
    type: "decimal",
    category: "erp",
    label: "Factory app · mixing output limit",
    description:
      "How far, in percent either way, the litres a mixing batch made may differ from its batch sheet before the Production Head is asked to check it. It never refuses the batch.",
    default: 1.5,
    min: 0,
    max: 50,
  },
  {
    key: "erp.factory.dispatchDue",
    type: "text",
    category: "erp",
    label: "Factory app · loading due by",
    description: "The time, as HH:MM, a loading job made from an ERP order is due by on the dispatch team's phones.",
    default: "17:00",
  },
  {
    key: "erp.drums.minEmptyKg",
    type: "decimal",
    category: "erp",
    label: "Empty drum · lightest weight accepted (kg)",
    description:
      "An empty drum weighed below this is not saved: it is weighed again, or saved only with the Production Head's approval written on it. Catches a scale left at zero or a typed 1.8 meant as 18.",
    default: 2,
    min: 0,
    max: 100,
  },
  {
    key: "erp.drums.maxEmptyKg",
    type: "decimal",
    category: "erp",
    label: "Empty drum · heaviest weight accepted (kg)",
    description:
      "An empty drum weighed above this is not saved: a drum that heavy is usually not empty. Checked again, or saved only with the Production Head's approval written on it.",
    default: 40,
    min: 1,
    max: 500,
  },
  {
    key: "erp.drums.varianceAlertKg",
    type: "decimal",
    category: "erp",
    label: "Empty drum · tare variance worth a look (kg)",
    description:
      "An empty drum heavier or lighter than the supplier declared on the GRN by more than this is flagged on the variance report and raises an alert. The GRN's own figure is never changed.",
    default: 1.5,
    min: 0,
    max: 100,
  },
  {
    key: "erp.drums.varianceAlertPercent",
    type: "decimal",
    category: "erp",
    label: "Empty drum · tare variance worth a look (%)",
    description: "The same, as a percentage of the declared tare. Either limit being passed flags the drum.",
    default: 15,
    min: 0,
    max: 500,
  },
  {
    key: "erp.drums.sameLotMinutes",
    type: "integer",
    category: "erp",
    label: "Empty drum · ask \"is this a different drum?\" within (minutes)",
    description:
      "A label names a LOT, and a lot can bring several drums. A second drum of the same lot scanned within this many minutes of the last is saved only after the person confirms it is a different drum, so one drum scanned twice is not counted twice.",
    default: 120,
    min: 0,
    max: 10080,
  },
  {
    key: "erp.drums.inUseFrom",
    type: "text",
    category: "erp",
    label: "Drums · counted as in use from GRNs received on or after",
    description:
      "A date, YYYY-MM-DD. A Chemical lot received on or after it lists each of its drums as \"In use, not yet emptied\" from the day the GRN is saved, until production records it empty: Mahek's on Mahek stock, a supplier's on Supplier returnable and Pending by supplier, and ones whose owner nobody recorded on Needs review. Lots received earlier came in before drums were tracked, so their drums are only listed once somebody records them empty or adds them as opening stock. Move it earlier to bring older lots in.",
    default: "2026-10-11",
  },
  {
    key: "erp.drums.factoryDepartments",
    type: "text",
    category: "erp",
    label: "Factory app · departments that record empty drums",
    description:
      "Comma-separated factory departments whose people see Empty drum entry on the factory phone: mixing, filling, packing, dispatch, qc. A Production Head and any department supervisor always do.",
    default: "mixing, qc",
  },
  {
    key: "erp.production.sfgResidueLitres",
    type: "decimal",
    category: "erp",
    label: "SFG left in a lot that is written off",
    description:
      "Litres. A filling that leaves an SFG lot with less than this, but more than nothing, writes the rest off to Item Lost Record at once: what is left at the bottom of a tank cannot fill a can. The factory phone also stops offering a lot under this. 0 turns it off.",
    default: 1,
    min: 0,
    max: 20,
  },
  {
    key: "erp.factory.shift",
    type: "text",
    category: "erp",
    label: "Factory app · shift line",
    description: "The shift the factory app names under each person's work place, e.g. \"Shift A · 06:00–14:00\".",
    default: "Shift A · 06:00–14:00",
  },
  {
    key: "erp.factory.push",
    type: "boolean",
    category: "erp",
    label: "Factory app · ring the phone",
    description:
      "Send a notification to a worker's Factory phone when a job is given to them, when quality approves or rejects a lot they mixed or will fill, and when the supervisor decides something they sent. Off, nothing is lost: the job is still on their list and the answer is still in the app — the phone just does not ring.",
    default: true,
  },
  {
    key: "erp.factory.reachRadiusM",
    type: "integer",
    category: "erp",
    label: "Factory app · reached transporter radius",
    description:
      "Metres. A loader may mark bills reached at the transporter only when the phone is this close to one of that transporter's godown pins. The pin is the one set on Logistics → Transporters, or read off the first loader's phone standing at a godown that had none. Further away the phone refuses and offers to send it to the supervisor, who can move the pin.",
    default: 500,
    min: 50,
    max: 5000,
  },
  {
    key: "erp.factory.reachAccuracyM",
    type: "integer",
    category: "erp",
    label: "Factory app · GPS needed to mark reached",
    description:
      "Metres. How sure the phone's position must be before it is compared with the godown's pin. A phone indoors often reads 100 m or worse at first and sharpens within seconds outside; the app waits for this and tells the loader to step outside if it does not come.",
    default: 100,
    min: 10,
    max: 1000,
  },
  {
    key: "erp.factory.pinAccuracyM",
    type: "integer",
    category: "erp",
    label: "Factory app · GPS needed to set a godown's pin",
    description:
      "Metres. Stricter than the check above, because a pin read off a phone becomes the place every later loader is measured against. A godown pinned badly can always be moved on Logistics → Transporters.",
    default: 50,
    min: 5,
    max: 500,
  },
  {
    key: "erp.dispatch.requireScan",
    type: "boolean",
    category: "erp",
    label: "Scan every box before dispatch",
    description:
      "On: a billed line whose lots carry box ids cannot be dispatch-verified until every box (or labelled loose unit) on it has been scanned at the Dispatch desk and passed the order check. Stock packed before box ids existed has none and is not held back. Off: scanning is still offered and still checked, but Do Verified no longer waits for it — for a day the scanners are down.",
    default: true,
  },
  {
    key: "erp.labels.dotsPerMm",
    type: "integer",
    category: "erp",
    label: "Label printer · dots per millimetre",
    description:
      "How fine the label printers print: 8 for a 203 dpi printer, which is what most are, and 12 for a 300 dpi one. It is printed on the printer's own self-test label. Labels sent straight to the printer are drawn at exactly this, so the wrong figure prints every label at two thirds or one and a half times its size.",
    default: 8,
    min: 6,
    max: 24,
  },
  {
    key: "erp.labels.gapMm",
    type: "decimal",
    category: "erp",
    label: "Label printer · gap between labels",
    description:
      "Millimetres of backing paper between one label and the next on the roll. The printer finds the top of each label from it, so a figure that does not match the roll makes the print creep down the label, a little further each time.",
    default: 3,
    min: 0,
    max: 10,
  },
  {
    key: "erp.labels.shiftMm",
    type: "decimal",
    category: "erp",
    label: "Label printer · move the print up or down",
    description:
      "Millimetres to move everything printed on a label, along the roll, for labels sent straight to the printer. Use it when every label comes out the same distance too high or too low — the print running onto the label before or after — once the printer has been calibrated to the roll (hold the feed button until it feeds a few labels and stops). If the print moves the wrong way, use the same figure with a minus sign. 0 sends nothing. It has no effect on the browser's own print dialog.",
    default: 0,
    min: -20,
    max: 20,
  },
  {
    key: "erp.labels.direction",
    type: "integer",
    category: "erp",
    label: "Label printer · which way up",
    description:
      "0 or 1: which edge of the label leaves the printer first. If labels sent straight to the printer come out upside down for the way they are peeled and stuck, change this to the other value. It has no effect on the browser's own print dialog.",
    default: 1,
    min: 0,
    max: 1,
  },
  {
    key: "erp.logistics.notifyCustomers",
    type: "boolean",
    category: "erp",
    label: "Tell customers where their goods are",
    description:
      "On: attaching an LR to a bill, every status update logistics shares, a problem on the road and the delivery each write a WhatsApp to the party. It goes through Wati where the founder has WhatsApp switched on and a logistics template is named below; otherwise it waits under Logistics → Customer messages for somebody to send it by hand. Off: nothing is written for customers, and the updates stay inside MahekOne.",
    default: true,
  },
  {
    key: "erp.logistics.watiTemplate",
    type: "text",
    category: "erp",
    label: "Logistics · Wati template",
    description:
      "The name of the APPROVED Wati template logistics messages go out as. It may use {{name}}, {{bill_no}}, {{lr_no}}, {{lr_date}}, {{transporter}}, {{boxes}}, {{status}}, {{expected}}, {{track_link}} and {{message}} (the whole update in one line). A template asking for anything else is not sent. Blank: every message is sent by hand.",
    default: "",
  },
  {
    key: "erp.logistics.signature",
    type: "text",
    category: "erp",
    label: "Logistics · message signature",
    description: "The line every customer message ends with.",
    default: "Mahek Marketing India",
  },
  {
    key: "erp.tracking.enabled",
    type: "boolean",
    category: "erp",
    label: "Customer order tracking",
    description:
      "On: every order gets one tracking link the moment the back office verifies it, and the customer's page follows it through preparation, the invoice, dispatch and transport to delivery. Off: no new link is made and nothing new is sent; links already made keep working.",
    default: true,
  },
  {
    key: "erp.tracking.watiTemplate",
    type: "text",
    category: "erp",
    label: "Order tracking · Wati template",
    description:
      "The APPROVED Wati template for every order tracking message that has no template of its own below. Because the same template then carries the confirmation, invoice, dispatch and hold messages, its fixed words must fit all of them — in practice it says little beyond {{message}}. It may use {{name}}, {{order_no}}, {{order_date}}, {{items}}, {{track_link}} and {{message}} (the whole message in one line). A template asking for anything else is not sent. Blank: a message with no template of its own waits under Logistics → Customer messages to be sent by hand.",
    default: "",
  },
  {
    key: "erp.tracking.watiTemplates",
    type: "structured",
    category: "erp",
    label: "Order tracking · Wati template for each message",
    description:
      'An APPROVED Wati template per kind of message, used in place of the shared one above: {"confirmed": "order_confirmed_v1"}. Kinds: confirmed, invoice, dispatched, hold, resolved. A template that says "your order has been confirmed" must never carry a dispatch update, which is why each kind can have its own. Same variables as above. A kind left out uses the shared template, or waits to be sent by hand.',
    default: { confirmed: "order_confirmed_v1" },
  },
  {
    key: "erp.tracking.notify",
    type: "structured",
    category: "erp",
    label: "Order tracking · messages to send",
    description:
      'Which order steps write a WhatsApp to the customer: {"confirmed": true, "invoice": true, "dispatched": true, "hold": true, "resolved": false}. A step saved twice is told once. The LR and delivery messages are Logistics\' own, under "Tell customers where their goods are".',
    default: { confirmed: true, invoice: true, dispatched: true, hold: true, resolved: false },
  },
  {
    key: "erp.tracking.holdMessages",
    type: "structured",
    category: "erp",
    label: "Order tracking · what the customer reads for each hold reason",
    description:
      'The sentence a hold or delay starts with, by reason: payment_pending, material_shortage, quality_check, production_delay, customer_requested, transporter_delay, route_delay, vehicle_breakdown. {"payment_pending": "Your order is on hold until payment is confirmed."} A reason left out keeps the shipped sentence. Staff may shorten it for one order; "Other" is always written by hand.',
    default: {},
  },
  {
    key: "erp.tracking.showInvoice",
    type: "boolean",
    category: "erp",
    label: "Order tracking · show the invoice PDF",
    description:
      "On: the customer can open the invoice PDF from the tracking page once the invoice is available (approved by the checker, or dispatched with it). The invoice shows prices, and a link can be forwarded; a delivery party that is not the billing party never sees it.",
    default: true,
  },
  {
    key: "erp.tracking.showLr",
    type: "boolean",
    category: "erp",
    label: "Order tracking · show the LR copy",
    description: "On: the customer can open the LR copy from the tracking page as soon as it is attached. The LR may show the freight.",
    default: true,
  },
  {
    key: "erp.rating.enabled",
    type: "boolean",
    category: "erp",
    label: "Service rating · ask after delivery",
    description: "On: the billing party's tracking page asks them to rate the service once the whole order is delivered, and their delivered message carries the link.",
    default: true,
  },
  {
    key: "erp.rating.windowDays",
    type: "integer",
    category: "erp",
    label: "Service rating · days after delivery",
    description: "How many days after delivery the customer can still rate. After that the page shows no rating box.",
    default: 30,
    min: 1,
    max: 365,
  },
  {
    key: "erp.rating.editHours",
    type: "integer",
    category: "erp",
    label: "Service rating · hours it can be changed",
    description: "How long after rating the customer can still change it.",
    default: 24,
    min: 0,
    max: 720,
  },
  {
    key: "erp.rating.lowStars",
    type: "integer",
    category: "erp",
    label: "Service rating · low rating at or below",
    description: "A rating of this many stars or fewer asks for reasons and tells the ERP admins.",
    default: 3,
    min: 1,
    max: 4,
  },
  {
    key: "erp.tracking.preparingFromHour",
    type: "integer",
    category: "erp",
    label: "Order tracking · preparing shows from",
    description: "The hour (0 to 23, India time) from which an order in Under Process reads \"Preparing Your Order\" on a working day. Before it, the customer reads \"Scheduled for Preparation\".",
    default: 10,
    min: 0,
    max: 23,
  },
  {
    key: "erp.tracking.preparingUntilHour",
    type: "integer",
    category: "erp",
    label: "Order tracking · preparing shows until",
    description: "The hour (1 to 24) at which it goes back to \"Scheduled for Preparation\". Days outside the working week and company holidays read as scheduled all day.",
    default: 19,
    min: 1,
    max: 24,
  },
  {
    key: "erp.logistics.callEveryDays",
    type: "integer",
    category: "erp",
    label: "Logistics · call the transporter every",
    description: "Days after an update on the road that the next call to the transporter falls due, unless the person updating picks another day.",
    default: 2,
    min: 1,
    max: 30,
  },
  {
    key: "erp.logistics.avgDeliverySample",
    type: "integer",
    category: "erp",
    label: "Logistics · deliveries averaged",
    description: "How many of the most recent past deliveries the average delivery days, and so the calculated expected date, is worked out from. Applies to consignments that go on the road from now on.",
    default: 10,
    min: 1,
    max: 100,
  },
  {
    key: "erp.logistics.avgDeliveryMaxDays",
    type: "integer",
    category: "erp",
    label: "Logistics · ignore deliveries over",
    description: "A past delivery that took more than this many days is left out of the average delivery days. Applies to consignments that go on the road from now on.",
    default: 15,
    min: 1,
    max: 120,
  },
  {
    key: "erp.logistics.syncDays",
    type: "integer",
    category: "erp",
    label: "Logistics · catch missed dispatches from the last",
    description:
      "Days back that a dispatch-verified line with no consignment is given one when Logistics opens and every hour. It catches anything the verify step did not hand over; older history is left alone.",
    default: 30,
    min: 1,
    max: 365,
  },
  {
    key: "erp.location.autoDetect",
    type: "boolean",
    category: "erp",
    label: "Find the working godown by location",
    description:
      "On: when somebody opens the ERP with location allowed in their browser, and they are standing inside the fence of a godown they are assigned to, it becomes their working location by itself. Only godowns with a map pin can be found, a fix too vague to tell is ignored, and a godown picked by hand stays picked for the rest of that tab. Off: the working location is only ever chosen from the header.",
    default: true,
  },
  {
    key: "erp.location.godownRadiusM",
    type: "integer",
    category: "erp",
    label: "Godown fence radius",
    description:
      "Metres from a godown's map pin within which somebody counts as working there. Wide enough to cover the yard and the gate, narrow enough that two godowns in one industrial estate do not both claim the same person — where fences overlap the nearer pin wins.",
    default: 300,
    min: 25,
    max: 5000,
  },
  {
    key: "erp.orders.live",
    type: "boolean",
    category: "erp",
    label: "The ERP takes the orders",
    description:
      "Off: orders still come from the Taken Order and Order Details sheets, and the ERP's own orders stay inside the ERP. On: every ERP order is written into MahekOne's order book and bills (targets, the Call Log, outstanding and reorder predictions read it), the order sheet's Order Details, Payment Status and Taken Order tabs stop being read and write nothing, orders from a Pending customer go to the Accounts approval queue, and a customer is held off the Call Log while an ERP order of theirs is open. Turn it on the day the team stops typing orders into the sheet — never while both are in use, or every order is counted twice.",
    default: false,
  },
  {
    key: "erp.orders.duplicateCheck",
    type: "boolean",
    category: "erp",
    label: "Warn when an order may already be punched",
    description:
      "On: saving a new order on the ERP form, a TeleCRM call or the Salesman App first looks for an order punched the same day with the same billing party, the same delivery party and the same items. The person punching chooses Same order (nothing is created and whoever punched the first is told) or Different order (with a reason). An order from a handset with no signal is created and marked \"Possible duplicate\" for Accounts. Off: no check.",
    default: true,
  },
  {
    key: "erp.orders.duplicateAiModel",
    type: "text",
    category: "erp",
    label: "Duplicate check · AI model",
    description:
      "The OpenAI model that writes the one-line comparison on the duplicate warning (for example \"Same items, same parties, 2 h 40 m apart\"). The match itself is decided by the rules; without a key the line is written from them.",
    default: "gpt-5-mini",
  },
  {
    key: "erp.orders.partySheet",
    type: "boolean",
    category: "erp",
    label: "The Sales Party sheet is the party master",
    description:
      "On: the Sales Party tab of the Mahek Plus Master is still read every half hour and fills each party's salesperson and back-office seats, deactivations, and any phone, GST, credit days or price list nobody has typed into MahekOne. Off: the tab is retired — it is no longer read, the health screens stop expecting it, and all of that is kept in MahekOne (Accounts → Add customer, the customer record, the account-manager dialog, ERP → Customers). Independent of the order tabs, which stop with \"The ERP takes the orders\".",
    default: true,
  },
  {
    key: "erp.ai.voice.enabled",
    type: "boolean",
    category: "erp-ai",
    label: "ERP · voice notes",
    description:
      "Puts the dictation microphone on every ERP remark, note and description box. It is the CRM's dictation, with the same providers; off, or with no provider key, the microphone is simply not drawn.",
    default: true,
  },
  {
    key: "erp.ai.alerts.enabled",
    type: "boolean",
    category: "erp-ai",
    label: "ERP · unusual-activity alerts",
    description:
      "Runs the alert rules hourly and nightly. The rules are ordinary code; off, nothing new is raised and the Alerts screen keeps what it already holds.",
    default: true,
  },
  {
    key: "erp.ai.alerts.rateJumpPct",
    type: "integer",
    category: "erp-ai",
    label: "Purchase rate jump (%)",
    description:
      "A purchase whose litre rate differs from the median of this supplier's recent rates for the item by more than this raises an alert.",
    default: 20,
    min: 1,
    max: 500,
  },
  {
    key: "erp.ai.alerts.rateLookback",
    type: "integer",
    category: "erp-ai",
    label: "Purchases the rate is compared with",
    description:
      "How many of the supplier's previous purchases of the item make up the median a new rate is compared against.",
    default: 5,
    min: 2,
    max: 50,
  },
  {
    key: "erp.ai.alerts.rateMissingDays",
    type: "integer",
    category: "erp-ai",
    label: "Rate missing for (days)",
    description:
      "A register row still without a rate this many days after its purchase date raises an alert — it is not in stock until it has one.",
    default: 3,
    min: 1,
    max: 90,
  },
  {
    key: "erp.ai.alerts.sfgLossPct",
    type: "integer",
    category: "erp-ai",
    label: "High SFG loss (%)",
    description:
      "An SFG batch line whose litres adjusted exceed this share of what it consumed raises an alert.",
    default: 5,
    min: 1,
    max: 100,
  },
  {
    key: "erp.ai.alerts.fillLossPct",
    type: "integer",
    category: "erp-ai",
    label: "High filling loss (%)",
    description:
      "A filling whose cans adjusted exceed this share of the cans filled raises an alert.",
    default: 3,
    min: 1,
    max: 100,
  },
  {
    key: "erp.ai.alerts.writeOffCount",
    type: "integer",
    category: "erp-ai",
    label: "Repeated write-offs",
    description:
      "This many transfers to Item Lost Record by one person, or from one godown, within the window below raises an alert.",
    default: 3,
    min: 1,
    max: 100,
  },
  {
    key: "erp.ai.alerts.writeOffDays",
    type: "integer",
    category: "erp-ai",
    label: "Write-off window (days)",
    description:
      "The window the write-off count above is counted in.",
    default: 30,
    min: 1,
    max: 365,
  },
  {
    key: "erp.ai.alerts.marginPct",
    type: "integer",
    category: "erp-ai",
    label: "Thin margin (%)",
    description:
      "A dispatched line whose margin is below this share of its amount, or negative, raises an alert.",
    default: 5,
    min: 0,
    max: 100,
  },
  {
    key: "erp.ai.alerts.fulfilDays",
    type: "integer",
    category: "erp-ai",
    label: "Slow fulfilment (days)",
    description:
      "A line dispatched more than this many days after it was ordered raises an alert.",
    default: 7,
    min: 1,
    max: 90,
  },
  {
    key: "erp.ai.alerts.readyUnbilledHours",
    type: "integer",
    category: "erp-ai",
    label: "Ready but not billed (hours)",
    description:
      "A line Ready and fully allocated with no Tally bill number after this many hours raises an alert.",
    default: 24,
    min: 1,
    max: 720,
  },
  {
    key: "erp.ai.alerts.stuckTestHours",
    type: "integer",
    category: "erp-ai",
    label: "Test unverified (hours)",
    description:
      "A purchase test still undecided after this many hours raises an alert.",
    default: 48,
    min: 1,
    max: 720,
  },
  {
    key: "erp.ai.alerts.stuckLrDays",
    type: "integer",
    category: "erp-ai",
    label: "LR missing (days)",
    description:
      "A dispatched bill still without an LR number this many days after dispatch raises an alert.",
    default: 3,
    min: 1,
    max: 90,
  },
  {
    key: "erp.ai.alerts.stuckCnDays",
    type: "integer",
    category: "erp-ai",
    label: "Credit note not issued (days)",
    description:
      "An accepted credit-note request not issued after this many days raises an alert.",
    default: 7,
    min: 1,
    max: 90,
  },
  {
    key: "erp.ai.alerts.stuckPackDays",
    type: "integer",
    category: "erp-ai",
    label: "Packing batch incomplete (days)",
    description:
      "A packing batch whose cans still do not match its boxes after this many days raises an alert.",
    default: 3,
    min: 1,
    max: 90,
  },
  {
    key: "erp.ai.alerts.lookbackDays",
    type: "integer",
    category: "erp-ai",
    label: "Alert lookback (days)",
    description:
      "How far back the alert pass looks for something new: a rate, a loss, a slow dispatch, an expense. Anything older is history, not news — it is never raised, and an alert about it resolves. What is still stuck (a test undecided, a bill without its LR, a packing batch incomplete) is found however old it is.",
    default: 30,
    min: 1,
    max: 365,
  },
  {
    key: "erp.ai.alerts.duplicateExpenseDays",
    type: "integer",
    category: "erp-ai",
    label: "Duplicate expense window (days)",
    description:
      "The same person, amount and particular twice within this many days raises an alert.",
    default: 3,
    min: 1,
    max: 90,
  },
  {
    key: "erp.ai.complaints.enabled",
    type: "boolean",
    category: "erp-ai",
    label: "ERP · complaint assistant",
    description:
      "Shows the batch trace and the possible-batch-problem notice on a customer request.",
    default: true,
  },
  {
    key: "erp.ai.complaints.clusterThreshold",
    type: "integer",
    category: "erp-ai",
    label: "Complaints that make a batch problem",
    description:
      "This many requests touching the same lots within the window below show a possible batch problem.",
    default: 3,
    min: 2,
    max: 50,
  },
  {
    key: "erp.ai.complaints.clusterDays",
    type: "integer",
    category: "erp-ai",
    label: "Batch-problem window (days)",
    description:
      "The window the complaint cluster above is counted in.",
    default: 30,
    min: 1,
    max: 365,
  },
  {
    key: "erp.ai.reorder.enabled",
    type: "boolean",
    category: "erp-ai",
    label: "ERP · suggested re-order levels",
    description:
      "Shows suggested minimum and maximum levels from recent use. Nothing changes until somebody applies one.",
    default: true,
  },
  {
    key: "erp.ai.reorder.lookbackDays",
    type: "integer",
    category: "erp-ai",
    label: "Use measured over (days)",
    description:
      "How far back average daily use is measured for a suggested level.",
    default: 90,
    min: 7,
    max: 730,
  },
  {
    key: "erp.ai.reorder.minCoverDays",
    type: "integer",
    category: "erp-ai",
    label: "Minimum cover (days)",
    description:
      "The suggested minimum is this many days of average use.",
    default: 7,
    min: 1,
    max: 180,
  },
  {
    key: "erp.ai.reorder.maxCoverDays",
    type: "integer",
    category: "erp-ai",
    label: "Maximum cover (days)",
    description:
      "The suggested maximum is this many days of average use.",
    default: 21,
    min: 1,
    max: 365,
  },
  {
    key: "erp.levels.autoPlan",
    type: "boolean",
    category: "erp",
    label: "Plan raw-material levels automatically",
    description:
      "Every night, each raw material's minimum and maximum at each godown is worked out from its own use and purchase history, so the godown always holds the cover below. A level somebody typed or edited by hand is never changed.",
    default: true,
  },
  {
    key: "erp.levels.coverDays",
    type: "decimal",
    category: "erp",
    label: "Stock to hold (days)",
    description:
      "The planned minimum is the forecast use over this many days. 10.5 is a week and a half.",
    default: 10.5,
    min: 1,
    max: 120,
  },
  {
    key: "erp.levels.orderCycleDays",
    type: "decimal",
    category: "erp",
    label: "Bought on top of the minimum (days)",
    description:
      "The planned maximum adds this many days of forecast use to the minimum, so a requirement buys a useful quantity rather than a day's worth.",
    default: 7,
    min: 0,
    max: 120,
  },
  {
    key: "erp.levels.historyYears",
    type: "integer",
    category: "erp",
    label: "History read (years)",
    description:
      "How far back use and purchases are read. Seasonality needs at least a year; more years make each month's pattern steadier.",
    default: 3,
    min: 1,
    max: 10,
  },
  {
    key: "erp.levels.recentWeeks",
    type: "integer",
    category: "erp",
    label: "Current rate measured over (weeks)",
    description:
      "The recent weeks the current rate leads from, steadied by the last year.",
    default: 8,
    min: 2,
    max: 26,
  },
  {
    key: "erp.levels.minHistoryWeeks",
    type: "integer",
    category: "erp",
    label: "Least history to plan from (weeks)",
    description:
      "An item with less use or purchase history than this gets no planned level.",
    default: 4,
    min: 1,
    max: 52,
  },
  {
    key: "erp.ai.levels.enabled",
    type: "boolean",
    category: "erp-ai",
    label: "ERP · AI review of planned levels",
    description:
      "An AI model reads each item's history, its monthly and weekly pattern and the season ahead (festivals, monsoon, year-end) and may raise or lower the planned level within the limit below, with a reason shown on the level.",
    default: true,
  },
  {
    key: "erp.ai.levels.monthlyCap",
    type: "integer",
    category: "erp-ai",
    label: "Most AI reviews a month",
    description:
      "Each review covers up to 20 items. Past the cap the statistical plan stands on its own until the 1st.",
    default: 200,
    min: 0,
    max: 5000,
  },
  {
    key: "erp.ai.levels.reviewEveryDays",
    type: "integer",
    category: "erp-ai",
    label: "Review each item every (days)",
    description:
      "The forecast is recomputed nightly; the AI looks at an item again after this many days, or sooner when its plan moved a lot.",
    default: 7,
    min: 1,
    max: 90,
  },
  {
    key: "erp.ai.levels.maxAdjustPercent",
    type: "integer",
    category: "erp-ai",
    label: "Most the AI may move a level (%)",
    description:
      "The AI's change to the statistical level is held within this many percent either way.",
    default: 30,
    min: 0,
    max: 100,
  },
  {
    key: "erp.ai.bills.enabled",
    type: "boolean",
    category: "erp-ai",
    label: "ERP · supplier bill reading",
    description:
      "Reads a photographed or scanned supplier bill and proposes the register's bill number, rate, GST and quantity. A person reviews every value before it is saved.",
    default: true,
  },
  {
    key: "erp.ai.bills.monthlyCap",
    type: "integer",
    category: "erp-ai",
    label: "Bill readings a month",
    description:
      "Past this many readings in a calendar month the feature goes quiet and says so.",
    default: 500,
    min: 0,
    max: 100000,
  },
  {
    key: "erp.ai.bill.qtyTolerancePct",
    type: "integer",
    category: "erp-ai",
    label: "Bill quantity tolerance (%)",
    description:
      "A bill quantity further than this from the inward quantity is flagged on the review.",
    default: 2,
    min: 0,
    max: 100,
  },
  {
    key: "erp.ai.bill.rateDeviationPct",
    type: "integer",
    category: "erp-ai",
    label: "Bill rate deviation (%)",
    description:
      "A bill rate further than this from the supplier's last rate for the item is flagged on the review.",
    default: 10,
    min: 0,
    max: 500,
  },
  {
    key: "erp.ai.orders.enabled",
    type: "boolean",
    category: "erp-ai",
    label: "ERP · orders from messages",
    description:
      "Turns a pasted or spoken customer message into draft order lines. Nothing becomes an order until a person accepts the draft.",
    default: true,
  },
  {
    key: "erp.ai.orders.monthlyCap",
    type: "integer",
    category: "erp-ai",
    label: "Order readings a month",
    description:
      "Past this many readings in a calendar month the feature goes quiet and says so.",
    default: 2000,
    min: 0,
    max: 100000,
  },
  {
    key: "erp.ai.ask.enabled",
    type: "boolean",
    category: "erp-ai",
    label: "ERP · ask the ERP",
    description:
      "Answers questions from the ERP's own screens and services, scoped to what the person can open. It cannot change anything.",
    default: true,
  },
  {
    key: "erp.ai.ask.monthlyCap",
    type: "integer",
    category: "erp-ai",
    label: "Questions a month",
    description:
      "Past this many questions in a calendar month the feature goes quiet and says so.",
    default: 3000,
    min: 0,
    max: 100000,
  },
  {
    key: "erp.ai.photos.enabled",
    type: "boolean",
    category: "erp-ai",
    label: "ERP · reading LR and test photos",
    description:
      "Reads LR numbers and test readings from photographs, as suggestions a person confirms.",
    default: true,
  },
  {
    key: "erp.ai.photos.monthlyCap",
    type: "integer",
    category: "erp-ai",
    label: "Photo readings a month",
    description:
      "Past this many readings in a calendar month the feature goes quiet and says so.",
    default: 1000,
    min: 0,
    max: 100000,
  },
  {
    key: "erp.ai.qc.densityTolerancePct",
    type: "integer",
    category: "erp-ai",
    label: "Density tolerance (%)",
    description:
      "A density read from a photo further than this from the raw material's master density is flagged.",
    default: 3,
    min: 0,
    max: 100,
  },
  {
    key: "erp.ai.stockCheck.enabled",
    type: "boolean",
    category: "erp-ai",
    label: "ERP · discrepancy assistant",
    description:
      "Explains a red-flagged count in words: which pending or missing records could account for the difference, and whether a record or the goods themselves look missing. It ranks the records the rules found and never creates an entry.",
    default: true,
  },
  {
    key: "erp.ai.stockCheck.monthlyCap",
    type: "integer",
    category: "erp-ai",
    label: "Discrepancy explanations a month",
    description:
      "Past this many explanations in a calendar month the assistant goes quiet and says so; the rules' own list of causes still shows.",
    default: 500,
    min: 0,
    max: 100000,
  },
  {
    key: "erp.ai.complaints.monthlyCap",
    type: "integer",
    category: "erp-ai",
    label: "Complaint suggestions a month",
    description:
      "Past this many suggestions in a calendar month the feature goes quiet and says so.",
    default: 1000,
    min: 0,
    max: 100000,
  },
  {
    key: "erp.ai.visionModel",
    type: "text",
    category: "erp-ai",
    label: "ERP · vision model",
    description:
      "An OpenAI model that reads images: supplier bills, LRs and test photos.",
    default: "gpt-4o",
  },
  {
    key: "erp.ai.textModel",
    type: "text",
    category: "erp-ai",
    label: "ERP · reading model",
    description:
      "An OpenAI text model that reads order messages and complaint descriptions, and answers questions.",
    default: "gpt-5-mini",
  },
  /* ---------------------------------------------- ask about the team
   *
   * The Sales Dashboard's "Ask about the team" drawer. OpenAI writes its own
   * read-only queries against views narrowed to what the asker may see; these
   * decide which model, how long it may take, and how long answers are
   * remembered so a repeated question does not touch the database again.
   */
  {
    key: "salesAsk.enabled",
    type: "boolean",
    category: "performance",
    label: "Ask about the team",
    description:
      "Let managers ask the Sales Dashboard anything about their team — attendance, leave, visits, routes, orders, collections, targets — and have it answered from the data they are allowed to see. Off hides the answers immediately.",
    default: true,
  },
  {
    key: "salesAsk.model",
    type: "text",
    category: "performance",
    label: "Ask about the team · model",
    description:
      "The OpenAI model that reads the question and writes the queries. A faster model answers sooner; a stronger one handles harder questions.",
    default: "gpt-5-mini",
  },
  {
    key: "salesAsk.reasoningEffort",
    type: "text",
    category: "performance",
    label: "Ask about the team · thinking effort",
    description:
      "How long a reasoning model thinks before answering: minimal, low, medium or high. Lower is faster. Ignored by models that do not reason.",
    default: "low",
  },
  {
    key: "salesAsk.maxQueries",
    type: "integer",
    category: "performance",
    label: "Ask about the team · queries per question",
    description: "The most database reads one question may make before it has to answer with what it has.",
    default: 6,
    min: 1,
    max: 15,
  },
  {
    key: "salesAsk.timeoutSeconds",
    type: "integer",
    category: "performance",
    label: "Ask about the team · time limit",
    description: "Seconds before a question is given up on and the manager is asked to narrow it.",
    default: 75,
    min: 10,
    max: 240,
  },
  {
    key: "salesAsk.queryTimeoutSeconds",
    type: "integer",
    category: "performance",
    label: "Ask about the team · one query's time limit",
    description: "Seconds a single database read may run. A slower one is stopped and the model is told to ask for less.",
    default: 8,
    min: 1,
    max: 60,
  },
  {
    key: "salesAsk.resultCacheSeconds",
    type: "integer",
    category: "performance",
    label: "Ask about the team · remember a query for",
    description:
      "Seconds a query's rows are remembered, for anybody who can see exactly the same rows. The same read inside this window is answered from memory, not the database. 0 turns it off.",
    default: 60,
    min: 0,
    max: 3600,
  },
  {
    key: "salesAsk.answerCacheSeconds",
    type: "integer",
    category: "performance",
    label: "Ask about the team · remember an answer for",
    description:
      "Seconds a fresh question's answer is remembered. The same question asked again inside this window — by the same person or anybody who sees the same rows — is answered instantly. Follow-up questions are always worked out again. 0 turns it off.",
    default: 120,
    min: 0,
    max: 3600,
  },
  {
    key: "salesAsk.contextCacheSeconds",
    type: "integer",
    category: "performance",
    label: "Ask about the team · remember a person's access for",
    description:
      "Seconds a person's access and territory are remembered between questions. A change on the Access or Territory screen reaches the panel within this window.",
    default: 300,
    min: 0,
    max: 3600,
  },
  /* ---------------------------------------------- ask the documentation
   *
   * The Documentation app's "Ask the docs" panel. The model searches the
   * written pages through a tool and answers with links to the sections it
   * read; it never reads the database except to quote a setting's live value.
   */
  /* ------------------------------------------------- ask the CRM
   *
   * The Telecaller CRM's Ask AI: the header search box and its drawer. Same
   * engine as "Ask about the team" — the model writes read-only queries over
   * views narrowed to the asker's own book — so the time limits and caches
   * are the salesAsk.* ones; only whether it is on and which model reads are
   * the CRM's own.
   */
  {
    key: "crmAsk.enabled",
    type: "boolean",
    category: "voice",
    label: "Ask the CRM",
    description:
      "Let anybody who holds the CRM ask a question in plain words — who owes the most, which customers are due to order, what was promised on a call — and have it answered from their own book. Off hides the answers immediately.",
    default: true,
  },
  {
    key: "crmAsk.model",
    type: "text",
    category: "voice",
    label: "Ask the CRM · model",
    description:
      "The OpenAI model that reads the question and writes the queries. A faster model answers sooner; a stronger one handles harder questions.",
    default: "gpt-5-mini",
  },
  /* ------------------------------------------- AI connector (MCP)
   *
   * MahekOne inside Claude or ChatGPT: a person connects their own assistant
   * and it reads, and if allowed changes, what that person can in the app.
   * No model runs here — the assistant is theirs — so these are switches and
   * limits, not models. See src/lib/mcp/ and docs/agents/mcp-connector.md.
   */
  {
    key: "mcp.enabled",
    type: "boolean",
    category: "voice",
    label: "AI connector",
    description:
      "Let people who hold the AI connector app connect Claude or ChatGPT to their MahekOne account. Off refuses every connected assistant at once; connections come back when it is switched on again.",
    default: false,
  },
  {
    key: "mcp.writesEnabled",
    type: "boolean",
    category: "voice",
    label: "AI connector · changes",
    description:
      "Let a connected assistant make changes — log a call, add a reminder, raise an order for approval — for people who allowed it when they connected. Off leaves it read-only for everybody.",
    default: false,
  },
  {
    key: "mcp.rateLimitPerMinute",
    type: "integer",
    category: "voice",
    label: "AI connector · calls per minute",
    description:
      "The most tool calls one connected assistant may make in a minute. Assistants ask in bursts; this keeps one person's long question from slowing the app for everybody.",
    default: 30,
    min: 1,
    max: 600,
  },
  {
    key: "mcp.maxRows",
    type: "integer",
    category: "voice",
    label: "AI connector · rows per answer",
    description:
      "The most rows one read returns to the assistant. More is sent to Anthropic or OpenAI and costs the server more; the assistant is told when a list was cut.",
    default: 200,
    min: 10,
    max: 2000,
  },
  {
    key: "mcp.accessTokenMinutes",
    type: "integer",
    category: "voice",
    label: "AI connector · access token minutes",
    description:
      "How long one access token lasts before the assistant must renew it. Shorter limits what a leaked token is worth.",
    default: 60,
    min: 5,
    max: 1440,
  },
  {
    key: "mcp.refreshTokenDays",
    type: "integer",
    category: "voice",
    label: "AI connector · stay connected days",
    description:
      "How long a connection lasts without being used before the person has to sign in again from the assistant.",
    default: 30,
    min: 1,
    max: 365,
  },
  {
    key: "mcp.duplicateWriteSeconds",
    type: "integer",
    category: "voice",
    label: "AI connector · duplicate change window",
    description:
      "The same change sent twice within this many seconds is saved once — assistants retry, and a call logged twice is wrong. 0 turns the check off.",
    default: 60,
    min: 0,
    max: 3600,
  },
  {
    key: "mcp.redirectHosts",
    type: "text",
    category: "voice",
    label: "AI connector · allowed assistants",
    description:
      "Comma-separated web addresses an assistant may send people back to after they connect. localhost and 127.0.0.1 cover Claude Code on a computer. An address not listed cannot connect.",
    default: "claude.ai, claude.com, chatgpt.com, localhost, 127.0.0.1",
  },
  {
    key: "mcp.audience",
    type: "text",
    category: "voice",
    label: "AI connector · who may connect",
    description:
      "everyone: anybody active who holds at least one web app (not the Salesman App or the factory app on their own). granted: only people given the AI connector app on the Access screen. Anybody blocked on the AI connector page is refused either way.",
    default: "everyone",
    options: ["everyone", "granted"],
  },
  {
    key: "mcp.writesAudience",
    type: "text",
    category: "voice",
    label: "AI connector · who may make changes",
    description:
      "everyone: anybody who may connect. managers: people who are manager or admin in the app the change belongs to. nobody: read-only for all. A person allowed or refused changes on the AI connector page is answered that way whatever this says.",
    default: "managers",
    options: ["nobody", "managers", "everyone"],
  },
  {
    key: "mcp.writeTools",
    type: "text",
    category: "voice",
    label: "AI connector · changes it may make",
    description:
      "Comma-separated changes an assistant may make, by name: log_call, raise_order, add_reminder, record_payment_promise, raise_complaint, add_sales_note, add_contact, update_contact, create_task, update_task, complete_task, add_task_note. A change left out is not offered to anybody.",
    default:
      "log_call, raise_order, add_reminder, record_payment_promise, raise_complaint, add_sales_note, add_contact, update_contact, create_task, update_task, complete_task, add_task_note",
  },
  {
    key: "mcp.maskContactsFor",
    type: "text",
    category: "voice",
    label: "AI connector · hide phone numbers in lists for",
    description:
      "Phone numbers and email addresses in a list longer than the next setting are shown as 98•••••363 to these people — so a whole book cannot be copied out through an assistant. One customer's own record always shows them, as the screen does. associates: everybody below manager in the app the list belongs to.",
    default: "associates",
    options: ["nobody", "associates", "everyone"],
  },
  {
    key: "mcp.maskAboveRows",
    type: "integer",
    category: "voice",
    label: "AI connector · a list is masked from this many rows",
    description: "A list with this many rows or more has its phone numbers and email addresses hidden, for the people the setting above names.",
    default: 5,
    min: 1,
    max: 1000,
  },
  {
    key: "mcp.dailyRowBudget",
    type: "integer",
    category: "voice",
    label: "AI connector · rows a person may read a day",
    description:
      "All the rows an assistant may read for one person in a day, across every question. Past it, reads stop until tomorrow and the AI connector page shows who reached it. Normal use is a few hundred.",
    default: 2000,
    min: 50,
    max: 100000,
  },
  {
    key: "mcp.dailyWriteCap",
    type: "integer",
    category: "voice",
    label: "AI connector · changes a person may make a day",
    description: "Calls logged, reminders, tasks, notes and contacts together, per person per day.",
    default: 100,
    min: 1,
    max: 5000,
  },
  {
    key: "mcp.dailyOrderCap",
    type: "integer",
    category: "voice",
    label: "AI connector · orders a person may raise a day",
    description: "Orders raised through an assistant, per person per day. They still wait for Accounts' approval.",
    default: 20,
    min: 0,
    max: 1000,
  },
  {
    key: "mcp.maxConcurrentCalls",
    type: "integer",
    category: "voice",
    label: "AI connector · requests at once",
    description:
      "The most assistant requests the server works on at the same moment, for everybody together. More wait their turn or are told to try again — so a burst of assistants cannot slow the CRM for the people using it.",
    default: 8,
    min: 1,
    max: 100,
  },
  {
    key: "mcp.confirmMinutes",
    type: "integer",
    category: "voice",
    label: "AI connector · minutes to confirm an order",
    description:
      "An order or a payment promise is first shown back to the person; it is saved only if the assistant sends it again, unchanged, within this many minutes.",
    default: 10,
    min: 1,
    max: 120,
  },
  {
    key: "mcp.keepCallsDays",
    type: "integer",
    category: "voice",
    label: "AI connector · keep each request for days",
    description: "How long the record of each request is kept. The day-by-day totals are kept for good.",
    default: 90,
    min: 7,
    max: 730,
  },
  /* ------------------------------------------- ask AI · conversations
   *
   * Every Ask AI drawer (CRM, Sales Dashboard, ERP, Admin Console) keeps its
   * conversations for the person who asked, so they can reopen one. An old
   * answer is a picture of the day it was asked; this is how long they stay.
   */
  {
    key: "askHistory.days",
    type: "integer",
    category: "voice",
    label: "Ask AI · keep conversations for",
    description:
      "Days an Ask AI conversation is kept after its last question, so the person who asked can reopen it from the drawer's History. Only they can see it. 0 keeps nothing and hides History.",
    default: 30,
    min: 0,
    max: 365,
  },
  {
    key: "docsAsk.enabled",
    type: "boolean",
    category: "voice",
    label: "Ask the docs",
    description:
      "Let anybody who holds the Documentation app ask a question in plain words and have it answered from the written pages, with links to the sections it came from. Off hides the answers immediately.",
    default: true,
  },
  {
    key: "docsAsk.model",
    type: "text",
    category: "voice",
    label: "Ask the docs · model",
    description: "The OpenAI model that searches the documentation and writes the answer.",
    default: "gpt-5-mini",
  },
  {
    key: "docsAsk.reasoningEffort",
    type: "text",
    category: "voice",
    label: "Ask the docs · thinking effort",
    description:
      "How long a reasoning model thinks before answering: minimal, low, medium or high. Lower is faster. Ignored by models that do not reason.",
    default: "low",
  },
  {
    key: "docsAsk.maxLookups",
    type: "integer",
    category: "voice",
    label: "Ask the docs · lookups per question",
    description: "The most searches and section reads one question may make before it has to answer with what it has found.",
    default: 8,
    min: 1,
    max: 20,
  },
  {
    key: "docsAsk.timeoutSeconds",
    type: "integer",
    category: "voice",
    label: "Ask the docs · time limit",
    description: "Seconds before a question is given up on and the reader is asked to narrow it.",
    default: 60,
    min: 10,
    max: 240,
  },
  {
    key: "feedbackFix.enabled",
    type: "boolean",
    category: "voice",
    label: "Fixing feedback · AI check",
    description:
      "Read each new report and say whether it needs a change to the code or can be solved by the team — a record to correct, a setting, somebody's access, or how to use a screen — with the steps. Off: nothing is read, and the console offers only the manual buttons.",
    default: true,
  },
  {
    key: "feedbackFix.model",
    type: "text",
    category: "voice",
    label: "Fixing feedback · model",
    description: "The OpenAI model that reads a report and writes the brief for the developer.",
    default: "gpt-5-mini",
  },
  {
    key: "feedbackFix.githubRepo",
    type: "text",
    category: "voice",
    label: "Fixing feedback · GitHub repository",
    description:
      "Where a report becomes an issue, as owner/name. Its pull requests are what the hourly check reads to close a report once the fix is live.",
    default: "mahektech2-code/mahek-crm",
  },
  {
    key: "feedbackFix.aiFixLabel",
    type: "text",
    category: "voice",
    label: "Fixing feedback · label that asks Claude",
    description:
      "The issue label \"Ask Claude to fix\" puts on an issue. The repository's Claude fix workflow starts on exactly this label, so the two must match.",
    default: "ai-fix",
  },
  {
    key: "feedbackFix.autoFix",
    type: "boolean",
    category: "voice",
    label: "Fixing feedback · ask Claude automatically",
    description:
      "Every report that needs a code change — as the AI reads it, however sure, or as a person marks it — goes straight to GitHub with Claude asked to write the fix, without anybody pressing a button. Claude opens a pull request ready to merge; a person reviews and merges it. Off: a platform administrator presses \"Ask Claude to fix\".",
    default: true,
  },
  /* ------------------------------------------------------------------ hire */
  {
    key: "hire.ai.enabled",
    type: "boolean",
    category: "hire",
    label: "AI assistance in Hire",
    description:
      "Off, every AI step in Hire takes its manual path: interviewers score by hand, CVs are typed in, messages go out as templates. The pipeline never stops for want of a model; it runs slower and says so.",
    default: true,
  },
  {
    key: "hire.ai.reasoningModel",
    type: "text",
    category: "hire",
    label: "Reasoning model",
    description: "Rubric scoring, consistency checks, ranking, blueprint generation and committee briefs.",
    default: "gpt-5",
  },
  {
    key: "hire.ai.fastModel",
    type: "text",
    category: "hire",
    label: "Fast model",
    description: "CV parsing, message drafting, summaries and the copilot's suggestions.",
    default: "gpt-5-mini",
  },
  {
    key: "hire.ai.visionModel",
    type: "text",
    category: "hire",
    label: "Vision model",
    description: "Reads identity documents, bank statements, certificates and payslips.",
    default: "gpt-4o",
  },
  {
    key: "hire.ai.transcriptionModel",
    type: "text",
    category: "hire",
    label: "Transcription model",
    description: "Interview and voice-screen recordings into text.",
    default: "gpt-4o-transcribe",
  },
  {
    key: "hire.ai.realtimeModel",
    type: "text",
    category: "hire",
    label: "Realtime speech model",
    description: "The AI voice screener, speech to speech.",
    default: "gpt-realtime",
  },
  {
    key: "hire.ai.minConfidence",
    type: "decimal",
    category: "hire",
    label: "Confidence below which a person scores",
    description:
      "An AI score below this confidence is shown as Low, greyed, with \"Human scoring recommended\" — it is never accepted by default either way.",
    default: 0.55,
    min: 0,
    max: 1,
  },
  {
    key: "hire.ai.monthlyBudgetPaise",
    type: "integer",
    category: "hire",
    label: "Monthly AI budget (paise)",
    description: "Past this the AI usage screen and the bell say so. It alerts; it never blocks a hire.",
    default: 1000000,
    min: 0,
    max: 1000000000,
  },
  {
    key: "hire.rejection.reviewDays",
    type: "integer",
    category: "hire",
    label: "Days to confirm a proposed rejection",
    description:
      "A score below a stage's floor PROPOSES a rejection. It waits this long in Decisions for a named person to confirm or dismiss it; nothing is rejected by the system alone.",
    default: 2,
    min: 1,
    max: 30,
  },
  {
    key: "hire.languages",
    type: "text",
    category: "hire",
    label: "Candidate languages",
    description: "Languages messages are drafted in and the voice screen speaks, comma-separated.",
    default: "English, Hindi, Marathi, Gujarati",
  },
  {
    key: "hire.voice.callWindow",
    type: "text",
    category: "hire",
    label: "Voice screen call window",
    description: "When the AI screener may call a candidate, in IST.",
    default: "10:00-19:00",
  },
  {
    key: "hire.voice.maxAttempts",
    type: "integer",
    category: "hire",
    label: "Voice screen attempts",
    description: "Unanswered after this many, the screen falls back to scheduling a person.",
    default: 3,
    min: 1,
    max: 10,
  },
  {
    key: "hire.compensation.approvalAbovePercent",
    type: "decimal",
    category: "hire",
    label: "Negotiated basic needing approval (%)",
    description:
      "An offer whose basic is more than this percentage above the basic first proposed waits for a Hiring Manager, HR Head or Admin to approve it before it can be issued (Onboarding PRD §6). At or below the first proposal never needs approval.",
    default: 5,
    min: 0,
    max: 100,
  },
  {
    key: "hire.reminders.documentsDays",
    type: "integer",
    category: "hire",
    label: "Days before a requested document is chased",
    description: "A document requested and not received after this many days appears on Tasks and bells the onboarding owner.",
    default: 3,
    min: 1,
    max: 30,
  },
  {
    key: "hire.reminders.acceptanceDays",
    type: "integer",
    category: "hire",
    label: "Days before an unanswered offer is chased",
    description: "An issued offer with no answer after this many days appears on Tasks.",
    default: 3,
    min: 1,
    max: 30,
  },
  {
    key: "hire.reminders.signatureDays",
    type: "integer",
    category: "hire",
    label: "Days before an unsigned employment document is chased",
    description: "An employment document sent and not signed after this many days appears on Tasks.",
    default: 5,
    min: 1,
    max: 30,
  },
  {
    key: "hire.reminders.courierDays",
    type: "integer",
    category: "hire",
    label: "Days a return courier may take",
    description: "Signed copies not received this many days after the documents were delivered are drawn late, on Tasks and the onboarding board.",
    default: 5,
    min: 1,
    max: 60,
  },
  {
    key: "hire.reminders.assetAckDays",
    type: "integer",
    category: "hire",
    label: "Days before an unacknowledged asset is chased",
    description: "An issued asset the employee has not acknowledged after this many days appears on Tasks.",
    default: 2,
    min: 1,
    max: 30,
  },
  {
    key: "hire.reminders.trainingStartDays",
    type: "integer",
    category: "hire",
    label: "Days before training not started is chased",
    description: "Somebody enrolled who has not opened a module after this many days appears on Tasks and is belled.",
    default: 2,
    min: 1,
    max: 30,
  },
  {
    key: "hire.reminders.retrainingDays",
    type: "integer",
    category: "hire",
    label: "Days a retraining sign-off may wait",
    description: "A failed module with no trainer sign-off after this many days is drawn late on Retakes and Tasks.",
    default: 2,
    min: 1,
    max: 30,
  },
  {
    key: "hire.directory",
    type: "text",
    category: "hire",
    label: "Who to contact — the new employee's directory",
    description:
      "One line per desk: Department | work email or work number | what to ask them about. Shown in the Training app and the induction module. A line whose person cannot be found by that email or number is left out, and the Training app says so.",
    default: "",
  },
] as const satisfies readonly SettingDefinition[];

export type SettingKey = (typeof SETTINGS)[number]["key"];

const BY_KEY = new Map<string, SettingDefinition>(
  SETTINGS.map((s) => [s.key, s as SettingDefinition]),
);

export function definition(key: string): SettingDefinition | undefined {
  return BY_KEY.get(key);
}

export function settingsByCategory(): Record<string, SettingDefinition[]> {
  const out: Record<string, SettingDefinition[]> = {};
  for (const s of SETTINGS) {
    (out[s.category] ??= []).push(s as SettingDefinition);
  }
  return out;
}

/** Every default, as the shape the engines consume. */
export function defaultConfig(): Config {
  const out: Record<string, unknown> = {};
  for (const s of SETTINGS) out[s.key] = s.default;
  return out as Config;
}

/* ------------------------------------------------------------- validation */

export type ValidationResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

/**
 * Validates at the point of the request, not the point of use. A bad threshold
 * must be rejected when a manager saves it, not discovered at 6 am when the
 * nightly job builds a nonsense queue.
 */
export function validateSetting(key: string, raw: unknown): ValidationResult {
  const def = BY_KEY.get(key);
  if (!def) return { ok: false, error: `Unknown setting "${key}".` };

  switch (def.type) {
    case "integer": {
      const n = typeof raw === "string" ? Number(raw) : raw;
      if (typeof n !== "number" || !Number.isFinite(n) || !Number.isInteger(n)) {
        return { ok: false, error: `${def.label} must be a whole number.` };
      }
      if (def.min !== undefined && n < def.min) {
        return { ok: false, error: `${def.label} cannot be below ${def.min}.` };
      }
      if (def.max !== undefined && n > def.max) {
        return { ok: false, error: `${def.label} cannot be above ${def.max}.` };
      }
      return { ok: true, value: n };
    }
    case "decimal": {
      const n = typeof raw === "string" ? Number(raw) : raw;
      if (typeof n !== "number" || !Number.isFinite(n)) {
        return { ok: false, error: `${def.label} must be a number.` };
      }
      if (def.min !== undefined && n < def.min) {
        return { ok: false, error: `${def.label} cannot be below ${def.min}.` };
      }
      if (def.max !== undefined && n > def.max) {
        return { ok: false, error: `${def.label} cannot be above ${def.max}.` };
      }
      return { ok: true, value: n };
    }
    case "boolean": {
      if (typeof raw === "boolean") return { ok: true, value: raw };
      if (raw === "true" || raw === "false") return { ok: true, value: raw === "true" };
      return { ok: false, error: `${def.label} must be true or false.` };
    }
    case "text": {
      /* A nullable text setting can be cleared: blank is its answer, not a missing one. */
      if (def.nullable && typeof raw === "string" && !raw.trim()) return { ok: true, value: "" };
      if (typeof raw !== "string" || !raw.trim()) {
        return { ok: false, error: `${def.label} must be text.` };
      }
      if (def.options && !def.options.includes(raw)) {
        return {
          ok: false,
          error: `${def.label} must be one of: ${def.options.join(", ")}.`,
        };
      }
      if (def.format === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        return { ok: false, error: `${def.label} must be a date written as YYYY-MM-DD.` };
      }
      if (def.format === "image") {
        const problem = imageSettingError(raw);
        if (problem) return { ok: false, error: `${def.label} ${problem}` };
      }
      return { ok: true, value: raw };
    }
    case "structured": {
      let value = raw;
      /* An empty box is how a screen spells null, and `asText` already renders
         null back into one — so on a nullable setting the round trip has to
         close here or the value can be read and never written again. */
      if (def.nullable && (raw === null || (typeof raw === "string" && !raw.trim()))) {
        return { ok: true, value: null };
      }
      if (typeof raw === "string") {
        try {
          value = JSON.parse(raw);
        } catch {
          return { ok: false, error: `${def.label} must be valid JSON.` };
        }
      }
      if (def.nullable && value === null) return { ok: true, value: null };
      if (value === null || typeof value !== "object") {
        return { ok: false, error: `${def.label} must be an object or a list.` };
      }
      return { ok: true, value };
    }
  }
}

/* ------------------------------------------------------- consistency check */

/**
 * Cross-setting rules. Section 12 warns that aging buckets and escalation
 * thresholds disagreeing makes two screens contradict each other about the
 * same account, so that pairing is checked explicitly.
 */
export function checkConsistency(config: Config): string[] {
  const problems: string[] = [];

  /* The idle clock has to warn, then break, then punch out, in that order. */
  if (!(config["hrms.workday.idleWarnMinutes"] < config["hrms.workday.idleBreakMinutes"])) {
    problems.push("The idle warning has to come before the automatic break.");
  }
  if (!(config["hrms.workday.idleBreakMinutes"] < config["hrms.workday.idleOutMinutes"])) {
    problems.push("The automatic break has to come before the automatic punch-out.");
  }
  /* A half day at or above a full day makes every full day a half one too. */
  if (!(config["hrms.attendance.halfDayHours"] < config["hrms.attendance.presentHours"])) {
    problems.push("The half-day hours must be below the hours needed to be present.");
  }

  /* A near-home ring inside the home circle would flag every day that left
     the house, and the gate must be wide enough that a home-circle reading
     cannot also be "past the ring". Zero is the switch-off and is allowed. */
  if (
    config["mbos.attendance.nearHomeKm"] > 0 &&
    config["mbos.attendance.nearHomeKm"] * 1000 < config["mbos.attendance.homeRadiusM"] * 4
  ) {
    problems.push("The near-home distance must be at least four times the home circle radius (or 0 to switch it off).");
  }
  /* The "you are home" reminder has to come before the close it warns of. */
  if (
    config["mbos.attendance.homeBackNudgeMinutes"] > 0 &&
    config["mbos.attendance.homeBackNudgeMinutes"] >= config["mbos.attendance.homeAutoPunchOutMinutes"]
  ) {
    problems.push("The \"you are home\" reminder must come before the day closes itself at home.");
  }
  /* A tour meal time typed as "8 am" would compare as text and pay wrongly. */
  for (const key of [
    "mbos.tours.breakfastLeftBefore",
    "mbos.tours.lunchLeftBefore",
    "mbos.tours.dinnerLeftBefore",
    "mbos.tours.breakfastBackAt",
    "mbos.tours.lunchBackAt",
    "mbos.tours.dinnerBackAfter",
  ] as const) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(config[key])) {
      problems.push("Tour meal times must be 24-hour HH:MM, such as 08:00 or 22:30.");
      break;
    }
  }

  const updateUrl = config["mbos.app.updateUrl"].trim();
  if (updateUrl && !/^https:\/\//.test(updateUrl)) {
    problems.push("The MBOS download link must start with https://.");
  }
  /* The automatic close must outlast the grace, or a man parking his bike is
     closed before the grace he is owed has run out. */
  if (config["mbos.attendance.homeAutoPunchOutMinutes"] <= config["mbos.attendance.homeGraceMinutes"]) {
    problems.push("The day may only close itself at home after the home grace minutes have passed.");
  }

  /* A lightest weight above the heaviest would refuse every empty drum. */
  if (config["erp.drums.minEmptyKg"] >= config["erp.drums.maxEmptyKg"]) {
    problems.push("The lightest empty drum weight must be below the heaviest.");
  }

  /* An unreadable date would list every supplier lot ever received as in use, or none. */
  if (!/^\d{4}-\d{2}-\d{2}$/.test(config["erp.drums.inUseFrom"]) ||
      Number.isNaN(Date.parse(`${config["erp.drums.inUseFrom"]}T00:00:00Z`))) {
    problems.push(`The date drums are counted in use from must be written YYYY-MM-DD, not "${config["erp.drums.inUseFrom"]}".`);
  }

  /* A cutover nobody can read is a cutover that hides everything or nothing,
     and which of the two depends on how Postgres happens to parse it. */
  if (!/^\d{4}-\d{2}-\d{2}$/.test(config["fieldActivity.cutoverDate"]) ||
      Number.isNaN(Date.parse(`${config["fieldActivity.cutoverDate"]}T00:00:00Z`))) {
    problems.push(
      `The MBOS cutover date must be a date written YYYY-MM-DD, not "${config["fieldActivity.cutoverDate"]}".`,
    );
  }

  /* The effort is passed to OpenAI as written, and a word it does not know is
     a refused request on every question rather than a slower answer. */
  if (!["minimal", "low", "medium", "high"].includes(config["salesAsk.reasoningEffort"])) {
    problems.push("Ask about the team's thinking effort must be minimal, low, medium or high.");
  }
  if (!["minimal", "low", "medium", "high"].includes(config["docsAsk.reasoningEffort"])) {
    problems.push("Ask the docs' thinking effort must be minimal, low, medium or high.");
  }

  /* A suggested minimum at or above the suggested maximum is a level nobody can hold. */
  if (config["erp.ai.reorder.minCoverDays"] >= config["erp.ai.reorder.maxCoverDays"]) {
    problems.push("The ERP's minimum cover days must be below its maximum cover days.");
  }

  /*
   * A push slower than the full team read is a push that never arrives first.
   *
   * The two cadences are a pair: the cheap one moves the pin and the expensive
   * one refreshes everything else about the row. Set the cheap one slower than
   * the expensive one and the arrangement has been inverted — the server is
   * now paying for the heavy query more often than for the light one, and the
   * pin is no more live than it was before any of this existed. It reads as
   * working software, which is why it is refused here rather than left to be
   * noticed by somebody wondering why the map got slower.
   */
  if (config["mbos.location.livePushSeconds"] > config["mbos.location.liveTeamSeconds"]) {
    problems.push(
      `Live map: positions are pushed every ${config["mbos.location.livePushSeconds"]}s but the team panel is re-read every ${config["mbos.location.liveTeamSeconds"]}s \u2014 the cheap update must not be the slower of the two.`,
    );
  }

  /*
   * A score cannot be both strong and worth watching. Set the strong threshold
   * at or below the watch one and every score in the overlap is rendered green
   * by one rule and red by the other on two screens that both claim to show
   * health — which is the shape of the confusion B3-16 was raised about, one
   * level down. Refused here rather than resolved by ordering the branches in
   * `healthView`, because a rule the code silently works around is a rule
   * nobody knows is broken.
   */
  if (config["mbos.health.strongAtOrAbove"] <= config["mbos.health.atRiskBelow"]) {
    problems.push(
      `Health: "strong at or above" (${config["mbos.health.strongAtOrAbove"]}) must sit above "watch below" (${config["mbos.health.atRiskBelow"]}), or a score between them is both at once.`,
    );
  }

  /*
   * A TRAIL CANNOT BE KEPT MORE OFTEN THAN IT IS TAKEN.
   *
   * The ask is a ceiling on how often the handset requests a position; the
   * keep is a floor on how often one is written. Set the floor shorter than
   * the ask and it simply cannot be honoured — there is no fix in between to
   * keep — so the trail quietly runs at the ask and the number on the screen
   * describes nothing. Refused rather than clamped, because the pair being
   * wrong is exactly how this went unnoticed for three days the first time:
   * a cadence that silently means something other than what it says is worse
   * than one that will not save.
   *
   * Equal is the ordinary setting and the default: every fix taken is kept,
   * which is what draws the road rather than the corners between stops.
   */
  if (
    config["mbos.location.trailKeepEverySeconds"] < config["mbos.location.trackEverySeconds"]
  ) {
    problems.push(
      `Trail: keeping a fix every ${config["mbos.location.trailKeepEverySeconds"]}s cannot be honoured when one is only taken every ${config["mbos.location.trackEverySeconds"]}s — there is no fix in between to keep. Set the keep interval at or above the take interval.`,
    );
  }

  /*
   * SENDING FASTER THAN WE CAPTURE IS A RADIO WAKE FOR AN EMPTY BATCH.
   *
   * The two are deliberately independent — one decides what the trail looks
   * like, the other only how fresh the live pin is — and they are independent
   * in one direction only. Posting every two seconds while a fix is taken
   * every six spends two thirds of its wakes on a batch with nothing new in
   * it, on the battery of a phone that has to last a field day, and buys not
   * one point on the map.
   *
   * ZERO IS EXEMPT, because zero is not a fast cadence: it is the recorder's
   * sending switched off altogether, which leaves the app to upload exactly as
   * it did before the recorder could. Folding that into the comparison would
   * refuse the one setting that means "do not do this at all".
   */
  if (
    config["mbos.location.serviceUploadEverySeconds"] > 0 &&
    config["mbos.location.serviceUploadEverySeconds"] <
      config["mbos.location.trackEverySeconds"]
  ) {
    problems.push(
      `Trail: sending every ${config["mbos.location.serviceUploadEverySeconds"]}s when a position is only taken every ${config["mbos.location.trackEverySeconds"]}s wakes the radio for batches with nothing new in them. Set the send interval at or above the take interval, or 0 to let the app do the sending.`,
    );
  }

  /*
   * Sarvam's synchronous endpoint refuses audio over 30 seconds. With the
   * fallback on, a longer recording simply goes to OpenAI instead and the
   * limit can be whatever suits a telecaller. With it off, a limit above 30
   * would let somebody speak for a minute into a recorder that was always
   * going to refuse it — the wasted minute is paid by the person on the phone.
   *
   * The recorder now caps itself at 30 in that case rather than running on and
   * failing, so this is no longer a broken deployment; it is a setting that
   * does not mean what it says, which a manager reading the number should
   * still be told. Note what this check CANNOT see: whether OpenAI has a key.
   * Configuration validation has no business reading secrets, so a fallback
   * that is switched on but has nothing behind it passes here and is caught
   * where the keys are actually known — see `resolveReadiness`.
   */
  if (
    config["voice.transcriptionProvider"] === "sarvam" &&
    !config["voice.fallbackToOpenai"] &&
    config["voice.maxSeconds"] > 30
  ) {
    problems.push(
      `Voice: Sarvam refuses audio over 30 seconds and the OpenAI fallback is off, so wherever a Sarvam key is set, recordings stop at 30s and the ${config["voice.maxSeconds"]}s limit has no effect. Lower it to 30, or turn the fallback back on. (With no Sarvam key this setting does nothing — OpenAI serves every recording at the full limit.)`,
    );
  }

  const { stage1Days, stage2Days, stage3Days } = {
    stage1Days: config["escalation.stage1Days"],
    stage2Days: config["escalation.stage2Days"],
    stage3Days: config["escalation.stage3Days"],
  };
  if (!(stage1Days < stage2Days && stage2Days < stage3Days)) {
    problems.push(
      "Escalation thresholds must increase: stage 1 < stage 2 < stage 3.",
    );
  }

  // The quiet window and stage 2 are two statements of the same fact: the day
  // a payment call may first be made. The calling list reads one, the
  // server-side stage-1 rule reads the other. Let them drift and the list
  // offers calls that saving them rejects.
  const quiet = config["escalation.quietCallDays"];
  if (stage2Days !== quiet + 1) {
    problems.push(
      `Calling opens on day ${stage2Days} (stage 2) but the quiet window runs to day ${quiet}. Stage 2 must be the day after the quiet window closes - set it to ${quiet + 1}, or shorten the window to ${stage2Days - 1}.`,
    );
  }

  const terms = config["bills.creditDayOptions"];
  if (!Array.isArray(terms) || terms.length === 0) {
    problems.push("At least one payment term must be offered when taking an order.");
  } else if (terms.some((d) => !Number.isInteger(d) || d < 0)) {
    problems.push("Payment terms must be whole numbers of days, none of them negative.");
  }

  /*
   * The six weights are a division of one hundred points. Letting them total
   * 95 or 110 does not break anything visibly — it produces a score out of a
   * different number, printed under a heading that says 100, and the appraisal
   * conversation happens on the strength of it.
   */
  const weightKeys = [
    "performance.weightRevenue",
    "performance.weightVolume",
    "performance.weightMix",
    "performance.weightNewCustomers",
    "performance.weightCollection",
    "performance.weightActivity",
  ] as const;
  const weightTotal = weightKeys.reduce((sum, k) => sum + config[k], 0);
  if (weightTotal !== 100) {
    problems.push(
      `The performance weights total ${weightTotal}, not 100. A score presented out of 100 has to be computed out of 100 — adjust one of the six.`,
    );
  }

  // Anchors that do not increase make the mix score fall as a share rises,
  // which is invisible until somebody is marked down for selling more Nano.
  if (
    !(
      config["performance.mixScoreAtMinimum"] <= config["performance.mixScoreAtTarget"] &&
      config["performance.mixScoreAtTarget"] <= config["performance.mixScoreAtStretch"]
    )
  ) {
    problems.push(
      "Mix scoring must not fall as a share rises: minimum ≤ target ≤ stretch.",
    );
  }

  const bands = config["performance.ratingBands"];
  if (!Array.isArray(bands) || bands.length === 0) {
    problems.push("At least one rating band is needed, or a score has no word beside it.");
  } else if (!bands.some((b) => b.min <= 0)) {
    problems.push(
      "The lowest rating band must start at 0, or a poor enough score falls through every band and is left unrated.",
    );
  }

  /*
   * The bands have to increase, and dormant is `inactive.cycleMultiplier`.
   * Out of order they would classify a customer who is further behind as
   * healthier — invisible until somebody asks why a two-year-silent account is
   * on the active list.
   */
  const health = {
    atRisk: config["health.atRiskCycleMultiplier"],
    dormant: config["inactive.cycleMultiplier"],
    lost: config["health.lostCycleMultiplier"],
  };
  if (!(health.atRisk < health.dormant && health.dormant < health.lost)) {
    problems.push(
      `Customer health bands must increase: at risk (${health.atRisk}) < dormant (${health.dormant}, the inactive multiplier) < lost (${health.lost}).`,
    );
  }

  if (!(config["buyingPredictability.predictableMaxPct"] < config["buyingPredictability.variableMaxPct"])) {
    problems.push(
      `Buying predictability: the Predictable limit (${config["buyingPredictability.predictableMaxPct"]}%) must be below the Variable limit (${config["buyingPredictability.variableMaxPct"]}%).`,
    );
  }

  for (const label of ["predictable", "variable", "unpredictable"] as const) {
    if (!(config[`customerStatus.atRiskPct.${label}`] < config[`customerStatus.inactivePct.${label}`])) {
      problems.push(
        `Customer status (${label}): At Risk (${config[`customerStatus.atRiskPct.${label}`]}%) must start before Inactive (${config[`customerStatus.inactivePct.${label}`]}%).`,
      );
    }
  }

  if (!(config["margins.thinAtOrAbove"] < config["margins.fairAtOrAbove"] && config["margins.fairAtOrAbove"] < config["margins.healthyAtOrAbove"])) {
    problems.push(
      `Margin bands must increase: thin (${config["margins.thinAtOrAbove"]}%) < fair (${config["margins.fairAtOrAbove"]}%) < healthy (${config["margins.healthyAtOrAbove"]}%).`,
    );
  }

  if (config["owner.frequencyMediumOrders"] >= config["owner.frequencyHighOrders"]) {
    problems.push(
      "High frequency must start above medium frequency, or no customer can ever be medium.",
    );
  }

  if (config["buyingCycle.minDays"] > config["buyingCycle.maxDays"]) {
    problems.push("Minimum buying cycle cannot exceed the maximum.");
  }

  const buckets = config["bills.agingBuckets"];
  if (!Array.isArray(buckets) || buckets.length < 2) {
    problems.push("Aging buckets must list at least two boundaries.");
  } else {
    const sorted = [...buckets].every((v, i, a) => i === 0 || a[i - 1] < v);
    if (!sorted) problems.push("Aging bucket boundaries must increase.");
    // A bucket boundary is EXCLUSIVE — a boundary of 15 opens a band on day 16
    // — so a band starts at boundary + 1, and that is what has to line up with
    // the day a stage begins. Comparing the boundary itself was off by one: it
    // let 45 pass as "aligned" with a stage 3 that opens on day 45, which put
    // the first urgent day inside the 16–45 bucket on the bills screen.
    const bandStarts = buckets.map((b) => b + 1);
    if (!bandStarts.includes(stage2Days) && !bandStarts.includes(stage3Days)) {
      problems.push(
        `Aging buckets (${buckets.join(", ")}) open bands on days ${bandStarts.join(", ")}, none of which is where an escalation stage begins (${stage2Days}, ${stage3Days}). The bills screen and the follow-up screen will disagree about how overdue an account is.`,
      );
    }
  }

  const days = config["workingDay.workingDays"];
  if (!Array.isArray(days) || days.length === 0) {
    problems.push("At least one working day must be configured.");
  }

  const modes = config["payments.modes"];
  if (!Array.isArray(modes) || modes.length === 0) {
    problems.push("At least one payment mode must be offered.");
  } else {
    // A mode that demands a reference but is not on the form is a rule that can
    // never fire, and reads on the settings screen as though it does.
    const orphans = (config["payments.referenceRequiredModes"] ?? []).filter(
      (m) => !modes.includes(m),
    );
    if (orphans.length) {
      problems.push(
        `These modes require a reference but are not offered on the form: ${orphans.join(", ")}. Add them to the payment modes, or drop them from the list.`,
      );
    }

    // Same rule for a mode that carries a date of its own. A dated mode nobody
    // can pick is a field that can never be shown and a post-dated cheque that
    // can never be recorded, while the settings screen reads as though both
    // work.
    const datedOrphans = (config["payments.datedModes"] ?? []).filter(
      (m) => !modes.includes(m),
    );
    if (datedOrphans.length) {
      problems.push(
        `These modes carry a date of their own but are not offered on the form: ${datedOrphans.join(", ")}. Add them to the payment modes, or drop them from the list.`,
      );
    }
  }

  // A payout calendar with no payment day can plan nothing, and a day it does
  // not recognise is a day nobody can drop a payout on.
  const payoutDays = config["payments.vendorPayoutDays"];
  if (!Array.isArray(payoutDays) || payoutDays.length === 0) {
    problems.push("Vendor payments need at least one weekday to go out on.");
  } else {
    const names = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
    const unknown = payoutDays.filter((d) => !names.includes(d));
    if (unknown.length) {
      problems.push(`These are not weekdays: ${unknown.join(", ")}. Name them in full, as Tuesday or Friday.`);
    }
  }

  // The quiet a reported payment buys must expire while the customer is still
  // being chased at all. Set beyond the escalation ladder it would silence an
  // account permanently on nothing more than somebody's word.
  const reportedQuiet = config["payments.reportedQuietDays"];
  if (reportedQuiet > stage3Days) {
    problems.push(
      `A reported payment buys ${reportedQuiet} days of quiet, which outlasts the stage 3 threshold of ${stage3Days} days. An unconfirmed payment would take an account off the collections list for longer than the debt takes to become urgent.`,
    );
  }

  // A price list keyed on the customer's pricelist tag is the intended answer
  // one day, but nothing stores one yet. Offering it and letting somebody pick
  // it would produce orders valued from a table that does not exist.
  /* ------------------------------------------------- MBOS — field sales */

  // A fix the handset rates worse than the check-in radius cannot tell the two
  // apart: every honest check-in on a poor signal would read as somebody
  // standing somewhere else. This used only to raise a flag a manager stops
  // opening; it now REFUSES the check-in, so the same misconfiguration turns
  // into a salesman standing in the right shop being told he is not there.
  const accuracy = config["mbos.location.gpsAccuracyThresholdM"];
  const mismatch = config["mbos.location.visitMismatchM"];
  if (mismatch <= accuracy) {
    problems.push(
      `A check-in is refused past ${mismatch}m from the shop, but a fix is trusted down to ${accuracy}m of error. The radius must be comfortably larger than the accuracy threshold, or an honest salesman on a poor signal is refused at the door of the right shop.`,
    );
  }

  // A reminder that he has left, raised inside the distance he was allowed to
  // check in from, would fire at the counter of the shop he is still in.
  const forgotAt = config["mbos.visit.forgotCheckoutMetres"];
  if (forgotAt <= mismatch * 2) {
    problems.push(
      `The "forgot to check out" reminder fires ${forgotAt}m from the check-in, but a check-in is allowed up to ${mismatch}m from the shop. Keep the reminder at least twice the check-in radius, or somebody still standing in the shop is asked whether he has left.`,
    );
  }

  // Two approval tiers that are one tier. The second approver would never be
  // asked, and the screen would say they were.
  const tier1 = config["mbos.orders.approvalThresholdPaise"];
  const tier2 = config["mbos.orders.secondTierThresholdPaise"];
  if (tier2 <= tier1) {
    problems.push(
      "The second approval tier must be above the first, or every order needing approval needs both approvers and the two tiers are one.",
    );
  }

  // Below the half-day threshold is a half day; at or above it is a full one.
  // Equal or inverted, a day is both or neither.
  if (config["mbos.attendance.halfDayHours"] >= config["mbos.attendance.fullDayHours"]) {
    problems.push(
      "The half-day threshold must be below the full day, or every full day also counts as a half day.",
    );
  }

  // A tour day is a LONGER day, never a shorter one: below the ordinary
  // ceiling, approving a tour would cut a salesman's trail short.
  if (config["mbos.attendance.tourMaxDayHours"] < config["mbos.location.serviceMaxDayHours"]) {
    problems.push(
      "The longest day on an outstation tour must be at least the ordinary recording deadline, or a tour would end his day sooner than an ordinary one.",
    );
  }

  // A score out of an unstated total. Every screen reads it as a percentage.
  const weights = config["mbos.health.componentWeights"];
  if (!weights || typeof weights !== "object") {
    problems.push("Health score weights must be an object of component names to numbers.");
  } else {
    const values = Object.values(weights);
    if (values.some((v) => typeof v !== "number" || !Number.isFinite(v) || v < 0)) {
      problems.push("Every health score weight must be a number, none of them negative.");
    } else {
      const total = values.reduce((a, b) => a + b, 0);
      if (total !== 100) {
        problems.push(
          `Health score weights total ${total}, not 100. The score is shown as a figure out of a hundred, so the parts have to add up to one.`,
        );
      }
    }
  }

  // Archiving before staleness means nothing is ever merely stale: a lead the
  // owner could still have saved would be filed away without being surfaced.
  const staleDays = config["mbos.leads.staleDays"];
  const archiveDays = config["mbos.leads.archiveDays"];
  const escalateDays = config["mbos.leads.escalateAfterDays"];
  /*
   * The warning has to come BEFORE the decision is demanded, or it is not a
   * warning. Equal is allowed and means "no warning" — a team that wants the
   * answer on the second visit with no build-up can say so.
   */
  const warnAt = config["mbos.leads.visitsBeforeDecision"];
  const decideAt = config["mbos.leads.maxSuspectVisits"];
  if (warnAt > decideAt) {
    problems.push(
      `A Suspect decision is demanded on visit ${decideAt} but the warning does not start until visit ${warnAt}. The salesman would be asked for an answer he was never told was coming.`,
    );
  }
  if (archiveDays <= staleDays) {
    problems.push(
      `Leads archive after ${archiveDays} days but only go stale at ${staleDays}. Archiving must come later, or a lead is filed away before anybody is told it needs working.`,
    );
  }
  if (escalateDays > staleDays) {
    problems.push(
      `A lead escalates to the manager after ${escalateDays} days but is not stale until ${staleDays}. Escalation is meant to save the lead, so it has to come first.`,
    );
  }

  /*
   * A saved map whose closest zoom is below its furthest is an empty download:
   * the handset would ask for every level from 16 down to 9 and there are none,
   * so the pack completes instantly at nothing and the salesman is left with a
   * row that says "saved" over a blank map.
   */
  const mapMin = config["mbos.maps.minZoom"];
  const mapMax = config["mbos.maps.maxZoom"];
  if (mapMin > mapMax) {
    problems.push(
      `Saved maps would go from zoom ${mapMin} out to ${mapMax} in, which is no zoom levels at all. The closest zoom must be at least the furthest one.`,
    );
  }

  /*
   * The tile ceiling and the megabyte ceiling are two limits in two units on
   * the same download, and only one of them is enforced by something that can
   * explain itself. MapLibre's ABORTS the download; ours refuses it up front
   * with the size on the screen. If the tile ceiling binds first, a salesman
   * starts a download this app has already told him is fine and it stops
   * part-way with an error about tiles.
   */
  const megabyteCeiling = config["mbos.maps.maxPackMegabytes"];
  const perTile = config["mbos.maps.bytesPerTileEstimate"];
  const tilesAtCeiling = Math.ceil((megabyteCeiling * 1_000_000) / perTile);
  if (config["mbos.maps.tileCountLimit"] < tilesAtCeiling) {
    problems.push(
      `A ${megabyteCeiling} MB map is about ${tilesAtCeiling.toLocaleString("en-IN")} tiles, which is more than the ${config["mbos.maps.tileCountLimit"].toLocaleString("en-IN")}-tile ceiling. Downloads the size limit allows would abort part-way — raise the tile ceiling, or lower the megabyte one.`,
    );
  }

  // The backoff is what stands between a handset with no signal and a battery
  // spent retrying. An empty or unordered list is neither a schedule nor a give-up point.
  const backoff = config["mbos.sync.retryBackoffSeconds"];
  if (!Array.isArray(backoff) || backoff.length === 0) {
    problems.push("At least one retry backoff interval must be configured.");
  } else if (backoff.some((s) => typeof s !== "number" || s <= 0)) {
    problems.push("Every retry backoff interval must be a positive number of seconds.");
  } else if (!backoff.every((v, i, a) => i === 0 || a[i - 1] < v)) {
    problems.push(
      "Retry backoff intervals must increase — a backoff that does not back off is a retry loop.",
    );
  }

  /*
   * A base location nobody can stand at.
   *
   * Empty is fine and is the shipped answer — with no base there is nothing to
   * be outside of, and a check-in is never refused for want of one. What is
   * not fine is a pair that parses and is not a place: a longitude typed into
   * the latitude, or the two swapped, puts the office in the sea, and then
   * EVERY check-in is flagged as off-site with nothing on any screen saying
   * why. A geofence is the one setting here whose wrongness is invisible at
   * the moment it is saved and obvious only to the salesman being accused.
   */
  const base = config["mbos.attendance.baseLocation"];
  if (base !== null && base !== undefined) {
    const lat = (base as { lat?: unknown }).lat;
    const lng = (base as { lng?: unknown }).lng;
    if (typeof lat !== "number" || typeof lng !== "number") {
      problems.push(
        'The base location must be a lat and a lng, as {"lat": 21.1458, "lng": 79.0882}, or left empty for no base at all.',
      );
    } else if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      problems.push(
        `The base location ${lat}, ${lng} is not a point on earth — a latitude runs to 90 and a longitude to 180, and the commonest way to get this wrong is to type them the other way round.`,
      );
    }
  }

  /*
   * An entitlement is not just a number — it is the LIST the handset builds
   * its leave form from, so a typo here does not misprice a kind of leave, it
   * removes it. Somebody who cannot find "casual" on the form applies for loss
   * of pay instead and finds out on the payslip, which is precisely the failure
   * this setting exists to end.
   */
  const entitlement = config["mbos.leave.annualEntitlementDays"];
  if (!entitlement || typeof entitlement !== "object") {
    problems.push(
      "Leave entitlement must be an object of leave kinds to days a year. With none set, the only thing the handset's leave form can offer is loss of pay.",
    );
  } else {
    const unknown = Object.keys(entitlement).filter(
      (k) => !(PAID_LEAVE_TYPES as readonly string[]).includes(k),
    );
    if (unknown.length) {
      const wrongHalf = unknown.filter((k) => (LEAVE_TYPES as readonly string[]).includes(k));
      problems.push(
        `These are not kinds of leave anybody has a balance of: ${unknown.join(", ")}. The kinds are ${PAID_LEAVE_TYPES.join(", ")}.${
          wrongHalf.length
            ? ` ${wrongHalf.join(", ")} is what leave becomes once the balance is spent, so there is no yearly allowance of it to set.`
            : ""
        }`,
      );
    }
    if (Object.values(entitlement).some((v) => typeof v !== "number" || v < 0)) {
      problems.push("Every leave entitlement must be a number of days, none of them negative.");
    }
    if (!Object.keys(entitlement).length) {
      problems.push(
        "No kind of leave has an entitlement, so the handset's leave form can offer nothing but loss of pay — every request anybody makes would be unpaid.",
      );
    }
  }

  if (config["pricing.associateMaxDiscountBp"] > config["pricing.managerMaxDiscountBp"]) {
    problems.push(
      `Pricing: an associate may give ${config["pricing.associateMaxDiscountBp"] / 100}% on their own, which is more than the ${config["pricing.managerMaxDiscountBp"] / 100}% a manager may authorise. An associate would be able to give what a manager could not sign off.`,
    );
  }

  /* A class counted less often than the class below it inverts ABC: the
     valuable shelf would be the one nobody looks at. */
  if (!(config["erp.stockCheck.cycleDaysA"] <= config["erp.stockCheck.cycleDaysB"] && config["erp.stockCheck.cycleDaysB"] <= config["erp.stockCheck.cycleDaysC"])) {
    problems.push("Class A items must be counted at least as often as class B, and B at least as often as C.");
  }

  return problems;
}

/* ------------------------------------------------------------------ types */

export type Config = {
  "queue.checkInIntervalDays": number;
  "queue.snapshotHour": number;
  "queue.whatsappCooldownDays": number;
  "queue.quietDaysAfterOrder": number;
  "queue.leadPercent": number;
  "queue.leadMinDays": number;
  "queue.leadMaxDays": number;
  "queue.noOrderCooldownDays": number;
  "queue.prospectIntervalDays": number;
  "queue.excludeActiveInOrderSystem": boolean;
  "queue.excludeCalledToday": boolean;
  "queue.maxSizePerUser": number;
  "queue.tierWeights": Record<QueueReasonKind, number>;
  "queue.routineCallPercent": number;
  "queue.routineConfidenceSwing": number;
  "queue.orderValueLookbackDays": number;
  "queue.routineMinCycleDays": number;
  "queue.outcomeCooldownDays": Record<string, number>;
  "queue.noAnswerRetryHours": number;
  "queue.noAnswerRetryDays": number[];
  "queue.noAnswerMaxAttempts": number;
  "queue.includePaymentDue": boolean;
  "queue.showOrderStatus": boolean;

  "buyingCycle.method": "median" | "mean";
  "buyingCycle.lookbackOrders": number;
  "buyingCycle.minIntervals": number;
  "buyingCycle.defaultDays": number;
  "buyingCycle.minDays": number;
  "buyingCycle.maxDays": number;
  "buyingPredictability.minOrders": number;
  "buyingPredictability.predictableMaxPct": number;
  "buyingPredictability.variableMaxPct": number;
  "customerStatus.atRiskPct.predictable": number;
  "customerStatus.inactivePct.predictable": number;
  "customerStatus.atRiskPct.variable": number;
  "customerStatus.inactivePct.variable": number;
  "customerStatus.atRiskPct.unpredictable": number;
  "customerStatus.inactivePct.unpredictable": number;
  "lostReview.afterDays": number;
  "lostReview.afterCycles": number;

  "inactive.cycleMultiplier": number;
  "inactive.decisionAgeWarningDays": number;

  "escalation.stage1Days": number;
  "escalation.stage2Days": number;
  "escalation.stage3Days": number;
  "escalation.stageDriver": "oldest" | "largest";
  "escalation.partialPaymentResetsClock": boolean;
  "escalation.disputeHoldsEscalation": boolean;
  "escalation.quietCallDays": number;
  "escalation.messageIntervalDays": number;
  "escalation.callIntervalDays": number;
  "escalation.slowPayerLookbackMonths": number;
  "escalation.slowPayerGraceDays": number;
  "escalation.slowPayerLateCount": number;

  "bills.agingBuckets": number[];
  "bills.defaultCreditDays": number;
  "bills.creditDayOptions": number[];

  "payments.reportedQuietDays": number;
  "payments.paidCoolingDays": number;
  "payments.defaultAllocation": "on-account" | "oldest" | "newest";
  "payments.allowOnAccountRemainder": boolean;
  "people.amChangeReasons": string[];
  "people.companyName": string;
  "people.pickerSearchThreshold": number;

  "auth.password.maxFailures": number;
  "auth.password.failureWindowMinutes": number;
  "auth.password.maxFailuresPerAddress": number;
  "auth.console.confirmMinutes": number;
  "auth.otp.codeLength": number;
  "auth.otp.ttlMinutes": number;
  "auth.otp.maxVerifyAttempts": number;
  "auth.otp.resendCooldownSeconds": number;
  "auth.otp.maxRequestsPerWindow": number;
  "auth.otp.requestWindowMinutes": number;
  "auth.otp.defaultChannel": "sms" | "whatsapp";
  "auth.otp.smsSenderId": string;
  "auth.otp.smsTemplateId": string;
  "auth.otp.whatsappTemplateName": string;
  "auth.otp.whatsappTemplateNamespace": string;
  "auth.otp.whatsappTemplateLanguage": string;
  "auth.otp.whatsappIntegratedNumber": string;

  "payments.modes": string[];
  "payments.referenceRequiredModes": string[];
  "accountsSla.enabled": boolean;
  "accountsSla.hours": number;
  "accountsSla.clock": string;
  "accountsSla.escalateEveryHours": number;
  "accountsSla.includeHeldPayments": boolean;
  "payments.confirmationAgeWarningHours": number;
  "payments.datedModes": string[];
  "payments.holdStaleDays": number;
  "payments.matchWindowDays": number;
  "payments.vendorPayoutDays": string[];
  "payments.vendorDefaultCreditDays": number;
  "payments.cashflowLookbackMonths": number;
  "payments.cashflowMinPayments": number;
  "payments.matchTolerancePercent": number;
  "bankStatements.enabled": boolean;
  "bankStatements.model": string;
  "bankStatements.pdfRetentionDays": number;
  "bankStatements.maxPdfMb": number;
  "tally.settleSuppliers": boolean;
  "tally.enabled": boolean;
  "tally.hosts": string;
  "tally.readFrom": string;
  "tally.readUntil": string;
  "tally.company": string;
  "tally.otherCompanies": string;
  "expenses.adjustPercent": number;
  "expenses.adjustCapPaise": number;
  "expenses.matchWindowDays": number;
  "expenses.matchFrom": string;
  "expenses.regularBillCategories": string;
  "expenses.regularBillMaxPerMonth": number;
  "expenses.regularBillHigherPercent": number;
  "expenses.regularBillGraceDays": number;
  "expenses.managerApprovalCapPaise": number;
  "expenses.approvalReminderHours": number;
  "expenses.aiMatching": boolean;
  "expenses.aiModel": string;
  "expenses.aiStrongConfidence": number;
  "expenses.conflictEscalateDays": number;
  "tally.timeoutSeconds": number;
  "tally.salesVoucherTypes": string;
  "tally.amountTolerancePaise": number;
  "tally.receiptsFrom": string;
  "tally.receiptTolerancePaise": number;
  "tally.receiptSameDays": number;
  "tally.receiptNearDays": number;
  "tally.cashWarnPaise": number;
  "tally.bankCheckDays": number;
  "tally.expectedByHour": number;
  "tally.createBills": boolean;
  "tally.onlineWithinMinutes": number;
  "tally.handBillsWhileOnline": string;
  "tally.seenWithinMinutes": number;
  "tally.einvoiceDays": number;
  "tally.billNumberFormat": string;
  "tally.billVoucherType": string;
  "tally.creditNoteVoucherType": string;
  "tally.creditNoteNumberFormat": string;
  "tally.creditNoteLedger": string;
  "tally.salesLedger": string;
  "tally.cgstLedger": string;
  "tally.sgstLedger": string;
  "tally.igstLedger": string;
  "tally.roundOffLedger": string;
  "tally.freightLedger": string;
  "tally.godown": string;
  "tally.batch": string;
  "tally.companyStateCode": string;
  "bankStatements.lowConfidencePercent": number;
  "bankStatements.largeCreditPaise": number;
  "bankStatements.matchWindowDays": number;

  "targets.defaultMethod": "trailing-average" | "last-month" | "fixed";
  "targets.trailingMonths": number;
  "targets.defaultUpliftPercent": number;
  "targets.proRateNewCustomers": boolean;

  "performance.weightRevenue": number;
  "performance.weightVolume": number;
  "performance.weightMix": number;
  "performance.weightNewCustomers": number;
  "performance.weightCollection": number;
  "performance.weightActivity": number;
  "performance.maxAchievementPercent": number;
  "performance.mixScoreAtMinimum": number;
  "performance.mixScoreAtTarget": number;
  "performance.mixScoreAtStretch": number;
  "performance.ratingBands": { min: number; label: string }[];
  "performance.volumeDivergencePoints": number;
  "performance.paceWarningPercent": number;
  "performance.newCustomerBasis": "first-order" | "first-bill";
  "performance.revisionReasons": string[];

  "health.atRiskCycleMultiplier": number;
  "health.lostCycleMultiplier": number;
  "owner.conversionWindowDays": number;
  "owner.frequencyHighOrders": number;
  "owner.frequencyMediumOrders": number;
  "owner.conversionTargetPercent": number;
  "owner.kpiAlertChangePercent": number;
  "margins.healthyAtOrAbove": number;
  "margins.fairAtOrAbove": number;
  "margins.thinAtOrAbove": number;
  "margins.floorPercent": number;
  "margins.targetPercent": number;
  "margins.productDropPoints": number;
  "margins.customerDropPercent": number;

  "workingDay.shiftStart": string;
  "workingDay.shiftEnd": string;
  "workingDay.dayBoundaryHour": number;
  "tasks.routineGraceMinutes": number;
  "workingDay.workingDays": number[];
  "workingDay.timezone": string;

  "reminders.rollForwardOnNonWorkingDays": boolean;
  "reminders.rescheduleWarningCount": number;

  "complaints.slaHours": {
    low: number;
    medium: number;
    high: number;
    critical: number;
  };
  "complaints.categories": string[];
  "dashboard.reminderOverdueFlagDays": number;
  "dashboard.complaintUnresolvedFlagDays": number;
  "complaints.defaultSeverity": "low" | "medium" | "high" | "critical";
  "interactions.maxNotesLength": number;
  "interactions.followUpDefaultDays": number;
  "interactions.paymentPromiseDefaultDays": number;
  "customers.defaultCreditDays": number;
  "customers.birthdayHeadsUpDays": number;

  "studio.publishImmediately": boolean;
  "studio.whatsapp.number": string;
  "studio.inbox.posterTemplate": string;
  "studio.inbox.posterTemplateLanguage": string;
  "studio.inbox.posterTemplateParams": string;
  "studio.productShare.template": string;
  "studio.productShare.templateLanguage": string;
  "studio.approvalByOrgChart": boolean;
  "attachments.maxSizeMb": number;
  "attachments.acceptedTypes": string[];
  "attachments.maxPerComplaint": number;
  "attachments.maxPerFollowUp": number;
  "attachments.maxPerFeedback": number;
  "attachments.removedRetentionDays": number;
  "releases.salesmanMinimumVersion": string;
  "releases.factoryMinimumVersion": string;
  "mbos.update.remindAfterHours": number;
  "mbos.update.movingKmh": number;
  "mbos.update.forVersion": string;
  "mbos.update.notes": string;
  "mbos.update.announceAt": string;
  "mbos.update.rolloutPct": number;
  "attachments.orphanCleanupHours": number;
  "attachments.retentionDays": number;
  "errors.retentionDays": number;
  "errorFix.enabled": boolean;
  "errorFix.autoFix": boolean;
  "errorFix.autoRebuild": boolean;
  "errorFix.minOccurrences": number;
  "errorFix.confidenceFloor": number;
  "errorFix.dailyReadLimit": number;
  "errorFix.dailyFixLimit": number;
  "errorFix.maxAttempts": number;
  "errorFix.quietHours": number;
  "errorFix.protectedPaths": string;
  "errorFix.browserErrors": boolean;
  "errorFix.model": string;

  "products.frequentCount": number;
  "products.frequentRanking": "orders" | "recency";
  "products.starterListCount": number;
  "topCustomers.count": number;
  "products.priceSource": "unset" | "manual" | "product" | "pricelist";
  "products.searchOnOrderForms": boolean;
  "products.searchMinChars": number;
  "pricing.gstBp": number;
  "pricing.defaultValidityDays": number;
  "pricing.expiredListsKeepPricing": boolean;
  "pricing.associateMaxDiscountBp": number;
  "pricing.managerMaxDiscountBp": number;
  "pricing.parseConfidenceFloor": number;
  "pricing.derivationTolerancePaise": number;
  "pricing.useListForOrderValue": boolean;
  "pricing.oneListPerShop": boolean;
  "pricing.changes.makerChecker": boolean;
  "pricing.changes.secondApproverAbovePaise": number;
  "pricing.changes.secondApproverDropPercent": number;
  "pricing.changes.bigMovePercent": number;
  "pricing.changes.typoFactor": number;
  "pricing.changes.effectVolumeMonths": number;
  "pricing.ai.enabled": boolean;
  "pricing.ai.openaiModel": string;
  "pricing.ai.anthropicModel": string;
  "ai.provider": "anthropic" | "openai";
  "ai.anthropicModel": string;
  "meetings.ai.enabled": boolean;
  "meetings.ai.provider": "anthropic" | "openai";
  "meetings.ai.anthropicModel": string;
  "meetings.ai.openaiModel": string;
  "meetings.suggest.dueDays": number;
  "meetings.suggest.priority": "urgent" | "high" | "normal" | "low";
  "meetings.read.maxChars": number;
  "pricing.overrides.reminderDays": number;
  "pricing.today.expiringDays": number;
  "interactions.singleSelectOutcomes": string[];

  "whatsapp.mode": "manual" | "automatic";
  "whatsapp.contactsPerWeekLimit": number;
  "whatsapp.unconfirmedExpiryHours": number;
  "whatsapp.receiptsPollHourly": boolean;
  "whatsapp.receiptsCheckAfterHours": number;
  "whatsapp.chatTicksEveryMinutes": number;
  "whatsapp.watiMonthlyQuota": number;
  "whatsapp.watiBackgroundMonthlyCap": number;
  "whatsapp.watiBackgroundStopPercent": number;
  "whatsapp.watiReadsPer10s": number;
  "whatsapp.watiSendsPer10s": number;
  "whatsapp.watiAlertPercents": string;
  "whatsapp.autoConfirmAfterHours": number;

  "hrms.attendance.graceMinutes": number;
  "hrms.attendance.fullDayPercent": number;
  "hrms.attendance.privilegedRangeM": number;
  "hrms.attendance.defaultWindowDays": number;
  "hrms.attendance.qrEnabled": boolean;
  "hrms.attendance.qrGraceMinutes": number;
  "hrms.attendance.qrFullDayPercent": number;
  "hrms.attendance.presentHours": number;
  "hrms.attendance.halfDayHours": number;
  "hrms.workday.lockEnabled": boolean;
  "hrms.workday.exemptPlatformAdmins": boolean;
  "hrms.workday.idleWarnMinutes": number;
  "hrms.workday.idleBreakMinutes": number;
  "hrms.workday.idleOutMinutes": number;
  "hrms.workday.idleFromHour": number;
  "hrms.workday.breakOutMinutes": number;
  "hrms.workday.breakReasons": string;
  "hrms.attendance.graceReasons": string;
  "hrms.office.maxRangeM": number;
  "hrms.ot.enabled": boolean;
  "hrms.ot.minMinutes": number;
  "hrms.reports.lateOverMinutes": number;
  "hrms.payroll.pfRatePercent": number;
  "hrms.payroll.pfCapPaise": number;
  "hrms.payroll.employerPfExtraPercent": number;
  "hrms.payroll.esicEmployeePercent": number;
  "hrms.payroll.esicEmployerPercent": number;
  "hrms.payroll.esicCeilingPaise": number;
  "hrms.payroll.februaryDays": number;
  "hrms.performance.dailyDivisor": number;
  "hrms.performance.periodDivisor": number;
  "hrms.performance.standardHours": number;
  "hrms.performance.financialYearStart": string;
  "hrms.performance.gstPercent": number;
  "hrms.performance.employeeOfMonthPercent": number;
  "hrms.tasks.eodWhatsappNumber": string;
  "hrms.calling.historyDays": number;
  "hrms.calling.suggestionFactor": number;
  "hrms.calling.suggestionThreshold": number;
  "hrms.sales.activityWindowDays": number;
  "hrms.holidays.editWindowDays": number;
  "hrms.payroll.ptSlabs": { female: { upToPaise: number; pt: number }[]; male: { upToPaise: number; pt: number }[]; rest: number; february: number };
  "hrms.payroll.lateBands": [number, number][];
  "hrms.payroll.cycles": { key: string; label: string; payDay: number }[];
  "hrms.payroll.cycleRule": { newJoinerCycle: string; newJoinerMonths: number; otherwise: string };
  "hrms.payroll.payingBank": string;
  "hrms.payroll.journalLedgers": Record<"salaries" | "employerPf" | "employerEsic" | "reimbursements" | "pfPayable" | "esicPayable" | "ptPayable" | "advances" | "net", string>;
  "hrms.advance.capTiers": { fromMonths: number; times: number }[];
  "hrms.advance.maxMonths": number;
  "hrms.exit.standardNoticeDays": number;
  "hrms.inbox.slaDays": number;
  "hrms.performance.weights": Record<"visits" | "timeCust" | "noteLen" | "hours" | "km" | "amount" | "litres" | "outstanding" | "tasks", number>;
  "hrms.performance.staffOffices": string[];
  "hrms.performance.timeGivenBase": number;
  "hrms.performance.descriptionBase": number;
  "hrms.performance.outstandingBands": [number, number, number];
  "hrms.performance.pointBands": { time: [number, number]; description: [number, number] };

  "erp.location.autoDetect": boolean;
  "erp.location.godownRadiusM": number;
  "erp.orders.live": boolean;
  "erp.orders.partySheet": boolean;
  "erp.orders.duplicateCheck": boolean;
  "erp.orders.duplicateAiModel": string;
  "erp.purchase.ownVehicleRatePerKmPaise": number;
  "erp.purchase.receiptTolerancePercent": number;
  "erp.purchase.testWaitingHours": number;
  "erp.purchase.rmStockHideBelow": number;
  "erp.purchase.poWatiTemplate": string;
  "erp.purchase.poCompanyName": string;
  "erp.purchase.poCompanyOffice": string;
  "erp.purchase.poCompanyFactory": string;
  "erp.purchase.poCompanyPhone": string;
  "erp.purchase.poCompanyEmail": string;
  "erp.purchase.poCompanyWebsite": string;
  "erp.purchase.poCompanyGstin": string;
  "erp.purchase.poCompanyMsme": string;
  "erp.purchase.poSignatoryName": string;
  "erp.purchase.poSignatoryTitle": string;
  "erp.purchase.poSignatureType": "Written name" | "Uploaded photo";
  "erp.purchase.poSignatureImage": string;
  "erp.purchase.poTerms": string;
  "erp.purchase.poGstPercent": number;
  "erp.billRequests.amberMinutes": number;
  "erp.billRequests.redMinutes": number;
  "erp.money.approvalAbovePaise": number;
  "erp.money.advanceBillsDays": number;
  "erp.money.bankMatchDays": number;
  "erp.returns.ownerApprovalPaise": number;
  "erp.returns.unallocatedDays": number;
  "erp.stockCheck.onRequirement": boolean;
  "erp.stockCheck.tolerancePercent": number;
  "erp.stockCheck.toleranceFloor": number;
  "erp.stockCheck.unexpectedQtyPercent": number;
  "erp.stockCheck.dailyCount": number;
  "erp.stockCheck.cycleDaysA": number;
  "erp.stockCheck.cycleDaysB": number;
  "erp.stockCheck.cycleDaysC": number;
  "erp.stockCheck.fullCountDays": number;
  "erp.ai.stockCheck.enabled": boolean;
  "erp.ai.stockCheck.monthlyCap": number;
  "erp.levels.autoPlan": boolean;
  "erp.levels.coverDays": number;
  "erp.levels.orderCycleDays": number;
  "erp.levels.historyYears": number;
  "erp.levels.recentWeeks": number;
  "erp.levels.minHistoryWeeks": number;
  "erp.ai.levels.enabled": boolean;
  "erp.ai.levels.monthlyCap": number;
  "erp.ai.levels.reviewEveryDays": number;
  "erp.ai.levels.maxAdjustPercent": number;
  "erp.production.recipeTolerancePercent": number;
  "erp.factory.packBatchBoxes": number;
  "erp.factory.mixTolerancePercent": number;
  "erp.drums.minEmptyKg": number;
  "erp.drums.maxEmptyKg": number;
  "erp.drums.varianceAlertKg": number;
  "erp.drums.varianceAlertPercent": number;
  "erp.drums.sameLotMinutes": number;
  "erp.drums.factoryDepartments": string;
  "erp.drums.inUseFrom": string;
  "erp.production.sfgResidueLitres": number;
  "erp.factory.shift": string;
  "erp.factory.push": boolean;
  "erp.factory.reachRadiusM": number;
  "erp.factory.reachAccuracyM": number;
  "erp.factory.pinAccuracyM": number;
  "erp.factory.dispatchDue": string;
  "erp.dispatch.requireScan": boolean;
  "erp.labels.dotsPerMm": number;
  "erp.labels.gapMm": number;
  "erp.labels.shiftMm": number;
  "erp.labels.direction": number;
  "erp.logistics.notifyCustomers": boolean;
  "erp.logistics.watiTemplate": string;
  "erp.logistics.signature": string;
  "erp.tracking.enabled": boolean;
  "erp.tracking.watiTemplate": string;
  "erp.tracking.watiTemplates": Record<string, string>;
  "erp.tracking.notify": Record<string, boolean>;
  "erp.tracking.holdMessages": Record<string, string>;
  "erp.tracking.showInvoice": boolean;
  "erp.tracking.showLr": boolean;
  "erp.tracking.preparingFromHour": number;
  "erp.rating.enabled": boolean;
  "erp.rating.windowDays": number;
  "erp.rating.editHours": number;
  "erp.rating.lowStars": number;
  "erp.tracking.preparingUntilHour": number;
  "erp.logistics.callEveryDays": number;
  "erp.logistics.avgDeliverySample": number;
  "erp.logistics.avgDeliveryMaxDays": number;
  "erp.logistics.syncDays": number;
  "erp.ai.voice.enabled": boolean;
  "erp.ai.alerts.enabled": boolean;
  "erp.ai.alerts.rateJumpPct": number;
  "erp.ai.alerts.rateLookback": number;
  "erp.ai.alerts.rateMissingDays": number;
  "erp.ai.alerts.sfgLossPct": number;
  "erp.ai.alerts.fillLossPct": number;
  "erp.ai.alerts.writeOffCount": number;
  "erp.ai.alerts.writeOffDays": number;
  "erp.ai.alerts.marginPct": number;
  "erp.ai.alerts.fulfilDays": number;
  "erp.ai.alerts.readyUnbilledHours": number;
  "erp.ai.alerts.stuckTestHours": number;
  "erp.ai.alerts.stuckLrDays": number;
  "erp.ai.alerts.stuckCnDays": number;
  "erp.ai.alerts.stuckPackDays": number;
  "erp.ai.alerts.lookbackDays": number;
  "erp.ai.alerts.duplicateExpenseDays": number;
  "erp.ai.complaints.enabled": boolean;
  "erp.ai.complaints.clusterThreshold": number;
  "erp.ai.complaints.clusterDays": number;
  "erp.ai.reorder.enabled": boolean;
  "erp.ai.reorder.lookbackDays": number;
  "erp.ai.reorder.minCoverDays": number;
  "erp.ai.reorder.maxCoverDays": number;
  "erp.ai.bills.enabled": boolean;
  "erp.ai.bills.monthlyCap": number;
  "erp.ai.bill.qtyTolerancePct": number;
  "erp.ai.bill.rateDeviationPct": number;
  "erp.ai.orders.enabled": boolean;
  "erp.ai.orders.monthlyCap": number;
  "erp.ai.ask.enabled": boolean;
  "erp.ai.ask.monthlyCap": number;
  "erp.ai.photos.enabled": boolean;
  "erp.ai.photos.monthlyCap": number;
  "erp.ai.qc.densityTolerancePct": number;
  "erp.ai.complaints.monthlyCap": number;
  "erp.ai.visionModel": string;
  "erp.ai.textModel": string;
  "salesAsk.enabled": boolean;
  "salesAsk.model": string;
  "salesAsk.reasoningEffort": string;
  "salesAsk.maxQueries": number;
  "salesAsk.timeoutSeconds": number;
  "salesAsk.queryTimeoutSeconds": number;
  "salesAsk.resultCacheSeconds": number;
  "salesAsk.answerCacheSeconds": number;
  "salesAsk.contextCacheSeconds": number;
  "crmAsk.enabled": boolean;
  "crmAsk.model": string;
  "mcp.enabled": boolean;
  "mcp.writesEnabled": boolean;
  "mcp.rateLimitPerMinute": number;
  "mcp.maxRows": number;
  "mcp.accessTokenMinutes": number;
  "mcp.refreshTokenDays": number;
  "mcp.duplicateWriteSeconds": number;
  "mcp.redirectHosts": string;
  "mcp.audience": string;
  "mcp.writesAudience": string;
  "mcp.writeTools": string;
  "mcp.maskContactsFor": string;
  "mcp.maskAboveRows": number;
  "mcp.dailyRowBudget": number;
  "mcp.dailyWriteCap": number;
  "mcp.dailyOrderCap": number;
  "mcp.maxConcurrentCalls": number;
  "mcp.confirmMinutes": number;
  "mcp.keepCallsDays": number;
  "askHistory.days": number;
  "docsAsk.enabled": boolean;
  "docsAsk.model": string;
  "docsAsk.reasoningEffort": string;
  "docsAsk.maxLookups": number;
  "docsAsk.timeoutSeconds": number;
  "feedbackFix.enabled": boolean;
  "feedbackFix.model": string;
  "feedbackFix.githubRepo": string;
  "feedbackFix.aiFixLabel": string;
  "feedbackFix.autoFix": boolean;
  "hire.ai.enabled": boolean;
  "hire.ai.reasoningModel": string;
  "hire.ai.fastModel": string;
  "hire.ai.visionModel": string;
  "hire.ai.transcriptionModel": string;
  "hire.ai.realtimeModel": string;
  "hire.ai.minConfidence": number;
  "hire.ai.monthlyBudgetPaise": number;
  "hire.rejection.reviewDays": number;
  "hire.languages": string;
  "hire.voice.callWindow": string;
  "hire.voice.maxAttempts": number;
  "hire.compensation.approvalAbovePercent": number;
  "hire.reminders.documentsDays": number;
  "hire.reminders.acceptanceDays": number;
  "hire.reminders.signatureDays": number;
  "hire.reminders.courierDays": number;
  "hire.reminders.assetAckDays": number;
  "hire.reminders.trainingStartDays": number;
  "hire.reminders.retrainingDays": number;
  "hire.directory": string;
  "voice.enabled": boolean;
  "voice.maxSeconds": number;
  "voice.maxSizeMb": number;
  "voice.transcriptionProvider": "sarvam" | "openai";
  "voice.noiseSuppression": boolean;
  "voice.autoGainControl": boolean;
  "voice.echoCancellation": boolean;
  "voice.fallbackToOpenai": boolean;
  "voice.transcriptionModel": string;
  "voice.openaiTranscriptionModel": string;
  "voice.languageModel": string;
  "callIntel.enabled": boolean;
  "callIntel.model": string;
  "callIntel.confirmBelowPercent": number;
  "callIntel.classifierVetoPercent": number;
  "callIntel.noAnswerRetryWorkingDays": number;
  "callIntel.duplicateWindowDays": number;
  "callIntel.exampleCalls": number;
  "callIntel.trainingMonths": number;
  "leadCallIntel.enabled": boolean;
  "leadCallIntel.model": string;
  "convertIntel.enabled": boolean;
  "convertIntel.model": string;
  "verifyIntel.enabled": boolean;
  "verifyIntel.model": string;
  "intakeIntel.enabled": boolean;
  "intakeIntel.model": string;
  "taskIntel.enabled": boolean;
  "taskIntel.model": string;
  "visitIntel.enabled": boolean;
  "visitIntel.model": string;
  "leadScan.enabled": boolean;
  "leadScan.model": string;
  "leadScan.maxImages": number;
  "leadScan.provider": "openai" | "sarvam";
  "leadScan.trial": boolean;
  "readTrial.expenseBills": number;
  "leadVoice.enabled": boolean;
  "leadVoice.model": string;

  /* ------------------------------------------------- MBOS — field sales */
  "mbos.location.gpsAccuracyThresholdM": number;
  "mbos.location.visitMismatchM": number;
  "mbos.visit.forgotCheckoutMetres": number;
  "mbos.location.routeDeviationM": number;
  "mbos.location.unplannedVisitsPerDay": number;
  "mbos.location.trackWhileWorking": boolean;
  "mbos.location.trackEverySeconds": number;
  "mbos.location.serviceMaxDayHours": number;
  "mbos.location.trailKeepEverySeconds": number;
  "mbos.location.trailStalledAfterMisses": number;
  "mbos.location.queueRetentionDays": number;
  /**
   * How often the handset's own recorder posts what it has taken. Named here,
   * unlike its three `service*` siblings, because `checkConsistency` reads it
   * against the capture cadence and a key the type does not carry cannot be
   * read at all.
   */
  "mbos.location.serviceUploadEverySeconds": number;
  "mbos.location.queuedPositionsWorthSaying": number;
  "mbos.location.trailStalledMinSilenceSeconds": number;
  "mbos.location.nearbyBookRadiusKm": number;
  "mbos.location.dwellRadiusMeters": number;
  "mbos.location.dwellMinMinutes": number;
  "mbos.location.tripBreakMinutes": number;
  "mbos.location.trailGapMeters": number;
  "mbos.location.snapRefreshSeconds": number;
  "mbos.location.gapRouteMaxMinutes": number;
  "mbos.location.gapRouteMaxKm": number;
  "mbos.location.logActivityLocation": boolean;
  "mbos.location.activityFixMaxAgeSeconds": number;
  "mbos.location.handsetQuietMinutes": number;
  "mbos.location.noTrailMinutes": number;
  "mbos.location.lowBatteryPercent": number;
  "mbos.location.phoneReadingEverySeconds": number;
  "mbos.location.speedLimitKmh": number;
  "mbos.location.speedingMinSeconds": number;
  "mbos.location.phoneEventMinMinutes": number;
  "mbos.location.tripSlowerMinMinutes": number;
  "mbos.location.tripSlowerPercent": number;
  "mbos.location.tripEtaRequestsPerView": number;
  "mbos.location.livePushSeconds": number;
  "mbos.location.liveSpeedMinKmh": number;
  "mbos.location.liveTeamSeconds": number;
  "mbos.location.liveStreamMinutes": number;
  "mbos.location.livePollSeconds": number;
  "mbos.sync.currentAppVersion": string;
  "mbos.sync.quietHours": number;

  "mbos.route.averageSpeedKmph": number;
  "mbos.route.minutesPerStop": number;
  "mbos.route.maxStopsForTwoOpt": number;
  "mbos.route.maxTwoOptPasses": number;

  "mbos.orders.approvalThresholdPaise": number;
  "mbos.orders.secondTierThresholdPaise": number;
  "mbos.orders.minimumQuantityCans": number;
  "mbos.orders.numberSeriesPrefix": string;

  "mbos.credit.blockOnLimitExceeded": boolean;
  "mbos.credit.outstandingStaleHours": number;
  "mbos.credit.overdueDaysBlockOrders": number;
  "mbos.credit.accountsPhone": string;
  "mbos.credit.openOrderWindowDays": number;

  "mbos.payments.cashDepositSlaHours": number;
  "mbos.payments.managerNotifyThresholdPaise": number;
  "mbos.payments.receiptSeriesPrefix": string;
  "mbos.expenses.maxAttachments": number;

  "mbos.expenses.billPhotoThresholdPaise": number;
  "mbos.expenses.backdatedDaysAllowed": number;
  "mbos.expenses.tourMealsFrom": string;
  "mbos.tours.rulesFrom": string;
  "mbos.tours.breakfastLeftBefore": string;
  "mbos.tours.lunchLeftBefore": string;
  "mbos.tours.dinnerLeftBefore": string;
  "mbos.tours.breakfastBackAt": string;
  "mbos.tours.lunchBackAt": string;
  "mbos.tours.dinnerBackAfter": string;
  "mbos.tours.pastEntryDays": number;
  "expenses.policyFallbackToConfig": boolean;
  "expenses.gpsRoadFactorBps": number;
  "expenses.gpsMinCoveragePct": number;
  "expenses.odometerPhotoRandomPct": number;
  "expenses.duplicateWindowDays": number;
  "expenses.anomalyLookbackDays": number;
  "expenses.anomalyMinHistoryDays": number;
  "expenses.odometerVarianceMinMetres": number;
  "expenses.eodReopenWindowDays": number;
  "expenses.trendMonths": number;

  "mbos.attendance.baseLocation": { lat: number; lng: number } | null;
  "mbos.attendance.geofenceRadiusM": number;
  "mbos.attendance.tourMaxDayHours": number;
  "mbos.attendance.fullDayHours": number;
  "mbos.attendance.halfDayHours": number;
  "mbos.attendance.autoCheckOutHour": number;
  "mbos.attendance.punchOutPromptHour": number;
  "mbos.attendance.punchOutSecondReminderMinutes": number;
  "mbos.attendance.missedPunchOutWindowDays": number;
  "mbos.attendance.homeRadiusM": number;
  "mbos.attendance.homeNotLeftNudgeMinutes": number;
  "mbos.attendance.homeBackNudgeMinutes": number;
  "mbos.sync.pingEverySeconds": number;
  "mbos.sync.nudgeThrottleSeconds": number;
  "mbos.app.minimumVersion": string;
  "mbos.app.updateUrl": string;
  "mbos.integrity.fakeLocation": "flag" | "refuse";
  "mbos.integrity.playIntegrityProject": string;
  "mbos.integrity.signingCertSha256": string;
  "mbos.attendance.homeGraceMinutes": number;
  "mbos.attendance.homeAutoPunchOutMinutes": number;
  "mbos.attendance.homeMaxGapMinutes": number;
  "mbos.attendance.homeLeaveConfirmFixes": number;
  "mbos.attendance.nearHomeKm": number;
  "mbos.attendance.nearHomeMinMinutesBeyond": number;
  "mbos.attendance.nearHomeBeatShare": number;
  "mbos.attendance.clockSkewFlagSeconds": number;
  "mbos.attendance.selfieRequired": boolean;
  "mbos.attendance.selfieRetentionHours": number;

  "mbos.leave.noticeDays": number;
  "mbos.leave.allowLossOfPay": boolean;
  "mbos.leave.annualEntitlementDays": Partial<Record<PaidLeaveType, number>>;

  "mbos.health.componentWeights": Record<MbosHealthComponent, number>;
  "mbos.health.atRiskBelow": number;
  "mbos.health.strongAtOrAbove": number;
  "mbos.health.staleAfterHours": number;

  "mbos.sync.imageMaxDimensionPx": number;
  "mbos.sync.imageQualityPercent": number;
  "mbos.sync.offlineLoginValidityDays": number;
  "mbos.sync.reassignedWorkGraceHours": number;
  "mbos.sync.retryBackoffSeconds": number[];
  "mbos.sync.statementMonths": number;
  "mbos.sync.maxItemsPerRequest": number;
  "mbos.sync.handoverIgnoreDays": number;
  "mbos.sync.holdRefusals": boolean;
  "mbos.sync.holdAfterServerErrors": number;
  "mbos.sync.holdMissingParentHours": number;
  "mbos.sync.maxConcurrent": number;
  "mbos.sync.busyRetrySeconds": number;
  "mbos.sync.outboxWakeMinutes": number;
  "mbos.sync.outboxAlertHours": number;
  "mbos.sync.accessTokenMinutes": number;

  "mbos.devices.onePerPerson": boolean;
  "mbos.devices.appLockGraceSeconds": number;

  "mbos.push.enabled": boolean;
  "mbos.push.expoProjectId": string;
  "mbos.push.quietHours": number[];
  "mbos.push.failureRetentionDays": number;

  "mbos.leads.staleDays": number;
  "mbos.leads.recentDays": number;
  "mbos.leads.archiveDays": number;
  "mbos.leads.escalateAfterDays": number;
  "mbos.leads.pinPlaceMaxAccuracyM": number;
  "mbos.leads.pinPlaceMaxAgeMinutes": number;
  "mbos.leads.visitsBeforeDecision": number;
  "mbos.leads.maxSuspectVisits": number;
  "mbos.samples.reviewAfterDays": number;
  "mbos.samples.transitChaseAfterDays": number;
  "mbos.location.nearbyRadiusOptions": { metres: number[] };
  "mbos.location.nearbyPerKilometreCost": number;
  "mbos.leads.validationScript": {
    sections: { heading: string; lines: string[] }[];
  };

  "mbos.maps.offlineEnabled": boolean;
  "mbos.maps.minZoom": number;
  "mbos.maps.maxZoom": number;
  "mbos.maps.areaSeparationKm": number;
  "mbos.maps.paddingMetres": number;
  "mbos.maps.bytesPerTileEstimate": number;
  "mbos.maps.maxPackMegabytes": number;
  "mbos.maps.tileCountLimit": number;
  "mbos.maps.downloadOnWifiOnly": boolean;
  "mbos.maps.refreshAfterDays": number;

  "maps.olaKeyCooldownHours": number;

  "leads.suspectMaxVisits": number;
  "leads.duplicateNameSimilarity": number;
  "leads.requireNextAction": boolean;
  "leads.allowManagerOverride": boolean;
  "leads.callingDeskDirectPromotion": boolean;
  "leads.prospectReasons": { code: string; label: string }[];
  "leads.sampleReasons": { code: string; label: string }[];
  "leads.lostReasons": { code: string; label: string }[];
  "leads.verificationFailureReasons": { code: string; label: string }[];
  "leads.holdReasons": { code: string; label: string }[];
  "leads.reopenReasons": { code: string; label: string }[];
  "leads.deadReasons": { code: string; label: string }[];
  "leads.sampleCancelReasons": { code: string; label: string }[];
  "leads.stageSkipReasons": { code: string; label: string }[];
  "leads.overrideReasons": { code: string; label: string }[];
  "leads.bypassReasons": { code: string; label: string }[];
  "leads.orderBlockers": { code: string; label: string }[];
  "leads.sampleReviewChaseDays": number[];
  "leads.verificationDueDays": number;
  "leads.selfRaisedVerifierEmail": string;
  "leads.telecallerVerifierEmail": string;
  "leads.fieldVerifierEmail": string;
  "leads.figuresFreshDays": number;
  "leads.sources": { code: string; label: string }[];
  "leads.distributorDiscountApprovalPercent": number;
  "leads.distributorCreditLimitApprovalPaise": number;

  "mbos.tasks.escalationHours": number;
  "mbos.tasks.requireCompletionNote": boolean;
  "mbos.approvals.escalationHours": number;
  "mbos.visits.minimumDwellSeconds": number;
  "mbos.visits.minimumNoteChars": number;
  "fieldActivity.cutoverDate": string;
  "mbos.travel.maxLegKilometres": number;
  "mbos.sync.mediaWifiOnly": boolean;
  "mbos.ai.retainAudioAfterTranscription": boolean;
};

/** The parts a customer health score is made of. Weights must total 100. */
export type MbosHealthComponent =
  | "orderRecency"
  | "orderValueTrend"
  | "paymentBehaviour"
  | "visitEngagement"
  | "complaints";

/** Mirrors `mbos_expense_category` in the schema. */
export type MbosExpenseCategory = "travel" | "food" | "lodging" | "other";

export type QueueReasonKind =
  /** Money overdue and the collections engine says a call is due today. */
  | "paymentOverdue"
  | "reminderOverdue"
  | "reminderDueToday"
  | "orderOverdueFullCycle"
  /** Past the multiple of their own cycle that earns the Inactive badge. */
  | "orderLongOverdue"
  | "orderDue"
  /** The routine stock check, at a percentage of the customer's own cycle. */
  | "routineCall"
  | "prospect"
  | "checkInOverdue"
  | "checkInDue"
  /** An order already placed and still working its way through. */
  | "orderStatus"
  /** Rang, nobody answered, and the ladder says try again now. */
  | "noAnswerRetry"
  /** The ladder is exhausted; somebody has to decide what happens next. */
  | "unreachable";

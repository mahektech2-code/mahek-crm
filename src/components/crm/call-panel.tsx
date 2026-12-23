"use client";

import { predictabilityText } from "@/lib/predictability-labels";
import { calendarDate } from "@/lib/business-date";
import * as React from "react";
import { productMatches } from "@/lib/product-match";
import { useRouter } from "next/navigation";
import {
  Badge,
  Button,
  Field,
  Input,
  Radio,
  Select,
  cx,
} from "@/components/ui/primitives";
import { ConfirmDialog, useEscape } from "@/components/ui/overlays";
import { VoiceTextarea } from "@/components/ui/dictate";
import {
  FACT_SOURCE_LABEL,
  NOT_RECORDED,
  type DispatchFacts,
  type Fact,
} from "@/lib/customer-dispatch-facts";
import { useToast } from "@/components/ui/toast";
import { Icon } from "@/components/shell/icons";
import { NextStepDialog } from "@/components/crm/next-step-dialog";
import { DuplicateDialog } from "@/components/orders/duplicate-dialog";
import { checkCallOrderDuplicateAction } from "@/lib/actions/order-duplicate";
import type { DuplicateFound } from "@/lib/erp/order-hub";
import { OrderTakenDialog } from "@/components/crm/order-taken-dialog";
import type { TakenTo } from "@/lib/order-journey";
import { CallAssistant, type AssistantApply } from "@/components/crm/call-assistant";
import {
  holdOtherReasonsUntilReminder,
  saveInteractionAction,
} from "@/lib/actions/crm";
import type { NextStep } from "@/lib/engines/next-step";
import { birthdaySentence, type UpcomingBirthday } from "@/lib/customer-contacts";
import {
  OUTCOMES_BY_TYPE,
  OUTCOME_LABEL as CATALOGUE_OUTCOME_LABEL,
} from "@/db/catalogue";
import { addDays, cleanDecimal, cleanWhole, daysBetween, money, parseDecimal, parseRupees, phoneDisplay, shortDate, today } from "@/lib/format";
import { describeQuantity, productLines } from "@/lib/catalogue";
import {
  discountAuthority as discountAuthorityOf,
  priceLine,
} from "@/lib/engines/price-math";
import { rateAtQuantity } from "@/lib/engines/price-resolution";
import type {
  CustomerRates,
  DiscountAuthorityInput,
} from "@/lib/price-list-views";
import { addLabel, dropLabel } from "@/lib/notes";
import { ImagePicker } from "@/components/crm/image-picker";
import { outcomeFieldRequired, outcomeFieldsVisible } from "@/lib/call-outcomes";
import type { ReasonField } from "@/lib/call-reasons";
import { CardGrid } from "@/components/ui/card-grid";
import {
  CALLER_ROLES,
  CALLER_ROLE_LABEL,
  CALL_REASONS,
  CALL_REASON_LABEL,
  EXCLUSIVE_ACTION,
  NEXT_ACTION_LABEL,
  nextActionsFor,
  reasonFieldsFor,
  reconcileNextActions,
  showsLedger,
  unbackedBy,
  visibleReasonFields,
  wantsDate,
} from "@/lib/call-reasons";
import { routingNote } from "@/lib/engines/next-action-routing";
import {
  CallerSuggestions,
  DeliveryOrders,
  StockCheck,
} from "@/components/crm/inbound-context";
import { BodyPortal } from "@/components/ui/body-portal";
import {
  CALL_STEP_LABEL,
  callSteps,
  clampStep,
  firstStepWithError,
  type CallStep,
} from "@/lib/call-form-steps";

/**
 * The dates customers actually ask for, as one tap each. Anything else still
 * goes through the picker underneath.
 */
const FOLLOW_UP_PRESETS = [
  { label: "Tomorrow", days: 1 },
  { label: "In 3 days", days: 3 },
  { label: "Next week", days: 7 },
  { label: "In 2 weeks", days: 14 },
] as const;

/** The queue's reason kinds, as the badge on the modal header reads them. */
/*
 * Both maps cover EVERY kind the engine can attach, not the handful the old
 * single badge happened to meet.
 *
 * They used to carry eight of the thirteen, which was survivable while only
 * `reasons[0]` reached this panel — the strongest reason is usually one of the
 * eight. Now that every reason is drawn, a missing entry would fall through to
 * the raw enum name ("noAnswerRetry") in a neutral chip, in front of a
 * telecaller, mid-call. `orderDueSoon` is kept although the engine stopped
 * emitting it: a stored `queue.tierWeights` from before the rename can still
 * produce one, and an unlabelled chip is the one outcome worth ruling out.
 */
const REASON_BADGE: Record<string, string> = {
  paymentOverdue: "Payment overdue",
  reminderOverdue: "Reminder overdue",
  reminderDueToday: "Reminder due today",
  orderOverdueFullCycle: "Order overdue",
  orderLongOverdue: "Stopped ordering",
  orderDue: "Order due",
  orderDueSoon: "Order due soon",
  routineCall: "Stock check",
  prospect: "Never ordered",
  checkInOverdue: "Check-in overdue",
  checkInDue: "Check-in due",
  orderStatus: "Order in progress",
  noAnswerRetry: "No answer - try again",
  unreachable: "Cannot reach them",
};

const REASON_TONE: Record<string, "danger" | "warn" | "brand" | "neutral"> = {
  paymentOverdue: "danger",
  reminderOverdue: "danger",
  reminderDueToday: "warn",
  orderOverdueFullCycle: "danger",
  // Muted on purpose, matching the queue list: red is for a debt or a promise
  // broken, and somebody who stopped buying eight months ago is not an
  // emergency. Drawing them like one teaches the eye to skip the colour.
  orderLongOverdue: "neutral",
  orderDue: "brand",
  orderDueSoon: "brand",
  routineCall: "brand",
  prospect: "brand",
  checkInOverdue: "warn",
  checkInDue: "neutral",
  orderStatus: "neutral",
  noAnswerRetry: "neutral",
  unreachable: "warn",
};

export type CallTarget = {
  customerId: string;
  /** Where this was started from — kept on the interaction record. */
  sourceModule?:
    | "call_queue"
    | "payment_follow_up"
    | "inactive_watch"
    | "customer_record"
    | "ad_hoc";
  queuePosition?: number;
  name: string;
  contactPerson: string | null;
  phone: string;
  city: string;
  ownerName: string | null;
  /** A lead has never ordered. It changes what the modal can truthfully show. */
  kind?: "lead" | "customer";
  reason?: string;
  /** The engine's kind for the top reason, shown as the badge on the right. */
  reasonKind?: string;
  /**
   * EVERY reason the queue put this customer in front of you, strongest
   * first — not just the top one.
   *
   * A customer routinely qualifies on more than one: a promise falling due
   * and an order due by their own cycle are two conversations, and the call
   * is the only moment both can be had. Handed the strongest alone, a
   * telecaller working the Reminder filter would settle the promise, save,
   * and `queue.excludeCalledToday` would take the customer off the list for
   * the day with the second reason never raised — and an outcome logged
   * about the first can then buy the second a cooldown it never earned.
   *
   * Optional because the record page and the payment worklist open this
   * panel with no queue behind them; where it is absent the top reason is
   * shown on its own, exactly as before.
   */
  reasons?: { kind: string; label: string }[];
  outstanding: number;
  lastOrderDate: string | null;
  lastOrderValue: number;
  creditTermDays: number;
  /**
   * WHO THE ORDER IS BILLED TO, offered only on a third-party customer: its
   * recorded parent customers, primary first. Absent everywhere else, so every
   * other call bills the customer being called exactly as before.
   */
  billTo?: Array<{ id: string; name: string; isPrimary: boolean }>;
  targetGap: number;
  openComplaint?: string | null;
  /**
   * How many times in a row we have rung and nobody answered.
   *
   * Read off the queue's own ladder — the same count `noAnswerState` uses to
   * decide when to try again and when to give up — rather than counted here. A
   * second count in a screen is how the panel and the record come to disagree
   * about whether somebody has been tried three times.
   *
   * Optional because the record page and the payment worklist open this panel
   * with no queue behind them, and an attempt number nobody has established is
   * better left unsaid than guessed at.
   */
  noAnswerCount?: number;
  history?: HistoryEntry[];
};

export type HistoryEntry = {
  kind: string;
  at: string;
  actor: string;
  content: string;
};

export type InteractionType =
  "outbound_call" | "inbound_call" | "order_received";

export type QuickNoteOption = {
  id: string;
  interactionType: InteractionType;
  outcome: string | null;
  label: string;
};

export type ProductOption = {
  id: string;
  name: string;
  packSize: string | null;
  /**
   * The formulation. "Astar Nano Thinner - 20 Liter (Loose)" and "Nano Thinner
   * - 20 Liter (Loose)" are two products whose names differ by one word, and
   * mid-call the thing that tells them apart is what is underneath them.
   */
  subtitle?: string | null;
  /** Set when the row matched on something not visible in its name. */
  matchedOn?: string | null;
  /** Packing, so a quantity in cans can be read back in litres and boxes. */
  millilitresPerCan?: number | null;
  cansPerBox?: number | null;
};

/** A call script from the help centre, matched to the chosen outcome. */
export type ScriptOption = {
  id: string;
  title: string;
  /** The words to say. */
  body: string;
  /** Why it is written this way — shown under the chips. */
  guidance: string;
  /** Which outcome it belongs to; null means it applies generally. */
  outcome: string | null;
};

/**
 * A script rendered as the design shows it: labelled blocks of lines, each
 * line split so a {placeholder} can be styled apart from the words around it.
 * Someone reading this aloud needs to see instantly what to substitute.
 */
function scriptBlocks(script: ScriptOption, fill: Record<string, string> = {}) {
  // A placeholder the CRM can answer is answered. Reading "am I speaking to
  // {contact name}?" aloud is a stumble the system could have prevented — it
  // knows the name. What it cannot fill stays in braces, as the thing to say
  // in your own words, and either way it keeps the highlight so the reader
  // can see at a glance which words are about this customer.
  const parts = (line: string) =>
    line
      .split(/(\{[^}]+\})/g)
      .filter(Boolean)
      .map((text) => {
        if (!text.startsWith("{")) {
          return { text, placeholder: false, resolved: false };
        }
        const key = text.slice(1, -1).trim().toLowerCase();
        const value = fill[key];
        // Resolved and unresolved are told apart on the screen. A real name
        // reads as part of the sentence; braces are an instruction to the
        // reader, and dressing the two identically means somebody says the
        // word "bill number" out loud on a live call.
        return {
          text: value ?? text,
          placeholder: true,
          resolved: value !== undefined,
        };
      });

  const blocks: Array<{ label: string; lines: string[] }> = [];
  const said = script.body.split(/\n\s*\n/).filter((p) => p.trim());
  said.forEach((para, i) => {
    blocks.push({
      label: i === 0 ? "Say this" : "Then",
      lines: para.split("\n").filter(Boolean),
    });
  });
  if (script.guidance.trim()) {
    blocks.push({
      label: "Why it is written this way",
      lines: script.guidance.split(/\n+/).filter(Boolean),
    });
  }
  return blocks.map((b) => ({ ...b, parsed: b.lines.map(parts) }));
}

/** §7 — what the information strip shows. Derived server-side. */
export type CustomerInfo = {
  dispatch: DispatchFacts;
  kind: "lead" | "customer";
  lead: {
    source: string | null;
    addedDate: string;
    ownerName: string | null;
  } | null;
  accountManagers: { sales: string | null; backOffice: string | null } | null;
  /** Null on a lead: no orders means no cycle and no target. */
  purchase: {
    lastOrderDate: string | null;
    lastOrderDaysAgo: number | null;
    cycleDays: number;
    cycleIsDefault: boolean;
    thirdParty: boolean;
    nextOrderDate: string | null;
    predictability?: "predictable" | "variable" | "unpredictable" | null;
    variationPct?: number | null;
    lastCallDate: string | null;
    lastCallDaysAgo: number | null;
  } | null;
  monthly: {
    target: number;
    achieved: number;
    achievementPercent: number;
    gap: number;
    workingDaysRemaining: number;
    requiredPerDay: number;
    shortfallPerDay: number;
  } | null;
  outstanding: number;
  creditDays: number;
  recentCalls: Array<{
    id: string;
    at: string;
    outcome: string | null;
    notes: string | null;
  }>;
  /** Newest first — what a Request CN on a complaint picks its bill from. */
  bills: Array<{ id: string; billNo: string; billDate: string }>;
  /** Contacts with a birthday inside the heads-up window, soonest first. */
  birthdays?: UpcomingBirthday[];
  /** §2.1 — ranked and trimmed on the server, per configuration. */
  frequentProducts: Array<{
    productId: string;
    name: string;
    packSize: string | null;
    displayName: string;
    subtitle: string | null;
    millilitresPerCan: number | null;
    cansPerBox: number;
    lastPurchaseDate: string | null;
    totalOrderCount: number;
  }>;
  productHistory: Array<{
    productName: string;
    lastPurchaseDate: string | null;
    totalOrderCount: number;
  }>;
  productHistorySource: "external" | "crm";
  pendingHold: { headline: string; detail: string; reminderId: string; dueDate: string } | null;
};

const TYPES: Array<{
  key: InteractionType;
  label: string;
  sub: string;
  icon: string;
}> = [
  {
    key: "outbound_call",
    label: "We Called Them",
    sub: "An outbound call you made",
    icon: "phone",
  },
  {
    key: "inbound_call",
    label: "They Called Us",
    sub: "The customer rang in",
    icon: "phone",
  },
  {
    key: "order_received",
    label: "Order Received",
    sub: "Arrived by WhatsApp or ERP - no call",
    icon: "doc",
  },
];

/**
 * Which outcomes a call may end in, and what they are called. Both come from
 * the catalogue, which is also what `saveInteraction` validates against — a
 * second copy here is a form that offers an outcome the server refuses.
 */
const OUTCOMES = OUTCOMES_BY_TYPE;

/** Widened, because past interactions arrive from the database as strings. */
const OUTCOME_LABEL: Record<string, string> = CATALOGUE_OUTCOME_LABEL;

type CallPanelProps = {
  target: CallTarget | null;
  quickNotes: QuickNoteOption[];
  products: ProductOption[];
  complaintCategories: Array<{ value: string; label: string }>;
  scripts?: ScriptOption[];
  /** Products this customer has bought before — the "Usually buys" row. */
  frequentProductIds?: string[];
  /**
   * `products.searchOnOrderForms`. Off, the catalogue is not searchable and a
   * telecaller picks from what they are offered — a deliberate constraint for
   * a new team. The box is then hidden rather than shown and made useless,
   * because a search box that finds nothing reads as a broken catalogue.
   */
  searchEnabled?: boolean;
  /** `products.searchMinChars` — below this, nothing is asked of the server. */
  searchMinChars?: number;
  /** The signed-in telecaller, so a script can say their name rather than {your name}. */
  userName?: string;
  /** §3.2 — outcomes whose quick notes are one choice, from configuration. */
  singleSelectOutcomes?: string[];
  /** `attachments.maxPerComplaint`, so the drawer and the server agree. */
  maxComplaintImages?: number;
  onClose: () => void;
  onSaved?: (advance: boolean) => void;
  hasNext?: boolean;
  hasPrevious?: boolean;
  onPrevious?: () => void;
  onNext?: () => void;
  /** "3 of 12" — where this customer sits in the queue. */
  position?: string;
  /** Total worked, for the end-of-run summary. */
  queueTotal?: number;
  /** True once the last row has been worked. */
  queueComplete?: boolean;

  /* ------------------------------------------------------------- pricing */
  /*
   * ALL FIVE ARE OPTIONAL, and the panel prices nothing without them.
   *
   * This drawer is opened from five screens and only some of them are server
   * pages that can resolve a price list; the rest open it with a customer and
   * nothing else. Absent, the form behaves exactly as it did before price
   * lists existed — quantities and no money — which is what keeps every
   * existing call site working untouched.
   */
  /** The shop being priced. Falls back to `target.customerId`. */
  customerId?: string;
  /** A seed for the products already on screen; the rest are fetched as typed. */
  customerRates?: CustomerRates;
  /** What THIS caller may give away on their own. Re-checked on the server. */
  discountAuthority?: DiscountAuthorityInput;
  gstBp?: number;
  /**
   * `pricing.useListForOrderValue`. Off, the rates are shown for reference and
   * nothing is totalled — a value computed from a list nobody has agreed to
   * use for valuing orders is a confident wrong number on a target screen.
   */
  useListForOrderValue?: boolean;
  /**
   * "Add another order" on the customer record: the pending order it was pressed
   * on. The panel opens on the order form as an Order Received and stays one —
   * the server refuses anything else, and refuses once Accounts have decided
   * that order. Absent, the panel is the ordinary call form.
   */
  addFromOrderId?: string;
};

type FormProps = CallPanelProps & {
  tab: "log" | "information" | "script";
  setTab: (t: "log" | "information" | "script") => void;
  onLogged: (call: LoggedCall) => void;
};

/**
 * A call that has just been saved, held by the OUTER component.
 *
 * Everything here is captured at the moment of saving rather than read off
 * props afterwards, because by then the props have moved: saving revalidates
 * the page, the customer drops off the queue they were just worked from, and
 * `target` is gone before the answer has been read.
 */
type LoggedCall = {
  label: string;
  customerName: string;
  step: NextStep | null;
  /** Whether "Save & next" was the button. */
  wantsNext: boolean;
  /**
   * Whether this screen can move on at all — NOT whether a next row exists.
   * That is read at dismissal by the screen itself, because the queue has
   * already changed by then: the row just worked has dropped off it.
   */
  canAdvance: boolean;
  /** The TO number the order on this call became, for the "Order taken" dialog. */
  takenTo: TakenTo | null;
};

/**
 * Keyed on the customer, so moving to the next call always opens a blank form.
 * Carrying one customer's outcome into the next is the worst bug this screen
 * could have.
 */
export function CallPanel(props: CallPanelProps) {
  // The form is keyed on the customer so an outcome can never carry over. The
  // TAB is not — stepping to the next customer while reading Information
  // should leave you on Information, not throw you back a tab.
  const [tab, setTab] = React.useState<"log" | "information" | "script">(
    props.addFromOrderId ? "log" : "information",
  );

  /*
   * "Saved — and here is what happens next" is held HERE, above the keyed
   * form, and deliberately outside the `target` guard.
   *
   * Saving a call revalidates the page, which is right — the queue has to lose
   * the customer who was just worked. But that also takes `target` away, and
   * with it the form, so a dialog rendered inside the form was unmounted in
   * the same frame it opened: the drawer simply shut and the answer was never
   * seen. Everything the dialog needs is captured at the moment of saving, so
   * it outlives the row it came from.
   */
  const router = useRouter();
  const [logged, setLogged] = React.useState<LoggedCall | null>(null);
  const [nextStepOpen, setNextStepOpen] = React.useState(false);
  // Bumped on every save. The dialog is one long-lived instance reused
  // across calls, so its own "holding..." state needs a key that changes
  // with it — otherwise a hold confirmation from one customer's call would
  // still be showing on the next one's.
  const [logSeq, setLogSeq] = React.useState(0);

  function dismiss(advance: boolean) {
    setNextStepOpen(false);
    router.refresh();
    if (advance) props.onSaved?.(true);
  }

  return (
    <>
      {/* A telecaller on a long call is working with the mouse still: while the
          call drawer is open the workday clock counts it as activity. */}
      {props.target ? <span hidden data-workday-busy="call" /> : null}
      {props.target ? (
        <CallPanelForm
          key={props.target.customerId}
          {...props}
          tab={tab}
          setTab={setTab}
          onLogged={(call) => {
            setLogged(call);
            setNextStepOpen(true);
            setLogSeq((n) => n + 1);
          }}
        />
      ) : null}

      {logged?.takenTo ? (
        <OrderTakenDialog
          key={logSeq}
          open={nextStepOpen}
          taken={logged.takenTo}
          step={logged.step}
          customerName={logged.customerName}
          defaultNext={logged.wantsNext}
          onNext={logged.canAdvance ? () => dismiss(true) : null}
          onStay={() => dismiss(false)}
        />
      ) : logged ? (
        <NextStepDialog
          key={logSeq}
          open={nextStepOpen}
          savedLabel={logged.label}
          step={logged.step}
          customerName={logged.customerName}
          defaultNext={logged.wantsNext}
          onNext={logged.canAdvance ? () => dismiss(true) : null}
          onStay={() => dismiss(false)}
          onHold={async (reminderId) => {
            await holdOtherReasonsUntilReminder(reminderId);
          }}
        />
      ) : null}
    </>
  );
}

function CallPanelForm({
  target,
  quickNotes,
  products,
  complaintCategories,
  scripts = [],
  frequentProductIds = [],
  searchEnabled = true,
  searchMinChars = 2,
  userName,
  singleSelectOutcomes = [],
  maxComplaintImages = 6,
  onClose,
  onSaved,
  hasNext,
  hasPrevious,
  onPrevious,
  onNext,
  position,
  queueTotal,
  queueComplete,
  tab,
  setTab,
  onLogged,
  customerId,
  customerRates,
  discountAuthority,
  gstBp,
  useListForOrderValue = false,
  addFromOrderId,
}: FormProps) {
  useEscape(onClose);
  // No router here: the refresh belongs to the dialog's dismissal, one level
  // up, because doing it on save unmounts this component before the answer has
  // been read.
  const { run, push } = useToast();

  const [type, setType] = React.useState<InteractionType | null>(
    addFromOrderId ? "order_received" : null,
  );
  const [outcome, setOutcome] = React.useState<string | null>(null);
  const [notes, setNotes] = React.useState("");
  const [picked, setPicked] = React.useState<string[]>([]);
  const [quantities, setQuantities] = React.useState<Record<string, string>>(
    {},
  );
  const [followUpDate, setFollowUpDate] = React.useState("");
  /* No order: the date the customer gave, or an explicit "they would not say". */
  const [noOrderNextCallDate, setNoOrderNextCallDate] = React.useState("");
  const [payDate, setPayDate] = React.useState("");
  const [category, setCategory] = React.useState(
    complaintCategories[0]?.value ?? "other",
  );
  // The complaint, captured mid-call exactly as the complaints screen captures
  // one raised any other way — same description, same photos, same CN request.
  const [complaintDescription, setComplaintDescription] = React.useState("");
  const [complaintImages, setComplaintImages] = React.useState<File[]>([]);
  const [requestCn, setRequestCn] = React.useState(false);
  const [orderDate, setOrderDate] = React.useState(today());
  /* A third-party customer's order goes to its primary parent customer unless
     somebody picks otherwise; "" bills the shop itself. */
  const [billToId, setBillToId] = React.useState(
    () => target?.billTo?.find((b) => b.isPrimary)?.id ?? target?.billTo?.[0]?.id ?? "",
  );
  const [busy, setBusy] = React.useState(false);
  /* The duplicate check's answer, while the telecaller decides. Nothing is
     saved until they press one of its two buttons. */
  const [dup, setDup] = React.useState<{ found: DuplicateFound; advance: boolean } | null>(null);
  const [dupReason, setDupReason] = React.useState("");
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [saved, setSaved] = React.useState<string | null>(null);
  // Opens on Information: read who you are about to speak to before speaking.
  // "Log this call" in the footer is the way through to the form.
  // The strip starts open — a telecaller mid-call should not have to expand
  // something to see the line they are about to say.
  const [stripOpen, setStripOpen] = React.useState(true);
  const [productQuery, setProductQuery] = React.useState("");
  // The design caps the visible list and offers the rest behind "show more" —
  // a full catalogue scrolling under the cursor mid-call is unusable.
  /* ------------------------------------------------ who rang, and why
   *
   * INBOUND'S OWN QUESTIONS. This panel asked one — "what was the outcome?" —
   * and made it do two jobs: an outcome is how the call ENDED, and these are
   * what the customer wanted when they picked up the phone. On an inbound call
   * the two are routinely different, and the first half was simply not being
   * recorded.
   *
   * Not asked on an outbound call: the reason it was made is already recorded,
   * as the queue reason drawn at the top of this very panel, and asking the
   * telecaller to restate it would be a second answer free to disagree with
   * the first. Not asked on an order received either — nobody spoke to anybody.
   */
  const [callerRole, setCallerRole] = React.useState("");
  const [callerName, setCallerName] = React.useState("");
  const [callReason, setCallReason] = React.useState("");
  /** Keyed by field, per `reasonFieldsFor`. */
  const [reasonDetail, setReasonDetail] = React.useState<Record<string, string>>({});
  /* What the OUTCOME asked for — why no order, why no answer, what we are
     waiting for, why not interested, a complaint's priority. Both directions:
     a No Order is worth the same answer whoever dialled. */
  const [outcomeDetail, setOutcomeDetail] = React.useState<Record<string, string>>({});
  const [nextActions, setNextActions] = React.useState<string[]>([]);
  const [nextActionDate, setNextActionDate] = React.useState("");
  /* Why the assistant left the day (or the action) for the telecaller. */
  const [aiNextNote, setAiNextNote] = React.useState<string | null>(null);
  /* Whether the assistant card is switched on — decides whether the Notes box
     keeps a microphone of its own. */
  const [assistantOn, setAssistantOn] = React.useState(false);

  /* §Sales opportunity. `null` is nobody asked, which is the truth on an
     outbound call; `false` is somebody asked and the answer was no, and those
     are different facts worth keeping apart. */
  const [hasOpportunity, setHasOpportunity] = React.useState<boolean | null>(null);
  const [oppProduct, setOppProduct] = React.useState("");
  const [oppQuantity, setOppQuantity] = React.useState("");
  const [oppValue, setOppValue] = React.useState("");
  const [oppDate, setOppDate] = React.useState("");

  /*
   * THE CALL ASSISTANT'S FOOTPRINT on this form. Which reading the form was
   * filled from (sent with the save, so the reading learns what the call was
   * really logged as), which fields it filled (said back above the form, so
   * nobody saves a date they did not read), products it matched that this
   * panel has not otherwise seen, and whether it opened the opportunity box
   * on a call direction that does not usually ask.
   */
  const aiDraftId = React.useRef<string | null>(null);
  const [aiFilled, setAiFilled] = React.useState<string[]>([]);
  const [aiProducts, setAiProducts] = React.useState<ProductOption[]>([]);
  const [aiOpportunity, setAiOpportunity] = React.useState(false);
  /* A proposal waiting for the one thing the assistant cannot tell from the
     words: which way the call went. Held rather than half-applied — an outcome
     with no direction is a form the save refuses. */
  const [aiPending, setAiPending] = React.useState<AssistantApply | null>(null);
  const [showAllProducts, setShowAllProducts] = React.useState(false);
  const [showAllFrequent, setShowAllFrequent] = React.useState(false);
  /** The line a typed zero is asking to remove, if any. */
  const [removing, setRemoving] = React.useState<ProductOption | null>(null);

  // One key per opening, so a double-click logs one interaction, not two.
  const idempotencyKey = React.useRef(crypto.randomUUID());

  // The information strip loads with the panel rather than being prefetched
  // for every row behind it — most rows are never opened.
  const [info, setInfo] = React.useState<CustomerInfo | null>(null);
  const [loading, setLoading] = React.useState(true);
  React.useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    fetch(`/api/customer-info?customerId=${target.customerId}`, {
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : { info: null }))
      .then((d) => setInfo(d.info))
      .catch(() => setInfo(null))
      .finally(() => setLoading(false));
    return () => controller.abort();
  }, [target]);

  // §2.2 — search runs on the server so a misspelling still finds the
  // product. Debounced, because this fires on every keystroke mid-call.
  // The result is tagged with the query that produced it, so a stale response
  // is ignored on read rather than cleared by a second render pass — the
  // React Compiler rules exist to stop exactly that kind of effect.
  const [remote, setRemote] = React.useState<{
    q: string;
    items: ProductOption[];
  } | null>(null);
  React.useEffect(() => {
    const q = productQuery.trim();
    if (!q || !target || !searchEnabled) return;
    // One character matches most of the catalogue, so it is a round trip whose
    // answer is unreadable. The local filter over what is already loaded still
    // runs, so the first keystroke is not dead — it just does not ask Postgres.
    if (q.length < searchMinChars) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(
        `/api/product-search?orders=1&q=${encodeURIComponent(q)}&customerId=${target.customerId}`,
        { signal: controller.signal },
      )
        .then((r) => (r.ok ? r.json() : { products: [] }))
        .then((d) =>
          setRemote({
            q,
            items: (d.products ?? []).map(
              (x: {
                productId: string;
                name: string;
                packSize: string | null;
                subtitle?: string | null;
                matchedOn?: string | null;
                millilitresPerCan?: number | null;
                cansPerBox?: number | null;
              }) => ({
                id: x.productId,
                name: x.name,
                packSize: x.packSize,
                subtitle: x.subtitle,
                matchedOn: x.matchedOn,
                // Carried through, or a searched-for product reads back as a
                // bare can count while a frequent one reads back in litres.
                millilitresPerCan: x.millilitresPerCan ?? null,
                cansPerBox: x.cansPerBox ?? 1,
              }),
            ),
          }),
        )
        // A dead search falls back to filtering what is already loaded rather
        // than leaving the telecaller with an empty list.
        .catch(() => {});
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [productQuery, target, searchEnabled, searchMinChars]);

  /* ------------------------------------------------------------- pricing */

  /**
   * WHAT THIS SHOP PAYS FOR WHAT IS ON THE FORM.
   *
   * Asked of the server rather than worked out here, because a rate is
   * resolved as of a BUSINESS DATE against scopes this browser has never
   * seen. It is asked again whenever the SET of products changes — not on
   * every keystroke of a quantity, which changes the money and not the rate —
   * and answers are kept keyed on that set, so taking a line off and putting
   * it back costs nothing.
   *
   * The seed is what the page already knew. Everything else arrives a search
   * at a time, exactly as the products themselves do.
   */
  const pricingCustomerId = customerId ?? target?.customerId ?? null;
  const [rateCache, setRateCache] = React.useState<Record<string, CustomerRates>>(
    () => (customerRates ? { [Object.keys(customerRates).sort().join(",")]: customerRates } : {}),
  );
  const rateKey = Object.keys(quantities).sort().join(",");
  const rates: CustomerRates = React.useMemo(
    () => ({ ...(customerRates ?? {}), ...(rateCache[rateKey] ?? {}) }),
    [customerRates, rateCache, rateKey],
  );

  React.useEffect(() => {
    if (!pricingCustomerId || !rateKey) return;
    if (rateCache[rateKey]) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(
        `/api/price-lists/customers/${pricingCustomerId}/rates?products=${encodeURIComponent(rateKey)}`,
        { signal: controller.signal },
      )
        .then((r) => (r.ok ? r.json() : {}))
        .then((d: CustomerRates) => setRateCache((c) => ({ ...c, [rateKey]: d })))
        /* No rate is the same answer as no list: the form shows quantities and
           no money, which is what it did before any of this existed. */
        .catch(() => {});
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [pricingCustomerId, rateKey, rateCache]);

  /**
   * A discount, per line, in PERCENT as typed — basis points on the way out.
   *
   * Drawn only where the caller has any authority at all. A box that refuses
   * every number it is given is worse than no box: it teaches somebody that
   * the form is broken rather than that the answer is to ask a manager.
   */
  const [lineDiscounts, setLineDiscounts] = React.useState<Record<string, string>>({});
  const mayDiscount =
    !!discountAuthority &&
    (discountAuthority.level !== "associate" || discountAuthority.associateMaxBp > 0);

  /** Basis points for a typed percent. Blank and rubbish are both nothing. */
  function discountBpOf(productId: string): number {
    const typed = (lineDiscounts[productId] ?? "").trim();
    if (!typed) return 0;
    const n = Number(typed);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
  }

  /**
   * The bill a payment script is about.
   *
   * Fetched when the panel opens rather than carried on every queue row: sixty
   * customers are listed and one is called, so this is one query at the moment
   * somebody actually needs it. `openBillsFor` behind the endpoint resolves
   * each due date through the term chain and enforces scope, so this screen
   * does not get its own second opinion about either.
   */
  /* The clock, read ONCE on mount. Reading it during render is impure and the
   * React Compiler rules reject it; a lazy initialiser runs once and is stable
   * for the life of the panel, which is a single call. */
  const [todayIso] = React.useState(today);

  type OpenBill = { billNo: string; dueDate: string | null; balance: number };
  const [scriptBill, setScriptBill] = React.useState<OpenBill | null>(null);
  /*
   * THE SAME FETCH, KEPT RATHER THAN THROWN AWAY.
   *
   * This request already ran on every panel open and only its first row
   * survived, into the script's `{bill number}` placeholder. A Payment /
   * Outstanding call held without the bills on screen is one where the
   * telecaller asks the customer what they owe — so the list the request
   * already returned is kept and read back to them.
   */
  const [openBills, setOpenBills] = React.useState<OpenBill[]>([]);

  React.useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    fetch(`/api/payments/open-bills?customerId=${target.customerId}`, {
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : { bills: [] }))
      .then((d: { bills?: Array<{ billNo: string; dueDate: string | null; balance: number }> }) => {
        const open = d.bills ?? [];
        /*
         * The OLDEST overdue one, which is the bill this call is about — a
         * collections call opens on the debt that has been waiting longest,
         * and quoting the newest invites "that one is not due yet". Where
         * nothing is overdue the oldest open bill still beats a placeholder.
         */
        const overdue = open.filter((b) => b.dueDate && b.dueDate < todayIso);
        setOpenBills(open);
        setScriptBill((overdue.length ? overdue : open)[0] ?? null);
      })
      /* A script that keeps its braces is the failure this already handles. */
      .catch(() => {});
    return () => controller.abort();
  }, [target, todayIso]);

  /**
   * What a script's placeholders resolve to for this call. Only what the CRM
   * actually knows — anything absent stays in braces rather than becoming an
   * empty gap in a sentence somebody is about to read aloud.
   */
  const scriptFill: Record<string, string> = {};
  if (target?.contactPerson) scriptFill["contact name"] = target.contactPerson;
  if (target?.name) {
    scriptFill["customer"] = target.name;
    scriptFill["customer name"] = target.name;
  }
  if (target?.city) scriptFill["city"] = target.city;
  if (userName) {
    scriptFill["your name"] = userName;
    scriptFill["my name"] = userName;
  }
  if (target?.outstanding) {
    scriptFill["outstanding"] = money(target.outstanding);
    scriptFill["outstanding amount"] = money(target.outstanding);
  }
  if (target?.lastOrderDate) scriptFill["last order date"] = shortDate(target.lastOrderDate);
  if (target?.lastOrderValue) scriptFill["last order value"] = money(target.lastOrderValue);
  if (scriptBill) {
    scriptFill["bill number"] = scriptBill.billNo;
    scriptFill["bill no"] = scriptBill.billNo;
    scriptFill["invoice number"] = scriptBill.billNo;
    scriptFill["amount"] = money(scriptBill.balance);
    scriptFill["bill amount"] = money(scriptBill.balance);
    if (scriptBill.dueDate) {
      scriptFill["due date"] = shortDate(scriptBill.dueDate);
      const late = daysBetween(scriptBill.dueDate, todayIso);
      if (late > 0) scriptFill["days overdue"] = String(late);
    }
  }

  const isOrderReceived = type === "order_received";
  const isInbound = type === "inbound_call";

  /*
   * WHO RANG AND WHY COME BEFORE THE OUTCOME, on inbound.
   *
   * They are the classification — what the customer wanted — and the outcome
   * is what the call ended as. Asking them in that order is not decoration: it
   * is what makes "somebody rang about price and it ended as a follow-up" a
   * recordable sentence instead of a note.
   */
  const classified = !isInbound || (Boolean(callerRole) && Boolean(callReason));
  const chosen = isOrderReceived || (Boolean(outcome) && classified);

  /** What this reason asks for, and what it may end in. Both from one file. */
  const reasonFields = isInbound ? reasonFieldsFor(callReason) : [];
  /* Computed from the answers, because two of them are conditional: the
     competitor name belongs to one answer of the question above it and the
     recall date to one answer of the question below. */
  const outcomeFields = outcomeFieldsVisible(outcome, outcomeDetail);
  /*
   * AN ORDER TAKEN IS ASKED ON BOTH DIRECTIONS.
   *
   * Everything else on this block is inbound's — an outbound call's reason is
   * already recorded as the queue reason at the top of this panel. But once a
   * call has ended in an order, what happens next is about the ORDER, and the
   * goods and the money do not care who dialled: the same four answers apply
   * whichever way the call went. `nextActionsFor` reads the outcome first for
   * exactly that reason.
   */
  const actionOptions = nextActionsFor(isInbound ? callReason : null, outcome);
  /*
   * THE CHOSEN ACTIONS THAT THIS CALL STILL OFFERS. `nextActions` is what was
   * picked; an outcome or reason changed since can leave a code in it that the
   * chips no longer draw and the server would refuse ("does not belong to this
   * call"). Everything downstream — the chips, the date box, the save — reads
   * this, so a stale code can neither be sent nor ask for a day.
   */
  const activeActions = nextActions.filter((c) =>
    actionOptions.some((a) => a.code === c),
  );
  const needsActionDate = wantsDate(activeActions);
  /* One microphone: the assistant's, which speaks the call AND fills the form.
     The Notes box keeps its own only where the assistant is not on offer — it
     is off, or this is an order received, which the assistant never reads. */
  const micOnNotes = !(assistantOn && !isOrderReceived);

  /*
   * "This is the third attempt" — said, never counted here.
   *
   * The queue already knows: the count is consecutive no-answers since the
   * last call that ended in anything else, which is what makes an answered
   * call clear the ladder. Where it is absent — the record page, the payment
   * worklist — nothing is drawn, because an attempt number nobody has
   * established is worse than none.
   */
  const attemptLabel =
    target?.noAnswerCount === undefined
      ? null
      : target.noAnswerCount === 0
        ? "First attempt — nobody has been rung about this yet."
        : `Attempt ${target.noAnswerCount + 1} — we have rung ${target.noAnswerCount} time${target.noAnswerCount === 1 ? "" : "s"} since anybody last answered.`;
  const unbacked = isInbound ? unbackedBy(callReason) : null;

  /* Asked on every inbound call, and on an outbound one where the assistant
     heard a "maybe" — the client's rule is that a customer who MAY order is
     an opportunity, and on an outbound call there was otherwise nowhere to
     put one. */
  const offersOpportunity = isInbound || aiOpportunity;

  const needsProducts = isOrderReceived || outcome === "order_taken";
  const needsFollowUp = outcome === "follow_up";
  const needsNextCall = outcome === "no_order";
  /* No date box is drawn for a Pay Promise. A date can only be here if the
     call assistant filled one from what the customer said; otherwise the call
     goes up without one and the server dates it (see
     `interactions.paymentPromiseDefaultDays`). */
  const showPayDate = outcome === "payment_promised";
  const needsCategory = outcome === "complaint";

  /** The bill a requested credit note is against, for the read-only date. */

  const chips = React.useMemo(
    () =>
      quickNotes.filter(
        (n) =>
          n.interactionType === type &&
          (n.outcome ?? null) === (outcome ?? null),
      ),
    [quickNotes, type, outcome],
  );

  // §3.2 — which outcomes take one reason rather than several is configuration,
  // not a property of each note: two rows for the same outcome could otherwise
  // disagree about it.
  const singleSelect = Boolean(outcome && singleSelectOutcomes.includes(outcome));

  /* THE STEPS THIS CALL ASKS. Which ones depends on the answers, so where the
     person is gets kept inside them: an outcome changed off Order Taken takes
     the order step away, and somebody standing on it goes back, not on. */
  const [stepRaw, setStep] = React.useState<CallStep>("happened");
  const steps = callSteps({
    orderReceived: isOrderReceived,
    takesProducts: needsProducts,
    hasNextStep: chips.length > 0 || actionOptions.length > 0 || offersOpportunity,
  });
  const step = clampStep(steps, stepRaw);
  const stepIndex = steps.indexOf(step);

  // The script follows the outcome once one is chosen; before that, whatever
  // general guidance exists.
  const [scriptId, setScriptId] = React.useState<string | null>(null);

  // The script follows the outcome unless the telecaller has picked another.
  const matchedScript =
    scripts.find((x) => x.outcome && x.outcome === outcome) ??
    scripts[0] ??
    null;
  const script = scriptId
    ? (scripts.find((x) => x.id === scriptId) ?? matchedScript)
    : matchedScript;

  // No script covers this outcome — say so rather than showing a general one
  // as though it were written for the situation.
  const scriptMissing = Boolean(
    outcome && !scripts.some((x) => x.outcome === outcome),
  );

  // §2.1 — the server ranks and trims this per configuration. The prop is the
  // fallback for the moment before the information strip lands.
  const frequent: ProductOption[] = info?.frequentProducts?.length
    ? info.frequentProducts.map((f) => ({
        id: f.productId,
        name: f.name,
        packSize: f.packSize,
        subtitle: f.subtitle,
        millilitresPerCan: f.millilitresPerCan,
        cansPerBox: f.cansPerBox,
      }))
    : products.filter((p) => frequentProductIds.includes(p.id));
  const productLabel = (p: ProductOption) =>
    p.packSize ? `${p.name} - ${p.packSize}` : p.name;
  /*
   * THE FORMULATION LEADS AND THE SKU SITS UNDER IT — `lib/catalogue.ts` holds
   * the rule and says why. Composed here once rather than at the three list
   * sites below, which is where the old arrangement drifted: the frequent tile
   * printed the subtitle in one place, the search row printed it with the match
   * reason appended, and the order line did not print it at all.
   *
   * `productLabel` stays exactly as it was and is still what the remove dialog
   * names, because that sentence has to identify the LINE — "Take Nano off this
   * order" is ambiguous on a customer who buys two packs of it.
   */
  const productRow = (p: ProductOption) =>
    productLines({ displayName: productLabel(p), subtitle: p.subtitle });

  /**
   * Every product this panel has laid eyes on: the starter list, what this
   * customer usually buys, and everything any search has returned.
   *
   * The catalogue is NOT held in the browser — it runs to two hundred SKUs and
   * arrives a search at a time. But a product put on the order has to keep its
   * name afterwards, even once the search that found it has been typed over,
   * so anything seen is remembered for as long as the panel is open.
   */
  const known = React.useMemo(() => {
    const map = new Map<string, ProductOption>();
    for (const p of products) map.set(p.id, p);
    // Read from `info` rather than from `frequent`, which is derived from it —
    // one source per dependency, so the memo says what it actually depends on.
    for (const f of info?.frequentProducts ?? []) {
      map.set(f.productId, {
        id: f.productId,
        name: f.name,
        packSize: f.packSize,
        subtitle: f.subtitle,
        millilitresPerCan: f.millilitresPerCan,
        cansPerBox: f.cansPerBox,
      });
    }
    for (const p of remote?.items ?? []) map.set(p.id, p);
    for (const p of aiProducts) if (!map.has(p.id)) map.set(p.id, p);
    return map;
  }, [products, info, remote, aiProducts]);

  // What the list shows. Nothing typed: the starter list, which is the book's
  // best sellers. Typed: whatever the server found, because it matches the
  // formulation and the brand and this browser cannot — the same liquid sells
  // as Nano, Astar Nano and M5x4 Thinner.
  const matches = React.useMemo(() => {
    const typed = productQuery.trim();
    if (!typed) return products;
    if (remote && remote.q === typed) return remote.items;

    // Until the server answers, filter what is already here — including the
    // formulation, so a telecaller typing "M5x4" is not told there is no such
    // thing by a list that simply has not looked yet.
    return [...known.values()].filter((p) =>
      productMatches(typed, `${p.name} ${p.packSize ?? ""} ${p.subtitle ?? ""}`),
    );
  }, [products, productQuery, remote, known]);

  // Typed something, but not yet enough to ask the catalogue. A fourth thing
  // an empty list can mean, and it must not borrow either of the other two
  // sentences: "Looking…" would be a lie, and "no product matches that" would
  // tell a telecaller mid-call that we do not stock something on the strength
  // of one letter.
  const belowMinChars =
    searchEnabled &&
    productQuery.trim() !== "" &&
    productQuery.trim().length < searchMinChars;

  // A search that is still in flight, so an empty list can say "looking"
  // rather than "there is no such product".
  const searching =
    searchEnabled &&
    productQuery.trim() !== "" &&
    !belowMinChars &&
    remote?.q !== productQuery.trim();

  // Long lists are capped until asked for — the design shows a handful and
  // keeps the rest one click away.
  const PRODUCT_PREVIEW = 8;
  const visibleProducts =
    showAllProducts || matches.length <= PRODUCT_PREVIEW
      ? matches
      : matches.slice(0, PRODUCT_PREVIEW);
  const hasMoreProducts = visibleProducts.length < matches.length;

  // The frequent cards are wide, so a customer with a long history would push
  // the search box off the screen. Four is two rows at the usual width.
  const FREQUENT_PREVIEW = 4;
  const visibleFrequent = showAllFrequent ? frequent : frequent.slice(0, FREQUENT_PREVIEW);


  // What has actually been put on the order, read back so nothing is added by
  // accident and left unnoticed. Read from everything the panel has seen, not
  // from the starter list — most orders are for something searched for.
  /**
   * On the order, which is NOT the same question as how many.
   *
   * A line is on the order because somebody put it there; its quantity is a
   * separate fact that can be mid-edit, blank, or wrong. Conflating the two
   * made a box holding "0" look like a chosen product, and made a line vanish
   * out from under the cursor the moment its quantity was cleared to retype.
   */
  const onThisOrder = Object.entries(quantities)
    .map(([id, raw]) => ({ product: known.get(id), qty: Number(raw), raw }))
    .filter((l): l is { product: ProductOption; qty: number; raw: string } =>
      Boolean(l.product),
    );

  /** Blank and zero are not quantities, so neither is a line that will save. */
  const counts = (l: { qty: number; raw: string }) =>
    l.raw.trim() !== "" && Number.isFinite(l.qty) && l.qty > 0;

  /** The lines that will actually be saved. */
  const countedLines = onThisOrder.filter(counts);

  /** Put there, but with nothing said about how many — saving must not guess. */
  const unquantified = onThisOrder.filter((l) => !counts(l));

  /** Removes a line outright, as opposed to setting it to nothing. */
  const removeLine = (id: string) =>
    setQuantities((q) => {
      const next = { ...q };
      delete next[id];
      return next;
    });

  /**
   * Every quantity box goes through here, because zero is not a quantity — it
   * is a removal typed as a number, and the two need telling apart.
   *
   * Zeroing a line that had a count is a deletion, so it asks. Zeroing one that
   * never had a count is nobody's mistake — there is nothing to lose and a
   * dialog about it would be noise, so it just comes off. Until the question is
   * answered the box keeps its old number: a line must never sit at zero
   * looking like an order for none of something.
   */
  function setQuantity(product: ProductOption, raw: string) {
    const typed = raw.trim();
    const n = Number(typed);
    const isZero = typed !== "" && Number.isFinite(n) && n === 0;

    if (isZero) {
      if (Number(quantities[product.id]) > 0) {
        setRemoving(product);
        return;
      }
      removeLine(product.id);
      return;
    }
    setQuantities((q) => ({ ...q, [product.id]: raw }));
  }

  /**
   * What is on the order, in one line: how many products, how many cans, and
   * how many litres that comes to. Litres are what the lorry and the customer
   * both think in, and they are only derivable where every line knows its own
   * pack size — so a mixed order that cannot be totalled says nothing rather
   * than a number that is quietly short.
   */
  const orderSummary = ((): string => {
    if (!countedLines.length) return "Nothing added yet";
    const cans = countedLines.reduce((sum, l) => sum + l.qty, 0);
    const parts = [
      `${countedLines.length} ${countedLines.length === 1 ? "product" : "products"}`,
      `${cans} ${cans === 1 ? "can" : "cans"}`,
    ];
    const measurable = countedLines.every((l) => l.product.millilitresPerCan != null);
    if (measurable) {
      const ml = countedLines.reduce(
        (sum, l) => sum + l.qty * (l.product.millilitresPerCan ?? 0),
        0,
      );
      const litres = ml / 1000;
      parts.push(`${Number.isInteger(litres) ? litres : Number(litres.toFixed(2))} L`);
    }
    return parts.join(" · ");
  })();

  /**
   * WHAT EACH COUNTED LINE IS WORTH, and what the order comes to.
   *
   * `priceLine` is the same pure function the server runs on the way in, so
   * the figure the telecaller reads out and the figure the ledger stores
   * cannot be two arithmetics. A line whose product no list prices is absent
   * from this rather than counted at zero — a total that quietly omits a
   * product is worse than one that says it cannot be given.
   */
  const pricedLines = countedLines
    .map((l) => {
      const rate = rateForQty(rates[l.product.id], l.qty);
      if (!rate) return null;
      return {
        productId: l.product.id,
        rate,
        priced: priceLine({
          rateExGstPaise: rate.rateExGstPaise,
          cans: l.qty,
          discountBp: discountBpOf(l.product.id),
          gstBp: rate.gstBp ?? gstBp ?? 0,
        }),
      };
    })
    .filter((l): l is NonNullable<typeof l> => l !== null);

  /** Null where the list is not what values an order — see `useListForOrderValue`. */
  const orderTotals =
    useListForOrderValue && pricedLines.length
      ? {
          netExPaise: pricedLines.reduce((sum, l) => sum + l.priced.netExPaise, 0),
          gstPaise: pricedLines.reduce((sum, l) => sum + l.priced.gstPaise, 0),
          totalPaise: pricedLines.reduce((sum, l) => sum + l.priced.totalPaise, 0),
          /* Counted lines with no rate behind them. Said out loud under the
             total, because the number is otherwise short by exactly them. */
          unpriced: countedLines.length - pricedLines.length,
        }
      : null;

  /* The list that applies to the shop, not one a line fell through to — each
     line already names where its own rate came from. */
  const listName =
    Object.values(rates).find((r) => r.listName && !r.fellThrough)?.listName ??
    Object.values(rates).find((r) => r.listName)?.listName ??
    null;

  function applyChip(n: QuickNoteOption) {
    const alreadyPicked = picked.includes(n.id);

    if (singleSelect) {
      // §3.3 — one reason, not a pile of them. A second pick REPLACES the
      // first in the stored identifier and in the text, so the note cannot
      // end up reading "Stock sufficient Price issue" and meaning neither.
      //
      // Tapping the chosen one again clears it. A mis-tap has to be undoable
      // without retyping the note, and no quick note at all is a valid save.
      if (alreadyPicked) {
        setPicked([]);
        setNotes((t) => dropLabel(t, n.label));
        return;
      }
      const previous = chips.find((c) => picked.includes(c.id));
      setPicked([n.id]);
      setNotes((t) => {
        const text = t.trim();
        if (!previous) return text ? `${text} ${n.label}` : n.label;
        // Swap the old label out wherever the telecaller left it. Anything
        // they typed themselves is theirs and survives untouched.
        const swapped = text.replace(previous.label, n.label);
        return swapped === text && !text.includes(n.label)
          ? text
            ? `${text} ${n.label}`
            : n.label
          : swapped;
      });
      return;
    }

    // Chips accumulate, and each one toggles. Clicking a chosen chip takes it
    // back off and removes the label it added — previously it silently
    // appended the same words a second time, so a double tap left the note
    // reading "Repeat order Repeat order".
    if (alreadyPicked) {
      setPicked((p) => p.filter((id) => id !== n.id));
      setNotes((t) => dropLabel(t, n.label));
      return;
    }
    setPicked((p) => [...p, n.id]);
    setNotes((t) => addLabel(t, n.label));
  }

  /**
   * What stops this step being finished, field by field — or null. Next asks
   * it of the step it leaves; Save asks it of every step, in order.
   */
  function stepProblems(st: CallStep): Record<string, string> | null {
    if (st === "happened") {
      if (!type) return { type: "Pick how this happened." };
      if (isInbound && !callerRole) return { callerRole: "Say who called." };
      if (isInbound && !callReason) return { callReason: "Say why they called." };
    }
    if (st === "outcome" && !isOrderReceived && !outcome) {
      return { outcome: "Pick how the call ended." };
    }
    // A line somebody put on the order and never counted is a question, not a
    // blank. Dropping it silently is how an order goes out one product short
    // and nobody finds out until the customer rings about it.
    if (st === "order" && needsProducts && unquantified.length) {
      return {
        productQuantities:
          unquantified.length === 1
            ? `How many cans of ${unquantified[0].product.name}? Give a quantity, or take it off the order.`
            : `${unquantified.length} products have no quantity. Give each one a number, or take it off the order.`,
      };
    }

    /*
     * The reason's own mandatory boxes, checked here so the telecaller is told
     * at the field rather than by a round trip — the server checks the same
     * thing against the same `reasonFieldsFor`, because a rule that lives in a
     * browser is not a rule.
     */
    const missing = reasonFields.find(
      (f) => f.required && !(reasonDetail[f.key] ?? "").trim(),
    );
    if (st === "happened" && missing) {
      return {
        [`reasonDetail.${missing.key}`]: `${missing.label} is needed for a ${CALL_REASON_LABEL[callReason]} call.`,
      };
    }
    const missingOutcome = outcomeFields.find(
      (f) =>
        outcomeFieldRequired(f, outcomeDetail) &&
        !(outcomeDetail[f.key] ?? "").trim(),
    );
    if (st === "outcome" && missingOutcome) {
      return {
        [`outcomeDetail.${missingOutcome.key}`]: `${missingOutcome.label} is needed.`,
      };
    }
    if (st === "next" && needsActionDate && !nextActionDate) {
      return { nextActionDate: "Say which day this is for." };
    }
    /* A yes with nothing named is the box left half-filled. Refused here and
       not silently dropped, or the telecaller believes they recorded one. */
    if (st === "next" && offersOpportunity && hasOpportunity && !oppProduct.trim()) {
      return { "opportunity.product": "Name what they might buy, or answer No." };
    }

    /*
     * A DISCOUNT ABOVE WHAT THIS PERSON MAY GIVE IS REFUSED HERE AND AGAIN ON
     * THE SERVER.
     *
     * The engine's own sentence is what the field shows — "you may give up to
     * 2% on your own" tells somebody what to do next, and a bare "not allowed"
     * teaches them to press the button again. The server runs the same
     * function against the caller's real level, because a form is not a rule.
     */
    if (st === "order" && mayDiscount && discountAuthority) {
      const refusals: Record<string, string> = {};
      for (const l of countedLines) {
        const bp = discountBpOf(l.product.id);
        if (!bp) continue;
        const verdict = discountAuthorityOf(bp, discountAuthority.level, {
          associateMaxBp: discountAuthority.associateMaxBp,
          managerMaxBp: discountAuthority.managerMaxBp,
        });
        if (!verdict.allowed && verdict.reason) {
          refusals[`lineDiscount.${l.product.id}`] = verdict.reason;
        }
      }
      if (Object.keys(refusals).length) return refusals;
    }
    return null;
  }

  /**
   * Open a step, at its top — or, where it is opened for a refusal, scrolled
   * to the first message on it, so the field to fix is in front of them.
   */
  function showStep(target: CallStep, toError = false) {
    setStep(target);
    requestAnimationFrame(() => {
      const box = document.getElementById("call-log-scroll");
      const err = toError
        ? box?.querySelector(
            `[data-call-step="${target}"] .text-danger.block, [data-call-step="${target}"] p.text-danger`,
          )
        : null;
      if (err) err.scrollIntoView({ block: "center", behavior: "smooth" });
      else box?.scrollTo({ top: 0 });
    });
  }

  /** Leave this step for another. Going forward checks every step passed. */
  function goToStep(target: CallStep) {
    const to = steps.indexOf(target);
    if (to === -1) return;
    for (let i = stepIndex; i < to; i++) {
      const problems = stepProblems(steps[i]);
      if (problems) {
        setErrors((e) => ({ ...e, ...problems }));
        showStep(steps[i], true);
        const first = Object.values(problems)[0];
        if (first) push(first, "error");
        return;
      }
    }
    showStep(target);
  }

  function clearError(key: string) {
    setErrors((e) => {
      if (!(key in e)) return e;
      const next = { ...e };
      delete next[key];
      return next;
    });
  }

  async function save(
    advance: boolean,
    /* What the telecaller answered the duplicate warning, when it was shown:
       the TO this order already is, or "different" with the reason. */
    dupAnswer?: { sameOrderAs?: string; duplicateDecision?: { decision: "different"; ofId: string; reason: string } },
  ) {
    if (!target) return;

    /*
     * A refusal here used to be `setErrors` and nothing else. The message
     * lands under its field — which, with the assistant's card above a long
     * form and Save in the footer, was usually off the screen. Save simply
     * "did nothing", and the call was never logged. So every refusal also
     * says itself where the telecaller is looking.
     */
    const refuse = (errs: Record<string, string>) => {
      setErrors((e) => ({ ...e, ...errs }));
      const first = Object.values(errs)[0];
      if (first) push(`Not saved yet: ${first}`, "error");
    };

    /* Every step this call asks, in order: a refusal opens the step that
       holds it, so the message is beside the field rather than off-screen. */
    for (const st of steps) {
      const problems = stepProblems(st);
      if (problems) {
        refuse(problems);
        showStep(st, true);
        return;
      }
    }

    setBusy(true);
    try {
      const productQuantities: Record<string, number> = {};
      for (const [pid, raw] of Object.entries(quantities)) {
        const q = Number(raw);
        if (Number.isFinite(q) && q > 0) productQuantities[pid] = Math.round(q);
      }
      /* Basis points, and only where one was actually given: an empty map
         means nobody discounted anything, which is not the same as zeros. */
      const discounts: Record<string, number> = {};
      for (const pid of Object.keys(productQuantities)) {
        const bp = discountBpOf(pid);
        if (bp > 0) discounts[pid] = bp;
      }

      /*
       * THE DUPLICATE CHECK, before anything is written: a TO already punched
       * for the same parties, the same day and the same items is shown, and
       * the telecaller says whether this is that order. A check that cannot
       * be asked never stops the call - the server marks the TO a possible
       * duplicate for Accounts instead.
       */
      if (!dupAnswer && needsProducts && Object.keys(productQuantities).length) {
        const check = await checkCallOrderDuplicateAction({
          customerId: target.customerId,
          interactionType: type!,
          outcome: isOrderReceived ? null : outcome,
          orderDate: isOrderReceived ? orderDate : undefined,
          productQuantities,
        });
        if (check.ok && check.data) {
          setDupReason("");
          setDup({ found: check.data, advance });
          return;
        }
      }

      const result = await run(
        saveInteractionAction({
          customerId: target.customerId,
          interactionType: type!,
          outcome: isOrderReceived ? null : outcome,
          notes,
          /* Only chips the current outcome draws. A chip picked under an
             earlier outcome is no longer on screen to untick, and sending it
             was refused on the server — every retry, with nothing visible
             to fix. */
          quickNoteIds: picked.filter((id) => chips.some((c) => c.id === id)),
          productQuantities,
          lineDiscounts: Object.keys(discounts).length ? discounts : undefined,
          /* THERE IS NO DATE BOX FOR EITHER OF THESE ANY MORE. A date can only
             be here if the call assistant filled one from what the customer
             said, and then it is used as given. Otherwise a Follow-up goes up
             with none and the server gives it the configured default day, and
             a No Order goes up as "no date named" — which is exactly the
             existing path the usual-wait cooldown is for: no reminder, and the
             queue's own no-order cooldown decides when they come back. */
          followUpDate: needsFollowUp ? followUpDate || undefined : undefined,
          noOrderNextCallDate:
            needsNextCall && noOrderNextCallDate ? noOrderNextCallDate : undefined,
          noOrderNoCommitment: needsNextCall ? !noOrderNextCallDate : false,
          paymentPromiseDate: showPayDate ? payDate || undefined : undefined,

          /* Inbound's own answers. Everything here is sent only where the call
             actually asked it — an outbound call has no caller role, and a
             reason the telecaller changed off must not leave its old detail
             behind on the row. */
          callerRole: isInbound ? callerRole : undefined,
          callerName: isInbound ? callerName.trim() || undefined : undefined,
          callReason: isInbound ? callReason : undefined,
          reasonDetail: isInbound
            ? Object.fromEntries(
                reasonFields
                  .map((f) => [f.key, (reasonDetail[f.key] ?? "").trim()])
                  .filter(([, v]) => v),
              )
            : undefined,
          /* Sent whenever the form actually offered them — which on an Order
             Taken is both directions, and otherwise inbound only. Keying this
             on `isInbound` would have drawn the four on an outbound order and
             then dropped every answer on the way to the server. */
          /* What the outcome asked for — both directions. Only the fields that
             were actually VISIBLE: an answer to a branch they answered their
             way out of would store a competitor against a customer who said
             they have no requirement. */
          outcomeDetail: outcomeFields.length
            ? Object.fromEntries(
                outcomeFields
                  .map((f) => [f.key, (outcomeDetail[f.key] ?? "").trim()])
                  .filter(([, v]) => v),
              )
            : undefined,
          nextActions: actionOptions.length ? activeActions : undefined,
          nextActionDate:
            actionOptions.length && needsActionDate
              ? nextActionDate || undefined
              : undefined,
          /* Only where somebody said yes. "No" is the absence of a record
             rather than an empty one — there is nothing to chase. */
          opportunity:
            offersOpportunity && hasOpportunity && oppProduct.trim()
              ? {
                  product: oppProduct.trim(),
                  estimatedQuantity: oppQuantity.trim() || undefined,
                  estimatedValueRupees: oppValue.trim()
                    ? (parseDecimal(oppValue) ?? undefined)
                    : undefined,
                  expectedOrderDate: oppDate || undefined,
                }
              : undefined,
          /* "No" is an answer and is now kept as one. Unanswered stays absent —
             nobody was asked — and a Yes carries its details above. */
          opportunityAnswer:
            offersOpportunity && hasOpportunity === false ? "no" : undefined,
          complaintCategory: needsCategory ? category : undefined,
          complaintDescription: needsCategory
            ? complaintDescription
            : undefined,
          complaintRequestCn: needsCategory ? requestCn : false,
          complaintImages: needsCategory ? complaintImages : undefined,
          orderDate: isOrderReceived ? orderDate : undefined,
          sourceModule: target.sourceModule ?? "ad_hoc",
          queuePosition: target.queuePosition,
          idempotencyKey: idempotencyKey.current,
          aiDraftId: aiDraftId.current ?? undefined,
          sameOrderAs: dupAnswer?.sameOrderAs,
          duplicateDecision: dupAnswer?.duplicateDecision,
          addFromOrderId,
          /* Billed to a parent customer, delivered here — the two parties the
             interaction service has always accepted. */
          ...(target.billTo?.length && billToId && billToId !== target.customerId
            ? { billingCustomerId: billToId, deliveryCustomerId: target.customerId }
            : {}),
        }),
      );
      setDup(null);

      if (result.ok) {
        setErrors({});
        const label = isOrderReceived
          ? "Order logged"
          : `${OUTCOME_LABEL[outcome!] ?? "Interaction"} logged`;
        setSaved(label);
        /*
         * Handed UP rather than shown here, and the advance goes with it.
         *
         * Moving straight on was what made the next step invisible in the
         * first place: the queue jumped to a new customer and the question
         * "so when do I ring the last one again" had nowhere to be asked.
         * Pressing Enter still answers it in one keystroke.
         */
        onLogged({
          label,
          customerName: target.name,
          step: result.data.nextStep,
          wantsNext: advance,
          canAdvance: Boolean(onSaved),
          takenTo: result.data.takenTo ?? null,
        });
      } else if (result.fieldErrors?.length) {
        // The server names the field, so the message lands next to it — on
        // the step that holds it.
        setErrors(
          Object.fromEntries(
            result.fieldErrors.map((f) => [f.field, f.message]),
          ),
        );
        const at = firstStepWithError(
          steps,
          result.fieldErrors.map((f) => f.field),
        );
        if (at) showStep(at, true);
        push(`Not saved yet: ${result.fieldErrors[0].message}`, "error");
      }
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    setStep("happened");
    setType(addFromOrderId ? "order_received" : null);
    setOutcome(null);
    setNotes("");
    setPicked([]);
    setQuantities({});
    setFollowUpDate("");
    setPayDate("");
    // One customer's complaint must never be attached to the next one.
    setComplaintDescription("");
    setComplaintImages([]);
    setRequestCn(false);
    setOrderDate(today());
    setErrors({});
    setSaved(null);
    aiDraftId.current = null;
    setAiPending(null);
    setAiFilled([]);
    setAiProducts([]);
    setAiOpportunity(false);
    // The last call's next action must not ride into the next one.
    setNextActions([]);
    setNextActionDate("");
    setAiNextNote(null);
    idempotencyKey.current = crypto.randomUUID();
  }

  /**
   * Choose (or clear) the outcome, and drop any chosen next action the new
   * outcome no longer offers — with the day that went with it, where nothing
   * dated is left. The reason's own click already did this; the outcome did
   * not, which left a stale code the server refused.
   */
  function pickOutcome(next: string | null) {
    setOutcome(next);
    const r = reconcileNextActions({
      current: nextActions,
      currentDate: nextActionDate,
      reason: isInbound ? callReason : null,
      outcome: next,
      today: today(),
    });
    if (r.dropped) {
      setNextActions(r.actions);
      setNextActionDate(r.date);
    }
  }

  /**
   * Put the assistant's proposal into this form.
   *
   * It FILLS; it never overwrites. A field somebody has already typed into is
   * theirs and is left alone — the only thing replaced is the outcome itself,
   * because pressing "Fill the form" on a suggestion IS choosing it. Every
   * field it touched is named in the banner above the form, and nothing is
   * saved until the ordinary Save is pressed.
   */
  function applyAssistant({ suggestion, draftId, direction }: AssistantApply) {
    const fill = suggestion.fill;
    if (!fill || !target) return;
    aiDraftId.current = draftId;
    const filled: string[] = [];

    /* Direction: the words, else the queue (which only ever dials out). Where
       neither says, the form asks as it always did. */
    const nextType: InteractionType | null =
      type && type !== "order_received"
        ? type
        : (direction ?? (target.sourceModule === "call_queue" ? "outbound_call" : null));
    if (!nextType) {
      setAiPending({ suggestion, draftId, direction });
      setAiFilled([`outcome: ${OUTCOME_LABEL[fill.outcome] ?? fill.outcome}`]);
      return;
    }
    setAiPending(null);
    if (nextType !== type) setType(nextType);
    const inbound = nextType === "inbound_call";

    const allowed = nextType ? (OUTCOMES[nextType as Exclude<InteractionType, "order_received">] ?? []) : [];
    const outcomeApplies = !nextType || allowed.includes(fill.outcome as never);
    if (outcomeApplies) {
      setOutcome(fill.outcome);
      filled.push(`outcome: ${OUTCOME_LABEL[fill.outcome] ?? fill.outcome}`);
    }

    /*
     * NEXT ACTION, checked against the call as it is ABOUT TO BE — the
     * outcome and reason this proposal brings — and never against `outcome`
     * and `callReason` as they stand in state, which are still the previous
     * answer until the next render. What the telecaller had already chosen
     * stays (less anything the new outcome stops offering); a proposal only
     * goes in where nothing is chosen, and only codes this call offers.
     */
    const na = reconcileNextActions({
      current: nextActions,
      currentDate: nextActionDate,
      reason: inbound ? callReason || fill.callReason || null : null,
      outcome: outcomeApplies ? fill.outcome : outcome,
      proposed: fill.nextActions,
      proposedDate: fill.nextActionDate,
      today: today(),
    });
    if (na.dropped || na.filled) {
      setNextActions(na.actions);
      setNextActionDate(na.date);
    }
    if (na.filled) {
      filled.push(
        `next action: ${na.actions.map((a) => NEXT_ACTION_LABEL[a] ?? a).join(", ")}${
          na.date ? ` on ${shortDate(na.date)}` : ""
        }`,
      );
    }
    /* Say why the day was left for them; the box would otherwise just be
       empty beside a chip somebody did not pick. */
    setAiNextNote(
      fill.nextActionNote && (na.filled || !nextActions.length)
        ? fill.nextActionNote
        : null,
    );

    if (inbound && fill.callReason && !callReason) {
      setCallReason(fill.callReason);
      filled.push(`why they called: ${CALL_REASON_LABEL[fill.callReason] ?? fill.callReason}`);
    }
    if (inbound && fill.callerRole && !callerRole) {
      setCallerRole(fill.callerRole);
      filled.push(`who called: ${CALLER_ROLE_LABEL[fill.callerRole] ?? fill.callerRole}`);
    }
    if (inbound && fill.callerName && !callerName.trim()) setCallerName(fill.callerName);
    /* Also where the telecaller had already picked the SAME reason. */
    if (inbound && fill.callReason && (callReason || fill.callReason) === fill.callReason) {
      /*
       * A reason brings its own required boxes, and the assistant used to set
       * the reason without them — so every inbound call it filled as a
       * payment, an enquiry or a delivery was refused at Save, silently. The
       * reading answers them now (`inboundReason`); only boxes this reason
       * actually has are filled, and never one somebody typed in.
       */
      const keys = new Set(reasonFieldsFor(fill.callReason).map((f) => f.key));
      const answers = Object.entries(fill.reasonDetail ?? {}).filter(
        ([k, v]) => keys.has(k) && v.trim(),
      );
      if (answers.length) {
        setReasonDetail((d) => {
          const next = { ...d };
          for (const [k, v] of answers) if (!(next[k] ?? "").trim()) next[k] = v;
          return next;
        });
        filled.push(
          `${answers.length} answer${answers.length === 1 ? "" : "s"} about why they called`,
        );
      }
    }

    const detail = Object.entries(fill.outcomeDetail).filter(([k]) => !(outcomeDetail[k] ?? "").trim());
    if (detail.length) {
      setOutcomeDetail((d) => {
        const next = { ...d };
        for (const [k, v] of detail) if (!(next[k] ?? "").trim()) next[k] = v;
        return next;
      });
      filled.push(`${detail.length} answer${detail.length === 1 ? "" : "s"} below`);
    }

    if (fill.followUpDate && !followUpDate) {
      setFollowUpDate(fill.followUpDate);
      filled.push(`follow-up on ${shortDate(fill.followUpDate)}`);
    }
    if (fill.noOrderNextCallDate && !noOrderNextCallDate) {
      setNoOrderNextCallDate(fill.noOrderNextCallDate);
      filled.push(`call back on ${shortDate(fill.noOrderNextCallDate)}`);
    }
    if (fill.payDate && !payDate) {
      setPayDate(fill.payDate);
      filled.push(`payment on ${shortDate(fill.payDate)}`);
    }

    if (fill.orderLines?.length) {
      setAiProducts((prev) => [
        ...prev,
        ...fill.orderLines!.map((l) => ({
          id: l.productId,
          name: l.name,
          packSize: null,
          subtitle: null,
          millilitresPerCan: null,
          cansPerBox: 1,
        })),
      ]);
      setQuantities((q) => {
        const next = { ...q };
        for (const l of fill.orderLines!) {
          if (next[l.productId] === undefined) next[l.productId] = l.quantity ? String(l.quantity) : "";
        }
        return next;
      });
      filled.push(`${fill.orderLines.length} product${fill.orderLines.length === 1 ? "" : "s"}`);
    }

    if (fill.complaint) {
      if (fill.complaint.category && complaintCategories.some((c) => c.value === fill.complaint!.category)) {
        setCategory(fill.complaint.category);
      }
      if (fill.complaint.description && !complaintDescription.trim()) {
        setComplaintDescription(fill.complaint.description);
        filled.push("the complaint in their words");
      }
      if (fill.complaint.requestCn) setRequestCn(true);
    }

    if (fill.opportunity) {
      setAiOpportunity(true);
      setHasOpportunity(true);
      if (!oppProduct.trim()) setOppProduct(fill.opportunity.product);
      if (!oppQuantity.trim() && fill.opportunity.quantity) setOppQuantity(fill.opportunity.quantity);
      if (!oppValue.trim() && fill.opportunity.valueRupees) setOppValue(String(fill.opportunity.valueRupees));
      if (!oppDate && fill.opportunity.date) setOppDate(fill.opportunity.date);
      filled.push("the opportunity");
    }

    setErrors({});
    setAiFilled(filled);
  }

  if (!target) return null;

  const isLead = target.kind === "lead";

  /* Everything this call will say, read back on the Review step — one row per
     answer, each opening the step it came from. */
  const reviewRows: ReviewRow[] = [];
  {
    reviewRows.push({ step: "happened", label: "Notes", value: notes.trim() || "None" });
    const how = [TYPES.find((t) => t.key === type)?.label ?? "Not picked"];
    if (isInbound) {
      if (callerRole)
        how.push(
          (CALLER_ROLE_LABEL[callerRole] ?? callerRole) +
            (callerName.trim() ? ` (${callerName.trim()})` : ""),
        );
      if (callReason) how.push(CALL_REASON_LABEL[callReason] ?? callReason);
    }
    reviewRows.push({ step: "happened", label: "How", value: how.join(" · ") });
    if (!isOrderReceived) {
      const answered = outcomeFields.filter((f) => (outcomeDetail[f.key] ?? "").trim()).length;
      reviewRows.push({
        step: "outcome",
        label: "Outcome",
        value: outcome
          ? (OUTCOME_LABEL[outcome] ?? outcome) +
            (answered ? ` · ${answered} answer${answered === 1 ? "" : "s"}` : "")
          : "Not picked",
      });
    }
    if (needsCategory) {
      reviewRows.push({
        step: "outcome",
        label: "Complaint",
        value:
          (complaintCategories.find((c) => c.value === category)?.label ?? category) +
          (complaintDescription.trim() ? ` · ${complaintDescription.trim()}` : "") +
          (complaintImages.length ? ` · ${complaintImages.length} photo${complaintImages.length === 1 ? "" : "s"}` : "") +
          (requestCn ? " · credit note asked for" : ""),
      });
    }
    if (steps.includes("order")) {
      reviewRows.push({
        step: "order",
        label: "Order",
        value: (isOrderReceived ? `${shortDate(orderDate)} · ` : "") + orderSummary,
      });
    }
    if (steps.includes("next")) {
      const pickedLabels = chips.filter((c) => picked.includes(c.id)).map((c) => c.label);
      if (chips.length)
        reviewRows.push({ step: "next", label: "Quick notes", value: pickedLabels.join(" · ") || "None" });
      if (actionOptions.length)
        reviewRows.push({
          step: "next",
          label: "Next action",
          value: activeActions.length
            ? activeActions.map((a) => NEXT_ACTION_LABEL[a] ?? a).join(" · ") +
              (needsActionDate && nextActionDate ? ` · ${shortDate(nextActionDate)}` : "")
            : "None",
        });
      if (offersOpportunity)
        reviewRows.push({
          step: "next",
          label: "Opportunity",
          value:
            hasOpportunity === true
              ? [oppProduct.trim(), oppQuantity.trim(), parseRupees(oppValue) != null ? money(parseRupees(oppValue)) : "", oppDate ? shortDate(oppDate) : ""]
                  .filter(Boolean)
                  .join(" · ")
              : hasOpportunity === false
                ? "No"
                : "Not answered",
        });
    }
  }

  /*
   * WHY THIS CALL EXISTS — all of it.
   *
   * This used to be two separate pieces of furniture, and between them they
   * could only ever say one thing: a "Reminder" figure in the stat strip that
   * appeared when the TOP reason happened to be a reminder, and a single badge
   * pushed to the right naming that same top reason. A customer carrying a
   * promise and an order due showed the promise and nothing else.
   *
   * The strip was also the wrong place for it. Every other figure there is a
   * short value — a name, a rupee amount — and a reminder's label carries the
   * note somebody typed, so it was the one entry that had to `shrink` and
   * truncate. "Reminder 1 day overdue - 20 ..." is a sentence cut off exactly
   * where the useful half starts.
   *
   * So the reasons get their own full-width row under the strip, wrapping,
   * nothing cut short, drawn the way the queue list row has always drawn
   * them. A caller with no queue behind it — the record page, the payment
   * worklist — falls back to the single top reason and loses nothing.
   */
  const reasons =
    target.reasons?.length
      ? target.reasons
      : target.reasonKind
        ? [{ kind: target.reasonKind, label: target.reason ?? "" }]
        : [];

  return (
    <BodyPortal>
      <div
        onClick={onClose}
        role="dialog"
        aria-modal="true"
        aria-label={`Log interaction · ${target.name}`}
        className="animate-fade-in fixed inset-0 z-[70] flex items-center justify-center bg-[rgba(26,30,40,0.45)] p-6"
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex h-[760px] max-h-[calc(100vh-48px)] w-[1160px] max-w-[calc(100vw-48px)] flex-col overflow-hidden rounded-[6px] bg-surface shadow-[0_8px_24px_rgba(22,22,22,0.12)]"
        >
          {/* ------------------------------------------------------- header */}
          <div className="flex items-start gap-4 border-b border-divider px-6 py-4">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2.5">
                <span className="text-[22px] leading-7 font-semibold text-ink">
                  {target.name}
                </span>
                {isLead ? <Badge tone="brand">Lead</Badge> : null}
                {info?.birthdays?.length ? (
                  <Badge
                    tone="brand"
                    className="gap-1"
                    title={info.birthdays.map(birthdaySentence).join("\n")}
                  >
                    <Icon name="gift" size={12} />
                    {info.birthdays.length === 1
                      ? birthdaySentence(info.birthdays[0])
                      : `${info.birthdays.length} birthdays coming up`}
                  </Badge>
                ) : null}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted">
                <span>{target.contactPerson}</span>
                <span>·</span>
                <a
                  href={`tel:${target.phone}`}
                  className="font-medium text-ink no-underline"
                >
                  {phoneDisplay(target.phone)}
                </a>
                <button
                  title="Copy number"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(target.phone);
                      push("Number copied");
                    } catch {
                      push("The browser blocked the clipboard.", "error");
                    }
                  }}
                  className="inline-flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-[4px] border border-line text-muted hover:bg-canvas hover:text-body"
                >
                  <Icon name="copy" size={12} strokeWidth={1.8} />
                </button>
                <span>·</span>
                <span>{target.city}</span>
              </div>
            </div>
            <button
              onClick={onClose}
              title="Close"
              className="inline-flex h-7 w-7 flex-none cursor-pointer items-center justify-center rounded-[4px] text-muted hover:bg-canvas hover:text-body"
            >
              <Icon name="close" size={14} strokeWidth={1.8} />
            </button>
          </div>

          {/* What a telecaller needs before they speak.
              A row with dividers rather than a grid, because the figures are not
              all present: an empty "Open complaint - None" column takes space to
              say nothing, and reads as a thing to check when it is not. Each
              figure appears only when it has something to report. */}
          <div className="border-y border-divider bg-canvas px-6 py-2.5">
          <div className="flex items-center gap-5 overflow-hidden">
            {/* A lead and a customer are different conversations, so the strip
                carries different facts. Outstanding and target gap on a record
                that has never ordered would both read zero, which looks like a
                customer doing badly rather than one who has not started. */}
            {isLead ? (
              <>
                <Stat label="Lead owner">
                  {info?.lead?.ownerName ?? "Unassigned"}
                </Stat>
                <StatDivider />
                <Stat label="Added">
                  {info?.lead ? shortDate(info.lead.addedDate) : "-"}
                </Stat>
                <StatDivider />
                <Stat label="Source">{info?.lead?.source ?? "Not recorded"}</Stat>
              </>
            ) : (
              <>
                <Stat label="Account manager · sales">
                  {info?.accountManagers?.sales ??
                    target.ownerName ??
                    "Unassigned"}
                </Stat>
                <StatDivider />
                {/* Unassigned back office is worth flagging: dispatch and billing
                    questions on this call have nobody to go to. */}
                <Stat
                  label="Account manager · back office"
                  tone={
                    info && !info.accountManagers?.backOffice ? "warn" : undefined
                  }
                >
                  {info?.accountManagers?.backOffice ?? "Unassigned"}
                </Stat>
                <StatDivider />
                <Stat
                  label="Outstanding"
                  tone={target.outstanding > 0 ? "danger" : undefined}
                >
                  {money(target.outstanding)}
                </Stat>
                <StatDivider />
                <Stat label="Target gap">{money(target.targetGap)}</Stat>
              </>
            )}
            {target.openComplaint ? (
              <>
                <StatDivider />
                {/* Clickable: the complaint is the thing to raise first, so it
                    jumps to it rather than only announcing that it exists. */}
                <button
                  onClick={() => setTab("information")}
                  title={target.openComplaint}
                  className="shrink-0 cursor-pointer border-none bg-transparent p-0 text-sm font-medium whitespace-nowrap text-danger"
                >
                  Open complaint
                </button>
              </>
            ) : null}
            <span className="flex-1" />
          </div>
            <DispatchFields facts={info?.dispatch} loading={loading} />
          </div>

          {/* Every reason this customer is in front of you, in the queue's own
              words, strongest first — and NOTHING cut short. A reason a
              telecaller cannot finish reading is a call that gets made about
              half of what it was for. */}
          {reasons.length ? (
            <div className="flex items-start gap-3 border-b border-divider px-6 py-2.5">
              <span className="mt-[5px] shrink-0 text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                {/* Counted, because "why am I calling" and "is that all of it"
                    are two questions and the second one is the one that was
                    going unanswered. */}
                {reasons.length === 1 ? "Reason" : `Reasons · ${reasons.length}`}
              </span>
              <div className="flex min-w-0 flex-1 flex-wrap items-start gap-1.5">
                {reasons.map((r, i) => (
                  <Badge
                    // Two overdue reminders are two reasons of the same kind,
                    // each naming its own note, so the kind alone is not a key.
                    key={`${r.kind}:${i}`}
                    tone={REASON_TONE[r.kind] ?? "neutral"}
                    // WRAPS. A Badge is `h-5` and `whitespace-nowrap` by
                    // default, which is right for a table row and wrong here:
                    // the label carries whatever note somebody typed, and this
                    // is the one place it has to be read in full.
                    className="h-auto max-w-full items-start py-[3px] text-[12px] leading-[1.45] whitespace-normal"
                  >
                    <span className="font-semibold">
                      {REASON_BADGE[r.kind] ?? r.kind}
                    </span>
                    {/* The kind is the heading and the label is the detail; on
                        most kinds the label restates the heading, so it is only
                        drawn where it adds something. */}
                    {r.label && r.label !== REASON_BADGE[r.kind] ? (
                      <span className="font-normal opacity-90"> · {r.label}</span>
                    ) : null}
                  </Badge>
                ))}
              </div>
            </div>
          ) : null}

          {/*
           * This customer is ALREADY in the state the post-save dialog's hold
           * action exists for — a pending reminder standing behind an earlier
           * reason — read live rather than waiting for a new call to surface
           * it. The same offer, the same action, just a second place it can
           * be taken from: a telecaller opening this record has not yet
           * logged anything and should not have to, just to resolve it.
           */}
          {info?.pendingHold ? (
            <PendingHoldBanner hold={info.pendingHold} />
          ) : null}

          {/* --------------------------------------- information | the form */}
          {queueComplete ? (
            // The last row has been worked. The design ends the run here rather
            // than dropping the telecaller back onto an empty list.
            <div className="flex flex-1 items-center justify-center p-6">
              <div className="max-w-[420px] text-center">
                <div className="text-[22px] leading-7 font-semibold text-ink">
                  Queue complete
                </div>
                <p className="mt-1.5 text-[15px] text-muted">
                  {queueTotal
                    ? `${queueTotal} of ${queueTotal} customers worked today.`
                    : "Every customer due today has been worked."}
                </p>
                <div className="mt-4 flex justify-center gap-2">
                  <Button variant="secondary" onClick={onClose}>
                    Close
                  </Button>
                  <a
                    href="/crm/payments"
                    className="inline-flex h-9 items-center rounded-[4px] border border-brand bg-brand px-4 text-sm font-medium text-white no-underline hover:bg-brand-hover hover:no-underline"
                  >
                    Go to payment follow-up ▸
                  </a>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* ---------------------------------------------------- the tabs */}
              <div className="flex items-center gap-1 border-b border-divider px-6">
                {[
                  { key: "information" as const, label: "Information" },
                  { key: "log" as const, label: "Call log" },
                  { key: "script" as const, label: "Script" },
                ].map((t) => (
                  <button
                    key={t.key}
                    onClick={() => setTab(t.key)}
                    className={cx(
                      "cursor-pointer border-b-2 px-3 py-2.5 text-sm",
                      tab === t.key
                        ? "border-brand font-medium text-ink"
                        : "border-transparent text-muted hover:text-body",
                    )}
                  >
                    {t.label}
                    {/* The dot marks the tab still holding unfinished work. */}
                    {t.key === "log" && chosen && !saved ? (
                      <span className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-brand align-middle" />
                    ) : null}
                  </button>
                ))}
              </div>

              <div className="min-h-0 flex-1">
                <div
                  className={cx(
                    // No padding here — the Information sections are full-bleed and
                    // separated by rules, so they carry their own.
                    "h-full min-h-0 overflow-y-auto",
                    tab === "information" ? "block" : "hidden",
                  )}
                >
                  {loading ? (
                    // Only this pane waits — the tabs and the form stay put, so
                    // stepping to the next customer does not blank the modal.
                    <div className="p-6">
                      {[0, 1, 2, 3, 4, 5].map((i) => (
                        <div
                          key={i}
                          className="mb-3 flex items-center gap-3 last:mb-0"
                        >
                          <span className="block h-2.5 w-[180px] rounded-[2px] bg-divider" />
                          <span className="block h-2.5 w-[120px] rounded-[2px] bg-divider" />
                          <span className="flex-1" />
                          <span className="block h-2.5 w-[90px] rounded-[2px] bg-divider" />
                        </div>
                      ))}
                    </div>
                  ) : info ? (
                    <>
                      {info.lead ? (
                        <div className="border-b border-divider px-6 py-4">
                          <p className="rounded-[4px] border border-brand-softer bg-brand-soft px-3.5 py-3 text-sm leading-[21px] text-ink">
                            This is a lead - nobody here has ordered yet. There is
                            no buying cycle, outstanding or monthly target to work
                            from, so the call is about finding out what they use
                            and what it would take to win the first order.
                            {info.lead.source
                              ? ` Came in through ${info.lead.source}.`
                              : ""}
                          </p>
                        </div>
                      ) : null}

                      {/* Three columns, not four: the design folds the next expected
                    order into the purchase cycle as its sub-line, because the
                    cycle is what predicts the date and reading them apart makes
                    the reader do the arithmetic. */}
                      {info.purchase && info.monthly ? (
                        <>
                          <InfoSection label="Purchase summary">
                            <Figure
                              label="Last order"
                              value={
                                info.purchase.lastOrderDate
                                  ? shortDate(info.purchase.lastOrderDate)
                                  : "Never"
                              }
                              sub={
                                info.purchase.lastOrderDaysAgo === null
                                  ? "No order recorded"
                                  : daysAgoLabel(info.purchase.lastOrderDaysAgo)
                              }
                            />
                            <Figure
                              label="Purchase cycle"
                              value={info.purchase.thirdParty ? "—" : `${info.purchase.cycleDays} days`}
                              sub={
                                info.purchase.thirdParty
                                  ? "Not tracked for third-party shops"
                                  : info.purchase.nextOrderDate
                                  ? `Next order: ${shortDate(info.purchase.nextOrderDate)} · ${predictabilityText(info.purchase.predictability, info.purchase.variationPct)}`
                                  : info.purchase.cycleIsDefault
                                    ? "Default - too little history"
                                    : "No order to count from"
                              }
                              subTone="brand"
                            />
                            <Figure
                              label="Last call"
                              value={
                                info.purchase.lastCallDate
                                  ? shortDate(info.purchase.lastCallDate)
                                  : "Never"
                              }
                              sub={
                                info.purchase.lastCallDaysAgo === null
                                  ? "Never spoken to"
                                  : daysAgoLabel(info.purchase.lastCallDaysAgo)
                              }
                            />
                          </InfoSection>

                          <InfoSection label="Monthly performance">
                            {/* The percentage leads and the rupees explain it. A target of
                      ₹2,47,079 tells you nothing on its own; 0% does. */}
                            <Figure
                              label="Monthly target"
                              value={`${info.monthly.achievementPercent}%`}
                              sub={`${money(info.monthly.achieved)} achieved`}
                            />
                            <Figure
                              label="Target gap this month"
                              value={money(info.monthly.gap)}
                              sub={`${info.monthly.workingDaysRemaining} working days left`}
                            />
                            {/* Boxed, and tinted when behind — this is the one figure on
                      the tab that says do something differently today. */}
                            <div
                              className={cx(
                                "rounded-[4px] border px-2.5 py-2",
                                info.monthly.shortfallPerDay > 0
                                  ? "border-danger-soft bg-danger-soft"
                                  : "border-line bg-canvas",
                              )}
                            >
                              <span className="block text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                                Run rate
                              </span>
                              <span
                                className={cx(
                                  "mt-0.5 block text-lg leading-6 font-semibold",
                                  info.monthly.shortfallPerDay > 0
                                    ? "text-warn-ink"
                                    : "text-ink",
                                )}
                              >
                                {info.monthly.shortfallPerDay > 0
                                  ? `Short by ${money(info.monthly.shortfallPerDay)}/day`
                                  : "On track"}
                              </span>
                              <span className="block text-[13px] text-body">
                                Need {money(info.monthly.requiredPerDay)}/day
                              </span>
                            </div>
                          </InfoSection>
                        </>
                      ) : null}

                      {/* No heading in the design — two figures that need no naming as
                    a group, and a heading would only add a line. */}
                      <InfoSection>
                        <Figure
                          label="Outstanding"
                          value={money(info.outstanding)}
                          tone={info.outstanding > 0 ? "danger" : undefined}
                        />
                        <Figure
                          label="Credit days"
                          value={`${info.creditDays} days`}
                        />
                      </InfoSection>

                      <InfoSection label="Last 3 calls" plain>
                        {info.recentCalls.length ? (
                          info.recentCalls.map((c) => (
                            <div
                              key={c.id}
                              className="flex gap-3 border-t border-canvas py-2 first:border-0"
                            >
                              <span className="w-[58px] flex-none text-[13px] font-medium text-ink">
                                {shortDate(calendarDate(new Date(c.at)))}
                              </span>
                              <span className="min-w-0 flex-1">
                                <Badge tone={outcomeTone(c.outcome)}>
                                  {c.outcome
                                    ? (OUTCOME_LABEL[c.outcome] ?? c.outcome)
                                    : "Logged"}
                                </Badge>
                                {c.notes ? (
                                  <span
                                    title={c.notes}
                                    className="mt-[3px] block truncate text-[13px] text-muted"
                                  >
                                    {c.notes}
                                  </span>
                                ) : null}
                              </span>
                            </div>
                          ))
                        ) : (
                          <p className="py-4 text-sm text-muted">
                            No calls logged against this customer yet. The first
                            one you save appears here.
                          </p>
                        )}
                      </InfoSection>

                      <div className="px-6 py-4">
                        <div className="mb-2 flex items-center gap-2">
                          <span className="text-xs font-medium tracking-[0.04em] text-muted uppercase">
                            Order status
                          </span>
                          {/* The design's chip says "From ERP · read-only". Ours says
                        where the rows actually came from, because the ERP is not
                        connected and a chip claiming otherwise would be a lie
                        about the freshness of the numbers underneath it. */}
                          <span className="inline-flex h-5 items-center rounded-[4px] border border-line bg-canvas px-1.5 text-[11px] font-medium text-muted">
                            {info.productHistorySource === "external"
                              ? "From ERP · read-only"
                              : "From CRM orders · ERP not connected"}
                          </span>
                        </div>
                        {info.productHistory.length ? (
                          <div className="overflow-hidden rounded-[4px] border border-line">
                            {info.productHistory.map((p) => (
                              <div
                                key={p.productName}
                                className="flex items-center gap-3 border-b border-divider px-3 py-2 last:border-0"
                              >
                                <span
                                  className="min-w-0 flex-1 truncate text-sm text-ink"
                                  title={p.productName}
                                >
                                  {p.productName}
                                </span>
                                <span className="flex-none text-[13px] text-muted">
                                  {p.lastPurchaseDate
                                    ? shortDate(p.lastPurchaseDate)
                                    : "-"}
                                </span>
                                <span className="w-[78px] flex-none text-right text-[13px] font-medium text-ink">
                                  {p.totalOrderCount}
                                  {p.totalOrderCount === 1 ? " order" : " orders"}
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="rounded-[4px] border border-line px-3 py-5 text-center text-sm text-muted">
                            No order history for this customer yet. It appears
                            once an order is captured against them.
                          </p>
                        )}
                      </div>
                    </>
                  ) : (
                    <p className="p-6 text-[13px] text-muted">
                      Nothing recorded against this customer yet.
                    </p>
                  )}
                </div>

                <div
                  className={cx(
                    "h-full min-h-0 overflow-y-auto p-5",
                    tab === "script" ? "block" : "hidden",
                  )}
                >
                  {scripts.length ? (
                    <div className="-mx-5 -mt-5 mb-4 border-b border-divider px-5 py-3.5">
                      <div className="flex flex-wrap gap-1.5">
                        {scripts.map((x) => (
                          <button
                            key={x.id}
                            onClick={() => setScriptId(x.id)}
                            className={cx(
                              "cursor-pointer rounded-full border px-2.5 py-1 text-[13px]",
                              script?.id === x.id
                                ? "border-brand bg-brand-soft font-medium text-[#5223E0]"
                                : "border-line bg-surface text-body hover:border-brand",
                            )}
                          >
                            {x.title}
                          </button>
                        ))}
                      </div>
                      {script?.guidance ? (
                        <p className="mt-2 text-[13px] text-muted">
                          {script.guidance.split(/\n+/)[0]}
                        </p>
                      ) : null}
                      {scriptMissing ? (
                        <div className="mt-2.5 rounded-[4px] border border-warn-line bg-warn-soft px-2.5 py-2 text-[13px] text-warn-ink">
                          Nothing is written for{" "}
                          {OUTCOME_LABEL[outcome!] ?? "this outcome"} yet - this
                          is the closest script we have.
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {script ? (
                    <div className="max-w-[420px]">
                      {scriptBlocks(script, scriptFill).map((b, bi) => (
                        <div key={bi} className="mb-4">
                          <span className="mb-1.5 block text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                            {b.label}
                          </span>
                          {b.parsed.map((line, li) => (
                            <div
                              key={li}
                              className="mb-1.5 text-base leading-7 text-ink"
                              style={{ textWrap: "pretty" }}
                            >
                              {line.map((part, pi) => (
                                <span
                                  key={pi}
                                  title={
                                    part.placeholder && !part.resolved
                                      ? "MahekOne does not know this one — say it in your own words"
                                      : undefined
                                  }
                                  className={
                                    !part.placeholder
                                      ? undefined
                                      : part.resolved
                                        ? "rounded-[3px] bg-brand-soft px-1 font-medium text-[#5223E0]"
                                        : "rounded-[3px] border border-dashed border-line px-1 font-medium text-muted"
                                  }
                                >
                                  {part.text}
                                </span>
                              ))}
                            </div>
                          ))}
                        </div>
                      ))}
                      <a
                        href="/crm/help"
                        className="text-sm font-medium text-brand"
                      >
                        More scripts and procedures →
                      </a>
                    </div>
                  ) : (
                    <div className="px-6 py-10 text-center">
                      <p className="text-[15px] text-muted">
                        No script has been written for this situation yet.
                      </p>
                      <a
                        href="/crm/help"
                        className="mt-3.5 inline-flex h-8.5 items-center rounded-[4px] border border-line-strong bg-surface px-3.5 text-sm font-medium text-body no-underline hover:bg-canvas hover:no-underline"
                      >
                        Open the Help Center
                      </a>
                    </div>
                  )}
                </div>

                <div
                  id="call-log-scroll"
                  className={cx(
                    "h-full min-h-0 overflow-y-auto px-6 py-5",
                    tab === "log" ? "block" : "hidden",
                  )}
                >
                  <div className="mx-auto max-w-[720px]">
{/* THE FORM IS STEPS. Each step is drawn hidden rather than
                        unmounted while another is open, so the assistant, the
                        searches and the pickers keep what they hold as the
                        telecaller moves back and forth. */}
                    {saved ? (
                      <div className="rounded-[6px] border border-line bg-surface p-5 text-center">
                        <div className="text-lg font-semibold text-ink">
                          Log saved
                        </div>
                        <div className="mt-1 text-sm text-muted">{saved}</div>
                        <div className="mt-4 flex flex-wrap justify-center gap-2">
                          {hasNext ? (
                            <Button
                              variant="primary"
                              onClick={() => onSaved?.(true)}
                            >
                              Next customer
                            </Button>
                          ) : null}
                          <Button variant="secondary" onClick={reset}>
                            Log another interaction
                          </Button>
                          <Button variant="secondary" onClick={onClose}>
                            Close
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <StepRail
                          steps={steps}
                          step={step}
                          onPick={goToStep}
                        />

                        {/* ============================== 1 · what happened */}
                        <div data-call-step="happened" className={step === "happened" ? "block" : "hidden"}>
                    {/* Not on "Add another order": the assistant proposes call
                        types and outcomes, and this form has only one. */}
                    {!saved && target && !addFromOrderId ? (
                      <CallAssistant
                        key={target.customerId}
                        customerId={target.customerId}
                        customerName={target.name}
                        customerPhone={target.phone}
                        interactionType={type}
                        notes={notes}
                        onNotes={setNotes}
                        onApply={applyAssistant}
                        onEnabled={setAssistantOn}
                        complaintCategories={complaintCategories}
                        maxComplaintImages={maxComplaintImages}
                      />
                    ) : null}
                    {/* THE CALL'S ONE NOTES BOX. It used to appear twice — a
                        textarea in the assistant card and this field at the foot
                        of the form — over the same `notes` state, and the foot
                        one only existed once an outcome was picked. Here it is
                        under the assistant from the first screen: speak, read the
                        note it wrote, correct it, or just type. "Read what I
                        typed" reads this box. */}
                    {!saved ? (
                      <div className="mb-4">
                        <Field
                          label="Notes"
                          hint="Speak above or type here. Quick notes add to this - you can still edit or type your own."
                          error={errors.notes ?? null}
                        >
                          <VoiceTextarea
                            value={notes}
                            onChange={(e) => setNotes(e.target.value)}
                            onDictate={setNotes}
                            hideMic={!micOnNotes}
                            className="h-24"
                            placeholder="What was said, in your own words — or type it: “Payment 50 hazar after 15 days, also wants a sample of PU sealer”"
                          />
                        </Field>
                        <div id="call-log-form-start" />
                      </div>
                    ) : null}
                          {aiFilled.length ? (
                            <p className="mb-3.5 rounded-[4px] border border-brand-softer bg-brand-soft px-3 py-2 text-[13px] text-body">
                              <span className="font-medium text-ink">Filled from what you said: </span>
                              {aiFilled.join(" · ")}.{" "}
                              {aiPending
                                ? "It could not tell who rang whom — pick one below and the rest goes in."
                                : "Check each step before you save."}
                            </p>
                          ) : null}
                          <Field
                            label="How did this happen?"
                            required
                            group
                            error={errors.type ?? null}
                          >
                            <div className="grid grid-cols-3 gap-2">
                              {TYPES.map((t) => (
                                <button
                                  key={t.key}
                                  type="button"
                                  aria-pressed={type === t.key}
                                  disabled={Boolean(addFromOrderId) && t.key !== "order_received"}
                                  title={
                                    addFromOrderId && t.key !== "order_received"
                                      ? "Adding another order — this one is an Order Received"
                                      : undefined
                                  }
                                  onClick={() => {
                                    if (type === t.key) return;
                                    /* An outcome the new direction does not
                                       offer goes with the old one. */
                                    if (
                                      outcome &&
                                      t.key !== "order_received" &&
                                      !OUTCOMES[t.key].includes(outcome as never)
                                    ) {
                                      pickOutcome(null);
                                    }
                                    setType(t.key);
                                    clearError("type");
                                    /* The direction was the one thing the
                                       assistant was waiting for; now the rest
                                       can go in. */
                                    if (aiPending && t.key !== "order_received") {
                                      applyAssistant({ ...aiPending, direction: t.key });
                                    }
                                  }}
                                  className={cx(
                                    "flex cursor-pointer items-center gap-3 rounded-[4px] border px-3 py-2.5 text-left disabled:cursor-not-allowed disabled:opacity-50",
                                    type === t.key
                                      ? "border-brand bg-brand-soft"
                                      : "border-line bg-surface hover:border-brand",
                                  )}
                                >
                                  <span className="flex h-8 w-8 flex-none items-center justify-center rounded-[4px] bg-brand-soft text-[#5223E0]">
                                    <Icon name={t.icon} size={18} />
                                  </span>
                                  <span>
                                    <span className="block text-sm font-medium text-ink">
                                      {t.label}
                                    </span>
                                    <span className="block text-[13px] text-muted">
                                      {t.sub}
                                    </span>
                                  </span>
                                </button>
                              ))}
                            </div>
                          </Field>
                          {type ? (
                            <>
                        {script ? (
                          <div className="mb-3 rounded-[4px] border border-line bg-canvas px-3 py-2">
                            <div className="flex items-baseline gap-2">
                              <button
                                onClick={() => setStripOpen((o) => !o)}
                                className="flex cursor-pointer items-center gap-1.5"
                              >
                                <Icon
                                  name="chevron"
                                  size={12}
                                  className={cx(
                                    "text-muted transition-transform",
                                    stripOpen && "rotate-90",
                                  )}
                                />
                                <span className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                                  {script.title}
                                </span>
                              </button>
                              <span className="flex-1" />
                              <button
                                onClick={() => setTab("script")}
                                className="cursor-pointer text-[13px] text-brand"
                              >
                                Read full script →
                              </button>
                            </div>
                            {stripOpen ? (
                              <div className="mt-1.5">
                                {scriptBlocks(script, scriptFill)
                                  .slice(0, 1)
                                  .map((b, bi) => (
                                    <div key={bi}>
                                      {b.parsed.map((line, li) => (
                                        <div
                                          key={li}
                                          className="text-[13px] leading-5 text-body"
                                        >
                                          {line.map((part, pi) => (
                                            <span
                                              key={pi}
                                              className={
                                                !part.placeholder
                                                  ? undefined
                                                  : part.resolved
                                                    ? "font-medium text-[#5223E0]"
                                                    : "font-medium text-muted"
                                              }
                                            >
                                              {part.text}
                                            </span>
                                          ))}
                                        </div>
                                      ))}
                                    </div>
                                  ))}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                            </>
                          ) : null}
                        {/* ------------------------------------ who rang
                            Asked FIRST, and only inbound. A price question from
                            the owner and the same question from a store boy are
                            different calls, and only one is worth a salesman's
                            morning. There is no contact master to read this from
                            — `contact_person` is one field holding whoever last
                            answered — so it is asked, and the name box beside it
                            is what a contact master gets built out of. */}
                        {isInbound ? (
                          <>
                            <div className="text-[15px] font-semibold text-ink">
                              Who called?
                            </div>
                            <div className="mt-2.5 flex flex-wrap gap-1.5">
                              {CALLER_ROLES.map((r) => (
                                <button
                                  key={r.code}
                                  onClick={() => {
                                    setCallerRole(r.code);
                                    clearError("callerRole");
                                  }}
                                  aria-pressed={callerRole === r.code}
                                  className={cx(
                                    "h-8 cursor-pointer rounded-[4px] border px-2.5 text-[13px]",
                                    callerRole === r.code
                                      ? "border-brand bg-brand-soft font-medium text-brand-hover"
                                      : "border-line bg-surface text-body hover:border-brand",
                                  )}
                                >
                                  {r.label}
                                </button>
                              ))}
                            </div>
                            {/* Optional, deliberately. A telecaller who did not
                                catch the name must still be able to save the
                                call — the role is the part that changes what the
                                call is worth. */}
                            <div className="mt-2">
                              <Input
                                value={callerName}
                                onChange={(e) => setCallerName(e.target.value)}
                                placeholder="Their name, if you caught it"
                              />
                            </div>
                            {target.contactPerson ? (
                              <p className="mt-1 text-[11px] text-muted">
                                On record for this account: {target.contactPerson}
                              </p>
                            ) : null}
                            {/* SUGGESTED, never filled in on their behalf. A phone
                                number cannot say who is holding the handset, and
                                the role is the one answer that changes what the
                                call is worth — so these are one-tap chips drawn
                                from this account's own earlier calls and its
                                listed contact, and the manual boxes above stay
                                exactly as they were. */}
                            <CallerSuggestions
                              customerId={target.customerId}
                              onPick={(s) => {
                                if (s.role) setCallerRole(s.role);
                                if (s.name) setCallerName(s.name);
                              }}
                            />

                            {/* ------------------------------ why they rang
                                THE MAIN CLASSIFICATION. What the customer wanted
                                when they picked up the phone — which is not what
                                the call ended as, and was not being recorded at
                                all. */}
                            <div className="mt-5 text-[15px] font-semibold text-ink">
                              Why did they call?
                            </div>
                            <div className="mt-2.5 grid grid-cols-2 gap-1.5">
                              {CALL_REASONS.map((r) => (
                                <button
                                  key={r.code}
                                  onClick={() => {
                                    /* A COMPLAINT REASON GOES STRAIGHT TO THE
                                       COMPLAINT FORM. The form is the Complaint
                                       OUTCOME's, and asking somebody who rang to
                                       complain to also pick an outcome before
                                       they could reach it was the gap. The
                                       outcome is pre-set, not removed: the
                                       existing pipeline (SLA, credit note,
                                       routing, history) is still exactly what
                                       runs, and "back" still lets them choose a
                                       different ending. Moving off Complaint
                                       takes a pre-set outcome with it.

                                       It goes through `pickOutcome`, the one
                                       place an outcome is set, and BEFORE the
                                       clears below — `pickOutcome` reconciles
                                       against the next actions as this render
                                       saw them, so the clear that follows has to
                                       be the last word. */
                                    const presetOutcome =
                                      r.code === "complaint"
                                        ? "complaint"
                                        : callReason === "complaint" && outcome === "complaint"
                                          ? null
                                          : outcome;
                                    if (presetOutcome !== outcome) pickOutcome(presetOutcome);
                                    setCallReason(r.code);
                                    clearError("callReason");
                                    /* Changing the reason changes the questions,
                                       so the old answers go with it — carrying a
                                       price enquiry's packaging onto a delivery
                                       chase would store an answer to a question
                                       this call never asked. */
                                    setReasonDetail({});
                                    setNextActions([]);
                                    setNextActionDate("");
                                  }}
                                  aria-pressed={callReason === r.code}
                                  className={cx(
                                    "cursor-pointer rounded-[4px] border px-2.5 py-2 text-left text-[13px]",
                                    callReason === r.code
                                      ? "border-brand bg-brand-soft font-medium text-brand-hover"
                                      : "border-line bg-surface text-body hover:border-brand",
                                  )}
                                >
                                  {r.label}
                                </button>
                              ))}
                            </div>
                          </>
                        ) : null}
                          {isInbound && (errors.callerRole || errors.callReason) ? (
                            <p className="mt-1.5 text-[13px] text-danger">
                              {errors.callerRole ?? errors.callReason}
                            </p>
                          ) : null}
                          {isInbound ? <div className="mt-4" /> : null}
                        {/* --------------------------------- the ledger, read back
                            Not a figure the telecaller has to go and find: the
                            outstanding total and the open bills are already on
                            this panel, fetched for the script's placeholders, and
                            a money conversation held without them on screen is one
                            where we ask the customer what they owe. */}
                        {isInbound && showsLedger(callReason) ? (
                          <div className="mb-3.5 rounded-[4px] border border-line bg-canvas p-3">
                            <div className="flex items-baseline justify-between gap-3">
                              <span className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                                What they owe
                              </span>
                              <span
                                className={cx(
                                  "text-[15px] font-semibold",
                                  target.outstanding > 0 ? "text-danger" : "text-ink",
                                )}
                              >
                                {money(target.outstanding)}
                              </span>
                            </div>
                            {openBills.length ? (
                              <div className="mt-2 flex flex-col gap-1">
                                {openBills.slice(0, 5).map((b) => {
                                  const late = Boolean(b.dueDate && b.dueDate < todayIso);
                                  return (
                                    <div
                                      key={b.billNo}
                                      className="flex items-baseline justify-between gap-3 text-[13px]"
                                    >
                                      <span className="min-w-0 truncate text-body">
                                        {b.billNo}
                                        <span
                                          className={cx(
                                            "ml-1.5",
                                            late ? "text-danger" : "text-muted",
                                          )}
                                        >
                                          {b.dueDate
                                            ? late
                                              ? `overdue since ${shortDate(b.dueDate)}`
                                              : `due ${shortDate(b.dueDate)}`
                                            : "no due date"}
                                        </span>
                                      </span>
                                      <span className="flex-none font-medium text-ink">
                                        {money(b.balance)}
                                      </span>
                                    </div>
                                  );
                                })}
                                {openBills.length > 5 ? (
                                  <span className="text-[11px] text-muted">
                                    and {openBills.length - 5} more — the full list is
                                    on their account.
                                  </span>
                                ) : null}
                              </div>
                            ) : (
                              <p className="mt-1.5 text-[13px] text-muted">
                                No open bills on this account.
                              </p>
                            )}
                          </div>
                        ) : null}
                        {/* ------------------------- what the reason asks for
                            Rendered from `reasonFieldsFor`, which is also what
                            the server validates against — one list, so a box that
                            is mandatory on the screen is mandatory in the rule. */}
                        {/* ------------------- the ERP, read-only, for these two
                            What the ERP already knows about where their goods are
                            and whether it is in stock, put on the screen. Read
                            only and never required: it fills one hidden field
                            each, and the SERVER re-reads the figures at save. */}
                        {isInbound && callReason === "delivery_transport" ? (
                          <DeliveryOrders
                            customerId={target.customerId}
                            selected={reasonDetail.erpOrderNo ?? ""}
                            onPick={(o) =>
                              setReasonDetail((d) => {
                                const next = { ...d };
                                if (!o) {
                                  delete next.erpOrderNo;
                                  return next;
                                }
                                next.erpOrderNo = String(o.orderNo);
                                /* The visible box is theirs to word, but an empty
                                   one is filled with what was tapped. */
                                if (!(next.orderRef ?? "").trim()) {
                                  next.orderRef = o.billNo
                                    ? `Order ${o.orderNo} / bill ${o.billNo}`
                                    : `Order ${o.orderNo}`;
                                }
                                return next;
                              })
                            }
                          />
                        ) : null}
                        {isInbound && callReason === "stock_availability" ? (
                          <StockCheck
                            customerId={target.customerId}
                            fallbackProducts={products.map((p) => ({ id: p.id, name: p.name }))}
                            requiredQuantity={reasonDetail.requiredQuantity ?? ""}
                            skuId={reasonDetail.skuId ?? ""}
                            onPick={(p) =>
                              setReasonDetail((d) => {
                                const next = { ...d };
                                if (!p) {
                                  delete next.skuId;
                                  return next;
                                }
                                next.skuId = p.id;
                                if (!(next.product ?? "").trim()) next.product = p.name;
                                return next;
                              })
                            }
                          />
                        ) : null}
                        {visibleReasonFields(reasonFields).length ? (
                          <AnswerBlock
                            heading={CALL_REASON_LABEL[callReason]}
                            fields={visibleReasonFields(reasonFields)}
                            answers={reasonDetail}
                            onChange={(k, v) =>
                              setReasonDetail((d) => ({ ...d, [k]: v }))
                            }
                            errors={errors}
                            errorPrefix="reasonDetail"
                            name="reason"
                          />
                        ) : null}
                        {/* WHERE NOTHING BACKS IT, SAY SO.
                            There is no quotation record and no stock system, and
                            a screen that implied otherwise would have somebody
                            telling a customer stock is confirmed on the strength
                            of a dropdown. Naming the gap is what turns it into
                            something somebody can fix. */}
                        {unbacked ? (
                          <p className="mb-3.5 rounded-[4px] border border-warn-line bg-warn-soft px-3 py-2 text-[13px] text-warn-ink">
                            {unbacked}
                          </p>
                        ) : null}
                        </div>

                        {/* ==================================== 2 · outcome */}
                        <div data-call-step="outcome" className={step === "outcome" ? "block" : "hidden"}>
                          {type && !isOrderReceived ? (
                            <Field
                              label="What was the outcome?"
                              required
                              group
                              error={errors.outcome ?? null}
                            >
                              {/* A grid of three: nine outcomes read in one
                                  look rather than scrolled past one per line. */}
                              <div className="grid grid-cols-3 gap-2">
                                {OUTCOMES[
                                  type as Exclude<InteractionType, "order_received">
                                ].map((o) => (
                                  <button
                                    key={o}
                                    type="button"
                                    aria-pressed={outcome === o}
                                    onClick={() => {
                                      pickOutcome(o);
                                      clearError("outcome");
                                    }}
                                    className={cx(
                                      "cursor-pointer rounded-[4px] border px-3 py-2.5 text-left text-sm font-medium",
                                      outcome === o
                                        ? "border-brand bg-brand-soft text-[#5223E0]"
                                        : "border-line bg-surface text-ink hover:border-brand",
                                    )}
                                  >
                                    {OUTCOME_LABEL[o]}
                                  </button>
                                ))}
                              </div>
                            </Field>
                          ) : null}
                        {/* ------------------------- what the OUTCOME asks for
                            The same renderer, because they are the same kind of
                            question — a coded answer with one value — and two
                            copies of a form renderer is two sets of bugs and one
                            of them always renders `required` differently. */}
                        {outcomeFields.length ? (
                          <AnswerBlock
                            /* The outcome grid above already says which one
                               was picked; a heading would say it twice. */
                            heading=""
                            fields={outcomeFields}
                            answers={outcomeDetail}
                            onChange={(k, v) =>
                              setOutcomeDetail((d) => ({ ...d, [k]: v }))
                            }
                            required={(f) => outcomeFieldRequired(f, outcomeDetail)}
                            errors={errors}
                            errorPrefix="outcomeDetail"
                            name="outcome"
                            /* THE ONE ANSWER ON THIS FORM THAT SILENCES THE
                               CUSTOMER FOR GOOD. `do_not_contact` outranks every
                               reason the queue can produce, including a reminder,
                               so it is said in words before it is saved rather
                               than discovered later by somebody wondering why an
                               account went quiet. */
                            warnOn={{
                              key: "futureOpportunity",
                              value: "never",
                              text: "This marks the customer do-not-contact. No call and no reminder message will go to them again until somebody lifts it on their record.",
                            }}
                          />
                        ) : null}
                        {/* WHICH ATTEMPT THIS IS, read off the queue's own ladder
                            rather than counted here. Nobody spoke to anybody, so
                            this and the reason above it are the whole form — a
                            telecaller working down a list of forty fills a long
                            one in at speed and stops reading it. */}
                        {outcome === "no_answer" && attemptLabel ? (
                          <p className="mb-3.5 rounded-[4px] border border-line bg-canvas px-3 py-2 text-[13px] text-body">
                            {attemptLabel}
                          </p>
                        ) : null}
                        {needsCategory ? (
                          <Field
                            label="Complaint category"
                            error={errors.complaintCategory ?? null}
                          >
                            <Select
                              value={category}
                              onChange={(e) => setCategory(e.target.value)}
                            >
                              {complaintCategories.map((c) => (
                                <option key={c.value} value={c.value}>
                                  {c.label}
                                </option>
                              ))}
                            </Select>
                          </Field>
                        ) : null}

                        {needsCategory ? (
                          <>
                            <Field
                              label="Complaint description"
                              error={errors.complaintDescription ?? null}
                            >
                              <VoiceTextarea
                                value={complaintDescription}
                                onChange={(e) => {
                                  setComplaintDescription(e.target.value);
                                }}
                                onDictate={setComplaintDescription}
                                className="h-20"
                                placeholder="Describe the complaint in detail."
                              />
                            </Field>

                            <ImagePicker
                              files={complaintImages}
                              onChange={setComplaintImages}
                              max={maxComplaintImages}
                            />

                            <Field
                              label="Request CN"
                              hint={
                                requestCn
                                  ? "Accounts take it from here - they pick up the bill and the amount."
                                  : undefined
                              }
                            >
                              <div className="flex items-center gap-4">
                                <Radio
                                  name="callRequestCn"
                                  label="No"
                                  checked={!requestCn}
                                  onChange={() => setRequestCn(false)}
                                />
                                <Radio
                                  name="callRequestCn"
                                  label="Yes"
                                  checked={requestCn}
                                  onChange={() => setRequestCn(true)}
                                />
                              </div>
                            </Field>
                          </>
                        ) : null}
                        </div>

                        {/* ====================================== 3 · order */}
                        <div data-call-step="order" className={step === "order" ? "block" : "hidden"}>
                        {needsProducts && target.billTo?.length ? (
                          <Field
                            label="Bill to"
                            hint="A third-party customer is billed through its parent customer; the goods come here."
                            hintShown
                          >
                            <Select value={billToId} onChange={(e) => setBillToId(e.target.value)}>
                              {target.billTo.map((b) => (
                                <option key={b.id} value={b.id}>
                                  {b.name}
                                  {b.isPrimary ? " (primary parent customer)" : ""}
                                </option>
                              ))}
                              <option value={target.customerId}>{target.name} — bill this customer directly</option>
                            </Select>
                          </Field>
                        ) : null}
                        {isOrderReceived ? (
                          <Field
                            label="Order date"
                            hint="Choose the date the order came in."
                            error={errors.orderDate ?? null}
                          >
                            <Input
                              type="date"
                              value={orderDate}
                              max={today()}
                              onChange={(e) => setOrderDate(e.target.value)}
                            />
                          </Field>
                        ) : null}
                        {needsProducts ? (
                          <div className="mb-3.5">
                            {/* The label row carries the running total, so what is
                                on the order is legible without reading the list. */}
                            <div className="mb-1.5 flex items-baseline justify-between gap-3">
                              <span className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                                Products and quantity
                              </span>
                              <span
                                className={cx(
                                  "text-[13px]",
                                  onThisOrder.length ? "font-medium text-ink" : "text-muted",
                                )}
                              >
                                {orderSummary}
                              </span>
                            </div>

                            {/* What they usually buy, as pickable cards with their
                                own quantity box — the common order is taken here
                                without touching the search at all. */}
                            {frequent.length ? (
                              <div className="mb-2.5 rounded-[4px] border border-line p-3">
                                <div className="mb-2.5 text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                                  Frequently purchased
                                </div>
                                <CardGrid min={270} gap="gap-2.5">
                                  {visibleFrequent.map((p) => {
                                    const raw = quantities[p.id];
                                    // Chosen means a real quantity. A box holding
                                    // "0" or left blank is not a product on the
                                    // order, and must not look like one.
                                    const chosen = Number(raw) > 0;
                                    const touched = raw !== undefined;
                                    return (
                                      <div
                                        key={p.id}
                                        className={cx(
                                          "rounded-[4px] border p-2.5",
                                          chosen
                                            ? "border-brand bg-brand-soft"
                                            : "border-line bg-surface",
                                        )}
                                      >
                                        <span className="flex items-start gap-1.5">
                                          <span
                                            className="block min-w-0 flex-1 text-sm font-medium break-words text-ink"
                                            title={productLabel(p)}
                                          >
                                            {productRow(p).lead}
                                          </span>
                                          {touched ? (
                                            <button
                                              onClick={() => removeLine(p.id)}
                                              title={`Take ${p.name} off this order`}
                                              aria-label={`Take ${p.name} off this order`}
                                              className="flex h-5 w-5 flex-none cursor-pointer items-center justify-center rounded-[4px] border-none bg-transparent text-muted hover:bg-danger-soft hover:text-danger"
                                            >
                                              <Icon name="close" size={12} />
                                            </button>
                                          ) : null}
                                        </span>
                                        <span className="mt-2 flex items-end justify-between gap-2">
                                          <span
                                            className="min-w-0 flex-1 text-xs break-words text-muted"
                                            title={productLabel(p)}
                                          >
                                            {productRow(p).detail ?? ""}
                                          </span>
                                          <input
                                            inputMode="numeric"
                                            value={raw ?? ""}
                                            onChange={(e) => setQuantity(p, cleanWhole(e.target.value))}
                                            placeholder="Qty"
                                            aria-label={`Cans of ${p.name}`}
                                            className="h-8 w-[64px] flex-none rounded-[4px] border border-line bg-surface px-2 text-right text-sm"
                                          />
                                        </span>
                                      </div>
                                    );
                                  })}
                                </CardGrid>
                                {frequent.length > FREQUENT_PREVIEW ? (
                                  <button
                                    onClick={() => setShowAllFrequent((v) => !v)}
                                    className="mt-2.5 cursor-pointer border-none bg-none p-0 text-[13px] font-medium text-brand"
                                  >
                                    {showAllFrequent
                                      ? "Show fewer"
                                      : `Show all ${frequent.length}`}
                                  </button>
                                ) : null}
                              </div>
                            ) : info ? (
                              <div className="mb-2 text-[13px] text-muted">
                                No previous orders for this customer.
                              </div>
                            ) : null}

                            {searchEnabled ? (
                              <div className="relative mb-2">
                                <span className="pointer-events-none absolute top-[10px] left-2.5 text-muted">
                                  <Icon name="search" size={16} />
                                </span>
                                <input
                                  value={productQuery}
                                  onChange={(e) => setProductQuery(e.target.value)}
                                  placeholder="Search product to add…"
                                  aria-label="Search the catalogue"
                                  className="h-9 w-full rounded-[4px] border border-line bg-surface pr-8 pl-8 text-sm text-ink outline-none focus:border-brand"
                                />
                                {productQuery ? (
                                  <button
                                    onClick={() => setProductQuery("")}
                                    title="Clear the search"
                                    className="absolute top-[7px] right-1.5 h-[22px] w-[22px] cursor-pointer border-none bg-transparent p-0 text-muted hover:text-body"
                                  >
                                    ×
                                  </button>
                                ) : null}
                              </div>
                            ) : null}

                            {/* Results are a list of things to ADD, not a list with
                                quantity boxes: choosing the product and saying how
                                much of it are two decisions, and merging them is
                                how a stray keystroke becomes an order line. */}
                            {productQuery.trim() ? (
                              <div className="mb-2.5 overflow-hidden rounded-[4px] border border-line shadow-[0_1px_2px_rgba(22,22,22,0.06)]">
                                {visibleProducts.map((p) => {
                                  const added = quantities[p.id] !== undefined;
                                  return (
                                    <button
                                      key={p.id}
                                      onClick={() =>
                                        setQuantities((q) => ({ ...q, [p.id]: q[p.id] ?? "1" }))
                                      }
                                      disabled={added}
                                      className={cx(
                                        "flex w-full items-center gap-3 border-b border-divider px-2.5 py-2 text-left last:border-0",
                                        added ? "bg-canvas" : "cursor-pointer bg-surface hover:bg-canvas",
                                      )}
                                    >
                                      <span className="min-w-0 flex-1">
                                        <span className="block truncate text-sm text-ink">
                                          {productRow(p).lead}
                                        </span>
                                        {/* The SKU and the pack, which is what
                                            separates two rows now headlining one
                                            liquid — so this line is no longer
                                            optional where a formulation is filed.
                                            The match reason rides with it exactly
                                            as before. */}
                                        {productRow(p).detail || p.matchedOn ? (
                                          <span
                                            className="block truncate text-[11px] text-muted"
                                            title={productLabel(p)}
                                          >
                                            {productRow(p).detail}
                                            {productRow(p).detail && p.matchedOn ? " · " : ""}
                                            {p.matchedOn ? `matched ${p.matchedOn}` : ""}
                                          </span>
                                        ) : null}
                                      </span>
                                      <span
                                        className={cx(
                                          "flex-none rounded-[4px] border px-2 py-1 text-[13px] font-medium",
                                          added
                                            ? "border-transparent text-muted"
                                            : "border-line text-brand",
                                        )}
                                      >
                                        {added ? "Added" : "Add"}
                                      </span>
                                    </button>
                                  );
                                })}
                                {hasMoreProducts ? (
                                  <button
                                    onClick={() => setShowAllProducts(true)}
                                    className="w-full cursor-pointer border-t border-canvas bg-canvas px-2.5 py-2 text-left text-[13px] text-muted"
                                  >
                                    Show all {matches.length} matches
                                  </button>
                                ) : null}
                                {matches.length === 0 ? (
                                  <div className="px-2.5 py-5 text-center text-sm text-muted">
                                    {belowMinChars
                                      ? "Keep typing to search the catalogue."
                                      : searching
                                        ? "Looking…"
                                        : "No product matches that. Try the formulation, like “M5x4” or “epoxy”, or the pack size."}
                                  </div>
                                ) : null}
                              </div>
                            ) : null}

                            {/* Everything on the order, editable in place. A line
                                can be re-counted or taken off without hunting for
                                it back in the search results. */}
                            {onThisOrder.length ? (
                              <div className="overflow-hidden rounded-[4px] border border-line">
                                <div className="bg-canvas px-2.5 py-[7px] text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                                  Added products
                                </div>
                                {onThisOrder.map((l) => {
                                  const rate = rateForQty(rates[l.product.id], l.qty);
                                  const worth =
                                    rate && counts(l)
                                      ? priceLine({
                                          rateExGstPaise: rate.rateExGstPaise,
                                          cans: l.qty,
                                          discountBp: discountBpOf(l.product.id),
                                          gstBp: rate.gstBp ?? gstBp ?? 0,
                                        })
                                      : null;
                                  return (
                                  <div
                                    key={l.product.id}
                                    className="flex items-center gap-3 border-t border-divider bg-surface px-2.5 py-2"
                                  >
                                    <span className="min-w-0 flex-1">
                                      <span className="block truncate text-sm font-medium text-ink">
                                        {productRow(l.product).lead}
                                      </span>
                                      {/* THE SKU IS DRAWN ON A LINE OF ITS OWN
                                          HERE, not folded into the quantity line
                                          beneath it. This is the list a telecaller
                                          reads back to a customer before saving,
                                          and with the formulation leading, two
                                          lines of an order can now headline the
                                          same word — so which pack each one is has
                                          to be its own statement rather than a
                                          fragment sharing a row with "6 cans". */}
                                      {productRow(l.product).detail ? (
                                        <span
                                          className="block truncate text-[11px] text-muted"
                                          title={productLabel(l.product)}
                                        >
                                          {productRow(l.product).detail}
                                        </span>
                                      ) : null}
                                      {l.raw.trim() !== "" && l.qty > 0 ? (
                                        <span className="block truncate text-[11px] text-muted">
                                          {describeQuantity(l.qty, {
                                            millilitresPerCan: l.product.millilitresPerCan ?? null,
                                            cansPerBox: l.product.cansPerBox ?? 1,
                                          })}
                                        </span>
                                      ) : (
                                        <span className="block truncate text-[11px] text-warn-ink">
                                          How many cans?
                                        </span>
                                      )}
                                      {/* The rate, and which list said so. A price
                                          a telecaller cannot attribute is one the
                                          customer argues with. */}
                                      {rate && rate.offered ? (
                                        <span className="block truncate text-[11px] text-muted">
                                          {money(rate.rateInclGstPaise)} / can ·{" "}
                                          {rate.listName}
                                        </span>
                                      ) : null}
                                      {errors[`lineDiscount.${l.product.id}`] ? (
                                        <span className="block text-[11px] text-danger">
                                          {errors[`lineDiscount.${l.product.id}`]}
                                        </span>
                                      ) : null}
                                    </span>
                                    {mayDiscount && rate && rate.offered ? (
                                      <span className="flex flex-none items-center gap-1">
                                        <input
                                          type="number"
                                          min={0}
                                          step="any"
                                          inputMode="decimal"
                                          value={lineDiscounts[l.product.id] ?? ""}
                                          onChange={(e) =>
                                            setLineDiscounts((d) => ({
                                              ...d,
                                              [l.product.id]: e.target.value,
                                            }))
                                          }
                                          placeholder="0"
                                          aria-label={`Discount percent on ${l.product.name}`}
                                          className={cx(
                                            "h-8 w-[56px] rounded-[4px] border px-2 text-right text-sm",
                                            errors[`lineDiscount.${l.product.id}`]
                                              ? "border-danger"
                                              : "border-line",
                                          )}
                                        />
                                        <span className="text-[11px] text-muted">%</span>
                                      </span>
                                    ) : null}
                                    {useListForOrderValue && worth ? (
                                      <span className="w-[92px] flex-none text-right text-[13px] tabular-nums text-ink">
                                        {money(worth.totalPaise)}
                                      </span>
                                    ) : null}
                                    <input
                                      inputMode="numeric"
                                      value={quantities[l.product.id] ?? ""}
                                      onChange={(e) => setQuantity(l.product, cleanWhole(e.target.value))}
                                      placeholder="Qty"
                                      aria-label={`Cans of ${l.product.name}`}
                                      className="h-8 w-[70px] flex-none rounded-[4px] border border-line px-2 text-right text-sm"
                                    />
                                    <button
                                      onClick={() => removeLine(l.product.id)}
                                      title="Remove from this order"
                                      aria-label={`Remove ${l.product.name} from this order`}
                                      className="flex h-6 w-6 flex-none cursor-pointer items-center justify-center rounded-[4px] border-none bg-transparent text-muted hover:bg-danger-soft hover:text-danger"
                                    >
                                      <Icon name="close" size={14} />
                                    </button>
                                  </div>
                                  );
                                })}

                                {/* WHAT THE ORDER COMES TO, where the list is what
                                    values one. Off, the rates above are reference
                                    and nothing is totalled — see the prop. */}
                                {orderTotals ? (
                                  <div className="border-t border-line bg-canvas px-2.5 py-2 text-[13px]">
                                    <div className="flex justify-between gap-3">
                                      <span className="text-muted">Ex-GST</span>
                                      <span className="tabular-nums text-ink">
                                        {money(orderTotals.netExPaise)}
                                      </span>
                                    </div>
                                    <div className="flex justify-between gap-3">
                                      <span className="text-muted">GST</span>
                                      <span className="tabular-nums text-ink">
                                        {money(orderTotals.gstPaise)}
                                      </span>
                                    </div>
                                    <div className="mt-1 flex justify-between gap-3 border-t border-divider pt-1 font-medium">
                                      <span className="text-ink">Total</span>
                                      <span className="tabular-nums text-ink">
                                        {money(orderTotals.totalPaise)}
                                      </span>
                                    </div>
                                    {orderTotals.unpriced ? (
                                      <p className="mt-1 text-[11px] text-warn-ink">
                                        {orderTotals.unpriced}{" "}
                                        {orderTotals.unpriced === 1 ? "line is" : "lines are"}{" "}
                                        not on this shop&rsquo;s list, so the total is short
                                        by {orderTotals.unpriced === 1 ? "it" : "them"}.
                                      </p>
                                    ) : null}
                                  </div>
                                ) : listName && countedLines.length ? (
                                  <div className="border-t border-line bg-canvas px-2.5 py-2 text-[11px] text-muted">
                                    Rates are from {listName}, shown for reference — an
                                    order is still worth what accounts bill for it.
                                  </div>
                                ) : null}
                              </div>
                            ) : null}

                            {needsProducts && !countedLines.length ? (
                              <div className="mt-2 rounded-[4px] border border-dashed border-line bg-canvas px-3 py-5 text-center text-sm text-muted">
                                Optional - the order can be saved without products.{" "}
                                {searchEnabled
                                  ? "Search above, or tap one this customer usually buys."
                                  : "Tap one this customer usually buys."}
                              </div>
                            ) : null}

                            {errors.productQuantities ? (
                              <p className="mt-1 text-[13px] text-danger">
                                {errors.productQuantities}
                              </p>
                            ) : null}
                          </div>
                        ) : null}
                        </div>

                        {/* ================================== 4 · next step */}
                        <div data-call-step="next" className={step === "next" ? "block" : "hidden"}>
                        {chips.length ? (
                          <div className="mb-3.5">
                            <span className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                              Quick notes
                            </span>
                            <div className="mt-1.5 flex flex-wrap gap-2">
                              {chips.map((c) => {
                                const on = picked.includes(c.id);
                                return (
                                  <button
                                    key={c.id}
                                    onClick={() => applyChip(c)}
                                    // A chip is a toggle, so it reports as one —
                                    // and says what a second tap will do, because
                                    // nothing about a filled pill tells you it
                                    // can be taken back off.
                                    aria-pressed={on}
                                    title={
                                      on
                                        ? `Tap again to remove "${c.label}" from the note`
                                        : undefined
                                    }
                                    className={cx(
                                      "cursor-pointer rounded-full border px-2.5 py-1 text-[13px]",
                                      on
                                        ? "border-brand bg-brand-soft font-medium text-[#5223E0] hover:border-danger hover:text-danger"
                                        : "border-line bg-surface text-body hover:border-brand",
                                    )}
                                  >
                                    {c.label}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ) : null}
                        {/* --------------------------------- what happens next
                            Codes from THIS reason's own list — "Arrange stock"
                            against a price enquiry is an answer to a question
                            nobody asked, and a dropdown offering it teaches people
                            to stop reading the dropdown.

                            Several, not one: "send the price and have the salesman
                            call in" is one sentence a customer says and two things
                            that have to happen. */}
                        {actionOptions.length ? (
                          <div className="mb-3.5">
                            <span className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                              Next action
                            </span>
                            <div className="mt-1.5 flex flex-wrap gap-1.5">
                              {actionOptions.map((a) => {
                                const on = activeActions.includes(a.code);
                                return (
                                  <button
                                    key={a.code}
                                    type="button"
                                    aria-pressed={on}
                                    title={on ? `Tap again to remove "${a.label}"` : undefined}
                                    onClick={() => {
                                      /* Built from what is actually offered, so
                                         a stale code left by an earlier outcome
                                         is dropped on the next tap. */
                                      setAiNextNote(null);
                                      setNextActions((raw) => {
                                        const list = raw.filter((c) =>
                                          actionOptions.some((o) => o.code === c),
                                        );
                                        if (on) return list.filter((x) => x !== a.code);
                                        /* "Nothing further is needed, and also
                                           chase the payment" is not a sentence.
                                           Picking one clears the other rather
                                           than saving a contradiction nobody can
                                           read back — and the date box that goes
                                           with it goes too. */
                                        if (a.code === EXCLUSIVE_ACTION) {
                                          setNextActionDate("");
                                          return [a.code];
                                        }
                                        return [
                                          ...list.filter((x) => x !== EXCLUSIVE_ACTION),
                                          a.code,
                                        ];
                                      });
                                    }}
                                    className={cx(
                                      "cursor-pointer rounded-full border px-2.5 py-1 text-[13px]",
                                      on
                                        ? "border-brand bg-brand-soft font-medium text-[#5223E0] hover:border-danger hover:text-danger"
                                        : "border-line bg-surface text-body hover:border-brand",
                                    )}
                                  >
                                    {a.label}
                                  </button>
                                );
                              })}
                            </div>
                            {routingNote(nextActions) ? (
                              <p className="mt-1.5 text-[11px] text-muted">
                                {routingNote(nextActions)}
                              </p>
                            ) : null}
                            {aiNextNote ? (
                              <p className="mt-1.5 text-[13px] text-warn-ink">
                                {aiNextNote}
                              </p>
                            ) : null}

                            {/* A DATE IS DEMANDED WHERE THE ACTION MEANS ONE, and
                                absent where it does not. "Send the quotation" with
                                no day against it is the definition of how a call
                                gets forgotten; "Payment already made" is a
                                statement about the past, and a date box beside it
                                is a question nobody can answer. A date given makes
                                a reminder, which already outranks every cooldown
                                in the queue. */}
                            {needsActionDate ? (
                              <div className="mt-2.5">
                                <Field
                                  label="By when"
                                  hint="This becomes a reminder you will see on the day."
                                  error={errors.nextActionDate ?? null}
                                >
                                  <div className="mb-1.5 flex flex-wrap gap-1.5">
                                    {FOLLOW_UP_PRESETS.map((preset) => {
                                      const date = addDays(today(), preset.days);
                                      return (
                                        <button
                                          key={preset.label}
                                          type="button"
                                          onClick={() => setNextActionDate(date)}
                                          className={cx(
                                            "h-7 cursor-pointer rounded-[4px] border px-2.5 text-[13px]",
                                            nextActionDate === date
                                              ? "border-brand bg-brand-soft font-medium text-brand-hover"
                                              : "border-line bg-surface text-body hover:bg-canvas",
                                          )}
                                        >
                                          {preset.label}
                                        </button>
                                      );
                                    })}
                                  </div>
                                  <Input
                                    type="date"
                                    value={nextActionDate}
                                    min={today()}
                                    onChange={(e) => setNextActionDate(e.target.value)}
                                  />
                                </Field>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        {/* ----------------------------------- the opportunity
                            Asked on every inbound call, because the whole reason
                            somebody rings is that they want something — and a
                            call that turned up a real chance and ended as a note
                            is the most expensive thing this screen can produce.

                            A record, not a lead: a lead here is an account that
                            has never ordered, and about thirty readers of
                            `customers.kind` are built on exactly that. */}
                        {offersOpportunity ? (
                          <div className="mb-3.5 rounded-[4px] border border-line p-3">
                            <Field label="Did this call turn up a sales opportunity?">
                              <div className="flex items-center gap-4">
                                <Radio
                                  name="callOpportunity"
                                  label="No"
                                  checked={hasOpportunity === false}
                                  onChange={() => setHasOpportunity(false)}
                                />
                                <Radio
                                  name="callOpportunity"
                                  label="Yes"
                                  checked={hasOpportunity === true}
                                  onChange={() => setHasOpportunity(true)}
                                />
                              </div>
                            </Field>

                            {hasOpportunity ? (
                              <div className="mt-3 flex flex-col gap-3">
                                <Field
                                  label="Product"
                                  hint="In their words. Nothing here has to match the catalogue."
                                  error={errors["opportunity.product"] ?? null}
                                >
                                  <Input
                                    value={oppProduct}
                                    onChange={(e) => setOppProduct(e.target.value)}
                                    placeholder="What they might buy"
                                  />
                                </Field>
                                <Field label="Estimated quantity" optional>
                                  <Input
                                    value={oppQuantity}
                                    onChange={(e) => setOppQuantity(e.target.value)}
                                    placeholder="About 20 cans a month"
                                  />
                                </Field>
                                {/* Typed, never derived. The product master holds
                                    no prices — `canValueOrders()` still answers
                                    no — so a figure computed here would be an
                                    invention. Blank is a real answer and is not
                                    zero: nobody put a number on it. */}
                                <Field
                                  label="Estimated value" optional
                                  hint="Rupees, as they described it. Leave blank if nobody put a figure on it."
                                  error={errors["opportunity.estimatedValueRupees"] ?? null}
                                >
                                  <Input
                                    inputMode="decimal"
                                    value={oppValue}
                                    onChange={(e) => setOppValue(cleanDecimal(e.target.value))}
                                    placeholder="₹"
                                  />
                                </Field>
                                <Field
                                  label="Expected order date" optional
                                  error={errors["opportunity.expectedOrderDate"] ?? null}
                                >
                                  <Input
                                    type="date"
                                    value={oppDate}
                                    min={today()}
                                    onChange={(e) => setOppDate(e.target.value)}
                                  />
                                </Field>
                                <p className="text-[11px] text-muted">
                                  This is recorded against the customer, appears on
                                  their record and goes to the Opportunities list of
                                  the person who looks after the account. It does not
                                  create a lead — they are already a customer.
                                </p>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        </div>

                        {/* ===================================== 5 · review */}
                        <div data-call-step="review" className={step === "review" ? "block" : "hidden"}>
                          <CallReview rows={reviewRows} onChange={goToStep} />
                        </div>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}

          {/* ------------------------------------------------------- footer */}
          <div className="flex items-center gap-2.5 border-t border-divider px-6 py-3">
            {/* Position first, then the steppers around a divider — the design's
                order, and it reads as one control rather than three. */}
            {position ? (
              <span className="flex items-center gap-1.5">
                <span className="text-[13px] text-muted">{position}</span>
                <button
                  disabled={!hasPrevious}
                  title={
                    hasPrevious ? "Previous customer" : "This is the first row"
                  }
                  onClick={() => onPrevious?.()}
                  className="h-8 cursor-pointer rounded-[4px] px-2 text-[13px] text-body hover:bg-canvas disabled:cursor-not-allowed disabled:text-line-strong"
                >
                  ◀ Previous
                </button>
                <span className="text-line">|</span>
                <button
                  disabled={!hasNext}
                  title={hasNext ? "Next customer" : "This is the last row"}
                  onClick={() => onNext?.()}
                  className="h-8 cursor-pointer rounded-[4px] px-2 text-[13px] text-body hover:bg-canvas disabled:cursor-not-allowed disabled:text-line-strong"
                >
                  Next ▶
                </button>
              </span>
            ) : null}

            <span className="flex-1" />

            {saved ? (
              <span className="animate-fade-in text-sm font-medium text-success">
                Saved
              </span>
            ) : null}

            <Button variant="secondary" onClick={onClose}>
              {saved ? "Done" : "Close"}
            </Button>

            {tab === "log" && !saved && stepIndex > 0 ? (
              <Button variant="secondary" onClick={() => goToStep(steps[stepIndex - 1])}>
                ◀ Back
              </Button>
            ) : null}

            {tab !== "log" ? (
              <Button variant="primary" onClick={() => setTab("log")}>
                Log this call ▸
              </Button>
            ) : saved ? null : step === "review" ? (
              <>
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => save(false)}
                >
                  Save log
                </Button>
                {hasNext ? (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => save(true)}
                  >
                    Save &amp; next ▸
                  </Button>
                ) : null}
              </>
            ) : (
              <Button
                variant="primary"
                onClick={() => goToStep(steps[stepIndex + 1])}
              >
                Next: {CALL_STEP_LABEL[steps[stepIndex + 1]]} ▸
              </Button>
            )}
          </div>
        </div>

        {dup ? (
          <DuplicateDialog
            found={dup.found}
            newLabel="THIS CALL"
            reason={dupReason}
            onReason={setDupReason}
            busy={busy}
            note={`"Same order" still saves this call as "Order received", without a new order. ${dup.found.match.takenBy ?? "Whoever punched it"} is told.`}
            onClose={() => setDup(null)}
            onSame={() => save(dup.advance, { sameOrderAs: dup.found.match.id })}
            onDifferent={(reason) => save(dup.advance, { duplicateDecision: { decision: "different", ofId: dup.found.match.id, reason } })}
          />
        ) : null}

        {/* A typed zero on a line that had a count. Keyed on the product so
            reopening it for a different one starts fresh rather than showing the
            last product's name for a frame. */}
        <ConfirmDialog
          key={removing?.id ?? "none"}
          open={Boolean(removing)}
          title="Take this off the order?"
          destructive
          confirmLabel="Take it off"
          cancelLabel="Keep it"
          body={
            removing ? (
              <>
                <span className="block font-medium text-ink">{productLabel(removing)}</span>
                <span className="mt-1 block">
                  It is down for{" "}
                  {describeQuantity(Number(quantities[removing.id]), {
                    millilitresPerCan: removing.millilitresPerCan ?? null,
                    cansPerBox: removing.cansPerBox ?? 1,
                  })}
                  . Zero is not a quantity, so this takes the line off the order
                  altogether. Nothing else about the call changes, and you can add
                  it back from the search.
                </span>
              </>
            ) : null
          }
          onConfirm={() => {
            if (removing) removeLine(removing.id);
          }}
          onClose={() => setRemoving(null)}
        />
      </div>
    </BodyPortal>
  );
}

/**
 * One band of the Information tab: full-bleed, separated by a rule rather
 * than by whitespace, so a long tab still reads as a stack of distinct facts.
 * `plain` opts out of the figure grid for sections that lay out their own rows.
 */
function InfoSection({
  label,
  plain,
  children,
}: {
  label?: string;
  plain?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="border-b border-divider px-6 py-4">
      {label ? (
        <div className="mb-2.5 text-xs font-medium tracking-[0.04em] text-muted uppercase">
          {label}
        </div>
      ) : null}
      {plain ? (
        children
      ) : (
        <CardGrid min={150} className="items-start">
          {children}
        </CardGrid>
      )}
    </div>
  );
}

function Figure({
  label,
  value,
  sub,
  subTone,
  tone,
}: {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  subTone?: "brand";
  tone?: "danger";
}) {
  return (
    <span className="block">
      <span className="block text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
        {label}
      </span>
      <span
        className={cx(
          "mt-0.5 block text-lg leading-6 font-semibold",
          tone === "danger" ? "text-danger" : "text-ink",
        )}
      >
        {value}
      </span>
      {sub ? (
        <span
          className={cx(
            "block text-xs",
            subTone === "brand" ? "font-medium text-brand-hover" : "text-muted",
          )}
        >
          {sub}
        </span>
      ) : null}
    </span>
  );
}

/**
 * "Today" / "1 day ago" / "27 days ago". Written out rather than "27d ago":
 * this tab is read aloud while the phone is ringing.
 */
function daysAgoLabel(days: number): string {
  if (days === 0) return "Today";
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/** Outcomes carry the same colour here as everywhere else in the CRM. */
function outcomeTone(outcome: string | null) {
  switch (outcome) {
    case "order_taken":
      return "success" as const;
    case "no_answer":
    case "not_interested":
      return "danger" as const;
    case "payment_promised":
    case "follow_up":
    case "complaint":
      return "warn" as const;
    default:
      return "neutral" as const;
  }
}

/**
 * The same conflict the post-save dialog offers to hold, surfaced before
 * anything new is logged. `CallPanelForm` is keyed on the customer, so this
 * component remounts — and its local state resets cleanly — every time a
 * different customer is opened; no extra key needed here.
 */
function PendingHoldBanner({
  hold,
}: {
  hold: NonNullable<CustomerInfo["pendingHold"]>;
}) {
  const [holding, setHolding] = React.useState(false);
  const [held, setHeld] = React.useState(false);

  if (held) return null;

  return (
    <div className="border-b border-warn-line bg-warn-soft px-6 py-2.5 text-[13px] text-warn-ink">
      <div className="flex items-center justify-between gap-3">
        <span>
          <span className="font-medium">{hold.headline}.</span> {hold.detail}
        </span>
        <Button
          variant="secondary"
          size="sm"
          disabled={holding}
          onClick={async () => {
            setHolding(true);
            try {
              await holdOtherReasonsUntilReminder(hold.reminderId);
              setHeld(true);
            } finally {
              setHolding(false);
            }
          }}
        >
          {holding ? "Holding…" : `Hold other calls until ${shortDate(hold.dueDate)}`}
        </Button>
      </div>
    </div>
  );
}

/** One figure in the header strip. */
/**
 * Area, transport name and standing instructions: the second row of the
 * summary block.
 *
 * "Not recorded" is said only once the read has answered: while it is loading,
 * or where it failed, claiming there is no instruction would be untrue.
 */
function DispatchFields({ facts, loading }: { facts?: DispatchFacts; loading: boolean }) {
  const pending = loading ? "Loading…" : facts ? null : "Could not load";
  const value = (fact: Fact | undefined) =>
    pending ? (
      <span className="font-normal text-muted">{pending}</span>
    ) : fact ? (
      <>
        {fact.value}
        {FACT_SOURCE_LABEL[fact.source] ? (
          <Badge tone="neutral" className="ml-1.5 align-middle">
            {FACT_SOURCE_LABEL[fact.source]}
          </Badge>
        ) : null}
      </>
    ) : (
      <span className="font-normal text-muted">{NOT_RECORDED}</span>
    );
  const label = "text-[11px] font-medium tracking-[0.04em] text-muted uppercase";
  const text = "m-0 text-sm font-medium break-words text-ink";

  return (
    <dl className="m-0 mt-2.5 flex items-start gap-5">
      <div className="max-w-[190px] min-w-0 flex-none">
        <dt className={label}>Area</dt>
        <dd className={text}>{value(facts?.area)}</dd>
      </div>
      <span className="w-px flex-none self-stretch bg-line" />
      <div className="max-w-[220px] min-w-0 flex-none">
        <dt className={label}>Transport name</dt>
        <dd className={text}>{value(facts?.transportName)}</dd>
      </div>
      <span className="w-px flex-none self-stretch bg-line" />
      <div className="min-w-0 flex-1">
        <dt className={label}>Standing instructions</dt>
        {/* Wraps, and scrolls past three lines so a long one cannot push the
            form off the screen. Focusable so the keyboard can scroll it. */}
        <dd tabIndex={0} className={cx(text, "max-h-[60px] overflow-y-auto whitespace-pre-wrap")}>
          {value(facts?.standingInstructions)}
        </dd>
      </div>
    </dl>
  );
}

function StatDivider() {
  return <span className="h-7 w-px flex-none bg-line" />;
}

/**
 * A figure in the strip above the tabs.
 *
 * Truncation is opt-in, and only free text ever opts in. A shortened name is
 * still a name, but "₹12,4…" is not a number — it could be twelve thousand or
 * twelve lakh, and a telecaller about to ask for money cannot tell which. So
 * the figures hold their full width and the long notes absorb the squeeze.
 */
function Stat({
  label,
  tone,
  shrink = false,
  children,
}: {
  label: string;
  tone?: "danger" | "warn";
  /** Free text that may be shortened when the strip runs out of room. */
  shrink?: boolean;
  children: React.ReactNode;
}) {
  return (
    <span className={cx("block", shrink ? "min-w-0 shrink" : "shrink-0")}>
      <span className="block truncate text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
        {label}
      </span>
      <span
        className={cx(
          "block text-sm font-medium",
          shrink ? "truncate" : "whitespace-nowrap",
          tone === "danger"
            ? "text-danger"
            : tone === "warn"
              ? "text-warn-ink"
              : "text-ink",
        )}
      >
        {children}
      </span>
    </span>
  );
}

/* ---------------------------------------------------------------------------
 * A BLOCK OF CODED ANSWERS.
 *
 * Both "why did they ring" and "what does this outcome need" ask the same kind
 * of question — a short list with one answer, or a line of text — and both are
 * declared as data in `lib/call-reasons.ts` and `lib/call-outcomes.ts` rather
 * than written out as JSX. This renders either.
 *
 * One renderer rather than two, because two would be two sets of bugs and one
 * of them would draw `required` differently from the other — which is the
 * failure this whole pair of modules exists to avoid: a box that is mandatory
 * on the screen and optional in the rule, or the reverse.
 * ------------------------------------------------------------------------- */
function AnswerBlock({
  heading,
  fields,
  answers,
  onChange,
  required,
  errors,
  errorPrefix,
  name,
  warnOn,
}: {
  heading: string;
  fields: ReasonField[];
  answers: Record<string, string>;
  onChange: (key: string, value: string) => void;
  /** Where required-ness depends on the other answers. Defaults to the flag. */
  required?: (f: ReasonField) => boolean;
  errors: Record<string, string>;
  errorPrefix: string;
  /** Radio groups need a name unique to the block, or two blocks share one. */
  name: string;
  /** One answer worth saying something about BEFORE it is saved. */
  warnOn?: { key: string; value: string; text: string };
}) {
  return (
    <div className="mb-3.5">
      {heading ? (
        <span className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
          {heading}
        </span>
      ) : null}
      <div className="mt-1.5 flex flex-col gap-3">
        {fields.map((f) => {
          const value = answers[f.key] ?? "";
          const must = required ? required(f) : Boolean(f.required);
          const set = (v: string) => onChange(f.key, v);
          return (
            <div key={f.key}>
              <Field
                label={must ? f.label : `${f.label} (optional)`}
                hint={f.hint}
                error={errors[`${errorPrefix}.${f.key}`] ?? null}
              >
                {f.kind === "yesno" ? (
                  <div className="flex items-center gap-4">
                    <Radio
                      name={`${name}-${f.key}`}
                      label="No"
                      checked={value !== "yes"}
                      onChange={() => set("no")}
                    />
                    <Radio
                      name={`${name}-${f.key}`}
                      label="Yes"
                      checked={value === "yes"}
                      onChange={() => set("yes")}
                    />
                  </div>
                ) : f.kind === "choice" ? (
                  /* A short list is buttons and a long one is a dropdown.
                     Ten reasons as ten buttons is a wall a telecaller reads
                     mid-call; four is a row they tap without reading. */
                  (f.options ?? []).length <= 5 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {(f.options ?? []).map((o) => (
                        <button
                          key={o.code}
                          type="button"
                          aria-pressed={value === o.code}
                          onClick={() => set(o.code)}
                          className={cx(
                            "h-8 cursor-pointer rounded-[4px] border px-2.5 text-[13px]",
                            value === o.code
                              ? "border-brand bg-brand-soft font-medium text-brand-hover"
                              : "border-line bg-surface text-body hover:border-brand",
                          )}
                        >
                          {o.label}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <Select value={value} onChange={(e) => set(e.target.value)}>
                      <option value="">Choose one</option>
                      {(f.options ?? []).map((o) => (
                        <option key={o.code} value={o.code}>
                          {o.label}
                        </option>
                      ))}
                    </Select>
                  )
                ) : f.kind === "date" ? (
                  <Input
                    type="date"
                    value={value}
                    min={today()}
                    onChange={(e) => set(e.target.value)}
                  />
                ) : (
                  <Input value={value} onChange={(e) => set(e.target.value)} />
                )}
              </Field>
              {warnOn && warnOn.key === f.key && value === warnOn.value ? (
                <p className="mt-1.5 rounded-[4px] border border-warn-line bg-warn-soft px-3 py-2 text-[13px] text-warn-ink">
                  {warnOn.text}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The rate for the cans typed, off the rows the server sent with it: the slab
 * the quantity falls in, through `rateAtQuantity` — the function the save
 * prices with — so the figure read out on the call is the figure stored.
 * Null where the product is not for sale or no slab covers the quantity.
 */
function rateForQty(rate: CustomerRates[string] | undefined, qty: number): CustomerRates[string] | null {
  if (!rate) return null;
  if (!rate.slabs?.length) return rate.offered ? rate : null;
  const row = rateAtQuantity(rate.slabs, qty);
  return row ? { ...rate, rateExGstPaise: row.rateExGstPaise, rateInclGstPaise: row.rateInclGstPaise, offered: true } : null;
}

type ReviewRow = { step: CallStep; label: string; value: string };

/**
 * Where the telecaller is in the call form, and the way back to any step
 * already passed. A later step is reached through Next, which checks each
 * step it leaves — the same check a click here runs.
 */
function StepRail({
  steps,
  step,
  onPick,
}: {
  steps: CallStep[];
  step: CallStep;
  onPick: (s: CallStep) => void;
}) {
  const at = steps.indexOf(step);
  return (
    <nav
      aria-label="Steps"
      className="sticky top-[-20px] z-10 -mt-5 mb-5 flex items-center gap-2 border-b border-divider bg-surface py-2.5"
    >
      {steps.map((s, i) => {
        const done = i < at;
        const now = i === at;
        return (
          <React.Fragment key={s}>
            {i > 0 ? <span className="h-px w-6 flex-none bg-line" aria-hidden="true" /> : null}
            <button
              type="button"
              onClick={() => onPick(s)}
              aria-current={now ? "step" : undefined}
              className={cx(
                "flex cursor-pointer items-center gap-2 rounded-[4px] py-1 text-[13px]",
                now ? "font-medium text-ink" : done ? "text-ink" : "text-muted",
              )}
            >
              <span
                className={cx(
                  "flex size-[22px] flex-none items-center justify-center rounded-full border text-[11.5px] font-semibold",
                  done || now
                    ? "border-brand bg-brand text-white"
                    : "border-line bg-surface text-muted",
                )}
              >
                {done ? "✓" : i + 1}
              </span>
              {CALL_STEP_LABEL[s]}
            </button>
          </React.Fragment>
        );
      })}
    </nav>
  );
}

/** Everything the call will say, each line with the way back to change it. */
function CallReview({
  rows,
  onChange,
}: {
  rows: ReviewRow[];
  onChange: (s: CallStep) => void;
}) {
  return (
    <div className="flex flex-col">
      {rows.map((r) => (
        <div
          key={r.label}
          className="flex items-start gap-4 border-b border-divider py-2.5 text-[13px]"
        >
          <span className="w-[120px] flex-none text-muted">{r.label}</span>
          <span className="min-w-0 flex-1 break-words whitespace-pre-line text-ink">{r.value}</span>
          <button
            type="button"
            onClick={() => onChange(r.step)}
            className="flex-none cursor-pointer text-[13px] font-medium text-brand"
          >
            Change
          </button>
        </div>
      ))}
    </div>
  );
}

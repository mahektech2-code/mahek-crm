/* ---------------------------------------------------------------------------
 * THE ORDER HUB'S RULES — pure, so the screens and the server ask the same
 * questions and the tests need no database.
 *
 * An order starts as a TEMPORARY ORDER (a TO number) wherever it was taken.
 * Accounts approve the TO in the Accounts app, and approving makes the order
 * number (option A, Nov 2026 - the hub's "back office" check was Accounts, so
 * an order used to be checked by Accounts twice). The Production Head's one
 * check is then the MRP check: materials and capacity before production.
 * Nothing about the order may be edited once it has its order number;
 * cancelling, holding and the rest keep the rules they had.
 * ------------------------------------------------------------------------- */

export const INTAKE_STATUSES = ["open", "correction", "hold", "verified", "cancelled", "declined"] as const;
export type IntakeStatus = (typeof INTAKE_STATUSES)[number];

export const INTAKE_STATUS_LABEL: Record<IntakeStatus, string> = {
  open: "Waiting for Accounts",
  correction: "Sent back by Accounts",
  hold: "On hold with Accounts",
  verified: "Approved",
  cancelled: "Cancelled",
  declined: "Declined",
};

/** Where a TO came from, as the hub shows it. ERP orders keep the source typed on the form. */
export const ORIGIN_SOURCE = { crm: "TeleCRM", mbos: "Salesman App" } as const;

export type CheckKind = "backOffice" | "production";
export const CHECK_LABEL: Record<CheckKind, string> = { backOffice: "Back office", production: "Production Head" };

export type IntakeChecks = {
  status: IntakeStatus | string;
  backOfficeById: string | null;
  productionById: string | null;
};

export type Checker = {
  userId: string;
  /** Holds the back office's verify power. */
  backOffice: boolean;
  /** Holds the Production Head's check power. */
  production: boolean;
  /** An ERP administrator: holds both powers, and may make both checks. */
  admin: boolean;
};

/** A TO can be changed — lines, party, anything — only before it has its order number. */
export function intakeEditable(status: string): boolean {
  return status === "open" || status === "correction";
}

/** Why a TO that is not `intakeEditable` cannot be changed, in the words every door says. */
export function intakeLockedWhy(toNo: number, status: string, orderNo: number | null): string {
  if (status === "verified") return `TO-${toNo} has its order number (${orderNo}), so it can no longer be changed.`;
  if (status === "hold") return `TO-${toNo} is on hold; release it first.`;
  return `TO-${toNo} is ${status}.`;
}

/**
 * WHICH CHECK this person's Verify makes, or why they cannot make one.
 *
 * The two checks are two people: somebody who made one of them cannot make
 * the other, so a TO never reaches its order number on one person's say-so —
 * an administrator excepted, the same exception the invoice check makes.
 * Somebody holding both powers makes whichever is still owed, the Production
 * Head's first.
 */
export function nextCheck(i: IntakeChecks, who: Checker): { ok: true; check: CheckKind } | { ok: false; why: string } {
  if (i.status === "verified") return { ok: false, why: "It already has its order number" };
  if (i.status === "cancelled") return { ok: false, why: "It is cancelled" };
  if (i.status === "hold") return { ok: false, why: "It is on hold; release it first" };
  if (i.status === "correction") return { ok: false, why: "It is waiting for a correction from whoever took it" };
  const canBack = who.backOffice || who.admin;
  const canProd = who.production || who.admin;
  if (!canBack && !canProd) return { ok: false, why: "Only the back office or the Production Head verifies a TO" };
  const backDone = !!i.backOfficeById;
  const prodDone = !!i.productionById;
  const didOne = !who.admin && (i.backOfficeById === who.userId || i.productionById === who.userId);
  if (didOne) return { ok: false, why: "You made the other check; somebody else makes this one" };
  if (canProd && !prodDone) return { ok: true, check: "production" };
  if (canBack && !backDone) return { ok: true, check: "backOffice" };
  if (!canProd && prodDone && !backDone) return { ok: false, why: "Waiting for the back office" };
  if (!canBack && backDone && !prodDone) return { ok: false, why: "Waiting for the Production Head" };
  return { ok: false, why: "Both checks are done" };
}

/** True once both checks are on the TO: the moment the order number is made. */
export function bothChecked(i: { backOfficeById: string | null; productionById: string | null }): boolean {
  return !!i.backOfficeById && !!i.productionById;
}

/* ------------------------------------------------------------- the gates */

export type GateFacts = { accountsCheck: string; productionCheck: string };

/** Approved by Accounts and cleared by the Production Head: the line may be made, marked Ready and billed. */
export function lineCleared(l: GateFacts): boolean {
  return l.accountsCheck === "Approved" && l.productionCheck === "Cleared";
}

/** Why a line may not move into production yet, in words, or null. */
export function gateRefusal(l: GateFacts): string | null {
  if (l.accountsCheck === "Declined") return "Accounts declined it";
  if (l.accountsCheck === "Hold") return "It is on hold with Accounts";
  if (l.accountsCheck !== "Approved") return "Accounts have not approved it yet";
  if (l.productionCheck === "Hold") return "It is on hold with the Production Head";
  if (l.productionCheck !== "Cleared") return "The Production Head has not cleared it yet";
  return null;
}

/** Where an order is in the hub's flow, after its order number: one word per stage. */
export function gateStage(l: GateFacts): "accounts" | "accountsHold" | "mrp" | "mrpHold" | "cleared" | "declined" {
  if (l.accountsCheck === "Declined") return "declined";
  if (l.accountsCheck === "Hold") return "accountsHold";
  if (l.accountsCheck !== "Approved") return "accounts";
  if (l.productionCheck === "Hold") return "mrpHold";
  if (l.productionCheck !== "Cleared") return "mrp";
  return "cleared";
}

/* ------------------------------------------------------------- holds */

/** The desks that hold an order. A TO's hold is the hub's (order verification); an order's is one of these. */
export const HOLD_DEPARTMENTS = ["verification", "accounts", "production", "office"] as const;
export type HoldDepartment = (typeof HOLD_DEPARTMENTS)[number];

export const DEPARTMENT_LABEL: Record<HoldDepartment, string> = {
  verification: "TO with Accounts",
  accounts: "Accounts",
  production: "Production (MRP)",
  office: "Office",
};

/**
 * Where releasing a hold sends the order, in words. Accounts' holds go back to
 * be checked again; a production hold is the MRP check's own answer, so
 * releasing it clears the check and the order goes straight to Under Process.
 */
export const RELEASE_TO: Record<HoldDepartment, string> = {
  verification: "back to Accounts › Order approvals, to be approved again",
  accounts: "back to Accounts › Order approvals",
  production: "straight to Under Process; releasing clears the MRP check",
  office: "back to where its lines were before the hold",
};

/** The reasons each desk offers. Codes are stored; the office's are the customer-tracking reasons. */
export const INTAKE_HOLD_REASONS = ["Quantity to confirm", "Product to confirm", "Rate to confirm", "Customer to call back", "Possible duplicate", "Other"] as const;
export const ACCOUNTS_HOLD_REASONS = [
  { code: "over_credit_limit", label: "Over credit limit" },
  { code: "overdue_bills", label: "Bills past credit days" },
  { code: "payment_pending", label: "Waiting for payment" },
  { code: "customer_requested", label: "Customer asked" },
  { code: "other", label: "Other" },
] as const;
export const PRODUCTION_HOLD_REASONS = [
  { code: "material_shortage", label: "Raw material short" },
  { code: "packing_shortage", label: "Packing material short" },
  { code: "capacity", label: "No capacity" },
  { code: "quality_check", label: "Quality check" },
  { code: "other", label: "Other" },
] as const;

/** How a cleared order will be prepared; the Production Head picks one as they clear it. */
export const PRODUCTION_MODES = [
  { code: "under_process", label: "Under Process", hint: "The floor can start preparing this order now." },
  { code: "scheduled", label: "Scheduled for Preparation", hint: "The order will be prepared later." },
] as const;
export type ProductionMode = (typeof PRODUCTION_MODES)[number]["code"];
export const productionModeOf = (value: string | null | undefined): ProductionMode | null => PRODUCTION_MODES.find((m) => m.code === value || m.label === value)?.code ?? null;

/** What the customer reads for an MRP hold: fixed words per reason, never typed or edited. */
const MRP_HOLD_BECAUSE: Record<string, string> = {
  material_shortage: " due to raw material unavailability",
  packing_shortage: " due to packaging material unavailability",
  capacity: " due to high production demand",
  quality_check: " pending quality clearance",
};
export function mrpHoldText(code: string, orderNo: number): string {
  const because = MRP_HOLD_BECAUSE[code];
  return because
    ? `Your order #${orderNo} is temporarily on hold${because}. We will dispatch your order as soon as possible.`
    : `Your order #${orderNo} is temporarily on hold. Our team is working to resolve the issue. We will dispatch your order as soon as possible.`;
}

/** A reason the customer may read, for each desk's codes — never the staff remark. */
export const HOLD_CUSTOMER_TEXT: Record<string, string> = {
  over_credit_limit: "Your order is waiting for a payment to be confirmed. We will update you as soon as it moves.",
  overdue_bills: "Your order is waiting for a payment to be confirmed. We will update you as soon as it moves.",
  payment_pending: "Your order is temporarily on hold because payment confirmation is pending.",
  customer_requested: "Your order is on hold as you requested. Let us know when you would like us to continue.",
  other: "Your order is temporarily on hold. We will update you as soon as it moves.",
};

/* ------------------------------------------------------------- duplicates */

/**
 * A DUPLICATE is the same order punched twice, which happens because an order
 * shared on a WhatsApp group is punched by more than one person. It is decided
 * by rules alone: the same day, the same billing party AND the same delivery
 * party, and exactly the same items (product and cans, in any order). A
 * different delivery party is a different order even for one billing party —
 * a distributor ordering for two shops.
 */
export type DupShape = { key: string; billingId: string; deliveryId?: string | null; date: string; lines: { skuId: string; qtyCans: number }[] };

/** The items as one comparable string: product and cans, order ignored. */
export function itemsSignature(lines: DupShape["lines"]): string {
  return lines
    .map((l) => `${l.skuId}:${l.qtyCans}`)
    .sort()
    .join("|");
}

/** True where two orders are the same order by the rule above. */
export function sameOrder(a: DupShape, b: DupShape): boolean {
  return (
    a.key !== b.key &&
    a.billingId === b.billingId &&
    (a.deliveryId || a.billingId) === (b.deliveryId || b.billingId) &&
    a.date === b.date &&
    a.lines.length > 0 &&
    itemsSignature(a.lines) === itemsSignature(b.lines)
  );
}

/** Another TO or order for the same parties on the same day with exactly the same goods. */
export function duplicateOf(me: DupShape, others: DupShape[]): string | null {
  return others.find((o) => sameOrder(me, o))?.key ?? null;
}

/** "2 h 40 m apart" — the gap between the two punches, for the warning. */
export function gapWords(aMs: number, bMs: number): string {
  const min = Math.round(Math.abs(aMs - bMs) / 60_000);
  if (min < 1) return "punched within the same minute";
  if (min < 60) return `${min} m apart`;
  const h = Math.floor(min / 60);
  return `${h} h${min % 60 ? ` ${min % 60} m` : ""} apart`;
}

/** The comparison line the rules write, used where no model can. */
export function duplicateLine(gapMs: number | null): string {
  return `Same items, same parties${gapMs == null ? "" : `, ${gapWords(0, gapMs)}`}`;
}

/** What the person punching chose. `different` must carry a reason. */
export type DuplicateDecision = { decision: "different"; ofId: string; reason: string };

/** Why a decision cannot stand, or null. */
export function decisionRefusal(d: DuplicateDecision | null | undefined, foundIds: string[]): string | null {
  if (!d) return null;
  if (!d.reason?.trim()) return "Say why it is a different order";
  if (d.reason.trim().length > 300) return "Keep the reason under 300 characters";
  if (!foundIds.includes(d.ofId)) return "The order it looked like has changed. Check again";
  return null;
}

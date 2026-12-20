/* ---------------------------------------------------------------------------
 * MATCHING AN EXPENSE TO WHAT PAID IT — pure. Which state an expense is in,
 * what a match may do, and how alike a payment and an expense look. The
 * services read; `lib/actions/expense-matching.ts` writes, asking these again
 * inside its transaction. See "Matching" in docs/agents/expenses.md.
 * ------------------------------------------------------------------------- */

import { money } from "@/lib/format";

export type AllocationKind = "payment" | "adjust_expense" | "adjust_bank";
export const ALLOCATION_KINDS: Record<AllocationKind, string> = {
  payment: "Payment",
  adjust_expense: "Bank paid less (adjusted)",
  adjust_bank: "Bank charge on top (adjusted)",
};
export const isAllocationKind = (s: string): s is AllocationKind => Object.hasOwn(ALLOCATION_KINDS, s);

/** One allocation as the rules need it. `broken`: its payment was cancelled or changed in Tally or Petty Cash since. */
export type Alloc = { kind: string; amountPaise: number; status: string; broken?: boolean };

/** What counts against the expense: payments, and the bank paying a little less. */
export const settles = (a: Alloc) => a.status === "active" && (a.kind === "payment" || a.kind === "adjust_expense");
/** What counts against the bank line: payments, and a charge on top. */
export const uses = (a: Alloc) => a.status === "active" && (a.kind === "payment" || a.kind === "adjust_bank");

export type PaymentState = "pending" | "partial" | "paid" | "reimbursement_pending" | "partially_reimbursed" | "reimbursed";
export type Verification = "unverified" | "verified" | "review";

export type Settlement = {
  /** What is to be paid: the amount, or for a checked claim what Accounts accepted. */
  eligiblePaise: number;
  paidPaise: number;
  leftPaise: number;
  payment: PaymentState;
  verification: Verification;
  /** Read-only for everybody: verified, or a claim already accepted. */
  locked: boolean;
};

export type ExpenseForSettlement = {
  amountPaise: number;
  paidBy: string;
  status: string;
  acceptedPaise: number | null;
  acceptedAt: Date | string | null;
};

/**
 * The three things a person asks of an expense, kept apart (PRD §11): how much
 * is paid, whether Accounts have verified it, and whether something about a
 * match needs looking at again.
 *
 * A company-paid expense is VERIFIED once confirmed payments cover all of it
 * and its bill rule is met. A claim (paid by the employee) is verified when
 * Accounts accept it; paying it back is its payment, separately.
 */
export function settlementOf(e: ExpenseForSettlement, allocs: Alloc[], billOk: boolean): Settlement {
  const claim = e.paidBy === "employee";
  const accepted = e.acceptedAt != null;
  const eligiblePaise = claim && accepted ? (e.acceptedPaise ?? e.amountPaise) : e.amountPaise;
  const paidPaise = allocs.filter(settles).reduce((s, a) => s + a.amountPaise, 0);
  const leftPaise = Math.max(0, eligiblePaise - paidPaise);
  const payment: PaymentState = claim
    ? paidPaise === 0
      ? "reimbursement_pending"
      : leftPaise > 0
        ? "partially_reimbursed"
        : "reimbursed"
    : paidPaise === 0
      ? "pending"
      : leftPaise > 0
        ? "partial"
        : "paid";
  const review = allocs.some((a) => a.status === "active" && a.broken);
  const verified = e.status === "submitted" && (claim ? accepted : paidPaise > 0 && leftPaise === 0 && billOk);
  return { eligiblePaise, paidPaise, leftPaise, payment, verification: review ? "review" : verified ? "verified" : "unverified", locked: verified || (claim && accepted) };
}

export const PAYMENT_STATES: Record<PaymentState, string> = {
  pending: "Not paid yet",
  partial: "Partly paid",
  paid: "Paid",
  reimbursement_pending: "To pay back",
  partially_reimbursed: "Partly paid back",
  reimbursed: "Paid back",
};

/** The largest total of adjustments one bank line may carry. */
export function adjustAllowance(bankAbsPaise: number, percent: number, capPaise: number): number {
  return Math.max(0, Math.min(Math.floor((Math.abs(bankAbsPaise) * percent) / 100), capPaise));
}

export type MatchAsk = {
  kind: AllocationKind;
  amountPaise: number;
  reason: string | null;
  expense: { status: string; paidBy: string; acceptedAt: Date | string | null; leftPaise: number; locked: boolean };
  /** What the bank line or Petty Cash row moved, and what of it is already used. */
  source: { absPaise: number; usedPaise: number; adjustedPaise: number; live: boolean; isPettyCash: boolean };
  allowancePaise: number;
};

/** Why this match may not be made, or null. */
export function matchRefusal(m: MatchAsk): string | null {
  if (!Number.isSafeInteger(m.amountPaise) || m.amountPaise <= 0) return "Enter the amount it covers.";
  if (m.expense.status === "cancelled") return "This expense is cancelled.";
  if (m.expense.status === "returned") return "This expense is waiting to be corrected. Match it once it is sent in again.";
  if (m.expense.paidBy === "employee" && !m.expense.acceptedAt) return "Accept the claim first: it is paid back against what Accounts accept.";
  if (!m.source.live) return "That payment is no longer in the books.";
  const sourceLeft = m.source.absPaise - m.source.usedPaise;
  if (m.kind !== "payment") {
    if (m.source.isPettyCash) return "An adjustment is made against a bank payment.";
    if (!m.reason || m.reason.trim().length < 5) return "Say what the difference is.";
    if (m.source.adjustedPaise + m.amountPaise > m.allowancePaise)
      return `Adjustments on this payment may total ${money(m.allowancePaise)}${m.source.adjustedPaise ? ` (${money(m.source.adjustedPaise)} already)` : ""}. A larger difference needs the Admin Head, or a separate expense.`;
  }
  if (m.kind !== "adjust_bank" && m.amountPaise > m.expense.leftPaise)
    return m.expense.leftPaise === 0 ? "This expense is already fully paid." : `Only ${money(m.expense.leftPaise)} of the expense is left to pay.`;
  if (m.kind !== "adjust_expense" && m.amountPaise > sourceLeft)
    return sourceLeft <= 0 ? "That payment is already fully matched." : `Only ${money(sourceLeft)} of that payment is left to match.`;
  return null;
}

/** A payment as matching sees it: a Tally bank or cash line going out, or a Petty Cash expense. */
export type PaymentCandidate = {
  key: string;
  date: string;
  /** What left, positive. */
  absPaise: number;
  leftPaise: number;
  reference: string | null;
  narration: string | null;
  /** Who it was paid to: the voucher's other ledgers, or Petty Cash's payee. */
  paidTo: string | null;
  /** The expense subcategory the other ledger is for, where known. */
  subcategory: string | null;
  /** bank | cash | petty_cash. */
  via: "bank" | "cash" | "petty_cash";
  billNo: string | null;
  /** The expense a department entered for this payment, when Accounts asked them to. */
  assignedExpenseId: string | null;
};

export type ExpenseForMatch = {
  id: string;
  date: string;
  leftPaise: number;
  reference: string | null;
  payee: string | null;
  billNo: string | null;
  subcategory: string;
  subcategoryName: string;
  paidBy: string;
};

const squash = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const words = (s: string | null | undefined) => (s ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
const dayDiff = (a: string, b: string) => Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

export type Likeness = { score: number; reasons: string[] };

/**
 * How alike an expense and a payment are, and why — the strong identifiers
 * (the department entered it for this payment, the same UTR, the bill number
 * in the narration) far above the same amount alone. Never decides: Accounts
 * confirm every match.
 */
export function likeness(e: ExpenseForMatch, p: PaymentCandidate, windowDays: number): Likeness | null {
  if (p.leftPaise <= 0 || e.leftPaise <= 0) return null;
  const days = dayDiff(e.date, p.date);
  if (days > windowDays && p.assignedExpenseId !== e.id) return null;
  let score = 0;
  const reasons: string[] = [];
  const add = (n: number, why: string) => ((score += n), reasons.push(why));
  if (p.assignedExpenseId === e.id) add(100, "Entered for this payment");
  const ref = squash(e.reference);
  if (ref.length >= 4 && (squash(p.reference) === ref || squash(p.narration).includes(ref))) add(60, "Same UTR or cheque number");
  const bill = squash(e.billNo);
  if (bill.length >= 3 && (squash(p.narration).includes(bill) || squash(p.billNo) === bill)) add(40, `Bill ${e.billNo} on the payment`);
  if (p.leftPaise === e.leftPaise) add(30, "Same amount");
  else if (p.leftPaise > e.leftPaise && reasons.length) reasons.push("Pays more than this expense");
  else if (p.leftPaise < e.leftPaise && reasons.length) reasons.push("Pays part of it");
  const said = new Set([...words(p.paidTo), ...words(p.narration)]);
  const payee = words(e.payee).find((w) => said.has(w));
  if (payee) add(20, `Paid to ${e.payee}`);
  if (p.subcategory && p.subcategory === e.subcategory) add(15, `Tally ledger is for ${e.subcategoryName}`);
  if ((e.paidBy === "bank" && p.via === "bank") || (e.paidBy === "petty_cash" && p.via !== "bank")) score += 5;
  if (days <= 3) add(10, days === 0 ? "Same day" : `${days} day${days === 1 ? "" : "s"} apart`);
  return score >= 30 ? { score, reasons } : null;
}

/** The best few payments for one expense, strongest first. */
export function suggestPayments(e: ExpenseForMatch, candidates: PaymentCandidate[], windowDays: number, limit = 5) {
  return candidates
    .flatMap((p) => {
      const l = likeness(e, p, windowDays);
      return l ? [{ payment: p, ...l }] : [];
    })
    .sort((a, b) => b.score - a.score || dayDiff(e.date, a.payment.date) - dayDiff(e.date, b.payment.date))
    .slice(0, limit);
}

/** The best few expenses for one payment, strongest first. */
export function suggestExpenses(p: PaymentCandidate, expenses: ExpenseForMatch[], windowDays: number, limit = 5) {
  return expenses
    .flatMap((e) => {
      const l = likeness(e, p, windowDays);
      return l ? [{ expense: e, ...l }] : [];
    })
    .sort((a, b) => b.score - a.score || dayDiff(a.expense.date, p.date) - dayDiff(b.expense.date, p.date))
    .slice(0, limit);
}

export type LineState = "unmatched" | "assigned" | "returned" | "entered" | "partial" | "matched";
export const LINE_STATES: Record<LineState, { label: string; tone: "neutral" | "warn" | "danger" | "muted" | "success" }> = {
  unmatched: { label: "No expense yet", tone: "danger" },
  assigned: { label: "Asked of the department", tone: "warn" },
  returned: { label: "Department says not theirs", tone: "danger" },
  entered: { label: "Entered, to confirm", tone: "neutral" },
  partial: { label: "Partly matched", tone: "warn" },
  matched: { label: "Matched", tone: "success" },
};

/** Where one bank line stands. Fully used is matched whatever the assignment says. */
export function lineState(absPaise: number, usedPaise: number, assignment: string | null): LineState {
  if (usedPaise >= absPaise) return "matched";
  if (assignment === "submitted") return "entered";
  if (usedPaise > 0) return "partial";
  if (assignment === "pending") return "assigned";
  if (assignment === "returned") return "returned";
  return "unmatched";
}

/** Which of our two companies a Tally company is. */
export const expenseCompanyOfTally = (tallyCompany: string): "mahek" | "melody" => (/melody/i.test(tallyCompany) ? "melody" : "mahek");

/** A Tally line's key, stable across Tally reordering a voucher's lines. */
export const tallyKey = (company: string, voucherGuid: string, ledgerGuid: string) => `t|${company}|${voucherGuid}|${ledgerGuid}`;
export const pettyKey = (txnId: string) => `p|${txnId}`;
export function parseSourceKey(key: string): { source: "tally"; company: string; voucherGuid: string; ledgerGuid: string } | { source: "petty_cash"; txnId: string } | null {
  const parts = key.split("|");
  if (parts[0] === "t" && parts.length === 4 && parts.slice(1).every(Boolean)) return { source: "tally", company: parts[1], voucherGuid: parts[2], ledgerGuid: parts[3] };
  if (parts[0] === "p" && parts.length === 2 && parts[1]) return { source: "petty_cash", txnId: parts[1] };
  return null;
}

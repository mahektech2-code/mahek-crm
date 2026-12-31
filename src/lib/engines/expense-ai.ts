/* ---------------------------------------------------------------------------
 * AI MATCHING — the pure half. What the model may choose from, whether its
 * answer can be believed, how sure "strong" is, and what the two sides say
 * beside each other. The model reads words; the arithmetic is here, and a
 * person confirms every match. See "AI matching" in docs/agents/expenses.md.
 * ------------------------------------------------------------------------- */

import { likeness, type ExpenseForMatch, type PaymentCandidate } from "./expense-matching";
import { money } from "@/lib/format";

export type Strength = "strong" | "likely" | "weak";

/** Something already in MahekOne that explains a payment: a transporter's bill, a salesman's payout. */
export type Evidence = { kind: "freight_bill" | "field_payout" | "petty_cash"; id: string; label: string; date: string; amountPaise: number; payee: string | null };

/** The expense nobody entered, as AI would write it. Every value is a start for a person to change. */
export type ExpenseDraft = {
  subcategory: string | null;
  department: string | null;
  payee: string;
  description: string;
  /** What it was worked out from, in words. */
  evidence: Array<Pick<Evidence, "kind" | "label" | "amountPaise">>;
  /** It may be counted somewhere else already: why to look before entering it. */
  warning: string | null;
};

export const CONFLICT_KINDS = {
  amount: "Amount differs",
  twice: "Paid twice",
  payee: "Wrong person or payee",
  no_bill: "No bill",
  unknown: "Nobody knows this payment",
  other: "Something else",
} as const;
export type ConflictKind = keyof typeof CONFLICT_KINDS;
export const isConflictKind = (v: string): v is ConflictKind => Object.hasOwn(CONFLICT_KINDS, v);

export const CONFLICT_ACTIONS = {
  match: "Match them as they are",
  difference: "Record the difference and match",
  correct: "Ask for the expense to be corrected",
  tally: "It must be corrected in Tally",
  founders: "Send it to the founders",
  ask: "Ask one more question",
} as const;
export type ConflictAction = keyof typeof CONFLICT_ACTIONS;
export type ConflictProposal = { text: string; action: ConflictAction };

const dayDiff = (a: string, b: string) => Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);
const words = (s: string | null | undefined) => (s ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4);

/** Whether the payment's own words name this payee. */
export function namesPayee(p: Pick<PaymentCandidate, "paidTo" | "narration">, payee: string | null): boolean {
  const said = new Set([...words(p.paidTo), ...words(p.narration)]);
  return words(payee).some((w) => said.has(w));
}

/**
 * Two to `max` things that add up to exactly `target`: one payment for several
 * bills. Those the payment names come first. Null past a small pool, or where
 * more than one combination fits: an amount alone that fits two ways proves
 * neither.
 */
export function sumTo<T extends { amountPaise: number }>(target: number, pool: T[], max = 6): T[] | null {
  const items = pool.filter((x) => x.amountPaise > 0 && x.amountPaise < target).slice(0, 18);
  const found: T[][] = [];
  const walk = (from: number, left: number, picked: T[]) => {
    if (found.length > 1) return;
    if (left === 0) return void (picked.length >= 2 && found.push([...picked]));
    if (picked.length === max) return;
    for (let i = from; i < items.length; i++) {
      if (items[i].amountPaise > left) continue;
      walk(i + 1, left - items[i].amountPaise, [...picked, items[i]]);
    }
  };
  walk(0, target, []);
  return found.length === 1 ? found[0] : null;
}

/**
 * The expenses worth showing the model for one payment: everything the rules
 * already find alike, the same amount, a payee the payment names. Never a pair
 * a person said is not one.
 */
export function shortlist<E extends ExpenseForMatch>(p: PaymentCandidate, expenses: E[], windowDays: number, rejected: ReadonlySet<string>, limit = 8): E[] {
  return expenses
    .filter((e) => !rejected.has(e.id) && e.leftPaise > 0 && (dayDiff(e.date, p.date) <= windowDays || p.assignedExpenseId === e.id))
    .flatMap((e) => {
      const score = (likeness(e, p, windowDays)?.score ?? 0) + (namesPayee(p, e.payee) ? 25 : 0) + (Math.abs(e.leftPaise - p.leftPaise) * 20 <= p.leftPaise ? 10 : 0);
      return score > 0 ? [{ e, score }] : [];
    })
    .sort((a, b) => b.score - a.score || dayDiff(a.e.date, p.date) - dayDiff(b.e.date, p.date))
    .slice(0, limit)
    .map((x) => x.e);
}

/** What the rules alone would say, for when no model can answer. */
export function ruleMatch<E extends ExpenseForMatch>(p: PaymentCandidate, listed: E[], windowDays: number): { expenses: E[]; confidence: number; reason: string } | null {
  const scored = listed.flatMap((e) => {
    const l = likeness(e, p, windowDays);
    return l ? [{ e, ...l }] : [];
  }).sort((a, b) => b.score - a.score);
  const [first, second] = scored;
  if (first && first.score >= 45 && (!second || first.score - second.score >= 10))
    return { expenses: [first.e], confidence: Math.min(95, 40 + Math.round(first.score / 2)), reason: `${first.reasons.join(". ")}.` };
  const named = listed.filter((e) => namesPayee(p, e.payee)).map((e) => ({ ...e, amountPaise: e.leftPaise }));
  const sum = sumTo(p.leftPaise, named);
  return sum ? { expenses: sum, confidence: 70, reason: `${sum.length} expenses to the same payee add up to exactly this payment.` } : null;
}

/**
 * How far to trust a match. STRONG needs all of it: the model sure enough, the
 * amounts equal to the paisa, something besides the amount agreeing, and no
 * other expense fitting just as well. The model's word alone never makes one.
 */
export function strengthOf(x: { p: PaymentCandidate; chosen: ExpenseForMatch[]; listed: ExpenseForMatch[]; confidence: number; strongAt: number; windowDays: number }): Strength {
  const { p, chosen, listed, windowDays } = x;
  const total = chosen.reduce((s, e) => s + e.leftPaise, 0);
  const agrees = chosen.every(
    (e) => p.assignedExpenseId === e.id || namesPayee(p, e.payee) || (likeness(e, p, windowDays)?.reasons.some((r) => r.startsWith("Same UTR") || r.startsWith("Bill ") || r.startsWith("Tally ledger")) ?? false),
  );
  const ids = new Set(chosen.map((e) => e.id));
  const rival = chosen.length === 1 && p.assignedExpenseId !== chosen[0].id && listed.some((e) => !ids.has(e.id) && e.leftPaise === p.leftPaise && namesPayee(p, e.payee) === namesPayee(p, chosen[0].payee));
  if (x.confidence >= x.strongAt && total === p.leftPaise && agrees && !rival) return "strong";
  return x.confidence >= 55 || total === p.leftPaise ? "likely" : "weak";
}

/** What each expense takes of the payment, in order, until the payment is used up. */
export function splitPayment(leftPaise: number, expenses: Array<{ id: string; leftPaise: number }>): Array<{ id: string; amountPaise: number }> {
  let left = leftPaise;
  return expenses.flatMap((e) => {
    const amountPaise = Math.min(left, e.leftPaise);
    left -= amountPaise;
    return amountPaise > 0 ? [{ id: e.id, amountPaise }] : [];
  });
}

export type Verdict = "same" | "agrees" | "differs" | "missing";
export type CompareRow = { what: string; payment: string; expense: string; verdict: Verdict; note: string | null };

const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });

/** The two sides beside each other, each line with what comparing them says. */
export function compareSides(
  p: { leftPaise: number; date: string; paidTo: string | null; narration: string | null; subcategory: string | null; subcategoryName: string | null },
  list: Array<{ leftPaise: number; date: string; payee: string | null; subcategory: string; subcategoryName: string; enteredBy: string; department: string | null; billNo: string | null; files: number }>,
): CompareRow[] {
  if (!list.length) return [];
  const total = list.reduce((s, e) => s + e.leftPaise, 0);
  const one = (values: Array<string | null>) => [...new Set(values.filter((v): v is string => !!v))].join(", ");
  const apart = Math.max(...list.map((e) => dayDiff(e.date, p.date)));
  const payees = one(list.map((e) => e.payee));
  const named = list.every((e) => namesPayee(p, e.payee));
  const diff = p.leftPaise - total;
  const bills = list.filter((e) => e.files > 0).length;
  return [
    { what: "Amount", payment: money(p.leftPaise), expense: list.length > 1 ? `${list.map((e) => money(e.leftPaise)).join(" + ")} = ${money(total)}` : money(total), verdict: diff ? "differs" : "same", note: diff ? `${money(Math.abs(diff))} ${diff > 0 ? "more paid" : "less paid"}` : null },
    { what: "Date", payment: day(p.date), expense: one(list.map((e) => day(e.date))), verdict: apart === 0 ? "same" : apart <= 10 ? "agrees" : "differs", note: apart ? `${apart} day${apart === 1 ? "" : "s"} apart` : null },
    { what: "Paid to", payment: [p.paidTo, p.narration].filter(Boolean).join(" · ") || "Not said", expense: payees || "Not said", verdict: !payees ? "missing" : named ? "agrees" : "differs", note: null },
    {
      what: "What for",
      payment: p.subcategoryName ?? "The ledger does not say",
      expense: one(list.map((e) => e.subcategoryName)),
      verdict: !p.subcategory ? "missing" : list.every((e) => e.subcategory === p.subcategory) ? "same" : "differs",
      note: null,
    },
    { what: "Entered by", payment: "Accounts, in Tally", expense: one(list.map((e) => (e.department ? `${e.enteredBy}, ${e.department}` : e.enteredBy))), verdict: "missing", note: null },
    { what: "Bill", payment: "Tally keeps none", expense: bills === list.length ? one(list.map((e) => e.billNo)) || "Attached" : bills ? `${bills} of ${list.length} attached` : "None attached", verdict: bills === list.length ? "agrees" : "missing", note: null },
  ];
}

/** A conflict that has waited past its days with somebody who is not a founder. */
export const escalateDue = (c: { status: string; withWho: string; withSince: Date }, now: Date, days: number) =>
  days > 0 && c.status === "open" && c.withWho !== "founders" && now.getTime() - c.withSince.getTime() >= days * 86_400_000;

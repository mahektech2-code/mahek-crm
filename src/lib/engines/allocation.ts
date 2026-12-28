import type { BusinessDate } from "../business-date";
import { money } from "../format";

/* ---------------------------------------------------------------------------
 * E8 — Payment Allocation
 *
 * One arrival of money, several bills it might settle. This decides which.
 *
 * Four ways of asking the same question, because accounts ask it four ways:
 * "put it against the oldest" or newest (auto), "these two are settled"
 * (settle), "₹40,000 of it is for bill 118" (custom), and "against nothing
 * yet" (on-account). All of them come back as the same list of lines, so the
 * caller writes one kind of row whichever was used.
 *
 * Money left over is not an error. A round-figure transfer against an awkward
 * balance, or money sent before the bill exists, both leave a remainder, and
 * refusing it at the door is how a receipt gets recorded for the wrong amount
 * to make the screen accept it. It becomes a line with no bill — on account —
 * and the next bill picks it up.
 *
 * Pure. Bills, an amount and an instruction go in; lines and a remainder come
 * out. Nothing here reads a clock or a database.
 * ------------------------------------------------------------------------- */

export type AllocatableBill = {
  id: string;
  billNo: string;
  billDate: BusinessDate;
  /** Paise. */
  amount: number;
  /** Paise already settled by confirmed money. */
  paid: number;
};

export const ALLOCATION_MODES = ["auto", "settle", "custom", "on-account"] as const;
export type AllocationMode = (typeof ALLOCATION_MODES)[number];

/**
 * Which end of the book an automatic spread starts from.
 *
 * Oldest first is the default and the ordinary answer — the oldest debt is the
 * one aging, and clearing it is what takes a customer off the collections list.
 * Newest first is for the customer who pays against the invoice in front of
 * them: applying that money to a bill from March would settle the wrong one and
 * leave the one they were talking about standing.
 */
export type AllocationOrder = "oldest" | "newest";

/**
 * THE FIVE OPTIONS, named once. Every screen that takes a customer's payment
 * draws this list, so no two of them offer a different set or different words.
 */
export const ALLOCATION_OPTIONS = [
  { key: "oldest", label: "Oldest bill first", hint: "Settles the oldest open bills first" },
  { key: "newest", label: "Newest bill first", hint: "Settles the newest open bills first" },
  { key: "settle", label: "Settle particular bills", hint: "Tick what this payment clears" },
  { key: "custom", label: "Split it myself", hint: "Type how much goes against each" },
  { key: "on-account", label: "On account", hint: "Not against any bill" },
] as const satisfies readonly { key: string; label: string; hint: string }[];
export type AllocationOption = (typeof ALLOCATION_OPTIONS)[number]["key"];

export const ALLOCATION_KEYS = ["oldest", "newest", "settle", "custom", "on-account"] as const satisfies readonly AllocationOption[];

/** What an option asks the engine for. */
export function optionRequest(option: AllocationOption): { mode: AllocationMode; order: AllocationOrder } {
  if (option === "oldest" || option === "newest") return { mode: "auto", order: option };
  return { mode: option, order: "oldest" };
}

export function optionOf(mode: AllocationMode, order?: AllocationOrder): AllocationOption {
  return mode === "auto" ? (order ?? "oldest") : mode;
}

export type AllocationRequest = {
  mode: AllocationMode;
  /** `auto` only. Defaults to oldest. */
  order?: AllocationOrder;
  /** Paise. The whole receipt. */
  amount: number;
  /** `settle`: the bills being cleared. Ignored by the other two. */
  selectedBillIds?: readonly string[];
  /** `custom`: paise against each bill, by bill id. Ignored by the other two. */
  custom?: Readonly<Record<string, number>>;
  /** When false, a remainder is refused instead of going on account. */
  allowOnAccount?: boolean;
};

export type AllocationLine = {
  /** Null is money on account — received, not yet against a bill. */
  billId: string | null;
  billNo: string | null;
  amount: number;
};

export type AllocationResult = {
  lines: AllocationLine[];
  /** Paise placed against bills. */
  allocated: number;
  /** Paise left on account. */
  onAccount: number;
  /** Empty when the allocation can be saved. */
  errors: string[];
};

export function billBalance(b: Pick<AllocatableBill, "amount" | "paid">): number {
  return Math.max(0, b.amount - b.paid);
}

/** Oldest first, and stably — two bills of the same date order by number. */
export function oldestFirst(bills: readonly AllocatableBill[]): AllocatableBill[] {
  return [...bills].sort(
    (a, b) => a.billDate.localeCompare(b.billDate) || a.billNo.localeCompare(b.billNo),
  );
}

const rupees = (paise: number) =>
  `${money(paise)}`;

export function allocate(
  bills: readonly AllocatableBill[],
  request: AllocationRequest,
): AllocationResult {
  const errors: string[] = [];
  const { amount } = request;

  if (!Number.isInteger(amount) || amount <= 0) {
    return { lines: [], allocated: 0, onAccount: 0, errors: ["Enter the amount received."] };
  }

  const open = oldestFirst(bills).filter((b) => billBalance(b) > 0);
  const byId = new Map(open.map((b) => [b.id, b]));
  const lines: AllocationLine[] = [];

  if (request.mode === "auto") {
    let left = amount;
    // `open` is oldest first; newest first is the same list read backwards.
    // Only the automatic spread has a direction — a person ticking bills or
    // typing amounts has already said which bills, in which case the order the
    // money is laid down in changes nothing.
    for (const b of request.order === "newest" ? [...open].reverse() : open) {
      if (left <= 0) break;
      const take = Math.min(left, billBalance(b));
      lines.push({ billId: b.id, billNo: b.billNo, amount: take });
      left -= take;
    }
  }

  if (request.mode === "settle") {
    const picked = (request.selectedBillIds ?? []).map((billId) => byId.get(billId));
    if (!picked.length) errors.push("Tick the bills this payment settles.");
    if (picked.some((b) => !b)) {
      errors.push("One of the bills selected is no longer open.");
    }
    const live = picked.filter((b): b is AllocatableBill => Boolean(b));
    const needed = live.reduce((sum, b) => sum + billBalance(b), 0);
    /* ONE bill ticked is part-paid: there is only one place the money can go.
       Two or more and short is a question — which of them is left owing? */
    if (live.length > 1 && amount < needed) {
      // Not a rounding slip — the person ticked bills worth more than the money
      // that arrived, so say what settling them would take.
      errors.push(
        `Settling those bills takes ${rupees(needed)}, which is more than the ${rupees(amount)} received. Split it yourself instead.`,
      );
    }
    let left = amount;
    for (const b of oldestFirst(live)) {
      if (left <= 0) break;
      const take = Math.min(left, billBalance(b));
      lines.push({ billId: b.id, billNo: b.billNo, amount: take });
      left -= take;
    }
  }

  if (request.mode === "custom") {
    const entries = Object.entries(request.custom ?? {}).filter(([, v]) => v > 0);
    if (!entries.length) errors.push("Enter how much goes against at least one bill.");
    for (const [billId, value] of entries) {
      const b = byId.get(billId);
      if (!b) {
        errors.push("One of the bills is no longer open.");
        continue;
      }
      if (!Number.isInteger(value) || value < 0) {
        errors.push(`${b.billNo}: that is not an amount.`);
        continue;
      }
      const balance = billBalance(b);
      if (value > balance) {
        errors.push(`${b.billNo} has only ${rupees(balance)} open.`);
        continue;
      }
      lines.push({ billId: b.id, billNo: b.billNo, amount: value });
    }
    const total = lines.reduce((sum, l) => sum + l.amount, 0);
    if (total > amount) {
      errors.push(
        `The split comes to ${rupees(total)}, more than the ${rupees(amount)} received.`,
      );
    }
  }

  const allocated = lines.reduce((sum, l) => sum + l.amount, 0);
  const onAccount = Math.max(0, amount - allocated);

  if (onAccount > 0) {
    if (request.allowOnAccount === false) {
      errors.push(
        request.mode === "on-account"
          ? "Money on account is switched off in Settings. Choose the bills this payment is for."
          : `${rupees(onAccount)} is not against any bill. Split the whole amount, or allow money on account.`,
      );
    } else {
      lines.push({ billId: null, billNo: null, amount: onAccount });
    }
  }

  return { lines, allocated, onAccount, errors };
}

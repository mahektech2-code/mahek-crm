/**
 * THIRD-PARTY CUSTOMERS — the rules that decide who may be linked under whom.
 *
 * Pure and client-safe, because the link dialog draws a reason beside every
 * row it cannot offer and the action refuses on the same reason: a picker that
 * said one thing and a server that said another would be two rules.
 *
 * The model (Dec 2026): a third-party customer is a CUSTOMER (`kind =
 * 'customer'`) carrying the `third_party` mark and at least one parent customer
 * in `customer_distributors`. It has everything a direct customer has — calls,
 * orders, bills, payments, targets — and it never enters Lead Management. The
 * parent customer is the account we invoice for what is delivered there.
 *
 * Older third-party shops are `kind = 'lead'` with the mark (we never invoiced
 * them). They keep exactly the behaviour they had; `billedOnlyElsewhere` is the
 * one name for them, so every place that used to exclude "a third-party shop"
 * from customer work now excludes only those.
 */

export type LinkCandidate = {
  id: string;
  name: string;
  kind: "lead" | "customer";
  thirdParty: boolean;
  status: string;
  /** Is somebody already linked UNDER this account? */
  isParent: boolean;
  /** Is it already linked under the parent being offered? */
  underThisParent: boolean;
  /** The primary parent it already has, if any. */
  primaryParentName: string | null;
  city?: string | null;
  phone?: string | null;
};

/** A shop we deliver to and have never invoiced — the pre-Dec-2026 third party. */
export function billedOnlyElsewhere(account: { kind: string; thirdParty: boolean }): boolean {
  return account.thirdParty && account.kind === "lead";
}

/** May this account be the PARENT customer (the one we bill)? Null when it may. */
export function parentRefusal(p: { name: string; kind: string; thirdParty: boolean; status: string }): string | null {
  if (p.kind !== "customer") return `${p.name} has never been billed, so it cannot be a parent customer.`;
  if (p.thirdParty) return `${p.name} is itself a third-party customer, so it cannot be a parent customer.`;
  if (p.status === "deactivated" || p.status === "lost" || p.status === "dead") return `${p.name} is closed (${p.status}), so it cannot be a parent customer.`;
  return null;
}

/**
 * May this existing customer be linked under the parent? Null when it may.
 *
 * Leads are never offered: this section is about customers. An old third-party
 * lead is moved across by "Third-party leads from before", which is a different
 * act with its own review.
 */
export function linkRefusal(c: LinkCandidate, parentId: string): string | null {
  if (c.id === parentId) return "A customer cannot be its own parent.";
  if (c.kind === "lead") {
    return c.thirdParty
      ? "A third-party lead from before — move it from the review list on Third Parties."
      : "A lead — leads are worked in Lead Management, not here.";
  }
  if (c.status === "deactivated") return "Deactivated — reopen it from Close/Reopen first.";
  if (c.status === "lost" || c.status === "dead") return `Marked ${c.status} — it cannot sit under a parent.`;
  if (c.underThisParent) return "Already under this parent customer.";
  if (!c.thirdParty && c.isParent) return "A parent customer itself — it cannot also sit under another.";
  return null;
}

/** What linking will mean for an account that may be linked — said before it happens. */
export function linkNote(c: LinkCandidate): string | null {
  if (c.thirdParty && c.primaryParentName) return `Under ${c.primaryParentName} — this adds a second parent customer.`;
  if (!c.thirdParty) return "Direct customer — keeps everything, gains a parent customer.";
  return null;
}

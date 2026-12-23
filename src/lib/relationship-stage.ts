/* ---------------------------------------------------------------------------
 * THE RELATIONSHIP STAGE — New Customer / Regular Customer.
 *
 * A third thing, separate from both of the others:
 *
 *   - the STATUS (Active / At Risk / Inactive / Lost …) answers "is this shop
 *     still buying", from the buying cycle;
 *   - the LEAD STAGE answers "where did it get to on the funnel";
 *   - this answers "how established is the account", from one number: how many
 *     distinct successful INVOICED orders it has (`lib/services/invoiced-orders.ts`).
 *
 * A New Customer may well be At Risk, so none of the three replaces another.
 *
 * DERIVED, NEVER STORED. The count moves when an order is invoiced, credited or
 * returned, and a stored copy would need a rebuild path for each of those and a
 * way to be wrong. It is one correlated count on indexed columns, read where it
 * is shown. PURE and client-safe, like `account-types` beside it.
 * ------------------------------------------------------------------------- */

export type RelationshipStage = "new" | "regular";

/** First invoiced order makes a New Customer. */
export const NEW_CUSTOMER_AT = 1;
/** Third distinct invoiced order makes a Regular Customer. */
export const REGULAR_CUSTOMER_AT = 3;

export const RELATIONSHIP_STAGE_LABEL: Record<RelationshipStage, string> = {
  new: "New Customer",
  regular: "Regular Customer",
};

/**
 * Null is a real answer: no invoiced order yet (a customer made by hand, or one
 * whose orders are not invoiced), a lead, or a third-party shop — whose orders
 * are activity and never count.
 */
export function relationshipStageFor(input: {
  kind: string | null | undefined;
  thirdParty: boolean | null | undefined;
  invoicedOrders: number | null | undefined;
}): RelationshipStage | null {
  if (input.thirdParty || input.kind !== "customer") return null;
  const n = Number(input.invoicedOrders ?? 0);
  if (n >= REGULAR_CUSTOMER_AT) return "regular";
  if (n >= NEW_CUSTOMER_AT) return "new";
  return null;
}

/** `?rel=new,regular` — anything else is dropped, so a typo cannot filter to an empty list. */
export function relationshipParam(raw: string | undefined): string | undefined {
  const kept = (raw ?? "").split(",").map((v) => v.trim()).filter((v) => v === "new" || v === "regular");
  return kept.length ? [...new Set(kept)].join(",") : undefined;
}

export function relationshipStageLabel(stage: RelationshipStage | null): string | null {
  return stage ? RELATIONSHIP_STAGE_LABEL[stage] : null;
}

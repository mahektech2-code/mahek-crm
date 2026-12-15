/* ---------------------------------------------------------------------------
 * PRODUCT SHARING — what fills the approved `product_sharing` template.
 *
 * The template is Meta's, approved once and never edited from here: an IMAGE
 * header, then a fixed body in which {{1}} is the customer's name and {{2}} the
 * product's name. Nothing else about the message can change, so there is no
 * caption — what this module decides is only those two values, for each person.
 *
 * WhatsApp refuses a template variable that is empty, or that holds a new line,
 * a tab or more than four spaces in a row, and refuses the WHOLE message for it.
 * So every value is folded onto one line here, and a person whose value would
 * still be empty is left out with the reason rather than sent a broken message.
 *
 * Pure: no I/O, so the rule is tested without a database.
 * ------------------------------------------------------------------------- */

export const FORWARD_KINDS = ["forward", "product_share"] as const;
export type ForwardKind = (typeof FORWARD_KINDS)[number];
export const isProductShare = (kind: string | null | undefined): boolean => kind === "product_share";

/** Longest customer name put into {{1}}; a longer one is cut at a word. */
export const NAME_MAX = 60;
/** Longest product name put into {{2}}. */
export const PRODUCT_MAX = 100;

/** A value as WhatsApp takes it in a template: one line, single spaces, at most `max` characters, or null when nothing is left. */
export function templateValue(raw: string | null | undefined, max: number): string | null {
  const flat = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return null;
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const atWord = cut.lastIndexOf(" ");
  return (atWord > max / 2 ? cut.slice(0, atWord) : cut).trim();
}

/** Who {{1}} greets: the contact person where the record names one, else the business. */
export function customerNameFor(r: { contact: string | null | undefined; company: string | null | undefined }): string | null {
  return templateValue(r.contact, NAME_MAX) ?? templateValue(r.company, NAME_MAX);
}

export type ShareParams = { ok: true; params: [name: string, product: string] } | { ok: false; reason: string };

/** The template's body values, in order — {{1}} the customer's name, {{2}} the product's — or why this person cannot be sent it. */
export function productShareParams(r: { contact: string | null | undefined; company: string | null | undefined }, productName: string | null | undefined): ShareParams {
  const product = templateValue(productName, PRODUCT_MAX);
  if (!product) return { ok: false, reason: "This product share has no product name, so the template cannot be filled." };
  const name = customerNameFor(r);
  if (!name) return { ok: false, reason: "There is no name on their record to greet them with." };
  return { ok: true, params: [name, product] };
}

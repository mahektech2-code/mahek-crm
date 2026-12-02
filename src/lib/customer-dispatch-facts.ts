/* ---------------------------------------------------------------------------
 * Area, transport name and standing instructions, as the call panel says them.
 *
 * Each is taken from the first source that has a value, and carries WHICH one
 * answered: a value the sheet or a map pin supplied is not something anybody
 * saved on this customer, and the telecaller about to repeat it should know.
 *
 * THE SHEET HAS NO CUSTOMER ID. A row is found by name, and customer names are
 * not unique, so nothing read from it is proof about this shop. The GST number
 * and mobile cannot settle it either: the party sync copies both onto a blank
 * record by that same name, so their agreeing may only be the copy agreeing
 * with itself. So:
 *
 *   transport, instructions   what is saved on the account, or nothing
 *   area                      saved, else the sheet's marked UNVERIFIED, else
 *                             the GPS pin's
 *
 * and the sheet's area is not used at all for a shared name, two rows, or two
 * different GST numbers.
 *
 * PURE: the panel runs in the browser and reads the labels from here.
 * ------------------------------------------------------------------------- */

export type FactSource = "saved" | "sheet_unverified" | "map";

export type Fact = { value: string; source: FactSource } | null;

export type DispatchFacts = {
  standingInstructions: Fact;
  area: Fact;
  transportName: Fact;
};

export const FACT_SOURCE_LABEL: Record<FactSource, string | null> = {
  saved: null,
  sheet_unverified: "From Sheet – Unverified",
  map: "From Map",
};

export const NOT_RECORDED = "Not recorded";

type Text = string | null | undefined;

export type SheetCandidate = {
  area: Text;
  gstNumber: Text;
};

/** A GSTIN is fifteen characters; "NA", "-" and half-typed ones say nothing. */
export function gstinKey(raw: Text): string | null {
  const v = (raw ?? "").replace(/\s+/g, "").toUpperCase();
  return /^\d{2}[A-Z0-9]{13}$/.test(v) ? v : null;
}

/** The one row that may be this customer's, or none. */
export function matchSheet(input: {
  /** Another live customer answers to one of this one's names. */
  nameShared: boolean;
  /** Present rows under this customer's current name or sheet name. */
  rows: SheetCandidate[];
  gstin: Text;
}): SheetCandidate | null {
  if (input.nameShared || input.rows.length !== 1) return null;
  const [row] = input.rows;
  const ours = gstinKey(input.gstin);
  const theirs = gstinKey(row.gstNumber);
  // Two real, different GST numbers: two businesses.
  return ours && theirs && ours !== theirs ? null : row;
}

function first(...candidates: [Text, FactSource][]): Fact {
  for (const [raw, source] of candidates) {
    const value = raw?.trim();
    if (value) return { value, source };
  }
  return null;
}

export function dispatchFacts(input: {
  /** `erp_customer_profiles`, what is saved on the account. */
  profile: { standingInstructions: Text; transporter: Text } | null;
  /** `customers.area`. */
  customerArea: Text;
  sheet: SheetCandidate | null;
  /** The area the shop's GPS pin falls in. Never a geocoded or typed guess. */
  mapArea: Text;
}): DispatchFacts {
  const { profile } = input;
  return {
    standingInstructions: first([profile?.standingInstructions, "saved"]),
    area: first(
      [input.customerArea, "saved"],
      [input.sheet?.area, "sheet_unverified"],
      [input.mapArea, "map"],
    ),
    transportName: first([profile?.transporter, "saved"]),
  };
}

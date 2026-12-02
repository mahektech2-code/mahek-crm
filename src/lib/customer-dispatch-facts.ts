/* ---------------------------------------------------------------------------
 * Area, transport name and standing instructions, as the call panel says them.
 *
 * Each is taken from the first source that has a value, and carries WHICH one
 * answered: a value the sheet or a map pin supplied is not something anybody
 * saved on this customer, and the telecaller about to repeat it should know.
 *
 * THE SHEET HAS NO CUSTOMER ID. A row is found by name, and customer names are
 * not unique, so a name alone is never proof that a row is about this shop:
 *
 *   confirmed   one customer has the name, one row answers to it, and the GST
 *               number or a mobile agrees — all three fields may be used
 *   name only   the same, with nothing to confirm it — the area alone, marked
 *               unverified; transport and instructions are not shown
 *   ambiguous   a shared name, two rows, or two different GST numbers — none
 *               of the sheet is used
 *
 * Getting this wrong reads one shop's transport and terms out to another.
 *
 * PURE: the panel runs in the browser and reads the labels from here.
 * ------------------------------------------------------------------------- */

export type FactSource = "saved" | "sheet" | "sheet_unverified" | "map";

export type Fact = { value: string; source: FactSource } | null;

export type DispatchFacts = {
  standingInstructions: Fact;
  area: Fact;
  transportName: Fact;
};

export const FACT_SOURCE_LABEL: Record<FactSource, string | null> = {
  saved: null,
  sheet: "From Sheet",
  sheet_unverified: "From Sheet – Unverified",
  map: "From Map",
};

export const NOT_RECORDED = "Not recorded";

type Text = string | null | undefined;

export type SheetCandidate = {
  area: Text;
  standingInstructions: Text;
  transportDetail: Text;
  gstNumber: Text;
  mobiles: Text[];
};

export type SheetMatch = { row: SheetCandidate; confirmed: boolean } | null;

/** A GSTIN is fifteen characters; "NA", "-" and half-typed ones prove nothing. */
export function gstinKey(raw: Text): string | null {
  const v = (raw ?? "").replace(/\s+/g, "").toUpperCase();
  return /^\d{2}[A-Z0-9]{13}$/.test(v) ? v : null;
}

/** The ten digits of an Indian mobile, or nothing. */
export function mobileKey(raw: Text): string | null {
  const v = (raw ?? "").replace(/\D+/g, "").slice(-10);
  return /^[6-9]\d{9}$/.test(v) ? v : null;
}

export function matchSheet(input: {
  /** Another live customer answers to one of this one's names. */
  nameShared: boolean;
  /** Present rows under this customer's current name or sheet name. */
  rows: SheetCandidate[];
  gstin: Text;
  mobiles: Text[];
  /** Mobiles another customer or another sheet row also carries. */
  sharedMobiles: ReadonlySet<string>;
}): SheetMatch {
  if (input.nameShared || input.rows.length !== 1) return null;
  const [row] = input.rows;

  const ours = gstinKey(input.gstin);
  const theirs = gstinKey(row.gstNumber);
  // Two real, different GST numbers: two businesses, whatever else agrees.
  if (ours && theirs && ours !== theirs) return null;

  const mine = new Set(input.mobiles.map(mobileKey).filter(Boolean));
  const mobileAgrees = row.mobiles
    .map(mobileKey)
    .some((m) => m !== null && mine.has(m) && !input.sharedMobiles.has(m));

  return { row, confirmed: Boolean(ours && theirs) || mobileAgrees };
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
  sheet: SheetMatch;
  /** The area the shop's GPS pin falls in. Never a geocoded or typed guess. */
  mapArea: Text;
}): DispatchFacts {
  const { profile, sheet } = input;
  const confirmed = sheet?.confirmed ? sheet.row : null;

  return {
    standingInstructions: first(
      [profile?.standingInstructions, "saved"],
      [confirmed?.standingInstructions, "sheet"],
    ),
    area: first(
      [input.customerArea, "saved"],
      [sheet?.row.area, sheet?.confirmed ? "sheet" : "sheet_unverified"],
      [input.mapArea, "map"],
    ),
    transportName: first(
      [profile?.transporter, "saved"],
      [confirmed?.transportDetail, "sheet"],
    ),
  };
}

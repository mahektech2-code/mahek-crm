/* ---------------------------------------------------------------------------
 * Area, transport name and standing instructions, as the call panel says them.
 *
 * Each is taken from the first source that has a value, and carries WHICH one
 * answered: a value the sheet or a map pin supplied is not something anybody
 * saved on this customer, and the telecaller about to repeat it should know.
 *
 * PURE: the panel runs in the browser and reads the labels from here.
 * ------------------------------------------------------------------------- */

export type FactSource = "saved" | "sheet" | "map";

export type Fact = { value: string; source: FactSource } | null;

export type DispatchFacts = {
  standingInstructions: Fact;
  area: Fact;
  transportName: Fact;
};

export const FACT_SOURCE_LABEL: Record<FactSource, string | null> = {
  saved: null,
  sheet: "From Sheet",
  map: "From Map",
};

export const NOT_RECORDED = "Not recorded";

type Text = string | null | undefined;

function first(...candidates: [Text, FactSource][]): Fact {
  for (const [raw, source] of candidates) {
    const value = raw?.trim();
    if (value) return { value, source };
  }
  return null;
}

export function dispatchFacts(input: {
  /** `erp_customer_profiles`, what somebody saved on the account. */
  profile: { standingInstructions: Text; transporter: Text } | null;
  /** `customers.area`. */
  customerArea: Text;
  /** The matching Sales Party sheet rows, the one under the current name first. */
  sheet: { area: Text; standingInstructions: Text; transportDetail: Text }[];
  /** The area the shop's GPS pin falls in. Never a geocoded or typed guess. */
  mapArea: Text;
}): DispatchFacts {
  const { profile, sheet } = input;
  const fromSheet = (key: "area" | "standingInstructions" | "transportDetail") =>
    sheet.map((row): [Text, FactSource] => [row[key], "sheet"]);

  return {
    standingInstructions: first(
      [profile?.standingInstructions, "saved"],
      ...fromSheet("standingInstructions"),
    ),
    area: first([input.customerArea, "saved"], ...fromSheet("area"), [input.mapArea, "map"]),
    transportName: first([profile?.transporter, "saved"], ...fromSheet("transportDetail")),
  };
}

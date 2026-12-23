import { calendarDaysBetween, type CalendarDate } from "../business-date";
import type { Config } from "../config/registry";

/* ---------------------------------------------------------------------------
 * Buying predictability — the ONE place the label is decided.
 *
 * "Predictable / Variable / Unpredictable" says how steady the gaps between a
 * Direct customer's invoiced orders are. It is a statement about the SPREAD of
 * the gaps and never about their average (the average is the buying cycle, in
 * buying-cycle.ts, and the two are shown together).
 *
 * THE MEASURE is the coefficient of variation of the gaps: the standard
 * deviation of the intervals (population form, the same one `cycleConfidence`
 * uses) divided by their mean, as a percentage. It is relative, so three days
 * of wobble on a 30-day cycle is steady and on a 5-day cycle is chaos.
 *
 *   up to `predictableMaxPct` (25)  -> predictable
 *   up to `variableMaxPct`    (50)  -> variable
 *   above that                      -> unpredictable
 *
 * NOT ENOUGH HISTORY is its own answer (null), never a label: with fewer than
 * `buyingPredictability.minOrders` (4) orders, or fewer than two gaps once
 * same-day orders are merged into one purchase, any figure would be an
 * unreliable cycle presented as measured.
 *
 * The caller passes the dates of SUCCESSFUL INVOICED orders only (see
 * services/invoiced-orders.ts). Pure: no I/O, configuration in as arguments.
 * ------------------------------------------------------------------------- */

export type BuyingPredictability = "predictable" | "variable" | "unpredictable";

export { PREDICTABILITY_WORDS, predictabilityText } from "../predictability-labels";

export type PredictabilityConfig = Pick<
  Config,
  | "buyingPredictability.minOrders"
  | "buyingPredictability.predictableMaxPct"
  | "buyingPredictability.variableMaxPct"
  | "buyingCycle.lookbackOrders"
>;

export type PredictabilityResult = {
  /** Null = not enough history. Never a guess. */
  label: BuyingPredictability | null;
  /** Coefficient of variation of the gaps, in whole percent; null with no label. */
  variationPct: number | null;
  /** How many gaps it was measured from. */
  intervalsUsed: number;
};

const NONE: PredictabilityResult = { label: null, variationPct: null, intervalsUsed: 0 };

/** The label for a measured spread (percent). Exported for the screens' key. */
export function labelForVariation(
  pct: number,
  config: Pick<PredictabilityConfig, "buyingPredictability.predictableMaxPct" | "buyingPredictability.variableMaxPct">,
): BuyingPredictability {
  if (pct <= config["buyingPredictability.predictableMaxPct"]) return "predictable";
  if (pct <= config["buyingPredictability.variableMaxPct"]) return "variable";
  return "unpredictable";
}

/** @param orderDates ascending calendar dates of successful invoiced orders. */
export function buyingPredictability(
  orderDates: CalendarDate[],
  config: PredictabilityConfig,
): PredictabilityResult {
  if (orderDates.length < config["buyingPredictability.minOrders"]) return NONE;

  const recent = orderDates.slice(-config["buyingCycle.lookbackOrders"]);
  const gaps: number[] = [];
  for (let i = 1; i < recent.length; i++) {
    const gap = calendarDaysBetween(recent[i - 1], recent[i]);
    // Same-day orders are one purchase split, not a gap of zero.
    if (gap > 0) gaps.push(gap);
  }
  if (gaps.length < 2) return NONE;

  return fromGaps(gaps, config);
}

/** The label from gaps already in days (used by the tests and the requirement's example). */
export function fromGaps(gaps: number[], config: PredictabilityConfig): PredictabilityResult {
  if (gaps.length < 2) return NONE;
  const avg = gaps.reduce((s, v) => s + v, 0) / gaps.length;
  if (avg <= 0) return NONE;
  const variance = gaps.reduce((s, v) => s + (v - avg) ** 2, 0) / gaps.length;
  const pct = (Math.sqrt(variance) / avg) * 100;
  return {
    label: labelForVariation(pct, config),
    variationPct: Math.round(pct),
    intervalsUsed: gaps.length,
  };
}


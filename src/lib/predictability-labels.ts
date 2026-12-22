/* The words for buying predictability. Pure and client-safe (no imports), like
 * customer-health.ts: the screens and the engine read the same sentences. */

export const PREDICTABILITY_WORDS = {
  predictable: "Predictable",
  variable: "Variable",
  unpredictable: "Unpredictable",
} as const;

/**
 * The words a screen shows beside the buying cycle. A null label is said
 * plainly - not enough history - never a guessed rating.
 */
export function predictabilityText(
  label: string | null | undefined,
  variationPct: number | null | undefined,
): string {
  if (!label || !(label in PREDICTABILITY_WORDS)) return "Not enough history to rate";
  const word = PREDICTABILITY_WORDS[label as keyof typeof PREDICTABILITY_WORDS];
  return variationPct === null || variationPct === undefined ? word : `${word} (gaps vary by ${variationPct}%)`;
}

/*
 * How a party is NAMED ON A SCREEN where several share one name.
 *
 * `ANAND TRADERS (Kudal)` and `ANAND TRADERS (Chinchwad)` are two shops, and the
 * picker has to say so. This is a LABEL ONLY: nothing here is ever written back,
 * so the customer master, the billing and delivery party names, the Tally
 * ledger, the GST registration name and the invoice keep the name they were
 * registered under. A caller that stores this string has made a bug.
 *
 * Pure and client-safe — the pop-up is a client component and the same label is
 * wanted by the server-side search that feeds it.
 */

function squeeze(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * The name in capitals, then the verified city in brackets.
 *
 * No city means the name alone — never a guessed one. A name that already ends
 * in that same bracket is returned as it is, so a master that was typed
 * "Anand Traders (Kudal)" is not drawn "(Kudal) (Kudal)".
 */
export function displayPartyName(name: string, city?: string | null): string {
  const base = squeeze(name).toUpperCase();
  const where = squeeze(city ?? "");
  if (!where) return base;
  if (base.endsWith(`(${where.toUpperCase()})`)) return base;
  return `${base} (${where})`;
}

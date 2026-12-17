/* ---------------------------------------------------------------------------
 * WHAT THE PRINTED PURCHASE ORDER SAYS IN WORDS: the total in words, and the
 * terms with their two PO-dependent blanks filled in. Pure. The figures
 * themselves are `poLineFigures` and `poTotals`; nothing here does arithmetic
 * on a PO.
 * ------------------------------------------------------------------------- */

/**
 * The terms as Mahek approved them (Dec 2026), one per line, numbered by
 * position when printed. `{delivery_location}` and `{payment_period}` are
 * filled from the PO. The default of `erp.purchase.poTerms`.
 */
export const DEFAULT_PO_TERMS = [
  "Please supply the above material as per the specifications and quantity mentioned.",
  "Material must be of good quality and match the approved sample / specification.",
  "Material to be supplied with original manufacturer's test certificate (COA) and MSDS, wherever applicable.",
  "Delivery to be made at our {delivery_location} on or before the delivery date mentioned above.",
  "Transport charges: ____________________",
  "Proper packing with intact seals and correct labeling is required.",
  "Any shortage, damage or quality issue must be informed immediately and will be subject to our inspection and acceptance.",
  "Invoice must mention our PO number, item description, batch/lot number and GST details.",
  "Payment will be released as per agreed credit terms ({payment_period}).",
  "Supplier shall ensure compliance with all applicable Indian laws, rules and regulations, including GST, pollution control, and chemical handling regulations.",
  "For hazardous / flammable chemicals, supplier must provide proper MSDS, labeling and transport compliance documents.",
  "Supplier is responsible for safe packing, handling and transportation of material until delivery at our location.",
  "Any deviation in quantity, quality or delivery schedule must be informed in advance and approved by Mahek Marketing India.",
  "Rejected material must be replaced at supplier's cost within reasonable time.",
  "Mahek Marketing India reserves the right to cancel this PO or part thereof in case of non-compliance.",
  "This PO and its terms form part of the agreement between Mahek Marketing India and the supplier.",
  "In case of any dispute, the jurisdiction shall be Mumbai, Maharashtra, India.",
  "Any additional terms as mutually agreed in writing will also apply.",
].join("\n");

/** "Bhiwandi" → "Bhiwandi godown"; a name that already says what the place is keeps it. */
export function deliveryLocation(godown: string): string {
  const name = godown.trim();
  return /\b(godown|factory|warehouse|plant|depot)\b/i.test(name) ? name : `${name} godown`;
}

/**
 * What term 9 says in its brackets. A number of days is a credit period and is
 * counted from receipt; anything else ("Advance", "As agreed") is quoted as the
 * PO states it, because "Advance from the date of receipt" would be false.
 */
export function paymentPeriod(terms: string): string {
  const t = terms.trim();
  const days = /^(\d+)\s*days?(\s+credit)?$/i.exec(t);
  if (days) return `${days[1]} ${days[1] === "1" ? "day" : "days"} from the date of receipt of material and invoice`;
  return t || "as mentioned in this PO";
}

export function poTermLines(template: string, po: { godown: string; paymentTerms: string }): string[] {
  const values: Record<string, string> = {
    delivery_location: deliveryLocation(po.godown),
    payment_period: paymentPeriod(po.paymentTerms),
  };
  return template
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    /* One pass, with a function: a godown named "$1" or "{payment_period}" is printed as typed. */
    .map((l) => l.replace(/\{(delivery_location|payment_period)\}/g, (_, k: string) => values[k]));
}

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function below100(n: number): string {
  return n < 20 ? ONES[n] : [TENS[Math.floor(n / 10)], ONES[n % 10]].filter(Boolean).join(" ");
}

function below1000(n: number): string {
  return [n >= 100 ? `${ONES[Math.floor(n / 100)]} Hundred` : "", below100(n % 100)].filter(Boolean).join(" ");
}

/** A whole number in Indian words: thousand, lakh, crore. Crores past 99 are themselves said in words. */
function indianWords(n: number): string {
  if (n === 0) return "Zero";
  const crore = Math.floor(n / 1_00_00_000);
  const lakh = Math.floor(n / 1_00_000) % 100;
  const thousand = Math.floor(n / 1000) % 100;
  return [crore ? `${indianWords(crore)} Crore` : "", lakh ? `${below100(lakh)} Lakh` : "", thousand ? `${below100(thousand)} Thousand` : "", below1000(n % 1000)].filter(Boolean).join(" ");
}

/** 9002000 paise → "Rupees Ninety Thousand Twenty Only". */
export function amountInWords(paise: number): string {
  const whole = Math.round(paise);
  const abs = Math.abs(whole);
  const p = abs % 100;
  const rupees = indianWords((abs - p) / 100);
  return `${whole < 0 ? "Minus " : ""}Rupees ${rupees}${p ? ` and ${below100(p)} Paise` : ""} Only`;
}

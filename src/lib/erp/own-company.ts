/**
 * IS THIS NAME OUR OWN COMPANY?
 *
 * The Sales Party sheet has a "Company Name" column, and on about two hundred
 * parties it says which of OUR companies bills them — "Mahek Marketing India",
 * typed by hand, in half a dozen spellings ("Marekting", "Maketing",
 * "Markting"). It is not the party's registered name. `erp-seed-profiles`
 * copied it onto `customers.company_name`, the handset shows `company_name`
 * in place of the shop name, and a salesman's Performance screen read
 * "Mahek Marketing India" on COLOUR CAMP's ₹10,44,100 target.
 *
 * Pure, and tolerant of the misspellings rather than a list of them: the next
 * row will be spelled some new way. It answers for the whole name only, so a
 * shop whose own name starts with Mahek ("Mahek Paint House") is never ours.
 */
export function isOwnCompanyName(raw: string | null | undefined): boolean {
  const v = (raw ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (!v) return false;
  /* mahek + any spelling of "marketing" + optionally india and a legal suffix. */
  if (/^mahekma[a-z]{0,4}ting(india)?(pvt|private)?(ltd|limited)?$/.test(v)) return true;
  /* Mylac, the other billing name. */
  if (/^mylac(india)?(pvt|private)?(ltd|limited)?$/.test(v)) return true;
  return false;
}

/* ---------------------------------------------------------------------------
 * EXPENSE SUBCATEGORIES are one Masters list, "Expense subcategory", whose
 * values are written `Category=Subcategory` — the same pair form the Short
 * label list already uses — so a manager adds one without a deploy. This file
 * reads that list for one category. Pure and client-safe: the Add expense
 * dialog filters with it as the category changes, and the save checks the
 * same answer on the server.
 * ------------------------------------------------------------------------- */

/** Every subcategory under `category`, in list order. A value without `=`, or under another category, is not one of them. */
export function subcategoriesFor(values: readonly string[], category: string | null): string[] {
  if (!category) return [];
  const want = category.trim().toLowerCase();
  const out: string[] = [];
  for (const v of values) {
    const at = v.indexOf("=");
    if (at <= 0) continue;
    const cat = v.slice(0, at).trim();
    const sub = v.slice(at + 1).trim();
    if (sub && cat.toLowerCase() === want && !out.includes(sub)) out.push(sub);
  }
  return out;
}

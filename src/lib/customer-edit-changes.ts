/**
 * WHAT THE EDIT FORM SENDS FOR THE FIELDS IT WAS OPENED WITH.
 *
 * The form used to post every box back on every save, so a window left open
 * wrote its old name, city or GSTIN over somebody else's newer one, and an
 * untouched credit term was recorded as typed. A field nobody changed is now
 * left out, and `updateCustomer` does not write what it is not sent. A box
 * somebody cleared IS a change, and is sent empty.
 *
 * PURE: the form is a client component.
 */
export const OPENED_FIELDS = ["name", "city", "gstin", "creditTermDays", "leadSource"] as const;

export function withoutUntouched(
  opened: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(current).filter(
      ([key, value]) => !(OPENED_FIELDS as readonly string[]).includes(key) || value !== opened[key],
    ),
  );
}

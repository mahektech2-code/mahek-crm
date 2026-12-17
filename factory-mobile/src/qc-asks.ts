/*
 * Which tests a quality check asks on the phone. The server says per lot
 * (`asks`: the SFG product's own Testing list, or every active test where the
 * product has none) and checks the decision against the same list, so the
 * screen must ask exactly that. An older server sends no `asks`, and then the
 * kit's full list is asked, as before.
 *
 * Pure, so it has tests: the screens import React Native at module scope.
 */

type Lot = { asks?: string[] };

export function testsToAsk(lot: Lot, all: string[]): string[] {
  return lot.asks ?? all;
}

/** A refusal names a test this screen is not showing: the office changed the list after it was loaded. */
export function listHasMoved(lot: Lot, all: string[], refused: string | null | undefined): boolean {
  return !!refused && !testsToAsk(lot, all).includes(refused);
}

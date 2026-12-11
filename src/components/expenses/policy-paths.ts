/* ---------------------------------------------------------------------------
 * WHERE THE EXPENSE POLICY SCREENS LIVE, handed to them by the app drawing them.
 *
 * The same two screens — the list of policies with "who is on which", and one
 * policy's editor — are drawn in the Admin Console and in HRMS, where the HR
 * team keeps them. Their links must stay inside whichever app opened them, so
 * the screens never build an address themselves: the page passes these in.
 *
 * Pure and client-safe.
 * ------------------------------------------------------------------------- */

export type PolicyPaths = {
  /** The list of policies. */
  list: string;
  /** The list, opened on "Who is on which". */
  people: string;
  /** One policy's editor. */
  policy: (id: string) => string;
};

/**
 * The paths under one base address: the list at the base, a policy one
 * segment below it. A server page hands its client screens the BASE — a string
 * crosses that boundary, a function does not — and the screen builds these.
 */
export function policyPaths(base: string): PolicyPaths {
  return {
    list: base,
    people: `${base}?tab=people`,
    policy: (id) => `${base}/${encodeURIComponent(id)}`,
  };
}

/** The refusal on a disabled control, naming everybody who may change a policy. */
export const POLICY_WRITE_REFUSAL =
  "Only the HR team, accounts and administrators may change expense policies.";

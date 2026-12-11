import "server-only";
import { requireUser } from "@/lib/auth";
import { NotPermittedError, canFor, requireCapability } from "@/lib/access-control";
import { hrmsSelf } from "@/lib/hrms/access";
import type { User } from "@/db/schema";

/* ---------------------------------------------------------------------------
 * WHO MAY WRITE THE EXPENSE POLICY — two doors, one answer.
 *
 * `expense.policy.write` is accounts' and the platform administrator's, and it
 * is deliberately not a manager's: the person chasing a target must not write
 * what the chase is allowed to cost. That still holds.
 *
 * The HR TEAM keeps the policy too (Dec 2026, Mahek: everything that is HR's
 * work is created and managed from HRMS). They hold it by holding HRMS's
 * Expense policy screen, which its gate opens only for the HR team — the admin
 * level on the HRMS grant, or somebody granted the HR or payroll power. An
 * HRMS manager never reaches it, so the line above is not crossed.
 *
 * It is not a row in the capability matrix because HRMS's admin level reads
 * the app's manager column there (`can()`), and an HRMS manager must not hold
 * this. The HRMS context already answers "is this the HR team", so it is asked.
 *
 * Every action that writes a policy, an assignment or a hometown asks
 * `requireExpensePolicyWriter`; every page asks `mayWriteExpensePolicy` to
 * decide whether to draw its controls enabled.
 * ------------------------------------------------------------------------- */

/** The HRMS screen key that keeps the expense policy (`hrms.expensePolicy`). */
export const HRMS_EXPENSE_POLICY_KEY = "expensePolicy";

/** Whether the signed-in person keeps the expense policy through HRMS. */
async function keepsItInHrms(): Promise<boolean> {
  const ctx = await hrmsSelf();
  return ctx.screens.has(HRMS_EXPENSE_POLICY_KEY);
}

/** Whether this person — the one signed in — may change expense policies. */
export async function mayWriteExpensePolicy(user: User): Promise<boolean> {
  if (await canFor(user, "expense.policy.write")) return true;
  return keepsItInHrms();
}

/**
 * The gate on every expense-policy write. A refusal goes through
 * `requireCapability`, so it is audited as `access.denied` and raises the same
 * error a missing capability always has.
 */
export async function requireExpensePolicyWriter(): Promise<User> {
  const user = await requireUser();
  if (await mayWriteExpensePolicy(user)) return user;
  await requireCapability("expense.policy.write");
  throw new NotPermittedError("expense.policy.write");
}

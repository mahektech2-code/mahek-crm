import { ExpensePolicyRoute } from "@/components/expenses/expense-policy-route";
import { ADMIN } from "@/lib/admin-routes";
import { mayWriteExpensePolicy } from "@/lib/expense-policy-access";
import { adminContext } from "../../_shell/context";

/**
 * The expense policies, in the Admin Console. The same page HRMS draws at
 * `/hrms/expense-policy` for the HR team — see `ExpensePolicyRoute`.
 */
export default async function ExpensePolicyPage({
  params,
  searchParams,
}: {
  params: Promise<{ tab?: string[] }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const ctx = await adminContext();
  const [{ tab }, query] = await Promise.all([params, searchParams]);
  return (
    <ExpensePolicyRoute
      policyId={tab?.[0]}
      tab={query.tab}
      canWrite={await mayWriteExpensePolicy(ctx.user)}
      base={ADMIN.expensePolicy()}
    />
  );
}

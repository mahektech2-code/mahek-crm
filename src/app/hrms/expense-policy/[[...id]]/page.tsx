import Link from "next/link";
import { PageHeader } from "@/components/ui/primitives";
import { ExpensePolicyRoute } from "@/components/expenses/expense-policy-route";
import { mayWriteExpensePolicy } from "@/lib/expense-policy-access";
import { holdsScreen, hrmsSelf } from "@/lib/hrms/access";
import { hrmsHref, hrmsScreen } from "@/lib/hrms/registry";

export const dynamic = "force-dynamic";
export const metadata = { title: "Expense policy — HRMS — MahekOne" };

/**
 * The expense policies, kept by the HR team in HRMS — every policy, its rules
 * and guidelines, its history, who is on which and each salesman's hometowns.
 * The same page the Admin Console draws (`ExpensePolicyRoute`), with its links
 * kept inside HRMS, writing through the same actions.
 *
 * The HRMS layout has already refused anybody without the app; this asks for
 * the screen, whose gate opens only for the HR team.
 */
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ id?: string[] }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const screen = hrmsScreen("expensePolicy")!;
  const [{ id }, query, ctx] = await Promise.all([params, searchParams, hrmsSelf()]);
  /* Said in words rather than bounced, as every HRMS screen does. */
  if (!holdsScreen(ctx, screen))
    return (
      <div className="px-6 pt-6 pb-10">
        <PageHeader title={screen.label} subtitleShown subtitle="This screen is for the HR team. HR can tell you who looks after it." />
        <Link href="/hrms" className="text-[13px] font-semibold text-brand">
          Back to Home
        </Link>
      </div>
    );
  return (
    <ExpensePolicyRoute
      policyId={id?.[0]}
      tab={query.tab}
      canWrite={await mayWriteExpensePolicy(ctx.user)}
      base={hrmsHref(screen)}
    />
  );
}

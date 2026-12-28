import { NavLink } from "@/components/shell/nav-link";
import { buttonClass } from "@/components/ui/primitives";
import { cashFiltersOf, CashPeopleView } from "@/app/erp/expenses/cash-people";
import { Page } from "@/app/erp/_ui/page-head";
import { requireUser } from "@/lib/auth";
import { requireModule } from "@/lib/access";
import { erpContextFor } from "@/lib/erp/access";
import { cashPeople, cashPeriodOf } from "@/lib/erp/cash-people";
import { erpLink } from "@/lib/erp/registry";
import { today } from "@/lib/erp/screens/common";

export const metadata = { title: "Cash with people - MahekOne Accounts" };
export const dynamic = "force-dynamic";

type Raw = Record<string, string | string[] | undefined>;

/**
 * The ERP's Cash with people, read-only, for the Accounts desk. The same
 * figures and the same rule for who sees them: everybody's for the accountant
 * for Petty Cash and an ERP administrator, a person's own for anybody else.
 * Cash is entered in one place, Petty Cash, which the button opens.
 */
export default async function CashPage({ searchParams }: { searchParams: Promise<Raw> }) {
  const user = await requireUser();
  await requireModule(user.id, "accounts.cash");
  const raw = await searchParams;
  const one = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string) : undefined);
  const ctx = await erpContextFor(user);
  const f = cashFiltersOf(one, cashPeriodOf(one("p")));
  const d = await cashPeople({ id: user.id, approver: ctx.powers.has("approveMoney"), administrator: ctx.administrator }, f, today());
  const href = (set: Record<string, string | null>) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(raw)) if (typeof v === "string") u.set(k, v);
    for (const [k, v] of Object.entries(set)) {
      if (v == null) u.delete(k);
      else u.set(k, v);
    }
    return `/accounts/cash${u.size ? `?${u.toString()}` : ""}`;
  };
  return (
    <Page
      title="Cash with people"
      actions={
        ctx.level && ctx.screens.has("cashPeople") ? (
          <NavLink href={erpLink("cashPeople")} className={buttonClass({ variant: "primary" })}>
            Open Petty Cash
          </NavLink>
        ) : null
      }
    >
      <CashPeopleView d={d} f={f} href={href} openRows={false} />
    </Page>
  );
}

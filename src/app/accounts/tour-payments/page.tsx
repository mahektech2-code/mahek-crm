import { PageHeader } from "@/components/ui/primitives";
import { canFor } from "@/lib/access-control";
import { requireAppForPage } from "@/lib/access";
import { requireUser } from "@/lib/auth";
import { today } from "@/lib/recompute";
import {
  tourAdvances,
  tourExpenseByMonth,
  tourLedgers,
  tourPayments,
} from "@/lib/services/tour-money-service";
import { TourPaymentsScreen } from "./tour-payments-screen";

export const metadata = { title: "Tour payments — Accounts — MahekOne" };
export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await requireUser();
  await requireAppForPage(user.id, "accounts");
  const [ledgers, advances, payments, months, canPay, todayIs] = await Promise.all([
    tourLedgers(),
    tourAdvances(),
    tourPayments(),
    tourExpenseByMonth(),
    canFor(user, "payment.confirm"),
    today(),
  ]);
  return (
    <div className="px-6 pt-6 pb-10">
      <PageHeader title="Tour payments" subtitle="Outstation tour advances and settlements. Local expenses are paid with salary, not here." />
      <TourPaymentsScreen
        ledgers={ledgers}
        advances={advances}
        payments={payments}
        months={months}
        canPay={canPay}
        today={todayIs}
      />
    </div>
  );
}

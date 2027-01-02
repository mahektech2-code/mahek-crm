import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/ui/primitives";
import { holdsScreen, hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenBySlug } from "@/lib/hrms/registry";
import { tourNights } from "@/lib/services/tour-claim-service";
import { tourAdvances, tourHead, tourMoneyRows, tourPayments } from "@/lib/services/tour-money-service";
import { tourRulesFrom } from "@/lib/services/tour-rules-service";
import { expenseLines } from "@/lib/services/expense-claims-service";
import { TourMoneyScreen } from "./tour-money-screen";

export const metadata = { title: "Tour expenses — HRMS — MahekOne" };
export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const screen = hrmsScreenBySlug("tours")!;
  if (!holdsScreen(await hrmsContext(), screen)) notFound();
  const { id } = await params;
  const head = await tourHead(id, await tourRulesFrom());
  if (!head) notFound();
  const [money, lines, advances, payments, nights] = await Promise.all([
    tourMoneyRows({ tourId: id }),
    expenseLines({ tourId: id }),
    tourAdvances({ tourId: id }),
    tourPayments({ tourId: id }),
    tourNights(id),
  ]);
  return (
    <div className="px-6 pt-6 pb-10">
      <Link href="/hrms/tours" className="text-[13px] font-semibold text-brand">
        All tours
      </Link>
      <PageHeader title={`${head.userName} — ${head.cities.join(", ") || "tour"}`} subtitle={`${head.from} to ${head.to}`} />
      <TourMoneyScreen
        tour={head}
        money={money[0] ?? null}
        lines={lines}
        advances={advances}
        payments={payments}
        nights={nights.map((n) => ({
          night: n.night,
          type: n.type as "hotel" | "train" | "bus" | "other",
          hotelName: n.hotelName,
          city: n.city,
          exceptionReason: n.exceptionReason,
        }))}
      />
    </div>
  );
}

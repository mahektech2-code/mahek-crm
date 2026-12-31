import Link from "next/link";
import { PageHeader } from "@/components/ui/primitives";
import { holdsScreen, hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenBySlug } from "@/lib/hrms/registry";
import { schedulerData } from "@/lib/hrms/services/tour-scheduler";
import { ToursScreen } from "./tours-screen";

export const metadata = { title: "Tours — HRMS — MahekOne" };
export const dynamic = "force-dynamic";

export default async function Page() {
  const screen = hrmsScreenBySlug("tours")!;
  if (!holdsScreen(await hrmsContext(), screen))
    return (
      <div className="px-6 pt-6 pb-10">
        <PageHeader title={screen.label} subtitleShown subtitle="This screen is HR's. HR can schedule a tour for you." />
        <Link href="/hrms" className="text-[13px] font-semibold text-brand">
          Back to Home
        </Link>
      </div>
    );
  return (
    <div className="px-6 pt-6 pb-10">
      <PageHeader title={screen.label} subtitle={screen.sub} />
      <ToursScreen data={await schedulerData()} />
    </div>
  );
}

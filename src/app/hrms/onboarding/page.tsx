import Link from "next/link";
import { PageHeader } from "@/components/ui/primitives";
import { nowMs } from "@/lib/format";
import { holdsScreen, hrmsContext } from "@/lib/hrms/access";
import { hrmsScreen } from "@/lib/hrms/registry";
import { onboardingBoard, onboardingDetail } from "@/lib/hrms/services/onboarding-hire";
import { OnboardingScreen } from "../_ui/onboarding-board";

export const dynamic = "force-dynamic";
export const metadata = { title: "Onboarding — HRMS — MahekOne" };

/**
 * The canvas's onboarding board, read from Hire (`services/onboarding-hire.ts`).
 * The HRMS layout has already refused anybody without the app; this asks for
 * the screen, which opens for the HR team. The card picked is in the URL
 * (`?a=`), so the page is drawn on the server and a refresh keeps it.
 */
export default async function Page({ searchParams }: { searchParams: Promise<{ a?: string }> }) {
  const screen = hrmsScreen("onboarding")!;
  const [{ a }, ctx] = await Promise.all([searchParams, hrmsContext()]);
  if (!holdsScreen(ctx, screen))
    return (
      <div className="px-6 pt-6 pb-10">
        <PageHeader title={screen.label} subtitleShown subtitle="This screen is for the HR team. HR can tell you who looks after it." />
        <Link href="/hrms" className="text-[13px] font-semibold text-brand">
          Back to Home
        </Link>
      </div>
    );
  const now = nowMs();
  const board = await onboardingBoard(ctx, now);
  const pick = board.cards.find((c) => c.id === a) ?? board.cards[0] ?? null;
  const detail = pick ? await onboardingDetail(board, pick.id, now) : null;
  return <OnboardingScreen board={board} detail={detail} />;
}

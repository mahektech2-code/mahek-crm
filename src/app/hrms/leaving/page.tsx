import { hrmsContext } from "@/lib/hrms/access";
import { leavingView } from "@/lib/hrms/services/my-exit";
import { LeavingPage } from "../_ui/leaving";

export const dynamic = "force-dynamic";
export const metadata = { title: "Leaving — HRMS — MahekOne" };

/**
 * Leaving, for the employee: give a resignation, and once management has
 * approved the full and final statement, read it, say you have seen it and ask
 * HR about it. Always open to an HRMS holder — it is about their own record
 * and nobody else's.
 */
export default async function Page() {
  const ctx = await hrmsContext();
  return <LeavingPage view={await leavingView(ctx)} />;
}

import type { Metadata } from "next";
import { requireUser } from "@/lib/auth";
import { requireModule } from "@/lib/access";
import { today } from "@/lib/recompute";
import { periodRange, peopleSummary, viewerFor, type Period } from "@/lib/meetings/service";
import { PeopleScreen } from "../_ui/people";

export const metadata: Metadata = { title: "People" };

export default async function MeetingsPeoplePage({ searchParams }: { searchParams: Promise<{ period?: string }> }) {
  const user = await requireUser();
  await requireModule(user.id, "meetings.people");
  const sp = await searchParams;
  const period = (["week", "month", "all"] as const).find((p) => p === sp.period) ?? "week";
  const [day, v] = await Promise.all([today(), viewerFor(user)]);
  const range = period === "all" ? null : periodRange(period as Period, day);
  const rows = await peopleSummary(v, range?.from, range?.to);
  return <PeopleScreen rows={rows} period={period} label={range?.label ?? "Every meeting"} />;
}

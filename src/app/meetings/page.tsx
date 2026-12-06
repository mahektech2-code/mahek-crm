import type { Metadata } from "next";
import { requireUser } from "@/lib/auth";
import { requireModule } from "@/lib/access";
import { nowMs } from "@/lib/format";
import { today } from "@/lib/recompute";
import { overview, viewerFor, type Period } from "@/lib/meetings/service";
import { OverviewScreen } from "./_ui/overview";

export const metadata: Metadata = { title: "Overview" };

const PERIODS: Period[] = ["week", "last", "month"];

export default async function MeetingsOverviewPage({ searchParams }: { searchParams: Promise<{ period?: string }> }) {
  const user = await requireUser();
  await requireModule(user.id, "meetings.overview");
  const sp = await searchParams;
  const period: Period = PERIODS.includes(sp.period as Period) ? (sp.period as Period) : "week";
  const [day, v] = await Promise.all([today(), viewerFor(user)]);
  const o = await overview(v, period, day);
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hourCycle: "h23" }).format(nowMs()));
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  return <OverviewScreen o={o} period={period} today={day} greeting={`${greeting}, ${user.name.split(" ")[0]}`} />;
}

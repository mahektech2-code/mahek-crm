import { requireUser } from "@/lib/auth";
import { today } from "@/lib/recompute";
import { coverFigures, coverList, uncoveredLeaves, type CoverTab } from "@/lib/tasks/cover-service";
import { CoversScreen } from "../../_ui/covers";

export const metadata = { title: "Covers" };

const TABS: CoverTab[] = ["active", "upcoming", "ended", "all"];

/** Covers: whose work is with whom while they are away, and the leave still needing one. The team layout holds the module check. */
export default async function CoversPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireUser();
  const [sp, day] = await Promise.all([searchParams, today()]);
  const asked = String(Array.isArray(sp.tab) ? sp.tab[0] : (sp.tab ?? "active")) as CoverTab;
  const tab = TABS.includes(asked) ? asked : "active";
  const [list, uncovered] = await Promise.all([coverList(user, tab, day), uncoveredLeaves(user, day)]);
  const figures = await coverFigures(user, day, uncovered.filter((u) => u.startsOn <= addDaysIso(day, 7)).length);
  return <CoversScreen rows={list.rows} counts={list.counts} tab={tab} figures={figures} uncovered={uncovered} today={day} />;
}

function addDaysIso(d: string, n: number) {
  return new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

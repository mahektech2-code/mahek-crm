import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { listUserApps } from "@/lib/access";
import { today } from "@/lib/recompute";
import { TASK_APP_LABEL, TASK_FILE_APPS } from "@/lib/tasks/rules";
import { decidableSuggestions, meetingOptions, rosterPeople, suggestionCounts, viewerFor } from "@/lib/meetings/service";
import { SuggestedScreen, type SugTab } from "@/app/meetings/_ui/suggested";
import "@/app/meetings/_ui/meetings.css";

export const metadata: Metadata = { title: "Suggested from meetings" };

const TABS: SugTab[] = ["pending", "added", "dismissed", "all"];

/**
 * TASKS › SUGGESTED — where a meeting's suggestions are decided. The Meetings
 * app reads them out of what was said; nothing lands in anybody's list until
 * whoever logged the meeting, or a Meetings admin, adds it here (or on the
 * meeting itself). It is a Tasks screen because the decision is about Tasks;
 * it opens for whoever holds the Meetings app, since that is who logs them.
 */
export default async function SuggestedPage({ params, searchParams }: { params: Promise<{ status?: string[] }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await requireUser();
  const apps = await listUserApps(user.id);
  if (!apps.includes("meetings")) redirect("/tasks");
  const [{ status }, sp] = await Promise.all([params, searchParams]);
  const tab: SugTab = TABS.includes(status?.[0] as SugTab) ? (status![0] as SugTab) : "pending";
  const v = await viewerFor(user);
  const [rows, counts, people, meetings, day] = await Promise.all([
    decidableSuggestions(v, { status: tab, q: sp.q, personId: sp.person, meetingId: sp.meeting, priority: sp.priority }),
    suggestionCounts(v),
    rosterPeople(),
    meetingOptions(v),
    today(),
  ]);
  return (
    <div data-mt style={{ padding: "24px 24px 96px", maxWidth: 1440, width: "100%", boxSizing: "border-box" }}>
      <SuggestedScreen
        rows={rows}
        tab={tab}
        counts={counts}
        people={people}
        meetings={meetings}
        apps={TASK_FILE_APPS.map((a) => ({ key: a, label: a === "tasks" ? "Tasks (personal)" : TASK_APP_LABEL[a] }))}
        filters={{ q: sp.q ?? "", person: sp.person ?? "", meeting: sp.meeting ?? "", priority: sp.priority ?? "" }}
        today={day}
      />
    </div>
  );
}

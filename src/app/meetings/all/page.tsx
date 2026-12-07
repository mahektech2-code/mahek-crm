import type { Metadata } from "next";
import { requireUser } from "@/lib/auth";
import { requireModule } from "@/lib/access";
import { listMeetings, peopleSummary, viewerFor } from "@/lib/meetings/service";
import { MeetingsList, type ListTab } from "../_ui/meetings-list";

export const metadata: Metadata = { title: "All meetings" };

const TABS: ListTab[] = ["all", "review", "reading", "reviewed"];

export default async function AllMeetingsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await requireUser();
  await requireModule(user.id, "meetings.meetings");
  const sp = await searchParams;
  const v = await viewerFor(user);
  const tab: ListTab = TABS.includes(sp.show as ListTab) ? (sp.show as ListTab) : "all";
  const [rows, people] = await Promise.all([listMeetings(v, { q: sp.q, kind: sp.kind, personId: sp.person }), peopleSummary(v)]);
  return (
    <MeetingsList
      rows={rows}
      tab={tab}
      view={sp.view === "cards" ? "cards" : "table"}
      q={sp.q ?? ""}
      kind={sp.kind ?? ""}
      person={sp.person ?? ""}
      people={people.map((p) => ({ id: p.userId, name: p.name }))}
    />
  );
}

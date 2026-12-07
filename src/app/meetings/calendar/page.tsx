import type { Metadata } from "next";
import { requireUser } from "@/lib/auth";
import { requireModule } from "@/lib/access";
import { today } from "@/lib/recompute";
import { addDaysIso, isIsoDate } from "@/lib/meetings/rules";
import { listMeetings, viewerFor } from "@/lib/meetings/service";
import { CalendarScreen } from "../_ui/calendar";

export const metadata: Metadata = { title: "Calendar" };

/** Monday of the week holding `iso`. */
function mondayOf(iso: string) {
  const dow = (new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7;
  return addDaysIso(iso, -dow);
}

export default async function MeetingsCalendarPage({ searchParams }: { searchParams: Promise<{ week?: string }> }) {
  const user = await requireUser();
  await requireModule(user.id, "meetings.meetings");
  const sp = await searchParams;
  const [day, v] = await Promise.all([today(), viewerFor(user)]);
  const monday = mondayOf(isIsoDate(sp.week) ? sp.week : day);
  const rows = await listMeetings(v, { from: monday, to: addDaysIso(monday, 6) });
  return <CalendarScreen monday={monday} today={day} thisMonday={mondayOf(day)} rows={rows} />;
}

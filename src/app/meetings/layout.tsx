import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { listUserApps, listUserModules } from "@/lib/access";
import { webApps } from "@/lib/apps";
import { getConfig } from "@/lib/config/store";
import { initialsOf } from "@/lib/format";
import { hatForHeader } from "@/lib/hat-for-header";
import { listNotifications } from "@/lib/queries";
import { today } from "@/lib/recompute";
import { TASK_APP_LABEL, TASK_FILE_APPS } from "@/lib/tasks/rules";
import { listMeetings, rosterPeople, suggestionCounts, viewerFor } from "@/lib/meetings/service";
import { PROVIDER_LABEL } from "@/lib/meetings/reader";
import "@/styles/v4-theme.css";
import "./_ui/meetings.css";
import { MeetingsShell, type MeetingsNav } from "./_ui/meetings-shell";

export const metadata: Metadata = { title: { template: "%s · Meetings · MahekOne", default: "Meetings · MahekOne" } };

/**
 * The Meetings app's shell. The grant is checked here as well as on the
 * launcher, and the sidebar draws only the modules this person holds.
 * Suggested tasks are DECIDED in Tasks › Suggested — the row here is a door
 * into that app, with the count of what is waiting for this person.
 */
export default async function MeetingsLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const apps = await listUserApps(user.id);
  if (!apps.includes("meetings")) redirect("/apps");
  const [modules, hat, notifications, day, v, config, roster] = await Promise.all([
    listUserModules(user.id, "meetings"),
    hatForHeader(user, "meetings"),
    listNotifications(user.id),
    today(),
    viewerFor(user),
    getConfig(),
    rosterPeople(),
  ]);
  if (!modules.length) redirect("/apps");
  const held = new Set(modules.map((m) => m.key));
  const [rows, counts] = await Promise.all([listMeetings(v, { limit: 500 }), suggestionCounts(v)]);
  const needReview = rows.filter((m) => m.state === "needs_review").length;

  const nav: MeetingsNav = {
    pinned: held.has("meetings.overview") ? [{ href: "/meetings", label: "Overview", icon: "dashboard", exact: true }] : [],
    groups: [
      ...(held.has("meetings.meetings")
        ? [
            {
              label: "Meetings",
              icon: "doc",
              items: [
                { href: "/meetings/all", label: "All meetings", icon: "doc" },
                { href: "/meetings/calendar", label: "Calendar", icon: "calendar" },
              ],
            },
          ]
        : []),
      {
        label: "Work",
        icon: "checkCircle",
        items: [
          ...(apps.includes("tasks") ? [{ href: "/tasks/suggested", label: "Suggested tasks", icon: "checkCircle" }] : []),
          ...(held.has("meetings.people") ? [{ href: "/meetings/people", label: "People", icon: "people" }] : []),
          ...(held.has("meetings.settings") ? [{ href: "/meetings/settings", label: "AI & settings", icon: "settings" }] : []),
        ],
      },
    ],
  };

  const provider = config["meetings.ai.provider"] === "openai" ? "openai" : "anthropic";
  const model = provider === "openai" ? config["meetings.ai.openaiModel"] : config["meetings.ai.anthropicModel"];
  const aiNote = config["meetings.ai.enabled"]
    ? { title: `Read by ${PROVIDER_LABEL[provider]}`, note: `${model} · suggestions wait for an admin in Tasks` }
    : { title: "AI reading is off", note: "Meetings are saved as written; no tasks are suggested" };

  return (
    <MeetingsShell
      nav={nav}
      counts={{
        "/meetings/all": { n: needReview, late: needReview > 0 },
        "/tasks/suggested": { n: counts.pending, late: counts.pending > 0 },
      }}
      user={{ name: user.name, email: user.email, phone: user.phone, initials: initialsOf(user.name), role: hat.label }}
      hat={hat}
      notifications={notifications}
      apps={webApps(apps)}
      people={roster}
      taskApps={TASK_FILE_APPS.map((a) => ({ key: a, label: a === "tasks" ? "Tasks (personal)" : TASK_APP_LABEL[a] }))}
      today={day}
      aiNote={aiNote}
    >
      {children}
    </MeetingsShell>
  );
}

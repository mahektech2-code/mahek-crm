import "server-only";
import { requireUser } from "@/lib/auth";
import { meetingDetail, viewerFor } from "@/lib/meetings/service";
import type { ImpactItem } from "../types";
import type { ImpactSource } from "../registry";

/* ---------------------------------------------------------------------------
 * A MEETING DELETED takes its words, its summary, its people and the
 * suggestions nobody decided. A task already added from it STAYS — it is
 * somebody's work now — and keeps the note saying which meeting it came from.
 * ------------------------------------------------------------------------- */

export const meetingDeleteImpact: ImpactSource = {
  async authorize(id) {
    const user = await requireUser();
    if (!(await meetingDetail(await viewerFor(user), id))) throw new Error("You can't see this meeting.");
  },

  async report(id) {
    const user = await requireUser();
    const d = await meetingDetail(await viewerFor(user), id);
    if (!d) return null;
    const pending = d.suggestions.filter((s) => s.status === "pending").length;
    const added = d.suggestions.filter((s) => s.status === "added").length;
    const items: ImpactItem[] = [
      { app: "Meetings", label: "meeting", effect: "deleted", count: 1, examples: [`${d.ref} · ${d.title}`] },
      { app: "Meetings", label: "lines of its transcript", effect: "deleted", count: d.lines.length },
      { app: "Meetings", label: d.files.length === 1 ? "file it was read from" : "files it was read from", effect: "deleted", count: d.files.length },
      { app: "Tasks", label: pending === 1 ? "suggested task waiting for review" : "suggested tasks waiting for review", effect: "deleted", count: pending },
      {
        app: "Tasks",
        label: added === 1 ? "task already added from it" : "tasks already added from it",
        effect: "kept",
        count: added,
        note: "They stay in each person's Tasks, and their note still names the meeting.",
      },
    ];
    const blockers = d.canEdit ? [] : ["Only whoever logged this meeting, or a Meetings admin, can delete it."];
    return { title: d.title, verb: "Delete", confirmWord: d.ref, items, blockers };
  },
};

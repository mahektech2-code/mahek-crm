"use server";

import { randomUUID } from "node:crypto";
import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, meetingFiles, meetingPeople, meetings, meetingSuggestions, taskEvents, tasks, users } from "@/db/schema";
import { requireUser } from "@/lib/auth";
import { listUserApps } from "@/lib/access";
import { getConfig, updateSettings } from "@/lib/config/store";
import { confirmImpact } from "@/lib/impact/registry";
import type { ImpactConfirmation } from "@/lib/impact/types";
import { notifyEvent } from "@/lib/notify-event";
import { today } from "@/lib/recompute";
import { err, ok, type Result } from "@/lib/result";
import { createTask } from "@/lib/actions/tasks";
import { canFileUnder, TASK_FILE_APPS, TITLE_MAX } from "@/lib/tasks/rules";
import { createMeeting, fetchLink } from "@/lib/meetings/create";
import { meetingAudit, runRead } from "@/lib/meetings/pipeline";
import { askAboutMeetings } from "@/lib/meetings/reader";
import {
  addProblems,
  firstName,
  isIsoDate,
  isMeetingKind,
  isPriority,
  normaliseTime,
  taskNote,
} from "@/lib/meetings/rules";
import {
  askContext,
  meetingDetail,
  overview,
  readingState,
  suggestionById,
  viewerFor,
  visibleRefs,
  type MeetingDetail,
  type Period,
  type Viewer,
} from "@/lib/meetings/service";

/* ---------------------------------------------------------------------------
 * EVERY WRITE IN THE MEETINGS APP, and the decisions Tasks › Suggested takes.
 *
 * Each asks who the person is in Meetings (`viewerFor`) before it writes,
 * because a server action is a URL. Adding a suggestion goes through the
 * Tasks app's own `createTask`: a suggestion can only become a task somebody
 * could have given by hand — their team, their cover, an app they can open.
 * ------------------------------------------------------------------------- */

const newId = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

function refresh() {
  try {
    revalidatePath("/meetings", "layout");
    revalidatePath("/tasks", "layout");
  } catch {
    /* no request context */
  }
}

async function viewer(): Promise<{ user: Awaited<ReturnType<typeof requireUser>>; v: Viewer } | null> {
  const user = await requireUser();
  const apps = await listUserApps(user.id);
  const v = await viewerFor(user);
  if (!apps.includes("meetings") && !v.platformAdmin) return null;
  return { user, v };
}

const NO_APP = err("You don't have the Meetings app.", "not_permitted");

/* ------------------------------------------------------------ starting one */

export async function startFromText(input: { text: string; title?: string; heldOn?: string }): Promise<Result<{ id: string; ref: string }>> {
  const who = await viewer();
  if (!who) return NO_APP;
  const text = input.text?.trim() ?? "";
  if (text.length < 20) return err("Paste the notes or transcript first — there is nothing to read yet.", "validation", [{ field: "text", message: "Too short." }]);
  if (text.length > 900_000) return err("That is longer than can be pasted at once. Save it as a file and upload it.", "validation", [{ field: "text", message: "Too long." }]);
  const m = await createMeeting(who.user, { sourceKind: "paste", text, title: input.title, heldOn: input.heldOn });
  refresh();
  return ok(m, `${m.ref} logged — AI is reading it`);
}

export async function startFromLink(input: { url: string; title?: string; heldOn?: string }): Promise<Result<{ id: string; ref: string }>> {
  const who = await viewer();
  if (!who) return NO_APP;
  const got = await fetchLink(input.url ?? "");
  if (!got.ok) return err(got.error, "validation", [{ field: "url", message: got.error }]);
  let attachmentId: string | null = null;
  if (!got.text) {
    const { createAttachment } = await import("@/lib/services/attachment-service");
    const stored = await createAttachment({ filename: got.filename, bytes: got.bytes, declaredType: got.contentType, accepted: ["application/pdf", "image/jpeg", "image/png", "image/webp"], maxSizeMb: 10 });
    if (!stored.ok) return err(stored.error, "validation");
    attachmentId = stored.data.id;
  }
  const m = await createMeeting(who.user, {
    sourceKind: "link",
    text: got.text ?? "",
    sourceUrl: got.url,
    sourceName: got.filename,
    title: input.title,
    heldOn: input.heldOn,
    file: { filename: got.filename, contentType: got.contentType, sizeBytes: got.bytes.byteLength, attachmentId, text: got.text },
  });
  refresh();
  return ok(m, `${m.ref} logged — AI is reading it`);
}

/** How far a reading has got, for the dialog's progress. */
export async function meetingProgress(id: string): Promise<Result<{ aiState: string; aiStage: number; aiError: string | null }>> {
  const who = await viewer();
  if (!who) return NO_APP;
  const s = await readingState(who.v, id);
  return s ? ok(s) : err("That meeting is not there any more.", "not_found");
}

export async function loadMeeting(id: string): Promise<Result<MeetingDetail>> {
  const who = await viewer();
  if (!who) return NO_APP;
  const d = await meetingDetail(who.v, id);
  return d ? ok(d) : err("That meeting is not there, or it isn't one you were in.", "not_found");
}

/* ------------------------------------------------------------ changing one */

export type MeetingPatch = {
  title: string;
  kind: string;
  heldOn: string;
  startsAt: string | null;
  durationMin: number | null;
  place: string | null;
  summary: string | null;
  people: Array<{ name: string; userId: string | null; role: string | null }>;
};

export async function saveMeetingDetails(id: string, patch: MeetingPatch): Promise<Result> {
  const who = await viewer();
  if (!who) return NO_APP;
  const d = await meetingDetail(who.v, id);
  if (!d) return err("That meeting is not there any more.", "not_found");
  if (!d.canEdit) return err("Only whoever logged this meeting, or a Meetings admin, can change it.", "not_permitted");
  const fields: Array<{ field: string; message: string }> = [];
  if (!patch.title.trim()) fields.push({ field: "title", message: "Give it a title." });
  if (!isIsoDate(patch.heldOn)) fields.push({ field: "heldOn", message: "Give the date it was held." });
  if (patch.startsAt && !normaliseTime(patch.startsAt)) fields.push({ field: "startsAt", message: "A time like 15:00." });
  if (patch.durationMin != null && (!Number.isInteger(patch.durationMin) || patch.durationMin < 0 || patch.durationMin > 1440)) fields.push({ field: "durationMin", message: "Minutes, a whole number." });
  if (fields.length) return err(fields[0].message, "validation", fields);
  const ids = [...new Set(patch.people.map((p) => p.userId).filter((x): x is string => !!x))];
  if (ids.length) {
    const found = await db.select({ id: users.id }).from(users).where(inArray(users.id, ids));
    if (found.length !== ids.length) return err("One of those people no longer has an account.", "validation", [{ field: "people", message: "Not found." }]);
  }
  /* "Typed" only where the person changed it: the new-meeting dialog saves the
     AI's own title and date back through here, and marking those as typed
     would stop every later re-read from correcting them. */
  const [was] = await db.select({ title: meetings.title, heldOn: meetings.heldOn, titleGiven: meetings.titleGiven, dateGiven: meetings.dateGiven }).from(meetings).where(eq(meetings.id, id));
  const title = patch.title.trim().slice(0, 200);
  await db.transaction(async (tx) => {
    await tx
      .update(meetings)
      .set({
        title,
        titleGiven: !!was?.titleGiven || title !== was?.title,
        kind: isMeetingKind(patch.kind) ? patch.kind : "internal",
        heldOn: patch.heldOn,
        dateGiven: !!was?.dateGiven || patch.heldOn !== was?.heldOn,
        startsAt: normaliseTime(patch.startsAt),
        durationMin: patch.durationMin || null,
        place: patch.place?.trim() || null,
        summary: patch.summary?.trim() || null,
        updatedAt: new Date(),
      })
      .where(eq(meetings.id, id));
    await tx.delete(meetingPeople).where(eq(meetingPeople.meetingId, id));
    const seen = new Set<string>();
    const rows = patch.people
      .filter((p) => p.name.trim())
      .filter((p) => {
        const k = p.userId ?? `n:${p.name.trim().toLowerCase()}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .map((p, i) => ({ id: newId("mpp"), meetingId: id, seq: i + 1, name: p.name.trim(), userId: p.userId, role: p.role?.trim() || null }));
    if (rows.length) await tx.insert(meetingPeople).values(rows);
  });
  await meetingAudit(who.user.id, id, "meeting.edited", `Details changed by ${firstName(who.user.name)}`);
  refresh();
  return ok(undefined, "Saved");
}

/** The new-meeting dialog's Tasks step: the unticked suggestions are dismissed before anybody sees them in the queue. */
export async function keepSuggestions(meetingId: string, keepIds: string[]): Promise<Result<{ dismissed: number }>> {
  const who = await viewer();
  if (!who) return NO_APP;
  const d = await meetingDetail(who.v, meetingId);
  if (!d) return err("That meeting is not there any more.", "not_found");
  if (!d.canDecide) return err("Only whoever logged this meeting, or a Meetings admin, can decide its suggestions.", "not_permitted");
  const drop = d.suggestions.filter((s) => s.status === "pending" && !keepIds.includes(s.id)).map((s) => s.id);
  if (drop.length) {
    await db
      .update(meetingSuggestions)
      .set({ status: "dismissed", decidedById: who.user.id, decidedAt: new Date() })
      .where(and(inArray(meetingSuggestions.id, drop), eq(meetingSuggestions.status, "pending")));
    await meetingAudit(who.user.id, meetingId, "meeting.suggestions_unticked", `${drop.length} suggestion${drop.length === 1 ? "" : "s"} unticked when it was saved`);
  }
  refresh();
  return ok({ dismissed: drop.length });
}

export async function rereadMeeting(id: string): Promise<Result> {
  const who = await viewer();
  if (!who) return NO_APP;
  const d = await meetingDetail(who.v, id);
  if (!d) return err("That meeting is not there any more.", "not_found");
  if (!d.canEdit) return err("Only whoever logged this meeting, or a Meetings admin, can have it read again.", "not_permitted");
  if (d.aiState === "reading") return err("It is being read now.", "conflict");
  /* Claimed in one statement, so a double click or two admins start one read,
     not two racing over the same rows. A read stuck past 15 minutes (a deploy
     killed it) may be claimed again. */
  const claimed = await db.execute<{ id: string }>(sql`
    update meetings set ai_state = 'reading', ai_stage = 0, ai_error = null, updated_at = now()
    where id = ${id} and (ai_state <> 'reading' or updated_at < now() - interval '15 minutes')
    returning id`);
  if (!claimed.length) return err("It is being read now.", "conflict");
  await meetingAudit(who.user.id, id, "meeting.reread", `${firstName(who.user.name)} asked AI to read it again`);
  after(() => runRead(id, who.user.id));
  refresh();
  return ok(undefined, "Reading it again — suggestions already decided stay as they are");
}

export async function deleteMeeting(id: string, confirmation: ImpactConfirmation | null): Promise<Result> {
  const who = await viewer();
  if (!who) return NO_APP;
  const d = await meetingDetail(who.v, id);
  if (!d) return err("That meeting is not there any more.", "not_found");
  if (!d.canEdit) return err("Only whoever logged this meeting, or a Meetings admin, can delete it.", "not_permitted");
  const refusal = await confirmImpact("meeting-delete", id, confirmation);
  if (refusal) return refusal;
  await db.insert(auditLog).values({ id: newId("aud"), actorId: who.user.id, action: "meeting.deleted", entityType: "meeting", entityId: id, afterState: { text: `${d.ref} · ${d.title} deleted`, ref: d.ref, title: d.title } as never });
  const files = await db.select({ attachmentId: meetingFiles.attachmentId }).from(meetingFiles).where(eq(meetingFiles.meetingId, id));
  await db.delete(meetings).where(eq(meetings.id, id));
  const att = files.map((f) => f.attachmentId).filter((x): x is string => !!x);
  if (att.length) await db.execute(sql`update attachments set status = 'removed', updated_at = now() where id in (${sql.join(att.map((a) => sql`${a}`), sql`, `)})`).catch(() => {});
  refresh();
  return ok(undefined, `${d.ref} deleted`);
}

/* ------------------------------------------------------------ deciding suggestions */

export type SuggestionEdits = {
  title?: string;
  note?: string | null;
  assigneeId?: string | null;
  dueDate?: string;
  dueTime?: string | null;
  priority?: string;
  app?: string;
  proofRequired?: boolean;
  remarkRequired?: boolean;
  customerId?: string | null;
};

async function decidable(id: string) {
  const who = await viewer();
  if (!who) return { error: NO_APP } as const;
  const s = await suggestionById(who.v, id);
  if (!s) return { error: err("That suggestion is not there any more.", "not_found") } as const;
  if (!s.canDecide) return { error: err("Only whoever logged the meeting, or a Meetings admin, can decide what it suggested.", "not_permitted") } as const;
  return { who, s } as const;
}

/** Add one suggestion to its person's Tasks, with any changes made first. */
export async function addSuggestion(id: string, edits: SuggestionEdits = {}): Promise<Result<{ taskId: string }>> {
  const got = await decidable(id);
  if ("error" in got) return got.error!;
  const { who, s } = got;
  if (s.status !== "pending") return err(s.status === "added" ? "It is already in Tasks." : "It was dismissed. Undo that first.", "conflict");
  const next = {
    title: (edits.title ?? s.title).trim(),
    note: edits.note !== undefined ? edits.note : s.note,
    assigneeId: edits.assigneeId !== undefined ? edits.assigneeId : s.assigneeId,
    dueDate: edits.dueDate ?? s.dueDate,
    dueTime: edits.dueTime !== undefined ? normaliseTime(edits.dueTime) : s.dueTime,
    priority: edits.priority ?? s.priority,
    app: edits.app ?? s.app,
  };
  const problems = addProblems(next, TASK_FILE_APPS);
  if (problems.length) return err(problems[0], "validation");
  if (!canFileUnder(next.app) || !isPriority(next.priority)) return err("Choose where it goes.", "validation");
  const edited = next.title !== s.title || next.assigneeId !== s.assigneeId || next.dueDate !== s.dueDate || next.priority !== s.priority || next.app !== s.app || (next.note ?? null) !== (s.note ?? null) || next.dueTime !== s.dueTime;

  /* Claim it first, so two people pressing Add at once make one task. */
  const claimed = await db
    .update(meetingSuggestions)
    .set({ status: "added", decidedById: who.user.id, decidedAt: new Date(), edited, title: next.title, note: next.note, assigneeId: next.assigneeId, dueDate: next.dueDate, dueTime: next.dueTime, priority: next.priority, app: next.app })
    .where(and(eq(meetingSuggestions.id, id), eq(meetingSuggestions.status, "pending")))
    .returning({ id: meetingSuggestions.id });
  if (!claimed.length) return err("Somebody decided it a moment ago.", "conflict");

  const made = await createTask({
    title: next.title,
    app: next.app,
    dueDate: next.dueDate,
    dueTime: next.dueTime,
    priority: next.priority,
    note: taskNote({ note: next.note, ref: s.meetingRef, title: s.meetingTitle, at: s.at, speaker: s.speaker, quote: s.quote }),
    proofRequired: edits.proofRequired ?? false,
    remarkRequired: edits.remarkRequired ?? true,
    assigneeIds: [next.assigneeId!],
    customerId: edits.customerId ?? null,
  });
  if (!made.ok) {
    await db.update(meetingSuggestions).set({ status: "pending", decidedById: null, decidedAt: null }).where(eq(meetingSuggestions.id, id));
    return err(made.error, made.code, made.fieldErrors);
  }
  const taskId = made.data.ids[0];
  await db.update(meetingSuggestions).set({ taskId }).where(eq(meetingSuggestions.id, id));
  await db.insert(taskEvents).values({ id: newId("tev"), taskId, actorId: who.user.id, kind: "note", body: `Suggested by meeting ${s.meetingRef} · ${s.meetingTitle}.` });
  /* Name whoever actually holds it: a task for somebody away goes to whoever covers for them. */
  const [holder] = await db.select({ assigneeId: tasks.assigneeId }).from(tasks).where(eq(tasks.id, taskId));
  const ids = [...new Set([next.assigneeId!, holder?.assigneeId].filter((x): x is string => !!x))];
  const names = new Map((await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids))).map((u) => [u.id, firstName(u.name)]));
  const meant = names.get(next.assigneeId!) ?? "their";
  const where = holder && holder.assigneeId !== next.assigneeId ? `${names.get(holder.assigneeId) ?? "the cover"}’s Tasks — covering for ${meant}` : `${meant}’s Tasks`;
  await meetingAudit(who.user.id, s.meetingId, "meeting.suggestion_added", `Added to ${where}: ${next.title}`, { suggestionId: id, taskId });
  refresh();
  return ok({ taskId }, `Added to ${where}`);
}

export async function addSuggestions(ids: string[]): Promise<Result<{ added: number; failed: Array<{ id: string; error: string }> }>> {
  const failed: Array<{ id: string; error: string }> = [];
  let added = 0;
  for (const id of [...new Set(ids)].slice(0, 200)) {
    const r = await addSuggestion(id);
    if (r.ok) added++;
    else failed.push({ id, error: r.error });
  }
  if (!added && failed.length) return err(failed[0].error, "validation");
  return ok({ added, failed }, failed.length ? `${added} added · ${failed.length} need a look` : `${added} task${added === 1 ? "" : "s"} added`);
}

export async function dismissSuggestion(id: string): Promise<Result> {
  const got = await decidable(id);
  if ("error" in got) return got.error!;
  const { who, s } = got;
  if (s.status !== "pending") return err("It was already decided.", "conflict");
  await db.update(meetingSuggestions).set({ status: "dismissed", decidedById: who.user.id, decidedAt: new Date() }).where(and(eq(meetingSuggestions.id, id), eq(meetingSuggestions.status, "pending")));
  await meetingAudit(who.user.id, s.meetingId, "meeting.suggestion_dismissed", `Dismissed: ${s.title}`, { suggestionId: id });
  refresh();
  return ok(undefined, "Suggestion dismissed");
}

export async function dismissSuggestions(ids: string[]): Promise<Result<{ dismissed: number }>> {
  let n = 0;
  let last: string | null = null;
  for (const id of [...new Set(ids)].slice(0, 500)) {
    const r = await dismissSuggestion(id);
    if (r.ok) n++;
    else last = r.error;
  }
  if (!n && last) return err(last, "validation");
  return ok({ dismissed: n }, `${n} suggestion${n === 1 ? "" : "s"} dismissed`);
}

/**
 * Put a decision back. A dismissed one simply returns to the queue. An added
 * one takes its task back — only while nobody has touched it (still to do,
 * nothing on its activity but its creation), because past that point it is
 * somebody's work and is changed in Tasks.
 */
export async function undoSuggestion(id: string): Promise<Result> {
  const got = await decidable(id);
  if ("error" in got) return got.error!;
  const { who, s } = got;
  if (s.status === "pending") return ok(undefined, "It is still waiting");
  if (s.status === "added" && s.taskId) {
    const [t] = await db.select({ status: tasks.status, assigneeId: tasks.assigneeId, title: tasks.title, app: tasks.app }).from(tasks).where(eq(tasks.id, s.taskId));
    if (t) {
      /* A task that went straight to somebody covering carries a 'cover' line
         from the moment it was made; that is how it arrived, not a change
         anybody made, so it does not block taking it back. A cover move later
         on does. */
      const [{ n }] = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from task_events e join tasks t on t.id = e.task_id
        where e.task_id = ${s.taskId} and e.kind not in ('created','note')
          and not (e.kind = 'cover' and e.created_at <= t.created_at + interval '1 minute')`);
      if (t.status !== "todo" || Number(n) > 0) return err("That task has been started, moved or closed — change it in Tasks instead.", "conflict");
      await db.insert(auditLog).values({ id: newId("aud"), actorId: who.user.id, action: "task.deleted", entityType: "task", entityId: s.taskId, afterState: { title: t.title, assigneeId: t.assigneeId, reason: "meeting suggestion undone" } as never });
      await db.delete(tasks).where(eq(tasks.id, s.taskId));
      if (t.assigneeId !== who.user.id) {
        await notifyEvent("tasks.task.taken_back", {
          message: { title: `${firstName(who.user.name)} took back a task`, body: t.title, href: "/tasks" },
          to: { assignee: t.assigneeId },
          actorId: who.user.id,
        });
      }
    }
  }
  await db.update(meetingSuggestions).set({ status: "pending", decidedById: null, decidedAt: null, taskId: null }).where(eq(meetingSuggestions.id, id));
  await meetingAudit(who.user.id, s.meetingId, "meeting.suggestion_undone", `Back in the queue: ${s.title}`, { suggestionId: id });
  refresh();
  return ok(undefined, "Back in the queue");
}

/** Change a suggestion without deciding it (the editor's Save). */
export async function editSuggestion(id: string, edits: SuggestionEdits): Promise<Result> {
  const got = await decidable(id);
  if ("error" in got) return got.error!;
  const { s } = got;
  if (s.status !== "pending") return err("It was already decided.", "conflict");
  const set: Partial<typeof meetingSuggestions.$inferInsert> = { edited: true };
  if (edits.title !== undefined) {
    if (!edits.title.trim()) return err("Give the task a title.", "validation", [{ field: "title", message: "Required." }]);
    set.title = edits.title.trim().slice(0, TITLE_MAX);
  }
  if (edits.note !== undefined) set.note = edits.note?.trim() || null;
  if (edits.assigneeId !== undefined) set.assigneeId = edits.assigneeId;
  if (edits.dueDate !== undefined && isIsoDate(edits.dueDate)) set.dueDate = edits.dueDate;
  if (edits.dueTime !== undefined) set.dueTime = normaliseTime(edits.dueTime);
  if (edits.priority !== undefined && isPriority(edits.priority)) set.priority = edits.priority;
  if (edits.app !== undefined && canFileUnder(edits.app)) set.app = edits.app;
  await db.update(meetingSuggestions).set(set).where(eq(meetingSuggestions.id, id));
  refresh();
  return ok(undefined, "Saved");
}

/* ------------------------------------------------------------ asking */

const digestCache = new Map<string, { at: number; text: string }>();

/** "The week in meetings": a short digest of the period's summaries. Cached until a meeting in it changes. */
export async function periodDigest(period: Period): Promise<Result<{ text: string | null; reason?: string }>> {
  const who = await viewer();
  if (!who) return NO_APP;
  const day = await today();
  const o = await overview(who.v, period, day);
  if (!o.meetings.length) return ok({ text: null, reason: "No meetings in this period yet." });
  const [{ stamp }] = await db.execute<{ stamp: string }>(sql`select coalesce(max(updated_at), now())::text as stamp from meetings where id in (${sql.join(o.meetings.map((m) => sql`${m.id}`), sql`, `)})`);
  const key = `${who.v.seesAll ? "all" : who.user.id}:${period}:${day}:${stamp}`;
  const hit = digestCache.get(key);
  if (hit) return ok({ text: hit.text });
  const read = o.meetings.filter((m) => m.summary);
  if (!read.length) return ok({ text: null, reason: "The meetings in this period are still being read." });
  const config = await getConfig();
  const context = read.map((m) => `${m.ref} · ${m.title} (${m.heldOn}): ${m.summary}`).join("\n");
  const a = await askAboutMeetings(config, `Write a digest of these meetings for the owner in three or four sentences — what is behind, what was decided, what is due — without headings or lists. Write dates as words ("Fri 5 Dec"), never as 2026-12-05, and leave out what the notes do not say.`, context);
  if (!a.ok) return ok({ text: null, reason: a.reason });
  digestCache.set(key, { at: Date.now(), text: a.output.answer });
  if (digestCache.size > 200) digestCache.delete(digestCache.keys().next().value!);
  return ok({ text: a.output.answer });
}

export async function askMeetings(question: string): Promise<Result<{ answer: string; refs: Array<{ id: string; ref: string }> }>> {
  const who = await viewer();
  if (!who) return NO_APP;
  const q = question.trim();
  if (!q) return err("Ask a question first.", "validation");
  if (q.length > 600) return err("Ask it in fewer words.", "validation");
  const context = await askContext(who.v);
  if (!context) return ok({ answer: "There are no meetings you can see yet. Add one and ask again.", refs: [] });
  const a = await askAboutMeetings(await getConfig(), q, context);
  if (!a.ok) return err(a.reason, "validation");
  const refs = [...new Set(a.output.refs.map((r) => r.trim().toUpperCase()))];
  const found = await visibleRefs(who.v, refs);
  return ok({ answer: a.output.answer, refs: found });
}

/* ------------------------------------------------------------ settings */

export type MeetingSettings = {
  enabled: boolean;
  provider: "anthropic" | "openai";
  anthropicModel: string;
  openaiModel: string;
  dueDays: number;
  priority: string;
};

export async function saveMeetingSettings(next: MeetingSettings): Promise<Result<{ warnings: string[] }>> {
  const who = await viewer();
  if (!who) return NO_APP;
  if (!who.v.configures) return err("Only a Meetings admin can change how meetings are read.", "not_permitted");
  const r = await updateSettings(
    [
      { key: "meetings.ai.enabled", value: next.enabled },
      { key: "meetings.ai.provider", value: next.provider },
      { key: "meetings.ai.anthropicModel", value: next.anthropicModel.trim() },
      { key: "meetings.ai.openaiModel", value: next.openaiModel.trim() },
      { key: "meetings.suggest.dueDays", value: next.dueDays },
      { key: "meetings.suggest.priority", value: next.priority },
    ],
    who.user.id,
  );
  if (!r.ok) return err(r.error, "validation", r.fields);
  refresh();
  return ok({ warnings: r.warnings }, "Saved");
}

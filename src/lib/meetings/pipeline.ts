import "server-only";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { attachments, auditLog, meetingActions, meetingFiles, meetingLines, meetingPeople, meetings, meetingSuggestions } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { fileStorage } from "@/lib/storage";
import { loadStaffResolver } from "@/lib/services/person-identity-service";
import { notifyEvent } from "@/lib/notify-event";
import { today } from "@/lib/recompute";
import { canFileUnder, TITLE_MAX } from "@/lib/tasks/rules";
import { readMeeting, transcribe, type ReadOutput } from "./reader";
import { rosterPeople } from "./service";
import { alreadyDecided, dueFor, isConfidence, isIsoDate, isMeetingKind, isPriority, LINES_MAX, normaliseTime, parseLines, READ_STAGES, type Line } from "./rules";

/* ---------------------------------------------------------------------------
 * READING A MEETING, START TO FINISH — after the person who logged it has
 * their answer. The dialog polls `ai_stage` and shows each stage as it is
 * reached; closing the dialog changes nothing, and the meeting appears in the
 * list as "AI reading" until it is done.
 *
 * What AI answered is written in ONE transaction: the meeting's fields, who
 * was there, the action items and the suggestions. A reading that fails
 * leaves the words, says why, and can be tried again (`rereadMeeting`), which
 * replaces what AI wrote — but never a suggestion somebody already decided.
 * ------------------------------------------------------------------------- */

const newId = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

async function stage(id: string, n: number) {
  await db.update(meetings).set({ aiStage: n, updatedAt: new Date() }).where(eq(meetings.id, id));
}

export async function meetingAudit(actorId: string | null, meetingId: string, action: string, text: string, extra: Record<string, unknown> = {}) {
  await db.insert(auditLog).values({ id: newId("aud"), actorId, action, entityType: "meeting", entityId: meetingId, afterState: { text, ...extra } as never });
}

/** The words of a meeting whose source is a stored file with no text yet: transcribed by the model. */
async function wordsFromFile(meetingId: string): Promise<{ text: string; filename: string | null } | null> {
  const [f] = await db
    .select({ id: meetingFiles.id, filename: meetingFiles.filename, text: meetingFiles.text, contentType: meetingFiles.contentType, storedRef: attachments.storedRef })
    .from(meetingFiles)
    .leftJoin(attachments, eq(attachments.id, meetingFiles.attachmentId))
    .where(eq(meetingFiles.meetingId, meetingId))
    .orderBy(meetingFiles.createdAt)
    .limit(1);
  if (!f) return null;
  if (f.text) return { text: f.text, filename: f.filename };
  if (!f.storedRef) return null;
  const config = await getConfig();
  const bytes = new Uint8Array(await fileStorage.read(f.storedRef));
  const t = await transcribe(config, { bytes, contentType: f.contentType }, f.filename);
  if (!t.ok) throw new Error(t.reason);
  await db.update(meetingFiles).set({ text: t.output.text }).where(eq(meetingFiles.id, f.id));
  return { text: t.output.text, filename: f.filename };
}

/** Read one meeting. Never throws: a failure is written on the meeting. */
export async function runRead(meetingId: string, actorId: string): Promise<void> {
  const started = Date.now();
  try {
    const [m] = await db.select().from(meetings).where(eq(meetings.id, meetingId));
    if (!m) return;
    const config = await getConfig();
    await stage(meetingId, 1);

    let text = m.rawText;
    let filename: string | null = m.sourceName;
    if (!text.trim()) {
      const w = await wordsFromFile(meetingId);
      if (!w || !w.text.trim()) throw new Error("There were no words in it to read.");
      text = w.text;
      filename = w.filename;
      await db.update(meetings).set({ rawText: text }).where(eq(meetings.id, meetingId));
    }
    const lines = parseLines(text);
    if (!lines.length) throw new Error("There were no words in it to read.");
    await db.transaction(async (tx) => {
      await tx.delete(meetingLines).where(eq(meetingLines.meetingId, meetingId));
      for (let i = 0; i < lines.length; i += 500) {
        await tx.insert(meetingLines).values(lines.slice(i, i + 500).map((l) => ({ meetingId, seq: l.seq, at: l.at, speaker: l.speaker, body: l.body })));
      }
    });

    if (!config["meetings.ai.enabled"]) {
      await db.update(meetings).set({ aiState: "read", aiStage: READ_STAGES.length, aiError: null, readAt: new Date(), updatedAt: new Date() }).where(eq(meetings.id, meetingId));
      await meetingAudit(actorId, meetingId, "meeting.read", "Saved without AI — reading is switched off");
      return;
    }

    await stage(meetingId, 2);
    const roster = await rosterPeople();
    const day = await today();
    await stage(meetingId, 3);
    const { answer, cut } = await readMeeting(config, {
      lines,
      filename,
      hints: { title: m.title || null, heldOn: m.heldOn },
      roster: roster.map((r) => ({ name: r.name, role: r.role })),
      today: day,
      maxChars: config["meetings.read.maxChars"],
    });
    if (!answer.ok) throw new Error(answer.reason);
    await stage(meetingId, 5);
    const n = await writeReading(meetingId, m.title, m.heldOn, answer.output, lines, config["meetings.suggest.dueDays"], config["meetings.suggest.priority"], {
      provider: answer.provider,
      model: answer.model,
      ms: Date.now() - started,
      keepTitle: m.titleGiven,
      keepDate: m.dateGiven,
    });
    const shortened = cut || lines.length >= LINES_MAX;
    await meetingAudit(actorId, meetingId, "meeting.read", `Read by ${answer.model} — ${n} task${n === 1 ? "" : "s"} suggested${shortened ? " (the text was cut short)" : ""}`);
    if (n > 0 && actorId) {
      await notifyEvent("tasks.meeting.suggestions_ready", {
        message: { title: `${n} suggested task${n === 1 ? "" : "s"} from ${m.ref}`, body: "Waiting in Tasks › Suggested.", href: `/tasks/suggested?meeting=${meetingId}` },
        to: { reader: { userId: actorId, title: `${n} suggested task${n === 1 ? "" : "s"} from ${m.ref}`, body: "Waiting for you in Tasks › Suggested.", href: `/tasks/suggested?meeting=${meetingId}` } },
        actorId,
      }).catch(() => {});
    }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    await db.update(meetings).set({ aiState: "failed", aiError: reason.slice(0, 1000), updatedAt: new Date() }).where(eq(meetings.id, meetingId));
    await meetingAudit(actorId, meetingId, "meeting.read_failed", `AI could not read it: ${reason.slice(0, 200)}`).catch(() => {});
  }
}

/** Write what AI answered. Returns how many suggestions are now pending from this reading. */
async function writeReading(
  meetingId: string,
  title: string,
  heldOn: string,
  out: ReadOutput,
  lines: Line[],
  dueDays: number,
  defaultPriority: string,
  meta: { provider: string; model: string; ms: number; keepTitle: boolean; keepDate: boolean },
): Promise<number> {
  const resolve = await loadStaffResolver();
  const idOf = (account: string, said: string) => {
    for (const name of [account, said]) {
      if (!name?.trim()) continue;
      const m = resolve(name);
      if (m.userId) return m.userId;
    }
    return null;
  };
  const seqs = new Set(lines.map((l) => l.seq));
  const line = (n: number) => (n > 0 && seqs.has(n) ? n : null);
  const held = meta.keepDate || !isIsoDate(out.heldOn) ? heldOn : out.heldOn;

  return db.transaction(async (tx) => {
    await tx
      .update(meetings)
      .set({
        title: meta.keepTitle ? title : out.title.trim() || title || "Untitled meeting",
        kind: isMeetingKind(out.kind) ? out.kind : "internal",
        heldOn: held,
        startsAt: normaliseTime(out.startsAt),
        durationMin: out.durationMin > 0 && out.durationMin < 24 * 60 ? out.durationMin : null,
        place: out.place.trim() || null,
        summary: out.summary.trim() || null,
        topics: out.keyPoints.map((s) => s.trim()).filter(Boolean),
        decisions: out.decisions.map((s) => s.trim()).filter(Boolean),
        risks: out.risks.map((s) => s.trim()).filter(Boolean),
        questions: out.questions.map((s) => s.trim()).filter(Boolean),
        aiState: "read",
        aiStage: READ_STAGES.length,
        aiError: null,
        aiProvider: meta.provider,
        aiModel: meta.model,
        aiMs: meta.ms,
        readAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(meetings.id, meetingId));

    /* People: what AI found, each matched to an account only where the directory is sure. One row per account. */
    await tx.delete(meetingPeople).where(eq(meetingPeople.meetingId, meetingId));
    const seen = new Set<string>();
    const people = out.attendees
      .map((a) => ({ name: a.name.trim(), userId: idOf(a.account, a.name), role: a.role.trim() || null, present: a.present }))
      .filter((p) => p.name && (p.present || p.userId))
      .filter((p) => {
        const k = p.userId ?? `name:${p.name.toLowerCase()}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    if (people.length) {
      await tx.insert(meetingPeople).values(people.map((p, i) => ({ id: newId("mpp"), meetingId, seq: i + 1, name: p.name, userId: p.userId, role: p.role })));
    }

    await tx.delete(meetingActions).where(eq(meetingActions.meetingId, meetingId));
    if (out.actions.length) {
      await tx.insert(meetingActions).values(
        out.actions.slice(0, 200).map((a, i) => ({ id: newId("mac"), meetingId, seq: i + 1, body: a.text.trim(), whoName: a.who.trim() || null, userId: idOf(a.account, a.who), lineSeq: line(a.line) })),
      );
    }

    /* Suggestions: a re-read replaces only what nobody has decided. */
    await tx.execute(sql`delete from meeting_suggestions where meeting_id = ${meetingId} and status = 'pending'`);
    const [{ next }] = await tx.execute<{ next: number }>(sql`select coalesce(max(seq), 0)::int + 1 as next from meeting_suggestions where meeting_id = ${meetingId}`);
    const decided = await tx
      .select({ title: meetingSuggestions.title, assigneeId: meetingSuggestions.assigneeId, lineSeq: meetingSuggestions.lineSeq })
      .from(meetingSuggestions)
      .where(eq(meetingSuggestions.meetingId, meetingId));
    const kept = out.tasks
      .filter((t) => t.title.trim())
      .map((t) => ({ t, assigneeId: idOf(t.account, t.who), lineSeq: line(t.line), title: t.title.trim().slice(0, TITLE_MAX) }))
      .filter((k) => !alreadyDecided(k, decided))
      .slice(0, 60);
    if (kept.length) {
      await tx.insert(meetingSuggestions).values(
        kept.map(({ t, assigneeId, lineSeq, title }, i) => ({
          id: newId("msg"),
          meetingId,
          seq: Number(next) + i,
          title,
          note: t.note.trim() || null,
          assigneeId,
          assigneeName: t.who.trim() || null,
          app: canFileUnder(t.app) ? t.app : "tasks",
          priority: isPriority(t.priority) ? t.priority : defaultPriority,
          dueDate: dueFor(t.due, held, dueDays),
          dueTime: normaliseTime(t.dueTime),
          quote: t.quote.trim() || null,
          lineSeq,
          confidence: isConfidence(t.confidence) ? t.confidence : "medium",
        })),
      );
    }
    return kept.length;
  });
}

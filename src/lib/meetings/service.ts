import "server-only";
import { cache } from "react";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, meetingActions, meetingFiles, meetingLines, meetings, users, type User } from "@/db/schema";
import { isPlatformAdmin, levelInApp } from "@/lib/access-control";
import { TASK_APP_LABEL, type TaskApp } from "@/lib/tasks/rules";
import { calendarDate } from "@/lib/business-date";
import {
  addDaysIso,
  utcDay,
  canConfigure,
  canDecide,
  fileKind,
  initials,
  KIND_LABEL,
  meetingState,
  type AiState,
  type Decider,
  type MeetingState,
  type SuggestionStatus,
} from "./rules";

/* ---------------------------------------------------------------------------
 * EVERY READ IN THE MEETINGS APP, and the suggestions Tasks shows.
 *
 * WHO SEES A MEETING. A Meetings admin and a platform administrator see every
 * meeting. Anybody else holding the app sees the meetings they logged, the
 * ones they were in (matched to their account), and the ones that suggested
 * them a task — a meeting is often about people, and holding the app is not
 * a reason to read every one of them. `visibleSql` is that rule, once.
 * ------------------------------------------------------------------------- */

export type Viewer = Decider & { name: string; seesAll: boolean; configures: boolean };

export const viewerFor = cache(async (user: User): Promise<Viewer> => {
  const [level, platformAdmin] = await Promise.all([levelInApp(user, "meetings"), isPlatformAdmin(user)]);
  const d: Decider = { userId: user.id, meetingsLevel: level, platformAdmin };
  return { ...d, name: user.name, seesAll: platformAdmin || level === "admin", configures: canConfigure(d) };
});

function visibleSql(v: Viewer) {
  if (v.seesAll) return sql`true`;
  return sql`(m.created_by_id = ${v.userId}
    or exists (select 1 from meeting_people p where p.meeting_id = m.id and p.user_id = ${v.userId})
    or exists (select 1 from meeting_suggestions s where s.meeting_id = m.id and s.assignee_id = ${v.userId}))`;
}

/* ------------------------------------------------------------ list rows */

export type PersonChip = { name: string; userId: string | null; initials: string; role: string | null };

export type MeetingRow = {
  id: string;
  ref: string;
  title: string;
  kind: string;
  kindLabel: string;
  heldOn: string;
  startsAt: string | null;
  durationMin: number | null;
  place: string | null;
  sourceKind: string;
  sourceLabel: string;
  sourceTag: string;
  summary: string | null;
  topic: string;
  state: MeetingState;
  pending: number;
  added: number;
  dismissed: number;
  total: number;
  actionCount: number;
  people: PersonChip[];
  createdById: string;
  aiStage: number;
};

type RawRow = {
  id: string;
  ref: string;
  title: string;
  kind: string;
  held_on: string;
  starts_at: string | null;
  duration_min: number | null;
  place: string | null;
  source_kind: string;
  source_name: string | null;
  summary: string | null;
  topics: string[];
  ai_state: AiState;
  ai_stage: number;
  created_by_id: string;
  pending: number;
  added: number;
  dismissed: number;
  actions: number;
  people: Array<{ name: string; user_id: string | null; role: string | null; account: string | null }> | null;
  file_name: string | null;
  file_type: string | null;
};

function sourceOf(r: { source_kind: string; source_name: string | null; file_name: string | null; file_type: string | null }) {
  if (r.source_kind === "paste") return { label: "Pasted text", tag: "Pasted" };
  if (r.source_kind === "link") return { label: r.source_name ?? "A link", tag: "Link" };
  const name = r.file_name ?? r.source_name ?? "A file";
  return { label: name, tag: fileKind(name, r.file_type ?? "") };
}

function toRow(r: RawRow): MeetingRow {
  const src = sourceOf(r);
  const pending = Number(r.pending);
  return {
    id: r.id,
    ref: r.ref,
    title: r.title,
    kind: r.kind,
    kindLabel: KIND_LABEL[r.kind] ?? r.kind,
    heldOn: typeof r.held_on === "string" ? r.held_on.slice(0, 10) : calendarDate(new Date(r.held_on)),
    startsAt: r.starts_at,
    durationMin: r.duration_min,
    place: r.place,
    sourceKind: r.source_kind,
    sourceLabel: src.label,
    sourceTag: src.tag,
    summary: r.summary,
    topic: (r.topics ?? []).slice(0, 3).join(", "),
    state: meetingState(r.ai_state, pending),
    pending,
    added: Number(r.added),
    dismissed: Number(r.dismissed),
    total: pending + Number(r.added) + Number(r.dismissed),
    actionCount: Number(r.actions),
    people: (r.people ?? []).map((p) => {
      const name = p.account ?? p.name;
      return { name, userId: p.user_id, initials: initials(name), role: p.role };
    }),
    createdById: r.created_by_id,
    aiStage: r.ai_stage,
  };
}

/* A reading the server stopped part-way (a restart, a deploy) never finishes: after this long it shows as failed, and can be read again. */
/*
 * Which meetings' suggestions are in the queue: every one except a meeting
 * being read RIGHT NOW (its pending rows are about to be replaced). It used to
 * be `ai_state = 'read'`, which hid the earlier reading's pending suggestions
 * for good when a re-read failed or a deploy killed it mid-way.
 */
const QUEUE_READY = sql`not (m.ai_state = 'reading' and m.updated_at >= now() - interval '15 minutes')`;

const STALE_STATE = sql`(case when m.ai_state = 'reading' and m.updated_at < now() - interval '15 minutes' then 'failed' else m.ai_state end)`;

const ROW_SELECT = sql`
  select m.id, m.ref, m.title, m.kind, m.held_on::text as held_on, m.starts_at, m.duration_min, m.place,
    m.source_kind, m.source_name, m.summary, m.topics, ${STALE_STATE} as ai_state, m.ai_stage, m.created_by_id,
    (select count(*)::int from meeting_suggestions s where s.meeting_id = m.id and s.status = 'pending') as pending,
    (select count(*)::int from meeting_suggestions s where s.meeting_id = m.id and s.status = 'added') as added,
    (select count(*)::int from meeting_suggestions s where s.meeting_id = m.id and s.status = 'dismissed') as dismissed,
    (select count(*)::int from meeting_actions a where a.meeting_id = m.id) as actions,
    (select json_agg(json_build_object('name', p.name, 'user_id', p.user_id, 'role', p.role, 'account', u.name) order by p.seq)
       from meeting_people p left join users u on u.id = p.user_id where p.meeting_id = m.id) as people,
    (select f.filename from meeting_files f where f.meeting_id = m.id order by f.created_at limit 1) as file_name,
    (select f.content_type from meeting_files f where f.meeting_id = m.id order by f.created_at limit 1) as file_type
  from meetings m`;

export type MeetingFilter = { q?: string; kind?: string; personId?: string; from?: string; to?: string; limit?: number };

export async function listMeetings(v: Viewer, f: MeetingFilter = {}): Promise<MeetingRow[]> {
  const q = f.q?.trim();
  const rows = await db.execute<RawRow>(sql`${ROW_SELECT}
    where ${visibleSql(v)}
      ${f.kind ? sql`and m.kind = ${f.kind}` : sql``}
      ${f.from ? sql`and m.held_on >= ${f.from}::date` : sql``}
      ${f.to ? sql`and m.held_on <= ${f.to}::date` : sql``}
      ${f.personId ? sql`and (exists (select 1 from meeting_people p where p.meeting_id = m.id and p.user_id = ${f.personId}) or exists (select 1 from meeting_suggestions s where s.meeting_id = m.id and s.assignee_id = ${f.personId}))` : sql``}
      ${
        q
          ? sql`and (m.title ilike ${"%" + q + "%"} or m.ref ilike ${"%" + q + "%"} or coalesce(m.summary,'') ilike ${"%" + q + "%"}
              or exists (select 1 from meeting_people p left join users u on u.id = p.user_id where p.meeting_id = m.id and (p.name ilike ${"%" + q + "%"} or coalesce(u.name,'') ilike ${"%" + q + "%"})))`
          : sql``
      }
    order by m.held_on desc, m.starts_at desc nulls last, m.created_at desc
    limit ${f.limit ?? 500}`);
  return rows.map(toRow);
}

/* ------------------------------------------------------------ one meeting */

export type SuggestionView = {
  id: string;
  meetingId: string;
  meetingRef: string;
  meetingTitle: string;
  heldOn: string;
  title: string;
  note: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  saidName: string | null;
  initials: string;
  app: string;
  appLabel: string;
  priority: string;
  dueDate: string;
  dueTime: string | null;
  quote: string | null;
  lineSeq: number | null;
  at: string | null;
  speaker: string | null;
  confidence: string;
  status: SuggestionStatus;
  taskId: string | null;
  decidedAt: string | null;
  decidedByName: string | null;
  edited: boolean;
  canDecide: boolean;
};

type RawSug = {
  id: string;
  meeting_id: string;
  ref: string;
  meeting_title: string;
  held_on: string;
  created_by_id: string;
  title: string;
  note: string | null;
  assignee_id: string | null;
  assignee_name: string | null;
  account_name: string | null;
  app: string;
  priority: string;
  due_date: string;
  due_time: string | null;
  quote: string | null;
  line_seq: number | null;
  at: string | null;
  speaker: string | null;
  confidence: string;
  status: SuggestionStatus;
  task_id: string | null;
  decided_at: string | null;
  decided_by_name: string | null;
  edited: boolean;
};

const SUG_SELECT = sql`
  select s.id, s.meeting_id, m.ref, m.title as meeting_title, m.held_on::text as held_on, m.created_by_id,
    s.title, s.note, s.assignee_id, s.assignee_name, u.name as account_name, s.app, s.priority,
    s.due_date::text as due_date, s.due_time, s.quote, s.line_seq, l.at, l.speaker, s.confidence, s.status,
    s.task_id, s.decided_at::text as decided_at, d.name as decided_by_name, s.edited
  from meeting_suggestions s
  join meetings m on m.id = s.meeting_id
  left join users u on u.id = s.assignee_id
  left join users d on d.id = s.decided_by_id
  left join meeting_lines l on l.meeting_id = s.meeting_id and l.seq = s.line_seq`;

function toSug(v: Viewer, r: RawSug): SuggestionView {
  const name = r.account_name ?? r.assignee_name;
  return {
    id: r.id,
    meetingId: r.meeting_id,
    meetingRef: r.ref,
    meetingTitle: r.meeting_title,
    heldOn: r.held_on,
    title: r.title,
    note: r.note,
    assigneeId: r.assignee_id,
    assigneeName: r.account_name,
    saidName: r.assignee_name,
    initials: name ? initials(name) : "?",
    app: r.app,
    appLabel: TASK_APP_LABEL[r.app as TaskApp] ?? r.app,
    priority: r.priority,
    dueDate: r.due_date,
    dueTime: r.due_time,
    quote: r.quote,
    lineSeq: r.line_seq,
    at: r.at,
    speaker: r.speaker,
    confidence: r.confidence,
    status: r.status,
    taskId: r.task_id,
    decidedAt: r.decided_at,
    decidedByName: r.decided_by_name,
    edited: r.edited,
    canDecide: canDecide(v, r.created_by_id),
  };
}

export type HistoryItem = { at: string; text: string };

export type MeetingDetail = MeetingRow & {
  summary: string | null;
  keyPoints: string[];
  decisions: string[];
  risks: string[];
  questions: string[];
  lines: Array<{ seq: number; at: string | null; speaker: string | null; body: string; source: boolean }>;
  words: number;
  actions: Array<{ id: string; body: string; whoName: string | null; initials: string; at: string | null; lineSeq: number | null; became: "suggested" | "added" | "dismissed" | "not_suggested" }>;
  suggestions: SuggestionView[];
  files: Array<{ id: string; filename: string; kind: string; contentType: string; sizeBytes: number; attachmentId: string | null; hasText: boolean; createdAt: string }>;
  history: HistoryItem[];
  aiState: AiState;
  aiError: string | null;
  aiProvider: string | null;
  aiModel: string | null;
  readAt: string | null;
  createdAt: string;
  createdByName: string;
  sourceUrl: string | null;
  canDecide: boolean;
  canEdit: boolean;
  rawLength: number;
};

/** One meeting, whole — or null when it does not exist or this person may not see it. */
export async function meetingDetail(v: Viewer, id: string): Promise<MeetingDetail | null> {
  const [row] = await db.execute<RawRow>(sql`${ROW_SELECT} where m.id = ${id} and ${visibleSql(v)}`);
  if (!row) return null;
  const [m] = await db
    .select({
      summary: meetings.summary,
      topics: meetings.topics,
      decisions: meetings.decisions,
      risks: meetings.risks,
      questions: meetings.questions,
      aiState: meetings.aiState,
      aiError: meetings.aiError,
      aiProvider: meetings.aiProvider,
      aiModel: meetings.aiModel,
      readAt: meetings.readAt,
      createdAt: meetings.createdAt,
      sourceUrl: meetings.sourceUrl,
      rawLength: sql<number>`length(${meetings.rawText})`,
      createdByName: users.name,
    })
    .from(meetings)
    .innerJoin(users, eq(users.id, meetings.createdById))
    .where(eq(meetings.id, id));
  const [lines, actions, sugRows, files, audit] = await Promise.all([
    db.select().from(meetingLines).where(eq(meetingLines.meetingId, id)).orderBy(asc(meetingLines.seq)),
    db
      .select({ id: meetingActions.id, body: meetingActions.body, whoName: meetingActions.whoName, lineSeq: meetingActions.lineSeq, account: users.name })
      .from(meetingActions)
      .leftJoin(users, eq(users.id, meetingActions.userId))
      .where(eq(meetingActions.meetingId, id))
      .orderBy(asc(meetingActions.seq)),
    db.execute<RawSug>(sql`${SUG_SELECT} where s.meeting_id = ${id} order by s.seq`),
    db.select().from(meetingFiles).where(eq(meetingFiles.meetingId, id)).orderBy(asc(meetingFiles.createdAt)),
    db
      .select({ at: auditLog.at, after: auditLog.afterState, actor: users.name })
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.actorId))
      .where(and(eq(auditLog.entityType, "meeting"), eq(auditLog.entityId, id)))
      .orderBy(asc(auditLog.at)),
  ]);
  const suggestions = sugRows.map((r) => toSug(v, r));
  const sourceLines = new Set(suggestions.map((s) => s.lineSeq).filter((n): n is number => n != null));
  const lineAt = new Map(lines.map((l) => [l.seq, l.at]));
  const base = toRow(row);
  return {
    ...base,
    summary: m.summary,
    keyPoints: m.topics,
    decisions: m.decisions,
    risks: m.risks,
    questions: m.questions,
    lines: lines.map((l) => ({ seq: l.seq, at: l.at, speaker: l.speaker, body: l.body, source: sourceLines.has(l.seq) })),
    words: lines.reduce((n, l) => n + l.body.split(/\s+/).filter(Boolean).length, 0),
    actions: actions.map((a) => {
      const s = a.lineSeq != null ? suggestions.find((x) => x.lineSeq === a.lineSeq) : undefined;
      const who = a.account ?? a.whoName;
      return {
        id: a.id,
        body: a.body,
        whoName: who,
        initials: who ? initials(who) : "—",
        at: a.lineSeq != null ? (lineAt.get(a.lineSeq) ?? `L${a.lineSeq}`) : null,
        lineSeq: a.lineSeq,
        became: s ? (s.status === "pending" ? "suggested" : s.status) : "not_suggested",
      };
    }),
    suggestions,
    files: files.map((f) => ({
      id: f.id,
      filename: f.filename,
      kind: fileKind(f.filename, f.contentType),
      contentType: f.contentType,
      sizeBytes: f.sizeBytes,
      attachmentId: f.attachmentId,
      hasText: !!f.text,
      createdAt: f.createdAt.toISOString(),
    })),
    history: audit.map((a) => ({ at: (a.at instanceof Date ? a.at : new Date(a.at)).toISOString(), text: ((a.after as { text?: string } | null)?.text ?? "") })).filter((h) => h.text),
    aiState: row.ai_state,
    aiError: row.ai_state === "failed" && m.aiState === "reading" ? "The reading stopped part-way — read it again." : m.aiError,
    aiProvider: m.aiProvider,
    aiModel: m.aiModel,
    readAt: m.readAt ? m.readAt.toISOString() : null,
    createdAt: m.createdAt.toISOString(),
    createdByName: m.createdByName,
    sourceUrl: m.sourceUrl,
    canDecide: canDecide(v, base.createdById),
    canEdit: canDecide(v, base.createdById),
    rawLength: Number(m.rawLength),
  };
}

/** A meeting's reading progress, for the dialog that started it. */
export async function readingState(v: Viewer, id: string): Promise<{ aiState: AiState; aiStage: number; aiError: string | null } | null> {
  const [r] = await db.execute<{ ai_state: AiState; ai_stage: number; ai_error: string | null }>(
    sql`select ${STALE_STATE} as ai_state, m.ai_stage, case when ${STALE_STATE} = 'failed' and m.ai_state = 'reading' then 'The reading stopped part-way — read it again.' else m.ai_error end as ai_error from meetings m where m.id = ${id} and ${visibleSql(v)}`,
  );
  return r ? { aiState: r.ai_state, aiStage: r.ai_stage, aiError: r.ai_error } : null;
}

/* ------------------------------------------------------------ suggestions (Tasks › Suggested) */

export type SuggestionFilter = { status?: SuggestionStatus | "all"; q?: string; personId?: string; meetingId?: string; priority?: string };

/** The suggestions this person may DECIDE — what Tasks › Suggested lists. */
export async function decidableSuggestions(v: Viewer, f: SuggestionFilter = {}): Promise<SuggestionView[]> {
  const q = f.q?.trim();
  const mine = v.platformAdmin || v.meetingsLevel === "admin" ? sql`true` : sql`m.created_by_id = ${v.userId}`;
  const rows = await db.execute<RawSug>(sql`${SUG_SELECT}
    where ${mine}
      ${f.status && f.status !== "all" ? sql`and s.status = ${f.status}` : sql``}
      ${f.personId ? sql`and s.assignee_id = ${f.personId}` : sql``}
      ${f.meetingId ? sql`and s.meeting_id = ${f.meetingId}` : sql``}
      ${f.priority ? sql`and s.priority = ${f.priority}` : sql``}
      ${q ? sql`and (s.title ilike ${"%" + q + "%"} or coalesce(s.quote,'') ilike ${"%" + q + "%"} or coalesce(u.name, s.assignee_name, '') ilike ${"%" + q + "%"})` : sql``}
      and ${QUEUE_READY}
    order by s.due_date asc, m.held_on desc, s.seq
    limit 1000`);
  return rows.map((r) => toSug(v, r));
}

export async function suggestionCounts(v: Viewer): Promise<{ pending: number; added: number; dismissed: number }> {
  const mine = v.platformAdmin || v.meetingsLevel === "admin" ? sql`true` : sql`m.created_by_id = ${v.userId}`;
  const [r] = await db.execute<{ pending: number; added: number; dismissed: number }>(sql`
    select count(*) filter (where s.status = 'pending')::int as pending,
           count(*) filter (where s.status = 'added')::int as added,
           count(*) filter (where s.status = 'dismissed')::int as dismissed
    from meeting_suggestions s join meetings m on m.id = s.meeting_id
    where ${mine} and ${QUEUE_READY}`);
  return r ?? { pending: 0, added: 0, dismissed: 0 };
}

export async function suggestionById(v: Viewer, id: string): Promise<SuggestionView | null> {
  const [r] = await db.execute<RawSug>(sql`${SUG_SELECT} where s.id = ${id}`);
  return r ? toSug(v, r) : null;
}

/* ------------------------------------------------------------ overview */

export type Period = "week" | "last" | "month";

/** Monday-to-Sunday weeks, and the calendar month, around `today`. */
export function periodRange(period: Period, today: string): { from: string; to: string; label: string } {
  const d = new Date(`${today}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  const monday = addDaysIso(today, -dow);
  const fmt = (iso: string, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...opts }).format(new Date(`${iso}T00:00:00Z`));
  if (period === "month") {
    const from = `${today.slice(0, 7)}-01`;
    const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
    const to = addDaysIso(utcDay(next), -1);
    return { from, to, label: fmt(from, { month: "long", year: "numeric" }) };
  }
  const from = period === "last" ? addDaysIso(monday, -7) : monday;
  const to = addDaysIso(from, 6);
  const same = from.slice(0, 7) === to.slice(0, 7);
  return { from, to, label: `${fmt(from, same ? { day: "numeric" } : { day: "numeric", month: "short" })} – ${fmt(to, { day: "numeric", month: "short", year: "numeric" })}` };
}

export type Overview = {
  range: { from: string; to: string; label: string };
  meetings: MeetingRow[];
  tiles: { meetings: number; needReview: number; waiting: number; waitingHigh: number; added: number; dismissed: number; total: number; suggested: number };
  review: MeetingRow[];
  decisions: Array<{ text: string; ref: string; id: string }>;
  today: MeetingRow[];
  load: Array<{ userId: string; name: string; added: number; pending: number }>;
};

export async function overview(v: Viewer, period: Period, today: string): Promise<Overview> {
  const range = periodRange(period, today);
  const [inRange, open, todays] = await Promise.all([
    listMeetings(v, { from: range.from, to: range.to }),
    listMeetings(v, { limit: 200 }),
    listMeetings(v, { from: today, to: today }),
  ]);
  const ids = inRange.map((m) => m.id);
  const [decisionRows, load, prio] = await Promise.all([
    ids.length ? db.select({ id: meetings.id, ref: meetings.ref, decisions: meetings.decisions }).from(meetings).where(inArray(meetings.id, ids)).orderBy(desc(meetings.heldOn)) : Promise.resolve([]),
    ids.length
      ? db.execute<{ user_id: string; name: string; added: number; pending: number }>(sql`
          select s.assignee_id as user_id, u.name, count(*) filter (where s.status = 'added')::int as added, count(*) filter (where s.status = 'pending')::int as pending
          from meeting_suggestions s join users u on u.id = s.assignee_id
          where s.meeting_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
          group by s.assignee_id, u.name order by count(*) desc limit 8`)
      : Promise.resolve([]),
    ids.length
      ? db.execute<{ n: number }>(sql`select count(*)::int as n from meeting_suggestions where status = 'pending' and priority in ('urgent','high') and meeting_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`)
      : Promise.resolve([{ n: 0 }]),
  ]);
  const sum = (k: "pending" | "added" | "dismissed" | "total") => inRange.reduce((n, m) => n + m[k], 0);
  return {
    range,
    meetings: inRange,
    tiles: {
      meetings: inRange.length,
      needReview: inRange.filter((m) => m.state === "needs_review").length,
      waiting: sum("pending"),
      waitingHigh: Number(prio[0]?.n ?? 0),
      added: sum("added"),
      dismissed: sum("dismissed"),
      total: sum("total"),
      suggested: sum("total"),
    },
    review: open.filter((m) => m.state === "needs_review").slice(0, 6),
    decisions: decisionRows.flatMap((d) => d.decisions.map((text) => ({ text, ref: d.ref, id: d.id }))).slice(0, 8),
    today: todays.sort((a, b) => (a.startsAt ?? "99").localeCompare(b.startsAt ?? "99")),
    load: load.map((l) => ({ userId: l.user_id, name: l.name, added: Number(l.added), pending: Number(l.pending) })),
  };
}

/* ------------------------------------------------------------ people */

export type PersonRow = { userId: string; name: string; initials: string; role: string; meetings: number; total: number; added: number; pending: number; dismissed: number };

export async function peopleSummary(v: Viewer, from?: string, to?: string): Promise<PersonRow[]> {
  const window = sql`${from ? sql`and m.held_on >= ${from}::date` : sql``} ${to ? sql`and m.held_on <= ${to}::date` : sql``}`;
  const rows = await db.execute<{ user_id: string; name: string; role: string | null; meetings: number; total: number; added: number; pending: number; dismissed: number }>(sql`
    with seen as (select m.id from meetings m where ${visibleSql(v)} ${window}),
    people as (
      select p.user_id from meeting_people p where p.meeting_id in (select id from seen) and p.user_id is not null
      union select s.assignee_id from meeting_suggestions s where s.meeting_id in (select id from seen) and s.assignee_id is not null
    )
    select u.id as user_id, u.name,
      (select p.role from meeting_people p join meetings m on m.id = p.meeting_id where p.user_id = u.id and p.meeting_id in (select id from seen) and p.role is not null order by m.held_on desc limit 1) as role,
      (select count(distinct p.meeting_id)::int from meeting_people p where p.user_id = u.id and p.meeting_id in (select id from seen)) as meetings,
      (select count(*)::int from meeting_suggestions s where s.assignee_id = u.id and s.meeting_id in (select id from seen)) as total,
      (select count(*)::int from meeting_suggestions s where s.assignee_id = u.id and s.status = 'added' and s.meeting_id in (select id from seen)) as added,
      (select count(*)::int from meeting_suggestions s where s.assignee_id = u.id and s.status = 'pending' and s.meeting_id in (select id from seen)) as pending,
      (select count(*)::int from meeting_suggestions s where s.assignee_id = u.id and s.status = 'dismissed' and s.meeting_id in (select id from seen)) as dismissed
    from users u where u.id in (select user_id from people)
    order by total desc, meetings desc, u.name`);
  return rows.map((r) => ({
    userId: r.user_id,
    name: r.name,
    initials: initials(r.name),
    role: r.role ?? "—",
    meetings: Number(r.meetings),
    total: Number(r.total),
    added: Number(r.added),
    pending: Number(r.pending),
    dismissed: Number(r.dismissed),
  }));
}

/* ------------------------------------------------------------ pickers */

/** Every active account, for the roster AI matches names against and the "Assign to" picker. */
export const rosterPeople = cache(async (): Promise<Array<{ id: string; name: string; role: string | null }>> => {
  const rows = await db.execute<{ id: string; name: string; role: string | null }>(sql`
    select u.id, u.name, coalesce(e.position, e.department) as role
    from users u left join employees e on e.id = u.employee_id
    where u.active order by u.name`);
  return rows.map((r) => ({ id: r.id, name: r.name, role: r.role }));
});

/** Context for Ask AI: the visible meetings' summaries, decisions and suggestions, newest first, within a size. */
export async function askContext(v: Viewer, maxChars = 60_000): Promise<string> {
  const rows = await listMeetings(v, { limit: 120 });
  if (!rows.length) return "";
  const ids = rows.map((r) => r.id);
  const [full, sugs] = await Promise.all([
    db.select({ id: meetings.id, decisions: meetings.decisions, risks: meetings.risks, questions: meetings.questions }).from(meetings).where(inArray(meetings.id, ids)),
    db.execute<{ meeting_id: string; title: string; status: string; due: string; who: string | null }>(sql`
      select s.meeting_id, s.title, s.status, s.due_date::text as due, coalesce(u.name, s.assignee_name) as who
      from meeting_suggestions s left join users u on u.id = s.assignee_id
      where s.meeting_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`),
  ]);
  const byId = new Map(full.map((f) => [f.id, f]));
  let out = "";
  for (const r of rows) {
    const f = byId.get(r.id);
    const tasks = sugs.filter((s) => s.meeting_id === r.id).map((s) => `  - ${s.title} — for ${s.who ?? "nobody matched"}, due ${s.due}, ${s.status === "pending" ? "waiting for review" : s.status === "added" ? "in Tasks" : "dismissed"}`);
    const block = [
      `${r.ref} · ${r.title} · ${r.heldOn}${r.startsAt ? ` ${r.startsAt}` : ""} · ${r.kindLabel} · people: ${r.people.map((p) => p.name).join(", ") || "—"}`,
      r.summary ? `Summary: ${r.summary}` : "",
      f?.decisions.length ? `Decisions: ${f.decisions.join("; ")}` : "",
      f?.risks.length ? `Risks: ${f.risks.join("; ")}` : "",
      f?.questions.length ? `Open: ${f.questions.join("; ")}` : "",
      tasks.length ? `Tasks:\n${tasks.join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    if (out.length + block.length > maxChars) break;
    out += `${block}\n\n`;
  }
  return out;
}

export async function meetingOptions(v: Viewer): Promise<Array<{ id: string; label: string }>> {
  const rows = await listMeetings(v, { limit: 200 });
  return rows.map((r) => ({ id: r.id, label: `${r.ref} · ${r.title}` }));
}

/** A meeting file this person may open: its row, if they can see its meeting. */
export async function meetingFileFor(v: Viewer, fileId: string) {
  const [f] = await db.select().from(meetingFiles).where(eq(meetingFiles.id, fileId));
  if (!f) return null;
  const [ok] = await db.execute<{ id: string }>(sql`select m.id from meetings m where m.id = ${f.meetingId} and ${visibleSql(v)}`);
  return ok ? f : null;
}

/** May this person open a file stored under a meeting (attachment parent `meeting`)? */
export async function canReadMeetingFile(user: User, meetingId: string): Promise<boolean> {
  const v = await viewerFor(user);
  if (!v.meetingsLevel && !v.platformAdmin) return false;
  const [ok] = await db.execute<{ id: string }>(sql`select m.id from meetings m where m.id = ${meetingId} and ${visibleSql(v)}`);
  return !!ok;
}

/** The launcher tile and the sidebar: suggestions waiting for this person to decide. */
export async function waitingForMe(user: User): Promise<number> {
  const v = await viewerFor(user);
  return (await suggestionCounts(v)).pending;
}


/** Meeting refs an answer cited, kept only where this person can see the meeting. */
export async function visibleRefs(v: Viewer, refs: string[]): Promise<Array<{ id: string; ref: string }>> {
  if (!refs.length) return [];
  return db.execute<{ id: string; ref: string }>(sql`select m.id, m.ref from meetings m where m.ref in (${sql.join(refs.map((r) => sql`${r}`), sql`, `)}) and ${visibleSql(v)}`);
}

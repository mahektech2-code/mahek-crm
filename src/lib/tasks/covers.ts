/* ---------------------------------------------------------------------------
 * COVERS — the rules, pure.
 *
 * A cover hands one person's work to others for a span of days, for any
 * reason. Where each task goes is decided here and nowhere else, in one order:
 * the task's own pick (the task-by-task step), then the cover's rules in the
 * order they were written, then the main cover. A pick or rule may also KEEP a
 * task with the person who is away (`toId: null`).
 *
 * Which tasks are in it is the window: due on a day the cover runs, or — when
 * the manager said so — already late on the day it starts. A cover with no end
 * date runs until somebody ends it.
 *
 * The service (cover-service.ts) does the reading and the writing; the screen
 * asks the same functions for its preview, so what the wizard shows is what
 * the start will do.
 * ------------------------------------------------------------------------- */

import type { FieldProblem } from "./rules";

export type CoverReason = "leave" | "sick" | "training" | "travel" | "project" | "role_change" | "other";
export type CoverStatus = "scheduled" | "active" | "ended" | "cancelled";
export type CoverOnEnd = "back" | "keep" | "ask";
export type CoverRuleKind = "app" | "customer" | "routine" | "kind";
export type CoverWhy = "main" | "rule" | "pick" | "new" | "routine" | "auto";
export type CoverOutcome = "returned" | "kept" | "done" | "moved_on" | "cancelled";
export type CoverTaskKind = "auto" | "routine" | "assigned" | "self";

export const COVER_REASONS: { key: CoverReason; label: string }[] = [
  { key: "leave", label: "Leave" },
  { key: "sick", label: "Sick / medical" },
  { key: "training", label: "Training" },
  { key: "travel", label: "Travel / field tour" },
  { key: "project", label: "On a project" },
  { key: "role_change", label: "Role change" },
  { key: "other", label: "Other" },
];

export const COVER_REASON_LABEL = Object.fromEntries(COVER_REASONS.map((r) => [r.key, r.label])) as Record<CoverReason, string>;

export const isCoverReason = (v: unknown): v is CoverReason => typeof v === "string" && v in COVER_REASON_LABEL;
export const isOnEnd = (v: unknown): v is CoverOnEnd => v === "back" || v === "keep" || v === "ask";

export const ON_END_LABEL: Record<CoverOnEnd, string> = {
  back: "Unfinished back to the person",
  keep: "Whoever has them keeps them",
  ask: "Decide on the last day",
};

export const KIND_RULE_LABEL: Record<CoverTaskKind, string> = {
  auto: "Automatic task",
  routine: "Routine task",
  assigned: "Given task",
  self: "Their own task",
};

export type CoverRule = { kind: CoverRuleKind; value: string; toId: string | null };
export type CoverPick = { refKind: "task" | "routine"; refId: string; toId: string | null };

/** What a cover needs to know about one task to say where it goes. */
export type CoverTaskFacts = {
  id: string;
  app: string;
  customerId: string | null;
  routineId: string | null;
  kind: CoverTaskKind;
  dueDate: string;
};

export type CoverRouting = { mainCoverId: string; rules: CoverRule[]; picks: CoverPick[] };

/** Where one task goes: a person, or `null` to stay with whoever is away — and why. */
export function coverTarget(routing: CoverRouting, t: CoverTaskFacts): { toId: string | null; why: "pick" | "rule" | "main" } {
  const pick =
    routing.picks.find((p) => p.refKind === "task" && p.refId === t.id) ??
    (t.routineId ? routing.picks.find((p) => p.refKind === "routine" && p.refId === t.routineId) : undefined);
  if (pick) return { toId: pick.toId, why: "pick" };
  for (const r of routing.rules) {
    if (ruleMatches(r, t)) return { toId: r.toId, why: "rule" };
  }
  return { toId: routing.mainCoverId, why: "main" };
}

export function ruleMatches(r: CoverRule, t: CoverTaskFacts): boolean {
  switch (r.kind) {
    case "app":
      return t.app === r.value;
    case "customer":
      return t.customerId === r.value;
    case "routine":
      return t.routineId === r.value;
    case "kind":
      return t.kind === r.value;
  }
}

/* --------------------------------------------------------------- dates */

export type CoverWindow = { startsOn: string; endsOn: string | null; moveLate: boolean };

/** Is a task due on this day inside the cover — on a day it runs, or late when it starts (when late work moves)? */
export function inCoverWindow(w: CoverWindow, dueDate: string): boolean {
  if (dueDate < w.startsOn) return w.moveLate;
  return w.endsOn === null || dueDate <= w.endsOn;
}

/** Does the cover run on this day? */
export function runsOn(w: Pick<CoverWindow, "startsOn" | "endsOn">, day: string): boolean {
  return day >= w.startsOn && (w.endsOn === null || day <= w.endsOn);
}

/** Do two spans of days share any day? A null end is open. */
export function overlaps(a: Pick<CoverWindow, "startsOn" | "endsOn">, b: Pick<CoverWindow, "startsOn" | "endsOn">): boolean {
  return (a.endsOn === null || b.startsOn <= a.endsOn) && (b.endsOn === null || a.startsOn <= b.endsOn);
}

/** What the daily sweep must do to a cover today: start it, end it, both (a cover wholly in the past), or nothing. */
export function coverStep(c: { status: CoverStatus; startsOn: string; endsOn: string | null }, today: string): { start: boolean; end: boolean } {
  if (c.status === "scheduled") {
    const start = c.startsOn <= today;
    return { start, end: start && c.endsOn !== null && c.endsOn < today };
  }
  if (c.status === "active") return { start: false, end: c.endsOn !== null && c.endsOn < today };
  return { start: false, end: false };
}

const DAY_MS = 86_400_000;
const utc = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));

/** Days from a to b, both counted: 1 – 15 Dec is 15. */
export function daysInclusive(a: string, b: string): number {
  return Math.round((utc(b) - utc(a)) / DAY_MS) + 1;
}

/* A calendar day on a UTC midnight, read back by its UTC parts — no stored instant whose zone could be lost. */
function ymd(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

export function addDays(d: string, n: number): string {
  return ymd(utc(d) + n * DAY_MS);
}

/** Every day of a span, for the day strip. Capped, because a cover with no end has no last day. */
export function spanDays(startsOn: string, endsOn: string | null, cap = 31): string[] {
  const n = endsOn ? Math.min(cap, daysInclusive(startsOn, endsOn)) : cap;
  return Array.from({ length: Math.max(0, n) }, (_, i) => addDays(startsOn, i));
}

/** "day 5 of 15", "day 8", or null before it starts. */
export function dayOfCover(c: { startsOn: string; endsOn: string | null }, today: string): { n: number; of: number | null } | null {
  if (today < c.startsOn) return null;
  const last = c.endsOn && today > c.endsOn ? c.endsOn : today;
  return { n: daysInclusive(c.startsOn, last), of: c.endsOn ? daysInclusive(c.startsOn, c.endsOn) : null };
}

/** The quick spans on the When step, as an end date from a start. */
export function quickEnd(startsOn: string, span: "7d" | "15d" | "1m" | "6m"): string {
  if (span === "7d") return addDays(startsOn, 6);
  if (span === "15d") return addDays(startsOn, 14);
  const months = span === "1m" ? 1 : 6;
  const y = Number(startsOn.slice(0, 4));
  const m = Number(startsOn.slice(5, 7)) - 1 + months;
  const d = Number(startsOn.slice(8, 10));
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return addDays(ymd(Date.UTC(y, m, Math.min(d, last))), -1);
}

/* ------------------------------------------------------------ checking */

export type CoverInput = {
  awayId: string;
  reason: string;
  reasonNote?: string | null;
  startsOn: string;
  endsOn: string | null;
  mainCoverId: string;
  onEnd: string;
  rules: CoverRule[];
  picks: CoverPick[];
};

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** What is wrong with a cover as typed — asked by the wizard on each step and again by the action. */
export function coverProblems(i: CoverInput, today: string, opts: { editing?: boolean } = {}): FieldProblem[] {
  const out: FieldProblem[] = [];
  if (!i.awayId) out.push({ field: "awayId", message: "Choose who is away." });
  if (!isCoverReason(i.reason)) out.push({ field: "reason", message: "Choose why." });
  if (i.reason === "other" && !i.reasonNote?.trim()) out.push({ field: "reasonNote", message: "Say what it is." });
  if (!ISO.test(i.startsOn)) out.push({ field: "startsOn", message: "Choose the first day." });
  else if (!opts.editing && i.startsOn < today) out.push({ field: "startsOn", message: "A cover can't start in the past. Start it today." });
  if (i.endsOn !== null && !ISO.test(i.endsOn)) out.push({ field: "endsOn", message: "Choose the last day, or no end date." });
  else if (i.endsOn !== null && ISO.test(i.startsOn) && i.endsOn < i.startsOn) out.push({ field: "endsOn", message: "The last day is before the first." });
  if (!i.mainCoverId) out.push({ field: "mainCoverId", message: "Choose who covers." });
  else if (i.mainCoverId === i.awayId) out.push({ field: "mainCoverId", message: "Somebody can't cover for themselves." });
  if (!isOnEnd(i.onEnd)) out.push({ field: "onEnd", message: "Choose what happens when it ends." });
  for (const r of i.rules) {
    if (!r.value) out.push({ field: "rules", message: "A rule says what it is about." });
    if (r.toId === i.awayId) out.push({ field: "rules", message: "A rule sends work to the person who is away. Choose “Keep with them” instead." });
  }
  for (const p of i.picks) if (p.toId === i.awayId) out.push({ field: "picks", message: "A task is sent to the person who is away. Choose “Keep with them” instead." });
  return out;
}

/* -------------------------------------------------------------- ending */

export type LiveMove = { moveId: string; taskId: string; fromId: string; toId: string; status: string; assigneeId: string; fromActive: boolean };

/**
 * What ending a cover does to each task it moved. A task done while covered
 * stays with whoever did it. One moved on since — handed to somebody else —
 * is no longer the cover's to send back. Of the rest, `back` returns them to
 * their person (unless that person has left), `keep` leaves them.
 */
export function endPlan(moves: LiveMove[], onEnd: "back" | "keep"): { moveId: string; taskId: string; outcome: CoverOutcome; assignTo: string | null }[] {
  return moves.map((m) => {
    if (m.status === "done" || m.status === "missed") return { moveId: m.moveId, taskId: m.taskId, outcome: "done", assignTo: null };
    if (m.assigneeId !== m.toId) return { moveId: m.moveId, taskId: m.taskId, outcome: "moved_on", assignTo: null };
    if (onEnd === "back" && m.fromActive) return { moveId: m.moveId, taskId: m.taskId, outcome: "returned", assignTo: m.fromId };
    return { moveId: m.moveId, taskId: m.taskId, outcome: "kept", assignTo: null };
  });
}

/** How a task came to its cover, in words for the screens. */
export const WHY_LABEL: Record<CoverWhy, string> = {
  main: "Main cover",
  rule: "Rule",
  pick: "Your pick",
  new: "Given while away",
  routine: "Routine",
  auto: "Automatic",
};

export const OUTCOME_LABEL: Record<CoverOutcome, string> = {
  returned: "Sent back",
  kept: "Kept by the cover",
  done: "Done under cover",
  moved_on: "Handed on",
  cancelled: "Cover cancelled",
};

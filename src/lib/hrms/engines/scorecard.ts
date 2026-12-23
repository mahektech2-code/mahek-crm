/* ---------------------------------------------------------------------------
 * THE PERFORMANCE SCORECARD (HRMS PRD §7).
 *
 * One card per person per month. The weights are the PRD's and each card keeps
 * the weights it was scored with, so changing them later never rewrites a month
 * that was already published (effective-dated by snapshot).
 *
 *   Office / back office, HR, accounts  attendance 34 · tasks 33 · accuracy 33
 *   Sales executive                     sales target 60 · attendance 25 · tasks 15
 *   Production Head                     attendance 34 · tasks 33 · production 33
 *   Mixing, blending, refilling, packing, dispatch, helpers   attendance only
 *   Telecaller                          NO CARD — the PRD leaves its weights open
 *
 * A component with nothing to score it — no tasks were due, no result entered,
 * the field app has no figure yet — is DROPPED and its weight shared out among
 * the rest, and the card says so. Scoring it 0 would mark somebody down for
 * something that never happened; scoring it 100 would pay them for it.
 *
 * Tasks: on time 100, late 50, not done 0, and a delay that was not the
 * person's doing is excluded with its reason. Accuracy and production results
 * are never guessed: they are entered with the evidence for them. PURE.
 * ------------------------------------------------------------------------- */

/** "calling" is the telecaller's card type: it has no weights because the PRD leaves them open, so nobody is built a card on it. */
export type RoleKey = "office" | "sales" | "production_head" | "attendance_only" | "calling";
export type ComponentKey = "attendance" | "tasks" | "accuracy" | "salesTarget" | "production";

export const WEIGHTS: Record<Exclude<RoleKey, "calling">, Partial<Record<ComponentKey, number>>> = {
  office: { attendance: 34, tasks: 33, accuracy: 33 },
  sales: { salesTarget: 60, attendance: 25, tasks: 15 },
  production_head: { attendance: 34, tasks: 33, production: 33 },
  attendance_only: { attendance: 100 },
};

export const COMPONENT_LABEL: Record<ComponentKey, string> = {
  attendance: "Attendance",
  tasks: "Tasks",
  accuracy: "Accuracy and results",
  salesTarget: "Sales target",
  production: "Production performance",
};

/** Components a person enters, with the evidence — nothing derives them. */
export const MANUAL: ComponentKey[] = ["accuracy", "production"];

/** Which card a person is scored on, from their Position Type and position. */
export function roleOf(x: { department: string | null | undefined; position: string | null | undefined }): RoleKey {
  const dept = String(x.department ?? "").toLowerCase();
  const pos = String(x.position ?? "").toLowerCase();
  if (/telecall|tele call/.test(pos)) return "calling";
  if (/sales|field/.test(dept) || /sales (executive|officer|manager)|salesman|salesperson/.test(pos)) return "sales";
  if (/production head/.test(pos)) return "production_head";
  if (/mixing|blending|refilling|packing|dispatch|helper|loader/.test(pos)) return "attendance_only";
  return "office";
}

export type Outcome = { score: 100 | 50 | 0; label: "On time" | "Late" | "Not done" };

/**
 * One task's outcome. `dueEnd` and `closedAt` are instants; a task with no due time is due at the end of its day,
 * which the caller states in the zone it means. Done by then: on time. Done later: late. Missed, or still open past
 * its due: not done. Still open and not yet due: not counted (null).
 */
export function taskOutcome(t: { status: string; dueEnd: number; closedAt: number | null; now: number }): Outcome | null {
  if (t.status === "done") return t.closedAt != null && t.closedAt <= t.dueEnd ? { score: 100, label: "On time" } : { score: 50, label: "Late" };
  if (t.status === "missed") return { score: 0, label: "Not done" };
  return t.now > t.dueEnd ? { score: 0, label: "Not done" } : null;
}

export type TaskLine = { id: string; title: string; due: string; outcome: Outcome | null };

/** The tasks component: the mean of the outcomes of the tasks that were due, less those excluded for a reason that is not theirs. */
export function tasksScore(tasks: TaskLine[], excluded: ReadonlySet<string>): { score: number | null; counted: number; excluded: number } {
  const live = tasks.filter((t) => t.outcome && !excluded.has(t.id));
  const gone = tasks.filter((t) => t.outcome && excluded.has(t.id)).length;
  if (!live.length) return { score: null, counted: 0, excluded: gone };
  const mean = live.reduce((a, t) => a + t.outcome!.score, 0) / live.length;
  return { score: Math.round(mean * 10) / 10, counted: live.length, excluded: gone };
}

export type Corrected = { score: number; reason: string; by: string; at: string };
export type Component = {
  key: ComponentKey;
  label: string;
  /** The PRD weight this card was scored with. */
  weight: number;
  /** 0–100, or null where nothing could score it. */
  score: number | null;
  /** Where the figure came from, in words. */
  source: string;
  /** What backs it: the counts, the note somebody wrote, the field app's own sentence. */
  evidence: string;
  /** An upheld appeal replaces the figure; the original stays beside it. */
  corrected?: Corrected;
};

export const effectiveScore = (c: Pick<Component, "score" | "corrected">): number | null => (c.corrected ? c.corrected.score : c.score);

export type Total = { total: number | null; dropped: ComponentKey[]; share: Partial<Record<ComponentKey, number>> };

/** The card's total out of 100: weights of the components that could be scored, restated to sum to 100. */
export function totalOf(components: Component[]): Total {
  const scored = components.filter((c) => effectiveScore(c) != null);
  const dropped = components.filter((c) => effectiveScore(c) == null).map((c) => c.key);
  const weight = scored.reduce((a, c) => a + c.weight, 0);
  if (!weight) return { total: null, dropped, share: {} };
  const share: Partial<Record<ComponentKey, number>> = {};
  let total = 0;
  for (const c of scored) {
    share[c.key] = Math.round((c.weight / weight) * 1000) / 10;
    total += (effectiveScore(c)! * c.weight) / weight;
  }
  return { total: Math.round(total * 10) / 10, dropped, share };
}

/** A card's components for a role, from what each source gave. */
export function componentsFor(role: Exclude<RoleKey, "calling">, parts: Partial<Record<ComponentKey, { score: number | null; source: string; evidence: string }>>): Component[] {
  const w = WEIGHTS[role];
  return (Object.keys(w) as ComponentKey[]).map((key) => {
    const p = parts[key];
    return { key, label: COMPONENT_LABEL[key], weight: w[key]!, score: p?.score == null ? null : Math.max(0, Math.min(100, Math.round(p.score * 10) / 10)), source: p?.source ?? "Nothing recorded yet", evidence: p?.evidence ?? "" };
  });
}

/** Attendance as a score: paid days over the days there were, held at 100 — the same count the bonus and payroll use. */
export function attendanceScore(x: { paidDays: number; days: number }): number | null {
  if (x.days <= 0) return null;
  return Math.round(Math.min(100, (Math.max(0, x.paidDays) / x.days) * 100) * 10) / 10;
}

/* ------------------------------------------------------------- the appeal */

export type AppealStatus = "open" | "upheld" | "rejected";

/** Why an appeal cannot be raised, or null: only on a published card, one open at a time, and in words. */
export function appealRefusal(x: { published: boolean; hasOpen: boolean; body: string; component: string }): { field: "body" | "component" | "state"; message: string } | null {
  if (!x.published) return { field: "state", message: "You can appeal a scorecard once HR has published it." };
  if (x.hasOpen) return { field: "state", message: "You already have an appeal open on this month. HR will answer it here." };
  if (!x.component) return { field: "component", message: "Pick the part you are questioning" };
  if (x.body.trim().length < 5) return { field: "body", message: "Say what you think is wrong, and why" };
  if (x.body.length > 2000) return { field: "body", message: "Keep it under 2,000 characters" };
  return null;
}

/** Why a decision cannot be recorded, or null. Upholding names the corrected figure and says why. */
export function decisionRefusal(x: { uphold: boolean; score: string; note: string }): { field: "score" | "note"; message: string } | null {
  if (!x.note.trim()) return { field: "note", message: x.uphold ? "Say why the figure is changed" : "Say why it stands — they read this" };
  if (!x.uphold) return null;
  const n = Number(x.score);
  if (!x.score.trim() || !Number.isFinite(n) || n < 0 || n > 100) return { field: "score", message: "The corrected figure, 0 to 100" };
  return null;
}

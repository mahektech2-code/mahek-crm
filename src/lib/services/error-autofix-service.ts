import "server-only";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { APP_TIMEZONE, asDate } from "@/lib/business-date";
import { ADMIN } from "@/lib/admin-routes";
import { stamp } from "@/lib/format";
import { notifyEvent } from "@/lib/notify-event";
import { readStructured } from "@/lib/structured-read";
import { confidencePct, commitIsInBuild, isCommitBuild } from "@/lib/feedback-fix";
import { DERIVED_FIGURES, type DerivedFigure } from "@/lib/admin-derived";
import {
  recomputeAllBuyingCycles,
  recomputeAllFollowUpStates,
  recomputeAllOutstanding,
  recomputeOrderSystemHolds,
  recomputeSlowPayers,
} from "@/lib/recompute";
import {
  KIND_HINTS,
  KIND_LABELS,
  countsAgainstFix,
  errorRef,
  isProtected,
  kindByRule,
  nextStep,
  stageOf,
  type AutofixConfig,
  type ErrorKind,
  type NextStep,
  type ProblemState,
} from "@/lib/engines/error-autofix";
import {
  ERROR_READ_SHAPE,
  ERROR_READ_SYSTEM,
  browserOf,
  errorIssueBody,
  errorIssueTitle,
  errorReadPrompt,
  errorReadSchema,
  type ErrorRead,
  type ProblemEvidence,
} from "@/lib/error-fix-issue";
import { gh, githubConnected, linkedPr } from "./github-repo";

/* ---------------------------------------------------------------------------
 * THE ERROR LOOP, wired to the database, the model and GitHub.
 *
 * `engines/error-autofix.ts` decides; this file does. Every entry point —
 * the wake after an occurrence (`wakeProblem`), the hourly sweep
 * (`syncErrorFixes`) and the console's buttons — goes through `advance`,
 * which takes a CLAIM on the problem row first, so two processes, or a wake
 * and the sweep, never act on one problem at once, and then walks the
 * engine's steps until it says wait.
 *
 * What it never does: merge anything, edit a business record (a derived
 * figure is rebuilt by its own function in `lib/recompute.ts`, the one
 * documented way), send a protected problem to Claude, or spend past the
 * day's caps. Every read by a model, every fix requested and every rebuild
 * is an audit row — the caps are counted from them.
 *
 * Nothing here throws at a caller. A model that will not answer, GitHub
 * down, a recompute that fails: each is written to the problem's `last_step`
 * in words, and the next wake or the hourly sweep tries again.
 * ------------------------------------------------------------------------- */

const MINUTE = 60_000;
const CLAIM_MINUTES = 5;

type Row = Record<string, unknown>;
const many = async (q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as Row[];
const str = (v: unknown) => (v == null ? null : String(v));
const ms = (v: unknown) => asDate(v)?.getTime() ?? null;
const numArr = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter(Number.isFinite) : []);
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

/* ---------------------------------------------------------------- loading */

export type Problem = {
  id: number;
  origin: "server" | "browser";
  title: string;
  routePath: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  occurrences: number;
  people: number;
  firstBuild: string | null;
  lastBuild: string | null;
  kind: ErrorKind | null;
  kindById: string | null;
  read: ErrorRead | null;
  readModel: string | null;
  readAt: Date | null;
  protected: boolean;
  issueNumber: number | null;
  issueUrl: string | null;
  issueOpenedAt: Date | null;
  aiFixRequestedAt: Date | null;
  attempts: number;
  prNumber: number | null;
  prUrl: string | null;
  prSeenAt: Date | null;
  prState: "open" | "merged" | "closed" | null;
  prMergedSha: string | null;
  liveBuild: string | null;
  liveAt: Date | null;
  buildsBeforeFix: string[];
  failedPrs: number[];
  resolvedAt: Date | null;
  regressedAt: Date | null;
  rebuiltAt: Date | null;
  notifiedAt: Date | null;
  mutedAt: Date | null;
  checkedAt: Date | null;
  lastStep: string | null;
};

export function shape(r: Row): Problem {
  const d = (v: unknown) => asDate(v);
  return {
    id: Number(r.id),
    origin: r.origin === "browser" ? "browser" : "server",
    title: String(r.title),
    routePath: str(r.route_path),
    firstSeenAt: d(r.first_seen_at) ?? new Date(0),
    lastSeenAt: d(r.last_seen_at) ?? new Date(0),
    occurrences: Number(r.occurrences ?? 0),
    people: Number(r.people ?? 0),
    firstBuild: str(r.first_build),
    lastBuild: str(r.last_build),
    kind: (str(r.kind) as ErrorKind | null) ?? null,
    kindById: str(r.kind_by_id),
    read: (r.read as ErrorRead | null) ?? null,
    readModel: str(r.read_model),
    readAt: d(r.read_at),
    protected: r.protected === true,
    issueNumber: r.issue_number == null ? null : Number(r.issue_number),
    issueUrl: str(r.issue_url),
    issueOpenedAt: d(r.issue_opened_at),
    aiFixRequestedAt: d(r.ai_fix_requested_at),
    attempts: Number(r.attempts ?? 0),
    prNumber: r.pr_number == null ? null : Number(r.pr_number),
    prUrl: str(r.pr_url),
    prSeenAt: d(r.pr_seen_at),
    prState: (str(r.pr_state) as Problem["prState"]) ?? null,
    prMergedSha: str(r.pr_merged_sha),
    liveBuild: str(r.live_build),
    liveAt: d(r.live_at),
    buildsBeforeFix: strArr(r.builds_before_fix),
    failedPrs: numArr(r.failed_prs),
    resolvedAt: d(r.resolved_at),
    regressedAt: d(r.regressed_at),
    rebuiltAt: d(r.rebuilt_at),
    notifiedAt: d(r.notified_at),
    mutedAt: d(r.muted_at),
    checkedAt: d(r.checked_at),
    lastStep: str(r.last_step),
  };
}

const PROBLEM_COLUMNS = sql`p.*, (select count(distinct e.user_id)::int from server_errors e where e.problem_id = p.id) as people`;

export async function getProblem(id: number): Promise<Problem | null> {
  const [r] = await many(sql`select ${PROBLEM_COLUMNS} from error_problems p where p.id = ${id}`);
  return r ? shape(r) : null;
}

export function stateOf(p: Problem): ProblemState {
  const t = (d: Date | null) => d?.getTime() ?? null;
  return {
    kind: p.kind,
    kindByPerson: !!p.kindById,
    ruleKind: p.kind ? null : kindByRule({ origin: p.origin, name: null, message: p.title, cause: null, stack: null }),
    occurrences: p.occurrences,
    people: p.people,
    firstSeenAt: p.firstSeenAt.getTime(),
    lastSeenAt: p.lastSeenAt.getTime(),
    diagnosedAt: t(p.readAt),
    confidence: p.read ? confidencePct(p.read.confidence) : p.readModel === "rule" ? 100 : null,
    rebuild: p.read?.rebuild ?? null,
    protected: p.protected,
    issueNumber: p.issueNumber,
    aiFixRequestedAt: t(p.aiFixRequestedAt),
    prState: p.prState,
    liveAt: t(p.liveAt),
    resolvedAt: t(p.resolvedAt),
    regressedAt: t(p.regressedAt),
    rebuiltAt: t(p.rebuiltAt),
    notifiedAt: t(p.notifiedAt),
    mutedAt: t(p.mutedAt),
    attempts: p.attempts,
  };
}

/** Everything known about the occurrences, for the model and for GitHub. */
async function evidenceOf(p: Problem): Promise<ProblemEvidence> {
  const recent = await many(sql`
    select e.occurred_at, e.origin, e.digest, e.path, e.route_type, e.name, e.message, e.cause, e.stack, e.build, e.user_agent
      from server_errors e
     where e.problem_id = ${p.id}
     order by e.occurred_at desc
     limit 60`);
  const latest = recent.find((r) => r.stack) ?? recent[0] ?? {};
  const uniq = (key: string, f: (v: unknown) => string | null = str) => [...new Set(recent.map((r) => f(r[key])).filter((v): v is string => !!v))];
  return {
    id: p.id,
    origin: p.origin,
    title: p.title,
    routePath: p.routePath,
    paths: uniq("path"),
    routeTypes: uniq("route_type"),
    name: str(latest.name),
    message: str(latest.message),
    cause: str(latest.cause),
    stack: str(latest.stack),
    occurrences: p.occurrences,
    people: p.people,
    firstSeen: stamp(p.firstSeenAt),
    lastSeen: stamp(p.lastSeenAt),
    builds: uniq("build"),
    browsers: uniq("user_agent", (v) => browserOf(str(v))),
    digests: uniq("digest"),
  };
}

/** An occurrence after the fix went live (and after any regression already handled) that counts against it. */
async function hitAfterFix(p: Problem): Promise<boolean> {
  if (!p.liveAt) return false;
  const since = new Date(Math.max(p.liveAt.getTime(), p.regressedAt?.getTime() ?? 0));
  const after = await many(sql`
    select e.origin, e.build, e.occurred_at from server_errors e
     where e.problem_id = ${p.id} and e.occurred_at > ${since.toISOString()}::timestamptz
     order by e.occurred_at desc limit 25`);
  return after.some((r) =>
    countsAgainstFix(
      { origin: r.origin === "browser" ? "browser" : "server", build: str(r.build), at: ms(r.occurred_at) ?? 0 },
      { liveAt: p.liveAt!.getTime(), liveBuild: p.liveBuild, buildsBefore: p.buildsBeforeFix },
    ),
  );
}

/* ------------------------------------------------------------------ caps */

/** Today's model reads and fix requests, from the audit rows each one writes. */
export async function spentToday(): Promise<{ reads: number; fixes: number }> {
  const [r] = await many(sql`
    select count(*) filter (where action = 'error.read_ai')::int as reads,
           count(*) filter (where action = 'error.fix_requested')::int as fixes
      from audit_log
     where entity_type = 'error_problem'
       and at >= (date_trunc('day', now() at time zone ${APP_TIMEZONE}) at time zone ${APP_TIMEZONE})`);
  return { reads: Number(r?.reads ?? 0), fixes: Number(r?.fixes ?? 0) };
}

export async function autofixConfig(): Promise<AutofixConfig & { readLimit: number; fixLimit: number; protectedPaths: string; model: string }> {
  const c = await getConfig();
  return {
    enabled: c["errorFix.enabled"],
    autoFix: c["errorFix.autoFix"],
    autoRebuild: c["errorFix.autoRebuild"],
    minOccurrences: c["errorFix.minOccurrences"],
    confidenceFloor: c["errorFix.confidenceFloor"],
    maxAttempts: c["errorFix.maxAttempts"],
    quietHours: c["errorFix.quietHours"],
    readLimit: c["errorFix.dailyReadLimit"],
    fixLimit: c["errorFix.dailyFixLimit"],
    protectedPaths: c["errorFix.protectedPaths"],
    model: c["errorFix.model"],
  };
}

/* ----------------------------------------------------------- writing it */

async function update(id: number, set: ReturnType<typeof sql>) {
  await db.execute(sql`update error_problems set ${set}, updated_at = now() where id = ${id}`);
}

async function note(id: number, words: string) {
  await update(id, sql`last_step = ${words.slice(0, 500)}`);
}

async function audit(id: number, action: string, actorId: string | null, after: Record<string, unknown> = {}) {
  await db.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId,
    action,
    entityType: "error_problem",
    entityId: String(id),
    afterState: after as never,
  });
}

/** Claim the row for this process. Null: somebody else is working on it. */
async function claim(id: number): Promise<boolean> {
  const got = await many(sql`
    update error_problems set claimed_at = now()
     where id = ${id}
       and (claimed_at is null or claimed_at < now() - make_interval(mins => ${CLAIM_MINUTES}))
    returning id`);
  return got.length > 0;
}

async function release(id: number) {
  await db.execute(sql`update error_problems set claimed_at = null where id = ${id}`);
}

const consoleUrl = (id: number) => {
  const base = process.env.APP_URL?.replace(/\/$/, "");
  return base ? `${base}${ADMIN.errorProblem(id)}` : null;
};

async function platformAdmins(): Promise<string[]> {
  const rows = await many(sql`select u.id from users u where u.active and u.role = 'admin'`);
  return rows.map((r) => String(r.id));
}

/* ------------------------------------------------------------- the steps */

/** Read it: by rule where a rule can tell, else by Claude (or the fallback model). */
async function readProblem(p: Problem, cfg: Awaited<ReturnType<typeof autofixConfig>>, actorId: string | null): Promise<string> {
  const ev = await evidenceOf(p);
  const prot = isProtected({ routePath: p.routePath, path: ev.paths[0] ?? null, stack: ev.stack, message: ev.message }, cfg.protectedPaths);
  const ruled = kindByRule({ origin: p.origin, name: ev.name, message: ev.message, cause: ev.cause, stack: ev.stack });
  if (ruled) {
    const read: ErrorRead = { kind: ruled, summary: KIND_HINTS[ruled], cause: ev.message ?? "", where: p.routePath, steps: [], confidence: 100, rebuild: null };
    await update(p.id, sql`kind = ${p.kindById ? p.kind : ruled}, read = ${JSON.stringify(read)}::jsonb, read_model = 'rule', read_at = now(), protected = ${prot}`);
    await audit(p.id, "error.read_rule", actorId, { kind: ruled });
    return `Read by rule: ${KIND_LABELS[ruled]}.`;
  }
  const { output, model } = await readStructured({
    label: "error-fix",
    system: ERROR_READ_SYSTEM,
    prompt: errorReadPrompt(ev),
    schema: errorReadSchema,
    shapeHint: ERROR_READ_SHAPE,
    model: cfg.model,
  });
  if (!output) {
    await update(p.id, sql`protected = ${prot}`);
    return "No AI model could read it just now — tried again within the hour.";
  }
  const read: ErrorRead = { ...output, confidence: confidencePct(output.confidence), rebuild: output.kind === "stale_data" ? output.rebuild : null };
  await update(
    p.id,
    sql`kind = ${p.kindById ? p.kind : read.kind}, read = ${JSON.stringify(read)}::jsonb, read_model = ${model}, read_at = now(), protected = ${prot}`,
  );
  await audit(p.id, "error.read_ai", actorId, { kind: read.kind, confidence: read.confidence, model });
  return `Read by ${model}: ${KIND_LABELS[read.kind]}, ${Math.round(read.confidence)}% sure.`;
}

/** The issue, opened once; reopened (and told why) when it comes back. */
async function ensureIssue(p: Problem, regression: boolean): Promise<{ ok: true; number: number } | { ok: false; error: string }> {
  const ev = await evidenceOf(p);
  const body = errorIssueBody({
    ...ev,
    read: p.read,
    kind: p.kind ?? "code_bug",
    build: p.lastBuild,
    consoleUrl: consoleUrl(p.id),
    protectedArea: p.protected,
    regression: regression ? { attempt: p.attempts + 1, liveBuild: p.liveBuild, prNumber: p.prNumber } : null,
  });
  if (p.issueNumber) {
    /* The body is the brief Claude reads, so it is brought up to date — and reopened. */
    const res = await gh(`/issues/${p.issueNumber}`, { method: "PATCH", body: { body, state: "open" } });
    if (!res.ok) return { ok: false, error: res.error };
    if (regression) {
      await gh(`/issues/${p.issueNumber}/comments`, {
        method: "POST",
        body: {
          body: `**${errorRef(p.id)} came back after the fix${p.prNumber ? ` in #${p.prNumber}` : ""}.** It happened again on a build that carries it (last seen ${stamp(p.lastSeenAt)}, ${p.occurrences} times in all). The description above is refreshed with the latest evidence. Attempt ${p.attempts + 1}.`,
        },
      });
    }
    return { ok: true, number: p.issueNumber };
  }
  const title = errorIssueTitle(ev);
  let res = await gh("/issues", { method: "POST", body: { title, body, labels: ["error"] } });
  if (!res.ok && res.status === 422) res = await gh("/issues", { method: "POST", body: { title, body } });
  if (!res.ok) return { ok: false, error: res.error };
  const issue = res.json as { number?: number; html_url?: string };
  if (!issue?.number || !issue.html_url) return { ok: false, error: "GitHub did not say which issue it opened." };
  await update(p.id, sql`issue_number = ${issue.number}, issue_url = ${issue.html_url}, issue_opened_at = now()`);
  return { ok: true, number: issue.number };
}

/** The label the fix workflow starts on. Taken off first, so a second attempt fires the workflow again. */
async function labelForClaude(issueNumber: number): Promise<{ ok: true } | { ok: false; error: string }> {
  const label = (await getConfig())["feedbackFix.aiFixLabel"].trim() || "ai-fix";
  await gh(`/issues/${issueNumber}/labels/${encodeURIComponent(label)}`, { method: "DELETE" });
  const res = await gh(`/issues/${issueNumber}/labels`, { method: "POST", body: { labels: [label] } });
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

async function askClaude(p: Problem, regression: boolean, actorId: string | null): Promise<string> {
  const issue = await ensureIssue(p, regression);
  if (!issue.ok) return issue.error;
  const labelled = await labelForClaude(issue.number);
  if (!labelled.ok) return labelled.error;
  /* A new attempt follows a new pull request: the old one is remembered as one that did not hold. */
  const failed = regression && p.prNumber ? [...new Set([...p.failedPrs, p.prNumber])] : p.failedPrs;
  await update(
    p.id,
    sql`ai_fix_requested_at = now(), attempts = attempts + 1, failed_prs = ${JSON.stringify(failed)}::jsonb,
        pr_number = ${regression ? null : p.prNumber}, pr_url = ${regression ? null : p.prUrl}, pr_state = ${regression ? null : p.prState},
        pr_seen_at = ${regression ? null : p.prSeenAt?.toISOString() ?? null}::timestamptz,
        pr_merged_sha = ${regression ? null : p.prMergedSha}, live_at = ${regression ? null : p.liveAt?.toISOString() ?? null}::timestamptz,
        live_build = ${regression ? null : p.liveBuild}, resolved_at = null`,
  );
  await audit(p.id, "error.fix_requested", actorId, { issue: issue.number, attempt: p.attempts + 1, regression });
  return `${actorId ? "Asked" : "Automatically asked"} Claude to write a fix on issue #${issue.number}${regression ? ` (attempt ${p.attempts + 1}, after it came back)` : ""}. A person reviews its pull request before anything is merged.`;
}

const REBUILD: Record<DerivedFigure, () => Promise<unknown>> = {
  outstanding: recomputeAllOutstanding,
  cycles: recomputeAllBuyingCycles,
  followUps: recomputeAllFollowUpStates,
  slowPayers: recomputeSlowPayers,
  orderHolds: recomputeOrderSystemHolds,
};

async function rebuild(p: Problem, figure: string, actorId: string | null): Promise<string> {
  if (!(figure in REBUILD)) return `"${figure}" is not a figure that can be rebuilt.`;
  const started = Date.now();
  await REBUILD[figure as DerivedFigure]();
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  await update(p.id, sql`rebuilt_at = now()`);
  /* The same audit row Data health's button writes, so the two read alike. */
  await db.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId,
    action: "job.rebuild",
    entityType: "derived_figure",
    entityId: figure,
    afterState: { seconds, problem: errorRef(p.id) } as never,
  });
  const label = DERIVED_FIGURES.find((d) => d.id === figure)?.label ?? figure;
  return `${label} rebuilt from the records in ${seconds}s. If the error happens again, it is treated as a code bug.`;
}

async function tellAdmins(p: Problem): Promise<string> {
  const admins = await platformAdmins();
  const kind = p.kind ? KIND_LABELS[p.kind] : "Error";
  await notifyEvent("platform.error.needs_admin", {
    message: {
      title: `${kind}: ${p.title}`.slice(0, 160),
      body: `${errorRef(p.id)} · ${p.read?.summary ?? (p.kind ? KIND_HINTS[p.kind] : "")} Seen ${p.occurrences} times${p.people ? ` by ${p.people} people` : ""}.`.slice(0, 400),
      kind: p.kind === "server_strain" ? "danger" : "warn",
      href: ADMIN.errorProblem(p.id),
    },
    to: { admins },
  });
  await update(p.id, sql`notified_at = now()`);
  return `The administrators were told (${admins.length}).`;
}

async function resolve(p: Problem, actorId: string | null): Promise<string> {
  await update(p.id, sql`resolved_at = now()`);
  await audit(p.id, "error.resolved", actorId, {});
  if (p.issueNumber) {
    await gh(`/issues/${p.issueNumber}/comments`, {
      method: "POST",
      body: { body: `${errorRef(p.id)} has not happened since the fix went live${p.liveBuild ? ` in \`${p.liveBuild.slice(0, 12)}\`` : ""}. Closing — MahekOne reopens this if it comes back.` },
    });
    await gh(`/issues/${p.issueNumber}`, { method: "PATCH", body: { state: "closed", state_reason: "completed" } });
  }
  return "Quiet since the fix went live — resolved, and the issue closed.";
}

async function regress(p: Problem): Promise<string> {
  await update(p.id, sql`regressed_at = now(), resolved_at = null`);
  await audit(p.id, "error.regressed", null, { liveBuild: p.liveBuild, pr: p.prNumber });
  const admins = await platformAdmins();
  await notifyEvent("platform.error.came_back", {
    message: {
      title: `Came back after its fix: ${p.title}`.slice(0, 160),
      body: `${errorRef(p.id)} happened again on a build that carries the fix${p.prNumber ? ` from #${p.prNumber}` : ""}.`,
      kind: "danger",
      href: ADMIN.errorProblem(p.id),
    },
    to: { admins },
  });
  return "Came back on a build that carries the fix.";
}

async function perform(step: NextStep, p: Problem, cfg: Awaited<ReturnType<typeof autofixConfig>>, actorId: string | null): Promise<string> {
  switch (step.do) {
    case "read":
      return readProblem(p, cfg, actorId);
    case "ask_claude":
      return askClaude(p, step.regression, actorId);
    case "open_issue": {
      const r = await ensureIssue(p, false);
      const why =
        step.why === "protected"
          ? "a protected screen — a person decides"
          : step.why === "unsure"
            ? "the read was unsure — a person decides"
            : step.why === "limit"
              ? "today's limit of fixes is used up"
              : "Claude is not asked automatically";
      return r.ok ? `Sent to the developer as issue #${r.number} (${why}).` : r.error;
    }
    case "rebuild":
      return rebuild(p, step.figure, actorId);
    case "tell_admins":
      return tellAdmins(p);
    case "resolve":
      return resolve(p, actorId);
    case "regress":
      return regress(p);
    case "escalate_to_code":
      await update(p.id, sql`kind = 'code_bug'`);
      await audit(p.id, "error.escalated", null, { from: p.kind });
      return p.kind === "stale_data"
        ? "The figure went wrong again after its rebuild — the code that keeps it is wrong. Now a code bug."
        : "A signed-in person hit it — a screen sends what the code refuses. Now a code bug.";
    case "wait":
      return step.why;
  }
}

/**
 * Walk the engine's steps for one problem until it says wait. Claimed first;
 * at most four steps, so a mistake in the rules cannot loop.
 */
export async function advance(id: number, actorId: string | null = null): Promise<{ steps: string[] }> {
  const steps: string[] = [];
  if (!(await claim(id))) return { steps: ["Being worked on already."] };
  try {
    const cfg = await autofixConfig();
    const connected = await githubConnected();
    for (let i = 0; i < 4; i++) {
      const p = await getProblem(id);
      if (!p) break;
      const spent = await spentToday();
      const step = nextStep(stateOf(p), {
        now: Date.now(),
        config: cfg,
        githubConnected: connected,
        triagesLeft: cfg.readLimit - spent.reads,
        fixesLeft: cfg.fixLimit - spent.fixes,
        hitAfterFix: await hitAfterFix(p),
      });
      let words: string;
      try {
        words = await perform(step, p, cfg, actorId);
      } catch (e) {
        words = `${step.do} failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 400);
        console.error(`[error-autofix] ${errorRef(id)}`, words);
        await note(id, words);
        steps.push(words);
        break;
      }
      steps.push(words);
      if (step.do === "wait") {
        /* Waiting is said only when it is new, so the console keeps the last real step. */
        if (!steps.slice(0, -1).length) await note(id, words);
        break;
      }
      await note(id, words);
    }
  } finally {
    await release(id);
  }
  return { steps };
}

/* ------------------------------------------------------------- the wakes */

const lastWake = new Map<number, number>();

/**
 * After an occurrence, off the request path. A problem woken within the last
 * half-minute in this process is left alone — a screen failing for twenty
 * people at once is one wake, and the claim covers other processes.
 */
export async function wakeProblem(id: number): Promise<void> {
  const now = Date.now();
  if (now - (lastWake.get(id) ?? 0) < 30_000) return;
  lastWake.set(id, now);
  if (lastWake.size > 2_000) for (const [k, at] of lastWake) if (now - at > 10 * MINUTE) lastWake.delete(k);
  try {
    await advance(id, null);
  } catch (e) {
    console.error("[error-autofix] advance failed:", e instanceof Error ? e.message : e);
  }
}

/* --------------------------------------------------- following the fix */

export type ErrorFixSyncResult = { checked: number; advanced: number; prsOpened: number; live: number; errors: number };

/**
 * The hourly sweep. For every problem with an issue whose fix is not yet live:
 * which pull request mentions it, is it merged, and is its commit in the build
 * now serving. Then every problem still moving is advanced — catching the
 * wakes a restart cut short, quiet fixes due to be resolved, and reads a
 * model refused earlier.
 */
export async function syncErrorFixes(): Promise<ErrorFixSyncResult> {
  const result: ErrorFixSyncResult = { checked: 0, advanced: 0, prsOpened: 0, live: 0, errors: 0 };
  const cfg = await autofixConfig();
  if (!cfg.enabled) return result;
  const build = process.env.MAHEK_BUILD;

  if (await githubConnected()) {
    const following = (await many(sql`select ${PROBLEM_COLUMNS} from error_problems p
       where p.issue_number is not null and p.live_at is null and p.muted_at is null and p.resolved_at is null
       order by p.last_seen_at desc limit 40`)).map(shape);
    for (const p of following) {
      result.checked += 1;
      const pr = await linkedPr(p.issueNumber!, p.failedPrs);
      if (pr === "error") {
        result.errors += 1;
        continue;
      }
      const state: Problem["prState"] = !pr ? null : pr.merged_at ? "merged" : pr.state === "open" ? "open" : "closed";
      let live = false;
      if (state === "merged" && pr?.merge_commit_sha && isCommitBuild(build)) {
        const cmp = await gh(`/compare/${pr.merge_commit_sha}...${build}`);
        if (cmp.ok) live = commitIsInBuild((cmp.json as { status?: string })?.status);
        else result.errors += 1;
      }
      if (pr && state === "open" && p.prNumber !== pr.number) {
        result.prsOpened += 1;
        await notifyEvent("platform.error.fix_ready", {
          message: {
            title: `Fix ready for review: ${p.title}`.slice(0, 160),
            body: `Claude wrote a fix for ${errorRef(p.id)} in pull request #${pr.number}. Review and merge it on GitHub.`,
            kind: "info",
            href: ADMIN.errorProblem(p.id),
          },
          to: { admins: await platformAdmins() },
        });
      }
      const before = live
        ? (await many(sql`select distinct e.build from server_errors e where e.problem_id = ${p.id} and e.build is not null`)).map((r) => String(r.build))
        : p.buildsBeforeFix;
      await update(
        p.id,
        sql`checked_at = now(), pr_number = ${pr?.number ?? null}, pr_url = ${pr?.html_url ?? null}, pr_state = ${state},
            pr_seen_at = ${pr && p.prNumber !== pr.number ? sql`now()` : pr ? sql`pr_seen_at` : sql`null`},
            pr_merged_sha = ${pr?.merged_at ? pr.merge_commit_sha : null},
            live_at = ${live ? sql`now()` : sql`null`}, live_build = ${live ? build! : null},
            builds_before_fix = ${JSON.stringify(before)}::jsonb`,
      );
      if (live) {
        result.live += 1;
        await audit(p.id, "error.fix_live", null, { pr: pr?.number, build });
        await note(p.id, `The fix in #${pr?.number} is live in ${build!.slice(0, 12)} — watching for ${cfg.quietHours} quiet hours.`);
      }
    }
  }

  const moving = await many(sql`
    select p.id from error_problems p
     where p.muted_at is null
       and (p.resolved_at is null or p.last_seen_at > p.resolved_at)
       and p.last_seen_at > now() - interval '30 days'
       and (p.kind is null or p.kind not in ('stale_tab','noise') or p.live_at is not null)
     order by p.last_seen_at desc
     limit 60`);
  for (const r of moving) {
    const out = await advance(Number(r.id), null);
    if (out.steps.some((s) => !s.startsWith("Being worked on"))) result.advanced += 1;
  }
  return result;
}

/* ------------------------------------------------------------ the console */

export async function setKindByPerson(id: number, kind: ErrorKind, actorId: string) {
  await update(id, sql`kind = ${kind}, kind_by_id = ${actorId}`);
  await audit(id, "error.kind_set", actorId, { kind });
  await note(id, `Marked ${KIND_LABELS[kind]} by a person.`);
}

export async function askClaudeByPerson(id: number, actorId: string): Promise<{ ok: true; words: string } | { ok: false; error: string }> {
  const p = await getProblem(id);
  if (!p) return { ok: false, error: "That problem is no longer here." };
  if (p.protected) return { ok: false, error: "This touches a protected screen (Never sent to Claude, on the settings page) — a developer decides." };
  if (!(await githubConnected())) return { ok: false, error: "Connect GitHub on Admin Console → Integrations first." };
  if (p.prState === "open") return { ok: false, error: "A fix is already waiting for review." };
  if (!(await claim(id))) return { ok: false, error: "It is being worked on right now — try again in a minute." };
  try {
    if (p.kind !== "code_bug") await update(id, sql`kind = 'code_bug', kind_by_id = ${actorId}`);
    const fresh = (await getProblem(id))!;
    const words = await askClaude(fresh, stageOf(stateOf(fresh)) === "regressed", actorId);
    await note(id, words);
    return words.startsWith("Asked") ? { ok: true, words } : { ok: false, error: words };
  } finally {
    await release(id);
  }
}

export async function readAgain(id: number, actorId: string): Promise<{ steps: string[] }> {
  await update(id, sql`read_at = null, read = null, read_model = null, kind = case when kind_by_id is null then null else kind end`);
  await audit(id, "error.reread", actorId, {});
  return advance(id, actorId);
}

export async function setMuted(id: number, muted: boolean, actorId: string) {
  await update(id, muted ? sql`muted_at = now(), muted_by_id = ${actorId}` : sql`muted_at = null, muted_by_id = null`);
  await audit(id, muted ? "error.muted" : "error.unmuted", actorId, {});
  await note(id, muted ? "Muted by a person — nothing more is done with it." : "Unmuted.");
}

export async function resolveByPerson(id: number, actorId: string) {
  const p = await getProblem(id);
  if (!p) return;
  await resolve(p, actorId);
  await note(id, "Marked resolved by a person.");
}

export async function rebuildByPerson(id: number, actorId: string): Promise<string> {
  const p = await getProblem(id);
  if (!p?.read?.rebuild) return "The read named no figure to rebuild.";
  const words = await rebuild(p, p.read.rebuild, actorId);
  await note(id, words);
  return words;
}

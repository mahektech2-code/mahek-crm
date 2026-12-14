/* ---------------------------------------------------------------------------
 * AN ERROR, FROM THE FIRST TIME IT HAPPENS TO THE FIX BEING LIVE — the rules.
 *
 * Every error MahekOne catches, on the server or in a browser, is kept
 * (`lib/server-errors.ts`). This file decides what happens next, and is pure
 * so the whole road is tested without a database, a model or GitHub:
 *
 *   1. GROUPED. Occurrences of one fault are one PROBLEM, by a fingerprint
 *      that survives a deploy. The digest a person is shown does not: it is a
 *      hash of the message AND the stack, and the stack's chunk names change
 *      with every build, so one bug would be a new "code" after each deploy.
 *   2. READ. What kind of fault it is. The ones a rule can tell — a tab older
 *      than the server, an outside service refusing, the database under
 *      strain, a browser extension's noise — are told by rule and never cost
 *      a model call. The rest are read by Claude (`error-autofix-service`).
 *   3. ACTED ON, by kind. A code bug goes to GitHub with the `ai-fix` label,
 *      where `.github/workflows/claude-fix.yml` writes the fix and opens a
 *      pull request. A wrong cached figure is rebuilt by its function in
 *      `lib/recompute.ts` — the one documented way to correct one. An outside
 *      service or a strained server tells the administrators. Nothing is ever
 *      merged here: a person merges, and that is the check.
 *   4. CLOSED. When the merged fix is in the build serving and the problem
 *      has stayed quiet for `errorFix.quietHours`, it is resolved and the
 *      issue closed. If it comes back on a build that carries the fix, it is
 *      REGRESSED: the issue reopens with the new evidence and Claude is asked
 *      again, up to `errorFix.maxAttempts` times, then it waits for a person.
 *
 * A problem on a protected screen (the Live map and the handset's location
 * tracking — the owner's standing order) is read and sent to GitHub for a
 * person, never to Claude.
 * ------------------------------------------------------------------------- */

/* ------------------------------------------------------------------ kinds */

export const ERROR_KINDS = [
  "code_bug",
  "stale_data",
  "outside_service",
  "server_strain",
  "stale_tab",
  "bad_input",
  "noise",
] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

export const KIND_LABELS: Record<ErrorKind, string> = {
  code_bug: "Code bug",
  stale_data: "Wrong cached figure",
  outside_service: "Outside service",
  server_strain: "Server under strain",
  stale_tab: "Page older than the update",
  bad_input: "Unexpected input",
  noise: "Not ours",
};

export const KIND_HINTS: Record<ErrorKind, string> = {
  code_bug: "Only a change to the code fixes it. Sent to GitHub, where Claude writes the fix and a person merges it.",
  stale_data: "A derived figure is wrong. Rebuilding it from the records fixes it; nothing is hand-edited.",
  outside_service: "A service MahekOne calls refused or is down — a key, a credit balance, a quota. An administrator fixes it.",
  server_strain: "The database or the server ran out of time, memory or connections. Not a code change by itself.",
  stale_tab: "A tab opened before the last update sent something the new server does not know. Reloading fixes it.",
  bad_input: "Something sent a request the code was never meant to receive. Watched; becomes a code bug if a person hit it.",
  noise: "A browser extension, a blocked script or a network blip. Not MahekOne's fault.",
};

/** Kinds that end with nothing to do but watch. */
const PASSIVE: readonly ErrorKind[] = ["stale_tab", "noise", "bad_input"];

/* ---------------------------------------------------------- fingerprints */

/**
 * A message with what changes between occurrences taken out: ids, numbers,
 * quoted values, hex, timestamps, and a failed query's text cut to the table
 * and verb — two people hitting one fault with different customers must be
 * one problem.
 */
export function normaliseMessage(message: string | null | undefined): string {
  let m = (message ?? "").split("\n")[0].trim();
  const query = /^Failed query:\s*(\w+)[\s\S]*?\b(?:from|into|update)\s+"?(\w+)"?/i.exec(m);
  if (query) m = `Failed query: ${query[1].toLowerCase()} ${query[2]}`;
  return m
    .replace(/\b\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?/g, "<time>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    /* An id has a digit in it: `cus_ab12cd34`, never a column like `not_employee`. */
    .replace(/\b[a-z]{2,8}_(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{6,}\b/g, "<id>")
    .replace(/\b[0-9a-f]{10,}\b/gi, "<hex>")
    .replace(/"[^"]{0,200}"|'[^']{0,200}'|`[^`]{0,200}`/g, "<value>")
    .replace(/\d+(?:\.\d+)?/g, "<n>")
    .replace(/\s+/g, " ")
    .slice(0, 300);
}

/** A path with its record segments made general: `/crm/customers/cus_ab12cd34` → `/crm/customers/[…]`. */
export function routeKeyOf(path: string | null | undefined): string | null {
  if (!path) return null;
  const clean = path.split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  return clean
    .split("/")
    .map((s) =>
      /^\d+$/.test(s) ||
      /^[a-z]{2,8}_(?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{6,}$/.test(s) ||
      /^[0-9a-f-]{16,}$/i.test(s) ||
      (/\d/.test(s) && s.length >= 10)
        ? "[…]"
        : s,
    )
    .join("/");
}

/** FNV-1a, 64-bit, as hex. Stable across processes and builds; not a secret. */
export function stableHash(text: string): string {
  let h = BigInt("0xcbf29ce484222325");
  const prime = BigInt("0x100000001b3");
  const mask = BigInt("0xffffffffffffffff");
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, "0");
}

export type FingerprintInput = {
  origin: "server" | "browser";
  routePath: string | null;
  path: string | null;
  name: string | null;
  message: string | null;
  cause: string | null;
};

/** One fault, whoever hit it and whichever build was serving. */
export function fingerprintOf(e: FingerprintInput): string {
  const route = e.routePath || routeKeyOf(e.path) || "?";
  const parts = [e.origin, route, e.name || "Error", normaliseMessage(e.message), normaliseMessage(e.cause)];
  return stableHash(parts.join("|"));
}

/** A problem's one-line title: what failed, in its own words, without the ids. */
export function problemTitle(e: { name: string | null; message: string | null; cause: string | null }): string {
  const msg = normaliseMessage(e.message);
  const cause = normaliseMessage(e.cause);
  const head = `${e.name && e.name !== "Error" ? `${e.name}: ` : ""}${msg || "(no message)"}`;
  return (cause && !msg.includes(cause) ? `${head} — ${cause}` : head).slice(0, 200);
}

/* ------------------------------------------------- what a rule can tell */

const STALE_TAB =
  /ChunkLoadError|Loading chunk [\w-]+ failed|Failed to load chunk|Failed to find Server Action|Server Action .* was not found|UnrecognizedActionError|Failed to fetch dynamically imported module|error loading dynamically imported module/i;
const SERVER_STRAIN =
  /statement timeout|canceling statement|too many clients|remaining connection slots|Connection terminated|connection timeout|ECONNRESET|heap out of memory|ENOMEM|deadlock detected|could not serialize access|lock timeout|CONNECT_TIMEOUT|write CONNECTION_CLOSED/i;
const OUTSIDE_SERVICE =
  /credit balance|insufficient_quota|rate.?limit|quota (?:exceeded|exhausted)|\b429\b|overloaded_error|api\.(?:anthropic|openai)\.com|wati|olamaps|api\.sarvam|minimoth|github\.com|ENOTFOUND|EAI_AGAIN|getaddrinfo|certificate has expired|invalid x-api-key|Incorrect API key|401 Unauthorized/i;
const NOISE =
  /^Script error\.?$|ResizeObserver loop|Non-Error promise rejection captured|chrome-extension:\/\/|moz-extension:\/\/|safari-extension:\/\/|__gCrWeb|webkit-masked-url|Load failed$|^NetworkError when attempting to fetch|^Failed to fetch$|AbortError|The user aborted a request|The operation was aborted/i;

/**
 * The kind, where a rule can tell it — otherwise null and a model reads it.
 * Order matters: a stale tab can look like a network failure, and a database
 * timeout can name an outside host in its stack.
 */
export function kindByRule(e: { origin: "server" | "browser"; name: string | null; message: string | null; cause: string | null; stack: string | null }): ErrorKind | null {
  const text = `${e.name ?? ""}: ${e.message ?? ""}\n${e.cause ?? ""}`;
  if (STALE_TAB.test(text)) return "stale_tab";
  if (SERVER_STRAIN.test(text)) return "server_strain";
  if (OUTSIDE_SERVICE.test(text)) return "outside_service";
  if (e.origin === "browser") {
    if (NOISE.test(text.trim()) || NOISE.test(e.message ?? "")) return "noise";
    /* A browser stack wholly outside MahekOne's own scripts is somebody else's. */
    const frames = (e.stack ?? "").split("\n").filter((l) => /https?:\/\/|\bat\b/.test(l));
    if (frames.length && frames.every((l) => /extension:\/\/|googletagmanager|gstatic|translate\.google/.test(l))) return "noise";
  }
  return null;
}

/* ---------------------------------------------------- protected screens */

/** The default list, comma-separated: the owner's standing order (Nov 2026). */
export const DEFAULT_PROTECTED = ["/sales/live", "live-map", "mbos_positions", "/api/mbos/positions", "location-tracking", "/mbos-control"].join(", ");

/** Whether a problem touches a screen or a table Claude must never change. */
export function isProtected(
  e: { routePath: string | null; path: string | null; stack: string | null; message: string | null },
  list: string,
): boolean {
  const needles = list
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const hay = [e.routePath, e.path, e.stack, e.message].filter(Boolean).join("\n").toLowerCase();
  return needles.some((n) => hay.includes(n.toLowerCase()));
}

/* ---------------------------------------------------------------- stages */

export const PROBLEM_STAGES = [
  "new",
  "watching",
  "read",
  "with_developer",
  "with_claude",
  "fix_in_review",
  "fix_not_merged",
  "fix_merged",
  "fix_live",
  "resolved",
  "regressed",
  "rebuilt",
  "told_admins",
  "ignored",
  "muted",
] as const;
export type ProblemStage = (typeof PROBLEM_STAGES)[number];

export const STAGE_LABELS: Record<ProblemStage, string> = {
  new: "New",
  watching: "Watching",
  read: "Read — waiting",
  with_developer: "With the developer",
  with_claude: "Claude is writing a fix",
  fix_in_review: "Fix waiting for review",
  fix_not_merged: "Fix was not merged",
  fix_merged: "Fix merged — waiting to go live",
  fix_live: "Fix is live — watching",
  resolved: "Resolved",
  regressed: "Came back after the fix",
  rebuilt: "Figure rebuilt",
  told_admins: "Administrators told",
  ignored: "Not ours to fix",
  muted: "Muted",
};

export type StageTone = "ok" | "warn" | "danger" | "info" | "muted" | "brand";
export const STAGE_TONES: Record<ProblemStage, StageTone> = {
  new: "warn",
  watching: "muted",
  read: "warn",
  with_developer: "info",
  with_claude: "brand",
  fix_in_review: "brand",
  fix_not_merged: "danger",
  fix_merged: "info",
  fix_live: "ok",
  resolved: "ok",
  regressed: "danger",
  rebuilt: "ok",
  told_admins: "info",
  ignored: "muted",
  muted: "muted",
};

/** Everything the road needs to know about one problem. */
export type ProblemState = {
  kind: ErrorKind | null;
  /** A person chose the kind; the model never answers it again. */
  kindByPerson: boolean;
  /** What a rule makes of its title before anything is read — a rule read costs nothing, so it does not wait. */
  ruleKind?: ErrorKind | null;
  occurrences: number;
  people: number;
  firstSeenAt: number;
  lastSeenAt: number;
  diagnosedAt: number | null;
  confidence: number | null;
  rebuild: string | null;
  protected: boolean;
  issueNumber: number | null;
  aiFixRequestedAt: number | null;
  prState: "open" | "merged" | "closed" | null;
  liveAt: number | null;
  resolvedAt: number | null;
  regressedAt: number | null;
  rebuiltAt: number | null;
  notifiedAt: number | null;
  mutedAt: number | null;
  attempts: number;
};

export function stageOf(p: ProblemState): ProblemStage {
  if (p.mutedAt) return "muted";
  if (p.resolvedAt && (!p.regressedAt || p.regressedAt < p.resolvedAt)) return "resolved";
  if (p.regressedAt && (!p.liveAt || p.regressedAt > p.liveAt) && !(p.aiFixRequestedAt && p.aiFixRequestedAt > p.regressedAt)) return "regressed";
  if (p.liveAt) return "fix_live";
  if (p.prState === "merged") return "fix_merged";
  if (p.prState === "open") return "fix_in_review";
  if (p.prState === "closed") return "fix_not_merged";
  if (p.aiFixRequestedAt) return "with_claude";
  if (p.issueNumber) return "with_developer";
  if (p.rebuiltAt) return "rebuilt";
  if (p.notifiedAt) return "told_admins";
  if (p.kind && PASSIVE.includes(p.kind)) return "ignored";
  if (p.kind) return "read";
  return p.diagnosedAt ? "read" : "new";
}

/* ---------------------------------------------------------- the decision */

export type AutofixConfig = {
  enabled: boolean;
  autoFix: boolean;
  autoRebuild: boolean;
  minOccurrences: number;
  confidenceFloor: number;
  maxAttempts: number;
  quietHours: number;
};

export type AutofixContext = {
  now: number;
  config: AutofixConfig;
  githubConnected: boolean;
  /** What today's caps still allow. */
  triagesLeft: number;
  fixesLeft: number;
  /**
   * An occurrence that counts against the fix (`countsAgainstFix`) arrived
   * after it went live and after any regression already handled.
   */
  hitAfterFix: boolean;
};

export type NextStep =
  | { do: "wait"; why: string }
  | { do: "read" }
  | { do: "ask_claude"; regression: boolean }
  | { do: "open_issue"; why: string }
  | { do: "rebuild"; figure: string }
  | { do: "tell_admins" }
  | { do: "resolve" }
  | { do: "regress" }
  | { do: "escalate_to_code" };

const HOUR = 3_600_000;

/** Ready to read: it happened often enough, or to a real person. */
export function readyToRead(p: Pick<ProblemState, "occurrences" | "people">, minOccurrences: number): boolean {
  return p.occurrences >= Math.max(1, minOccurrences) || p.people >= 1;
}

/**
 * The one decision: given where a problem stands, what happens next. Called
 * on the first occurrence, on every wake, and by the hourly sweep — the same
 * answer from each, so a missed wake is caught and a double wake does nothing.
 */
export function nextStep(p: ProblemState, ctx: AutofixContext): NextStep {
  const c = ctx.config;
  if (!c.enabled) return { do: "wait", why: "Fixing errors is switched off." };
  if (p.mutedAt) return { do: "wait", why: "Muted." };

  /* After the fix went live: came back, or stayed quiet long enough. */
  if (p.liveAt) {
    const stage = stageOf(p);
    if (stage === "regressed") {
      if (p.protected || !c.autoFix || !ctx.githubConnected) return { do: "wait", why: "Came back after the fix — waiting for a person." };
      if (p.attempts >= c.maxAttempts) return { do: "wait", why: `Claude has tried ${p.attempts} times — waiting for a person.` };
      if (ctx.fixesLeft <= 0) return { do: "wait", why: "Today's limit of fixes is used up." };
      return { do: "ask_claude", regression: true };
    }
    /* Back again — whether it was still being watched or already called resolved. */
    if ((stage === "fix_live" || stage === "resolved") && ctx.hitAfterFix) return { do: "regress" };
    if (stage === "fix_live" && !p.resolvedAt && ctx.now - Math.max(p.liveAt, p.lastSeenAt) >= c.quietHours * HOUR)
      return { do: "resolve" };
    return { do: "wait", why: stage === "resolved" ? "Resolved." : "Watching the fix." };
  }

  /* A figure rebuilt once that goes wrong again is not stale data: the code that keeps it is wrong. */
  if (p.kind === "stale_data" && p.rebuiltAt && p.lastSeenAt > p.rebuiltAt + HOUR && !p.kindByPerson) return { do: "escalate_to_code" };

  if (!p.kind) {
    if (p.ruleKind) return { do: "read" };
    if (!readyToRead(p, c.minOccurrences)) return { do: "wait", why: `Seen ${p.occurrences} time${p.occurrences === 1 ? "" : "s"}; read from ${c.minOccurrences}.` };
    if (ctx.triagesLeft <= 0) return { do: "wait", why: "Today's limit of AI reads is used up." };
    return { do: "read" };
  }

  switch (p.kind) {
    case "code_bug": {
      if (p.prState === "open" || p.prState === "merged") return { do: "wait", why: "A fix is in review." };
      if (p.prState === "closed") return { do: "wait", why: "The fix was not merged — waiting for a person." };
      if (p.aiFixRequestedAt) return { do: "wait", why: "Claude is writing a fix." };
      if (!ctx.githubConnected) return { do: "wait", why: "GitHub is not connected." };
      if (p.protected) return p.issueNumber ? { do: "wait", why: "Protected screen — with the developer." } : { do: "open_issue", why: "protected" };
      if (!c.autoFix) return p.issueNumber ? { do: "wait", why: "With the developer." } : { do: "open_issue", why: "auto-fix off" };
      if (!p.kindByPerson && (p.confidence ?? 0) < c.confidenceFloor)
        return p.issueNumber ? { do: "wait", why: "The AI was unsure — with the developer." } : { do: "open_issue", why: "unsure" };
      if (ctx.fixesLeft <= 0) return p.issueNumber ? { do: "wait", why: "Today's limit of fixes is used up." } : { do: "open_issue", why: "limit" };
      return { do: "ask_claude", regression: false };
    }
    case "stale_data":
      if (p.rebuiltAt) return { do: "wait", why: "Rebuilt — watching." };
      if (p.rebuild && c.autoRebuild) return { do: "rebuild", figure: p.rebuild };
      return p.notifiedAt ? { do: "wait", why: "Administrators told." } : { do: "tell_admins" };
    case "outside_service":
    case "server_strain":
      /* Told again if it is still happening a day later. */
      if (p.notifiedAt && ctx.now - p.notifiedAt < 24 * HOUR) return { do: "wait", why: "Administrators told." };
      if (p.notifiedAt && p.lastSeenAt <= p.notifiedAt) return { do: "wait", why: "Quiet since the administrators were told." };
      return { do: "tell_admins" };
    case "bad_input":
      /* Somebody signed in hit it: it is a screen sending what the code refuses. */
      return p.people > 0 && !p.kindByPerson ? { do: "escalate_to_code" } : { do: "wait", why: "Watching." };
    default:
      return { do: "wait", why: KIND_LABELS[p.kind] };
  }
}

/**
 * Whether an occurrence after the fix went live counts against it. The server
 * only ever runs one build and deploys only move forward, so any server
 * occurrence after the fix is live carries it. A browser reports the build
 * its tab loaded: an old tab still on the build before the fix proves nothing.
 */
export function countsAgainstFix(
  hit: { origin: "server" | "browser"; build: string | null; at: number },
  fix: { liveAt: number | null; liveBuild: string | null; buildsBefore: readonly string[] },
): boolean {
  if (!fix.liveAt || hit.at <= fix.liveAt) return false;
  if (hit.origin === "server") return true;
  if (!hit.build || hit.build === "dev") return false;
  return hit.build === fix.liveBuild || !fix.buildsBefore.includes(hit.build);
}

/* --------------------------------------------------------------- the issue */

export const errorRef = (id: number) => `ERR-${id}`;
export const errorMarker = (id: number, build: string | null) => `<!-- mahekone-error:${errorRef(id)} build=${build ?? "unknown"} -->`;

/** Read the marker back off an issue or pull request body. */
export function readErrorMarker(body: string | null | undefined): { ref: string; id: number; build: string | null } | null {
  const m = body?.match(/<!-- mahekone-error:ERR-(\d+) build=([\w-]+) -->/);
  return m ? { ref: `ERR-${m[1]}`, id: Number(m[1]), build: m[2] === "unknown" ? null : m[2] } : null;
}

export const STACK_START = "<!-- stack:start -->";
export const STACK_END = "<!-- stack:end -->";

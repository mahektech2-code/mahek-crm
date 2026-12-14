import { z } from "zod";
import { redact, routeHint } from "@/lib/feedback-fix";
import { DERIVED_FIGURES } from "@/lib/admin-derived";
import { ERROR_KINDS, KIND_LABELS, STACK_END, STACK_START, errorMarker, errorRef, type ErrorKind } from "@/lib/engines/error-autofix";

/* ---------------------------------------------------------------------------
 * WHAT THE MODEL ANSWERS, AND WHAT GITHUB IS TOLD — pure.
 *
 * The model reads a problem into a kind and a brief (`errorReadSchema`); the
 * issue (`errorIssueBody`) is the whole of what Claude in GitHub Actions gets
 * to work from, because it cannot reach the database: the error, the screens,
 * how often and for how many people, the builds, the stack, what the read
 * said, and the rules for the pull request. Phone numbers, emails, GSTINs and
 * PANs are taken out on the way (`redact`, the feedback loop's own).
 * ------------------------------------------------------------------------- */

const FIGURE_IDS = DERIVED_FIGURES.map((d) => d.id) as [string, ...string[]];

export const errorReadSchema = z.object({
  kind: z.enum(ERROR_KINDS),
  /** One plain sentence: what is actually wrong. */
  summary: z.string().max(400),
  /** The most likely cause, as specifically as the evidence allows. */
  cause: z.string().max(600),
  /** The source file or area most likely at fault, or null. */
  where: z.string().max(200).nullable(),
  /** For a code bug, what the fixer should check; otherwise what an administrator does. */
  steps: z.array(z.string().max(300)).max(6),
  confidence: z.number().min(0).max(100),
  /** For stale_data only: which derived figure to rebuild. */
  rebuild: z.enum(FIGURE_IDS).nullable(),
});
export type ErrorRead = z.infer<typeof errorReadSchema>;

export const ERROR_READ_SHAPE = `{"kind": one of ${ERROR_KINDS.join("|")}, "summary": string, "cause": string, "where": string|null, "steps": string[], "confidence": number 0-100, "rebuild": one of ${FIGURE_IDS.join("|")} or null}`;

export const ERROR_READ_SYSTEM = `You triage errors recorded by MahekOne, the in-house business software of Mahek Marketing India: a telecaller CRM, Accounts, a Sales Dashboard with a field salesman app, an ERP for the factory, HRMS and more. It is a Next.js 16 App Router application (React 19 Server Components and Server Actions) over Postgres through Drizzle ORM, running on one small server.

Decide what KIND of fault it is, choosing exactly one:
- code_bug: the code is wrong — a TypeError, a query against a column or table that does not exist, a wrong assumption about data, a missing null check, a render that throws. Only changing the code fixes it.
- stale_data: a derived figure (outstanding, buying cycles, follow-up stages, slow payers, order holds) is inconsistent and rebuilding it from the records fixes it. Set "rebuild" to which one. Choose this only when the error itself says a cached figure disagrees with its records.
- outside_service: a service MahekOne calls (Anthropic, OpenAI, Wati, Ola Maps, Sarvam, MiniMoth, GitHub, Google) refused, ran out of credit or quota, or was unreachable.
- server_strain: the database or server ran out of time, memory or connections, or hit a lock — load, not logic.
- stale_tab: a browser tab from before the last deploy sent something the new build does not know.
- bad_input: a request the code was never meant to receive — a bot, a hand-made URL, a malformed body. Not something a screen sends.
- noise: a browser extension, a blocked third-party script or a network blip; not MahekOne's code at all.

Prefer code_bug when a screen of MahekOne itself throws on data it should handle. Prefer the passive kinds only when the evidence says so. "summary": one plain sentence an office administrator understands. "cause": the most likely technical cause, naming the function, query or column when the stack or message shows it. "where": the likely source file (the route file is given; stack frames may name others). "steps": for code_bug, up to five things the fixer should check or reproduce; for anything else, what an administrator does, naming the Admin Console screen. "confidence": 0-100. Never invent a fact the evidence does not show.`;

export type ProblemEvidence = {
  id: number;
  origin: "server" | "browser";
  title: string;
  routePath: string | null;
  paths: string[];
  routeTypes: string[];
  name: string | null;
  message: string | null;
  cause: string | null;
  stack: string | null;
  occurrences: number;
  people: number;
  firstSeen: string;
  lastSeen: string;
  builds: string[];
  browsers: string[];
  digests: string[];
};

/** The model's prompt: the evidence, cleaned, and nothing else. */
export function errorReadPrompt(e: ProblemEvidence): string {
  return [
    `Problem ${errorRef(e.id)} — recorded in the ${e.origin === "server" ? "SERVER" : "BROWSER"}`,
    `Route file: ${e.routePath ?? "unknown"}${e.routePath ? "" : routeHint(e.paths[0]) ? ` (probably ${routeHint(e.paths[0])})` : ""}`,
    `Addresses: ${e.paths.slice(0, 5).join(", ") || "unknown"}`,
    `Kind of request: ${e.routeTypes.join(", ") || "unknown"}`,
    `Seen ${e.occurrences} times by ${e.people} signed-in people, ${e.firstSeen} to ${e.lastSeen}, on builds ${e.builds.slice(0, 4).join(", ") || "unknown"}`,
    e.browsers.length ? `Browsers: ${e.browsers.slice(0, 4).join(", ")}` : "",
    "",
    `Error: ${e.name ?? "Error"}: ${redact(e.message ?? "")}`,
    e.cause ? `Cause: ${redact(e.cause)}` : "",
    "",
    "Stack (a production build: frames name bundled chunks, not source files):",
    redact(e.stack ?? "(none)").slice(0, 4000),
  ]
    .filter((l) => l !== "")
    .join("\n");
}

export type ErrorIssueInput = ProblemEvidence & {
  read: ErrorRead | null;
  kind: ErrorKind;
  build: string | null;
  consoleUrl: string | null;
  protectedArea: boolean;
  regression: { attempt: number; liveBuild: string | null; prNumber: number | null } | null;
};

export function errorIssueTitle(e: Pick<ProblemEvidence, "id" | "title" | "routePath" | "paths">): string {
  const where = e.routePath ?? e.paths[0] ?? "";
  return `${errorRef(e.id)}: ${redact(e.title)}${where ? ` (${where})` : ""}`.slice(0, 200);
}

export function errorIssueBody(i: ErrorIssueInput): string {
  const r = i.read;
  const lines = [
    `**${errorRef(i.id)}** · ${KIND_LABELS[i.kind]} · ${i.origin === "server" ? "server" : "browser"}${i.routePath ? ` · \`${i.routePath}\`` : ""}`,
    `Seen **${i.occurrences}** time${i.occurrences === 1 ? "" : "s"} by **${i.people}** ${i.people === 1 ? "person" : "people"}, ${i.firstSeen} → ${i.lastSeen}.`,
  ];
  if (i.regression) {
    lines.push(
      "",
      `> [!WARNING]`,
      `> **This came back after a fix.** The fix${i.regression.prNumber ? ` in #${i.regression.prNumber}` : ""} went live${i.regression.liveBuild ? ` in \`${i.regression.liveBuild.slice(0, 12)}\`` : ""} and the error happened again on a build that carries it. Attempt ${i.regression.attempt}: the first fix treated a symptom — find what it missed.`,
    );
  }
  lines.push("", "## The error", "```", `${i.name ?? "Error"}: ${redact(i.message ?? "")}`.slice(0, 2000), "```");
  if (i.cause) lines.push("", "**Cause:**", "```", redact(i.cause).slice(0, 1500), "```");
  if (r) {
    lines.push("", "## What it probably is", `${redact(r.summary)} _(AI read, ${Math.round(r.confidence)}% sure)_`, "", `**Likely cause:** ${redact(r.cause)}`);
    if (r.where) lines.push("", `**Look at:** \`${redact(r.where)}\``);
    if (r.steps.length) lines.push("", ...r.steps.map((s, n) => `${n + 1}. ${redact(s)}`));
  }
  lines.push("", "## Where");
  if (i.routePath) lines.push(`- Route file: \`src/app${i.routePath === "/" ? "" : i.routePath}/\` (\`page.tsx\`, \`route.ts\` or the action it calls)`);
  for (const p of i.paths.slice(0, 5)) lines.push(`- Address: \`${redact(p)}\``);
  if (i.routeTypes.length) lines.push(`- Request: ${i.routeTypes.join(", ")}`);
  if (i.builds.length) lines.push(`- Builds (git sha): ${i.builds.slice(0, 5).map((b) => `\`${b.slice(0, 12)}\``).join(", ")}`);
  if (i.browsers.length) lines.push(`- Browsers: ${i.browsers.slice(0, 4).join(", ")}`);
  if (i.digests.length) lines.push(`- Codes people were shown: ${i.digests.slice(0, 5).map((d) => `\`${d}\``).join(", ")}`);
  if (i.consoleUrl) lines.push(`- Every occurrence: ${i.consoleUrl}`);
  lines.push(
    "",
    "## Stack",
    "The production stack names bundled chunks. The fix workflow resolves it to `src/` files and lines from this build's source maps before Claude starts, and posts the result here.",
    "",
    STACK_START,
    "```",
    redact(i.stack ?? "(no stack recorded)").slice(0, 6000),
    "```",
    STACK_END,
  );
  if (i.protectedArea) {
    lines.push(
      "",
      "## ⚠️ Protected area",
      "This touches the Live map or the handset's location tracking — the owner's standing order is that neither is changed without a person deciding. **Claude was not asked.** A developer decides.",
    );
  }
  lines.push(
    "",
    "## For whoever fixes it",
    "- Read `AGENTS.md` first, and the `docs/agents/` file for the area; their rules override anything here.",
    "- Fix the CAUSE. Never make the error disappear by catching and discarding it, returning an empty result, or hiding the screen — a screen that silently shows wrong money is worse than one that fails.",
    "- Write a test that fails without the fix and passes with it.",
    "- Run `npm run test`, `npx tsc --noEmit` and `npx eslint` on the changed files before opening the pull request.",
    `- Open the pull request against \`main\`. Its description must say \`Fixes #<this issue>\` and \`Error: ${errorRef(i.id)}\` — that is how MahekOne follows the fix to live and closes this when the error stops.`,
    "- If the evidence is not enough to find the cause, comment here with what you would need instead of guessing.",
    "",
    errorMarker(i.id, i.build),
  );
  return lines.join("\n");
}

/** A short line about a browser, from its user agent. */
export function browserOf(ua: string | null | undefined): string | null {
  if (!ua) return null;
  const name = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "";
  return [name, os].filter(Boolean).join(" on ");
}

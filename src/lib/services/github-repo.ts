import "server-only";
import { getConfig } from "@/lib/config/store";
import { readSecret } from "@/lib/secrets";

/* ---------------------------------------------------------------------------
 * THE REPOSITORY, from MahekOne's side: one small client over GitHub's REST
 * API with the token on Admin Console → Integrations (`github.token`) and the
 * repository in `feedbackFix.githubRepo`. Shared by the two loops that hand
 * work to Claude in GitHub Actions — feedback reports
 * (`feedback-fix-service.ts`) and recorded errors (`error-autofix-service.ts`)
 * — so a token, a repository and an answer in words are decided once.
 * ------------------------------------------------------------------------- */

export type Gh = { ok: true; json: unknown } | { ok: false; status: number; error: string };

/** Whether a token is set — the console offers GitHub steps only then. */
export async function githubConnected(): Promise<boolean> {
  return !!(await readSecret("github.token"));
}

export async function gh(path: string, init?: { method?: string; body?: unknown }): Promise<Gh> {
  const token = await readSecret("github.token");
  if (!token) return { ok: false, status: 0, error: "GitHub is not connected — add a token on Admin Console → Integrations." };
  const repo = (await getConfig())["feedbackFix.githubRepo"].trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { ok: false, status: 0, error: "The GitHub repository setting is not owner/name." };
  const url = path.startsWith("https://") ? path : `https://api.github.com/repos/${repo}${path}`;
  try {
    const res = await fetch(url, {
      method: init?.method ?? "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "MahekOne-feedback",
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
      },
      body: init?.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(20_000),
      cache: "no-store",
    });
    const json = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) {
      const msg = (json as { message?: string } | null)?.message ?? res.statusText;
      const words =
        res.status === 401
          ? "GitHub refused the token — it may have expired. Set a new one on Admin Console → Integrations."
          : res.status === 403 || res.status === 404
            ? `GitHub would not let the token do that (${msg}). It needs Issues: read and write on the repository.`
            : `GitHub answered ${res.status}: ${msg}`;
      return { ok: false, status: res.status, error: words };
    }
    return { ok: true, json };
  } catch (e) {
    return { ok: false, status: 0, error: `GitHub could not be reached (${e instanceof Error ? e.message : "network"}).` };
  }
}

export type Pr = { number: number; html_url: string; state: string; merged_at: string | null; merge_commit_sha: string | null };

/** The newest pull request that mentions the issue, from its timeline. */
export async function linkedPr(issueNumber: number, skip: readonly number[] = []): Promise<Pr | null | "error"> {
  const res = await gh(`/issues/${issueNumber}/timeline?per_page=100`);
  if (!res.ok) return "error";
  const events = (Array.isArray(res.json) ? res.json : []) as {
    event?: string;
    source?: { issue?: { number: number; pull_request?: unknown } };
  }[];
  const numbers = events
    .filter((e) => e.event === "cross-referenced" && e.source?.issue?.pull_request)
    .map((e) => e.source!.issue!.number);
  let best: Pr | null = null;
  for (const n of [...new Set(numbers)].reverse()) {
    if (skip.includes(n)) continue;
    const pr = await gh(`/pulls/${n}`);
    if (!pr.ok) continue;
    const p = pr.json as Pr;
    if (p.merged_at) return p;
    if (!best || (p.state === "open" && best.state !== "open")) best = p;
  }
  return best;
}


import Link from "next/link";
import { ADMIN } from "@/lib/admin-routes";
import { stamp } from "@/lib/format";
import { errorRef, stageOf, type ProblemStage } from "@/lib/engines/error-autofix";
import { autofixConfig, spentToday, stateOf } from "@/lib/services/error-autofix-service";
import { githubConnected } from "@/lib/services/github-repo";
import { problemList, serverErrorCounts } from "@/lib/services/server-errors-service";
import { AdminPage, routeTabs } from "../_shell/admin-page";
import { requirePlatformAdmin } from "../_shell/context";
import { Card, CardHead, DataTable, Mono, TD, TH, Tabs } from "../_shell/kit";
import { CodeLookup, KindPill, StagePill, errorTabs, firstLine } from "./_parts";
import { SyncNowButton } from "./problem-actions";

/**
 * SERVER ERRORS → PROBLEMS — every fault MahekOne has caught, once each,
 * however many times and to however many people it happened, and where it
 * stands on the road to fixed: read (by rule or by Claude), sent to GitHub,
 * a fix written by Claude and waiting for a person to merge, live, resolved —
 * or back again. The rules are `engines/error-autofix.ts`.
 */

const VIEWS: Array<{ slug: string; label: string; stages: readonly ProblemStage[] | null; urgent?: boolean }> = [
  { slug: "attention", label: "Needs attention", stages: ["new", "read", "with_developer", "fix_not_merged", "regressed", "told_admins"], urgent: true },
  { slug: "fixing", label: "Being fixed", stages: ["with_claude", "fix_in_review", "fix_merged", "fix_live"] },
  { slug: "resolved", label: "Resolved", stages: ["resolved", "rebuilt"] },
  { slug: "quiet", label: "Not ours · muted", stages: ["ignored", "muted", "watching"] },
  { slug: "all", label: "All", stages: null },
];

export default async function ErrorProblemsPage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  await requirePlatformAdmin();
  const wanted = (await searchParams).view;
  const view = VIEWS.find((v) => v.slug === wanted) ?? VIEWS[0];
  const [problems, counts, cfg, spent, connected] = await Promise.all([
    problemList(),
    serverErrorCounts(),
    autofixConfig(),
    spentToday(),
    githubConnected(),
  ]);
  const rows = problems.map((p) => ({ p, stage: stageOf(stateOf(p)) }));
  const inView = (stages: readonly ProblemStage[] | null) => rows.filter((r) => !stages || stages.includes(r.stage));
  const shown = inView(view.stages);
  const count = (stages: ProblemStage[]) => rows.filter((r) => stages.includes(r.stage)).length;

  return (
    <AdminPage
      title="Server errors"
      actions={<SyncNowButton />}
      figures={[
        { label: "Needs attention", value: inView(VIEWS[0].stages).length, tone: inView(VIEWS[0].stages).length ? "warn" : undefined, href: ADMIN.serverErrors() },
        { label: "Claude is fixing", value: count(["with_claude", "fix_in_review"]), sub: `${count(["fix_in_review"])} waiting for review` },
        { label: "Fixed & live", value: count(["fix_merged", "fix_live"]) },
        { label: "Came back", value: count(["regressed"]), tone: count(["regressed"]) ? "danger" : undefined },
        { label: "Resolved", value: count(["resolved", "rebuilt"]), tone: "ok" },
        {
          label: "Today",
          value: `${spent.fixes}/${cfg.fixLimit} fixes`,
          sub: `${spent.reads}/${cfg.readLimit} AI reads · ${counts.day} errors`,
        },
      ]}
      tabs={routeTabs(errorTabs({ problems: rows.length, occurrences: counts.week }), "problems")}
    >
      {!cfg.enabled || !connected ? (
        <Card>
          <div className="px-[18px] py-3.5 text-warn-ink">
            {!cfg.enabled
              ? "Reading and acting on errors is switched off (Settings → Platform → Server errors). Errors are still kept."
              : "GitHub is not connected, so no problem can go to a developer or to Claude. Add a token on Admin Console → Integrations."}
          </div>
        </Card>
      ) : null}

      <Card>
        <CodeLookup code={null} />
      </Card>

      <Tabs
        items={VIEWS.map((v) => ({
          slug: v.slug,
          label: v.label,
          href: `${ADMIN.serverErrors()}?view=${v.slug}`,
          count: inView(v.stages).length,
          urgent: v.urgent,
        }))}
        active={view.slug}
      />

      <Card>
        <CardHead title={view.label} />
        {shown.length === 0 ? (
          <div className="px-[18px] py-8 text-center text-muted">
            {view.slug === "attention" ? "Nothing needs attention." : "Nothing here."}
          </div>
        ) : (
          <DataTable>
            <thead>
              <tr>
                <TH>Problem</TH>
                <TH>Where</TH>
                <TH>Kind</TH>
                <TH>Stage</TH>
                <TH align="right">Times</TH>
                <TH align="right">People</TH>
                <TH>Last seen</TH>
                <TH>GitHub</TH>
              </tr>
            </thead>
            <tbody>
              {shown.map(({ p, stage }) => (
                <tr key={p.id}>
                  <TD className="max-w-[460px]">
                    <Link href={ADMIN.errorProblem(p.id)} className="flex min-w-0 flex-col no-underline">
                      <span className="text-xs text-muted">
                        {errorRef(p.id)} · {p.origin === "browser" ? "browser" : "server"}
                      </span>
                      <span className="truncate font-medium text-ink" title={p.title}>
                        {firstLine(p.title)}
                      </span>
                    </Link>
                  </TD>
                  <TD className="whitespace-nowrap">
                    <Mono>{p.routePath ?? "—"}</Mono>
                  </TD>
                  <TD>
                    <KindPill kind={p.kind} byPerson={!!p.kindById} />
                  </TD>
                  <TD>
                    <StagePill stage={stage} />
                  </TD>
                  <TD align="right" className="tabular-nums">{p.occurrences}</TD>
                  <TD align="right" className="tabular-nums">{p.people}</TD>
                  <TD className="whitespace-nowrap">{stamp(p.lastSeenAt)}</TD>
                  <TD className="whitespace-nowrap">
                    {p.prUrl ? (
                      <a href={p.prUrl} target="_blank" rel="noreferrer">
                        PR #{p.prNumber}
                      </a>
                    ) : p.issueUrl ? (
                      <a href={p.issueUrl} target="_blank" rel="noreferrer">
                        #{p.issueNumber}
                      </a>
                    ) : (
                      <span className="text-muted">—</span>
                    )}
                  </TD>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </Card>
    </AdminPage>
  );
}

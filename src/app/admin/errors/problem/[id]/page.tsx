import { notFound } from "next/navigation";
import { ADMIN } from "@/lib/admin-routes";
import { stamp } from "@/lib/format";
import { KIND_HINTS, errorRef, nextStep, stageOf } from "@/lib/engines/error-autofix";
import { autofixConfig, getProblem, spentToday, stateOf } from "@/lib/services/error-autofix-service";
import { githubConnected } from "@/lib/services/github-repo";
import { serverErrors } from "@/lib/services/server-errors-service";
import { cx } from "@/components/ui/primitives";
import { AdminPage } from "../../../_shell/admin-page";
import { requirePlatformAdmin } from "../../../_shell/context";
import { BtnLink, Card, CardHead, Mono } from "../../../_shell/kit";
import { ErrorList, KindPill, StagePill } from "../../_parts";
import { ProblemActions } from "../../problem-actions";

/**
 * ONE PROBLEM — what it is, how sure the read was, the road from its first
 * sighting to the fix being live (every milestone with its time), what the
 * loop will do next and why, and every occurrence behind it.
 */
export default async function ErrorProblemPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePlatformAdmin();
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) notFound();
  const [p, occurrences, cfg, spent, connected] = await Promise.all([
    getProblem(id),
    serverErrors(null, id),
    autofixConfig(),
    spentToday(),
    githubConnected(),
  ]);
  if (!p) notFound();
  const state = stateOf(p);
  const stage = stageOf(state);
  /* What the loop would do now — the same decision the hourly sweep takes. Read
     as "will happen", without the regression check, which needs a query. */
  const next = nextStep(state, {
    now: p.checkedAt?.getTime() ?? p.lastSeenAt.getTime(),
    config: cfg,
    githubConnected: connected,
    triagesLeft: cfg.readLimit - spent.reads,
    fixesLeft: cfg.fixLimit - spent.fixes,
    hitAfterFix: false,
  });
  const nextWords =
    next.do === "wait"
      ? next.why
      : {
          read: "Read it (by rule, or by Claude).",
          ask_claude: "Ask Claude to write the fix.",
          open_issue: "Open a GitHub issue for a developer.",
          rebuild: "Rebuild the figure from the records.",
          tell_admins: "Tell the administrators.",
          resolve: "Call it resolved and close the issue.",
          regress: "Reopen it — it came back.",
          escalate_to_code: "Treat it as a code bug.",
        }[next.do];

  const road: Array<{ at: Date | null; what: React.ReactNode; tone?: "ok" | "danger" | "brand" }> = [
    { at: p.firstSeenAt, what: `First seen${p.firstBuild ? ` on build ${p.firstBuild.slice(0, 8)}` : ""}` },
    { at: p.readAt, what: p.readModel === "rule" ? "Read by rule" : p.readModel ? `Read by ${p.readModel}` : "Read" },
    { at: p.notifiedAt, what: "Administrators told" },
    { at: p.rebuiltAt, what: "Figure rebuilt", tone: "ok" },
    {
      at: p.issueOpenedAt,
      what: p.issueUrl ? (
        <>
          GitHub issue{" "}
          <a href={p.issueUrl} target="_blank" rel="noreferrer">
            #{p.issueNumber}
          </a>
        </>
      ) : (
        "GitHub issue"
      ),
    },
    { at: p.aiFixRequestedAt, what: `Claude asked to fix${p.attempts > 1 ? ` (attempt ${p.attempts})` : ""}`, tone: "brand" },
    {
      at: p.prSeenAt,
      what: p.prUrl ? (
        <>
          Pull request{" "}
          <a href={p.prUrl} target="_blank" rel="noreferrer">
            #{p.prNumber}
          </a>{" "}
          — {p.prState === "merged" ? "merged" : p.prState === "open" ? "waiting for review" : "closed without merging"}
        </>
      ) : (
        "Pull request"
      ),
    },
    { at: p.liveAt, what: `Fix live${p.liveBuild ? ` in ${p.liveBuild.slice(0, 8)}` : ""}`, tone: "ok" },
    { at: p.regressedAt, what: "Came back after the fix", tone: "danger" },
    { at: p.resolvedAt, what: "Resolved", tone: "ok" },
    { at: p.mutedAt, what: "Muted" },
  ];
  const happened = road.filter((r) => r.at).sort((a, b) => a.at!.getTime() - b.at!.getTime());

  return (
    <AdminPage
      title={`${errorRef(p.id)} · ${p.origin === "browser" ? "browser" : "server"}`}
      actions={<BtnLink href={ADMIN.serverErrors()}>All problems</BtnLink>}
      figures={[
        { label: "Times", value: p.occurrences },
        { label: "People", value: p.people },
        { label: "First seen", value: stamp(p.firstSeenAt) },
        { label: "Last seen", value: stamp(p.lastSeenAt) },
      ]}
    >
      <Card>
        <div className="flex flex-col gap-2 px-[18px] py-4">
          <div className="flex flex-wrap items-center gap-2">
            <KindPill kind={p.kind} byPerson={!!p.kindById} />
            <StagePill stage={stage} />
            {p.protected ? <span className="text-xs font-semibold text-warn-ink">Protected — never sent to Claude</span> : null}
          </div>
          <div className="font-mono text-[13px] break-words text-danger">{p.title}</div>
          <div className="text-muted">
            Route <Mono className="text-ink">{p.routePath ?? "—"}</Mono>
          </div>
        </div>
      </Card>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHead title="What it is">
            {p.read ? <span className="text-sm text-muted">{Math.round(p.read.confidence)}% sure</span> : null}
          </CardHead>
          <div className="flex flex-col gap-2 px-[18px] py-3.5 text-[13px]">
            {p.read ? (
              <>
                <p className="m-0 text-ink">{p.read.summary}</p>
                {p.read.cause && p.readModel !== "rule" ? (
                  <p className="m-0">
                    <b className="font-semibold text-ink">Likely cause: </b>
                    {p.read.cause}
                  </p>
                ) : null}
                {p.read.where ? (
                  <p className="m-0">
                    <b className="font-semibold text-ink">Look at: </b>
                    <Mono>{p.read.where}</Mono>
                  </p>
                ) : null}
                {p.read.steps.length ? (
                  <ol className="m-0 pl-5">
                    {p.read.steps.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ol>
                ) : null}
              </>
            ) : (
              <p className="m-0 text-muted">{p.kind ? KIND_HINTS[p.kind] : "Not read yet."}</p>
            )}
            <p className="m-0 mt-1 rounded-control bg-canvas px-3 py-2">
              <b className="font-semibold text-ink">Next: </b>
              {nextWords}
            </p>
            {p.lastStep ? (
              <p className="m-0 text-muted">
                <b className="font-semibold">Last: </b>
                {p.lastStep}
              </p>
            ) : null}
          </div>
        </Card>

        <Card>
          <CardHead title="The road to fixed" />
          <ol className="m-0 flex list-none flex-col gap-0 px-[18px] py-3.5">
            {happened.map((r, i) => (
              <li key={i} className="relative flex gap-3 pb-3 last:pb-0">
                <span
                  aria-hidden
                  className={cx(
                    "mt-[5px] h-2.5 w-2.5 flex-none rounded-full",
                    r.tone === "ok" ? "bg-success" : r.tone === "danger" ? "bg-danger" : r.tone === "brand" ? "bg-brand" : "bg-faint",
                  )}
                />
                <span className="flex min-w-0 flex-1 flex-wrap justify-between gap-x-3">
                  <span className="text-ink">{r.what}</span>
                  <span className="whitespace-nowrap text-muted">{stamp(r.at!)}</span>
                </span>
              </li>
            ))}
          </ol>
        </Card>
      </div>

      <Card>
        <CardHead title="Act on it" />
        <ProblemActions
          id={p.id}
          kind={p.kind}
          muted={!!p.mutedAt}
          canRebuild={!!p.read?.rebuild}
          protectedArea={p.protected}
          connected={connected}
          fixInReview={p.prState === "open"}
        />
      </Card>

      <Card>
        <CardHead title="Occurrences">
          <span className="text-sm text-muted">{occurrences.length === 100 ? "the latest 100" : occurrences.length}</span>
        </CardHead>
        {occurrences.length ? (
          <ErrorList rows={occurrences} showProblem={false} open />
        ) : (
          <div className="px-[18px] py-8 text-center text-muted">None kept — older than the retention days.</div>
        )}
      </Card>
    </AdminPage>
  );
}

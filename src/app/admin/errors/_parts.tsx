import Link from "next/link";
import { ADMIN } from "@/lib/admin-routes";
import { stamp } from "@/lib/format";
import { STAGE_LABELS, STAGE_TONES, KIND_LABELS, type ErrorKind, type ProblemStage } from "@/lib/engines/error-autofix";
import { errorRef } from "@/lib/engines/error-autofix";
import type { ServerErrorRow } from "@/lib/services/server-errors-service";
import { Mono, Pill, btnClass } from "../_shell/kit";

/* The pieces the three Server errors screens share. */

/** The two views of one screen: problems (the faults) and every occurrence. */
export function errorTabs(counts: { problems?: number | null; occurrences?: number | null } = {}) {
  return [
    { slug: "problems", label: "Problems", href: ADMIN.serverErrors(), count: counts.problems ?? null },
    { slug: "occurrences", label: "Every occurrence", href: ADMIN.errorOccurrences, count: counts.occurrences ?? null },
  ] as const;
}

export function StagePill({ stage }: { stage: ProblemStage }) {
  return <Pill tone={STAGE_TONES[stage]}>{STAGE_LABELS[stage]}</Pill>;
}

export function KindPill({ kind, byPerson }: { kind: ErrorKind | null; byPerson?: boolean }) {
  if (!kind) return <Pill tone="muted">Not read yet</Pill>;
  return (
    <Pill tone={kind === "code_bug" ? "danger" : kind === "stale_tab" || kind === "noise" ? "muted" : "warn"} title={byPerson ? "Chosen by a person" : undefined}>
      {KIND_LABELS[kind]}
      {byPerson ? " ✓" : ""}
    </Pill>
  );
}

/** The code-lookup box; a code goes to every occurrence that carries it. */
export function CodeLookup({ code }: { code: string | null }) {
  return (
    <form method="get" action={ADMIN.errorOccurrences} className="flex flex-wrap items-center gap-3 px-[18px] py-3.5">
      <label htmlFor="code" className="font-medium text-ink">
        Look up a code
      </label>
      <input
        id="code"
        name="code"
        defaultValue={code ?? ""}
        placeholder="The number after “Quote this when you report it”"
        autoComplete="off"
        className="h-9 w-[320px] max-w-full rounded-control border border-line bg-surface px-3 font-mono text-sm"
      />
      <button type="submit" className={btnClass("primary")}>
        Look up
      </button>
      {code ? (
        <Link href={ADMIN.errorOccurrences} className={btnClass("plain")}>
          Show all
        </Link>
      ) : null}
    </form>
  );
}

export function firstLine(message: string | null): string {
  return (message ?? "").split("\n")[0] || "—";
}

const KIND_OF_REQUEST: Record<string, string> = {
  render: "Screen",
  route: "Route",
  action: "Save (action)",
  proxy: "Proxy",
  boundary: "Browser · screen",
  window: "Browser · script",
  rejection: "Browser · promise",
};

/** One row per occurrence; the full error opens under it. */
export function ErrorList({ rows, open = false, showProblem = true }: { rows: ServerErrorRow[]; open?: boolean; showProblem?: boolean }) {
  return (
    <div className="flex flex-col">
      {rows.map((r) => (
        <details key={r.id} open={open && rows.length <= 3} className="border-b border-divider px-[18px] py-3 last:border-b-0">
          <summary className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1">
            <span className="whitespace-nowrap text-muted">{stamp(r.occurredAt)}</span>
            {r.digest ? (
              <Link href={ADMIN.serverErrors(r.digest)} className="font-mono text-xs">
                {r.digest}
              </Link>
            ) : (
              <Pill tone="info">Browser</Pill>
            )}
            <Pill tone="muted">{KIND_OF_REQUEST[r.routeType ?? ""] ?? r.routeType ?? "—"}</Pill>
            <Mono className="text-ink">{r.path ?? r.routePath ?? "—"}</Mono>
            <span className="text-muted">{r.userName ?? "Not signed in"}</span>
            <span className="min-w-0 flex-1 truncate font-medium text-danger">{firstLine(r.message)}</span>
            {showProblem && r.problemId ? (
              <Link href={ADMIN.errorProblem(r.problemId)} className="text-xs whitespace-nowrap">
                {errorRef(r.problemId)} →
              </Link>
            ) : null}
          </summary>
          <div className="mt-3 flex flex-col gap-2 text-[12px]">
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-muted">
              <span>
                Route <Mono className="text-ink">{r.routePath ?? "—"}</Mono>
              </span>
              <span>
                Method <Mono className="text-ink">{r.method ?? "—"}</Mono>
              </span>
              <span>
                Build <Mono className="text-ink">{r.build ? r.build.slice(0, 8) : "—"}</Mono>
              </span>
              {r.browser ? <span>{r.browser}</span> : null}
            </div>
            {r.cause ? (
              <div>
                <span className="font-semibold text-ink">Cause: </span>
                <span className="text-danger">{r.cause}</span>
              </div>
            ) : null}
            <pre className="max-h-[420px] overflow-auto rounded-control border border-line bg-canvas p-3 font-mono text-[11.5px] leading-[1.5] whitespace-pre-wrap text-ink">
              {r.stack ?? `${r.name ?? "Error"}: ${r.message ?? ""}`}
            </pre>
          </div>
        </details>
      ))}
    </div>
  );
}

import Link from "next/link";
import { ADMIN } from "@/lib/admin-routes";
import { getConfig } from "@/lib/config/store";
import { stamp } from "@/lib/format";
import {
  frequentServerErrors,
  normaliseCode,
  serverErrorCounts,
  serverErrors,
  type ServerErrorRow,
} from "@/lib/services/server-errors-service";
import { AdminPage } from "../_shell/admin-page";
import { requirePlatformAdmin } from "../_shell/context";
import { Card, CardHead, DataTable, Mono, Pill, TD, TH, btnClass } from "../_shell/kit";

/**
 * SERVER ERRORS — the code behind "This screen could not be drawn".
 *
 * That screen shows only a code, and the error it stands for was written to the
 * container's console, which every deploy throws away. Every one is kept now
 * (`lib/server-errors.ts`, from `onRequestError`), so a code somebody quotes is
 * typed in here and answered: which screen, whose, when, and the error itself.
 * Platform administrators only — a stack trace names tables and code paths.
 */
export default async function ServerErrorsPage({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  await requirePlatformAdmin();
  const code = normaliseCode((await searchParams).code);
  const [counts, rows, frequent, config] = await Promise.all([
    serverErrorCounts(),
    serverErrors(code),
    code ? Promise.resolve([]) : frequentServerErrors(),
    getConfig(),
  ]);
  const keepDays = config["errors.retentionDays"];

  return (
    <AdminPage
      title="Server errors"
      figures={[
        { label: "Last 24 hours", value: counts.day, tone: counts.day ? "warn" : undefined },
        { label: "Last 7 days", value: counts.week },
        { label: "Different codes · 7 days", value: counts.codes },
        { label: "Screens affected · 7 days", value: counts.screens },
      ]}
    >
      <Card>
        <form method="get" action={ADMIN.serverErrors()} className="flex flex-wrap items-center gap-3 px-[18px] py-3.5">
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
            <Link href={ADMIN.serverErrors()} className={btnClass("plain")}>
              Show all
            </Link>
          ) : null}
        </form>
      </Card>

      {code ? (
        <Card>
          <CardHead title={<>Code <Mono>{code}</Mono></>}>
            <span className="text-sm text-muted">
              {rows.length ? `${rows.length === 100 ? "100+" : rows.length} time${rows.length === 1 ? "" : "s"}` : null}
            </span>
          </CardHead>
          {rows.length ? (
            <ErrorList rows={rows} open />
          ) : (
            <div className="px-[18px] py-8 text-center text-muted">
              No error with this code is kept. It may be older than {keepDays} days, from before codes were kept, or the
              screen failed in the browser rather than on the server — a browser failure shows no code to look up here.
            </div>
          )}
        </Card>
      ) : (
        <>
          <Card>
            <CardHead title="Keeps coming back · 7 days" />
            {frequent.length === 0 ? (
              <div className="px-[18px] py-8 text-center text-muted">No server error this week.</div>
            ) : (
              <DataTable>
                <thead>
                  <tr>
                    <TH>Code</TH>
                    <TH>Screen</TH>
                    <TH>Error</TH>
                    <TH align="right">Times</TH>
                    <TH align="right">People</TH>
                    <TH>Last</TH>
                  </tr>
                </thead>
                <tbody>
                  {frequent.map((f) => (
                    <tr key={`${f.digest}|${f.routePath ?? ""}`}>
                      <TD>
                        <Link href={ADMIN.serverErrors(f.digest)} className="font-mono text-xs">
                          {f.digest}
                        </Link>
                      </TD>
                      <TD className="whitespace-nowrap">
                        <Mono>{f.routePath ?? "—"}</Mono>
                      </TD>
                      <TD className="max-w-[420px] truncate" >
                        <span title={f.message ?? undefined}>{firstLine(f.message)}</span>
                      </TD>
                      <TD align="right" className="tabular-nums">{f.times}</TD>
                      <TD align="right" className="tabular-nums">{f.people}</TD>
                      <TD className="whitespace-nowrap">{stamp(f.lastAt)}</TD>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            )}
          </Card>

          <Card>
            <CardHead title="Latest">
              <span className="text-sm text-muted">Kept {keepDays} days</span>
            </CardHead>
            {rows.length ? (
              <ErrorList rows={rows} />
            ) : (
              <div className="px-[18px] py-8 text-center text-muted">No server error is kept yet.</div>
            )}
          </Card>
        </>
      )}
    </AdminPage>
  );
}

function firstLine(message: string | null): string {
  return (message ?? "").split("\n")[0] || "—";
}

const KIND: Record<string, string> = { render: "Screen", route: "Route", action: "Save (action)", proxy: "Proxy" };

/** One row per occurrence; the full error opens under it. */
function ErrorList({ rows, open = false }: { rows: ServerErrorRow[]; open?: boolean }) {
  return (
    <div className="flex flex-col">
      {rows.map((r) => (
        <details key={r.id} open={open && rows.length <= 3} className="border-b border-divider px-[18px] py-3 last:border-b-0">
          <summary className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1">
            <span className="whitespace-nowrap text-muted">{stamp(r.occurredAt)}</span>
            <Link href={ADMIN.serverErrors(r.digest)} className="font-mono text-xs">
              {r.digest}
            </Link>
            <Pill tone="muted">{KIND[r.routeType ?? ""] ?? r.routeType ?? "—"}</Pill>
            <Mono className="text-ink">{r.path ?? r.routePath ?? "—"}</Mono>
            <span className="text-muted">{r.userName ?? "Not signed in"}</span>
            <span className="min-w-0 flex-1 truncate font-medium text-danger">{firstLine(r.message)}</span>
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

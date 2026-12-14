import { getConfig } from "@/lib/config/store";
import { normaliseCode, serverErrorCounts, serverErrors } from "@/lib/services/server-errors-service";
import { AdminPage, routeTabs } from "../../_shell/admin-page";
import { requirePlatformAdmin } from "../../_shell/context";
import { Card, CardHead, Mono } from "../../_shell/kit";
import { CodeLookup, ErrorList, errorTabs } from "../_parts";

/**
 * EVERY OCCURRENCE — one row each time something failed, newest first, and the
 * code lookup: the number a person quotes from "This screen could not be
 * drawn" is typed in and answered. Each row says which problem it belongs to.
 */
export default async function ErrorOccurrencesPage({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  await requirePlatformAdmin();
  const code = normaliseCode((await searchParams).code);
  const [counts, rows, config] = await Promise.all([serverErrorCounts(), serverErrors(code), getConfig()]);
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
      tabs={routeTabs(errorTabs({ occurrences: counts.week }), "occurrences")}
    >
      <Card>
        <CodeLookup code={code} />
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
              No error with this code is kept. It may be older than {keepDays} days, or from before codes were kept. An
              error in the browser shows no code — find it under Problems.
            </div>
          )}
        </Card>
      ) : (
        <Card>
          <CardHead title="Latest">
            <span className="text-sm text-muted">Kept {keepDays} days</span>
          </CardHead>
          {rows.length ? <ErrorList rows={rows} /> : <div className="px-[18px] py-8 text-center text-muted">No error is kept yet.</div>}
        </Card>
      )}
    </AdminPage>
  );
}

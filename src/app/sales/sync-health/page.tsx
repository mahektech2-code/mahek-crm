import { nowMs, stamp } from "@/lib/format";
import { getConfig } from "@/lib/config/store";
import { managerScope, syncHealth } from "@/lib/services/sales-service";
import { countHeld, heldFromHandsets } from "@/lib/services/mbos-held-service";
import { requireUser } from "@/lib/auth";
import { isPlatformAdmin, levelInApp } from "@/lib/access-control";
import { HeldList } from "./held-list";
import {
  Banner,
  Cell,
  Empty,
  EntityLink,
  HeadCell,
  MetricRow,
  Pill,
  Row,
  ScreenHeader,
  SortHead,
  Table,
} from "@/components/console/parts";
import { readSort, sortHref, sortRows, type SortColumns } from "@/components/console/sort";

export const metadata = { title: "Sync health — Sales Dashboard — MahekOne" };

/**
 * Whose handset has gone quiet, whose last pushes were refused, and what is
 * still sitting on each phone.
 *
 * The outbox column is the PHONE'S OWN COUNT, from its last report (builds
 * from Dec 2026 send it with every sync). It is drawn with its age, because a
 * phone that went quiet holding three orders is exactly the row that matters
 * and its count is as old as its silence. A blank is a build that does not
 * report, never "nothing waiting".
 */
function waited(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  if (h < 1) return `${Math.max(1, Math.round(ms / 60_000))}m`;
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ sort?: string; dir?: string }>;
}) {
  const params = await searchParams;
  const user = await requireUser();
  const [rows, config, scope, level, platformAdmin] = await Promise.all([
    syncHealth(),
    getConfig(),
    managerScope(),
    levelInApp(user, "sales"),
    isPlatformAdmin(user),
  ]);
  const [held, heldCount] = await Promise.all([heldFromHandsets(scope.salesmanIds), countHeld(scope.salesmanIds)]);
  const canDecide = platformAdmin || level === "manager" || level === "admin";
  const quietHours = config["mbos.sync.quietHours"];
  const alertHours = config["mbos.sync.outboxAlertHours"];

  const now = nowMs();
  const quietMs = quietHours * 60 * 60 * 1000;
  const quiet = rows.filter((r) => !r.lastSeenAt || now - r.lastSeenAt.getTime() > quietMs);
  const refused = rows.filter((r) => r.rejected7d > 0 || r.unresolvedConflicts > 0);
  const totalRejected = rows.reduce((sum, r) => sum + r.rejected7d, 0);
  const onPhones = rows.reduce((sum, r) => sum + (r.outboxUnsent ?? 0), 0);
  const overdue = (r: (typeof rows)[number]) =>
    !!r.outboxUnsent && !!r.outboxOldestAt && now - r.outboxOldestAt.getTime() > alertHours * 3_600_000;
  const holding = rows.filter(overdue);

  /* Sorting is DISPLAY ONLY. The three figures above the table are counted
     over every handset the scope allows and never over the sorted copy —
     re-ordering a list changes where a row sits, not whether it is in the set,
     and a "quiet handsets" count that moved when somebody clicked a column
     would be the screen disagreeing with itself. The quiet and refused sets
     are the same rows by reference, so `includes` below is unaffected by the
     copy `sortRows` returns. */
  const sort = readSort(params, COLUMNS);
  const sorted = sortRows(rows, sort, COLUMNS);
  const head = (key: string, label: string, width?: number, align?: "left" | "right") => (
    <SortHead
      width={width}
      align={align}
      href={sortHref("/sales/sync-health", sort, key)}
      active={sort.key === key}
      dir={sort.dir}
    >
      {label}
    </SortHead>
  );

  return (
    <div className="p-6">
      <ScreenHeader
        title="Sync health"
        subtitle="When each handset last reached MahekOne, what is still waiting on it, and what it sent that the server refused or flagged."
      />

      <Banner
        tone="info"
        title="What is still on the phones"
        body={`“On the phone” is the handset's own count of records it has saved and not yet delivered, from its last report — so a phone that has gone quiet shows what it was holding when it went quiet. A blank means that phone's app is too old to say. Phones keep trying on their own, a phone that has gone quiet while holding work is woken by a silent push, and once the oldest record has waited ${alertHours} hours the salesman and his manager are told. Records the server would refuse, or kept failing to save, are taken off the phone and held above for you.`}
      />

      <MetricRow
        metrics={[
          {
            label: "Held for the office",
            value: String(heldCount),
            sub: "taken off the phone, waiting on you",
            tone: heldCount ? "warn" : undefined,
          },
          {
            label: "Still on phones",
            value: String(onPhones),
            sub: holding.length
              ? `${holding.length} phone${holding.length === 1 ? "" : "s"} past ${alertHours}h`
              : "records not yet delivered",
            tone: holding.length ? "warn" : undefined,
          },
          {
            label: "Quiet handsets",
            value: String(quiet.length),
            sub: `no signal in ${quietHours}h`,
            tone: quiet.length ? "warn" : undefined,
          },
          {
            label: "Rejected in 7 days",
            value: String(totalRejected),
            tone: totalRejected ? "danger" : undefined,
          },
          {
            label: "Unresolved conflicts",
            value: String(rows.reduce((sum, r) => sum + r.unresolvedConflicts, 0)),
          },
        ]}
      />

      {held.length ? (
        <section className="mb-6">
          <h2 className="mb-1 text-[15px] font-semibold text-ink">Held from handsets</h2>
          <p className="mb-3 text-[13px] text-muted">
            A rule would have refused these, so they were taken off the phone and kept here rather than left
            stuck on it. Correct what the reason names — the credit, the product, the shop — and Apply; or
            Discard, and the salesman is told why. Anything that waited on a held record goes in after it. Visits,
            journeys and expenses the server itself failed to save are tried again every hour on their own.
            {heldCount > held.length ? ` The oldest ${held.length} of ${heldCount} are listed.` : null}
          </p>
          <HeldList rows={held} canDecide={canDecide} />
        </section>
      ) : null}

      {rows.length === 0 ? (
        <Empty title="Nobody holds the Salesman App" body="The field team is whoever has been granted it." />
      ) : (
        <Table
          minWidth={1350}
          head={
            <>
              {head("name", "Salesman", 200)}
              {/* The handset column is the model string as the phone reported
                  it, and one manufacturer spells its own devices three ways —
                  so an alphabetical pass over it groups nothing anybody asked
                  about. The state column is the other two together, drawn as
                  pills; sorting by them is sorting by "quiet, then refused,
                  then healthy", which is exactly what the two numeric columns
                  beside it already answer with a figure. */}
              <HeadCell width={220}>Handset</HeadCell>
              {head("spoke", "Last spoke", 190)}
              {head("outbox", "On the phone", 170, "right")}
              {head("rejected", "Rejected, 7d", 140, "right")}
              {head("conflicted", "Conflicts, 7d", 160, "right")}
              {head("unresolved", "Unresolved", 170, "right")}
              <HeadCell>State</HeadCell>
            </>
          }
        >
          {sorted.map((r, i) => {
            const isQuiet = quiet.includes(r);
            return (
              <Row key={r.salesmanId} striped={i % 2 === 1}>
                <Cell truncate={200}>
                  <EntityLink
                    href={`/sales/people/${r.salesmanId}`}
                  >
                    {r.salesmanName}
                  </EntityLink>
                </Cell>
                <Cell truncate={220}>
                  {r.model ?? r.platform ?? <span className="text-muted">No handset bound</span>}
                </Cell>
                <Cell>
                  {r.lastSeenAt ? (
                    stamp(r.lastSeenAt)
                  ) : (
                    <span className="text-muted">Never</span>
                  )}
                </Cell>
                <Cell align="right">
                  {r.outboxUnsent === null ? (
                    <span className="text-muted" title="This phone's app is too old to report what it is holding.">—</span>
                  ) : r.outboxUnsent === 0 ? (
                    <span className="text-muted">0</span>
                  ) : (
                    <span
                      className={overdue(r) ? "font-medium text-danger" : "text-ink"}
                      title={[
                        r.outboxAt ? `Counted ${stamp(r.outboxAt)}` : null,
                        r.outboxStuck ? `${r.outboxStuck} no longer retrying on their own` : null,
                        r.outboxCourierAt ? `Last sent with the app shut ${stamp(r.outboxCourierAt)}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    >
                      {r.outboxUnsent}
                      {r.outboxOldestAt ? ` · oldest ${waited(now - r.outboxOldestAt.getTime())}` : ""}
                    </span>
                  )}
                </Cell>
                <Cell align="right">
                  {r.rejected7d > 0 ? (
                    <span className="text-danger font-medium">{r.rejected7d}</span>
                  ) : (
                    <span className="text-muted">0</span>
                  )}
                </Cell>
                <Cell align="right">
                  {r.conflicted7d > 0 ? r.conflicted7d : <span className="text-muted">0</span>}
                </Cell>
                <Cell align="right">
                  {r.unresolvedConflicts > 0 ? (
                    <span className="text-danger font-medium">{r.unresolvedConflicts}</span>
                  ) : (
                    <span className="text-muted">0</span>
                  )}
                </Cell>
                <Cell>
                  {overdue(r) ? (
                    <Pill tone="danger">Holding work</Pill>
                  ) : isQuiet ? (
                    <Pill tone="warn">Quiet</Pill>
                  ) : refused.includes(r) ? (
                    <Pill tone="danger">Being refused</Pill>
                  ) : (
                    <Pill tone="success">Healthy</Pill>
                  )}
                </Cell>
              </Row>
            );
          })}
        </Table>
      )}
    </div>
  );
}

/**
 * What each sortable column is worth.
 *
 * "Last spoke" is the reason this screen wanted sorting at all — the query
 * orders by it already, and the question underneath it is asked both ways: who
 * has been silent longest, and who is still reporting. A handset that has
 * never spoken has no date and sorts LAST in either direction, which is right
 * here: it is a person who has never signed in on a phone rather than one who
 * has gone quiet, and the metric above the table is where that is said.
 */
const COLUMNS: SortColumns<{
  salesmanName: string;
  lastSeenAt: Date | string | null;
  outboxUnsent: number | null;
  rejected7d: number;
  conflicted7d: number;
  unresolvedConflicts: number;
}> = {
  name: (r) => r.salesmanName,
  spoke: (r) => (r.lastSeenAt ? new Date(r.lastSeenAt).getTime() : null),
  outbox: (r) => r.outboxUnsent,
  rejected: (r) => r.rejected7d,
  conflicted: (r) => r.conflicted7d,
  unresolved: (r) => r.unresolvedConflicts,
};

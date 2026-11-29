import Link from "next/link";
import { APP_TIMEZONE } from "@/lib/business-date";
import { homePinsForTeam } from "@/lib/services/sales-service";
import { getSetting } from "@/lib/config/store";
import { Banner, Cell, Empty, EntityLink, HeadCell, Pill, Row, ScreenHeader, Table } from "@/components/console/parts";
import { plural } from "@/components/console/words";
import { HomePinActions } from "./home-pin-actions";

export const metadata = { title: "Home pins — Sales Dashboard — MahekOne" };

/**
 * WHERE EACH SALESMAN LIVES, and who said so.
 *
 * A working day runs from leaving home to getting back to it, so the pin
 * decides hours. A salesman saves it from the phone standing at home and a
 * manager approves it here, or a manager sets it here himself. The evidence a
 * decision needs is on the row: how many of his punch-ins over the last 30
 * days were inside the circle of the pin being decided. A pin nobody has ever
 * punched in near is the one to ask about.
 *
 * docs/agents/home-time-and-field-integrity.md.
 */
export default async function Page() {
  const [rows, radius, companyKm] = await Promise.all([
    homePinsForTeam(),
    getSetting("mbos.attendance.homeRadiusM"),
    getSetting("mbos.attendance.nearHomeKm"),
  ]);
  const waiting = rows.filter((r) => r.pending);
  const none = rows.filter((r) => !r.approved && !r.pending);

  return (
    <div className="p-6">
      <ScreenHeader
        title="Home pins"
        subtitle={`Where each salesman lives. A working day is counted from leaving this spot to getting back to it, inside a ${radius} m circle. He saves it from the phone standing at home and a manager approves it, or a manager sets it here. Nobody may approve their own.`}
        actions={
          <Link
            href="/sales/attendance"
            className="rounded-control border border-line bg-surface px-3 py-1.5 text-[13px] text-body no-underline hover:bg-canvas hover:no-underline"
          >
            ← Attendance
          </Link>
        }
      />

      {waiting.length || none.length ? (
        <Banner
          tone="warn"
          title={[
            waiting.length ? `${plural(waiting.length, "pin")} waiting for you` : null,
            none.length ? `${plural(none.length, "salesman", "salesmen")} with no pin` : null,
          ]
            .filter(Boolean)
            .join(", ")}
          body="Until a pin is approved, that salesman's home time is not measured and nothing is taken off his hours."
        />
      ) : null}

      {rows.length === 0 ? (
        <Empty title="Nobody holds the Salesman App" body="The field team is whoever has been granted it on the Access screen." />
      ) : (
        <Table
          minWidth={1240}
          head={
            <>
              <HeadCell width={200}>Salesman</HeadCell>
              <HeadCell width={210}>Status</HeadCell>
              <HeadCell width={220}>Where</HeadCell>
              <HeadCell width={110}>Reading</HeadCell>
              <HeadCell width={170}>Punch-ins near it</HeadCell>
              <HeadCell width={140}>Near-home distance</HeadCell>
              <HeadCell>Action</HeadCell>
            </>
          }
        >
          {rows.map((r, i) => {
            const shown = r.pending ?? r.approved;
            return (
              <Row key={r.salesmanId} striped={i % 2 === 1}>
                <Cell truncate={200}>
                  <EntityLink href={`/sales/people/${r.salesmanId}`}>{r.salesmanName}</EntityLink>
                </Cell>
                <Cell>
                  {r.pending ? (
                    <>
                      <Pill tone="warn">Waiting for you</Pill>
                      <span className="block text-[12px] text-muted">
                        {r.pending.replacesApproved ? "a move, " : ""}saved from the phone {when(r.pending.proposedAt)}
                      </span>
                    </>
                  ) : r.approved ? (
                    <>
                      <Pill tone="success">Approved</Pill>
                      <span className="block text-[12px] text-muted">
                        {r.approved.source === "handset" ? "by" : "set by"} {r.approved.decidedByName ?? "a manager"}, {when(r.approved.decidedAt)}
                      </span>
                    </>
                  ) : (
                    <Pill tone="danger">No pin</Pill>
                  )}
                </Cell>
                <Cell>
                  {shown ? (
                    <>
                      <span className="tabular-nums">
                        {shown.lat.toFixed(5)}, {shown.lng.toFixed(5)}
                      </span>
                      {shown.landmark ? <span className="block text-[12px] text-muted">{shown.landmark}</span> : null}
                      <a
                        href={`https://www.google.com/maps?q=${shown.lat},${shown.lng}`}
                        target="_blank"
                        rel="noreferrer"
                        className="block text-[12px]"
                      >
                        Open on the map
                      </a>
                    </>
                  ) : (
                    <span className="text-muted">None</span>
                  )}
                </Cell>
                <Cell>
                  {r.pending?.accuracyM != null ? (
                    `±${r.pending.accuracyM} m`
                  ) : r.approved ? (
                    <span className="text-muted">{r.approved.source === "manager" ? "typed in" : r.approved.source === "punch_in_spot" ? "usual punch-in" : "from the phone"}</span>
                  ) : (
                    <span className="text-muted">None</span>
                  )}
                </Cell>
                <Cell>
                  {shown ? (
                    <span className={r.punchInsTotal && r.punchInsNear === 0 ? "text-warn-ink" : undefined}>
                      {r.punchInsNear} of {plural(r.punchInsTotal, "day")}
                      <span className="block text-[12px] text-muted">
                        {r.punchInsTotal && r.punchInsNear === 0 ? "he has never punched in here" : `within ${radius} m, last 30 days`}
                      </span>
                    </span>
                  ) : r.usualSpotDays ? (
                    <span className="text-muted">
                      usual spot on {plural(r.usualSpotDays, "day")} of {r.punchInsTotal}
                    </span>
                  ) : (
                    <span className="text-muted">None</span>
                  )}
                </Cell>
                <Cell>
                  {r.nearHomeKm == null ? (
                    <span className="text-muted">{companyKm} km (company)</span>
                  ) : r.nearHomeKm === 0 ? (
                    <span>off for him</span>
                  ) : (
                    `${r.nearHomeKm} km`
                  )}
                </Cell>
                <Cell>
                  <HomePinActions
                    salesmanId={r.salesmanId}
                    salesmanName={r.salesmanName}
                    pendingId={r.pending?.id ?? null}
                    hasApproved={r.approved != null}
                    canUseUsualSpot={!r.approved && (r.usualSpotDays ?? 0) >= 5}
                    nearHomeKm={r.nearHomeKm}
                    companyKm={companyKm}
                  />
                </Cell>
              </Row>
            );
          })}
        </Table>
      )}
    </div>
  );
}

function when(at: Date | string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: APP_TIMEZONE,
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(at));
}

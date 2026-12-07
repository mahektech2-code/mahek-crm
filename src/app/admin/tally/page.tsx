import { Suspense } from "react";
import Link from "next/link";
import { ADMIN } from "@/lib/admin-routes";
import { APP_TIMEZONE, calendarDate, localMinutesSince } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import { clock, nowMs, shortDate } from "@/lib/format";
import { currentTallyCompany, tallyCopyCounts } from "@/lib/services/tally-read-service";
import { lastGoodTallyRun, probeTallyHosts, tallyRuns } from "@/lib/services/tally-sync-service";
import { AdminPage } from "../_shell/admin-page";
import { requirePlatformAdmin } from "../_shell/context";
import { BtnLink, Card, CardHead, DataTable, Dot, Mono, Pill, TD, TH } from "../_shell/kit";
import { clockText, insideWindow, readWindow } from "@/lib/tally/window";
import { cx } from "@/components/ui/primitives";
import { ReadNowButton } from "./read-now-button";

export const metadata = { title: "Tally — Admin Console — MahekOne" };

/**
 * ADMIN → TALLY. Is MahekOne reading TallyPrime, and if not, why.
 *
 * The office PCs, asked live whether Tally is answering; every read the
 * half-hourly cycle has made, offline ones included; and Read now. What was
 * read — the bills, debtors and vouchers — is Accounts → Tally, where the
 * ledger desk works. See docs/agents/tally.md.
 */
export default async function TallyAdminPage() {
  await requirePlatformAdmin();
  const [config, runs, good, current] = await Promise.all([getConfig(), tallyRuns(60), lastGoodTallyRun(), currentTallyCompany()]);
  const counts = current ? await tallyCopyCounts(current.company) : null;
  const now = nowMs();
  const today = calendarDate(new Date(now));
  const when = (d: Date | null) => (!d ? "Never" : calendarDate(d) === today ? `${clock(d)} today` : `${shortDate(d)}, ${clock(d)}`);

  const window = readWindow(config["tally.readFrom"], config["tally.readUntil"]);
  const hours = window ? `between ${clockText(window.from)} and ${clockText(window.until)} India time` : "round the clock";
  const minute = localMinutesSince(today, now) ?? 0;
  // Outside office hours the PCs are SUPPOSED to be off: nothing is red then.
  const officeHours = insideWindow(minute, window);

  // Late: a working day, inside office hours, past the hour Tally should have
  // answered by, and no good read since midnight. Red at 11pm told somebody to
  // go and switch on a PC in an empty office.
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: APP_TIMEZONE, hour: "numeric", hourCycle: "h23", weekday: "short" }).formatToParts(new Date(now));
  const hour = Number(parts.find((x) => x.type === "hour")?.value ?? 0);
  const sunday = parts.find((x) => x.type === "weekday")?.value === "Sun";
  const readToday = good?.finishedAt ? calendarDate(good.finishedAt) === today : false;
  const late = config["tally.enabled"] && !sunday && officeHours && hour >= config["tally.expectedByHour"] && !readToday;
  // The day's window has closed with nothing read: worth saying, not alarming.
  const missedToday = config["tally.enabled"] && !sunday && !officeHours && window !== null && minute > window.until && !readToday;
  const last = runs[0] ?? null;

  return (
    <AdminPage
      title="Tally"
      subtitle={`TallyPrime on the office PCs, read every half hour ${hours} over Tailscale. Reading changes nothing in Tally; only Confirm on Bills to make in Tally writes, when it is set to create the bill.`}
      actions={
        <>
          <BtnLink href="/accounts/tally">Open in Accounts</BtnLink>
          <BtnLink href={ADMIN.settingsFor("accounts", "payments")}>Settings</BtnLink>
          <ReadNowButton />
        </>
      }
      figures={[
        {
          label: "Last good read",
          value: when(good?.finishedAt ?? null),
          sub: good ? `from ${good.host}` : "nothing read yet",
          dot: late ? "danger" : good ? "ok" : "warn",
          tone: late ? "danger" : undefined,
        },
        {
          label: "Last attempt",
          value: last ? (last.ok ? "Read" : last.offline ? "PCs off" : last.finishedAt ? "Failed" : "Reading…") : "—",
          sub: last ? when(last.startedAt) : "never tried",
          tone: last && !last.ok && !last.offline && last.finishedAt ? "danger" : undefined,
        },
        { label: "Vouchers held", value: counts ? counts.vouchers.toLocaleString("en-IN") : "—", sub: counts?.newestVoucher ? `newest dated ${shortDate(counts.newestVoucher)}` : undefined },
        { label: "Ledgers held", value: counts ? counts.ledgers.toLocaleString("en-IN") : "—", sub: current?.company },
      ]}
    >
      {!config["tally.enabled"] ? (
        <Card className="border-warn px-[18px] py-3.5 text-sm">
          <b className="text-ink">Reading Tally is switched off.</b> Nothing is read until it is switched on in{" "}
          <Link href={ADMIN.settingsFor("accounts", "payments")}>Settings → Accounts → Tally</Link>.
        </Card>
      ) : late ? (
        <Card className="border-danger px-[18px] py-3.5 text-sm">
          <b className="text-danger">Tally has not been read today.</b> It is past {config["tally.expectedByHour"]}:00. Check that a Tally PC is switched on, TallyPrime is open
          with the company loaded, and Tailscale shows Connected on it. The PCs&apos; status is below.
        </Card>
      ) : missedToday ? (
        <Card className="px-[18px] py-3.5 text-sm text-muted">
          <b className="text-ink">Tally was not read today.</b> Office hours are over, so the PCs being off now is expected. Reads start again at{" "}
          {window ? clockText(window.from) : ""} on the next working day.
        </Card>
      ) : null}

      <div className="grid items-start gap-[18px]" style={{ gridTemplateColumns: "minmax(0,1fr) minmax(0,1.6fr)" }}>
        <Card>
          <CardHead title="Office PCs">
            <span className="text-xs text-muted">
              asked just now, in the order they are tried{officeHours ? "" : " · outside office hours, so off is expected"}
            </span>
          </CardHead>
          <Suspense fallback={<div className="px-[18px] py-4 text-sm text-muted">Asking each PC…</div>}>
            <Probes offExpected={!officeHours} />
          </Suspense>
          <div className="border-t border-divider px-[18px] py-3 text-xs text-muted">
            Both PCs open one set of books (stored on Tallyserver), so whichever answers first is read. A PC needs to be on, with Tailscale connected and TallyPrime
            open with the company loaded and its server on port 9000. Read automatically {hours}; Read Tally now works at any hour.
          </div>
        </Card>

        <Card flush>
          <CardHead title="Reads">
            <span className="text-xs text-muted">every attempt, newest first · kept 90 days</span>
          </CardHead>
          <DataTable>
            <thead>
              <tr>
                <TH>When</TH>
                <TH>Result</TH>
                <TH>PC</TH>
                <TH align="right">Vouchers</TH>
                <TH align="right">New · changed · removed</TH>
                <TH align="right">Tally took</TH>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <TD className="whitespace-nowrap">{when(r.startedAt)}</TD>
                  <TD>
                    <span title={r.error ?? undefined}>
                      {r.ok ? <Pill tone="ok">Read</Pill> : r.offline ? <Pill tone="muted">PCs off</Pill> : !r.finishedAt ? <Pill tone="info">Reading</Pill> : <Pill tone="danger">Failed</Pill>}
                    </span>
                    {r.error && !r.ok ? <div className="mt-0.5 max-w-[340px] truncate text-xs text-muted" title={r.error}>{r.error}</div> : null}
                    {r.ok ? (
                      <div className={cx("mt-0.5 max-w-[340px] truncate text-xs", r.einvoiceError ? "text-warn-ink" : "text-muted")} title={r.einvoiceError ?? undefined}>
                        {r.einvoiceError ? `E-invoices: ${r.einvoiceError}` : `${r.einvoices} with an e-invoice or e-way bill`}
                      </div>
                    ) : null}
                  </TD>
                  <TD>{r.host ? <Mono>{r.host}</Mono> : "—"}</TD>
                  <TD align="right">{r.ok ? r.vouchers.toLocaleString("en-IN") : "—"}</TD>
                  <TD align="right">{r.ok ? `${r.added} · ${r.changed} · ${r.removed}` : "—"}</TD>
                  <TD align="right">{r.tallyMs != null ? `${(r.tallyMs / 1000).toFixed(1)}s` : "—"}</TD>
                </tr>
              ))}
              {runs.length === 0 ? (
                <tr>
                  <TD colSpan={6} className="py-6 text-center text-muted">
                    Not tried yet. The half-hourly cycle tries next ({hours}), or press Read Tally now.
                  </TD>
                </tr>
              ) : null}
            </tbody>
          </DataTable>
        </Card>
      </div>
    </AdminPage>
  );
}

async function Probes({ offExpected }: { offExpected: boolean }) {
  const probes = await probeTallyHosts();
  if (probes.length === 0) return <div className="px-[18px] py-4 text-sm text-muted">No PCs are set — add them in Settings.</div>;
  return (
    <>
      {probes.map((p, i) => (
        <div key={p.host} className="flex items-center gap-3 border-b border-divider px-[18px] py-3 text-sm last:border-b-0">
          <Dot tone={p.online ? "ok" : offExpected ? "muted" : "danger"} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <Mono>{p.host}</Mono>
              {i === 0 ? <span className="text-xs text-muted">tried first</span> : <span className="text-xs text-muted">standby</span>}
            </div>
            <div className="text-xs text-muted">{p.detail}</div>
          </div>
          <span className="text-xs text-muted tabular-nums">{p.ms} ms</span>
        </div>
      ))}
    </>
  );
}

import Link from "next/link";
import type { MyHr } from "@/lib/hrms/services/my-hr";
import { hrmsLink } from "@/lib/hrms/registry";
import { HRMS_TONES } from "@/lib/hrms/vocab";
import { addDaysISO, monLabel } from "@/lib/hrms/time";
import { fdLong, inr } from "@/lib/erp/ui";
import { longDate } from "@/lib/format";
import { cx } from "@/components/ui/primitives";
import { Badge } from "@/app/erp/_ui/badge";
import { CardGrid } from "@/components/ui/card-grid";
import { LauncherCheckIn } from "@/components/checkin/launcher-check-in";
import { verdictLine } from "@/lib/hrms/engines/advance";
import { HIcon } from "./icons";

/**
 * MY HR (Dec 2026) — the HRMS home for somebody who sees only their own
 * records. One page answers the five things an employee opens HR for: am I
 * in today, how much leave is left, when and how much was I paid, can I take
 * an advance, and what have I asked for. Every figure comes from
 * `services/my-hr.ts`, which the handset's "My days & pay" reads too.
 */

const money = (p: number | null | undefined) => (p == null ? "—" : inr(p) || "₹0");
const first = (n: string) => n.trim().split(/\s+/)[0] ?? n;
const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;

type Need = { l: string; sub: string; tone: "danger" | "warn" | "brand"; href: string };
const DOT = { danger: "bg-danger", warn: "bg-warn", brand: "bg-brand" } as const;

function Tile({ label, value, sub, href, tone }: { label: string; value: string; sub: string; href: string; tone?: "danger" | "success" }) {
  return (
    <Link href={href} className="block rounded-[8px] border border-line bg-surface px-4 py-3 no-underline hover:border-brand hover:no-underline">
      <div className="text-[12px] text-muted">{label}</div>
      <div className={cx("mt-0.5 text-[20px] font-semibold", tone === "danger" ? "text-danger" : tone === "success" ? "text-success" : "text-ink")}>{value}</div>
      <div className="mt-0.5 truncate text-[12px] text-muted">{sub}</div>
    </Link>
  );
}

function Card({ title, action, children }: { title: string; action?: { l: string; href: string }; children: React.ReactNode }) {
  return (
    <section className="rounded-[8px] border border-line bg-surface p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-[14px] font-semibold text-ink">{title}</h2>
        {action ? (
          <Link href={action.href} className="text-[13px] font-medium text-brand">
            {action.l}
          </Link>
        ) : null}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}

export function MyHrHome({ me, today }: { me: MyHr; today: string }) {
  const t = me.today;
  const adv = me.advance;
  const slip = me.payslip;

  const needs: Need[] = [];
  if (me.openDays) needs.push({ l: `${days(me.openDays)} not checked out`, sub: "That month’s salary waits until they are closed. Ask for a correction.", tone: "danger", href: hrmsLink("pendingOut") });
  if (me.gaps.length)
    needs.push({ l: `Your record is missing ${me.gaps.length === 1 ? me.gaps[0].label.toLowerCase() : `${me.gaps.length} things`}`, sub: me.gaps.map((g) => g.label).join(" · "), tone: "warn", href: hrmsLink("employees") });
  if (slip?.paidOn && slip.paidOn >= addDaysISO(today, -10)) needs.push({ l: `${monLabel(slip.month)} salary paid`, sub: `${money(slip.inHandPaise)} on ${fdLong(slip.paidOn)}`, tone: "brand", href: hrmsLink("payroll", { open: slip.id }) });

  const deductions = slip ? slip.pfPaise + slip.esicPaise + slip.ptPaise + slip.advancePaise + slip.latePaise : 0;

  return (
    <div className="px-6 pt-6 pb-10">
      <div className="text-[13px] text-muted">{longDate(today)}</div>
      <h1 className="mt-1 text-[20px] font-semibold text-ink">Hello, {first(me.employee.name)}</h1>
      <div className="mt-0.5 text-[13px] text-muted">{[me.employee.position, me.employee.office, me.employee.code].filter(Boolean).join(" · ")}</div>

      <CardGrid min={200} gap="gap-3" className="mt-4">
        <Tile
          label="Today"
          value={t.checkIn ? (t.checkOut ? `${t.checkIn} – ${t.checkOut}` : `In ${t.checkIn}`) : "Not punched in"}
          sub={t.field ? "From the handset" : t.checkIn && !t.checkOut ? "Working now" : "Your attendance this month"}
          href={hrmsLink("myAttendance")}
        />
        <Tile label="Leave this year" value={`${me.leave.takenThisYear} day${me.leave.takenThisYear === 1 ? "" : "s"} taken`} sub={me.leave.waiting ? `${me.leave.waiting} request${me.leave.waiting === 1 ? "" : "s"} waiting` : "Nothing waiting"} href={hrmsLink("leave")} />
        <Tile
          label="Salary"
          value={slip ? money(slip.inHandPaise) : "—"}
          sub={me.salaryInProgress ? `${monLabel(me.salaryInProgress.month)}: ${me.salaryInProgress.status.toLowerCase()}` : slip ? `${monLabel(slip.month)}, paid ${slip.paidOn ? fdLong(slip.paidOn) : ""}` : "No salary paid yet"}
          href={hrmsLink("payroll")}
        />
        <Tile
          label="Salary advance"
          value={adv && adv.owedPaise ? `${money(adv.owedPaise)} owed` : "Nothing owed"}
          sub={adv ? (adv.verdict.roomPaise > 0 ? `Up to ${money(adv.verdict.roomPaise)} available` : adv.verdict.kind === "too_new" ? `Opens after ${adv.verdict.eligibleAfterMonths} months` : "None available now") : ""}
          href={hrmsLink("advanceRequests")}
          tone={adv && adv.verdict.roomPaise > 0 && !adv.owedPaise ? "success" : undefined}
        />
      </CardGrid>

      <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="grid content-start gap-4">
          <LauncherCheckIn />

          <Card title="Needs you">
            {needs.length === 0 ? <div className="text-[13px] text-muted">Nothing is waiting for you.</div> : null}
            <div className="grid gap-2">
              {needs.map((n) => (
                <Link key={n.l} href={n.href} className="flex items-center gap-3 rounded-[7px] border border-line px-3 py-2.5 no-underline hover:border-brand hover:no-underline">
                  <span className={cx("size-2 shrink-0 rounded-full", DOT[n.tone])} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14px] text-ink">{n.l}</span>
                    <span className="block truncate text-[12px] text-muted">{n.sub}</span>
                  </span>
                  <HIcon n="chev" s={16} className="text-muted" />
                </Link>
              ))}
            </div>
          </Card>

          <Card title="My requests">
            <div className="mb-3 flex flex-wrap gap-2">
              {[
                { l: "Apply for leave", href: hrmsLink("leave", { new: "1" }) },
                { l: "Ask for an advance", href: hrmsLink("advanceRequests", { new: "1" }) },
                { l: "Claim an expense", href: hrmsLink("expenses", { new: "1" }) },
                { l: "Ask HR for help", href: hrmsLink("help", { new: "1" }) },
              ].map((a) => (
                <Link key={a.l} href={a.href} className="rounded-[7px] border border-line px-3 py-1.5 text-[13px] font-medium text-ink no-underline hover:border-brand hover:no-underline">
                  {a.l}
                </Link>
              ))}
            </div>
            {me.requests.length === 0 ? (
              <div className="text-[13px] text-muted">Nothing asked for in the last four months.</div>
            ) : (
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="bg-heading text-left text-[11px] uppercase tracking-wide text-white">
                    <th className="rounded-l-[5px] px-3 py-2 font-semibold">Date</th>
                    <th className="px-3 py-2 font-semibold">Request</th>
                    <th className="px-3 py-2 font-semibold">Details</th>
                    <th className="rounded-r-[5px] px-3 py-2 font-semibold">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {me.requests.map((r) => (
                    <tr key={`${r.kind}-${r.id}`} className="border-b border-divider last:border-0">
                      <td className="whitespace-nowrap px-3 py-2 text-muted">{fdLong(r.date)}</td>
                      <td className="px-3 py-2">
                        <Link href={hrmsLink(r.tab, { open: r.id })} className="font-medium text-ink">
                          {r.kind}
                        </Link>
                      </td>
                      <td className="max-w-0 truncate px-3 py-2 text-body">{r.what}</td>
                      <td className="px-3 py-2">
                        <Badge label={r.status} tone={HRMS_TONES[r.status] ?? "neutral"} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </div>

        <div className="grid content-start gap-4">
          <Card title={slip ? `Payslip · ${monLabel(slip.month)}` : "Payslip"} action={slip ? { l: "Open", href: hrmsLink("payroll", { open: slip.id }) } : undefined}>
            {slip ? (
              <>
                <div className="text-[12px] text-muted">Reached your bank{slip.paidOn ? ` ${fdLong(slip.paidOn)}` : ""}</div>
                <div className="mt-0.5 text-[24px] font-semibold text-ink">{money(slip.inHandPaise)}</div>
                <dl className="mt-3 grid gap-1.5 text-[13px]">
                  <Row l="You earned" v={money(slip.grossPaise)} />
                  <Row l="Taken out" v={`− ${money(deductions)}`} sub={[slip.pfPaise && `PF ${money(slip.pfPaise)}`, slip.esicPaise && `ESIC ${money(slip.esicPaise)}`, slip.ptPaise && `PT ${money(slip.ptPaise)}`, slip.advancePaise && `advance ${money(slip.advancePaise)}`, slip.latePaise && `late marks ${money(slip.latePaise)}`].filter(Boolean).join(" · ")} />
                  {slip.otherPaise ? <Row l="Paid besides salary" v={money(slip.otherPaise)} /> : null}
                </dl>
              </>
            ) : (
              <div className="text-[13px] text-muted">Your payslip appears here once a salary is paid.</div>
            )}
          </Card>

          {adv ? (
            <Card title="Salary advance" action={{ l: "Ask", href: hrmsLink("advanceRequests", { new: "1" }) }}>
              <dl className="grid gap-1.5 text-[13px]">
                <Row l="Your limit" v={adv.verdict.capPaise ? money(adv.verdict.capPaise) : "—"} />
                <Row l="Still owed" v={money(adv.owedPaise)} />
                {adv.pendingPaise ? <Row l="Asked, waiting" v={money(adv.pendingPaise)} /> : null}
                <Row l="Left to take" v={money(adv.verdict.roomPaise)} strong />
              </dl>
              <div className="mt-2 text-[12px] text-muted">{verdictLine(adv.verdict, money)}</div>
            </Card>
          ) : null}

          <Card title="Coming up" action={{ l: "Holidays", href: hrmsLink("holidays") }}>
            {me.comingUp.length === 0 ? <div className="text-[13px] text-muted">No holidays or leave in the next two months.</div> : null}
            <div className="grid gap-2">
              {me.comingUp.map((c) => (
                <div key={`${c.date}-${c.label}`} className="flex items-center gap-3 text-[13px]">
                  <span className={cx("w-[88px] shrink-0 font-medium", c.kind === "holiday" ? "text-brand" : "text-info")}>{fdLong(c.date)}</span>
                  <span className="text-body">{c.label}</span>
                </div>
              ))}
            </div>
          </Card>

          <Card title="My record" action={{ l: "Open", href: hrmsLink("employees") }}>
            <div className="text-[13px] text-body">
              {me.gaps.length ? `${me.gaps.length} thing${me.gaps.length === 1 ? "" : "s"} missing: ${me.gaps.map((g) => g.label.toLowerCase()).join(", ")}. HR fills them in from your documents.` : "Your record is complete."}
            </div>
            <dl className="mt-3 grid gap-1.5 text-[13px]">
              {me.employee.joined ? <Row l="Joined" v={fdLong(me.employee.joined)} /> : null}
              <Row l="Company things with you" v={me.assetsWithMe ? String(me.assetsWithMe) : "None"} />
            </dl>
          </Card>
        </div>
      </div>
    </div>
  );
}

function Row({ l, v, sub, strong }: { l: string; v: string; sub?: string; strong?: boolean }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <dt className="text-muted">{l}</dt>
        <dd className={cx("tabular-nums", strong ? "font-semibold text-ink" : "text-ink")}>{v}</dd>
      </div>
      {sub ? <div className="text-[12px] text-faint">{sub}</div> : null}
    </div>
  );
}


import Link from "next/link";
import { and, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsAssetAssignments, hrmsAttendance, hrmsExits, hrmsSalaries } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { has, hrmsContext, scopeOf } from "@/lib/hrms/access";
import { advanceTotals } from "@/lib/hrms/screens/pay";
import { inr } from "@/lib/erp/ui";
import { approvedLeave, attendanceRows } from "@/lib/hrms/services/attendance";
import { allPeople, isActive, markableStaff, staffInReach, visibleIds } from "@/lib/hrms/services/people";
import { inboxFor, waitedDays, type InboxKind } from "@/lib/hrms/services/inbox";
import { hrmsLink } from "@/lib/hrms/registry";
import { today } from "@/lib/hrms/server";
import { addDaysISO, monthOf } from "@/lib/hrms/time";
import { longDate } from "@/lib/format";
import { cx } from "@/components/ui/primitives";
import { CardGrid } from "@/components/ui/card-grid";
import { LauncherCheckIn } from "@/components/checkin/launcher-check-in";
import { myHr } from "@/lib/hrms/services/my-hr";
import { MyHrHome } from "./_ui/my-hr";
import { InboxTable } from "./_ui/inbox-table";

export const dynamic = "force-dynamic";
export const metadata = { title: "Home — HRMS — MahekOne" };

type Tone = "danger" | "warn" | "success" | "neutral";
type Fig = { l: string; v: string; sub?: string; tone?: Tone; href?: string };
type Watch = { l: string; sub: string; action: string; href: string; tone: Tone };

const KIND_ORDER: InboxKind[] = ["Attendance", "Expenses", "Leave", "Advances", "Payroll", "F&F", "Help"];

/** How a day's punch arrived, in words. */
const SOURCE: Record<string, string> = { geo: "App punch", qr: "QR", field: "Field app", officer: "Marked by office", import: "Imported" };

/**
 * HOME, by role. An ASSOCIATE gets MY HR — their own day, leave, pay and
 * requests (`_ui/my-hr.tsx`). A MANAGER and the HR TEAM get the HR DESK, the
 * canvas's (Dec 2026): today's figures, what is waiting on their decision
 * (the Approvals inbox's own rows), pay cycles, what is about to become a
 * problem, today by location and who is joining. A manager's desk is their
 * team's; the HR team's is the company's.
 */
export default async function HrmsHome() {
  const ctx = await hrmsContext();
  const t = today();
  const me = ctx.employee;
  const scope = scopeOf(ctx, "hr", "markStaff");
  /* An associate's home is MY HR: their own day, leave, pay, advance and requests. */
  if (scope === "mine" && me) {
    const mine = await myHr(me.id);
    if (mine) return <MyHrHome me={mine} today={t} />;
  }

  const [people, config, inbox] = await Promise.all([allPeople(), getConfig(), inboxFor(ctx)]);
  const sla = config["hrms.inbox.slaDays"];
  const company = scope === "all";
  const ids = visibleIds(ctx, scope);
  const group = people.filter((p) => isActive(p) && (!ids || ids.has(p.id)) && (company || p.id !== me?.id));
  const groupIds = group.map((p) => p.id);
  const month = monthOf(t);

  const [rows, leave] = await Promise.all([attendanceRows({ employeeIds: groupIds, from: t, to: t }), approvedLeave(groupIds)]);
  const present = new Map(rows.map((r) => [r.employeeId, r]));
  const onLeave = new Set(leave.filter((l) => l.startDate <= t && l.endDate >= t && !present.has(l.employeeId)).map((l) => l.employeeId));
  const late = rows.filter((r) => r.fig.lateBeyondGrace).length;

  /* ---------------------------------------------------------- the figures */
  const figs: Fig[] = [];
  if (company) {
    const joined = people.filter((p) => p.dateOfJoining && p.dateOfJoining.startsWith(month)).length;
    const left = people.filter((p) => p.dateOfLeaving && p.dateOfLeaving.startsWith(month)).length;
    figs.push({ l: "Headcount", v: String(group.length), sub: [joined && `+${joined} joined`, left && `${left} left this month`].filter(Boolean).join(" · ") || "No change this month", href: hrmsLink("employees") });
  }
  figs.push({
    l: company ? "Present today" : "Your team today",
    v: `${present.size}`,
    sub: `of ${group.length}${late ? ` · ${late} late` : ""}${onLeave.size ? ` · ${onLeave.size} on leave` : ""}`,
    href: hrmsLink("attendance"),
  });
  if (company && ctx.screens.has("payroll")) {
    const pending = await db
      .select({ month: hrmsSalaries.month, status: hrmsSalaries.status, n: sql<number>`count(*)::int` })
      .from(hrmsSalaries)
      .where(ne(hrmsSalaries.status, "Paid"))
      .groupBy(hrmsSalaries.month, hrmsSalaries.status);
    const next = pending.sort((a, b) => a.month.localeCompare(b.month))[0];
    figs.push({
      l: "Next payroll",
      v: next ? monthWord(next.month) : monthWord(month),
      sub: next ? `${pending.filter((p) => p.month === next.month).reduce((n, p) => n + p.n, 0)} salaries · ${next.status.toLowerCase()}` : "Not prepared yet",
      href: hrmsLink("payroll"),
    });
  }
  if (company) {
    const totals = await advanceTotals();
    let owed = 0;
    let owing = 0;
    for (const [emp, given] of totals.given) {
      const left = given - (totals.deducted.get(emp) ?? 0);
      if (left > 0) {
        owed += left;
        owing++;
      }
    }
    figs.push({ l: "Advances outstanding", v: owed ? inr(owed) : "None", sub: owing ? `${owing} ${owing === 1 ? "person" : "people"}` : "Nothing owed", href: hrmsLink("advances") });
  }
  const pastSla = inbox.filter((i) => waitedDays(i.since, t) > sla).length;
  if (!company) figs.push({ l: "Waiting on you", v: String(inbox.length), sub: pastSla ? `${pastSla} past ${sla} days` : "Nothing late", tone: pastSla ? "danger" : undefined, href: "/hrms/inbox" });

  /* ------------------------------------------- before it becomes a problem */
  const watch: Watch[] = [];
  if (company) {
    const active = await db
      .select({
        nominee: employees.nomineeName,
        bank: employees.accountNumberLast4,
        pan: employees.panNumber,
        emergency: employees.emergencyContact,
        aadhaar: employees.aadhaarLast4,
      })
      .from(employees)
      .where(eq(employees.status, "active"));
    const miss = { bank: 0, pan: 0, nominee: 0, emergency: 0, aadhaar: 0 };
    let incomplete = 0;
    for (const a of active) {
      const gaps = (["bank", "pan", "nominee", "emergency", "aadhaar"] as const).filter((k) => !a[k]);
      gaps.forEach((k) => miss[k]++);
      if (gaps.length) incomplete++;
    }
    figs.push({
      l: "Records incomplete",
      v: String(incomplete),
      sub: incomplete ? `${miss.bank + miss.pan + miss.aadhaar} documents missing` : "Every record complete",
      tone: incomplete ? "warn" : undefined,
      href: hrmsLink("employees"),
    });
    if (incomplete)
      watch.push({
        l: `${incomplete} ${incomplete === 1 ? "person" : "people"} with incomplete records`,
        sub: [miss.bank && `bank ${miss.bank}`, miss.pan && `PAN ${miss.pan}`, miss.aadhaar && `Aadhaar ${miss.aadhaar}`, miss.nominee && `nominee ${miss.nominee}`, miss.emergency && `emergency contact ${miss.emergency}`].filter(Boolean).join(" · "),
        action: "View",
        href: hrmsLink("employees"),
        tone: "warn",
      });

    /* Company things still out with somebody who has left or is leaving. */
    const leaving = new Set([
      ...people.filter((p) => !isActive(p)).map((p) => p.id),
      ...(await db.select({ id: hrmsExits.employeeId }).from(hrmsExits).where(eq(hrmsExits.status, "Notice"))).map((x) => x.id),
    ]);
    if (leaving.size) {
      const out = await db
        .select({ employeeId: hrmsAssetAssignments.employeeId })
        .from(hrmsAssetAssignments)
        .where(and(inArray(hrmsAssetAssignments.employeeId, [...leaving]), ne(hrmsAssetAssignments.status, "Restored")));
      if (out.length)
        watch.push({ l: `${out.length} company ${out.length === 1 ? "thing" : "things"} not returned`, sub: `With ${new Set(out.map((o) => o.employeeId)).size} leaving or left`, action: "View", href: hrmsLink("assignments"), tone: "danger" });
    }
  }
  if (ctx.screens.has("pendingOut")) {
    const reach = company ? null : new Set(groupIds);
    const open = await db
      .select({ employeeId: hrmsAttendance.employeeId })
      .from(hrmsAttendance)
      .where(and(isNull(hrmsAttendance.checkOut), lt(hrmsAttendance.date, t), me ? ne(hrmsAttendance.employeeId, me.id) : undefined));
    const n = open.filter((o) => !reach || reach.has(o.employeeId)).length;
    if (n) watch.push({ l: `${n} ${n === 1 ? "day" : "days"} not checked out`, sub: "That month’s salary waits until they are closed", action: "Fix", href: hrmsLink("pendingOut"), tone: "danger" });
  }
  if (ctx.powers.has("markStaff") && ctx.screens.has("attendance")) {
    const marked = new Set(rows.map((x) => x.employeeId));
    const wide = has(ctx, "hr") || ctx.administrator;
    const n = markableStaff(ctx, people, wide).filter((p) => !marked.has(p.id) && (!wide || company || groupIds.includes(p.id))).length;
    if (n) watch.push({ l: `${n} staff not yet marked today`, sub: wide ? "Every active employee" : "Field and other staff of your office", action: "Mark", href: hrmsLink("attendance"), tone: "warn" });
  }
  if (ctx.powers.has("checkoutStaff") && ctx.screens.has("pendingOut")) {
    const reach = staffInReach(ctx, people, "checkoutStaff");
    const n = rows.filter((x) => !x.checkOut && x.employeeId !== me?.id && (!reach || reach.has(x.employeeId))).length;
    if (n) watch.push({ l: `${n} still checked in today`, sub: "Check them out at the end of the day", action: "View", href: hrmsLink("pendingOut"), tone: "neutral" });
  }

  /* --------------------------------------------------- today, by location */
  const offices = new Map<string, { scheduled: number; present: number; late: number; leave: number; missing: number; sources: Map<string, number> }>();
  for (const p of group) {
    const o = p.office || "No office";
    const row = offices.get(o) ?? { scheduled: 0, present: 0, late: 0, leave: 0, missing: 0, sources: new Map() };
    row.scheduled++;
    const day = present.get(p.id);
    if (day) {
      row.present++;
      if (day.fig.lateBeyondGrace) row.late++;
      const src = SOURCE[day.method ?? ""] ?? "Punch";
      row.sources.set(src, (row.sources.get(src) ?? 0) + 1);
    } else if (onLeave.has(p.id)) row.leave++;
    else row.missing++;
    offices.set(o, row);
  }
  const byOffice = [...offices.entries()].sort((a, b) => b[1].scheduled - a[1].scheduled);

  /* ---------------------------------------------------- joining this week */
  const joining = company ? people.filter((p) => isActive(p) && p.dateOfJoining && p.dateOfJoining >= addDaysISO(t, -2) && p.dateOfJoining <= addDaysISO(t, 7)).sort((a, b) => (a.dateOfJoining ?? "").localeCompare(b.dateOfJoining ?? "")) : [];

  const kinds = KIND_ORDER.map((k) => [k, inbox.filter((i) => i.kind === k).length] as const).filter(([, n]) => n);
  const officeCount = new Set(group.map((p) => p.office).filter(Boolean)).size;

  return (
    <div className="px-6 pt-6 pb-10">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] text-muted">
            {longDate(t)} · {company ? `All ${officeCount} location${officeCount === 1 ? "" : "s"}` : `Your team · ${group.length} ${group.length === 1 ? "person" : "people"}`}
          </div>
          <h1 className="mt-1 text-[22px] font-semibold text-ink">{company ? "HR desk" : "Team desk"}</h1>
        </div>
        {ctx.screens.has("attendance") ? (
          <Link href={hrmsLink("attendance")} className="inline-flex h-9 items-center rounded-[7px] border border-line bg-surface px-3 text-[13px] font-medium text-ink no-underline hover:border-brand hover:no-underline">
            Correct attendance
          </Link>
        ) : null}
        {company && has(ctx, "hr") && ctx.screens.has("employees") ? (
          <Link href={hrmsLink("employees", { new: "1" })} className="inline-flex h-9 items-center rounded-[7px] bg-brand px-3 text-[13px] font-medium text-white no-underline hover:bg-brand-hover hover:no-underline">
            Add employee
          </Link>
        ) : null}
      </div>

      <CardGrid min={180} gap="gap-3" className="mt-4">
        {figs.map((f) => (
          <Link key={f.l} href={f.href ?? "/hrms"} className="rounded-[8px] border border-line bg-surface px-4 py-3 no-underline hover:border-brand hover:no-underline">
            <div className="text-[12px] text-muted">{f.l}</div>
            <div className={cx("mt-0.5 text-[22px] font-semibold", f.tone === "danger" ? "text-danger" : f.tone === "warn" ? "text-warn-ink" : "text-ink")}>{f.v}</div>
            {f.sub ? <div className="mt-0.5 truncate text-[12px] text-muted">{f.sub}</div> : null}
          </Link>
        ))}
      </CardGrid>

      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <div className="grid min-w-0 content-start gap-4">
          {ctx.screens.has("inbox") ? (
            <section>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[15px] font-semibold text-ink">Waiting on you</h2>
                {pastSla ? <span className="rounded-[5px] bg-danger-soft px-2 py-0.5 text-[12px] font-medium text-danger">{pastSla} past {sla} days</span> : null}
                <Link href="/hrms/inbox" className="ml-auto text-[13px] font-medium text-brand">
                  Open inbox →
                </Link>
              </div>
              {kinds.length ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <span className="inline-flex h-7 items-center rounded-[6px] border border-brand bg-brand-soft px-2.5 text-[12px] font-medium text-brand">All {inbox.length}</span>
                  {kinds.map(([k, n]) => (
                    <Link key={k} href={`/hrms/inbox?kind=${encodeURIComponent(k)}`} className="inline-flex h-7 items-center rounded-[6px] border border-line bg-surface px-2.5 text-[12px] font-medium text-body no-underline hover:border-brand hover:no-underline">
                      {k} {n}
                    </Link>
                  ))}
                </div>
              ) : null}
              <div className="mt-2">
                <InboxTable items={inbox.map((i) => ({ ...i, waited: waitedDays(i.since, t) }))} sla={sla} limit={6} empty="Nothing is waiting for your decision." />
              </div>
            </section>
          ) : null}

          <section className="overflow-hidden rounded-[8px] border border-line bg-surface">
            <div className="flex items-center px-4 py-3">
              <h2 className="text-[15px] font-semibold text-ink">Today, by location</h2>
              <span className="ml-auto text-[12px] text-muted">{rows.length} punches so far</span>
            </div>
            <table className="w-full table-fixed text-[13px]">
              <thead>
                <tr className="text-left text-[12px]">
                  <th className="w-[28%] px-4 py-2 font-medium">Location</th>
                  <th className="px-2 py-2 text-right font-medium">Scheduled</th>
                  <th className="px-2 py-2 text-right font-medium">Present</th>
                  <th className="px-2 py-2 text-right font-medium">Late</th>
                  <th className="px-2 py-2 text-right font-medium">On leave</th>
                  <th className="px-2 py-2 text-right font-medium">Not in</th>
                  <th className="w-[20%] px-4 py-2 font-medium">Source</th>
                </tr>
              </thead>
              <tbody>
                {byOffice.map(([o, r]) => (
                  <tr key={o} className="border-t border-line">
                    <td className="truncate px-4 py-2 font-medium text-ink">{o}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{r.scheduled}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{r.present}</td>
                    <td className={cx("px-2 py-2 text-right tabular-nums", r.late ? "text-warn-ink" : "text-muted")}>{r.late}</td>
                    <td className="px-2 py-2 text-right tabular-nums text-muted">{r.leave}</td>
                    <td className={cx("px-2 py-2 text-right tabular-nums", r.missing ? "font-semibold text-danger" : "text-muted")}>{r.missing}</td>
                    <td className="truncate px-4 py-2 text-muted">{[...r.sources.entries()].sort((a, b) => b[1] - a[1]).map(([s]) => s).join(", ") || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>

        <div className="grid min-w-0 content-start gap-4">
          <LauncherCheckIn quiet />

          <section className="rounded-[8px] border border-line bg-surface p-4">
            <h2 className="text-[15px] font-semibold text-ink">Before it becomes a problem</h2>
            {watch.length === 0 ? <div className="mt-2 text-[13px] text-muted">Nothing is building up.</div> : null}
            <div className="mt-2 grid gap-1">
              {watch.map((w) => (
                <div key={w.l} className="flex items-center gap-3 border-t border-line py-2.5 first:border-t-0">
                  <span className={cx("size-2 shrink-0 rounded-full", w.tone === "danger" ? "bg-danger" : w.tone === "warn" ? "bg-warn" : "bg-muted")} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13.5px] font-medium text-ink">{w.l}</span>
                    {w.sub ? <span className="block truncate text-[12px] text-muted">{w.sub}</span> : null}
                  </span>
                  <Link href={w.href} className="inline-flex h-8 items-center rounded-[6px] border border-line px-3 text-[12.5px] font-medium text-ink no-underline hover:border-brand hover:no-underline">
                    {w.action}
                  </Link>
                </div>
              ))}
            </div>
          </section>

          {company ? (
            <section className="rounded-[8px] border border-line bg-surface p-4">
              <div className="flex items-center">
                <h2 className="text-[15px] font-semibold text-ink">Joining this week</h2>
                <Link href="/hire" className="ml-auto text-[13px] font-medium text-brand">
                  Onboarding →
                </Link>
              </div>
              {joining.length === 0 ? <div className="mt-2 text-[13px] text-muted">Nobody joins this week.</div> : null}
              <div className="mt-2 grid gap-1">
                {joining.map((p) => (
                  <Link key={p.id} href={hrmsLink("employees", { open: p.id })} className="flex items-center gap-3 border-t border-line py-2 no-underline first:border-t-0 hover:no-underline">
                    <span className="grid size-8 shrink-0 place-items-center rounded-full bg-brand-soft text-[12px] font-semibold text-brand">{initials(p.name)}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13.5px] font-medium text-ink">{p.name}</span>
                      <span className="block truncate text-[12px] text-muted">{[p.position, p.office, p.dateOfJoining && `joins ${longDate(p.dateOfJoining)}`].filter(Boolean).join(" · ")}</span>
                    </span>
                  </Link>
                ))}
              </div>
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function monthWord(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
}

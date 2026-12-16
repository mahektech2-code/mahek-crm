import Link from "next/link";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsAdvanceRequests, hrmsAttendance, hrmsExits, hrmsExpenses, hrmsGrievances, hrmsHelp, hrmsLeaveRequests, hrmsSalaries } from "@/db/schema";
import { decidesLeave, has, hrmsContext, scopeOf } from "@/lib/hrms/access";
import { advanceTotals } from "@/lib/hrms/screens/pay";
import { inr } from "@/lib/erp/ui";
import { approvedLeave, attendanceRows } from "@/lib/hrms/services/attendance";
import { allPeople, isActive, markableStaff, staffInReach, visibleIds } from "@/lib/hrms/services/people";
import { hrmsLink } from "@/lib/hrms/registry";
import { today } from "@/lib/hrms/server";
import { addDaysISO, monthOf } from "@/lib/hrms/time";
import { longDate } from "@/lib/format";
import { cx } from "@/components/ui/primitives";
import { CardGrid } from "@/components/ui/card-grid";
import { HIcon } from "./_ui/icons";
import { LauncherCheckIn } from "@/components/checkin/launcher-check-in";
import { LEAVE_WAITING } from "@/lib/hrms/values";
import { myHr } from "@/lib/hrms/services/my-hr";
import { MyHrHome } from "./_ui/my-hr";

export const dynamic = "force-dynamic";
export const metadata = { title: "Home — HRMS — MahekOne" };

type Tone = "danger" | "warn" | "brand" | "success" | "neutral";
type WaitItem = { l: string; v: string; sub: string; tone: Tone; href: string };

const DOT: Record<Tone, string> = { danger: "bg-danger", warn: "bg-warn", brand: "bg-brand", success: "bg-success", neutral: "bg-muted" };

/**
 * HOME, by role (Nov 2026). Checking in lives on the MahekOne launcher, and
 * somebody whose only app is HRMS never sees the launcher (one app opens
 * straight into it) — so Home draws the SAME strip and dialog, which opens by
 * itself once a day exactly as the launcher's does (one remembered key, so
 * nobody holding both is asked twice). An ASSOCIATE sees their own month; a MANAGER their
 * team today; the HR TEAM the whole company today. Under it, what is waiting
 * on this person — only items they can act on, each linking to its screen.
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
  const people = await allPeople();

  /* ---------------------------------------------------------- the figures */
  type Fig = { l: string; v: string; tone?: Tone };
  let figs: Fig[] = [];
  let heading = "Your month";
  if (scope === "mine") {
    const month = monthOf(t);
    const rows = me ? await attendanceRows({ employeeIds: [me.id], from: `${month}-01`, to: t }) : [];
    const [mine] = me
      ? await db.select({ n: sql<number>`count(*)::int` }).from(hrmsLeaveRequests).where(and(eq(hrmsLeaveRequests.employeeId, me.id), eq(hrmsLeaveRequests.status, LEAVE_WAITING)))
      : [{ n: 0 }];
    const open = rows.filter((r) => !r.checkOut && r.date < t).length;
    figs = [
      { l: "Days present this month", v: String(rows.length) },
      { l: "Not checked out", v: String(open), tone: open ? "danger" : undefined },
      { l: "Leave waiting", v: String(mine?.n ?? 0) },
    ];
  } else {
    heading = scope === "team" ? "Your team today" : "Everybody today";
    const ids = visibleIds(ctx, scope);
    const group = people.filter((p) => isActive(p) && (!ids || ids.has(p.id)) && p.id !== (scope === "team" ? me?.id : undefined));
    const groupIds = group.map((p) => p.id);
    const [rows, leave] = await Promise.all([attendanceRows({ employeeIds: groupIds, from: t, to: t }), approvedLeave(groupIds)]);
    const present = new Set(rows.map((r) => r.employeeId));
    const onLeave = new Set(leave.filter((l) => l.startDate <= t && l.endDate >= t && !present.has(l.employeeId)).map((l) => l.employeeId));
    const missing = group.filter((p) => !present.has(p.id) && !onLeave.has(p.id)).length;
    figs = [
      { l: "In today", v: `${present.size} of ${group.length}` },
      { l: "On leave", v: String(onLeave.size) },
      { l: "Not checked in", v: String(missing), tone: missing ? "danger" : undefined },
    ];
    /* THE HR DESK (Dec 2026): the company's figures beside today's — what is
       lent out, and how many records are missing what payroll and a nominee
       claim need. */
    if (scope === "all") {
      const active = people.filter(isActive);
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
      const gaps = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(employees)
        .where(and(eq(employees.status, "active"), sql`(${employees.nomineeName} is null or ${employees.bankName} is null or ${employees.accountNumberLast4} is null or ${employees.panNumber} is null or ${employees.emergencyContact} is null)`));
      figs = [
        { l: "People", v: String(active.length) },
        ...figs,
        { l: "Advances out", v: owed ? `${inr(owed)} · ${owing}` : "None" },
        { l: "Records incomplete", v: String(gaps[0]?.n ?? 0), tone: gaps[0]?.n ? "warn" : undefined },
      ];
    }
  }

  /* ------------------------------------------------------- what is waiting */
  const wait: WaitItem[] = [];
  const count = sql<number>`count(*)::int`;
  if (me) {
    const [pend] = await db.select({ n: count }).from(hrmsAttendance).where(and(eq(hrmsAttendance.employeeId, me.id), isNull(hrmsAttendance.checkOut), lt(hrmsAttendance.date, t)));
    if (pend.n) wait.push({ l: "Your days not checked out", v: String(pend.n), sub: "That month’s salary waits until they are closed", tone: "danger", href: hrmsLink("pendingOut") });
  }
  if (ctx.screens.has("approvals") && decidesLeave(ctx)) {
    const wide = ctx.administrator || ctx.granted.has("approveLeave");
    const team = [...ctx.team].filter((id) => id !== me?.id);
    if (wide || team.length) {
      const [n] = await db
        .select({ n: count })
        .from(hrmsLeaveRequests)
        .where(and(eq(hrmsLeaveRequests.status, LEAVE_WAITING), wide ? undefined : inArray(hrmsLeaveRequests.employeeId, team)));
      if (n.n) wait.push({ l: wide ? "Leave to decide" : "Your team’s leave to decide", v: String(n.n), sub: "", tone: "warn", href: hrmsLink("approvals") });
    }
  }
  if (ctx.powers.has("checkoutStaff") && ctx.screens.has("pendingOut")) {
    /* Only the people this person may actually check out. */
    const open = await db.select({ employeeId: hrmsAttendance.employeeId }).from(hrmsAttendance).where(and(eq(hrmsAttendance.date, t), isNull(hrmsAttendance.checkOut)));
    const reach = staffInReach(ctx, people, "checkoutStaff");
    const n = open.filter((x) => x.employeeId !== me?.id && (!reach || reach.has(x.employeeId))).length;
    if (n) wait.push({ l: "Still checked in today", v: String(n), sub: "Check them out at the end of the day", tone: "neutral", href: hrmsLink("pendingOut") });
  }
  if (ctx.powers.has("markStaff") && ctx.screens.has("attendance")) {
    const todays = await attendanceRows({ from: t, to: t });
    const marked = new Set(todays.map((x) => x.employeeId));
    const n = markableStaff(ctx, people, ctx.powers.has("hr") || ctx.administrator).filter((p) => !marked.has(p.id)).length;
    if (n) wait.push({ l: "Staff not yet marked today", v: String(n), sub: "Field and other staff of your office", tone: "warn", href: hrmsLink("attendance") });
  }
  const team = [...ctx.team].filter((id) => id !== me?.id);
  const managesTeam = ctx.level === "manager" && !ctx.administrator && team.length > 0;
  if (managesTeam && !ctx.powers.has("resolve") && ctx.screens.has("help")) {
    const [h] = await db.select({ n: count }).from(hrmsHelp).where(and(eq(hrmsHelp.status, "Pending"), inArray(hrmsHelp.employeeId, team)));
    if (h.n) wait.push({ l: "Your team’s help requests", v: String(h.n), sub: "", tone: "warn", href: hrmsLink("help", { scope: "team" }) });
  }
  if (managesTeam && !ctx.powers.has("verifyExp") && ctx.screens.has("expenses")) {
    const [x] = await db.select({ n: count }).from(hrmsExpenses).where(and(sql`${hrmsExpenses.verify} <> 'Verified'`, inArray(hrmsExpenses.employeeId, team)));
    if (x.n) wait.push({ l: "Your team’s expenses to verify", v: String(x.n), sub: "", tone: "warn", href: hrmsLink("expenses", { scope: "team" }) });
  }
  if (ctx.powers.has("resolve")) {
    const [h] = await db.select({ n: count }).from(hrmsHelp).where(eq(hrmsHelp.status, "Pending"));
    if (h.n && ctx.screens.has("help")) wait.push({ l: "Help requests waiting", v: String(h.n), sub: "", tone: "warn", href: hrmsLink("help") });
    const [g] = await db.select({ n: count }).from(hrmsGrievances).where(eq(hrmsGrievances.status, "Pending"));
    if (g.n && ctx.screens.has("grievances")) wait.push({ l: "Grievances waiting", v: String(g.n), sub: "", tone: "warn", href: hrmsLink("grievances") });
  } else if (me && ctx.screens.has("grievances")) {
    const [g] = await db.select({ n: count }).from(hrmsGrievances).where(and(eq(hrmsGrievances.status, "Pending"), eq(hrmsGrievances.toEmployeeId, me.id)));
    if (g.n) wait.push({ l: "Grievances addressed to you", v: String(g.n), sub: "", tone: "warn", href: hrmsLink("grievances") });
  }

  /* ------------------------------------------------ the HR desk's queues */
  if (has(ctx, "hr") || has(ctx, "payroll") || has(ctx, "pay")) {
    const desk = [
      ...(has(ctx, "hr") ? ["Requested"] : []),
      ...(has(ctx, "payroll") ? ["Verified"] : []),
      ...(has(ctx, "pay") ? ["Approved"] : []),
    ];
    const [adv] = await db
      .select({ n: count })
      .from(hrmsAdvanceRequests)
      .where(and(inArray(hrmsAdvanceRequests.status, desk), me ? sql`${hrmsAdvanceRequests.employeeId} <> ${me.id}` : undefined));
    if (adv.n)
      wait.push({
        l: "Salary advances at your desk",
        v: String(adv.n),
        sub: [has(ctx, "hr") && "verify", has(ctx, "payroll") && "approve", has(ctx, "pay") && "pay"].filter(Boolean).join(", "),
        tone: "warn",
        href: hrmsLink("advanceRequests", { scope: "all" }),
      });
  }
  if (ctx.screens.has("payroll") && (has(ctx, "payroll") || has(ctx, "pay"))) {
    const want = [...(has(ctx, "payroll") ? ["Prepared"] : []), ...(has(ctx, "pay") ? ["Approved"] : [])];
    const [sal] = await db.select({ n: count }).from(hrmsSalaries).where(inArray(hrmsSalaries.status, want));
    if (sal.n) wait.push({ l: has(ctx, "pay") && !has(ctx, "payroll") ? "Salaries to pay" : "Salaries to approve or pay", v: String(sal.n), sub: "", tone: "warn", href: hrmsLink("payroll", { scope: "all" }) });
  }
  if (ctx.screens.has("exits")) {
    const open = await db.select({ lastDay: hrmsExits.lastDay, lines: hrmsExits.lines }).from(hrmsExits).where(eq(hrmsExits.status, "Notice"));
    if (open.length) {
      const soon = open.filter((x) => x.lastDay <= addDaysISO(t, 7)).length;
      const ready = open.filter((x) => x.lines).length;
      wait.push({
        l: "People leaving",
        v: String(open.length),
        sub: [soon && `${soon} within a week`, ready && `${ready} statement${ready === 1 ? "" : "s"} ready to pay`].filter(Boolean).join(" · "),
        tone: soon ? "danger" : "neutral",
        href: hrmsLink("exits"),
      });
    }
  }
  if (scope === "all") {
    const joining = people.filter((p) => isActive(p) && p.dateOfJoining && p.dateOfJoining >= addDaysISO(t, -7) && p.dateOfJoining <= addDaysISO(t, 7));
    if (joining.length)
      wait.push({ l: "Joining this week", v: String(joining.length), sub: `${joining.slice(0, 3).map((p) => p.name).join(", ")}${joining.length > 3 ? " …" : ""} · onboarding runs in Hire`, tone: "brand", href: hrmsLink("employees", { scope: "all" }) });
  }

  return (
    <div className="px-6 pt-6 pb-10">
      <div className="text-[13px] text-muted">{longDate(t)}</div>
      <h1 className="mt-1 text-[20px] font-semibold text-ink">{heading}</h1>

      <CardGrid min={170} gap="gap-3" className="mt-4">
        {figs.map((f) => (
          <div key={f.l} className="rounded-[8px] border border-line bg-surface px-4 py-3">
            <div className="text-[12px] text-muted">{f.l}</div>
            <div className={cx("mt-0.5 text-[22px] font-semibold", f.tone === "danger" ? "text-danger" : f.tone === "warn" && f.v !== "0" ? "text-warn-ink" : "text-ink")}>{f.v}</div>
          </div>
        ))}
      </CardGrid>

      <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <div className="self-start">
          <LauncherCheckIn />
        </div>

        <section className="rounded-[8px] border border-line bg-surface p-5">
          <div className="text-[14px] font-semibold text-ink">Needs you</div>
          {wait.length === 0 ? <div className="mt-3 text-[13px] text-muted">Nothing is waiting for you.</div> : null}
          <div className="mt-3 grid gap-2">
            {wait.map((w) => (
              <Link
                key={w.l}
                href={w.href}
                className="flex items-center gap-3 rounded-[7px] border border-line px-3 py-2.5 no-underline hover:border-brand hover:no-underline"
              >
                <span className={cx("size-2 shrink-0 rounded-full", DOT[w.tone])} />
                <span className="min-w-0 flex-1">
                  <span className="block text-[14px] text-ink">{w.l}</span>
                  {w.sub ? <span className="block text-[12px] text-muted">{w.sub}</span> : null}
                </span>
                <span className="text-[14px] font-semibold text-ink">{w.v}</span>
                <HIcon n="chev" s={16} className="text-muted" />
              </Link>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

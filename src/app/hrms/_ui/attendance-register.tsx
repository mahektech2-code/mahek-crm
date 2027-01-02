import Link from "next/link";
import { cx } from "@/components/ui/primitives";
import { has, managesFor, resolvesHelpFor, type HrmsContext } from "@/lib/hrms/access";
import { canLockMonth, decidesLeaveDayFor, decidesOffDayFor, scopeFor } from "@/lib/hrms/screens/attendance";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { today } from "@/lib/hrms/server";
import { attendanceCfg } from "@/lib/hrms/services/attendance";
import { allPeople, officeWeek, offices, staffInReach, visibleIds } from "@/lib/hrms/services/people";
import { cycleRuns, monthLock, monthWords, openWords, registerMonth, type CellKind, type RegisterException } from "@/lib/hrms/services/attendance-register";
import { shiftMonth } from "@/lib/hrms/engines/attendance-month";
import { hrmsLink } from "@/lib/hrms/registry";
import { fdShort, hm, todayIST as isoOf, weekdayOf } from "@/lib/hrms/time";
import { ReviewButtons } from "./attendance-client";
import { ApproveHelp, ApproveLeave, DecideLeaveDay, DecideOffDay, ExportRegister, LockMonth, OfficePick, SetOutTime } from "./attendance-register-client";

/* ---------------------------------------------------------------------------
 * HR'S ATTENDANCE REGISTER, the redesign canvas's Attendance screen: the
 * month's lock banner, the register (people × days, Paid days), the
 * exceptions to settle, the leave requests waiting, and today's rule. Every
 * cell and figure is `registerMonth` (services/attendance-register.ts), which
 * reads the days, leave and holidays the way payroll does.
 * ------------------------------------------------------------------------- */

const CELL: Record<CellKind, string> = {
  present: "bg-success-soft text-success",
  late: "bg-warn-soft text-warn-ink",
  half: "bg-brand-soft text-brand-deep",
  leave: "bg-info-soft text-info",
  absent: "bg-danger-soft text-danger",
  missed: "border-[1.5px] border-dashed border-danger bg-surface text-danger",
  off: "bg-canvas text-faint",
  holiday: "bg-canvas text-muted",
  extra: "bg-ink text-white",
  leaveWorked: "bg-brand text-white",
  today: "border border-brand bg-surface text-brand",
  future: "border border-line bg-surface",
  none: "",
};

const LEGEND: [CellKind, string][] = [
  ["present", "Present"],
  ["late", "Late"],
  ["half", "Half day"],
  ["leave", "Leave"],
  ["absent", "Absent"],
  ["missed", "Missed punch"],
  ["off", "Off"],
  ["leaveWorked", "Worked on leave"],
  ["extra", "Extra work"],
];

const WD = ["S", "M", "T", "W", "T", "F", "S"];
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const nf = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, ""));
const hours = (min: number) => `${nf(Math.round((min / 60) * 10) / 10)} h`;

export async function AttendanceRegisterView({ ctx, sp }: { ctx: HrmsContext; sp: Record<string, string | undefined> }) {
  const t = today();
  const month = MONTH_RE.test(sp.month ?? "") ? sp.month! : t.slice(0, 7);
  const { scope, options } = scopeFor(ctx, sp, "hr", "editAtt");
  const ids = visibleIds(ctx, scope);
  const [people, officeRows, acfg] = await Promise.all([allPeople(), offices(), attendanceCfg()]);
  const officeNames = officeRows.filter((o) => o.active).map((o) => o.name);
  const office = sp.office && officeNames.includes(sp.office) ? sp.office : "";
  const mine = people.filter((p) => (!ids || ids.has(p.id)) && (!office || p.office === office));

  const [reg, lock, runs] = await Promise.all([registerMonth(mine, month, t), monthLock(month), cycleRuns(month)]);
  /* The lock is the company's, whatever this person sees. */
  const company = !ids && !office ? reg : await registerMonth(people, month, t);
  const open = openWords(company);
  const locked = !!lock && !lock.unlockedAt;
  const ended = t >= reg.to;
  const label = monthWords(month);

  /* The days drawn: the month so far while it runs, the whole of a finished or coming one. */
  const shownTo = month === t.slice(0, 7) ? t : reg.to;
  const dates = reg.dates.filter((d) => d <= shownTo);
  const cols = dates.length;
  const lastShown = Number(shownTo.slice(8));

  const base = hrmsLink("register");
  const link = (q: Record<string, string | undefined>) => {
    const u = new URLSearchParams(base.split("?")[1] ?? "");
    for (const [k, v] of Object.entries({ month, office, scope, ...q })) if (v) u.set(k, v);
    else u.delete(k);
    return `${base.split("?")[0]}?${u.toString()}`;
  };
  const dayLink = (emp: string, date: string, open?: string | null) => hrmsLink("attendance", { scope, emp, from: date, to: date, open: open ?? undefined });
  const officeHrefs: Record<string, string> = Object.fromEntries(["", ...officeNames].map((o) => [o, link({ office: o || undefined })]));

  /* ---- who may settle what (every handler checks again) */
  const me = ctx.employee?.id ?? "";
  const reach = staffInReach(ctx, people, "checkoutStaff");
  const whyFor = (e: RegisterException): string | null => {
    if (e.employeeId === me) return "Somebody else settles your own days";
    if (locked) return `${label} is locked`;
    if (e.kind === "leaveDay") return decidesLeaveDayFor(ctx, e.employeeId) ? null : "Only HR can change an approved leave";
    if (e.kind === "offDay") return decidesOffDayFor(ctx, e.employeeId) ? null : "Only their manager or HR can decide this";
    if (e.kind === "claim")
      return ctx.screens.has("workdayClaims") && (has(ctx, "editAtt") || ctx.administrator || managesFor(ctx, e.employeeId)) ? null : "Only their manager or HR can decide this";
    if (e.helpId) return ctx.screens.has("help") && resolvesHelpFor(ctx, e.employeeId) ? null : "Only their manager or whoever resolves help requests can approve this";
    return ctx.screens.has("attendance") && has(ctx, "checkoutStaff") && (!reach || reach.has(e.employeeId)) ? null : "Only a department head or someone who checks out other people can do this";
  };
  const blocking = reg.exceptions.filter((e) => e.blocking);
  const notes = reg.exceptions.filter((e) => !e.blocking);

  /* ---- the lock banner */
  const cycleLines = runs.filter((r) => r.lockedAt).map((r) => `${r.label} cycle locked ${fdShort(isoOf(r.lockedAt!))}${r.payDate ? ` for the ${fdShort(r.payDate)} run` : ""}.`);
  const lockWhy = locked
    ? null
    : !canLockMonth(ctx)
      ? "Only HR or someone who prepares salaries can lock a month"
      : !ended
        ? `${label} can be locked from ${fdShort(reg.to)}, its last day`
        : open.count
          ? `${open.words} still open`
          : null;

  /* ---- leave waiting */
  let leaveRows: { id: string; name: string; what: string; line: string; values: Record<string, string>; why: string | null }[] = [];
  let leaveTotal = 0;
  const showsBalance = ctx.screens.has("leaveSetup");
  if (ctx.screens.has("approvals")) {
    const { rows } = await hrmsScreenModule("approvals")!.load(ctx, {});
    leaveTotal = rows.length;
    leaveRows = rows
      .slice()
      .sort((a, b) => String(a.v.start).localeCompare(String(b.v.start)))
      .slice(0, 4)
      .map((r) => {
        const v = r.v as Record<string, string | number | null | undefined>;
        const days = Number(v.days ?? 0);
        const approve = r.actions?.find((a) => a.id === "approve");
        const init = (approve?.prompt?.init ?? {}) as Record<string, string>;
        const bal = Number(v.bPaid);
        const after = Number.isFinite(bal) ? Math.max(0, Math.round((bal - Math.min(days, bal)) * 100) / 100) : null;
        const span = v.start === v.end ? fdShort(String(v.start)) : `${fdShort(String(v.start))}–${fdShort(String(v.end))}`;
        return {
          id: r.id,
          name: String(v.emp ?? ""),
          what: v.type === "Half Day" ? "Half day" : `Leave, ${nf(days)} day${days === 1 ? "" : "s"}`,
          line: [span, showsBalance && after != null ? `paid balance after: ${nf(after)}` : null, v.reason ? `“${v.reason}”` : null].filter(Boolean).join(" · "),
          values: init,
          why: approve ? (approve.why ?? null) : "Only someone who approves leave can do this",
        };
      });
  }

  /* ---- today's rule, for the office drawn (or the viewer's) */
  const ruleOffice = officeRows.find((o) => o.name === (office || ctx.employee?.office)) ?? null;
  const week = ruleOffice ? await officeWeek(ruleOffice.id) : [];
  const todays = week.find((w) => w.weekday === weekdayOf(t));
  const ruleHours = todays ? `${todays.inTime} – ${todays.outTime}` : ruleOffice?.openingTime ? `${ruleOffice.openingTime} – ${ruleOffice.closingTime ?? ""}` : week.length ? "Week off today" : "No timings set";
  const presentMin = todays?.presentMin ?? acfg.presentMin ?? 0;
  const halfMin = todays?.halfMin ?? acfg.halfMin ?? 0;

  const exportLines = reg.rows.map((r) => [r.name, r.code, r.office ?? "", ...r.cells.filter((c) => c.date <= shownTo).map((c) => c.t || (c.kind === "present" ? "P" : c.kind === "off" ? "WO" : "")), nf(r.paid)]);

  return (
    <div className="grid gap-[18px]">
      {/* Month, office and scope — the canvas's sub-line and its controls. */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="text-[13px] text-muted">
          {label} · {office || "All offices"} · {scope === "all" ? "Everybody" : scope === "team" ? "Your team" : "Your own days"}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link href={link({ month: shiftMonth(month, -1) })} className="inline-flex h-9 items-center rounded-[7px] border border-line-strong bg-surface px-3 text-[13px] font-semibold text-ink hover:bg-canvas">
            ‹
          </Link>
          <Link href={link({ month: shiftMonth(month, 1) })} className="inline-flex h-9 items-center rounded-[7px] border border-line-strong bg-surface px-3 text-[13px] font-semibold text-ink hover:bg-canvas">
            ›
          </Link>
          {officeNames.length > 1 ? <OfficePick value={office} offices={officeNames} hrefFor={officeHrefs} /> : null}
          {options.length > 1 ? (
            <div className="flex overflow-hidden rounded-[7px] border border-line-strong bg-surface">
              {options.map((o) => (
                <Link key={o} href={link({ scope: o })} className={cx("px-3.5 py-2 text-[13px]", o === scope ? "bg-ink font-semibold text-white" : "text-body hover:bg-canvas")}>
                  {o === "all" ? "Everybody" : o === "team" ? "My team" : "Mine"}
                </Link>
              ))}
            </div>
          ) : null}
          <ExportRegister filename={`attendance-${month}${office ? `-${office.replace(/\W+/g, "-").toLowerCase()}` : ""}.csv`} header={["Employee", "ID", "Office", ...dates.map((d) => String(Number(d.slice(8)))), "Paid days"]} lines={exportLines} />
        </div>
      </div>

      {/* The lock. */}
      <div className="flex flex-wrap items-center gap-3 rounded-[8px] border border-line bg-surface px-4 py-3">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" className="flex-none text-brand">
          <rect x="5" y="11" width="14" height="10" rx="2" />
          <path d="M8 11V8a4 4 0 0 1 8 0v3" />
        </svg>
        <div className="min-w-[260px] flex-[1_1_300px] text-[13px] text-body">
          {cycleLines.map((l) => (
            <span key={l}>
              <b className="text-ink">{l.split(" for ")[0]}</b>
              {l.includes(" for ") ? ` for ${l.split(" for ")[1]}` : ""}{" "}
            </span>
          ))}
          {locked ? (
            <>
              <b className="text-ink">
                {label} locked {fdShort(isoOf(lock!.lockedAt))}
              </b>
              {lock!.lockedByName ? ` by ${lock!.lockedByName}` : ""} — nothing in it changes until an HRMS administrator unlocks it.
            </>
          ) : (
            <>
              <b className="text-ink">
                {label.split(" ")[0]} {ended ? "can be locked now" : `locks ${fdShort(reg.to)}`}
              </b>
              {open.count ? ` — ${open.words} must be settled first.` : " — nothing is waiting to be settled."}
              {lock?.unlockedAt ? ` Reopened ${fdShort(isoOf(lock.unlockedAt))}${lock.unlockedByName ? ` by ${lock.unlockedByName}` : ""}: “${lock.unlockNote ?? ""}”.` : ""}
            </>
          )}
        </div>
        <LockMonth month={month} label={label} why={lockWhy} locked={locked} canUnlock={has(ctx, "admin")} />
      </div>

      <div className="flex flex-wrap items-start gap-[18px]">
        {/* The register. */}
        <section aria-label="Register" className="min-w-0 flex-[3_1_600px] rounded-[8px] border border-line bg-surface p-4">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <h2 className="text-[15px] font-bold text-ink">
              Register · 1–{lastShown} {label.slice(0, 3)}
            </h2>
            <div className="flex flex-wrap gap-3">
              {LEGEND.map(([k, l]) => (
                <span key={k} className="inline-flex items-center gap-1.5 text-[12px] text-muted">
                  <i className={cx("inline-block size-3.5 rounded-[3px]", CELL[k])} />
                  {l}
                </span>
              ))}
            </div>
          </div>
          <div className="mt-3.5 overflow-x-auto">
            <div style={{ minWidth: 240 + cols * 24 }}>
              <div className="grid items-center gap-[3px]" style={{ gridTemplateColumns: `170px repeat(${cols}, minmax(0, 1fr)) 64px` }}>
                <div className="text-[12px] font-semibold text-muted">Employee</div>
                {dates.map((d) => {
                  const w = new Date(`${d}T00:00:00Z`).getUTCDay();
                  return (
                    <div key={d} className={cx("text-center text-[10.5px] leading-[13px] font-semibold", w === 0 ? "text-faint" : "text-muted")}>
                      {Number(d.slice(8))}
                      <br />
                      {WD[w]}
                    </div>
                  );
                })}
                <div className="text-right text-[12px] font-semibold text-muted">Paid days</div>
              </div>
              {reg.rows.length ? (
                reg.rows.map((r) => (
                  <div key={r.id} className="mt-[3px] grid items-center gap-[3px]" style={{ gridTemplateColumns: `170px repeat(${cols}, minmax(0, 1fr)) 64px` }}>
                    <Link href={hrmsLink("attendance", { scope, emp: r.id, from: reg.from, to: shownTo })} className="truncate text-[13px] font-semibold text-ink hover:text-brand" title={`${r.name} · ${r.code}`}>
                      {r.name}
                    </Link>
                    {r.cells
                      .filter((c) => c.date <= shownTo)
                      .map((c) => {
                        const cls = cx("relative grid h-[26px] place-items-center overflow-hidden rounded-[4px] font-mono text-[10.5px] font-semibold", CELL[c.kind]);
                        const mark = c.corrected ? <span aria-label="corrected" className="absolute top-0 right-0 size-0 border-t-[7px] border-l-[7px] border-t-brand border-l-transparent" /> : null;
                        const title = `${fdShort(c.date)} · ${c.title}${c.corrected ? " · corrected — open the day to see what changed" : ""}`;
                        return c.dayId ? (
                          <Link key={c.date} href={dayLink(r.id, c.date, c.dayId)} title={title} className={cls}>
                            {c.t}
                            {mark}
                          </Link>
                        ) : (
                          <div key={c.date} title={title} className={cls}>
                            {c.t}
                            {mark}
                          </div>
                        );
                      })}
                    <div className="text-right font-mono text-[13px] font-semibold text-ink tabular-nums" title={month === t.slice(0, 7) ? "So far this month" : undefined}>
                      {nf(r.paid)}
                    </div>
                  </div>
                ))
              ) : (
                <p className="mt-4 text-[13px] text-muted">Nobody to show for {label}{office ? ` at ${office}` : ""}.</p>
              )}
            </div>
          </div>
          <div className="mt-3.5 flex items-start gap-2 text-[12px] leading-[18px] text-muted">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" className="mt-0.5 flex-none">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 8v.5M12 11v5" />
            </svg>
            A biometric punch is never edited. A correction is stored beside it with who asked, who approved and why — the cell shows a corner mark.
          </div>
        </section>

        <div className="flex min-w-0 flex-[2_1_340px] flex-col gap-[18px]">
          {/* Exceptions to settle. */}
          <section aria-label="Exceptions to settle" className="rounded-[8px] border border-line bg-surface">
            <div className="flex items-center justify-between border-b border-divider px-4 py-3.5">
              <h2 className="text-[15px] font-bold text-ink">Exceptions to settle</h2>
              <span className={cx("inline-flex h-[22px] items-center rounded-[5px] px-2 text-[12px] font-semibold", blocking.length ? "bg-danger-soft text-danger" : "bg-success-soft text-success")}>{blocking.length}</span>
            </div>
            <div className="flex flex-col">
              {[...blocking, ...notes].map((e, i, all) => (
                <div key={e.key} className={cx("flex items-start gap-2.5 px-4 py-3", i < all.length - 1 && "border-b border-divider")}>
                  <div className="min-w-0 flex-grow">
                    <div className="text-[13px] font-semibold text-ink">
                      {e.name} · {e.title}
                    </div>
                    <div className="text-[12px] text-muted">
                      {e.line}
                      {e.quote ? ` · “${e.quote}”` : ""}
                    </div>
                  </div>
                  <div className="flex-none">
                    {e.kind === "late" ? (
                      <Link href={hrmsLink("attendance", { scope, emp: e.employeeId, from: reg.from, to: shownTo })} className="mt-1 inline-block text-[13px] text-brand">
                        View
                      </Link>
                    ) : e.kind === "claim" ? (
                      whyFor(e) ? (
                        <span className="text-[12px] text-muted" title={whyFor(e)!}>
                          Waiting for their manager
                        </span>
                      ) : (
                        <div className="w-[220px]">
                          <ReviewButtons screen="workdayClaims" id={e.ref} approve={{ action: "approve", label: "Count as work" }} decline={{ action: "decline", label: "Keep as break", field: "note" }} />
                        </div>
                      )
                    ) : e.kind === "leaveDay" ? (
                      <DecideLeaveDay id={e.ref} why={whyFor(e)} current={null} />
                    ) : e.kind === "offDay" ? (
                      <DecideOffDay id={e.ref} why={whyFor(e)} />
                    ) : e.helpId ? (
                      <ApproveHelp id={e.helpId} why={whyFor(e)} />
                    ) : (
                      <SetOutTime dayId={e.ref} why={whyFor(e)} />
                    )}
                  </div>
                </div>
              ))}
              {!reg.exceptions.length ? <p className="px-4 py-3 text-[13px] text-muted">Nothing to settle in {label}. Missed punches, corrections asked for, automatic breaks said to be work, days off worked and days worked on leave wait here.</p> : null}
            </div>
          </section>

          {/* Approved leave the person worked: what HR did, and every change. */}
          {reg.leaveDays.length ? (
            <section aria-label="Worked on approved leave" className="rounded-[8px] border border-line bg-surface">
              <h2 className="border-b border-divider px-4 py-3.5 text-[15px] font-bold text-ink">Worked on approved leave</h2>
              {reg.leaveDays.map((d, i) => (
                <div key={d.ref} className={cx("flex items-start gap-2.5 px-4 py-3", i < reg.leaveDays.length - 1 && "border-b border-divider")}>
                  <div className="min-w-0 flex-grow">
                    <div className="text-[13px] font-semibold text-ink">
                      {d.name} · {fdShort(d.date)}
                    </div>
                    <div className="text-[12px] text-muted">
                      {d.choiceWords}
                      {d.workedMin != null ? ` · worked ${hm(d.workedMin)}` : ""}
                    </div>
                    {d.history.map((h) => (
                      <div key={h.at} className="mt-1 text-[12px] text-body">
                        {fdShort(isoOf(new Date(h.at)))} · {h.words}
                      </div>
                    ))}
                  </div>
                  {/* An undecided day is settled from the exception list above. */}
                  {d.choice && decidesLeaveDayFor(ctx, d.employeeId) ? (
                    <div className="flex-none">
                      <DecideLeaveDay key={d.choice} id={d.ref} why={locked ? `${label} is locked` : null} current={d.choice} />
                    </div>
                  ) : null}
                </div>
              ))}
            </section>
          ) : null}

          {/* Leave requests. */}
          {ctx.screens.has("approvals") ? (
            <section aria-label="Leave requests" className="rounded-[8px] border border-line bg-surface p-4">
              <div className="flex items-center justify-between">
                <h2 className="text-[15px] font-bold text-ink">Leave requests</h2>
                <Link href={hrmsLink("approvals")} className="text-[13px] text-brand">
                  All {leaveTotal} →
                </Link>
              </div>
              <div className="mt-3 flex flex-col gap-3">
                {leaveRows.map((l) => (
                  <div key={l.id} className="flex items-start gap-2.5">
                    <div className="min-w-0 flex-grow">
                      <div className="text-[13px] font-semibold text-ink">
                        {l.name} · {l.what}
                      </div>
                      <div className="text-[12px] text-muted">{l.line}</div>
                    </div>
                    <ApproveLeave id={l.id} values={l.values} why={l.why} />
                  </div>
                ))}
                {!leaveRows.length ? <p className="text-[13px] text-muted">No leave is waiting for a decision.</p> : null}
              </div>
            </section>
          ) : null}

          {/* Today's rule. */}
          <section aria-label="Today's rule" className="rounded-[8px] border border-line bg-surface p-4">
            <h2 className="text-[15px] font-bold text-ink">Today’s rule · {ruleOffice?.name ?? "office & factory"}</h2>
            <div className="mt-3 grid grid-cols-2 gap-2.5 text-[13px]">
              <Rule k="Hours" v={ruleHours} />
              <Rule k="Grace" v={`${acfg.graceMinutes} minutes`} />
              <Rule k="Half day" v={`Under ${hours(presentMin)}`} />
              <Rule k="Absent" v={`Under ${hours(halfMin)}`} />
            </div>
            <p className="mt-2.5 text-[12px] text-muted">Breaks are measured by the workday clock and left out of the hours, so there is no fixed lunch slot. {hm(presentMin)} worked is a full day.</p>
          </section>
        </div>
      </div>
    </div>
  );
}

function Rule({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <div className="text-[12px] text-muted">{k}</div>
      <div className="font-medium text-ink">{v}</div>
    </div>
  );
}

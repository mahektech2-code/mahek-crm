import Link from "next/link";
import type { MyHr, MyRequest } from "@/lib/hrms/services/my-hr";
import { hrmsLink } from "@/lib/hrms/registry";
import { HRMS_TONES } from "@/lib/hrms/vocab";
import { addDaysISO, monLabel, monthName, weekdayOf } from "@/lib/hrms/time";
import { fd, fdLong, inr } from "@/lib/erp/ui";
import { nowMs } from "@/lib/format";
import { cx } from "@/components/ui/primitives";
import { Badge } from "@/app/erp/_ui/badge";
import { CardGrid } from "@/components/ui/card-grid";
import { LauncherCheckIn } from "@/components/checkin/launcher-check-in";
import { greeting } from "@/components/workday/format";
import { MyHrToday } from "./my-hr-today";
import { MyHrPayslip } from "./my-hr-payslip";

/**
 * MY HR (Dec 2026 canvas, "EmpHome") — the HRMS home for somebody who sees
 * only their own records: a greeting, three asks, four tiles (today, leave,
 * next salary, advance), what needs them, their requests, the payslip, what
 * is coming up and how complete their record is. Every figure comes from
 * `services/my-hr.ts`, which the handset's "My days & pay" reads too, and
 * every button opens a real HRMS screen or form.
 *
 * No leave BALANCE anywhere (Mahek's decision): the Leave tile says days
 * taken and requests waiting. A server component, so the greeting reads the
 * clock here (`nowMs`), never in a render on the client.
 */

const money = (p: number | null | undefined) => (p == null ? "—" : inr(p) || "₹0");
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const nextMonth = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
};
/** "2026-01-05" inside a sentence → "5 Jan". */
const dated = (s: string) => s.replace(/\d{4}-\d{2}-\d{2}/g, (d) => fd(d));
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

const BTN = "inline-flex items-center justify-center gap-1.5 rounded-[7px] border text-[13px] font-semibold no-underline hover:no-underline";
const BTN_PLAIN = `${BTN} border-line-strong bg-surface text-ink hover:bg-canvas hover:text-ink`;
const BTN_MAIN = `${BTN} border-brand bg-brand text-white hover:bg-brand-hover hover:text-white`;

type Need = { l: string; sub: string; tone: "danger" | "warn" | "brand"; act: string; href: string; external?: boolean };
const DOT = { danger: "bg-danger", warn: "bg-warn", brand: "bg-brand" } as const;

/** Where a request is now, in the words of its own path through HRMS. */
function whereItIs(r: MyRequest): string {
  const s = r.status ?? "";
  switch (r.kind) {
    case "Leave":
      return s === "Waiting" ? "With your manager" : s === "Approved" ? "Approved" : s === "Rejected" ? "Turned down" : s;
    case "Advance":
      return (
        { Requested: "HR to verify", Verified: "Management to approve", Approved: "Accounts to pay", Paid: "Paid to you", Declined: "Turned down", Withdrawn: "Withdrawn" }[s] ?? s
      );
    case "Expense":
      return s === "Pending" ? "Waiting to be verified" : s === "Verified" ? "Verified" : s === "Rejected" ? "Turned down" : s;
    case "Correction":
      return /^pending$/i.test(s) ? "Your manager decides" : /^approved$/i.test(s) ? "Counted as work" : /^declined$/i.test(s) ? "Turned down" : cap(s);
    case "Help":
      return s === "Pending" ? "Waiting for an answer" : "Answered";
  }
}

const TITLE: Record<MyRequest["kind"], string> = { Leave: "Leave", Help: "Help request", Advance: "Salary advance", Expense: "Expense claim", Correction: "Correction" };

export function MyHrHome({ me, today }: { me: MyHr; today: string }) {
  const e = me.employee;
  const adv = me.advance;
  const slip = me.payslip;
  const profile = hrmsLink("employees", { open: e.id });
  const askHr = hrmsLink("help", { new: "1" });

  /* ------------------------------------------------------------ needs you */
  const needs: Need[] = [];
  if (me.openDays)
    needs.push({ l: `${plural(me.openDays, "day")} not checked out`, sub: "That month’s salary waits until they are closed", tone: "danger", act: "Fix", href: hrmsLink("pendingOut") });
  const gap = new Map(me.gaps.map((g) => [g.key, g.label]));
  if (gap.has("nominee")) needs.push({ l: "Name your nominee", sub: "Who receives your dues if something happens to you · you fill this in yourself", tone: "danger", act: "Add", href: profile });
  const yours = ["mobile", "emergency", "address"].filter((k) => gap.has(k)).map((k) => gap.get(k)!);
  if (yours.length) needs.push({ l: `Add your ${yours.join(", ").toLowerCase()}`, sub: "Edit my details, on your profile", tone: "warn", act: "Add", href: profile });
  const hrs = ["bank", "pan", "aadhaar", "dob", "photo"].filter((k) => gap.has(k)).map((k) => gap.get(k)!);
  if (hrs.length)
    needs.push({
      l: `HR needs your ${hrs.join(", ").replace("Bank account for salary", "bank account").replace("Date of birth", "date of birth").replace("Photo", "photo")}`,
      sub: "HR enters these from the original · tell HR when you can hand it over",
      tone: gap.has("bank") ? "danger" : "warn",
      act: "Tell HR",
      href: askHr,
    });
  for (const a of me.policyAcks ?? [])
    needs.push({ l: `Read “${a.title}”`, sub: `Version ${a.version} · HR asks everyone to acknowledge it`, tone: "warn", act: "Read", href: `/hrms/policies?p=${encodeURIComponent(a.policyId)}` });
  if (slip?.paidOn && slip.paidOn >= addDaysISO(today, -10))
    needs.push({ l: `${monthName(slip.month)} salary paid`, sub: `${money(slip.inHandPaise)} reached your bank ${fdLong(slip.paidOn)}`, tone: "brand", act: "Payslip", href: `/api/hrms/payslip/${slip.id}`, external: true });
  const urgent = needs.some((n) => n.tone === "danger");

  /* ---------------------------------------------------------------- tiles */
  const leave = me.leave;
  const inProgress = me.salaryInProgress;
  const nextPay = inProgress ? inProgress.month : slip ? nextMonth(slip.month) : null;
  const payState = inProgress ? ({ Prepared: "Being prepared", Approved: "Approved, to be paid" }[inProgress.status] ?? inProgress.status) : nextPay ? "Not prepared yet" : "";
  const owed = adv?.owedPaise ?? 0;
  const advValue = owed ? `${money(owed)} owed` : me.advanceOpen ? `${money(me.advanceOpen.amountPaise)} asked` : "Nothing owed";
  const advSub = owed
    ? me.advanceRepay
      ? `${money(me.advanceRepay.monthlyPaise)} a month from salary`
      : "Recovered from your salary"
    : me.advanceOpen
      ? whereItIs({ kind: "Advance", status: me.advanceOpen.status } as MyRequest)
      : adv
        ? adv.verdict.roomPaise > 0
          ? `You can ask for up to ${money(adv.verdict.roomPaise)}`
          : adv.verdict.kind === "too_new"
            ? `Opens after ${plural(adv.verdict.eligibleAfterMonths, "month")} with us`
            : "None available now"
        : "";

  /* ------------------------------------------------------------- the line */
  const since = e.joined ? `with us since ${monthName(e.joined.slice(0, 7))} ${e.joined.slice(0, 4)}` : null;
  const line = [e.position ?? e.department, e.office, e.reportsTo ? `reports to ${e.reportsTo}` : null, since].filter(Boolean).join(" · ");

  const done = Math.max(0, me.recordChecks - me.gaps.length);
  const pct = me.recordChecks ? Math.round((done * 100) / me.recordChecks) : 100;

  return (
    <div className="flex flex-col gap-[18px] px-7 pt-6 pb-12">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[22px] leading-7 font-bold tracking-[-0.02em] text-ink">{greeting(nowMs(), e.name)}</h1>
          <div className="mt-1 text-[13px] text-muted">{line}</div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href={hrmsLink("expenses", { new: "1" })} className={cx(BTN_PLAIN, "h-9 px-3.5")}>
            Claim a bill
          </Link>
          <Link href={hrmsLink("advanceRequests", { new: "1" })} className={cx(BTN_PLAIN, "h-9 px-3.5")}>
            Ask for an advance
          </Link>
          <Link href={hrmsLink("leave", { new: "1" })} className={cx(BTN_MAIN, "h-9 px-3.5")}>
            Ask for leave
          </Link>
        </div>
      </div>

      <CardGrid min={220} gap="gap-3">
        <MyHrToday fallback={me.today} href={hrmsLink("myAttendance")} />
        <Tile label="Leave this year" value={`${plural(leave.takenThisYear, "day")} taken`} sub={leave.waiting ? `${plural(leave.waiting, "request")} asked, waiting` : "Nothing waiting"} href={hrmsLink("leave")} />
        <Tile
          label="Next salary"
          value={nextPay ? monthName(nextPay) : "—"}
          sub={[payState, slip ? `${monthName(slip.month)} paid ${money(slip.inHandPaise)}` : "No salary paid yet"].filter(Boolean).join(" · ")}
          href={hrmsLink("payroll")}
        />
        <Tile label="Salary advance" value={advValue} sub={advSub} href={hrmsLink("advanceRequests", me.advanceOpen ? { open: me.advanceOpen.id } : {})} />
      </CardGrid>

      <div className="flex flex-wrap items-start gap-[18px]">
        <div className="flex min-w-0 flex-[3_1_560px] flex-col gap-[18px]">
          <LauncherCheckIn quiet />

          <section className={cx("rounded-[8px] border bg-surface p-4", urgent ? "border-danger/30" : "border-line")}>
            <h2 className="text-[15px] font-bold text-ink">Needs you</h2>
            {needs.length === 0 ? <div className="mt-2 py-2.5 text-[13px] text-muted">Nothing is waiting for you.</div> : null}
            <div className="mt-2 flex flex-col">
              {needs.map((n) => (
                <div key={n.l} className="flex items-center gap-3 border-b border-divider py-2.5 last:border-0">
                  <span className={cx("size-2 flex-none rounded-full", DOT[n.tone])} />
                  <div className="min-w-0 flex-grow">
                    <div className="text-[13.5px] font-semibold text-ink">{n.l}</div>
                    <div className="text-[12px] text-muted">{n.sub}</div>
                  </div>
                  {n.external ? (
                    <a href={n.href} target="_blank" rel="noopener" className={cx(BTN_PLAIN, "h-8 flex-none px-3.5")}>
                      {n.act}
                    </a>
                  ) : (
                    <Link href={n.href} className={cx(BTN_PLAIN, "h-8 flex-none px-3.5")}>
                      {n.act}
                    </Link>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section className="rounded-[8px] border border-line bg-surface p-4">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-[15px] font-bold text-ink">My requests</h2>
              <details className="relative">
                <summary className="cursor-pointer list-none text-[13px] font-medium text-brand-hover hover:text-brand-deep [&::-webkit-details-marker]:hidden">All →</summary>
                <div className="absolute right-0 z-10 mt-1 grid w-[200px] rounded-[7px] border border-line bg-surface p-1 shadow-pop">
                  {[
                    { l: "Leave", k: "leave" },
                    { l: "Salary advances", k: "advanceRequests" },
                    { l: "Expense claims", k: "expenses" },
                    { l: "Corrections", k: "workdayClaims" },
                    { l: "Help requests", k: "help" },
                  ].map((x) => (
                    <Link key={x.k} href={hrmsLink(x.k)} className="rounded-[5px] px-2.5 py-1.5 text-[13px] text-ink no-underline hover:bg-canvas hover:no-underline">
                      {x.l}
                    </Link>
                  ))}
                </div>
              </details>
            </div>
            {me.requests.length === 0 ? (
              <div className="mt-3 text-[13px] text-muted">Nothing asked for in the last four months.</div>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full min-w-[560px] border-separate border-spacing-0 overflow-clip rounded-[7px] text-[13px]">
                  <thead>
                    <tr>
                      {[
                        ["Request", "36%"],
                        ["Sent", "14%"],
                        ["Where it is", "30%"],
                        ["Status", "20%"],
                      ].map(([h, w]) => (
                        <th key={h} scope="col" style={{ width: w }} className="bg-heading px-3 py-2.5 text-left text-[11px] font-bold tracking-[0.05em] text-white uppercase">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {me.requests.map((r) => (
                      <tr key={`${r.kind}-${r.id}`} className="[&:last-child>td]:border-0">
                        <td className="border-b border-divider px-3 py-[11px]">
                          <Link href={hrmsLink(r.tab, { open: r.id })} className="font-semibold text-ink no-underline hover:text-brand-hover">
                            {TITLE[r.kind]}
                            {r.amountPaise ? ` · ${money(r.amountPaise)}` : ""}
                          </Link>
                          <div className="truncate text-[12px] text-muted">{dated(r.what)}</div>
                        </td>
                        <td className="border-b border-divider px-3 py-[11px] whitespace-nowrap text-body">{fd(r.date)}</td>
                        <td className="border-b border-divider px-3 py-[11px] text-body">{whereItIs(r)}</td>
                        <td className="border-b border-divider px-3 py-[11px]">
                          <Badge label={cap(r.status)} tone={HRMS_TONES[r.status] ?? "neutral"} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>

        <div className="flex min-w-0 flex-[2_1_320px] flex-col gap-[18px]">
          <MyHrPayslip slips={me.payslips} bank={me.bank} />

          <section className="rounded-[8px] border border-line bg-surface p-4">
            <h2 className="text-[15px] font-bold text-ink">Coming up</h2>
            {me.comingUp.length === 0 ? <div className="mt-3 text-[13px] text-muted">No holidays or leave in the next two months.</div> : null}
            <div className="mt-3 flex flex-col gap-2.5">
              {me.comingUp.map((c) => {
                const waiting = c.label.endsWith(" (waiting)");
                const title = dated(c.label.replace(/ \(waiting\)$/, ""));
                const holiday = c.kind === "holiday";
                return (
                  <Link key={`${c.date}-${c.label}`} href={hrmsLink(holiday ? "holidays" : "leave")} className="flex items-center gap-3 no-underline hover:no-underline">
                    <div className={cx("w-11 flex-none rounded-[7px] py-1 text-center", holiday ? "bg-brand-soft" : "bg-info-soft")}>
                      <div className={cx("text-[11px] font-semibold uppercase", holiday ? "text-brand-hover" : "text-info")}>{monLabel(c.date.slice(0, 7)).slice(0, 3)}</div>
                      <div className="text-[17px] font-bold text-ink">{Number(c.date.slice(8, 10))}</div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-[13.5px] font-semibold text-ink">{holiday ? title : waiting ? `${title}, if approved` : title}</div>
                      <div className="text-[12px] text-muted">
                        {holiday ? "Holiday" : waiting ? "Waiting for a decision" : "Approved"} · {weekdayOf(c.date)}
                      </div>
                    </div>
                  </Link>
                );
              })}
            </div>
          </section>

          <section className="rounded-[8px] border border-line bg-surface p-4">
            <h2 className="text-[15px] font-bold text-ink">My record</h2>
            <div className="mt-3 h-1.5 rounded-[3px] bg-divider">
              <div className="h-1.5 rounded-[3px] bg-brand" style={{ width: `${pct}%` }} />
            </div>
            <div className="mt-1.5 text-[12px] text-muted">
              {pct}% complete
              {me.gaps.length ? ` · ${me.gaps.map((g) => g.label.toLowerCase()).join(", ")} missing` : ""}
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Link href={profile} className={cx(BTN_PLAIN, "h-8 px-3.5")}>
                Open profile
              </Link>
              <Link href={askHr} className={cx(BTN_PLAIN, "h-8 px-3.5")}>
                Ask for a correction
              </Link>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function Tile({ label, value, sub, href }: { label: string; value: string; sub: string; href: string }) {
  return (
    <Link href={href} className="block rounded-[8px] border border-line bg-surface px-4 py-3.5 no-underline hover:border-brand hover:no-underline">
      <div className="text-[12px] text-muted">{label}</div>
      <div className="mt-1.5 truncate text-[20px] font-semibold text-ink">{value}</div>
      <div className="truncate text-[12px] text-muted">{sub}</div>
    </Link>
  );
}

import Link from "next/link";
import { cx } from "@/components/ui/primitives";
import { CardGrid } from "@/components/ui/card-grid";
import { fd, fdLong, inr, nf } from "@/lib/erp/ui";
import type { HrmsContext } from "@/lib/hrms/access";
import type { RunStatus } from "@/lib/hrms/engines/payroll";
import { payrollRunView, type PayrollRunView } from "@/lib/hrms/services/payroll-runs";
import { monLabel, monthName, nowHM, todayIST } from "@/lib/hrms/time";
import { CycleMove, PayrollRegister, RunDecision } from "./payroll-run-client";

/* ---------------------------------------------------------------------------
 * THE PAYROLL RUN (Dec 2026 canvas, "Payroll"): one tab per cycle and Past
 * runs; the five steps; gross, deductions, reimbursements, net to bank and
 * cost to company; the statutory register; the approval (maker, accounts,
 * management); what review cleared; and what approval unlocks — the bank
 * transfer file, the payslips and the journal for Tally. Every figure is
 * `services/payroll-runs.ts`; every button is a `payrollRuns` handler, which
 * re-checks who may press it.
 * ------------------------------------------------------------------------- */

const money = (p: number) => inr(p) || "₹0";
const rupeesOnly = (p: number) => (inr(p) || "₹0").replace("₹", "");
const firstName = (n: string | null | undefined) => (n ?? "").split(/\s+/)[0] ?? "";
/** "15 Dec, 16:20", in the business zone. */
const at = (d: Date | null | undefined) => (d ? `${fd(todayIST(d))}, ${nowHM(d)}` : "");
const BASE = "/hrms/pay?view=payrollRuns";
const href = (q: Record<string, string>) => `${BASE}&${new URLSearchParams(q).toString()}`;

const CARD = "rounded-[8px] border border-line bg-surface";
const DOT = "grid h-6 w-6 flex-none place-items-center rounded-full text-[12px]";

export async function PayrollRunTab({ ctx, sp }: { ctx: HrmsContext; sp: Record<string, string | undefined> }) {
  const v = await payrollRunView(ctx, { cycle: sp.cycle, month: sp.month });
  const past = sp.cycle === "past";
  return (
    <div className="flex flex-col gap-[18px]">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="text-[13px] text-muted">
          {past
            ? "Every run, newest first."
            : v.cycle
              ? `${v.cycleTabs.find((c) => c.key === v.cycle!.key)?.label ?? ""} cycle · ${monthName(v.cycle.month)} ${v.cycle.month.slice(0, 4)}${v.run ? ` · ${v.run.runNo}` : ""}`
              : "No payroll cycles are set in Settings."}
        </div>
        <nav aria-label="Payroll cycles" className="flex overflow-hidden rounded-[7px] border border-line-strong bg-surface">
          {v.cycleTabs.map((c) => {
            const on = !past && v.cycle?.key === c.key;
            return (
              <Link
                key={c.key}
                href={href({ cycle: c.key })}
                aria-current={on ? "page" : undefined}
                className={cx("px-3.5 py-2 text-[13px] no-underline hover:no-underline", on ? "bg-heading font-semibold text-white hover:text-white" : "text-body hover:bg-canvas hover:text-ink")}
              >
                {c.label} · pays {fd(c.payDate)}
              </Link>
            );
          })}
          <Link
            href={href({ cycle: "past" })}
            aria-current={past ? "page" : undefined}
            className={cx("px-3.5 py-2 text-[13px] no-underline hover:no-underline", past ? "bg-heading font-semibold text-white hover:text-white" : "text-body hover:bg-canvas hover:text-ink")}
          >
            Past runs
          </Link>
        </nav>
      </div>
      {past ? <PastRuns v={v} /> : v.cycle ? <CycleRun v={v} /> : null}
    </div>
  );
}

/* ================================================================ steps */

type Step = { l: string; sub: string; state: "done" | "now" | "next" };

/** The five steps, and which one the run is on: everything before it done, everything after it next. */
function steps(v: PayrollRunView): Step[] {
  const r = v.run;
  const cur = !r ? 0 : ({ Calculated: 2, Checked: 3, Approved: 4, Paid: 5 } as Record<string, number>)[r.status] ?? 0;
  const live = v.flags.length;
  const subs = [
    r ? fd(todayIST(r.attendanceLockedAt)) : "when calculated",
    r ? firstName(r.preparedByName) : "",
    r?.checkedByName ? `${r.flags.length} flag${r.flags.length === 1 ? "" : "s"} cleared` : r ? `${live} to clear` : "",
    r?.approvedByName ? firstName(r.approvedByName) : "",
    r?.paidOn ? `paid ${fd(r.paidOn)}` : "",
  ];
  /* Steps 1 and 2 are one act: calculating locks the attendance it reads. */
  return ["Attendance locked", "Calculated", "Reviewed", "Management approval", "Bank file & payslips"].map((l, i) => ({
    l,
    sub: subs[i],
    state: i < cur ? "done" : i === cur ? "now" : "next",
  }));
}

function Stepper({ v }: { v: PayrollRunView }) {
  const list = steps(v);
  return (
    <section className={cx(CARD, "flex flex-wrap items-center gap-2.5 px-[18px] py-4")} aria-label="Where this run is">
      {list.map((x, i) => (
        <div key={x.l} className="contents">
          {i > 0 ? <div aria-hidden className={cx("h-0.5 min-w-4 flex-[1_1_24px]", x.state === "done" ? "bg-brand" : x.state === "now" ? "bg-warn" : "bg-line")} /> : null}
          <div className={cx("flex items-center gap-2 text-[13px] font-semibold", x.state === "next" ? "text-faint" : "text-ink")}>
            <span
              className={cx(
                DOT,
                x.state === "done" && "bg-brand text-white",
                x.state === "now" && "border-2 border-warn bg-warn-soft text-warn-ink",
                x.state === "next" && "bg-canvas text-faint",
              )}
            >
              {x.state === "done" ? "✓" : i + 1}
            </span>
            {x.l}
            {x.sub ? <span className="text-[12px] font-normal text-muted">{x.sub}</span> : null}
          </div>
        </div>
      ))}
    </section>
  );
}

/* ================================================================ tiles */

function Tile({ l, v, sub, dark }: { l: string; v: string; sub: string; dark?: boolean }) {
  return (
    <div className={cx("rounded-[8px] border px-4 py-3.5", dark ? "border-heading bg-heading" : "border-line bg-surface")}>
      <div className={cx("text-[12px]", dark ? "text-white/70" : "text-muted")}>{l}</div>
      <div className={cx("mt-1 text-[22px] font-semibold tabular-nums", dark ? "text-coral" : "text-ink")}>{v}</div>
      <div className={cx("text-[12px]", dark ? "text-white/70" : "text-muted")}>{sub}</div>
    </div>
  );
}

/* ============================================================ the cycle */

function CycleRun({ v }: { v: PayrollRunView }) {
  const r = v.run;
  const c = v.cycle!;
  const t = v.totals;
  const people = `${t.people} ${t.people === 1 ? "person" : "people"}`;
  const approved = r?.status === "Approved" || r?.status === "Paid";
  const cycleLabel = v.cycleTabs.find((x) => x.key === c.key)?.label ?? c.key;
  const others = v.setup.cycles.map((x) => ({ key: x.key, label: x.label }));
  return (
    <>
      <Stepper v={v} />

      <CardGrid min={170} gap="gap-3">
        <Tile l={`Gross earned · ${monthName(c.month)}`} v={money(t.grossPaise)} sub={`${people} · ${t.withLossOfPay} with loss of pay`} />
        <Tile l="Deductions" v={money(t.deductionsPaise)} sub={`PF · ESIC · PT · advance EMI${t.latePaise ? " · late" : ""}`} />
        <Tile l="Reimbursements" v={money(t.reimbursementPaise)} sub="Paid alongside — not wages" />
        <Tile l="Net to bank" v={money(t.netPaise)} sub={`${v.bank.rows} transfer${v.bank.rows === 1 ? "" : "s"}${v.setup.payingBank ? ` · ${v.setup.payingBank}` : ""}${v.bank.missing.length ? ` · ${v.bank.missing.length} by hand` : ""}`} dark />
        <Tile l="Cost to company" v={money(t.ctcPaise)} sub="with employer PF & ESIC" />
      </CardGrid>

      <div className="flex flex-wrap items-start gap-[18px]">
        <section className={cx(CARD, "min-w-0 flex-[3_1_620px] p-4")}>
          {r ? (
            <PayrollRegister
              lines={v.lines.map((l) => ({
                id: l.salaryId,
                name: l.name,
                sub: [l.office, money(l.fixedPaise)].filter(Boolean).join(" · "),
                days: nf(l.attendanceCount) || "0",
                short: l.lossOfPay > 0,
                earned: rupeesOnly(l.grossPaise),
                pf: rupeesOnly(l.pfPaise),
                esic: rupeesOnly(l.esicPaise),
                pt: rupeesOnly(l.ptPaise),
                emi: l.advanceDeductionPaise ? rupeesOnly(l.advanceDeductionPaise) : "—",
                late: l.lateDeductionPaise ? rupeesOnly(l.lateDeductionPaise) : "—",
                reimb: l.paidBesidePaise ? rupeesOnly(l.paidBesidePaise) : "—",
                net: rupeesOnly(l.netPaise),
              }))}
              total={{
                label: `All ${t.people}`,
                earned: rupeesOnly(t.grossPaise),
                pf: rupeesOnly(t.pfPaise),
                esic: rupeesOnly(t.esicPaise),
                pt: rupeesOnly(t.ptPaise),
                emi: rupeesOnly(t.advancePaise),
                late: rupeesOnly(t.latePaise),
                reimb: rupeesOnly(t.reimbursementPaise),
                net: rupeesOnly(t.netPaise),
              }}
              exportHref={`/api/hrms/payroll/${r.id}/register`}
              salaryHref="/hrms/pay?open="
            />
          ) : (
            <div>
              <h2 className="text-[15px] font-bold text-ink">Register</h2>
              <p className="mt-2 text-[13px] text-muted">
                {monLabel(c.month)} is not calculated yet. Calculating locks the month’s attendance into the run and works out every salary in the {cycleLabel} cycle at once
                {v.members.length ? ` — ${v.members.length} ${v.members.length === 1 ? "person" : "people"}: ${v.members.slice(0, 12).map((m) => m.name).join(", ")}${v.members.length > 12 ? " …" : ""}.` : ". Nobody is in this cycle for the month."}
              </p>
            </div>
          )}
          <div className="mt-2.5 text-[12px] text-muted">
            {v.setup.ratesLine} Reimb. is verified expense claims and the other payment, paid beside wages.
          </div>
        </section>

        <div className="flex min-w-0 flex-[2_1_320px] flex-col gap-[18px]">
          <section className={cx(CARD, "p-4")}>
            <h2 className="text-[15px] font-bold text-ink">Approval</h2>
            <div className="mt-3 flex flex-col gap-3 text-[13px]">
              <Who done={!!r} name={r ? `Prepared by ${r.preparedByName}` : "Not calculated yet"} sub={r ? `${at(r.preparedAt)} · maker` : "HR calculates the run"} />
              <Who
                done={!!r?.checkedByName}
                name={r?.checkedByName ? `Checked by ${r.checkedByName} · Accounts` : "Accounts"}
                sub={r?.checkedAt ? `${at(r.checkedAt)} · ${r.flags.length} flag${r.flags.length === 1 ? "" : "s"} cleared` : r ? "Waiting · reconciles the run and clears its flags" : "Checks after it is calculated"}
                waiting={r?.status === "Calculated"}
              />
              <Who
                done={!!r?.approvedByName}
                name={r?.approvedByName ? `Approved by ${r.approvedByName} · Management` : "Management"}
                sub={
                  r?.approvedAt
                    ? `${at(r.approvedAt)}${r.paidOn ? ` · paid ${fdLong(r.paidOn)}${r.utr ? ` · UTR ${r.utr}` : ""}` : " · accounts pays it next"}`
                    : r?.status === "Checked"
                      ? `Waiting · pay date is ${v.daysToPay > 0 ? `in ${v.daysToPay} day${v.daysToPay === 1 ? "" : "s"}` : v.daysToPay === 0 ? "today" : `${-v.daysToPay} day${v.daysToPay === -1 ? "" : "s"} ago`}`
                      : "Approves after accounts has checked"
                }
                waiting={r?.status === "Checked"}
              />
            </div>
            {r?.history.length ? (
              <div className="mt-3 flex flex-col gap-1 border-t border-divider pt-2.5 text-[12px] text-muted">
                {r.history.slice(-3).map((h, i) => (
                  <div key={i}>
                    {h.act} by {h.by} · {at(new Date(h.at))} — “{h.reason}”
                  </div>
                ))}
              </div>
            ) : null}
            <div className="mt-3.5">
              <RunDecision
                id={r?.id ?? null}
                calcKey={`${c.key}|${c.month}`}
                status={(r?.status as RunStatus | undefined) ?? null}
                net={money(t.netPaise)}
                today={v.today}
                can={v.can}
                blocked={v.flags.some((f) => f.blocks)}
              />
            </div>
            <div className="mt-2.5 text-[12px] text-muted">After approval the run is locked. Reopening needs a reason and is logged.</div>
          </section>

          <section className={cx(CARD, "p-4")}>
            <h2 className="text-[15px] font-bold text-ink">{v.flagsCleared ? "Cleared in review" : "To clear in review"}</h2>
            <div className="mt-3 flex flex-col gap-3 text-[13px]">
              {v.flags.length ? (
                v.flags.slice(0, 20).map((f, i) => (
                  <div key={i}>
                    <div className={cx("font-semibold", f.blocks ? "text-danger" : "text-ink")}>{f.what}</div>
                    <div className="text-[12px] text-muted">{f.why}</div>
                  </div>
                ))
              ) : (
                <div className="text-[12px] text-muted">{r ? "Nothing unusual in this run." : "Calculate the run to see what review has to clear."}</div>
              )}
              {v.flags.length > 20 ? <div className="text-[12px] text-muted">and {v.flags.length - 20} more — export the register for every line.</div> : null}
            </div>
          </section>

          <section className={cx(CARD, "p-4")}>
            <h2 className="text-[15px] font-bold text-ink">After approval</h2>
            <div className="mt-3 flex flex-col gap-2 text-[13px]">
              <FileRow
                l="Bank transfer file"
                sub={`${v.setup.payingBank ? `${v.setup.payingBank} bulk · ` : ""}CSV · ${v.bank.rows} transfer${v.bank.rows === 1 ? "" : "s"}`}
                href={r && approved ? `/api/hrms/payroll/${r.id}/bank` : null}
                why="Ready once management approves"
              />
              {v.bank.missing.length ? (
                <div className="rounded-[7px] bg-warn-soft px-2.5 py-2 text-[12px] text-warn-ink">
                  Not in the file — the employee record has no whole account number or no valid IFSC:{" "}
                  {v.bank.missing.map((m) => `${m.name} (${m.why.toLowerCase()})`).join("; ")}. Pay them by hand, or add the account on their record.
                </div>
              ) : null}
              <FileRow
                l="Payslips to the app"
                sub={`${t.people} · English`}
                href={r?.status === "Paid" ? "/hrms/pay" : null}
                why="Each person sees theirs in My HR once the run is paid"
              />
              <FileRow l="Journal to Tally" sub="salary, PF, ESIC, PT, advances · CSV" href={r ? `/api/hrms/payroll/${r.id}/journal` : null} why="Calculate the run first" />
              <div className="text-[12px] text-muted">The journal is a file to import into Tally; MahekOne does not post it.</div>
            </div>
          </section>

          {v.canMove ? (
            <section className={cx(CARD, "p-4")}>
              <h2 className="text-[15px] font-bold text-ink">Who is in which cycle</h2>
              <p className="mt-1 text-[12px] text-muted">
                By the rule, somebody under {v.setup.rule.newJoinerMonths} months with us at the month’s end is paid in{" "}
                {v.setup.cycles.find((x) => x.key === v.setup.rule.newJoinerCycle)?.label ?? v.setup.rule.newJoinerCycle}; everybody else in{" "}
                {v.setup.cycles.find((x) => x.key === v.setup.rule.otherwise)?.label ?? v.setup.rule.otherwise}. A move takes effect at the next calculation.
              </p>
              <CycleMove
                cycles={others}
                people={v.people.map((p) => ({ id: p.id, name: p.name, code: p.code, cycle: p.cycle, moved: p.moved, reason: p.reason }))}
                current={c.key}
              />
            </section>
          ) : null}
        </div>
      </div>
    </>
  );
}

function Who({ done, name, sub, waiting }: { done: boolean; name: string; sub: string; waiting?: boolean }) {
  return (
    <div className="flex gap-2.5">
      <span className={cx(DOT, done ? "bg-success-soft text-success" : waiting ? "bg-warn-soft text-warn-ink" : "bg-canvas text-faint")}>{done ? "✓" : "…"}</span>
      <div>
        <div className={cx("font-semibold", done || waiting ? "text-ink" : "text-muted")}>{name}</div>
        <div className="text-[12px] text-muted">{sub}</div>
      </div>
    </div>
  );
}

function FileRow({ l, sub, href, why }: { l: string; sub: string; href: string | null; why: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      {href ? (
        <a href={href} className="font-medium text-brand-hover no-underline hover:text-brand-deep">
          {l}
        </a>
      ) : (
        <span className="text-body" title={why}>
          {l}
        </span>
      )}
      <span className="text-right text-[12px] text-muted">{sub}</span>
    </div>
  );
}

/* ============================================================ past runs */

function PastRuns({ v }: { v: PayrollRunView }) {
  if (!v.past.length) return <div className={cx(CARD, "p-4 text-[13px] text-muted")}>No payroll runs yet. Each cycle’s first calculation starts one.</div>;
  return (
    <section className={cx(CARD, "p-4")}>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] border-separate border-spacing-0 overflow-clip rounded-[7px] text-[13px]">
          <thead>
            <tr>
              {["Run", "Cycle", "Month", "Pays on", "People", "Net to bank", "Status", "Paid"].map((h, i) => (
                <th key={h} scope="col" className={cx("bg-heading px-2.5 py-2.5 text-[11px] font-bold tracking-[0.05em] text-white uppercase", i >= 4 && i <= 5 ? "text-right" : "text-left")}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {v.past.map((r) => (
              <tr key={r.id}>
                <td className="border-b border-divider px-2.5 py-2.5">
                  <Link href={href({ cycle: r.cycle, month: r.month })} className="font-semibold text-ink no-underline hover:text-brand-hover">
                    {r.runNo}
                  </Link>
                </td>
                <td className="border-b border-divider px-2.5 py-2.5 text-body">{r.cycleLabel}</td>
                <td className="border-b border-divider px-2.5 py-2.5 text-body">{monLabel(r.month)}</td>
                <td className="border-b border-divider px-2.5 py-2.5 text-body">{fd(r.payDate)}</td>
                <td className="border-b border-divider px-2.5 py-2.5 text-right tabular-nums">{r.people}</td>
                <td className="border-b border-divider px-2.5 py-2.5 text-right font-semibold text-ink tabular-nums">{money(r.netPaise)}</td>
                <td className="border-b border-divider px-2.5 py-2.5 text-body">{r.status}</td>
                <td className="border-b border-divider px-2.5 py-2.5 text-[12px] text-muted">{r.paidOn ? `${fd(r.paidOn)}${r.utr ? ` · UTR ${r.utr}` : ""}` : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

import Link from "next/link";
import { cx } from "@/components/ui/primitives";
import { CardGrid } from "@/components/ui/card-grid";
import { fd, fdLong, inr } from "@/lib/erp/ui";
import type { HrmsContext } from "@/lib/hrms/access";
import { hrmsLink } from "@/lib/hrms/registry";
import { advanceDesk } from "@/lib/hrms/services/advances-desk";
import { monthName } from "@/lib/hrms/time";
import { AdvanceRequestPanel } from "./advances-calc";
import { DESK_PLAIN, DeskAction, DeskForm } from "./advances-actions";

/* ---------------------------------------------------------------------------
 * SALARY ADVANCES (Dec 2026 canvas, "Advances") — Pay → Salary advances, the
 * HR, management and accounts desks' screen. Four figures, the queue, the
 * request open with its cap calculator and the three desks, and the person's
 * ledger with their EMI. Every figure is `advanceDesk()`; every button is a
 * server action of the Advance requests module.
 * ------------------------------------------------------------------------- */

const money = (p: number | null | undefined) => (p == null ? "—" : inr(p) || "₹0");
const STATUS_WORD: Record<string, string> = { Requested: "HR to verify", Verified: "Management to approve", Approved: "Accounts to pay", Paid: "Paid", Declined: "Rejected", Withdrawn: "Withdrawn", Returned: "Sent back" };
const STAGE_CLS = { done: "bg-success-soft text-success", now: "bg-brand-soft text-brand-deep", later: "bg-canvas text-muted" } as const;
const CARD = "rounded-[8px] border border-line bg-surface";

function Figure({ l, v, sub, tone, title }: { l: string; v: string | number; sub: string; tone?: string; title?: string }) {
  return (
    <div className={cx(CARD, "px-4 py-3.5")} title={title}>
      <div className="text-[12px] text-muted">{l}</div>
      <div className={cx("mt-1 font-mono text-[22px] font-semibold tabular-nums", tone ?? "text-ink")}>{v}</div>
      <div className="text-[12px] text-muted">{sub}</div>
    </div>
  );
}

export async function AdvancesDeskView({ ctx, sp }: { ctx: HrmsContext; sp: Record<string, string | undefined> }) {
  const d = await advanceDesk(ctx, sp);
  const f = d.figures;
  const o = d.open;
  const runMonth = f.runLabel;
  return (
    <div className="flex flex-col gap-[18px]">
      <div className="flex flex-wrap justify-end gap-2">
        <Link href={hrmsLink("advances", { scope: "all" })} className={cx(DESK_PLAIN, "no-underline hover:no-underline")}>
          Advances book
        </Link>
        {d.importForm ? <DeskForm form={d.importForm} label="Import old balances" /> : null}
      </div>

      <CardGrid min={180} gap="gap-3">
        <Figure l="Outstanding" v={money(f.outstandingPaise)} sub={`${f.owingPeople} ${f.owingPeople === 1 ? "person" : "people"}`} />
        <Figure
          l={`EMIs in the ${runMonth} run`}
          v={money(f.emiPaise)}
          sub={`${f.emiCount} deduction${f.emiCount === 1 ? "" : "s"}`}
        />
        <Figure l="EMI paused" v={f.paused} sub="each with a reason and end date" tone="text-warn-ink" title={f.pausedNames.join(", ") || undefined} />
        <Figure l="Above cap · old balances" v={f.aboveCap} sub="recovering · no new advance" tone="text-danger" title={f.aboveCapNames.join(", ") || undefined} />
      </CardGrid>

      {d.queue.length ? (
        <div className="flex flex-wrap gap-2" aria-label="Requests waiting">
          {d.queue.map((q) => (
            <Link
              key={q.id}
              href={hrmsLink("advanceDesk", { req: q.id })}
              className={cx(
                "min-w-[200px] flex-1 rounded-[8px] border bg-surface px-3.5 py-2.5 text-body no-underline hover:no-underline",
                o?.r.id === q.id ? "border-brand ring-2 ring-brand-soft" : "border-line hover:border-line-strong",
              )}
            >
              <div className="text-[13.5px] font-semibold text-ink">
                {q.name} · {money(q.amountPaise)}
              </div>
              <div className="text-[12px] text-muted">
                {q.reqNo} · {fd(q.appliedOn)} · <span className={q.onMe ? "font-semibold text-brand" : ""}>{q.onMe ? `${STATUS_WORD[q.status]} · you` : STATUS_WORD[q.status]}</span>
              </div>
            </Link>
          ))}
        </div>
      ) : (
        <div className={cx(CARD, "px-4 py-3 text-[13px] text-muted")}>No advance requests are waiting.</div>
      )}

      {o ? (
        <div className="flex flex-wrap items-start gap-[18px]">
          <section className={cx(CARD, "min-w-0 flex-[3_1_560px]")}>
            <div className="flex flex-wrap justify-between gap-2.5 border-b border-divider px-[18px] py-4">
              <div>
                <div className="text-[12px] text-muted">
                  Request · {fd(o.r.appliedOn)} · {o.r.reqNo}
                </div>
                <h2 className="mt-0.5 text-[18px] font-semibold text-ink">
                  {o.person.name} asks for {money(o.r.amountPaise)}
                </h2>
                <div className="mt-0.5 text-[13px] text-muted">
                  “{o.r.reason}” · over {o.r.months} month{o.r.months === 1 ? "" : "s"} · Gross {money(o.monthlyPaise)}
                  {o.person.office ? ` · ${o.person.office}` : ""}
                </div>
                {o.r.remark && (o.r.status === "Requested" || o.r.status === "Verified" || o.r.status === "Returned" || o.r.status === "Declined") ? (
                  <div className="mt-1.5 text-[12.5px] text-warn-ink">Note: {o.r.remark}</div>
                ) : null}
              </div>
              <div className="flex flex-wrap items-start gap-1.5">
                {o.r.status === "Paid" || o.r.status === "Declined" || o.r.status === "Withdrawn" || o.r.status === "Returned" ? (
                  <span className={cx("inline-flex h-[22px] items-center rounded-[5px] px-2 text-[12px] font-semibold", o.r.status === "Paid" ? STAGE_CLS.done : "bg-danger-soft text-danger")}>
                    {STATUS_WORD[o.r.status]}
                  </span>
                ) : (
                  o.stages.map((s) => (
                    <span key={s.label} className={cx("inline-flex h-[22px] items-center rounded-[5px] px-2 text-[12px] font-semibold whitespace-nowrap", STAGE_CLS[s.state])}>
                      {s.label}
                      {s.state === "now" && s.you ? " · you" : ""}
                    </span>
                  ))
                )}
              </div>
            </div>
            {/* Keyed on the request and its state, so a refresh after acting starts the calculator from the new figures. */}
            <AdvanceRequestPanel key={`${o.r.id}|${o.r.status}|${o.owedPaise}`} open={o} bands={d.bands} />
          </section>

          <section className={cx(CARD, "min-w-0 flex-[2_1_380px] p-4")}>
            <div className="flex items-center justify-between">
              <h2 className="text-[15px] font-semibold text-ink">{o.person.first}’s ledger</h2>
              {o.emiAction ? <DeskAction screen="advanceRequests" recordId={o.person.id} actions={[o.emiAction]} id="emi" link /> : null}
            </div>
            <div className="mt-1 text-[12px] text-muted">
              {o.emiNow
                ? o.emiNow.paused
                  ? `EMI paused${o.emiNow.untilMonth ? ` until the ${monthName(o.emiNow.untilMonth)} salary` : ""}`
                  : `EMI ${money(o.emiNow.emiPaise)} a month`
                : o.owedPaise
                  ? "No EMI set — the run recovers each request’s own monthly cut"
                  : "Nothing owed"}
            </div>
            {o.cashHeld.length ? (
              <div className="mt-1 text-[12px] text-muted">
                Company cash held (ERP): {o.cashHeld.map((c) => `${c.label} · ${money(c.paise)}`).join(" · ")} — for bills, not recovered from pay and not part of the cap
              </div>
            ) : null}
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[360px] border-separate border-spacing-0 overflow-clip rounded-[7px] text-[13px]">
                <thead>
                  <tr className="bg-ink text-left text-[11px] font-bold tracking-[0.05em] text-white uppercase">
                    <th scope="col" className="w-[22%] px-3 py-2.5">
                      Date
                    </th>
                    <th scope="col" className="w-[40%] px-3 py-2.5">
                      Entry
                    </th>
                    <th scope="col" className="w-[19%] px-3 py-2.5 text-right">
                      Amount
                    </th>
                    <th scope="col" className="w-[19%] px-3 py-2.5 text-right">
                      Balance
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {o.ledger.length ? (
                    o.ledger.map((l) => (
                      <tr key={l.key}>
                        <td className="border-b border-divider px-3 py-2.5 align-top text-body">{fd(l.date)}</td>
                        <td className="border-b border-divider px-3 py-2.5 align-top text-body">
                          {l.badge ? <span className="inline-flex h-[22px] items-center rounded-[5px] bg-warn-soft px-2 text-[12px] font-semibold text-warn-ink">{l.badge}</span> : l.entry}
                          {l.sub ? <div className="text-[12px] text-muted">{l.sub}</div> : null}
                        </td>
                        <td className="border-b border-divider px-3 py-2.5 text-right align-top font-mono text-body">
                          {l.amountPaise == null ? "—" : l.amountPaise < 0 ? `−${(inr(-l.amountPaise) || "0").replace("₹", "")}` : (inr(l.amountPaise) || "0").replace("₹", "")}
                        </td>
                        <td className="border-b border-divider px-3 py-2.5 text-right align-top font-mono text-ink">{(inr(l.balancePaise) || "0").replace("₹", "")}</td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={4} className="px-3 py-4 text-center text-muted">
                        No advances yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <div className="mt-2.5 text-[12px] text-muted">
              {monthName(f.month)} EMI goes in the {runMonth} run. Every change carries who, why and from when.
              {o.r.status === "Paid" && o.r.authorisedOn ? ` Authorisation confirmed ${fdLong(o.r.authorisedOn)}.` : ""}
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}

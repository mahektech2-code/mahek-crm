"use client";

import { useState } from "react";
import type { MyPayslip } from "@/lib/hrms/services/my-hr";
import { fdLong, inr } from "@/lib/erp/ui";
import { monthName } from "@/lib/hrms/time";
import { cx } from "@/components/ui/primitives";

/**
 * MY HR's payslip card: one PAID month at a time, newest first, with a tab
 * for each of the last six. Every line is the salary's frozen figures
 * (`services/my-hr.ts`), and "PDF" is the payslip route, which answers only
 * the person's own paid salary (or payroll's).
 */
const fig = (p: number) => (inr(p) || "₹0").replace("₹", "");

export function MyHrPayslip({ slips, bank }: { slips: MyPayslip[]; bank: string | null }) {
  const [at, setAt] = useState(0);
  const s = slips[at] ?? null;
  return (
    <section className="rounded-[8px] border border-line bg-surface p-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-[15px] font-bold text-ink">{s ? `${monthName(s.month)} payslip` : "Payslip"}</h2>
        {s ? (
          <a href={`/api/hrms/payslip/${s.id}`} target="_blank" rel="noopener" className="text-[13px] font-medium text-brand-hover hover:text-brand-deep">
            PDF
          </a>
        ) : null}
      </div>
      {slips.length > 1 ? (
        <div className="mt-2.5 flex flex-wrap gap-1" role="tablist" aria-label="Month">
          {slips.map((x, i) => (
            <button
              key={x.id}
              type="button"
              role="tab"
              aria-selected={i === at}
              onClick={() => setAt(i)}
              className={cx("h-6 rounded-[5px] px-2 text-[12px] font-semibold", i === at ? "bg-brand-soft text-brand-hover" : "text-muted hover:bg-canvas hover:text-ink")}
            >
              {monthName(x.month).slice(0, 3)} {x.month.slice(2, 4)}
            </button>
          ))}
        </div>
      ) : null}
      {s ? (
        <div className="mt-3 flex flex-col gap-1.5 text-[13px]">
          <Line l={s.daysInMonth ? `Salary · ${s.daysPaid} of ${s.daysInMonth} days` : "Salary"} v={fig(s.grossPaise)} />
          {s.pfPaise ? <Line l="PF" v={`− ${fig(s.pfPaise)}`} /> : null}
          {s.esicPaise ? <Line l="ESIC" v={`− ${fig(s.esicPaise)}`} /> : null}
          {s.ptPaise ? <Line l="Professional tax" v={`− ${fig(s.ptPaise)}`} /> : null}
          {s.advancePaise ? <Line l="Advance repaid" v={`− ${fig(s.advancePaise)}`} /> : null}
          {s.latePaise ? <Line l="Late marks" v={`− ${fig(s.latePaise)}`} /> : null}
          {s.otherPaise ? <Line l="Paid besides salary" v={`+ ${fig(s.otherPaise)}`} /> : null}
          <div className="mt-0.5 flex justify-between gap-3 border-t border-divider pt-2">
            <b className="text-ink">{bank ? `Paid to ${bank}` : "Paid"}</b>
            <b className="font-mono tabular-nums text-ink">{inr(s.inHandPaise) || "₹0"}</b>
          </div>
          {s.paidOn ? <div className="text-[12px] text-muted">Reached your bank {fdLong(s.paidOn)}</div> : null}
        </div>
      ) : (
        <div className="mt-3 text-[13px] text-muted">Your payslip appears here once a salary is paid.</div>
      )}
    </section>
  );
}

function Line({ l, v }: { l: string; v: string }) {
  return (
    <div className="flex justify-between gap-3">
      <span>{l}</span>
      <span className="font-mono tabular-nums text-ink">{v}</span>
    </div>
  );
}

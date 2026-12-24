"use client";

import { cx } from "@/components/ui/primitives";
import { calendarDate } from "@/lib/business-date";
import { clock, money, monthLabel, shortDate, shortDateWithYear } from "@/lib/format";
import type { CashPosition } from "@/lib/services/cash-position-service";
import { MetricRow } from "../parts";

/* CASH FLOW → POSITION. The account balances are the bank's and the cash
   boxes' as Tally has them; nothing here is a forecast. */

const th = "border-b border-line bg-[#fafbfc] px-3 py-[9px] text-left text-[11px] font-bold tracking-[0.06em] whitespace-nowrap text-muted uppercase";
const td = "border-b border-divider px-3 py-2 text-[12.8px] whitespace-nowrap text-body";
const num = "text-right tabular-nums";
const card = "self-start overflow-hidden rounded-[6px] border border-line bg-surface";

/** Months compared with each other, so all in lakh. */
const lakh = (p: number) => `₹${(Math.abs(p) / 1_00_00_000).toLocaleString("en-IN", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} L`;
const signed = (p: number) => `${p < 0 ? "−" : ""}${money(p)}`;
const of = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-IN")} ${n === 1 ? one : many}`;

export function PositionSection({ at }: { at: NonNullable<CashPosition> }) {
  const today = calendarDate(new Date(at.now));
  const read = (d: string | Date) => {
    const x = new Date(d);
    return calendarDate(x) === today ? `${clock(x)} today` : `${shortDate(calendarDate(x))}, ${clock(x)}`;
  };
  const [first, ...rest] = at.reads;
  return (
    <>
      <MetricRow
        metrics={[
          { label: `In the bank, ${at.companyLabel}`, value: signed(at.bank.paise), sub: of(at.bank.n, "account") },
          { label: `Cash, ${at.companyLabel}`, value: signed(at.cash.paise), sub: of(at.cash.n, "box", "boxes") },
          { label: "Customers owe", value: signed(at.debtors.paise), sub: `Net, ${of(at.debtors.n, "party", "parties")}`, tone: "success" },
          { label: "We owe suppliers", value: signed(at.creditors.paise), sub: `Net, ${of(at.creditors.n, "party", "parties")}`, tone: "danger" },
          ...(at.loans.n ? [{ label: "Vehicle loans left", value: signed(at.loans.paise), sub: of(at.loans.n, "loan") }] : []),
          ...(at.suspense.n ? [{ label: "Not sorted in Tally", value: signed(at.suspense.paise), sub: "Suspense account", tone: "warn" as const }] : []),
        ]}
      />
      <div className="grid grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] gap-4">
        <div className={card}>
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <th className={th}>Account</th>
                <th className={th}>Company</th>
                <th className={cx(th, "text-right")}>Balance in Tally</th>
              </tr>
            </thead>
            <tbody>
              {at.accounts.map((a, i) => (
                <tr key={i}>
                  <td className={cx(td, "whitespace-normal")}>
                    <b className="font-[650] text-ink">{a.name}</b>
                    {a.warning ? (
                      <div className="text-[11.5px] text-warn-ink">
                        {a.warning.kind === "count" ? "Count the cash: this is far above the other boxes" : `Not checked against the bank since ${shortDateWithYear(a.warning.since!, today)}`}
                      </div>
                    ) : null}
                  </td>
                  <td className={td}>{a.companyLabel}</td>
                  <td className={cx(td, num, "font-[650]", a.paise < 0 ? "text-danger" : "text-ink")}>{signed(a.paise)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className={card}>
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <th className={th}>{at.companyLabel}, by month</th>
                <th className={cx(th, "text-right")}>Received</th>
                <th className={cx(th, "text-right")}>Paid out</th>
                <th className={cx(th, "text-right")}>Net</th>
              </tr>
            </thead>
            <tbody>
              {at.months.map((m, i) => {
                const net = m.inPaise - m.outPaise;
                return (
                  <tr key={m.month}>
                    <td className={td}>
                      {monthLabel(m.month).slice(0, 3)}
                      {i === 0 ? " so far" : ""}
                    </td>
                    <td className={cx(td, num)}>{lakh(m.inPaise)}</td>
                    <td className={cx(td, num)}>{lakh(m.outPaise)}</td>
                    <td className={cx(td, num, "font-[650]", net < 0 ? "text-danger" : "text-success")}>
                      {net < 0 ? "−" : "+"}
                      {lakh(net)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      <p className="mt-3 text-[12px] text-muted">
        From Tally, read {read(first.at)}
        {rest.map((r) => `; ${r.label} ${read(r.at)}`).join("")}. Seen only by those who confirm payments.
      </p>
    </>
  );
}

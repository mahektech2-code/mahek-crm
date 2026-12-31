"use client";

import * as React from "react";
import { Card, Progress } from "@/components/ui/primitives";
import { loadMonthTarget, type MonthTargetView } from "@/lib/actions/crm";
import { brandTotals, dueTillDate, litresLabel } from "@/lib/engines/brand-target";
import { money, periodLabel, pct, shortDate } from "@/lib/format";

/* "This month target" in the Top customers drawer: the running month only. */

export function MonthTargetSection({ customerId }: { customerId: string }) {
  const [state, setState] = React.useState<{ view: MonthTargetView | null; error: string | null } | null>(null);

  React.useEffect(() => {
    let live = true;
    loadMonthTarget(customerId).then((r) => {
      if (live) setState(r.ok ? { view: r.data, error: null } : { view: null, error: r.error });
    });
    return () => {
      live = false;
    };
  }, [customerId]);

  if (!state) return <div className="text-xs text-muted">Loading this month&apos;s target…</div>;
  if (state.error) return <div className="text-xs text-danger">{state.error}</div>;
  const v = state.view;
  const litres = v ? brandTotals(v.lines) : null;
  if (!v || !litres || (!v.target && !v.billTarget && !litres.target)) {
    return <div className="text-xs text-muted">No target is set for this month.</div>;
  }

  const due = (n: number) => dueTillDate(n, v.elapsed, v.workingDays);
  const till = `Till ${shortDate(v.today)}`;

  return (
    <div className="flex flex-col gap-2">
      <div className="text-[11px] font-medium tracking-label text-muted uppercase">
        This month target · {periodLabel(v.period)}
      </div>
      {v.billTarget ? (
        <Meter label="Bills (raised / target)" achieved={v.bills} target={v.billTarget} due={due(v.billTarget)} till={till} show={String} />
      ) : null}
      {v.target ? (
        <Meter label="Amount · achieved / target" achieved={v.achieved} target={v.target} due={due(v.target)} till={till} show={money} />
      ) : null}
      {litres.target ? (
        <Meter label="Litres · achieved / target" achieved={litres.achieved} target={litres.target} due={due(litres.target)} till={till} show={litresLabel}>
          <table className="mt-2 w-full text-[12px]">
            <thead>
              <tr className="text-muted">
                <th className="py-1 pl-2 text-left font-medium">Brand line</th>
                <th className="text-right font-medium">Target</th>
                <th className="text-right font-medium">Till today</th>
                <th className="text-right font-medium">Achieved</th>
                <th className="pr-2 text-right font-medium">Gap</th>
              </tr>
            </thead>
            <tbody>
              {v.lines.map((l) => (
                <tr key={l.brandId} className="border-t border-divider tabular-nums">
                  <td className="py-1 pl-2 text-ink">{l.brand}</td>
                  <td className="text-right">{l.target ? litresLabel(l.target) : "—"}</td>
                  <td className="text-right">{l.target ? litresLabel(due(l.target) ?? 0) : "—"}</td>
                  <td className="text-right">{litresLabel(l.achieved)}</td>
                  <td className="pr-2 text-right">
                    {!l.target ? "—" : l.target > l.achieved ? litresLabel(l.target - l.achieved) : "Met"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Meter>
      ) : null}
    </div>
  );
}

function Meter({
  label,
  achieved,
  target,
  due,
  till,
  show,
  children,
}: {
  label: string;
  achieved: number;
  target: number;
  due: number | null;
  till: string;
  show: (n: number) => string;
  children?: React.ReactNode;
}) {
  const percent = pct(achieved, target);
  return (
    <Card className="px-4 py-3">
      <div className="text-xs text-muted">{label}</div>
      <div className="text-[17px] font-semibold text-ink tabular-nums">
        {show(achieved)} / {show(target)}
      </div>
      <div className="mt-1 flex items-center gap-2">
        <Progress value={percent} tone={percent >= 100 ? "success" : "brand"} className="flex-1" />
        <span className="text-xs text-body tabular-nums">{percent}%</span>
      </div>
      <div className="mt-1 text-xs text-muted">
        {target > achieved ? `${show(target - achieved)} to go` : "Target met"}
      </div>
      {due !== null ? (
        <div className="mt-1.5 border-t border-divider pt-1.5 text-[13px] tabular-nums">
          {till} · {show(achieved)} / {show(due)}{" "}
          <span className={achieved >= due ? "text-success" : "text-danger"}>
            {show(Math.abs(achieved - due))} {achieved >= due ? "ahead" : "short"}
          </span>
        </div>
      ) : null}
      {children}
    </Card>
  );
}

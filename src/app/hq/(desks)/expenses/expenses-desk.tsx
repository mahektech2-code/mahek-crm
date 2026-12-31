"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ConflictPanel, RaiseConflict, type Person } from "@/components/expenses/conflict-parts";
import { AiNote } from "@/components/expenses/ai-note";
import { CardGrid } from "@/components/ui/card-grid";
import { ConfirmDialog } from "@/components/ui/overlays";
import { Button, Card, controlClass, cx } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { acceptWithoutBill, raiseConflict } from "@/lib/actions/expense-conflicts";
import { money, shortDate } from "@/lib/format";
import type { FounderExpenses } from "@/lib/services/expense-matches-service";

const th = "border-b border-line bg-[#fafbfc] px-3 py-[9px] text-left text-[11px] font-bold tracking-[0.06em] whitespace-nowrap text-muted uppercase";
const td = "border-b border-divider px-3 py-2.5 text-[13px] text-body whitespace-nowrap";
const num = "text-right tabular-nums";
const READ_ONLY = "Your HQ level reads this desk only.";

export function ExpensesDesk({ data, people, viewerId, thisMonth, picked, canAct }: { data: FounderExpenses; people: Person[]; viewerId: string; thisMonth: string; picked: string | null; canAct: boolean }) {
  const router = useRouter();
  const { run } = useToast();
  const t = data.totals;
  const [asking, setAsking] = React.useState<{ key: string; title: string } | null>(null);
  const [known, setKnown] = React.useState<{ key: string; title: string } | null>(null);
  const [bill, setBill] = React.useState<{ id: string; title: string } | null>(null);
  const yours = data.conflicts.filter((c) => c.withWho === "founders" || c.id === picked);
  const others = data.conflicts.length - yours.length;
  const share = t.paidPaise ? Math.round((t.matchedPaise / t.paidPaise) * 100) : 0;
  const lock = { disabled: !canAct, title: canAct ? undefined : READ_ONLY };
  const cards: Array<[string, number, string, string]> = [
    ["Paid out for expenses", t.paidPaise, `${t.n} payment${t.n === 1 ? "" : "s"} in Tally`, "text-ink"],
    ["Explained", t.matchedPaise, `${share}% of the money, matched to an expense or counted already`, "text-success"],
    ["Waiting for people", t.waitingPaise, data.ready ? `${data.ready} ready for Accounts to match` : "No expense matched yet", "text-ink"],
    ["In conflict", t.conflictPaise, `${data.conflicts.length} open, ${data.conflicts.filter((c) => c.withWho === "founders").length} with you`, t.conflictPaise ? "text-danger" : "text-ink"],
  ];
  const nothing = !yours.length && !data.unknown.length && !data.unbilled.length;
  return (
    <div className="w-full min-w-0">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 text-[24px] font-bold text-ink">Expenses</h1>
        <input type="month" aria-label="Month" value={data.month} min={data.since?.slice(0, 7)} max={thisMonth} onChange={(e) => e.target.value && router.push(`/hq/expenses?month=${e.target.value}`)} className={controlClass({ className: "h-8.5 w-auto" })} />
      </div>
      <CardGrid min={220} gap="gap-3.5">
        {cards.map(([label, paise, sub, tone]) => (
          <Card key={label} className="px-4 py-3.5">
            <div className="text-[13px] font-semibold text-muted">{label}</div>
            <div className={cx("text-[24px] leading-9 font-bold tabular-nums", tone)}>{money(paise)}</div>
            <div className="text-[12.5px] text-muted">{sub}</div>
          </Card>
        ))}
      </CardGrid>

      <h2 className="mt-6 mb-2.5 text-[16px] font-bold text-ink">Needs you</h2>
      {nothing ? <Card className="px-4 py-8 text-center text-[13px] text-muted">Nothing waits for you.</Card> : null}
      {yours.length ? <div className="mb-3.5 grid grid-cols-1 items-start gap-3.5 lg:grid-cols-2">{yours.map((c) => <ConflictPanel key={c.id} c={c} seat={canAct ? "founder" : "person"} viewerId={viewerId} people={people} />)}</div> : null}
      {data.unknown.length || data.unbilled.length ? (
        <Card>
          {data.unknown.map((r) => {
            const title = `${money(r.leftPaise)} paid on ${shortDate(r.date)}`;
            return (
              <div key={r.key} className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-b border-divider px-4 py-3 last:border-b-0">
                <span className="min-w-[220px] flex-1">
                  <b className="block text-[14px] text-ink">{title}, and nobody has entered it</b>
                  <span className="block text-[12.5px] text-muted">{[r.account, r.paidTo, r.narration].filter(Boolean).join(", ")}</span>
                </span>
                {r.reason ? <div className="min-w-[240px] flex-1">{r.byAi ? <AiNote>{r.reason}</AiNote> : <span className="text-[13px] text-body">{r.reason}</span>}</div> : null}
                <span className="flex flex-wrap gap-2">
                  <Button variant="primary" size="sm" {...lock} onClick={() => setKnown({ key: r.key, title })}>I know this one</Button>
                  <Button size="sm" {...lock} onClick={() => setAsking({ key: r.key, title: `${title}, ${r.narration ?? r.paidTo ?? "no note"}` })}>Ask somebody</Button>
                </span>
              </div>
            );
          })}
          {data.unbilled.map((e) => (
            <div key={e.id} className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-b border-divider px-4 py-3 last:border-b-0">
              <span className="min-w-[220px] flex-1">
                <b className="block text-[14px] text-ink">{e.no} · {money(e.amountPaise)} has no bill</b>
                <span className="block text-[12.5px] text-muted">{[e.what, e.payee, `entered by ${e.enteredBy}`, shortDate(e.date)].filter(Boolean).join(", ")}</span>
              </span>
              <Button size="sm" {...lock} onClick={() => setBill({ id: e.id, title: `${e.no} · ${money(e.amountPaise)}` })}>Accept without a bill</Button>
            </div>
          ))}
        </Card>
      ) : null}
      {others > 0 ? <p className="mt-2.5 mb-0 text-[12.5px] text-muted">{others} more open conflict{others === 1 ? " is" : "s are"} with Accounts or the people involved. {data.escalateDays > 0 ? `Not settled in ${data.escalateDays} day${data.escalateDays === 1 ? "" : "s"}, one comes to you.` : ""}</p> : null}

      <h2 className="mt-6 mb-2.5 text-[16px] font-bold text-ink">By department</h2>
      <Card className="overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={th}>Department</th><th className={cx(th, num)}>Paid out</th><th className={cx(th, num)}>Matched</th><th className={cx(th, num)}>Waiting</th><th className={cx(th, num)}>In conflict</th><th className={th}>How much is explained</th>
            </tr>
          </thead>
          <tbody>
            {data.departments.map((d) => {
              const waiting = Math.max(0, d.paidPaise - d.matchedPaise - d.conflictPaise);
              const part = (p: number) => `${d.paidPaise ? (p / d.paidPaise) * 100 : 0}%`;
              return (
                <tr key={d.department}>
                  <td className={cx(td, "font-[650] text-ink")}>{d.department}</td>
                  <td className={cx(td, num, "font-[650] text-ink")}>{money(d.paidPaise)}</td>
                  <td className={cx(td, num)}>{d.matchedPaise ? money(d.matchedPaise) : "–"}</td>
                  <td className={cx(td, num)}>{waiting ? money(waiting) : "–"}</td>
                  <td className={cx(td, num)}>{d.conflictPaise ? money(d.conflictPaise) : "–"}</td>
                  <td className={cx(td, "w-[220px]")}>
                    <span className="flex h-2.5 w-[180px] overflow-hidden rounded-[2px] bg-brand-softer" role="img" aria-label={`${Math.round(d.paidPaise ? (d.matchedPaise / d.paidPaise) * 100 : 0)}% matched`}>
                      <span className="bg-success" style={{ width: part(d.matchedPaise) }} />
                      <span style={{ width: part(waiting) }} />
                      <span className="bg-danger" style={{ width: part(d.conflictPaise) }} />
                    </span>
                  </td>
                </tr>
              );
            })}
            {data.departments.length ? null : <tr><td colSpan={6} className={cx(td, "py-8 text-center text-muted")}>No expense payment in Tally for this month.</td></tr>}
          </tbody>
        </table>
        <div className="flex flex-wrap gap-4 px-3 py-2.5 text-[12px] text-muted">
          {[["bg-success", "Matched"], ["bg-brand-softer", "Waiting"], ["bg-danger", "In conflict"]].map(([tone, l]) => <span key={l} className="flex items-center gap-1.5"><span className={cx("size-2.5 rounded-[2px]", tone)} />{l}</span>)}
          <span>A payment nobody has entered counts under the department it was given to, or the one AI thinks it is.</span>
        </div>
      </Card>

      {asking ? <RaiseConflict key={asking.key} paymentKey={asking.key} expenseId={null} title={asking.title} people={people} start={{ kind: "unknown" }} close={() => setAsking(null)} /> : null}
      <ConfirmDialog
        key={known?.key ?? "known"}
        open={known !== null}
        title={known?.title ?? ""}
        body="Accounts get what you write and enter the expense from it."
        confirmLabel="Tell Accounts"
        cancelLabel="Close"
        needsReason
        reasonLabel="What it was for, and who it was paid to"
        onConfirm={async (message) => void ((await run(raiseConflict({ paymentKey: known!.key, expenseId: null, kind: "unknown", to: { who: "accounts" }, message }))).ok && router.refresh())}
        onClose={() => setKnown(null)}
      />
      <ConfirmDialog
        key={bill?.id ?? "bill"}
        open={bill !== null}
        title={`Accept ${bill?.title ?? ""} without a bill?`}
        body="It counts as explained, and your name and reason stay on it."
        confirmLabel="Accept without a bill"
        cancelLabel="Close"
        needsReason
        reasonLabel="Why there is no bill"
        onConfirm={async (reason) => void ((await run(acceptWithoutBill(bill!.id, reason))).ok && router.refresh())}
        onClose={() => setBill(null)}
      />
    </div>
  );
}

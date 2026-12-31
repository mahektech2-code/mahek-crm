"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/ui/overlays";
import { Badge, Button, Card, controlClass, cx } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { askDepartments, countedElsewhere, matchStrong, matchSuggested, rejectSuggestion, syncAndRead, undoElsewhere } from "@/lib/actions/expense-conflicts";
import { enterExpenseFromTally } from "@/lib/actions/expense-entries";
import { reverseMatch } from "@/lib/actions/expense-matching";
import type { Strength } from "@/lib/engines/expense-ai";
import type { SubcategoryRule } from "@/lib/engines/expense-entries";
import { clock, money, shortDate } from "@/lib/format";
import type { MatchesView, MatchShow, ReadyMatch, Unexplained } from "@/lib/services/expense-matches-service";
import { AiNote } from "./ai-note";
import { RaiseConflict, type Person } from "./conflict-parts";

const STRENGTH: Record<Strength, string> = { strong: "Strong match", likely: "Likely match", weak: "Weak match" };
const VERDICT = { same: ["Same", "text-success"], agrees: ["Agrees", "text-success"], differs: ["Differs", "text-danger"], missing: ["", "text-muted"] } as const;
const NOT_ALLOWED = "Only whoever confirms payments in Accounts can do this.";
const nameOf = (p: { narration: string | null; paidTo: string | null }) => p.narration || p.paidTo || "Payment with no note";

const pill = (on: boolean) => cx("rounded-full border px-3 py-1 text-[12.5px]", on ? "border-brand bg-brand-soft font-semibold text-brand-deep" : "border-line bg-surface text-body");
const th = "border-b border-line bg-[#fafbfc] px-3 py-[9px] text-left text-[11px] font-bold tracking-[0.06em] whitespace-nowrap text-muted uppercase";
const td = "border-b border-divider px-3 py-2.5 text-[12.8px] text-body align-top";

type Mark = { paymentKey: string; expenseId: string | null; title: string };

/** Accounts → Matches: what AI found, the two sides beside each other, one press each. */
export function MatchesDesk({ data, departments, rules, people, mayMatch, mayAsk, conflicts, conflictsHref }: { data: MatchesView; departments: string[]; rules: SubcategoryRule[]; people: Person[]; mayMatch: boolean; mayAsk: boolean; conflicts: number; conflictsHref: string }) {
  const router = useRouter();
  const { run } = useToast();
  const [show, setShow] = React.useState<MatchShow>(data.counts.ready || !data.counts.none ? "ready" : "none");
  const [picked, setPicked] = React.useState<string | null>(null);
  const [raising, setRaising] = React.useState<Mark | null>(null);
  const [undo, setUndo] = React.useState<{ ids: string[]; what: string } | null>(null);
  const [last, setLast] = React.useState<{ ids: string[]; what: string; refused: string[] } | null>(null);
  const [busy, go] = React.useTransition();
  const [syncing, sync] = React.useTransition();
  const strong = data.ready.filter((r) => r.strength === "strong");
  const one = data.ready.find((r) => r.key === picked) ?? data.ready[0];
  const segs: Array<[MatchShow, string]> = [["ready", "Ready to match"], ["none", "No expense yet"], ["asked", "With a department"], ["matched", "Matched"]];

  const confirm = (r: ReadyMatch) =>
    go(async () => {
      const res = await run(matchSuggested({ key: r.key, expenses: r.expenses.map(({ id, amountPaise }) => ({ id, amountPaise })) }));
      if (res.ok) {
        setLast({ ids: res.data.ids, what: `${money(r.leftPaise)}, ${nameOf(r)}`, refused: [] });
        setPicked(null);
      }
      router.refresh();
    });

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        {segs.map(([k, label]) => (
          <button key={k} type="button" aria-pressed={show === k} className={pill(show === k)} onClick={() => setShow(k)}>
            {label} · {data.counts[k]}
          </button>
        ))}
        {conflicts ? (
          <button type="button" className={pill(false)} onClick={() => router.push(conflictsHref)}>
            Conflicts · {conflicts}
          </button>
        ) : null}
        <span className="ml-auto flex flex-wrap items-center gap-2 text-[12.5px] text-muted">
          {data.readAt ? `Last read ${shortDate(data.readAt)}, ${clock(new Date(data.readAt))}` : "Not read yet"}
          <Button size="sm" disabled={syncing || !mayAsk} title={mayAsk ? undefined : "Only someone who records payments in Accounts can do this."} onClick={() => sync(async () => void ((await run(syncAndRead())).ok && router.refresh()))}>
            {syncing ? "Reading…" : "Sync now"}
          </Button>
          {show === "ready" && strong.length ? (
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !mayMatch}
              title={mayMatch ? "Same amount to the paisa, the payee or reference agrees, and nothing else fits." : NOT_ALLOWED}
              onClick={() =>
                go(async () => {
                  const r = await run(matchStrong(strong.map((s) => s.key)));
                  if (r.ok) setLast({ ids: r.data.ids, what: r.message ?? "Matched", refused: r.data.refused });
                  router.refresh();
                })
              }
            >
              {busy ? "Matching…" : strong.length === 1 ? "Match the strong one" : `Match the ${strong.length} strong ones`}
            </Button>
          ) : null}
        </span>
      </div>
      {!data.ai ? <p className="mt-0 mb-3 text-[12.5px] text-muted">AI is off or has no key, so these come from fixed rules alone. It is set in the Admin Console.</p> : null}
      {last ? (
        <Card className="mb-3 flex flex-wrap items-center gap-3 px-4 py-2.5 text-[13px]">
          <span className="min-w-0 flex-1">
            <b className="text-success">Matched.</b> {last.what}
            {last.refused.map((x) => (
              <span key={x} className="block text-danger">{x}</span>
            ))}
          </span>
          <Button size="sm" onClick={() => setUndo(last)}>Undo</Button>
        </Card>
      ) : null}

      {show === "ready" ? (
        one ? (
          <div className="grid grid-cols-1 items-start gap-3.5 lg:grid-cols-[minmax(300px,5fr)_9fr]">
            <Card className="max-h-[70vh] overflow-y-auto">
              {data.ready.map((r) => (
                <button key={r.key} type="button" aria-pressed={r.key === one.key} onClick={() => setPicked(r.key)} className={cx("flex w-full items-start gap-3 border-b border-divider px-3.5 py-2.5 text-left last:border-b-0", r.key === one.key ? "bg-brand-soft" : "hover:bg-canvas")}>
                  <span className="min-w-0 flex-1">
                    <b className="block truncate text-[13.5px] text-ink">{nameOf(r)}</b>
                    <span className="block truncate text-[12px] text-muted">{shortDate(r.date)} · {r.paidTo ?? r.account}</span>
                  </span>
                  <span className="shrink-0 text-right">
                    <b className="block text-[13.5px] text-ink tabular-nums">{money(r.leftPaise)}</b>
                    <span className={cx("text-[12px] font-semibold", r.strength === "strong" ? "text-ai" : "text-muted")}>{STRENGTH[r.strength]}</span>
                  </span>
                </button>
              ))}
            </Card>
            <Compare key={one.key} r={one} busy={busy} mayMatch={mayMatch} mayAsk={mayAsk} onMatch={() => confirm(one)} onRaise={() => setRaising({ paymentKey: one.key, expenseId: one.expenses[0].id, title: `${money(one.leftPaise)}, ${nameOf(one)}` })} />
          </div>
        ) : (
          <Empty>Nothing to match now. Payments nobody has entered are under No expense yet.</Empty>
        )
      ) : show === "none" ? (
        <NoExpense rows={data.none} departments={departments} rules={rules} mayMatch={mayMatch} mayAsk={mayAsk} onRaise={(r) => setRaising({ paymentKey: r.key, expenseId: null, title: `${money(r.leftPaise)}, ${nameOf(r)}` })} />
      ) : show === "asked" ? (
        data.asked.length ? (
          <Card className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead><tr><th className={th}>Payment</th><th className={cx(th, "text-right")}>Amount</th><th className={th}>Asked</th><th className={th} /></tr></thead>
              <tbody>
                {data.asked.map((r) => (
                  <tr key={r.key}>
                    <td className={td}><b className="text-ink">{nameOf(r)}</b><div className="text-[12px] text-muted">{shortDate(r.date)} · {r.paidTo ?? r.account}</div></td>
                    <td className={cx(td, "text-right font-[650] text-ink tabular-nums")}>{money(r.leftPaise)}</td>
                    <td className={td}>{r.department}{r.note ? <div className="text-[12px] text-muted">{r.note}</div> : null}</td>
                    <td className={cx(td, "text-right")}><Button size="sm" onClick={() => setRaising({ paymentKey: r.key, expenseId: null, title: `${money(r.leftPaise)}, ${nameOf(r)}` })}>Raise a conflict</Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        ) : <Empty>No payment is waiting for a department.</Empty>
      ) : data.matched.length ? (
        <Card className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead><tr><th className={th}>Payment</th><th className={cx(th, "text-right")}>Amount</th><th className={th}>Matched to</th><th className={th}>By</th><th className={th} /></tr></thead>
            <tbody>
              {data.matched.map((r) => (
                <tr key={r.key}>
                  <td className={td}><b className="text-ink">{nameOf(r)}</b><div className="text-[12px] text-muted">{shortDate(r.date)} · {r.paidTo ?? r.account}</div></td>
                  <td className={cx(td, "text-right font-[650] text-ink tabular-nums")}>{money(r.absPaise)}{r.leftPaise ? <div className="text-[12px] font-normal text-muted">{money(r.leftPaise)} left</div> : null}</td>
                  <td className={td}>{r.elsewhere ? `Counted already: ${r.elsewhere.countedIn}` : [...new Set(r.allocations.map((a) => a.no))].join(", ")}</td>
                  <td className={td}>{(r.elsewhere ?? r.allocations[0]).by ?? "Somebody"}<div className="text-[12px] text-muted">{shortDate((r.elsewhere ?? r.allocations[0]).at)}</div></td>
                  <td className={cx(td, "text-right")}>
                    <Button size="sm" disabled={!mayMatch} title={mayMatch ? undefined : NOT_ALLOWED} onClick={() => (r.elsewhere ? go(async () => void ((await run(undoElsewhere(r.key))).ok && router.refresh())) : setUndo({ ids: r.allocations.map((a) => a.id), what: `${money(r.absPaise)}, ${nameOf(r)}` }))}>{r.elsewhere ? "Undo" : "Unmatch"}</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ) : <Empty>Nothing is matched yet.</Empty>}

      {raising ? <RaiseConflict key={raising.paymentKey} paymentKey={raising.paymentKey} expenseId={raising.expenseId} title={raising.title} people={people} close={() => setRaising(null)} /> : null}
      <ConfirmDialog
        key={undo?.ids[0] ?? "none"}
        open={undo !== null}
        title="Undo this match?"
        body={`${undo?.what ?? ""}. The payment and the expense stay as they are, and both are open again.`}
        confirmLabel="Undo match"
        cancelLabel="Close"
        destructive
        needsReason
        reasonLabel="Why was it wrong"
        onConfirm={async (reason) => {
          for (const id of undo!.ids) if (!(await run(reverseMatch(id, reason))).ok) break;
          setLast(null);
          router.refresh();
        }}
        onClose={() => setUndo(null)}
      />
    </>
  );
}

const Empty = ({ children }: { children: React.ReactNode }) => <Card className="px-4 py-10 text-center text-[13px] text-muted">{children}</Card>;

function Compare({ r, busy, mayMatch, mayAsk, onMatch, onRaise }: { r: ReadyMatch; busy: boolean; mayMatch: boolean; mayAsk: boolean; onMatch: () => void; onRaise: () => void }) {
  const router = useRouter();
  const { run } = useToast();
  const [no, reject] = React.useTransition();
  const sum = r.expenses.reduce((s, e) => s + e.amountPaise, 0);
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-divider px-4 py-3">
        <h2 className="m-0 min-w-0 text-[16px] font-bold break-words text-ink">{money(r.leftPaise)} to {nameOf(r)}</h2>
        <Badge tone={r.strength === "strong" ? "brand" : "neutral"}>{STRENGTH[r.strength]}</Badge>
      </div>
      <div className="px-4 py-3.5">
        {r.byAi ? <AiNote className="mb-2">{r.reason}</AiNote> : <p className="mt-0 mb-2 text-[13px] text-body">{r.reason}</p>}
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr className="text-left text-[12px] text-muted">
                <th className="py-2 pr-3" />
                <th className="py-2 pr-3 font-semibold">Tally payment</th>
                <th className="py-2 pr-3 font-semibold">{r.expenses.length > 1 ? `Expenses ${r.expenses.map((e) => e.no).join(", ")}` : `Expense ${r.expenses[0].no}`}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {r.compare.map((c) => (
                <tr key={c.what} className="border-t border-divider align-top">
                  <td className="py-2 pr-3 whitespace-nowrap text-muted">{c.what}</td>
                  <td className="py-2 pr-3 text-ink">{c.payment}</td>
                  <td className="py-2 pr-3 text-ink">{c.expense}</td>
                  <td className={cx("py-2 text-right text-[12px] font-semibold whitespace-nowrap", c.note ? (c.verdict === "differs" ? "text-danger" : "text-muted") : c.verdict === "differs" ? "text-muted" : VERDICT[c.verdict][1])}>{c.note ?? VERDICT[c.verdict][0]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-divider px-4 py-3">
        <Button variant="primary" disabled={busy || no || !mayMatch} title={mayMatch ? undefined : NOT_ALLOWED} onClick={onMatch}>
          {sum < r.leftPaise ? `Match ${money(sum)}` : "Match"}
        </Button>
        <Button disabled={busy || no || !mayMatch} title={mayMatch ? undefined : NOT_ALLOWED} onClick={() => reject(async () => void ((await run(rejectSuggestion(r.key, r.expenses.map((e) => e.id)))).ok && router.refresh()))}>
          Not a match
        </Button>
        <Button disabled={busy || no || !mayAsk} title={mayAsk ? undefined : "Only someone who records payments in Accounts can do this."} onClick={onRaise}>Raise a conflict</Button>
      </div>
    </Card>
  );
}

/** Payments nobody entered, each with the expense AI would write: ask the department, or enter it here. */
function NoExpense({ rows, departments, rules, mayMatch, mayAsk, onRaise }: { rows: Unexplained[]; departments: string[]; rules: SubcategoryRule[]; mayMatch: boolean; mayAsk: boolean; onRaise: (r: Unexplained) => void }) {
  const router = useRouter();
  const { run } = useToast();
  const [off, setOff] = React.useState<ReadonlySet<string>>(new Set());
  const [dept, setDept] = React.useState<Record<string, string>>({});
  const [sub, setSub] = React.useState<Record<string, string>>({});
  const [refused, setRefused] = React.useState<string[]>([]);
  const [busy, go] = React.useTransition();
  if (!rows.length) return <Empty>Every payment has an expense or is with a department.</Empty>;
  const groups = [...new Map(rules.map((x) => [x.categoryCode, x.category]))];
  const deptOf = (r: Unexplained) => dept[r.key] ?? r.draft?.department ?? "";
  const subOf = (r: Unexplained) => sub[r.key] ?? r.draft?.subcategory ?? "";
  /* One that is counted somewhere else already is never asked for by the bulk press. */
  const ready = rows.filter((r) => r.askable && !r.draft?.warning && deptOf(r) && !off.has(r.key));
  const flip = (key: string) => setOff((was) => { const next = new Set(was); if (!next.delete(key)) next.add(key); return next; });
  const ask = (list: Unexplained[]) =>
    go(async () => {
      const r = await run(askDepartments(list.map((x) => ({ key: x.key, department: deptOf(x), subcategory: subOf(x) || null }))));
      if (r.ok) setRefused(r.data.refused);
      router.refresh();
    });
  const enter = (r: Unexplained) =>
    go(async () => {
      const res = await run(enterExpenseFromTally({ key: r.key, subcategory: subOf(r), department: deptOf(r) || null, payee: r.draft?.payee ?? "", description: r.draft?.description ?? "", separate: false }));
      if (res.ok) router.refresh();
    });
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-3 border-b border-divider px-4 py-2.5 text-[13px] text-body">
        <span className="min-w-0 flex-1">Nobody has entered these. Ask a department: its people get the expense filled in and only say yes.</span>
        <Button size="sm" variant="primary" disabled={busy || !mayAsk || !ready.length} title={!mayAsk ? "Only someone who records payments in Accounts can do this." : ready.length ? undefined : "Tick a payment that has a department."} onClick={() => ask(ready)}>
          {busy ? "Working…" : `Ask for ${ready.length}`}
        </Button>
      </div>
      {refused.length ? <ul className="m-0 border-b border-divider px-8 py-2.5 text-[12.5px] text-danger">{refused.map((x, i) => <li key={i}>{x}</li>)}</ul> : null}
      {rows.map((r) => (
        <div key={r.key} className="grid grid-cols-1 gap-x-5 gap-y-2.5 border-b border-divider px-4 py-3 last:border-b-0 lg:grid-cols-[minmax(230px,3fr)_7fr]">
          <div className="flex items-start gap-2.5">
            <input type="checkbox" aria-label={`Ask about ${nameOf(r)}`} checked={ready.includes(r)} disabled={!r.askable || !!r.draft?.warning || !deptOf(r)} title={r.draft?.warning ?? (deptOf(r) ? undefined : "Choose a department first.")} onChange={() => flip(r.key)} className="mt-1 h-[15px] w-[15px] accent-brand" />
            <span className="min-w-0">
              <b className="block text-[15px] text-ink tabular-nums">{money(r.leftPaise)}</b>
              <span className="block text-[13px] break-words text-ink">{nameOf(r)}</span>
              <span className="block text-[12px] text-muted">{shortDate(r.date)} · {r.paidTo ?? r.account}</span>
            </span>
          </div>
          <div className="min-w-0">
            {r.draft?.warning ? <p className="mt-0 mb-2 rounded-control border border-warn-line bg-warn-soft px-3 py-2 text-[13px] text-warn-ink">{r.draft.warning}</p> : null}
            {r.reason ? r.byAi ? <AiNote className="mb-2">{r.reason}</AiNote> : <p className="mt-0 mb-2 text-[13px] text-body">{r.reason}</p> : <p className="mt-0 mb-2 text-[13px] text-muted">Not read yet. Press Sync now.</p>}
            {r.draft?.evidence.length ? <p className="mt-0 mb-2 text-[12.5px] text-body">{r.draft.evidence.map((e) => `${e.label}: ${money(e.amountPaise)}`).join(" · ")}</p> : null}
            {r.refusedBy ? <p className="mt-0 mb-2 text-[12.5px] text-danger">Sent back by {r.refusedBy}</p> : null}
            <div className="flex flex-wrap items-center gap-2">
              <select aria-label="What for" value={subOf(r)} onChange={(e) => setSub((s) => ({ ...s, [r.key]: e.target.value }))} className={controlClass({ className: "h-8 w-[210px]" })}>
                <option value="">What for…</option>
                {groups.map(([code, name]) => (
                  <optgroup key={code} label={name}>
                    {rules.filter((x) => x.categoryCode === code).map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
                  </optgroup>
                ))}
              </select>
              <select aria-label="Department" value={deptOf(r)} onChange={(e) => setDept((s) => ({ ...s, [r.key]: e.target.value }))} className={controlClass({ className: "h-8 w-[160px]" })}>
                <option value="">Department…</option>
                {[...new Set([...departments, ...(deptOf(r) ? [deptOf(r)] : [])])].map((d) => <option key={d}>{d}</option>)}
              </select>
              {r.draft?.warning && r.askable ? (
                <Button size="sm" variant="primary" disabled={busy || !mayMatch} title={mayMatch ? "It needs no expense, and leaves this list." : NOT_ALLOWED} onClick={() => go(async () => void ((await run(countedElsewhere(r.key))).ok && router.refresh()))}>
                  Counted already
                </Button>
              ) : null}
              <Button size="sm" disabled={busy || !mayAsk || !r.askable || !deptOf(r)} title={deptOf(r) ? undefined : "Choose a department first."} onClick={() => ask([r])}>Ask them</Button>
              <Button size="sm" disabled={busy || !mayMatch || !subOf(r) || !!r.draft?.warning} title={!mayMatch ? NOT_ALLOWED : r.draft?.warning ?? (subOf(r) ? "Makes the expense and matches it to this payment." : "Say what it was for first.")} onClick={() => enter(r)}>Enter it here</Button>
              <Button size="sm" disabled={busy || !mayAsk} onClick={() => onRaise(r)}>Raise a conflict</Button>
            </div>
          </div>
        </div>
      ))}
    </Card>
  );
}

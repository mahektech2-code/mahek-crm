"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Input, Textarea, cx } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import type { Result } from "@/lib/result";
import { fd, inr } from "@/lib/erp/ui";
import type { LeavingView } from "@/lib/hrms/services/my-exit";
import { askAboutStatementAction, giveResignationAction, statementSeenAction, withdrawResignationAction } from "../leaving/actions";

/* ---------------------------------------------------------------------------
 * LEAVING — the employee's page (HRMS PRD §11, §12). Give a resignation; read
 * the approved full and final statement line by line, with what is only shown
 * and never deducted marked as such; say you have seen it; ask HR about it. It
 * never says it is final: seeing a statement is not agreeing to it.
 * ------------------------------------------------------------------------- */

const CARD = "rounded-[8px] border border-line bg-surface p-4";
const H2 = "text-[15px] font-bold text-ink";
const money = (p: number) => inr(p) || "₹0";

function useRun() {
  const toast = useToast();
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const run = async <T,>(p: Promise<Result<T>>): Promise<Result<T>> => {
    setBusy(true);
    try {
      const res = await toast.run(p);
      if (res.ok) router.refresh();
      return res;
    } finally {
      setBusy(false);
    }
  };
  return { run, busy };
}

function Resign({ view }: { view: LeavingView }) {
  const { run, busy } = useRun();
  const [lastDay, setLastDay] = React.useState(view.proposedLastDay);
  const [reason, setReason] = React.useState("");
  const [err, setErr] = React.useState<{ field?: string; message: string } | null>(null);
  const r = view.resignation;
  if (r && r.status === "submitted")
    return (
      <section className={CARD}>
        <h2 className={H2}>Your resignation is with HR</h2>
        <p className="mt-2 text-[13px] text-ink">You asked to leave on <b>{fd(r.intendedLastDay)}</b>. HR will confirm your last working day.</p>
        <p className="mt-1 text-[12px] text-muted">{r.noticeLine}</p>
        <div className="mt-3">
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(withdrawResignationAction())}>
            Withdraw my resignation
          </Button>
        </div>
      </section>
    );
  return (
    <section className={CARD}>
      <h2 className={H2}>Give your resignation</h2>
      <p className="mt-1 text-[12px] text-muted">The company’s standard notice is {view.noticeDays} days. The date below is that, from today; change it if you have agreed something else. HR confirms your real last day.</p>
      {r && (r.status === "declined" || r.status === "withdrawn") ? (
        <p className="mt-2 text-[12px] text-muted">
          Your earlier resignation was {r.status}.{r.decisionNote ? ` HR said: “${r.decisionNote}”` : ""}
        </p>
      ) : null}
      <div className="mt-3 grid gap-3 sm:max-w-[420px]">
        <Field label="The day you intend to leave" required error={err?.field === "lastDay" ? err.message : undefined}>
          <Input type="date" value={lastDay} onChange={(e) => setLastDay(e.target.value)} />
        </Field>
        <Field label="Why you are leaving" required error={err?.field === "reason" ? err.message : undefined}>
          <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        {err && !err.field ? <div className="text-[12px] text-danger">{err.message}</div> : null}
        <div>
          <Button
            disabled={busy}
            onClick={async () => {
              setErr(null);
              const res = await run(giveResignationAction({ lastDay, reason }));
              if (!res.ok) setErr({ field: res.fieldErrors?.[0]?.field, message: res.fieldErrors?.[0]?.message ?? res.error });
            }}
          >
            Give my resignation
          </Button>
        </div>
      </div>
    </section>
  );
}

function Lines({ title, rows, tone }: { title: string; rows: { label: string; paise: number; note?: string }[]; tone?: "muted" }) {
  if (!rows.length) return null;
  return (
    <div className="mt-3">
      <div className="text-[11px] font-bold tracking-[0.05em] text-muted uppercase">{title}</div>
      <table className="mt-1 w-full border-separate border-spacing-0 text-[13px]">
        <tbody>
          {rows.map((l, i) => (
            <tr key={i}>
              <td className="border-b border-line py-1.5 pr-3">
                {l.label}
                {l.note ? <span className="ml-2 text-[12px] text-muted">{l.note}</span> : null}
              </td>
              <td className={cx("border-b border-line py-1.5 text-right tabular-nums", tone === "muted" && "text-muted")}>{money(l.paise)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Statement({ view }: { view: LeavingView }) {
  const { run, busy } = useRun();
  const [q, setQ] = React.useState("");
  const [err, setErr] = React.useState<string | null>(null);
  const x = view.exit;
  if (!x) return null;
  const s = x.statement;
  const openQuestion = view.questions.some((k) => k.status === "open");
  return (
    <section className={CARD}>
      <h2 className={H2}>
        Your leaving — {x.exitNo} · last day {fd(x.lastDay)}
      </h2>
      {!s ? (
        <p className="mt-2 text-[13px] text-muted">Your full and final statement is being prepared. Management approves it first; you can read it here as soon as they do.</p>
      ) : (
        <>
          <p className="mt-1 text-[12px] text-muted">{s.payWhen}. Seeing this is not agreeing to it — ask HR below if anything is wrong.</p>
          <Lines title="You are paid" rows={s.pay} />
          <Lines title="Recovered from it" rows={s.recover} />
          <Lines title="Shown for your information — not deducted" rows={s.shown} tone="muted" />
          <div className="mt-3 rounded-[7px] bg-wash px-3 py-2 text-[14px] font-bold text-ink">
            Net to you: {money(s.totals.netPaise)} <span className="ml-2 text-[12px] font-normal text-muted">({money(s.totals.payablePaise)} payable less {money(s.totals.recoveredPaise)} recovered)</span>
          </div>
          {s.undertaking ? (
            <p className="mt-2 text-[12px] text-muted">
              You signed an undertaking for {money(s.undertaking.paise)} by {fd(s.undertaking.dueOn)}; {money(s.undertaking.leftPaise)} is still to pay.
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center gap-3">
            {s.seen ? (
              <span className="text-[12px] font-medium text-success">You have said you saw this version.</span>
            ) : (
              <Button size="sm" disabled={busy} onClick={() => run(statementSeenAction())}>
                I have seen this statement
              </Button>
            )}
          </div>
          <div className="mt-4 border-t border-line pt-3">
            <div className="text-[13px] font-bold text-ink">Ask HR about it</div>
            {view.questions.map((k) => (
              <div key={k.id} className="mt-2 rounded-[7px] border border-line p-3 text-[13px]">
                <div className="text-[11px] text-muted">You asked on {fd(k.raisedAt)}</div>
                <div className="mt-0.5 text-ink">{k.body}</div>
                {k.reply ? (
                  <div className="mt-2 rounded-[6px] bg-wash p-2">
                    <div className="text-[11px] text-muted">
                      {k.repliedBy} answered{k.repliedAt ? ` on ${fd(k.repliedAt)}` : ""}
                    </div>
                    <div className="mt-0.5 text-ink">{k.reply}</div>
                  </div>
                ) : (
                  <div className="mt-1 text-[12px] text-muted">Waiting for HR.</div>
                )}
              </div>
            ))}
            {!openQuestion ? (
              <div className="mt-3 grid gap-2 sm:max-w-[520px]">
                <Textarea rows={3} placeholder="What would you like HR to look at?" value={q} onChange={(e) => setQ(e.target.value)} />
                {err ? <div className="text-[12px] text-danger">{err}</div> : null}
                <div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={async () => {
                      setErr(null);
                      const res = await run(askAboutStatementAction(q));
                      if (res.ok) setQ("");
                      else setErr(res.fieldErrors?.[0]?.message ?? res.error);
                    }}
                  >
                    Send to HR
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}

export function LeavingPage({ view }: { view: LeavingView | null }) {
  if (!view)
    return (
      <div className={cx(CARD, "text-[13px] text-muted")}>Your account is not linked to an employee record yet, so there is nothing to show here. Ask HR to link it.</div>
    );
  const underWay = !!view.exit && !view.exit.settled;
  return (
    <div className="flex max-w-[760px] flex-col gap-4">
      <div>
        <h1 className="text-[20px] font-bold text-ink">Leaving</h1>
        <p className="mt-1 text-[13px] text-muted">Give your resignation, and read your full and final statement when it is ready.</p>
      </div>
      {view.exit ? <Statement view={view} /> : null}
      {!underWay && !view.exit?.settled ? <Resign view={view} /> : null}
      {view.exit?.settled ? <p className="text-[13px] text-muted">Your leaving was settled. Your statement above stays here.</p> : null}
    </div>
  );
}

"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { cx } from "@/components/ui/primitives";
import { hrmsRunAction } from "@/lib/actions/hrms-screens";
import type { RunStep, RunStatus } from "@/lib/hrms/engines/payroll";

/* The interactive halves of the Payroll tab: the register's column chooser,
   the run's decisions, and moving a person between cycles. Every button goes
   through the `payrollRuns` handlers, which check again who may press it. */

const BTN = "inline-flex h-9 items-center justify-center gap-1.5 rounded-[7px] border px-3.5 text-[13px] font-semibold disabled:opacity-50";
const PLAIN = `${BTN} border-line-strong bg-surface text-ink hover:bg-canvas`;
const MAIN = `${BTN} border-brand bg-brand text-white hover:bg-brand-hover`;
const INPUT = "h-9 w-full rounded-[7px] border border-line-strong bg-surface px-2.5 text-[13px] text-ink";

function useRun() {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<{ ok: boolean; text: string } | null>(null);
  const run = async (action: string, id: string, values: Record<string, string> = {}) => {
    setBusy(true);
    const r = await hrmsRunAction("payrollRuns", action, id, values);
    setBusy(false);
    setMsg({ ok: r.ok, text: r.ok ? (r.message ?? "Done") : r.error });
    if (r.ok) router.refresh();
    return r.ok;
  };
  return { busy, msg, run };
}

/* ============================================================ register */

type Line = { id: string; name: string; sub: string; days: string; short: boolean; earned: string; pf: string; esic: string; pt: string; emi: string; late: string; reimb: string; net: string };
type Total = Omit<Line, "id" | "name" | "sub" | "days" | "short"> & { label: string };

const COLS: { k: keyof Total & keyof Line | "days"; l: string; w: string; def: boolean }[] = [
  { k: "days", l: "Days", w: "w-[8%]", def: true },
  { k: "earned", l: "Earned", w: "w-[11%]", def: true },
  { k: "pf", l: "PF", w: "w-[9%]", def: true },
  { k: "esic", l: "ESIC", w: "w-[8%]", def: true },
  { k: "pt", l: "PT", w: "w-[7%]", def: true },
  { k: "emi", l: "Adv. EMI", w: "w-[9%]", def: true },
  { k: "late", l: "Late", w: "w-[8%]", def: false },
  { k: "reimb", l: "Reimb.", w: "w-[11%]", def: true },
];

export function PayrollRegister({ lines, total, exportHref, salaryHref }: { lines: Line[]; total: Total; exportHref: string; salaryHref: string }) {
  const [shown, setShown] = React.useState<Set<string>>(() => new Set(COLS.filter((c) => c.def).map((c) => c.k)));
  const [open, setOpen] = React.useState(false);
  const cols = COLS.filter((c) => shown.has(c.k));
  const toggle = (k: string) =>
    setShown((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });
  const TD = "border-b border-divider px-2.5 py-2.5 text-right font-mono text-[12.5px] text-body tabular-nums";
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[15px] font-bold text-ink">Register</h2>
        <div className="relative flex gap-2">
          <button type="button" className={cx(PLAIN, "h-8")} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            Columns
          </button>
          {open ? (
            <div className="absolute top-9 right-0 z-10 grid w-[180px] gap-1 rounded-[7px] border border-line bg-surface p-2 shadow-pop">
              {COLS.map((c) => (
                <label key={c.k} className="flex items-center gap-2 text-[13px] text-ink">
                  <input type="checkbox" checked={shown.has(c.k)} onChange={() => toggle(c.k)} />
                  {c.l}
                </label>
              ))}
            </div>
          ) : null}
          <a href={exportHref} className={cx(PLAIN, "h-8 no-underline hover:no-underline")}>
            Export register
          </a>
        </div>
      </div>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[820px] border-separate border-spacing-0 overflow-clip rounded-[7px] text-[13px]">
          <thead>
            <tr>
              <th scope="col" className="w-[20%] bg-heading px-2.5 py-2.5 text-left text-[11px] font-bold tracking-[0.05em] text-white uppercase">
                Employee
              </th>
              {cols.map((c) => (
                <th key={c.k} scope="col" className={cx(c.w, "bg-heading px-2.5 py-2.5 text-right text-[11px] font-bold tracking-[0.05em] text-white uppercase")}>
                  {c.l}
                </th>
              ))}
              <th scope="col" className="w-[17%] bg-heading px-2.5 py-2.5 text-right text-[11px] font-bold tracking-[0.05em] text-white uppercase">
                Net pay
              </th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id}>
                <td className="border-b border-divider px-2.5 py-2.5 text-left">
                  <Link href={`${salaryHref}${l.id}`} className="font-semibold text-ink no-underline hover:text-brand-hover">
                    {l.name}
                  </Link>
                  <div className="text-[12px] text-muted">{l.sub}</div>
                </td>
                {cols.map((c) => (
                  <td
                    key={c.k}
                    className={cx(TD, c.k === "days" && l.short && "font-semibold text-danger", c.k === "emi" && l.emi !== "—" && "font-semibold text-brand-hover")}
                  >
                    {l[c.k as keyof Line] as string}
                  </td>
                ))}
                <td className={cx(TD, "font-semibold text-ink")}>{l.net}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td className="border-t border-line-strong bg-canvas px-2.5 py-2.5 text-left font-semibold text-ink">{total.label}</td>
              {cols.map((c) => (
                <td key={c.k} className="border-t border-line-strong bg-canvas px-2.5 py-2.5 text-right font-mono text-[12.5px] font-semibold text-ink tabular-nums">
                  {c.k === "days" ? "" : (total[c.k as keyof Total] as string)}
                </td>
              ))}
              <td className="border-t border-line-strong bg-canvas px-2.5 py-2.5 text-right font-mono text-[12.5px] font-semibold text-ink tabular-nums">{total.net}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </>
  );
}

/* ============================================================ decisions */

type StepState = { ok: boolean; why?: string };

/**
 * The run's buttons for THIS person: calculate (or again), check, send back,
 * approve, reopen and pay — each drawn only where its step is the run's next,
 * and disabled with the reason when this person may not take it.
 */
export function RunDecision({
  id,
  calcKey,
  status,
  net,
  today,
  can,
  blocked,
}: {
  /** The run's id, or null before its first calculation. */
  id: string | null;
  /** "cycle|month": what calculating names. */
  calcKey: string;
  status: RunStatus | null;
  net: string;
  today: string;
  can: Record<RunStep, StepState>;
  blocked: boolean;
}) {
  const { busy, msg, run } = useRun();
  const [ask, setAsk] = React.useState<null | "sendBack" | "reopen" | "pay">(null);
  const [reason, setReason] = React.useState("");
  const [utr, setUtr] = React.useState("");
  const [paidOn, setPaidOn] = React.useState(today);

  const button = (step: RunStep, label: string, main: boolean, onClick: () => void) => (
    <button type="button" className={main ? MAIN : PLAIN} disabled={busy || !can[step].ok} title={can[step].ok ? undefined : can[step].why} onClick={onClick}>
      {label}
    </button>
  );
  const submit = async (action: "sendBack" | "reopen" | "pay") => {
    const ok = await run(action, id ?? "", action === "pay" ? { utr, paidOn } : { reason });
    if (ok) {
      setAsk(null);
      setReason("");
    }
  };

  const rid = id ?? "";
  let buttons: React.ReactNode = null;
  if (!status) buttons = <div className="grid">{button("calculate", "Lock attendance and calculate", true, () => run("calculate", calcKey))}</div>;
  else if (status === "Calculated")
    buttons =
      !can.check.ok && can.calculate.ok ? (
        /* The maker: calculates again; somebody else checks. */
        <div className="grid">{button("calculate", "Calculate again", false, () => run("calculate", calcKey))}</div>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          {button("sendBack", "Send back", false, () => setAsk("sendBack"))}
          {button("check", blocked ? "Attendance moved" : "Mark checked", true, () => run("check", rid))}
        </div>
      );
  else if (status === "Checked")
    buttons = (
      <div className="grid grid-cols-2 gap-2">
        {button("sendBack", "Send back", false, () => setAsk("sendBack"))}
        {button("approve", `Approve ${net}`, true, () => run("approve", rid))}
      </div>
    );
  else if (status === "Approved")
    buttons = (
      <div className="grid grid-cols-2 gap-2">
        {button("reopen", "Reopen", false, () => setAsk("reopen"))}
        {button("pay", "Mark paid", true, () => setAsk("pay"))}
      </div>
    );
  /* Why the next step is not this person's, said rather than left to a greyed button. */
  const next: RunStep | null = !status ? "calculate" : status === "Calculated" ? "check" : status === "Checked" ? "approve" : status === "Approved" ? "pay" : null;
  const why = next && !can[next].ok ? can[next].why : null;

  return (
    <div className="grid gap-2">
      {ask ? (
        <div className="grid gap-2">
          {ask === "pay" ? (
            <>
              <label className="grid gap-1 text-[12px] text-muted">
                Bank reference (UTR) for the batch
                <input className={INPUT} value={utr} onChange={(e) => setUtr(e.target.value)} />
              </label>
              <label className="grid gap-1 text-[12px] text-muted">
                Paid on
                <input type="date" className={INPUT} value={paidOn} max={today} onChange={(e) => setPaidOn(e.target.value)} />
              </label>
            </>
          ) : (
            <textarea
              aria-label="Reason"
              rows={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={ask === "sendBack" ? "What is wrong — whoever calculated it reads this" : "Why it is reopened — logged on the run"}
              className="w-full rounded-[7px] border border-line-strong px-2.5 py-2 text-[13px]"
            />
          )}
          <div className="grid grid-cols-2 gap-2">
            <button type="button" className={PLAIN} onClick={() => setAsk(null)}>
              Back
            </button>
            <button type="button" className={MAIN} disabled={busy || (ask === "pay" ? !utr.trim() : !reason.trim())} onClick={() => submit(ask)}>
              {ask === "pay" ? "Mark paid" : ask === "reopen" ? "Reopen" : "Send back"}
            </button>
          </div>
        </div>
      ) : (
        buttons
      )}
      {why && !ask ? <div className="text-[12px] text-muted">{why}</div> : null}
      {msg ? <div className={cx("text-[12.5px]", msg.ok ? "text-success" : "text-danger")}>{msg.text}</div> : null}
    </div>
  );
}

/* ======================================================== who is where */

type Person = { id: string; name: string; code: string; cycle: string | null; moved: boolean; reason: string | null };

export function CycleMove({ cycles, people, current }: { cycles: { key: string; label: string }[]; people: Person[]; current: string }) {
  const { busy, msg, run } = useRun();
  const [who, setWho] = React.useState("");
  const [to, setTo] = React.useState("rule");
  const [reason, setReason] = React.useState("");
  const label = new Map(cycles.map((c) => [c.key, c.label]));
  const here = people.filter((p) => p.cycle === current);
  const moved = people.filter((p) => p.moved);
  return (
    <div className="mt-3 grid gap-3">
      <div className="text-[12.5px] text-body">
        {here.length} in {label.get(current) ?? current} this month
        {moved.length ? ` · moved by HR: ${moved.map((p) => `${p.name} → ${label.get(p.cycle ?? "") ?? p.cycle}${p.reason ? ` (${p.reason})` : ""}`).join("; ")}` : ""}
      </div>
      <div className="grid gap-2">
        <select aria-label="Person" className={INPUT} value={who} onChange={(e) => setWho(e.target.value)}>
          <option value="">Pick a person…</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.code} · {label.get(p.cycle ?? "") ?? "no cycle"}
              {p.moved ? " (moved)" : ""}
            </option>
          ))}
        </select>
        <div className="grid grid-cols-2 gap-2">
          <select aria-label="Cycle" className={INPUT} value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="rule">By the rule</option>
            {cycles.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
          <input aria-label="Why" className={INPUT} placeholder="Why" value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
        <button
          type="button"
          className={PLAIN}
          disabled={busy || !who || (to !== "rule" && !reason.trim())}
          onClick={async () => {
            if (await run("setCycle", who, { cycle: to, reason })) {
              setWho("");
              setReason("");
            }
          }}
        >
          Move
        </button>
      </div>
      {msg ? <div className={cx("text-[12.5px]", msg.ok ? "text-success" : "text-danger")}>{msg.text}</div> : null}
    </div>
  );
}

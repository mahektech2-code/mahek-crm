"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { cx } from "@/components/ui/primitives";
import { hrmsRunAction } from "@/lib/actions/hrms-screens";
import { LEAVE_DAY_CHOICES, LEAVE_DAY_WORDS, type LeaveDayChoice } from "@/lib/hrms/engines/leave-day";

/* The interactive halves of HR's attendance register: the office picker, the
   export, the monthly lock and the decisions on its exception list. Every
   button runs a screen module's own action through `hrmsRunAction`, which
   re-checks the person holds the screen before the handler checks the power. */

const BTN = "inline-flex h-[30px] items-center justify-center rounded-[7px] border border-line-strong bg-surface px-3 text-[13px] font-semibold text-ink hover:bg-canvas disabled:cursor-not-allowed disabled:opacity-55";
const PRIMARY = "inline-flex h-[30px] items-center justify-center rounded-[7px] bg-brand px-3 text-[13px] font-semibold text-white hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-55";

function useRun() {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<{ ok: boolean; text: string } | null>(null);
  const run = async (screen: string, action: string, id: string, values: Record<string, string> = {}) => {
    setBusy(true);
    const r = await hrmsRunAction(screen, action, id, values);
    setBusy(false);
    setMsg({ ok: r.ok, text: r.ok ? (r.message ?? "Done") : r.error });
    if (r.ok) router.refresh();
    return r.ok;
  };
  return { busy, msg, run };
}

function Said({ msg }: { msg: { ok: boolean; text: string } | null }) {
  if (!msg) return null;
  return <div className={cx("text-[12.5px]", msg.ok ? "font-medium text-success" : "text-danger")}>{msg.text}</div>;
}

/** The office the register is drawn for; "" is every office. */
export function OfficePick({ value, offices, hrefFor }: { value: string; offices: string[]; hrefFor: Record<string, string> }) {
  const router = useRouter();
  return (
    <select
      aria-label="Office"
      value={value}
      onChange={(e) => router.push(hrefFor[e.target.value] ?? hrefFor[""])}
      className="h-9 rounded-[7px] border border-line-strong bg-surface px-2.5 text-[13px] font-semibold text-ink"
    >
      <option value="">All offices</option>
      {offices.map((o) => (
        <option key={o} value={o}>
          {o}
        </option>
      ))}
    </select>
  );
}

/** The register as a CSV file, drawn from what is on the screen. */
export function ExportRegister({ filename, header, lines }: { filename: string; header: string[]; lines: string[][] }) {
  const download = () => {
    const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const csv = [header, ...lines].map((r) => r.map(esc).join(",")).join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <button type="button" onClick={download} className="inline-flex h-9 items-center rounded-[7px] border border-line-strong bg-surface px-3.5 text-[13px] font-semibold text-ink hover:bg-canvas">
      Export
    </button>
  );
}

/** "Lock December", or — on a locked month — the administrator's Unlock with its reason. */
export function LockMonth({ month, label, why, locked, canUnlock }: { month: string; label: string; why: string | null; locked: boolean; canUnlock: boolean }) {
  const { busy, msg, run } = useRun();
  const [note, setNote] = React.useState<string | null>(null);
  if (locked) {
    if (!canUnlock) return null;
    return (
      <div className="grid justify-items-end gap-1.5">
        {note === null ? (
          <button type="button" className={BTN} onClick={() => setNote("")}>
            Unlock
          </button>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <input aria-label="Why reopen it" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why reopen it" className="h-9 w-56 rounded-[7px] border border-line-strong px-2.5 text-[13px]" />
            <button type="button" className={BTN} onClick={() => setNote(null)}>
              Back
            </button>
            <button type="button" className={PRIMARY} disabled={busy || !note.trim()} onClick={() => run("register", "unlock", month, { note })}>
              Unlock
            </button>
          </div>
        )}
        <Said msg={msg} />
      </div>
    );
  }
  return (
    <div className="grid justify-items-end gap-1.5">
      <button
        type="button"
        className="inline-flex h-9 items-center rounded-[7px] border border-line-strong bg-surface px-3.5 text-[13px] font-semibold text-ink hover:bg-canvas disabled:cursor-not-allowed disabled:opacity-55"
        disabled={!!why || busy}
        title={why ?? undefined}
        onClick={() => {
          if (window.confirm(`Lock ${label}? Nothing in it can change until an HRMS administrator unlocks it.`)) void run("register", "lock", month);
        }}
      >
        Lock {label.split(" ")[0]}
      </button>
      <Said msg={msg} />
    </div>
  );
}

/** Approve a help request about a day — the times asked for are written onto it, beside the punch. */
export function ApproveHelp({ id, why }: { id: string; why: string | null }) {
  const { busy, msg, run } = useRun();
  if (msg?.ok) return <Said msg={msg} />;
  return (
    <div className="grid justify-items-end gap-1">
      <button type="button" className={BTN} disabled={!!why || busy} title={why ?? undefined} onClick={() => run("help", "approve", id, { apply: "Yes", remark: "Approved from the attendance register" })}>
        Approve
      </button>
      <Said msg={msg} />
    </div>
  );
}

/** A missed out-punch nobody asked about: the out-time is set on their behalf, and kept as a correction. */
export function SetOutTime({ dayId, why }: { dayId: string; why: string | null }) {
  const { busy, msg, run } = useRun();
  const [open, setOpen] = React.useState(false);
  const [out, setOut] = React.useState("");
  const [remark, setRemark] = React.useState("");
  if (msg?.ok) return <Said msg={msg} />;
  if (!open)
    return (
      <button type="button" className={BTN} disabled={!!why} title={why ?? undefined} onClick={() => setOpen(true)}>
        Set out-time
      </button>
    );
  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <input type="time" aria-label="Out-time" value={out} onChange={(e) => setOut(e.target.value)} className="h-[30px] rounded-[7px] border border-line-strong px-2 text-[13px]" />
        <input aria-label="Why" value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="Why" className="h-[30px] w-40 rounded-[7px] border border-line-strong px-2 text-[13px]" />
        <button type="button" className={BTN} onClick={() => setOpen(false)}>
          Back
        </button>
        <button type="button" className={PRIMARY} disabled={busy || !out || !remark.trim()} onClick={() => run("attendance", "officerOut", dayId, { out, remark })}>
          Save
        </button>
      </div>
      <Said msg={msg} />
    </div>
  );
}

/** A day off somebody worked: comp-off, extra-day pay, or neither. */
export function DecideOffDay({ id, why }: { id: string; why: string | null }) {
  const { busy, msg, run } = useRun();
  const [open, setOpen] = React.useState(false);
  const [choice, setChoice] = React.useState("comp_off");
  const [note, setNote] = React.useState("");
  if (msg?.ok) return <Said msg={msg} />;
  if (!open)
    return (
      <button type="button" className={BTN} disabled={!!why} title={why ?? undefined} onClick={() => setOpen(true)}>
        Decide
      </button>
    );
  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <select aria-label="Decision" value={choice} onChange={(e) => setChoice(e.target.value)} className="h-[30px] rounded-[7px] border border-line-strong bg-surface px-2 text-[13px]">
          <option value="comp_off">Comp-off (a day of paid leave)</option>
          <option value="extra_pay">Extra-day pay</option>
          <option value="none">No compensation</option>
        </select>
        <input aria-label="Note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="h-[30px] w-36 rounded-[7px] border border-line-strong px-2 text-[13px]" />
        <button type="button" className={BTN} onClick={() => setOpen(false)}>
          Back
        </button>
        <button type="button" className={PRIMARY} disabled={busy} onClick={() => run("register", "decideOffDay", id, { choice, note })}>
          Save
        </button>
      </div>
      <Said msg={msg} />
    </div>
  );
}

/** HR's decision on a day worked on approved leave, or a change to it. */
export function DecideLeaveDay({ id, why, current }: { id: string; why: string | null; current: LeaveDayChoice | null }) {
  const { busy, msg, run } = useRun();
  const options = LEAVE_DAY_CHOICES.filter((c) => c !== current);
  const [open, setOpen] = React.useState(false);
  const [choice, setChoice] = React.useState<LeaveDayChoice>(options[0]);
  const [reason, setReason] = React.useState("");
  if (!open)
    return (
      <div className="grid justify-items-end gap-1">
        <button type="button" className={BTN} disabled={!!why} title={why ?? undefined} onClick={() => setOpen(true)}>
          {current ? "Change" : "Decide"}
        </button>
        <Said msg={msg} />
      </div>
    );
  return (
    <div className="grid w-[220px] gap-1.5">
      <select aria-label="What happens to the leave" value={choice} onChange={(e) => setChoice(e.target.value as LeaveDayChoice)} className="h-[30px] rounded-[7px] border border-line-strong bg-surface px-2 text-[13px]">
        {options.map((c) => (
          <option key={c} value={c}>
            {LEAVE_DAY_WORDS[c]}
          </option>
        ))}
      </select>
      <input aria-label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (required)" className="h-[30px] rounded-[7px] border border-line-strong px-2 text-[13px]" />
      <div className="flex justify-end gap-2">
        <button type="button" className={BTN} onClick={() => setOpen(false)}>
          Back
        </button>
        <button
          type="button"
          className={PRIMARY}
          disabled={busy || !reason.trim()}
          title={reason.trim() ? undefined : "Say why"}
          onClick={async () => {
            if (await run("register", "decideLeaveDay", id, { choice, reason })) {
              setOpen(false);
              setReason("");
            }
          }}
        >
          Save
        </button>
      </div>
      <Said msg={msg} />
    </div>
  );
}

/** Approve a waiting leave request with the paid days its own Approve offers. */
export function ApproveLeave({ id, values, why }: { id: string; values: Record<string, string>; why: string | null }) {
  const { busy, msg, run } = useRun();
  if (msg?.ok) return <Said msg={msg} />;
  return (
    <div className="grid justify-items-end gap-1">
      <button type="button" className={BTN} disabled={!!why || busy} title={why ?? undefined} onClick={() => run("approvals", "approve", id, values)}>
        Approve
      </button>
      <Said msg={msg} />
    </div>
  );
}

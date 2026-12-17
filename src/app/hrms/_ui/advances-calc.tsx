"use client";

import { useState } from "react";
import { cx } from "@/components/ui/primitives";
import { cleanDecimal, parseRupees, rupeesFromPaise } from "@/lib/format";
import { inr, fd } from "@/lib/erp/ui";
import { useAct } from "@/app/erp/_ui/use-act";
import { hrmsRunAction } from "@/lib/actions/hrms-screens";
import { capCheck, monthsToClear, type TierBand } from "@/lib/hrms/engines/advance";
import type { OpenRequest } from "@/lib/hrms/services/advances-desk";
import { DESK_MAIN, DeskAction } from "./advances-actions";

/* ---------------------------------------------------------------------------
 * The request HR has open, with the canvas's cap calculator. The service
 * band and the outstanding start at THIS person's figures; HR may click
 * through other bands or type another outstanding to see what the cap does —
 * including an old balance above it — and "Back to their figures" undoes it.
 * Verifying always goes on their real figures: the button is judged on them,
 * and the server checks the cap again on what is sanctioned.
 * ------------------------------------------------------------------------- */

const money = (p: number) => inr(p) || "₹0";
const toPaise = (s: string) => {
  const r = parseRupees(s);
  return r == null ? 0 : r;
};
const rupeesText = rupeesFromPaise;

const SEG = "h-9 flex-1 cursor-pointer border-0 border-r border-line-strong px-2 text-[12.5px] font-semibold last:border-r-0";
const TONE = { g: "bg-success-soft text-success", a: "bg-warn-soft text-warn-ink", r: "bg-danger-soft text-danger" } as const;
const INPUT = "h-[38px] w-full rounded-[7px] border border-line-strong bg-surface px-3 font-mono text-[14px] font-medium text-ink disabled:bg-canvas disabled:text-muted";

export function AdvanceRequestPanel({ open, bands }: { open: OpenRequest; bands: TierBand[] }) {
  const r = open.r;
  const editable = open.canVerify;
  const realOutstanding = open.owedPaise + open.pendingOtherPaise;
  const [band, setBand] = useState(open.band);
  const [owedText, setOwedText] = useState(rupeesText(realOutstanding));
  const [amountText, setAmountText] = useState(rupeesText(r.sanctionedPaise ?? r.amountPaise));
  const [emiText, setEmiText] = useState(rupeesText(open.suggestedEmiPaise));
  const [first, setFirst] = useState(open.firstMonthOpts[0]?.v ?? "");
  const [authorised, setAuthorised] = useState(false);
  const { run, pending } = useAct();

  const monthly = open.monthlyPaise ?? 0;
  const b = bands[band] ?? bands[0];
  const cap = Math.round(monthly * (b?.times ?? 0));
  const out = toPaise(owedText);
  const amount = toPaise(amountText);
  const emi = toPaise(emiText);
  const v = capCheck({ capPaise: cap, outstandingPaise: out, amountPaise: amount });
  const room = v.roomPaise;
  const whatIf = band !== open.band || out !== realOutstanding;

  let verdict: string;
  let sub: string;
  let tone: keyof typeof TONE;
  if (!monthly) {
    verdict = "No salary on record.";
    sub = "HR adds their monthly salary to the record before the cap can be worked out.";
    tone = "r";
  } else if (v.kind === "not_eligible") {
    verdict = "Not eligible yet.";
    sub = b?.toMonths ? `Advances open after ${b.toMonths} months of service.` : "No advance at this service.";
    tone = "r";
  } else if (v.kind === "old_balance") {
    verdict = "No new advance.";
    sub = `The old balance of ${money(out)} is above the cap — it keeps being recovered, but nothing new can be given.`;
    tone = "r";
  } else if (v.kind === "over") {
    verdict = `Over the cap by ${money(v.overPaise)}.`;
    sub = `The most that can be sanctioned now is ${money(room)}.`;
    tone = "a";
  } else {
    verdict = "Within the cap.";
    sub = `${money(out)} owed + ${money(amount)} asked = ${money(out + amount)} of ${money(cap)}.`;
    tone = "g";
  }
  const capBlocked = v.kind !== "ok" || !monthly;

  /* The button is judged on their REAL figures, whatever the calculator shows. */
  const realCap = Math.round(monthly * (bands[open.band]?.times ?? 0));
  const real = capCheck({ capPaise: realCap, outstandingPaise: realOutstanding, amountPaise: amount });
  const blockWhy = !editable
    ? open.verifyWhy
    : !monthly
      ? "No salary on record"
      : real.kind !== "ok"
        ? real.kind === "over"
          ? `Over the cap by ${money(real.overPaise)} on their own figures`
          : real.kind === "old_balance"
            ? "Their old balance is above the cap"
            : "Not eligible yet"
        : amount > r.amountPaise
          ? `They asked for ${money(r.amountPaise)}`
          : emi <= 0
            ? "Enter the monthly EMI"
            : !authorised
              ? "The signed deduction authorisation must be on file"
              : undefined;

  const total = out + (capBlocked ? 0 : amount);
  const months = monthsToClear(total, editable ? emi : (r.emiPaise ?? 0));
  const scale = Math.max(cap, out + amount, 1);
  const pct = (n: number) => `${Math.min(100, Math.max(0, (n / scale) * 100))}%`;

  const verify = () =>
    run(() => hrmsRunAction("advanceRequests", "verify", r.id, { amount: amountText, emi: emiText, firstMonth: first, authorised: authorised ? "Yes" : "No" }));

  return (
    <div className="flex flex-col gap-4 p-[18px]">
      <div className="flex flex-wrap gap-4">
        <div className="min-w-[220px] flex-1">
          <div className="mb-1.5 text-[13px] font-semibold text-ink">Service completed</div>
          <div className="flex overflow-hidden rounded-[7px] border border-line-strong" role="group" aria-label="Service completed">
            {bands.map((x, i) => (
              <button key={x.label} type="button" aria-pressed={i === band} onClick={() => setBand(i)} className={cx(SEG, i === band ? "bg-ink text-white" : "bg-surface text-body hover:bg-canvas")}>
                {x.label}
              </button>
            ))}
          </div>
          <div className="mt-1 text-[12px] text-muted">{open.months == null ? "No joining date on record" : `Theirs: ${open.months} month${open.months === 1 ? "" : "s"}`}</div>
        </div>
        <label className="block min-w-[220px] flex-1">
          <span className="mb-1.5 block text-[13px] font-semibold text-ink">Already outstanding ₹</span>
          <input className={INPUT} inputMode="decimal" value={owedText} onChange={(e) => setOwedText(cleanDecimal(e.target.value))} />
          <span className="mt-1 block text-[12px] text-muted">
            Theirs: {money(open.owedPaise)} owed{open.pendingOtherPaise ? ` + ${money(open.pendingOtherPaise)} in other requests` : ""}
          </span>
        </label>
        <label className="block min-w-[160px] flex-1">
          <span className="mb-1.5 block text-[13px] font-semibold text-ink">Amount to sanction ₹</span>
          <input className={INPUT} inputMode="decimal" value={amountText} disabled={!editable} onChange={(e) => setAmountText(cleanDecimal(e.target.value))} />
          <span className="mt-1 block text-[12px] text-muted">Asked: {money(r.amountPaise)}</span>
        </label>
      </div>

      {whatIf ? (
        <div className="flex flex-wrap items-center gap-2 rounded-[7px] bg-info-soft px-3 py-2 text-[12.5px] text-info">
          Trying other figures — verifying still goes on theirs.
          <button
            type="button"
            className="cursor-pointer font-semibold underline"
            onClick={() => {
              setBand(open.band);
              setOwedText(rupeesText(realOutstanding));
            }}
          >
            Back to their figures
          </button>
        </div>
      ) : null}

      <div>
        <div className="mb-1.5 flex flex-wrap justify-between gap-2 text-[12px] text-muted">
          <span>
            Cap for {b?.label}: <b className="font-mono text-ink">{money(cap)}</b>
            {monthly ? <span> · gross {money(monthly)}</span> : null}
          </span>
          <span>{b?.rule}</span>
        </div>
        <div className="flex h-3.5 overflow-hidden rounded-[7px] bg-divider">
          <div className="bg-ink" style={{ width: pct(out) }} />
          <div className={amount > room ? "bg-danger" : "bg-brand"} style={{ width: pct(amount) }} />
        </div>
        <div className="mt-2 flex flex-wrap gap-4 text-[12px] text-muted">
          <span className="inline-flex items-center gap-1.5">
            <i aria-hidden="true" className="inline-block size-2.5 rounded-[2px] bg-ink" />
            Outstanding {money(out)}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i aria-hidden="true" className="inline-block size-2.5 rounded-[2px] bg-brand" />
            This request {money(amount)}
          </span>
          <span>
            Room left <b className="font-mono text-ink">{money(room)}</b>
          </span>
        </div>
      </div>

      <div className={cx("rounded-[8px] px-3.5 py-3 text-[13.5px] leading-5", TONE[tone])}>
        <b>{verdict}</b> {sub}
      </div>

      <div className="flex flex-wrap items-end gap-4">
        <label className="block min-w-[160px] flex-1">
          <span className="mb-1.5 block text-[13px] font-semibold text-ink">Monthly EMI ₹</span>
          <input
            className={INPUT}
            inputMode="decimal"
            disabled={!editable}
            value={editable ? emiText : r.emiPaise ? rupeesText(r.emiPaise) : ""}
            onChange={(e) => setEmiText(cleanDecimal(e.target.value))}
          />
        </label>
        <label className="block min-w-[160px] flex-1">
          <span className="mb-1.5 block text-[13px] font-semibold text-ink">First deduction</span>
          {editable ? (
            <select className={INPUT} value={first} onChange={(e) => setFirst(e.target.value)}>
              {open.firstMonthOpts.map((o) => (
                <option key={o.v} value={o.v}>
                  {o.l}
                </option>
              ))}
            </select>
          ) : (
            <input className={INPUT} disabled value={r.firstMonth ? (open.firstMonthOpts.find((o) => o.v.endsWith(r.firstMonth!))?.l ?? r.firstMonth) : "—"} />
          )}
        </label>
        <div className="min-w-[200px] flex-1 pb-2.5 text-[13px] text-muted">
          {months != null ? (
            <>
              Clears the whole balance in <b className="text-ink">{months} months</b>
            </>
          ) : (
            "Set an EMI to see when it clears"
          )}
        </div>
      </div>

      {editable ? (
        <label className="flex items-center gap-2 text-[13px] text-body">
          <input type="checkbox" className="size-[15px] accent-brand" checked={authorised} onChange={(e) => setAuthorised(e.target.checked)} />
          Signed deduction authorisation on file
        </label>
      ) : r.authorisedOn ? (
        <div className="flex items-center gap-2 text-[13px] text-body">
          <input type="checkbox" className="size-[15px] accent-brand" checked readOnly disabled />
          Signed deduction authorisation on file (confirmed {fd(r.authorisedOn)}
          {open.authorisedBy ? ` by ${open.authorisedBy}` : ""})
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <DeskAction screen="advanceRequests" recordId={r.id} actions={open.actions} id="sendBack" />
        <DeskAction screen="advanceRequests" recordId={r.id} actions={open.actions} id="decline" />
        <DeskAction screen="advanceRequests" recordId={r.id} actions={open.actions} id="withdraw" />
        {r.status === "Requested" ? (
          <button type="button" className={DESK_MAIN} disabled={!!blockWhy || pending} title={blockWhy} onClick={verify}>
            Verify &amp; send to Management
          </button>
        ) : null}
        <DeskAction screen="advanceRequests" recordId={r.id} actions={open.actions} id="approve" label="Approve & send to Accounts" main />
        <DeskAction screen="advanceRequests" recordId={r.id} actions={open.actions} id="pay" label="Mark paid" main />
      </div>
    </div>
  );
}

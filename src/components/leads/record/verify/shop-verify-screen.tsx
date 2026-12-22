"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/toast";
import { Button } from "@/components/console/parts";
import { cx } from "@/components/ui/primitives";
import { advanceLeadStage, recordLeadValidationCall } from "@/lib/actions/leads";
import { ValidateGst } from "@/components/leads/record/validate-gst";
import { HOLD_REASONS, type LeadStage } from "@/lib/lead-labels";

/**
 * The Sales Manager's verification call for a direct or third-party lead.
 *
 * One page: what was already collected (confirm it, or correct what the shop
 * said differently), the salesman, the opportunity, objections, readiness and
 * the result. Approving it makes the lead Qualified — there is no review step
 * after it.
 */

export type ShopRow = {
  /** A verification finding id, or null where the answer is shown and not checked. */
  id: string | null;
  label: string;
  value: string | null;
};

type Check = { choice: "" | "confirmed" | "corrected"; corrected: string; reason: string };

const RESULTS = ["Verified", "Verified With Corrections", "Follow-Up Required", "Verification Failed"] as const;
type ResultLabel = (typeof RESULTS)[number];

const OBJECTIONS: { label: string; id: string }[] = [
  { label: "Price", id: "price_issue" },
  { label: "Quality", id: "quality_issue" },
  { label: "Credit", id: "credit_concern" },
  { label: "Delivery / Service", id: "service_issue" },
  { label: "Competitor", id: "competitor_concern" },
];
const READINESS: { label: string; id: string }[] = [
  { label: "Ready for Trial", id: "ready_for_trial" },
  { label: "Ready for Commercial Discussion", id: "ready_for_commercial" },
  { label: "Ready for Order Discussion", id: "ready_for_order" },
];

type Mode = null | "return" | "hold" | "reject";

const input =
  "w-full rounded-[4px] border border-line bg-surface px-2.5 py-2 text-sm text-ink outline-none focus:border-brand";

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cx(
        "min-h-9 rounded-full border px-3.5 text-[13px] font-medium",
        on ? "border-brand bg-brand text-white" : "border-line bg-surface text-body hover:bg-canvas",
      )}
    >
      {children}
    </button>
  );
}

function Question({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 text-[13px] font-medium text-ink">{label}</div>
      <div className="flex flex-wrap gap-2">{children}</div>
    </div>
  );
}

export function ShopVerifyScreen({
  customerId,
  leadName,
  detail,
  backHref,
  rows,
  usingNow,
  gstin,
  gstVerified,
  canVerify,
  viewerId,
  fastTrack = false,
  failureReasons,
}: {
  /** The customer asked to order now. Shown to the manager; changes no rule. */
  fastTrack?: boolean;
  customerId: string;
  leadName: string;
  detail: string;
  backHref: string;
  rows: ShopRow[];
  /** The brand on the record. A verification cannot be saved without one. */
  usingNow: string | null;
  gstin: string | null;
  gstVerified: boolean;
  canVerify: boolean;
  viewerId: string;
  failureReasons: { code: string; label: string }[];
}) {
  const router = useRouter();
  const toast = useToast();

  const [checks, setChecks] = React.useState<Record<string, Check>>({});
  const [visited, setVisited] = React.useState("");
  const [explained, setExplained] = React.useState("");
  const [impression, setImpression] = React.useState("");
  const [interested, setInterested] = React.useState("");
  const [objections, setObjections] = React.useState<string[]>([]);
  const [ready, setReady] = React.useState<string[]>([]);
  const [result, setResult] = React.useState<ResultLabel | "">("");
  const [brand, setBrand] = React.useState("");
  const [mode, setMode] = React.useState<Mode>(null);
  const [note, setNote] = React.useState("");
  const [failure, setFailure] = React.useState("");
  const [holdReason, setHoldReason] = React.useState<string>(HOLD_REASONS[0].code);
  const [holdDate, setHoldDate] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const checkable = rows.filter((r) => r.id);
  const checkOf = (id: string): Check => checks[id] ?? { choice: "", corrected: "", reason: "" };
  const patch = (id: string, p: Partial<Check>) => setChecks((c) => ({ ...c, [id]: { ...checkOf(id), ...p } }));
  const confirmAll = () =>
    setChecks(Object.fromEntries(checkable.map((r) => [r.id as string, { choice: "confirmed", corrected: "", reason: "" }])));

  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  function answers(): Record<string, string> {
    const a: Record<string, string> = {};
    if (visited) a.visited = visited;
    if (explained) a.explained = explained;
    if (impression.trim()) a.impression = impression.trim();
    if (interested) a.genuine_interest = interested;
    if (objections.length) {
      for (const o of OBJECTIONS) a[o.id] = objections.includes(o.label) ? "Yes, a concern was raised" : "No concern";
    }
    for (const r of READINESS) if (ready.includes(r.label)) a[r.id] = "Yes";
    const corrected = checks.competitor?.choice === "corrected" ? checks.competitor.corrected.trim() : "";
    const now = corrected || brand.trim() || usingNow?.trim() || "";
    if (now) a.current_product = now;
    return a;
  }

  function corrections() {
    return checkable
      .filter((r) => checkOf(r.id as string).choice)
      .map((r) => {
        const c = checkOf(r.id as string);
        return {
          field: r.id as string,
          verdict: c.choice as "confirmed" | "corrected",
          original: r.value,
          corrected: c.choice === "corrected" ? c.corrected : null,
          reason: c.choice === "corrected" ? c.reason : null,
        };
      });
  }

  async function run(work: () => Promise<{ ok: boolean; error?: string; message?: string }>) {
    setBusy(true);
    setError(null);
    try {
      const r = await work();
      if (!r.ok) {
        setError(r.error ?? "That could not be saved.");
        return;
      }
      toast.push(r.message ?? "Saved.");
      router.push(backHref);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  function approve() {
    if (!visited || !explained) return setError("Say whether the salesman visited, and whether they explained Mahek properly.");
    if (interested !== "Yes") return setError("To approve, the customer has to be genuinely interested. Otherwise use Return, Hold or Reject.");
    if (result !== "Verified" && result !== "Verified With Corrections") return setError("To approve, the verification result has to be Verified or Verified With Corrections.");
    void run(() => recordLeadValidationCall(customerId, { outcome: "verified", answers: answers(), corrections: corrections() }));
  }

  function confirmMode() {
    if (!note.trim()) return setError(mode === "return" ? "Write what has to be corrected." : "Write the reason.");
    if (mode === "return") {
      return void run(() =>
        recordLeadValidationCall(customerId, { outcome: "follow_up", returnForCorrection: true, answers: answers(), corrections: corrections(), followUpNote: note.trim() }),
      );
    }
    if (mode === "reject") {
      if (!failure) return setError("Choose what the call found.");
      return void run(() =>
        recordLeadValidationCall(customerId, { outcome: "not_qualified", answers: answers(), followUpNote: note.trim(), failureReasonCode: failure }),
      );
    }
    if (!holdDate) return setError("Choose the day to come back to this lead.");
    return void run(() =>
      advanceLeadStage({
        customerId,
        to: "on_hold" as LeadStage,
        reasonCode: holdReason,
        note: note.trim(),
        hold: { reason: note.trim(), resumeDate: holdDate },
        nextAction: { action: "Look at this lead again", date: holdDate, ownerId: viewerId },
      }),
    );
  }

  const open = (m: Mode, r?: ResultLabel) => {
    setMode(m);
    setError(null);
    setNote("");
    if (r) setResult(r);
  };

  return (
    <div className="mx-auto max-w-[980px] space-y-4 px-5 py-6">
      <div>
        <Link href={backHref} className="text-[13px] text-muted no-underline hover:underline">
          ← {leadName}
        </Link>
        <h1 className="mt-1 text-xl font-semibold text-ink">Manager verification call</h1>
        <p className="text-[13px] text-muted">{detail}</p>
        {fastTrack ? (
          <p className="mt-2 inline-block rounded-[4px] bg-warn-soft px-2.5 py-1 text-[12px] font-medium text-warn-ink" data-testid="fast-order-badge">
            Fast order: the customer wants to order now. Verification and Accounts approval are still required.
          </p>
        ) : null}
      </div>

      <section className="rounded-[6px] border border-line bg-surface px-5 py-4">
        <h2 className="mb-2 text-[15px] font-semibold text-ink">Customer summary</h2>
        <div>
          {rows.map((r) => {
            const c = r.id ? checkOf(r.id) : null;
            return (
              <div key={r.label} className="border-t border-divider py-2.5">
                <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[220px_minmax(0,1fr)_auto]">
                  <span className="text-[13px] text-muted">{r.label}</span>
                  <span className="text-[13px] font-medium text-ink">{r.value ?? "—"}</span>
                  {r.id && c ? (
                    <span className="flex gap-1.5">
                      <Chip on={c.choice === "confirmed"} onClick={() => patch(r.id as string, { choice: c.choice === "confirmed" ? "" : "confirmed" })}>
                        Confirm
                      </Chip>
                      <Chip
                        on={c.choice === "corrected"}
                        onClick={() => {
                          patch(r.id as string, { choice: c.choice === "corrected" ? "" : "corrected" });
                          setResult("Verified With Corrections");
                        }}
                      >
                        Edit / Correct
                      </Chip>
                    </span>
                  ) : null}
                </div>
                {r.id && c?.choice === "corrected" ? (
                  <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input className={input} placeholder="What the customer said" value={c.corrected} onChange={(e) => patch(r.id as string, { corrected: e.target.value })} />
                    <input className={input} placeholder="Why is it different?" value={c.reason} onChange={(e) => patch(r.id as string, { reason: e.target.value })} />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
        <div className="mt-2">
          <Button size="sm" tone="default" onClick={confirmAll}>
            Confirm all
          </Button>
        </div>
      </section>

      {gstin ? (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-line bg-surface px-5 py-4">
          <div>
            <div className="text-[13px] font-medium text-ink">
              GST number: {gstin}
            </div>
            <div className="text-[12px] text-muted">
              {gstVerified ? "Checked." : "Not checked yet. Check it before you approve."}
            </div>
          </div>
          <ValidateGst customerId={customerId} name={leadName} gstin={gstin} verified={gstVerified} canValidate={canVerify} blockedReason="Only the lead's Sales Manager can check this." />
        </section>
      ) : null}

      <section className="space-y-5 rounded-[6px] border border-line bg-surface px-5 py-4">
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <Question label="Did the Salesman visit?">
            {["Yes", "No"].map((o) => (
              <Chip key={o} on={visited === o} onClick={() => setVisited(o)}>{o}</Chip>
            ))}
          </Question>
          <Question label="Did the Salesman explain Mahek properly?">
            {["Yes", "No"].map((o) => (
              <Chip key={o} on={explained === o} onClick={() => setExplained(o)}>{o}</Chip>
            ))}
          </Question>
        </div>
        <label className="block">
          <span className="mb-1.5 block text-[13px] font-medium text-ink">Customer&rsquo;s impression of the Salesman</span>
          <input className={input} placeholder="Optional" value={impression} onChange={(e) => setImpression(e.target.value)} />
        </label>
        {!usingNow?.trim() ? (
          <label className="block">
            <span className="mb-1.5 block text-[13px] font-medium text-ink">What is the customer using now?</span>
            <input className={input} placeholder="Brand or product" value={brand} onChange={(e) => setBrand(e.target.value)} />
          </label>
        ) : null}
        <Question label="Is the customer genuinely interested?">
          {["Yes", "No", "Follow-up Required"].map((o) => (
            <Chip key={o} on={interested === o} onClick={() => setInterested(o)}>{o}</Chip>
          ))}
        </Question>
        <Question label="Objections">
          {[...OBJECTIONS.map((o) => o.label), "None"].map((o) => (
            <Chip
              key={o}
              on={objections.includes(o)}
              onClick={() => setObjections(o === "None" ? (objections.includes("None") ? [] : ["None"]) : toggle(objections.filter((x) => x !== "None"), o))}
            >
              {o}
            </Chip>
          ))}
        </Question>
        <Question label="Readiness">
          {READINESS.map((r) => (
            <Chip key={r.id} on={ready.includes(r.label)} onClick={() => setReady(toggle(ready, r.label))}>{r.label}</Chip>
          ))}
        </Question>
        <Question label="Verification result">
          {RESULTS.map((r) => (
            <Chip key={r} on={result === r} onClick={() => setResult(r)}>{r}</Chip>
          ))}
        </Question>

        <div className="flex flex-wrap gap-2 border-t border-divider pt-4">
          <Button tone="primary" disabled={busy || !canVerify} title={canVerify ? undefined : "The verification call is the lead's Sales Manager's."} onClick={approve}>
            {busy && !mode ? "Saving…" : "Approve Qualification"}
          </Button>
          <Button tone="default" disabled={busy || !canVerify} onClick={() => open("return", "Follow-Up Required")}>Return for Correction</Button>
          <Button tone="default" disabled={busy || !canVerify} onClick={() => open("hold")}>Hold</Button>
          <Button tone="danger" disabled={busy || !canVerify} onClick={() => open("reject", "Verification Failed")}>Reject</Button>
        </div>

        {mode ? (
          <div className="space-y-3 rounded-[6px] border border-line bg-canvas px-4 py-3">
            {mode === "reject" ? (
              <label className="block">
                <span className="mb-1.5 block text-[13px] font-medium text-ink">What did the call find?</span>
                <select className={input} value={failure} onChange={(e) => setFailure(e.target.value)}>
                  <option value="">Choose…</option>
                  {failureReasons.map((r) => (
                    <option key={r.code} value={r.code}>{r.label}</option>
                  ))}
                </select>
              </label>
            ) : null}
            {mode === "hold" ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1.5 block text-[13px] font-medium text-ink">Why is it on hold?</span>
                  <select className={input} value={holdReason} onChange={(e) => setHoldReason(e.target.value)}>
                    {HOLD_REASONS.map((r) => (
                      <option key={r.code} value={r.code}>{r.label}</option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1.5 block text-[13px] font-medium text-ink">Come back to it on</span>
                  <input type="date" className={input} value={holdDate} onChange={(e) => setHoldDate(e.target.value)} />
                </label>
              </div>
            ) : null}
            <label className="block">
              <span className="mb-1.5 block text-[13px] font-medium text-ink">
                {mode === "return" ? "What should the employee correct?" : "Reason"}
              </span>
              <textarea rows={3} className={input} value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
            <div className="flex gap-2">
              <Button tone={mode === "reject" ? "danger" : "primary"} disabled={busy} onClick={confirmMode}>
                {busy ? "Saving…" : mode === "return" ? "Send back to employee" : mode === "hold" ? "Put on hold" : "Reject lead"}
              </Button>
              <Button tone="quiet" onClick={() => setMode(null)}>Cancel</Button>
            </div>
          </div>
        ) : null}

        {error ? <p className="text-[13px] text-danger" role="alert">{error}</p> : null}
      </section>
    </div>
  );
}

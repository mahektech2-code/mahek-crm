"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Card, Input, Textarea, cx } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { Banner, Button, Pill, ScreenHeader } from "@/components/console/parts";
import { mergeCustomerRecords } from "@/lib/actions/customer-merge";
import { mergeConfirmationFor, type MergePreview, type MergeSide } from "@/lib/customer-merge-types";
import { money } from "@/lib/format";

const COUNT_LABELS: Array<[string, string]> = [
  ["calls", "Calls"],
  ["visits", "Visits"],
  ["orders", "Orders"],
  ["bills", "Bills"],
  ["payments", "Payments"],
  ["receipts", "Receipts"],
  ["complaints", "Complaints"],
  ["timeline", "Timeline entries"],
  ["reminders", "Reminders"],
  ["tasks", "Tasks"],
  ["contacts", "Contacts"],
];

export function MergeScreen({
  adminOnly,
  preview,
  error,
  a,
  b,
}: {
  adminOnly: boolean;
  preview: MergePreview | null;
  error: string | null;
  a: string;
  b: string;
}) {
  const router = useRouter();
  const { push } = useToast();
  const [other, setOther] = React.useState(b);
  const [survivor, setSurvivor] = React.useState<"a" | "b" | null>(null);
  const [classification, setClassification] = React.useState<"direct" | "third_party" | null>(null);
  const [dead, setDead] = React.useState(false);
  const [reason, setReason] = React.useState("");
  const [typed, setTyped] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  if (adminOnly) {
    return (
      <div className="p-6">
        <ScreenHeader title="Merge customers" subtitle="Only an Admin can merge two customer records." />
        <Banner tone="warn" title="Admin only" body="Merging joins two customer records for good. Ask an Admin." />
      </div>
    );
  }

  const loser = preview && survivor ? (survivor === "a" ? preview.b : preview.a) : null;
  const winner = preview && survivor ? (survivor === "a" ? preview.a : preview.b) : null;
  const needed = loser ? mergeConfirmationFor(loser.code) : "";
  const ready =
    !!preview &&
    !!loser &&
    reason.trim().length >= 5 &&
    typed.trim() === needed &&
    (!preview.needsClassificationChoice || classification !== null) &&
    (!preview.needsDeadAcknowledgement || dead) &&
    !busy;

  async function submit() {
    if (!preview || !winner || !loser) return;
    setBusy(true);
    try {
      const r = await mergeCustomerRecords({
        survivorId: winner.id,
        loserId: loser.id,
        reason,
        confirmation: typed,
        classification: preview.needsClassificationChoice ? (classification ?? undefined) : undefined,
        acknowledgeDead: dead,
      });
      if (r.ok) {
        push(r.message ?? "Merged.");
        router.push(`/crm/customers/${r.data.survivorId}`);
      } else {
        push(r.error, "error");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="p-6">
      <ScreenHeader
        title="Merge customers"
        subtitle="Two records that are the same real customer. Nothing is merged because they look alike: look at both, choose the one that stays, say why, and type the confirmation."
      />

      <Card className="mb-4 p-4">
        <form method="get" className="flex flex-wrap items-end gap-3">
          <label className="min-w-[240px] flex-1">
            <span className="mb-1 block text-[11px] font-medium tracking-[0.04em] text-muted uppercase">First record (id or code)</span>
            <Input name="a" defaultValue={a} />
          </label>
          <label className="min-w-[240px] flex-1">
            <span className="mb-1 block text-[11px] font-medium tracking-[0.04em] text-muted uppercase">Second record (id or code)</span>
            <Input name="b" value={other} onChange={(e) => setOther(e.target.value)} placeholder="CUS-00123" />
          </label>
          <Button type="submit" tone="primary">
            Compare
          </Button>
        </form>
      </Card>

      {error ? <Banner tone="warn" title="Cannot compare these" body={error} /> : null}

      {preview ? (
        <>
          <div className="grid gap-3 md:grid-cols-2">
            <SideCard side={preview.a} chosen={survivor === "a"} onPick={() => setSurvivor("a")} other={preview.b} />
            <SideCard side={preview.b} chosen={survivor === "b"} onPick={() => setSurvivor("b")} other={preview.a} />
          </div>

          {preview.warnings.map((w) => (
            <div key={w} className="mt-3">
              <Banner tone="warn" title="Check this" body={w} />
            </div>
          ))}

          <Card className="mt-3 p-4">
            <h2 className="text-sm font-semibold text-ink">Where they disagree</h2>
            {preview.conflicts.length ? (
              <table className="mt-2 w-full text-[13px]">
                <thead>
                  <tr className="text-left text-muted">
                    <th className="py-1 pr-3 font-medium">What</th>
                    <th className="py-1 pr-3 font-medium">First</th>
                    <th className="py-1 font-medium">Second</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.conflicts.map((c) => (
                    <tr key={c.field} className="border-t border-divider">
                      <td className="py-1 pr-3 text-muted">{c.label}</td>
                      <td className="py-1 pr-3 text-ink">{c.a}</td>
                      <td className="py-1 text-ink">{c.b}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="mt-1 text-[13px] text-muted">The two agree on classification, status and who looks after them.</p>
            )}
            <p className="mt-3 text-[12px] text-muted">
              The surviving record keeps its own status, salesperson, telecaller, back office, Sales Manager and distributor. A shop has one distributor: where both have
              one, the survivor&rsquo;s stands and the other link stays on the hidden record. Every call, visit, order, bill, payment, complaint and timeline entry moves to
              the survivor; a row the survivor already has (a target for the same month, a focus entry) stays as it is and the other is kept on the hidden record.
            </p>
          </Card>

          <Card className="mt-3 p-4">
            <h2 className="text-sm font-semibold text-ink">Confirm</h2>
            {!survivor ? (
              <p className="mt-1 text-[13px] text-muted">Choose which record stays, above.</p>
            ) : (
              <div className="mt-2 space-y-3">
                <p className="text-[13px] text-body">
                  <strong className="font-medium text-ink">{winner!.name}</strong> ({winner!.code}) stays. <strong className="font-medium text-ink">{loser!.name}</strong> (
                  {loser!.code}) is kept, hidden, and its old id keeps opening the survivor.
                </p>

                {preview.needsClassificationChoice ? (
                  <fieldset>
                    <legend className="mb-1 text-[11px] font-medium tracking-[0.04em] text-muted uppercase">One is Direct, one is Third-party — which is the merged customer?</legend>
                    <div className="flex gap-4 text-[13px]">
                      {(["direct", "third_party"] as const).map((c) => (
                        <label key={c} className="flex items-center gap-1.5">
                          <input type="radio" name="cls" checked={classification === c} onChange={() => setClassification(c)} />
                          {c === "direct" ? "Direct customer" : "Third-party customer"}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                ) : null}

                {preview.needsDeadAcknowledgement ? (
                  <label className="flex items-start gap-2 text-[13px] text-danger">
                    <input type="checkbox" checked={dead} onChange={(e) => setDead(e.target.checked)} className="mt-0.5" />
                    One record is Dead. I understand this merges a permanently closed customer&rsquo;s history into the other record.
                  </label>
                ) : null}

                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium tracking-[0.04em] text-muted uppercase">Why are these the same customer?</span>
                  <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} placeholder="Same shop and same owner — the website form and the handset both raised it." />
                </label>

                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
                    Type <code className="font-mono">{needed}</code> to confirm
                  </span>
                  <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
                </label>

                <div className="flex items-center gap-3">
                  <Button tone="primary" disabled={!ready} onClick={submit} title={ready ? undefined : "Choose the survivor, give a reason and type the confirmation."}>
                    {busy ? "Merging…" : "Merge these records"}
                  </Button>
                  <Link href="/crm/leads/intake/duplicates" className="text-[13px] text-muted">
                    Back to duplicates
                  </Link>
                </div>
              </div>
            )}
          </Card>
        </>
      ) : null}
    </div>
  );
}

function SideCard({ side, other, chosen, onPick }: { side: MergeSide; other: MergeSide; chosen: boolean; onPick: () => void }) {
  void other;
  return (
    <Card className={cx("p-4", chosen ? "ring-2 ring-brand" : "")}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <Link href={`/crm/customers/${side.id}`} className="text-sm font-semibold text-ink no-underline hover:underline">
            {side.name}
          </Link>
          <div className="font-mono text-[12px] text-muted">{side.code}</div>
        </div>
        <div className="flex flex-wrap justify-end gap-1">
          <Pill tone={side.thirdParty ? "warn" : "success"}>{side.thirdParty ? "Third-party" : "Direct"}</Pill>
          <Pill tone="neutral">{side.kind === "lead" ? "Lead" : "Customer"}</Pill>
          <Pill tone={side.dead || side.status === "lost" ? "danger" : "neutral"}>{side.dead ? "Dead" : side.status}</Pill>
        </div>
      </div>
      <dl className="mt-3 grid grid-cols-[120px_1fr] gap-x-3 gap-y-1 text-[13px]">
        <dt className="text-muted">Phone</dt>
        <dd>{side.phone || "—"}</dd>
        <dt className="text-muted">GSTIN</dt>
        <dd className="font-mono text-[12px]">{side.gstin || "—"}</dd>
        <dt className="text-muted">Town</dt>
        <dd>{side.city || "—"}</dd>
        <dt className="text-muted">Salesperson</dt>
        <dd>{side.salesperson ?? "Unassigned"}</dd>
        <dt className="text-muted">Telecaller</dt>
        <dd>{side.telecaller ?? "—"}</dd>
        <dt className="text-muted">Back office</dt>
        <dd>{side.backOffice ?? "—"}</dd>
        <dt className="text-muted">Sales Manager</dt>
        <dd>{side.salesManager ?? "—"}</dd>
        <dt className="text-muted">Distributor</dt>
        <dd>{side.distributor ?? "—"}</dd>
        <dt className="text-muted">Raised</dt>
        <dd>{side.createdOn}</dd>
      </dl>
      <div className="mt-3 grid grid-cols-3 gap-2 text-[12px]">
        {COUNT_LABELS.map(([k, label]) => (
          <div key={k}>
            <div className="text-muted">{label}</div>
            <div className="tabular-nums font-medium text-ink">{side.counts[k] ?? 0}</div>
          </div>
        ))}
      </div>
      <dl className="mt-3 grid grid-cols-[120px_1fr] gap-x-3 gap-y-1 text-[13px]">
        <dt className="text-muted">Billed</dt>
        <dd className="tabular-nums">{money(side.totals.billedPaise)}</dd>
        <dt className="text-muted">Received</dt>
        <dd className="tabular-nums">{money(side.totals.paidPaise)}</dd>
        <dt className="text-muted">Outstanding</dt>
        <dd className="tabular-nums font-medium">{money(side.totals.outstandingPaise)}</dd>
        <dt className="text-muted">Order value</dt>
        <dd className="tabular-nums">{money(side.totals.orderValuePaise)}</dd>
      </dl>
      <div className="mt-3">
        <Button tone={chosen ? "primary" : "default"} onClick={onPick}>
          {chosen ? "This one stays" : "Keep this one"}
        </Button>
      </div>
    </Card>
  );
}

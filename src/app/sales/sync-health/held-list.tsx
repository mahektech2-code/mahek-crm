"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Modal } from "@/components/ui/overlays";
import { useToast } from "@/components/ui/toast";
import { applyHeldRecord, discardHeldRecord } from "@/lib/actions/sales";
import { stamp } from "@/lib/format";
import type { HeldRow } from "@/lib/services/mbos-held-service";
import { Button, Cell, EntityLink, HeadCell, Pill, Row, Table } from "@/components/console/parts";

/**
 * What the handsets sent that a rule would have refused — held here rather
 * than left on a phone. Apply sends it through the rules again once the cause
 * is corrected (a credit limit, an inactive product, a shop's details);
 * Discard lets it go and tells the salesman why.
 */
export function HeldList({ rows, canDecide }: { rows: HeldRow[]; canDecide: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = React.useState<string | null>(null);
  const [discarding, setDiscarding] = React.useState<HeldRow | null>(null);
  const [note, setNote] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);

  async function apply(r: HeldRow) {
    setBusy(r.id);
    try {
      const res = await applyHeldRecord(r.id);
      if (!res.ok) {
        toast.push(res.error, "error");
        return;
      }
      toast.push(
        res.data.applied > 1 ? `Applied, with ${res.data.applied - 1} that waited on it.` : "Applied — it is in the book now.",
      );
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  async function discard() {
    if (!discarding) return;
    setBusy(discarding.id);
    setError(null);
    try {
      const res = await discardHeldRecord(discarding.id, note);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setDiscarding(null);
      toast.push(res.data.discarded > 1 ? `Discarded, with ${res.data.discarded - 1} that waited on it.` : "Discarded. The salesman has been told.");
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  const why = canDecide ? undefined : "Only a manager of the Sales Dashboard can apply or discard a held record.";

  return (
    <>
      <Table
        minWidth={1180}
        head={
          <>
            <HeadCell width={170}>Salesman</HeadCell>
            <HeadCell width={110}>Record</HeadCell>
            <HeadCell width={200}>Shop</HeadCell>
            <HeadCell>Why it was held</HeadCell>
            <HeadCell width={150}>Held</HeadCell>
            <HeadCell width={190}> </HeadCell>
          </>
        }
      >
        {rows.map((r, i) => (
          <Row key={r.id} striped={i % 2 === 1}>
            <Cell truncate={170}>
              <EntityLink href={`/sales/people/${r.salesmanId}`}>{r.salesmanName}</EntityLink>
            </Cell>
            <Cell>
              <Pill tone={r.heldBehind ? "neutral" : "warn"}>{r.entityType.replace(/_/g, " ")}</Pill>
              {r.op === "update" ? <span className="ml-1 text-[12px] text-muted">edit</span> : null}
            </Cell>
            <Cell truncate={200}>
              {r.customerName ?? (r.summary || <span className="text-muted">—</span>)}
            </Cell>
            <Cell>
              <span className="text-[13px] text-ink">{r.message}</span>
              {r.summary && r.customerName ? (
                <span className="block text-[12px] text-muted">{r.summary}</span>
              ) : null}
            </Cell>
            <Cell>{stamp(r.heldAt)}</Cell>
            <Cell>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  tone="primary"
                  disabled={!canDecide || busy === r.id || Boolean(r.heldBehind)}
                  title={why ?? (r.heldBehind ? "It goes in when the record it waits on is applied." : "Run it through the rules again, now that the cause is corrected.")}
                  onClick={() => void apply(r)}
                >
                  {busy === r.id ? "Applying…" : "Apply"}
                </Button>
                <Button
                  size="sm"
                  tone="danger"
                  disabled={!canDecide || busy === r.id}
                  title={why}
                  onClick={() => {
                    setNote("");
                    setError(null);
                    setDiscarding(r);
                  }}
                >
                  Discard
                </Button>
              </div>
            </Cell>
          </Row>
        ))}
      </Table>

      <Modal open={Boolean(discarding)} onClose={() => setDiscarding(null)} title="Discard this record">
        <p className="mb-3 text-[13px] text-muted">
          It will not go into the book, nor will anything held behind it. {discarding?.salesmanName} is told
          what you write here.
        </p>
        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={3}
          placeholder="e.g. Duplicate of an order already booked by the office"
          className="w-full rounded-[4px] border border-line bg-surface px-2.5 py-2 text-sm text-ink outline-none focus:border-brand"
        />
        {error ? <p className="mt-2 text-[13px] text-danger">{error}</p> : null}
        <div className="mt-4 flex justify-end gap-2">
          <Button tone="quiet" onClick={() => setDiscarding(null)}>
            Cancel
          </Button>
          <Button
            tone="danger"
            disabled={busy !== null || note.trim().length < 3}
            title={note.trim().length < 3 ? "Say why — the salesman is told." : undefined}
            onClick={() => void discard()}
          >
            {busy ? "Discarding…" : "Discard"}
          </Button>
        </div>
      </Modal>
    </>
  );
}

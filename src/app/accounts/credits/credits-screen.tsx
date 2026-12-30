"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Drawer, DrawerHeader, Modal } from "@/components/ui/overlays";
import { Button, Field, Select, Textarea } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import {
  approveCreditNoteAction,
  creditNotePartyAction,
  linkCreditNotePartyAction,
  refuseCreditNoteAction,
  rejectCreditNoteAction,
} from "@/lib/actions/accounts";
import { money } from "@/lib/format";
import { Cell, HeadCell, Row, ScreenHeader, Table } from "../parts";
import { AddCreditNote, type CnStart } from "./add-cn";

/* ---------------------------------------------------------------------------
 * Accounts → Credit notes: what is waiting for approval, what was rejected,
 * and what a telecaller asked for that nobody has raised yet. The issued list
 * sits under it.
 * ------------------------------------------------------------------------- */

export type WaitingRow = {
  complaintId: string;
  customerId: string;
  customerName: string;
  status: string;
  reasonLabel: string;
  remarks: string | null;
  amount: number;
  raisedBy: string | null;
  raisedWhen: string;
  decidedBy: string | null;
  rejectReason: string | null;
  tallyStatus: string | null;
  tallyNumber: string | null;
  tallyError: string | null;
  lines: Array<{ billNo: string; product: string | null; mode: string; value: number; amountPaise: number; marginPaise: number }>;
};

export type RequestRow = {
  complaintId: string;
  customerId: string;
  customerName: string;
  billId: string | null;
  billNo: string | null;
  amount: number | null;
  categoryLabel: string;
  description: string;
  raisedBy: string | null;
  raisedWhen: string;
  photos: Array<{ id: string; filename: string }>;
};

function List({ title, note, empty, head, children, count }: { title: string; note: string; empty: string; head: React.ReactNode; children: React.ReactNode; count: number }) {
  return (
    <section className="mb-8">
      <h2 className="mb-1 text-base font-semibold text-ink">{title}</h2>
      <p className="mb-3 text-[13px] text-muted">{note}</p>
      {count === 0 ? (
        <p className="rounded-[6px] border border-dashed border-line px-4 py-6 text-center text-[13px] text-muted">{empty}</p>
      ) : (
        <div className="overflow-hidden rounded-[6px] border border-line bg-surface">
          <Table minWidth={900} head={head}>{children}</Table>
        </div>
      )}
    </section>
  );
}

const two = (top: React.ReactNode, under: React.ReactNode) => (
  <>
    <span className="block truncate text-sm text-ink">{top}</span>
    <span className="mt-px block truncate text-[13px] text-muted">{under}</span>
  </>
);

export function CreditsScreen({
  waiting,
  rejected,
  requests,
  canRaise,
  canApprove,
}: {
  waiting: WaitingRow[];
  rejected: WaitingRow[];
  requests: RequestRow[];
  canRaise: boolean;
  canApprove: boolean;
}) {
  const [adding, setAdding] = React.useState<(CnStart & { key: number }) | null>(null);
  const [review, setReview] = React.useState<string | null>(null);
  const [refusing, setRefusing] = React.useState<RequestRow | null>(null);
  const open = waiting.find((w) => w.complaintId === review) ?? null;
  const noRaise = canRaise ? undefined : "Raising a credit note needs the Accounts app";

  return (
    <div className="px-6 pt-6">
      <ScreenHeader
        title="Credit notes"
        subtitle="Accounts raise a credit note, an approver sends it to Tally, and only then does it come off the bill and the SKU's margin."
        actions={
          <Button variant="primary" disabled={!canRaise} title={noRaise} onClick={() => setAdding({ key: Date.now() })}>
            Add CN
          </Button>
        }
      />

      <List
        title="Waiting for approval"
        note="Nothing has moved on these yet."
        empty="Nothing is waiting."
        count={waiting.length}
        head={
          <>
            <HeadCell width={260}>Customer</HeadCell>
            <HeadCell>Raised</HeadCell>
            <HeadCell>Reason</HeadCell>
            <HeadCell>State</HeadCell>
            <HeadCell align="right">Amount</HeadCell>
            <HeadCell width={120} />
          </>
        }
      >
        {waiting.map((w, i) => (
          <Row key={w.complaintId} striped={i % 2 === 1}>
            <Cell truncate={260}>{two(w.customerName, w.remarks ?? "")}</Cell>
            <Cell truncate={180}>{two(w.raisedWhen, w.raisedBy ?? "—")}</Cell>
            <Cell truncate={220}>{w.reasonLabel}</Cell>
            <Cell truncate={220}>
              <span title={w.tallyError ?? undefined} className="block truncate text-sm text-body">
                {w.status === "approved" ? "Waiting for Tally" : "Waiting for approval"}
              </span>
            </Cell>
            <Cell align="right" className="font-medium text-ink">{money(w.amount)}</Cell>
            <Cell align="right">
              <Button size="sm" onClick={() => setReview(w.complaintId)}>Review</Button>
            </Cell>
          </Row>
        ))}
      </List>

      {requests.length ? (
        <List
          title="Requests from complaints"
          note="A telecaller or the field asked for these. Raise a CN to send it for approval."
          empty=""
          count={requests.length}
          head={
            <>
              <HeadCell width={300}>Customer</HeadCell>
              <HeadCell>Asked</HeadCell>
              <HeadCell>Complaint</HeadCell>
              <HeadCell align="right">Asked for</HeadCell>
              <HeadCell width={200} />
            </>
          }
        >
          {requests.map((r, i) => (
            <Row key={r.complaintId} striped={i % 2 === 1}>
              <Cell truncate={300}>
                {two(r.customerName, <span title={r.description}>{r.description}</span>)}
                {r.photos.map((p, n) => (
                  <a key={p.id} href={`/api/attachments/${p.id}`} target="_blank" rel="noreferrer" title={p.filename} className="mr-2 text-[13px] text-brand">
                    Photo {n + 1}
                  </a>
                ))}
              </Cell>
              <Cell truncate={180}>{two(r.raisedWhen, r.raisedBy ?? "—")}</Cell>
              <Cell truncate={200}>{two(r.categoryLabel, r.billNo ?? "no bill named")}</Cell>
              <Cell align="right">{r.amount === null ? "—" : money(r.amount)}</Cell>
              <Cell align="right">
                <span className="inline-flex gap-2">
                  <Button
                    size="sm"
                    disabled={!canRaise}
                    title={noRaise}
                    onClick={() => setAdding({ key: Date.now(), customerId: r.customerId, complaintId: r.complaintId, billId: r.billId, remarks: r.description })}
                  >
                    Raise CN
                  </Button>
                  <Button size="sm" disabled={!canApprove} title={canApprove ? undefined : "Refusing is the approver's"} onClick={() => setRefusing(r)}>
                    Refuse
                  </Button>
                </span>
              </Cell>
            </Row>
          ))}
        </List>
      ) : null}

      {rejected.length ? (
        <List
          title="Rejected"
          note="Raise it again with Add CN if it should still go."
          empty=""
          count={rejected.length}
          head={
            <>
              <HeadCell width={300}>Customer</HeadCell>
              <HeadCell>Raised</HeadCell>
              <HeadCell width={360}>Why it was rejected</HeadCell>
              <HeadCell align="right">Amount</HeadCell>
            </>
          }
        >
          {rejected.map((w, i) => (
            <Row key={w.complaintId} striped={i % 2 === 1}>
              <Cell truncate={300}>{two(w.customerName, w.reasonLabel)}</Cell>
              <Cell truncate={180}>{two(w.raisedWhen, w.raisedBy ?? "—")}</Cell>
              <Cell truncate={360}>{two(<span title={w.rejectReason ?? ""}>{w.rejectReason ?? "—"}</span>, w.decidedBy ?? "")}</Cell>
              <Cell align="right">{money(w.amount)}</Cell>
            </Row>
          ))}
        </List>
      ) : null}

      {adding ? <AddCreditNote key={adding.key} start={adding} onClose={() => setAdding(null)} /> : null}
      {open ? <Review key={open.complaintId} row={open} canApprove={canApprove} onClose={() => setReview(null)} /> : null}
      {refusing ? <Refuse key={refusing.complaintId} row={refusing} onClose={() => setRefusing(null)} /> : null}
    </div>
  );
}

function Review({ row, canApprove, onClose }: { row: WaitingRow; canApprove: boolean; onClose: () => void }) {
  const router = useRouter();
  const { push } = useToast();
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [party, setParty] = React.useState<{ ledger: string | null; suggestions: string[] } | null>(null);
  const [ledger, setLedger] = React.useState("");

  React.useEffect(() => {
    if (!canApprove) return;
    let off = false;
    void creditNotePartyAction(row.complaintId).then((r) => {
      if (!off && r.ok) setParty(r.data);
    });
    return () => {
      off = true;
    };
  }, [canApprove, row.complaintId]);

  async function act(run: () => Promise<{ ok: boolean; message?: string; error?: string }>, close: boolean) {
    setBusy(true);
    setProblem(null);
    const r = await run();
    setBusy(false);
    if (!r.ok) return setProblem(r.error ?? "That did not work.");
    push(r.message ?? "Done");
    router.refresh();
    if (close) onClose();
  }

  const why = canApprove ? (busy ? "Working" : undefined) : "Approving needs the Delete tick on Accounts → Credit notes";
  const sending = row.tallyStatus === "sending" || row.tallyStatus === "unknown" || row.tallyStatus === "created";

  return (
    <Drawer open onClose={onClose} width={760} label="Review credit note">
      <DrawerHeader onClose={onClose}>
        <h2 className="text-lg font-semibold text-ink">{row.customerName}</h2>
        <p className="text-[13px] text-muted">
          {row.reasonLabel} · raised by {row.raisedBy ?? "—"}, {row.raisedWhen}
        </p>
      </DrawerHeader>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {problem ? <p className="rounded-control border border-danger-soft bg-danger-soft px-3 py-2 text-sm text-danger">{problem}</p> : null}
        {row.tallyError ? <p className="rounded-control border border-warn-line bg-warn-soft px-3 py-2 text-sm text-body">Waiting for Tally: {row.tallyError}</p> : null}
        {row.remarks ? <p className="text-sm text-body">{row.remarks}</p> : null}
        <table className="w-full text-sm">
          <thead className="text-left text-[11px] tracking-[0.04em] text-muted uppercase">
            <tr>
              <th className="py-1">Bill</th>
              <th>SKU</th>
              <th className="text-right">CN amount</th>
              <th className="text-right">Margin</th>
            </tr>
          </thead>
          <tbody>
            {row.lines.map((l, i) => (
              <tr key={i} className="border-t border-line">
                <td className="py-1.5">{l.billNo}</td>
                <td>{l.product ?? "Whole bill"}</td>
                <td className="text-right tabular-nums">{money(l.amountPaise)}</td>
                <td className="text-right tabular-nums text-muted">−{money(l.marginPaise)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-base font-semibold text-ink">Total {money(row.amount)}</p>

        {canApprove && party && !party.ledger ? (
          <Field label="Tally party ledger" hint="This customer is not linked to a Tally ledger yet. Choose it once." hintShown>
            <div className="flex gap-2">
              <Select value={ledger} onChange={(e) => setLedger(e.target.value)} className="min-w-0 flex-1">
                <option value="">{party.suggestions.length ? "Choose…" : "No likely ledger in the last Tally read"}</option>
                {party.suggestions.map((s) => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </Select>
              <Button
                disabled={!ledger || busy}
                title={ledger ? undefined : "Choose a ledger first"}
                onClick={() =>
                  void act(async () => {
                    const r = await linkCreditNotePartyAction(row.customerId, ledger);
                    if (r.ok) setParty({ ledger, suggestions: [] });
                    return r;
                  }, false)
                }
              >
                Link
              </Button>
            </div>
          </Field>
        ) : null}

        {canApprove && !sending ? (
          <Field label="Why it is rejected (to reject)">
            <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        ) : null}
      </div>
      <div className="flex flex-none justify-end gap-2 border-t border-line px-5 py-3">
        <Button
          variant="danger"
          disabled={!canApprove || busy || sending || !reason.trim()}
          title={why ?? (sending ? "It may already be in Tally" : reason.trim() ? undefined : "Say why first")}
          onClick={() => void act(() => rejectCreditNoteAction(row.complaintId, reason), true)}
        >
          Reject
        </Button>
        <Button
          variant="primary"
          disabled={!canApprove || busy}
          title={why}
          onClick={() =>
            void act(async () => {
              const r = await approveCreditNoteAction(row.complaintId);
              return r;
            }, true)
          }
        >
          {busy ? "Working…" : row.status === "approved" ? "Send to Tally" : "Approve and create in Tally"}
        </Button>
      </div>
    </Drawer>
  );
}

function Refuse({ row, onClose }: { row: RequestRow; onClose: () => void }) {
  const router = useRouter();
  const { push } = useToast();
  const [reason, setReason] = React.useState("");
  return (
    <Modal
      open
      onClose={onClose}
      title={`Refuse the request from ${row.customerName}`}
      footer={
        <>
          <Button onClick={onClose}>Back</Button>
          <Button
            variant="danger"
            disabled={!reason.trim()}
            title={reason.trim() ? undefined : "Say why first"}
            onClick={async () => {
              const r = await refuseCreditNoteAction(row.complaintId, reason);
              push(r.ok ? (r.message ?? "Request refused") : r.error);
              if (r.ok) {
                router.refresh();
                onClose();
              }
            }}
          >
            Refuse
          </Button>
        </>
      }
    >
      <Field label="Why it is refused" hint="The telecaller has to explain this to the customer.">
        <Textarea autoFocus rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
    </Modal>
  );
}

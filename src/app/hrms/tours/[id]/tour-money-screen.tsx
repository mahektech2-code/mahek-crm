"use client";

import * as React from "react";
import {
  Badge,
  Button,
  Callout,
  Card,
  CardHeader,
  controlClass,
  EmptyState,
  Field,
  Input,
  PaiseInput,
  Select,
  Textarea,
} from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import {
  approveTourClaimAction,
  decideTourAdvanceAction,
  decideTourClaimAction,
  setTourNightAction,
  setTourTimesAction,
} from "@/lib/actions/hrms-tours";
import { addDays, type BusinessDate } from "@/lib/business-date";
import { NIGHT_HALT_LABELS, NIGHT_HALT_TYPES, type NightHaltType } from "@/lib/engines/tour-settlement";
import type { ExpenseLineRow } from "@/lib/services/expense-claims-service";
import type { TourAdvanceRow, TourHead, TourMoneyRow, TourPaymentRow } from "@/lib/services/tour-money-service";

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;

const KIND: Record<string, string> = {
  food: "Food allowance",
  lodging: "Hotel",
  fresh_up: "Fresh-up / day use",
  travel: "Travel",
  local_transport: "Local transport",
};
const kindName = (k: string) => KIND[k] ?? k.replace(/_/g, " ");

type Night = { night: string; type: NightHaltType; hotelName: string | null; city: string | null; exceptionReason: string | null };

export function TourMoneyScreen({
  tour,
  money,
  lines,
  advances,
  payments,
  nights,
}: {
  tour: TourHead;
  money: TourMoneyRow | null;
  lines: ExpenseLineRow[];
  advances: TourAdvanceRow[];
  payments: TourPaymentRow[];
  nights: Night[];
}) {
  const toast = useToast();
  const [claim, setClaim] = React.useState<ExpenseLineRow | null>(null);
  const [advance, setAdvance] = React.useState<TourAdvanceRow | null>(null);
  const [busy, setBusy] = React.useState(false);

  const nightDates: string[] = [];
  for (let n = tour.from; n < tour.to && nightDates.length < 31; n = addDays(n as BusinessDate, 1)) nightDates.push(n);

  const total = money?.expensePaise ?? 0;
  const paid = money?.paidPaise ?? 0;

  return (
    <div className="flex flex-col gap-4">
      {!tour.underRules ? (
        <Callout tone="neutral">
          This tour is not under the tour expense rules, so its expenses are paid with the month as before.
        </Callout>
      ) : null}
      {money?.changedAfterApproval ? (
        <Callout tone="warn">
          The total changed after you approved it: {rupees(money.claimApprovedPaise ?? 0)} then, {rupees(total)} now.
          Approve again once you have checked it.
        </Callout>
      ) : null}

      <div className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
        <Figure label="Approved expense" value={rupees(total)} />
        <Figure label="Food" value={rupees(money?.foodPaise ?? 0)} />
        <Figure label="Hotel" value={rupees(money?.hotelPaise ?? 0)} />
        <Figure label="Fresh-up" value={rupees(money?.freshUpPaise ?? 0)} />
        <Figure label="Travel" value={rupees(money?.travelPaise ?? 0)} />
        <Figure label="Paid on this tour" value={rupees(paid)} />
        <Figure label="Waiting for you" value={rupees(money?.pendingPaise ?? 0)} />
      </div>

      {!tour.cancelled ? <Times key={`${tour.startedAt}-${tour.endedAt}`} tour={tour} /> : null}

      {nightDates.length ? (
        <Card>
          <CardHeader title="Night halts" />
          <div className="flex flex-col gap-2 px-4 py-3">
            {nightDates.map((date) => {
              const row = nights.find((n) => n.night === date) ?? null;
              return <NightRow key={`${date}-${row?.type}-${row?.exceptionReason}`} tourId={tour.id} date={date} row={row} />;
            })}
          </div>
        </Card>
      ) : null}

      <Card className="overflow-x-auto">
        <CardHeader title="Expenses" />
        {lines.length === 0 ? (
          <EmptyState title="Nothing yet" body="Food is worked out from the tour's times; bills appear as he logs them." />
        ) : (
          <table className="w-full min-w-[720px] text-[13px]">
            <tbody>
              {lines.map((l) => (
                <tr key={l.id} className="border-t border-line align-top">
                  <td className="px-3 py-2 whitespace-nowrap">{l.day}</td>
                  <td className="px-3 py-2">
                    <div className="font-semibold text-ink">{kindName(l.kind)}</div>
                    {l.remarks ? <div className="text-muted">{l.remarks}</div> : null}
                    {l.files.map((f) => (
                      <a key={f.id} className="mr-2 font-semibold text-brand" href={`/api/attachments/${f.id}`} target="_blank" rel="noreferrer">
                        {f.filename}
                      </a>
                    ))}
                  </td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    {rupees(l.claimedPaise)}
                    {!l.allowance && l.eligiblePaise !== null && l.eligiblePaise < l.claimedPaise ? (
                      <div className="text-muted">cap allows {rupees(l.eligiblePaise)}</div>
                    ) : null}
                  </td>
                  <td className="px-3 py-2">
                    <Badge tone={l.state === "rejected" ? "danger" : l.state === "pending" ? "warn" : "success"}>
                      {l.state === "partially_approved" ? `approved ${rupees(l.approvedAmountPaise ?? 0)}` : l.state}
                    </Badge>
                    {l.decisionNote ? <div className="mt-1 text-muted">{l.decisionNote}</div> : null}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {!l.allowance ? (
                      <Button size="sm" onClick={() => setClaim(l)}>
                        {l.state === "pending" ? "Decide" : "Change"}
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card>
        <CardHeader title="Advances and payments" />
        <div className="flex flex-col gap-2 px-4 py-3 text-sm">
          {advances.length === 0 && payments.length === 0 ? <div className="text-muted">No advance asked and nothing paid.</div> : null}
          {advances.map((a) => (
            <div key={a.id} className="flex flex-wrap items-center gap-2">
              <span>
                Advance of {rupees(a.requestedPaise)} asked on {a.requestedAt}
                {a.reason ? ` — ${a.reason}` : ""}
              </span>
              <Badge tone={a.status === "rejected" ? "danger" : a.status === "requested" ? "warn" : "success"}>
                {a.status === "approved" ? `approved ${rupees(a.approvedPaise ?? 0)}, paid ${rupees(a.paidPaise)}` : a.status}
              </Badge>
              {a.status === "requested" ? (
                <Button size="sm" onClick={() => setAdvance(a)}>
                  Decide
                </Button>
              ) : null}
            </div>
          ))}
          {payments.map((p) => (
            <div key={p.id} className={p.voided ? "text-muted line-through" : ""}>
              {p.paidOn}: {rupees(p.amountPaise)} {p.kind} by {p.mode === "gpay" ? "GPay" : "bank transfer"}, ref {p.reference}
            </div>
          ))}
        </div>
      </Card>

      <div>
        <Button
          variant="primary"
          disabled={busy || !tour.endedAt || tour.cancelled || !!money?.pendingCount}
          title={!tour.endedAt ? "Set when the tour ended first" : money?.pendingCount ? "Decide the waiting claims first" : undefined}
          onClick={async () => {
            setBusy(true);
            await toast.run(approveTourClaimAction(tour.id));
            setBusy(false);
          }}
        >
          {money?.claimApproved ? "Approve the claim again" : "Approve the whole claim"}
        </Button>
        {money?.claimApproved && !money.changedAfterApproval ? (
          <span className="ml-3 text-sm text-muted">Approved at {rupees(money.claimApprovedPaise ?? 0)}.</span>
        ) : null}
      </div>

      {claim ? <ClaimDialog key={claim.id} line={claim} onClose={() => setClaim(null)} /> : null}
      {advance ? <AdvanceDialog key={advance.id} advance={advance} onClose={() => setAdvance(null)} /> : null}
    </div>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-muted">{label}</div>
      <div className="text-lg font-semibold text-ink">{value}</div>
    </div>
  );
}

function Times({ tour }: { tour: TourHead }) {
  const toast = useToast();
  const [startedAt, setStartedAt] = React.useState(tour.startedAt ?? "");
  const [endedAt, setEndedAt] = React.useState(tour.endedAt ?? "");
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  return (
    <Card>
      <CardHeader title="Start and end of the tour" />
      <div className="flex flex-wrap items-end gap-3 px-4 py-3">
        <Field label="Started">
          <Input type="datetime-local" value={startedAt} onChange={(e) => setStartedAt(e.target.value)} />
        </Field>
        <Field label="Came back" optional>
          <Input type="datetime-local" value={endedAt} onChange={(e) => setEndedAt(e.target.value)} />
        </Field>
        <Field label="Why">
          <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
        </Field>
        <Button
          disabled={busy || !startedAt || !reason.trim()}
          onClick={async () => {
            setBusy(true);
            await toast.run(setTourTimesAction({ tourId: tour.id, startedAt, endedAt: endedAt || null, reason }));
            setBusy(false);
          }}
        >
          Save times
        </Button>
      </div>
    </Card>
  );
}

function NightRow({ tourId, date, row }: { tourId: string; date: string; row: Night | null }) {
  const toast = useToast();
  const [type, setType] = React.useState<string>(row?.type ?? "");
  const [exceptionReason, setExceptionReason] = React.useState(row?.exceptionReason ?? "");
  const [busy, setBusy] = React.useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="w-28">{date}</span>
      <Select aria-label={`Night of ${date}`} value={type} onChange={(e) => setType(e.target.value)}>
        <option value="">Not said</option>
        {NIGHT_HALT_TYPES.map((t) => (
          <option key={t} value={t}>
            {NIGHT_HALT_LABELS[t]}
          </option>
        ))}
      </Select>
      {type === "other" ? (
        <Input
          aria-label="Reason to allow a hotel"
          placeholder="Why a hotel may be paid"
          value={exceptionReason}
          onChange={(e) => setExceptionReason(e.target.value)}
        />
      ) : null}
      <Button
        size="sm"
        disabled={busy || !type}
        onClick={async () => {
          setBusy(true);
          await toast.run(
            setTourNightAction({ tourId, night: date, type, hotelName: row?.hotelName, city: row?.city, exceptionReason }),
          );
          setBusy(false);
        }}
      >
        Save
      </Button>
      {row?.hotelName ? <span className="text-muted">{row.hotelName}{row.city ? `, ${row.city}` : ""}</span> : null}
    </div>
  );
}

function ClaimDialog({ line, onClose }: { line: ExpenseLineRow; onClose: () => void }) {
  const toast = useToast();
  const [amount, setAmount] = React.useState<number | null>(line.claimedPaise);
  const [note, setNote] = React.useState("");
  const [exceptionReason, setException] = React.useState("");
  const [needsException, setNeeds] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  async function send(decision: "approved" | "partially_approved" | "rejected") {
    setBusy(true);
    const r = await decideTourClaimAction({
      expenseId: line.id,
      decision,
      approvedAmountPaise: decision === "partially_approved" ? amount : undefined,
      note: note || undefined,
      exceptionReason: exceptionReason || undefined,
    });
    setBusy(false);
    if (r.ok) {
      toast.push(r.message ?? "Saved.");
      onClose();
      return;
    }
    if (r.fieldErrors?.some((f) => f.field === "exceptionReason")) setNeeds(r.error);
    else toast.push(r.error, "error");
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={`${kindName(line.kind)} on ${line.day} — ${rupees(line.claimedPaise)}`}
      footer={
        <>
          <Button variant="danger" disabled={busy || !note.trim()} title={note.trim() ? undefined : "Say why first"} onClick={() => send("rejected")}>
            Reject
          </Button>
          <Button
            disabled={busy || !note.trim() || !amount || amount >= line.claimedPaise}
            title="Less than he claimed, with why"
            onClick={() => send("partially_approved")}
          >
            Approve part
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => send("approved")}>
            Approve
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {line.kind === "lodging" || line.kind === "fresh_up" ? (
          <div className="text-sm text-muted">
            Paid at the actual amount up to the cap{line.eligiblePaise !== null ? ` — ${rupees(line.eligiblePaise)}` : ""}.
          </div>
        ) : null}
        <Field label="Amount allowed, for a part approval">
          <PaiseInput paise={amount} onPaise={setAmount} className={controlClass({ className: "h-8.5" })} />
        </Field>
        <Field label="Note">
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
        </Field>
        {needsException ? (
          <Field label="Reason for the exception" error={needsException}>
            <Textarea value={exceptionReason} onChange={(e) => setException(e.target.value)} maxLength={500} />
          </Field>
        ) : null}
      </div>
    </Modal>
  );
}

function AdvanceDialog({ advance, onClose }: { advance: TourAdvanceRow; onClose: () => void }) {
  const toast = useToast();
  const [amount, setAmount] = React.useState<number | null>(advance.requestedPaise);
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  async function send(approve: boolean) {
    setBusy(true);
    const r = await toast.run(
      decideTourAdvanceAction({ advanceId: advance.id, approve, amountPaise: approve ? (amount ?? undefined) : undefined, note: note || undefined }),
    );
    setBusy(false);
    if (r.ok) onClose();
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={`Advance of ${rupees(advance.requestedPaise)}`}
      footer={
        <>
          <Button variant="danger" disabled={busy || !note.trim()} title={note.trim() ? undefined : "Say why first"} onClick={() => send(false)}>
            Refuse
          </Button>
          <Button variant="primary" disabled={busy || !amount} onClick={() => send(true)}>
            Approve
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label="Amount approved">
          <PaiseInput paise={amount} onPaise={setAmount} className={controlClass({ className: "h-8.5" })} />
        </Field>
        <Field label="Note">
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
        </Field>
      </div>
    </Modal>
  );
}

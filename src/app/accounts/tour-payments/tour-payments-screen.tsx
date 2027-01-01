"use client";

import * as React from "react";
import {
  Button,
  Card,
  CardHeader,
  controlClass,
  EmptyState,
  Field,
  Input,
  PaiseInput,
  Select,
} from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { recordTourPaymentAction, voidTourPaymentAction } from "@/lib/actions/tour-payments";
import type {
  SalesmanTourLedger,
  TourAdvanceRow,
  TourMonthRow,
  TourPaymentRow,
} from "@/lib/services/tour-money-service";

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;
const monthLabel = new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });

type Due = {
  kind: "advance" | "settlement";
  tourId: string;
  advanceId: string | null;
  userName: string;
  what: string;
  duePaise: number;
};

export function TourPaymentsScreen({
  ledgers,
  advances,
  payments,
  months,
  canPay,
  today,
}: {
  ledgers: SalesmanTourLedger[];
  advances: TourAdvanceRow[];
  payments: TourPaymentRow[];
  months: TourMonthRow[];
  canPay: boolean;
  today: string;
}) {
  const toast = useToast();
  const [paying, setPaying] = React.useState<Due | null>(null);
  const [voiding, setVoiding] = React.useState<TourPaymentRow | null>(null);

  const tours = ledgers.flatMap((l) => l.tours);
  const tourLabel = (id: string) => {
    const t = tours.find((x) => x.tourId === id);
    return t ? `${t.cities.join(", ")} (${t.from} to ${t.to})` : "tour";
  };

  const dues: Due[] = [
    ...advances
      .filter((a) => a.status === "approved" && (a.approvedPaise ?? 0) > a.paidPaise)
      .map((a) => ({
        kind: "advance" as const,
        tourId: a.tourId,
        advanceId: a.id,
        userName: ledgers.find((l) => l.userId === a.userId)?.userName ?? "",
        what: tourLabel(a.tourId),
        duePaise: (a.approvedPaise ?? 0) - a.paidPaise,
      })),
    ...ledgers.flatMap((l) =>
      l.settlement
        .filter((s) => s.duePaise > 0)
        .map((s) => ({
          kind: "settlement" as const,
          tourId: s.tourId,
          advanceId: null,
          userName: l.userName,
          what: tourLabel(s.tourId),
          duePaise: s.duePaise,
        })),
    ),
  ];

  const sum = (f: (l: SalesmanTourLedger) => number) => ledgers.reduce((n, l) => n + f(l), 0);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
        <Figure label="To pay now" value={rupees(dues.reduce((n, d) => n + d.duePaise, 0))} />
        <Figure label="Advances held by salesmen" value={rupees(sum((l) => l.balance.outstandingAdvancePaise))} />
        <Figure label="Claims waiting for HR" value={rupees(tours.reduce((n, t) => n + t.pendingPaise, 0))} />
        <Figure label="Advance requests waiting for HR" value={String(tours.reduce((n, t) => n + t.advanceRequestedCount, 0))} />
      </div>

      <Card className="overflow-x-auto">
        <CardHeader title="To pay" />
        {dues.length === 0 ? (
          <EmptyState title="Nothing to pay" body="Approved advances and settlements appear here." />
        ) : (
          <table className="w-full min-w-[640px] text-[13px]">
            <tbody>
              {dues.map((d) => (
                <tr key={`${d.kind}-${d.advanceId ?? d.tourId}`} className="border-t border-line">
                  <td className="px-3 py-2 font-semibold text-ink">{d.userName}</td>
                  <td className="px-3 py-2">
                    {d.kind === "advance" ? "Advance" : "Settlement"} — {d.what}
                  </td>
                  <td className="px-3 py-2 text-right font-semibold">{rupees(d.duePaise)}</td>
                  <td className="px-3 py-2 text-right">
                    <Button size="sm" disabled={!canPay} title={canPay ? undefined : "Only an Accounts manager pays"} onClick={() => setPaying(d)}>
                      Record payment
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card className="overflow-x-auto">
        <CardHeader title="Salesman ledger" />
        {ledgers.length === 0 ? (
          <EmptyState title="No tour money yet" body="A salesman appears once a tour of theirs has an expense, an advance or a payment." />
        ) : (
          <div className="flex flex-col">
            {ledgers.map((l) => (
              <details key={l.userId} className="border-t border-line px-4 py-2 text-[13px]">
                <summary className="cursor-pointer">
                  <span className="font-semibold text-ink">{l.userName}</span>
                  <span className="ml-3 text-muted">
                    to pay {rupees(l.balance.payablePaise)} · carried forward {rupees(l.balance.carryForwardPaise)} · open advances{" "}
                    {rupees(l.balance.openAdvancePaise)}
                  </span>
                </summary>
                <table className="mt-2 w-full">
                  <thead>
                    <tr className="text-left text-muted">
                      {["Tour", "Food", "Hotel", "Fresh-up", "Travel", "Other", "Total", "Paid"].map((h) => (
                        <th key={h} className="py-1 pr-3 font-medium">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {l.tours.map((t) => (
                      <tr key={t.tourId} className="border-t border-divider">
                        <td className="py-1 pr-3">
                          {tourLabel(t.tourId)}
                          {!t.claimApproved ? <span className="text-muted"> — waiting for HR</span> : null}
                          {t.changedAfterApproval ? <span className="text-warn"> — changed after HR approved</span> : null}
                        </td>
                        {[t.foodPaise, t.hotelPaise, t.freshUpPaise, t.travelPaise, t.otherPaise, t.expensePaise, t.paidPaise].map((v, i) => (
                          <td key={i} className="py-1 pr-3">
                            {rupees(v)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="mt-2 flex flex-col gap-1">
                  {payments
                    .filter((p) => p.userId === l.userId)
                    .map((p) => (
                      <div key={p.id} className="flex flex-wrap items-center gap-2">
                        <span className={p.voided ? "text-muted line-through" : ""}>
                          {p.paidOn}: {rupees(p.amountPaise)} {p.kind} by {p.mode === "gpay" ? "GPay" : "bank transfer"}, ref {p.reference}
                          {p.recordedByName ? `, by ${p.recordedByName}` : ""}
                        </span>
                        {p.voided ? (
                          <span className="text-muted">{p.voidReason}</span>
                        ) : canPay ? (
                          <Button size="sm" variant="danger" onClick={() => setVoiding(p)}>
                            Cancel
                          </Button>
                        ) : null}
                      </div>
                    ))}
                </div>
              </details>
            ))}
          </div>
        )}
      </Card>

      <Card className="overflow-x-auto">
        <CardHeader title="Tour expense by month" />
        <table className="w-full min-w-[640px] text-[13px]">
          <thead>
            <tr className="text-left text-muted">
              {["Month", "Food", "Hotel", "Fresh-up", "Travel", "Other", "Total"].map((h) => (
                <th key={h} className="px-3 py-2 font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {months.map((m) => (
              <tr key={m.month} className="border-t border-line">
                <td className="px-3 py-2">{monthLabel.format(new Date(`${m.month}-01T00:00:00Z`))}</td>
                {[m.foodPaise, m.hotelPaise, m.freshUpPaise, m.travelPaise, m.otherPaise, m.totalPaise].map((v, i) => (
                  <td key={i} className="px-3 py-2">
                    {rupees(v)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      {paying ? <PayDialog key={`${paying.kind}-${paying.advanceId ?? paying.tourId}`} due={paying} today={today} onClose={() => setPaying(null)} /> : null}
      {voiding ? (
        <VoidDialog
          key={voiding.id}
          payment={voiding}
          onClose={() => setVoiding(null)}
          onVoid={async (reason) => {
            const r = await toast.run(voidTourPaymentAction(voiding.id, reason));
            if (r.ok) setVoiding(null);
          }}
        />
      ) : null}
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

function PayDialog({ due, today, onClose }: { due: Due; today: string; onClose: () => void }) {
  const toast = useToast();
  const [amount, setAmount] = React.useState<number | null>(due.duePaise);
  const [paidOn, setPaidOn] = React.useState(today);
  const [mode, setMode] = React.useState<"gpay" | "bank">("gpay");
  const [reference, setReference] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  return (
    <Modal
      open
      onClose={onClose}
      title={`${due.kind === "advance" ? "Advance" : "Settlement"} to ${due.userName}`}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button
            variant="primary"
            disabled={busy || !amount || !reference.trim()}
            title={reference.trim() ? undefined : "Enter the reference"}
            onClick={async () => {
              setBusy(true);
              const r = await toast.run(
                recordTourPaymentAction({
                  tourId: due.tourId,
                  kind: due.kind,
                  advanceId: due.advanceId,
                  amountPaise: amount,
                  paidOn,
                  mode,
                  reference,
                }),
              );
              setBusy(false);
              if (r.ok) onClose();
            }}
          >
            Record payment
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="text-sm text-muted">
          {due.what}. {rupees(due.duePaise)} is due.
        </div>
        <Field label="Amount">
          <PaiseInput paise={amount} onPaise={setAmount} className={controlClass({ className: "h-8.5" })} />
        </Field>
        <Field label="Paid on">
          <Input type="date" max={today} value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
        </Field>
        <Field label="Paid by">
          <Select value={mode} onChange={(e) => setMode(e.target.value as "gpay" | "bank")}>
            <option value="gpay">GPay</option>
            <option value="bank">Bank transfer</option>
          </Select>
        </Field>
        <Field label="UPI or bank reference">
          <Input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={80} />
        </Field>
      </div>
    </Modal>
  );
}

function VoidDialog({
  payment,
  onClose,
  onVoid,
}: {
  payment: TourPaymentRow;
  onClose: () => void;
  onVoid: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = React.useState("");
  return (
    <Modal
      open
      onClose={onClose}
      title={`Cancel the payment of ${rupees(payment.amountPaise)}`}
      footer={
        <>
          <Button onClick={onClose}>Keep it</Button>
          <Button variant="danger" disabled={!reason.trim()} title={reason.trim() ? undefined : "Say why"} onClick={() => onVoid(reason)}>
            Cancel payment
          </Button>
        </>
      }
    >
      <Field label="Why">
        <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      </Field>
    </Modal>
  );
}

"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  decideCustomerStatusRequest,
  requestCustomerStatus,
  withdrawCustomerLostDeadRequest,
} from "@/lib/actions/customer-status-requests";
import { Badge, Card, CardHeader, EmptyState, Td, Th, Tr } from "@/components/ui/primitives";
import { StatusRequestDialog } from "@/components/crm/status-request-dialog";
import { useToast } from "@/components/ui/toast";
import { longDate, money } from "@/lib/format";

export type LostDeadRow = {
  id: string;
  customerId: string;
  customerName: string;
  kind: "lost" | "reactivate_lost" | "dead";
  reason: string;
  remarks: string | null;
  askedBy: string | null;
  askedById: string | null;
  askedOn: string | null;
  assignedTo: string | null;
  customerStatus: string;
  outstanding: number;
  lastOrderDate: string | null;
  canDecide: boolean;
};

export type LostReviewItem = {
  customerId: string;
  customerName: string;
  assignedTo: string | null;
  lastOrderDate: string;
  daysSinceOrder: number;
  cycleDays: number | null;
  cyclesSinceOrder: number | null;
  outstanding: number;
  status: string;
};

const KIND: Record<LostDeadRow["kind"], { label: string; tone: "danger" | "success" | "warn" }> = {
  lost: { label: "Mark Lost", tone: "warn" },
  reactivate_lost: { label: "Bring back from Lost", tone: "success" },
  dead: { label: "Mark Dead (permanent)", tone: "danger" },
};

type Pending = { row: LostDeadRow; approve: boolean } | { review: LostReviewItem } | null;

/**
 * Lost / Dead requests and the Lost Review alert, on the same screen as the
 * deactivation requests. Nothing here changes a status until a request is
 * approved by the person the rules name; the Lost Review list changes nothing.
 */
export function LostDeadSection({
  rows,
  review,
  userId,
}: {
  rows: LostDeadRow[];
  review: LostReviewItem[];
  userId: string;
}) {
  const router = useRouter();
  const { push } = useToast();
  const [pending, setPending] = React.useState<Pending>(null);

  const done = (msg?: string) => {
    if (msg) push(msg);
    router.refresh();
  };

  return (
    <>
      <Card className="mt-6 overflow-auto">
        <CardHeader
          title="Lost and Dead requests"
          hint="Lost: a salesman asks, the team's Sales Manager or an Admin decides. Dead: a manager asks, only an Admin decides. The customer's status does not change until then."
        />
        {rows.length === 0 ? (
          <EmptyState title="Nothing waiting" body="No Lost, Dead or bring-back-from-Lost request is waiting for you." />
        ) : (
          <table>
            <thead>
              <tr>
                <Th>Customer</Th>
                <Th>Asked for</Th>
                <Th>Reason</Th>
                <Th>Asked by</Th>
                <Th align="right">Outstanding</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <Tr key={r.id}>
                  <Td>
                    <Link href={`/crm/customers/${r.customerId}`} className="font-medium text-ink">
                      {r.customerName}
                    </Link>
                    <span className="mt-px block text-[13px] text-muted">
                      {r.assignedTo ?? "Nobody assigned"} · now {r.customerStatus}
                    </span>
                  </Td>
                  <Td>
                    <Badge tone={KIND[r.kind].tone}>{KIND[r.kind].label}</Badge>
                  </Td>
                  <Td className="max-w-[320px]">
                    <span className="block text-pretty text-body">{r.reason}</span>
                    {r.remarks ? <span className="mt-px block text-[13px] text-muted">{r.remarks}</span> : null}
                  </Td>
                  <Td>
                    {r.askedBy ?? "—"}
                    <span className="mt-px block text-[13px] text-muted">{r.askedOn ? longDate(r.askedOn) : ""}</span>
                  </Td>
                  <Td align="right">
                    <span className="tabular-nums">{r.outstanding > 0 ? money(r.outstanding) : "—"}</span>
                  </Td>
                  <Td align="right">
                    <span className="flex justify-end gap-2">
                      {r.askedById === userId ? (
                        <button
                          type="button"
                          className="h-8 rounded-[4px] border border-line bg-surface px-3 text-[13px] font-medium text-body hover:bg-canvas"
                          onClick={async () => {
                            const res = await withdrawCustomerLostDeadRequest(r.id);
                            if (res.ok) done("Request withdrawn");
                          }}
                        >
                          Withdraw
                        </button>
                      ) : null}
                      {r.canDecide ? (
                        <>
                          <button
                            type="button"
                            className="h-8 rounded-[4px] border border-brand bg-brand px-3 text-[13px] font-medium text-white hover:bg-brand-hover"
                            onClick={() => setPending({ row: r, approve: true })}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            className="h-8 rounded-[4px] border border-line bg-surface px-3 text-[13px] font-medium text-body hover:bg-canvas"
                            onClick={() => setPending({ row: r, approve: false })}
                          >
                            Reject
                          </button>
                        </>
                      ) : null}
                    </span>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card className="mt-6 overflow-auto">
        <CardHeader
          title="Lost review"
          hint="Customers with no order for a long time. This list only points them out — it never changes a status. Ask for Lost only where the relationship is really gone."
        />
        {review.length === 0 ? (
          <EmptyState title="Nobody to review" body="No customer is past the Lost Review limit (set in Admin → Settings)." />
        ) : (
          <table>
            <thead>
              <tr>
                <Th>Customer</Th>
                <Th align="right">Last order</Th>
                <Th align="right">Days since</Th>
                <Th align="right">Cycles since</Th>
                <Th align="right">Outstanding</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {review.map((r) => (
                <Tr key={r.customerId}>
                  <Td>
                    <Link href={`/crm/customers/${r.customerId}`} className="font-medium text-ink">
                      {r.customerName}
                    </Link>
                    <span className="mt-px block text-[13px] text-muted">{r.assignedTo ?? "Nobody assigned"}</span>
                  </Td>
                  <Td align="right">{longDate(r.lastOrderDate)}</Td>
                  <Td align="right" className="tabular-nums">{r.daysSinceOrder}</Td>
                  <Td align="right" className="tabular-nums">
                    {r.cyclesSinceOrder === null ? "—" : `${r.cyclesSinceOrder} (cycle ${r.cycleDays}d)`}
                  </Td>
                  <Td align="right" className="tabular-nums">{r.outstanding > 0 ? money(r.outstanding) : "—"}</Td>
                  <Td align="right">
                    <button
                      type="button"
                      className="h-8 rounded-[4px] border border-line bg-surface px-3 text-[13px] font-medium text-body hover:bg-canvas"
                      onClick={() => setPending({ review: r })}
                    >
                      Request Lost
                    </button>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {pending && "review" in pending ? (
        <StatusRequestDialog
          key={`review-${pending.review.customerId}`}
          title={`Ask for ${pending.review.customerName} to be marked Lost?`}
          body="Their status stays as it is until the Sales Manager (or an Admin) approves. Lost is only for a relationship that has genuinely ended."
          reasonLabel="Why is the customer lost"
          remarksLabel="Remarks"
          confirmLabel="Send the request"
          onClose={() => setPending(null)}
          onSubmit={async (reason, remarks) => {
            const r = await requestCustomerStatus({ customerId: pending.review.customerId, kind: "lost", reason, remarks });
            if (r.ok) done(r.message);
            return r;
          }}
        />
      ) : pending ? (
        <StatusRequestDialog
          key={`${pending.row.id}-${pending.approve}`}
          title={`${pending.approve ? "Approve" : "Reject"}: ${KIND[pending.row.kind].label} — ${pending.row.customerName}`}
          body={
            <>
              {pending.row.kind === "dead" ? (
                <>
                  Dead is a permanent closure: the customer is never reopened and takes no new order. History, bills and payment recovery stay.{" "}
                </>
              ) : null}
              Outstanding right now: <strong>{pending.row.outstanding > 0 ? money(pending.row.outstanding) : "nothing"}</strong>
              {pending.row.outstanding > 0 ? " — it is not written off and stays on the collections list." : "."}
            </>
          }
          remarksLabel={pending.approve ? "Approval remarks" : "Why it is rejected"}
          remarksRequired={pending.row.kind === "dead"}
          confirmLabel={pending.approve ? "Approve" : "Reject"}
          destructive={pending.approve && pending.row.kind === "dead"}
          onClose={() => setPending(null)}
          onSubmit={async (_reason, remarks) => {
            const r = await decideCustomerStatusRequest({ requestId: pending.row.id, approve: pending.approve, remarks });
            if (r.ok) done(r.message);
            return r;
          }}
        />
      ) : null}
    </>
  );
}

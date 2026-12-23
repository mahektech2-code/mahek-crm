"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { requestCustomerStatus } from "@/lib/actions/customer-status-requests";
import { Button, Card } from "@/components/ui/primitives";
import { StatusRequestDialog } from "@/components/crm/status-request-dialog";
import { useToast } from "@/components/ui/toast";
import { money } from "@/lib/format";

type Kind = "lost" | "reactivate_lost" | "dead";

export type LostDeadPanelProps = {
  customerId: string;
  customerName: string;
  status: string;
  outstanding: number;
  can: { requestLost: boolean; requestReactivateLost: boolean; requestDead: boolean };
  pending: Array<{ id: string; kind: Kind; reason: string; askedBy: string | null }>;
};

const PENDING_WORD: Record<Kind, string> = {
  lost: "Lost request",
  reactivate_lost: "Bring-back request",
  dead: "Dead request",
};

/** Lost / Dead on a customer's record: what it is, what is pending, and the requests this person may raise. */
export function CustomerLostDeadPanel({ customerId, customerName, status, outstanding, can, pending }: LostDeadPanelProps) {
  const router = useRouter();
  const { push } = useToast();
  const [kind, setKind] = React.useState<Kind | null>(null);

  const anything = can.requestLost || can.requestReactivateLost || can.requestDead || pending.length > 0 || status === "lost" || status === "dead";
  if (!anything) return null;

  return (
    <Card className="px-5 py-4">
      <div className="mb-2 text-[13px] font-semibold text-ink">Lost / Dead</div>
      {status === "dead" ? (
        <p className="text-sm text-body">
          Dead — a permanent closure. No new orders; history, bills and payment recovery stay.
          {outstanding > 0 ? ` Outstanding ${money(outstanding)} is still to be recovered.` : ""}
        </p>
      ) : status === "lost" ? (
        <p className="text-sm text-body">Lost — the relationship was lost. It can be brought back only with approval.</p>
      ) : null}
      {pending.map((p) => (
        <p key={p.id} className="mt-1 text-sm text-body">
          {PENDING_WORD[p.kind]} waiting{p.askedBy ? ` (${p.askedBy})` : ""}: {p.reason}
        </p>
      ))}
      <div className="mt-3 flex flex-wrap gap-2">
        {can.requestLost ? (
          <Button size="sm" onClick={() => setKind("lost")}>
            Request Lost
          </Button>
        ) : null}
        {can.requestReactivateLost ? (
          <Button size="sm" onClick={() => setKind("reactivate_lost")}>
            Request bring back from Lost
          </Button>
        ) : null}
        {can.requestDead ? (
          <Button size="sm" variant="danger" onClick={() => setKind("dead")}>
            Request Dead
          </Button>
        ) : null}
      </div>
      {kind ? (
        <StatusRequestDialog
          key={kind}
          title={
            kind === "lost"
              ? `Ask for ${customerName} to be marked Lost`
              : kind === "dead"
                ? `Ask for ${customerName} to be marked Dead`
                : `Ask to bring ${customerName} back from Lost`
          }
          body={
            kind === "dead"
              ? "Dead is permanent: the customer is never reopened and takes no new order. Only an Admin can approve it. Their status stays as it is until then."
              : kind === "lost"
                ? "Their status stays as it is until the Sales Manager (or an Admin) approves. Lost is only for a relationship that has genuinely ended."
                : "They stay Lost until the Sales Manager (or an Admin) approves."
          }
          reasonLabel="Reason"
          remarksLabel="Remarks"
          confirmLabel="Send the request"
          destructive={kind === "dead"}
          onClose={() => setKind(null)}
          onSubmit={async (reason, remarks) => {
            const r = await requestCustomerStatus({ customerId, kind, reason, remarks });
            if (r.ok) {
              push(r.message ?? "Request sent");
              router.refresh();
            }
            return r;
          }}
        />
      ) : null}
    </Card>
  );
}

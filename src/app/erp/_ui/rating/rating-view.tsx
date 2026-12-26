"use client";

import { Badge, Button } from "@/components/ui/primitives";
import { erpRaiseRatingComplaint } from "@/lib/actions/erp-tracking";
import type { RatingRow } from "@/lib/erp/order-rating";
import { useAct } from "../use-act";

/* What the order's tracking tab and the Logistics ratings list draw the same way. */

export function Stars({ n }: { n: number }) {
  return (
    <span role="img" aria-label={`${n} of 5 stars`} className="whitespace-nowrap">
      <span aria-hidden className="text-warn">{"★".repeat(n)}</span>
      <span aria-hidden className="text-muted">{"☆".repeat(5 - n)}</span>
      <span aria-hidden className="ml-1.5 text-meta text-muted tabular-nums">{n} of 5</span>
    </span>
  );
}

export function RatingComplaint({ rating, canWrite, onDone }: { rating: RatingRow; canWrite: boolean; onDone?: () => void }) {
  const { run, pending } = useAct();
  if (rating.complaintId) return <Badge tone="success">Complaint raised</Badge>;
  if (!rating.low || !canWrite) return null;
  return (
    <Button size="sm" variant="secondary" disabled={pending} onClick={() => void run(() => erpRaiseRatingComplaint(rating.id), () => onDone?.())}>
      Raise complaint
    </Button>
  );
}

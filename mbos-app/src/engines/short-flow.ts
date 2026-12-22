import { foldStage, gateTo, isShortFunnel, type LeadSalesType, type LeadStage } from './funnel';

/**
 * The words and the one next step for every lead except a distributor's:
 * Suspect, Prospect, Manager verification, Qualified, First order, Customer.
 *
 * DISPLAY ONLY. Nothing here moves a lead or decides what is allowed; the
 * gates in `./funnel` do that, and this reads one of them (`manager_verified`)
 * so the phone and the office agree about who is still waiting on the manager.
 * A distributor gets null and keeps its own ladder.
 */

export const SHORT_STEPS = ['Suspect', 'Prospect', 'Manager verification', 'Qualified', 'First order', 'Customer'] as const;

export type ShortPhase = 'suspect' | 'draft' | 'pending' | 'returned' | 'qualified' | 'ordered' | 'customer';

export type ShortFlowInput = {
  salesType: string | null | undefined;
  stage: LeadStage;
  verifiedAt: string | number | Date | null | undefined;
  qualificationReview?: string | null;
  /** The office counts an order on this account, or has made it a customer. */
  isCustomer?: boolean;
  /** An order is on this phone that the office has not counted yet. */
  orderOpen?: boolean;
  /** The manager's last verification call sent it back with this note. */
  returnedNote?: string | null;
  /** A Prospect its owner has not submitted yet. */
  submitHeld?: boolean;
  /** The office says the manager sent it back. */
  returned?: boolean;
};

export type ShortFlow = {
  phase: ShortPhase;
  /** The step he is standing on; `SHORT_STEPS.length` when all are done. */
  step: number;
  /** The word on the badge. */
  label: string;
  /** The one thing to do now. */
  next: string;
  /** False where the next step is somebody else's. */
  actionable: boolean;
};

const PHASES: Record<ShortPhase, Omit<ShortFlow, 'phase'>> = {
  suspect: { step: 0, label: 'Suspect', next: 'Answer the questions and convert to Prospect', actionable: true },
  draft: { step: 1, label: 'Prospect', next: 'Submit for Verification', actionable: true },
  pending: { step: 2, label: 'Pending verification', next: 'Waiting for your Sales Manager to verify', actionable: false },
  returned: { step: 1, label: 'Returned', next: 'Correct what your manager asked for, then resubmit', actionable: true },
  qualified: { step: 3, label: 'Qualified', next: 'Record a sample, negotiate or create the order', actionable: true },
  ordered: { step: 4, label: 'First order', next: 'Order sent. Waiting for approval', actionable: false },
  customer: { step: SHORT_STEPS.length, label: 'Customer', next: 'Now a customer', actionable: false },
};

/** Null for a distributor, and for a lead that is lost or on hold. */
export function shortFlow(i: ShortFlowInput): ShortFlow | null {
  const salesType = (i.salesType ?? null) as LeadSalesType | null;
  if (!isShortFunnel(salesType)) return null;
  const stage = foldStage(i.stage);
  if (stage === 'lost' || stage === 'on_hold') return null;

  const phase = ((): ShortPhase => {
    if (i.isCustomer || stage === 'customer') return 'customer';
    if (stage === 'suspect') return 'suspect';
    const verdict = gateTo(
      {
        salesType,
        stage,
        verifiedAt: i.verifiedAt ? new Date(i.verifiedAt) : null,
        qualificationReview: i.qualificationReview === 'verified' ? 'verified' : null,
      },
      'first_order',
    );
    /* A Prospect with no verification is waiting, whatever the gate list says. */
    const unverified = verdict.missing.some((c) => c.id === 'manager_verified');
    if (unverified) return i.returned || i.returnedNote ? 'returned' : i.submitHeld ? 'draft' : 'pending';
    return i.orderOpen ? 'ordered' : 'qualified';
  })();

  return { phase, ...PHASES[phase] };
}

/** The fields of a stored lead the steps are read from. */
export type ShortFlowLead = {
  salesType: string | null;
  verifiedAt?: string | number | null;
  qualificationReview?: string | null;
  convertedCustomerId?: string | null;
  countingOrderCount?: number | null;
  hasOrder?: number | null;
  submitHeld?: number | null;
  returnedAt?: number | null;
};

export function flowForLead(
  lead: ShortFlowLead,
  stage: LeadStage,
  extra?: { orderOpen?: boolean; returnedNote?: string | null },
): ShortFlow | null {
  return shortFlow({
    salesType: lead.salesType,
    stage,
    verifiedAt: lead.verifiedAt,
    qualificationReview: lead.qualificationReview,
    isCustomer: Boolean(lead.convertedCustomerId) || (lead.countingOrderCount ?? 0) >= 1 || lead.hasOrder === 1,
    orderOpen: extra?.orderOpen,
    returnedNote: extra?.returnedNote,
    submitHeld: Boolean(lead.submitHeld),
    returned: Boolean(lead.returnedAt),
  });
}

/**
 * The note on a lead the manager sent back. The phone's "Return for correction"
 * is a `pending` verdict with a reason, and the CRM writes the same; it stands
 * until the lead is resubmitted or a later call says something else.
 */
export function returnedNote(
  calls: readonly { calledAt: number; verdict: string; verdictReason: string | null }[],
  submittedAt: number | null | undefined,
): string | null {
  const last = calls.reduce<(typeof calls)[number] | null>((a, b) => (!a || b.calledAt > a.calledAt ? b : a), null);
  if (!last || last.verdict !== 'pending' || !last.verdictReason?.trim()) return null;
  if (submittedAt != null && submittedAt > last.calledAt) return null;
  return last.verdictReason.trim();
}

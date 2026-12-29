/* ---------------------------------------------------------------------------
 * A BONUS is one amount for one person, with the reason it is given. HR adds
 * it, the Owner approves, accounts pays — three different people.
 *
 * It replaced the Diwali bonus cycles (one a year, worked out from service and
 * attendance). Their tables are kept, unread, with whatever they recorded.
 *
 * PURE: no I/O.
 * ------------------------------------------------------------------------- */

export type BonusStatus = "waiting" | "approved" | "paid" | "rejected" | "cancelled";
export type BonusStep = "approve" | "reject" | "pay" | "cancel";

export const BONUS_WORD: Record<BonusStatus, string> = {
  waiting: "With the Owner",
  approved: "Approved, to pay",
  paid: "Paid",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

/** Why this person may not take this step on this bonus, or null. */
export function bonusStepRefusal(b: { status: BonusStatus; addedById: string; approvedById: string | null }, step: BonusStep, userId: string): string | null {
  const done = `This bonus is ${BONUS_WORD[b.status].toLowerCase()}.`;
  switch (step) {
    case "approve":
    case "reject":
      if (b.status !== "waiting") return done;
      return b.addedById === userId ? "You added this bonus, so somebody else decides it." : null;
    case "pay":
      if (b.status !== "approved") return b.status === "waiting" ? "The Owner approves it before it is paid." : done;
      return b.approvedById === userId ? "You approved this bonus, so somebody else pays it." : null;
    case "cancel":
      return b.status === "waiting" ? null : done;
  }
}

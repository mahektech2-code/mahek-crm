/* ---------------------------------------------------------------------------
 * THE OUTSTATION TOUR'S MONEY RULES — PURE, no I/O, no clock.
 *
 * Meals are priced by `expense-policy.ts` (`DayFacts.tour`). What is here is
 * everything around them: the common meal timings, what a night's halt allows,
 * what blocks a claim, and the salesman's advance and settlement balance.
 * ------------------------------------------------------------------------- */

import type { TourTimings } from "./expense-policy";

/* -------------------------------------------------------------- timings */

export type TourTimingSettings = {
  breakfastLeftBefore: string;
  lunchLeftBefore: string;
  dinnerLeftBefore: string;
  breakfastBackAt: string;
  lunchBackAt: string;
  dinnerBackAfter: string;
};

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function minutesOfClock(text: string): number | null {
  const m = CLOCK.exec(text.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** The six settings as the engine takes them; null where any is not a clock time. */
export function tourTimings(s: TourTimingSettings): TourTimings | null {
  const v = [
    s.breakfastLeftBefore,
    s.lunchLeftBefore,
    s.dinnerLeftBefore,
    s.breakfastBackAt,
    s.lunchBackAt,
    s.dinnerBackAfter,
  ].map(minutesOfClock);
  if (v.some((x) => x === null)) return null;
  const [bl, ll, dl, bb, lb, db] = v as number[];
  return {
    leftBeforeMinutes: { breakfast: bl!, lunch: ll!, dinner: dl! },
    backAtMinutes: { breakfast: bb!, lunch: lb!, dinner: db! },
  };
}

/* ------------------------------------------------------------ night halt */

export const NIGHT_HALT_TYPES = ["hotel", "train", "bus", "other"] as const;
export type NightHaltType = (typeof NIGHT_HALT_TYPES)[number];

export const NIGHT_HALT_LABELS: Record<NightHaltType, string> = {
  hotel: "Hotel stay",
  train: "Train journey",
  bus: "Bus journey",
  other: "Other accommodation",
};

export type NightRecord = {
  /** The night of this date. */
  night: string;
  type: NightHaltType;
  /** HR allowed a hotel claim for an "other accommodation" night. */
  exceptionReason: string | null;
};

/**
 * Why a hotel claim dated `stayDate` may not be approved, or null. Only a
 * hotel stay earns a hotel; "other" needs HR's exception; a train or bus
 * journey never does.
 */
export function hotelRefusal(stayDate: string, nights: readonly NightRecord[]): string | null {
  const night = nights.find((n) => n.night === stayDate);
  if (!night) return `No night halt is recorded for ${stayDate}. Record it as a hotel stay first.`;
  if (night.type === "hotel") return null;
  if (night.type === "other") {
    return night.exceptionReason?.trim()
      ? null
      : `The night of ${stayDate} is "other accommodation", which needs HR's exception before a hotel is paid.`;
  }
  return `The night of ${stayDate} was a ${NIGHT_HALT_LABELS[night.type].toLowerCase()}, so no hotel is paid for it.`;
}

/* ------------------------------------------------------ blocking a claim */

export type StayClaim = {
  id: string;
  kind: "lodging" | "fresh_up";
  date: string;
  /** Already approved, or part approved. */
  approved: boolean;
};

/**
 * Why this claim may not be approved as it stands, or null: a second hotel for
 * a date, a second fresh-up for a date, or a hotel and a fresh-up on one date.
 * HR may pass it with a written reason.
 */
export function duplicateStayRefusal(claim: StayClaim, others: readonly StayClaim[]): string | null {
  const sameDay = others.filter((o) => o.id !== claim.id && o.date === claim.date && o.approved);
  if (sameDay.some((o) => o.kind === claim.kind)) {
    return `A ${claim.kind === "lodging" ? "hotel" : "fresh-up"} claim for ${claim.date} is already approved.`;
  }
  if (sameDay.length) {
    return `A ${claim.kind === "lodging" ? "fresh-up" : "hotel"} claim is already approved for ${claim.date}. Hotel and fresh-up for one date need an HR exception.`;
  }
  return null;
}

/* ------------------------------------------- advances and settlement */

export type TourMoney = {
  tourId: string;
  /** The day the tour started — the order tours are settled in. */
  from: string;
  /** HR has approved the final claim. Until then its expense is not owed. */
  claimApproved: boolean;
  /** Approved meals, hotel, fresh-up and travel, as they stand now. */
  expensePaise: number;
  /** Money paid to him against this tour, voided payments left out. */
  paidPaise: number;
};

export type TourBalance = {
  /**
   * What the company owes him now over every tour whose claim HR approved:
   * approved expense less everything paid against those tours. Never negative.
   */
  payablePaise: number;
  /** Money he holds beyond what was spent — adjusted against the next tour. */
  carryForwardPaise: number;
  /** Advances paid on tours whose claim is not yet approved. */
  openAdvancePaise: number;
  /** What he is holding of the company's: carry-forward plus open advances. */
  outstandingAdvancePaise: number;
};

/**
 * One salesman's tour balance. ONE RUNNING BALANCE over the approved tours, so
 * an excess on one tour reduces what is owed on the next, and an HR correction
 * to a tour already paid shows up in the next settlement by itself. Nothing is
 * stored: it is read off the expense lines and the payments every time.
 */
export function tourBalance(tours: readonly TourMoney[]): TourBalance {
  let net = 0;
  let open = 0;
  for (const t of tours) {
    if (t.claimApproved) net += t.expensePaise - t.paidPaise;
    else open += t.paidPaise;
  }
  const carryForwardPaise = Math.max(0, -net);
  return {
    payablePaise: Math.max(0, net),
    carryForwardPaise,
    openAdvancePaise: open,
    outstandingAdvancePaise: carryForwardPaise + open,
  };
}

export type SettlementRow = {
  tourId: string;
  expensePaise: number;
  paidPaise: number;
  /** Carry-forward from earlier tours used up by this one. */
  adjustedPaise: number;
  /** Still to pay on this tour. */
  duePaise: number;
  /** Excess left on the salesman after this tour, carried to the next. */
  carryPaise: number;
};

/** The same balance tour by tour, oldest first, for the ledger screen. */
export function settlementRows(tours: readonly TourMoney[]): SettlementRow[] {
  const approved = tours
    .filter((t) => t.claimApproved)
    .sort((a, b) => a.from.localeCompare(b.from) || a.tourId.localeCompare(b.tourId));
  let carry = 0;
  const rows = approved.map((t) => {
    const short = t.expensePaise - t.paidPaise;
    const adjusted = short > 0 ? Math.min(carry, short) : 0;
    const due = Math.max(0, short - adjusted);
    carry = carry - adjusted + Math.max(0, -short);
    return { tourId: t.tourId, expensePaise: t.expensePaise, paidPaise: t.paidPaise, adjustedPaise: adjusted, duePaise: due, carryPaise: carry };
  });
  /* An excess on a LATER tour covers an earlier one still short (a correction
     after payment can make one), so the rows add up to the one balance. */
  for (const r of rows) {
    const used = Math.min(carry, r.duePaise);
    r.adjustedPaise += used;
    r.duePaise -= used;
    carry -= used;
  }
  if (rows.length) rows[rows.length - 1]!.carryPaise = carry;
  return rows;
}

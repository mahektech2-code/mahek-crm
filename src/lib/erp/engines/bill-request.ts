/* ---------------------------------------------------------------------------
 * THE BILL REQUESTED STEP, pure.
 *
 * The factory does not make bills. It presses Request bill on a Ready order;
 * Accounts make the bill in Tally, then confirm it with the invoice number on
 * their Bills to make in Tally page; only then is the order billed. Between
 * the two the order is locked: nothing that would change the bill moves it.
 *
 * Everything here takes its facts and the clock as arguments and does no I/O.
 * ------------------------------------------------------------------------- */

export const BILL_REQUEST_STATUSES = ["requested", "in_progress", "billed", "sent_back", "withdrawn"] as const;
export type BillRequestStatus = (typeof BILL_REQUEST_STATUSES)[number];

/** Requested or being made: the order waits on Accounts and is locked. */
export function isOpenRequest(status: string | null | undefined): status is "requested" | "in_progress" {
  return status === "requested" || status === "in_progress";
}

/** The billing word an unbilled order shows for its latest request, or null where the request says nothing (none, withdrawn, billed). */
export function requestBillingWord(status: string | null | undefined): "Bill Requested" | "Being Made in Tally" | "Sent Back" | null {
  if (status === "requested") return "Bill Requested";
  if (status === "in_progress") return "Being Made in Tally";
  if (status === "sent_back") return "Sent Back";
  return null;
}

/** The sentence an action is refused with while a bill is asked of Accounts. */
export function lockedByRequest(status: string | null | undefined, orderNo: number): string | null {
  if (status === "requested") return `A bill for order ${orderNo} is requested from Accounts: withdraw the request first`;
  if (status === "in_progress") return `Accounts are making the bill for order ${orderNo} in Tally: ask them to send it back first`;
  return null;
}

/** How long a request has waited, in whole minutes. */
export function waitedMinutes(requestedAtMs: number, nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - requestedAtMs) / 60_000));
}

/** "25 min", "2 h 10 min", "1 d 3 h" — how long, said the way the page says it. */
export function waitedText(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 24 * 60) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  const d = Math.floor(minutes / (24 * 60));
  const h = Math.floor((minutes % (24 * 60)) / 60);
  return h ? `${d} d ${h} h` : `${d} d`;
}

/** Quiet, amber past the first limit, red past the second. A red limit below the amber one is read as the amber one. */
export function waitTone(minutes: number, amberMinutes: number, redMinutes: number): "ok" | "warn" | "late" {
  const red = Math.max(redMinutes, amberMinutes);
  if (minutes >= red) return "late";
  if (minutes >= amberMinutes) return "warn";
  return "ok";
}

/* --------------------------------------------- spotting the bill in Tally */

/** A party name as two spellings of it compare: case, spaces, dots and "M/S" set aside. */
export function partyKey(name: string | null | undefined): string {
  return (name ?? "")
    .toUpperCase()
    .replace(/^M\s*\/\s*S\.?\s+/, "")
    .replace(/[^A-Z0-9]/g, "");
}

export type TallyBillCandidate = {
  voucherNumber: string | null;
  voucherDate: string;
  party: string | null;
  amountPaise: number;
  /** Already on some order in MahekOne — never offered again. */
  taken: boolean;
};

/**
 * THE SALES VOUCHER IN TALLY THAT IS THIS BILL, if exactly one fits: the same
 * party (by name, or by any name its Tally ledger carries), the same total
 * within the tolerance, dated no earlier than the day before the request, and
 * not already on another order. Two that fit is none: the page never guesses
 * between bills, it lets Accounts type the number.
 */
export function findTallyBill(
  want: { partyNames: string[]; totalPaise: number; requestedOn: string; tolerancePaise: number },
  vouchers: TallyBillCandidate[],
): TallyBillCandidate | null {
  const names = new Set(want.partyNames.map(partyKey).filter(Boolean));
  if (!names.size) return null;
  const earliest = dayBefore(want.requestedOn);
  const fits = vouchers.filter(
    (v) =>
      !v.taken &&
      !!v.voucherNumber &&
      v.voucherDate >= earliest &&
      names.has(partyKey(v.party)) &&
      Math.abs(v.amountPaise - want.totalPaise) <= want.tolerancePaise,
  );
  return fits.length === 1 ? fits[0] : null;
}

function dayBefore(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

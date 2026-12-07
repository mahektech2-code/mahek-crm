/* ---------------------------------------------------------------------------
 * BILLED TODAY — whether Tally holds each bill Accounts confirmed. PURE.
 *
 * Accounts → Bills to make in Tally › Billed today lists every bill confirmed
 * today, created in Tally or made there by hand, and asks of each: has a read
 * of Tally since found a sales voucher under its number, and for the same
 * total? A bill made by hand is the one that can go wrong unseen — a number
 * typed wrong, or a voucher never saved — so a bill no read has found
 * `tally.seenWithinMinutes` after it was confirmed is flagged, but only once a
 * read has actually happened since: Tally being off is not the bill's fault.
 * See "Billed today" in docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

export type TallyStanding =
  /** A voucher under its number, same total. */
  | { state: "seen" }
  /** A voucher under its number, a different total. */
  | { state: "differs"; tallyPaise: number; diffPaise: number }
  /** Not found yet, and either no read since it was confirmed or not long enough. */
  | { state: "waiting"; readSince: boolean }
  /** Reads since it was confirmed have not found it for longer than the setting allows. */
  | { state: "missing"; minutes: number };

export function tallyStanding(a: {
  confirmedAtMs: number;
  nowMs: number;
  lastReadAtMs: number | null;
  seenWithinMinutes: number;
  voucherPaise: number | null;
  billPaise: number;
  tolerancePaise: number;
}): TallyStanding {
  if (a.voucherPaise != null) {
    const diff = a.voucherPaise - a.billPaise;
    return Math.abs(diff) <= a.tolerancePaise ? { state: "seen" } : { state: "differs", tallyPaise: a.voucherPaise, diffPaise: diff };
  }
  const readSince = a.lastReadAtMs != null && a.lastReadAtMs > a.confirmedAtMs;
  const minutes = Math.floor((a.nowMs - a.confirmedAtMs) / 60_000);
  if (readSince && minutes > a.seenWithinMinutes) return { state: "missing", minutes };
  return { state: "waiting", readSince };
}

/* ---------------------------------------------------------------------------
 * A BILL MADE IN TALLY BY HAND — the second way into Confirm (December 2026).
 *
 * Confirm offers two tabs: Create in Tally (MahekOne makes the voucher) and
 * Made it in Tally myself (Accounts make it there and type its number). The
 * second exists so billing never stops when Tally cannot be reached or a name
 * is not linked yet. These are its rules, pure: what reason was given, how a
 * typed number is spelled, which numbers an unfinished send still holds, how
 * reachable Tally looked on its last read, and which tab the dialog opens on.
 * See "Two ways to confirm" in docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

/** Why a bill was made by hand while Create in Tally was the default. Shown on the request and in the audit. */
export const HAND_REASONS = {
  offline: "Tally not reachable",
  unlinked: "A name isn't linked yet",
  already: "Already made in Tally",
  mylac: "Mylac bill",
  other: "Other",
} as const;
export type HandReason = keyof typeof HAND_REASONS;
export const HAND_REASON_CODES = Object.keys(HAND_REASONS) as HandReason[];

/**
 * The reason as stored: the label, and for Other what the person wrote. Asked
 * only where Create in Tally is the default and the bill could have gone there
 * (`reasonNeeded`), so with the default on manual nobody types a reason every time.
 */
export function readHandReason(code: string | null | undefined, other: string | null | undefined, needed: boolean): { text: string | null } | { error: string } {
  const c = (code ?? "").trim() as HandReason;
  if (!c) return needed ? { error: "Say why this bill was made by hand" } : { text: null };
  if (!HAND_REASON_CODES.includes(c)) return { error: "That reason is not one of the choices" };
  if (c === "other") {
    const why = (other ?? "").trim();
    if (!why) return { error: "Say what the other reason is" };
    return { text: `${HAND_REASONS.other}: ${why.slice(0, 200)}` };
  }
  return { text: HAND_REASONS[c] };
}

/**
 * A typed number as the bill carries it. A bare number ("2204", "002204")
 * is this series' — the prefix is added, the padding kept as typed would make
 * it look different from Tally's, so it is dropped. Anything with letters or a
 * slash is taken as written: Accounts copy it from Tally.
 */
export function spellTypedNumber(typed: string, prefix: string): string {
  const t = typed.trim();
  if (/^\d+$/.test(t)) return `${prefix.trim()}${String(Number(t))}`;
  return t;
}

const tight = (s: string) => s.toUpperCase().replace(/\s+/g, "");

/** A send still unfinished — Tally may hold its number, so nobody types it onto another bill, or makes this bill again. */
export type OpenSend = { number: string; status: string; requestIds: string[]; orderNos: number[]; at: Date | string };
export const UNFINISHED_SEND = ["sending", "unknown", "created", "unrecorded"] as const;

/**
 * Refuses a typed number that an unfinished send for OTHER requests holds, and
 * any typed number at all while THESE requests have a send unfinished — that
 * send may have made this very bill in Tally, and a typed number would make it
 * twice. Null when it may go ahead.
 */
export function handNumberRefusal(typed: string, requestIds: string[], open: OpenSend[]): string | null {
  const mine = open.find((s) => s.requestIds.some((id) => requestIds.includes(id)));
  if (mine)
    return mine.status === "unknown" || mine.status === "sending"
      ? `${mine.number} was sent to Tally for this bill and no answer came back, so Tally may already hold it. Check Tally first: it records ${mine.number} if it is there, and frees this bill if it is not.`
      : `${mine.number} is already in Tally for this bill. Check Tally to record it rather than typing another.`;
  const held = open.find((s) => tight(s.number) === tight(typed));
  if (held) return `${held.number} is held by a bill being made in Tally for order${held.orderNos.length === 1 ? "" : "s"} ${held.orderNos.join(", ")}. Use the number Tally gave this bill.`;
  return null;
}

/** An invoice date after today is a typing slip; a bill is never made in the future. */
export function handDateRefusal(date: string, today: string): string | null {
  if (date > today) return "The invoice date is after today. Use the date on the Tally bill.";
  return null;
}

/** How reachable Tally looked when it was last read — the chip on the screen and the dialog. Not a promise: Create asks Tally again. */
export type TallyReach = { state: "online" | "offline" | "stale" | "never"; at: string | null; error: string | null };

/**
 * From the newest read: a good read within `freshMinutes` is online; a read
 * that found every PC off is offline (since then); a failed or old read is
 * stale — worth trying, not worth promising.
 */
export function tallyReach(last: { startedAt: Date; ok: boolean | null; offline: boolean; error: string | null } | null, nowMs: number, freshMinutes: number): TallyReach {
  if (!last) return { state: "never", at: null, error: null };
  const at = last.startedAt.toISOString();
  if (last.offline) return { state: "offline", at, error: last.error };
  if (last.ok && nowMs - last.startedAt.getTime() <= freshMinutes * 60_000) return { state: "online", at, error: null };
  return { state: "stale", at, error: last.ok ? null : last.error };
}

/**
 * WHICH TAB CONFIRM OPENS ON, and the reason pre-picked if it is the hand tab.
 * Create in Tally when it is the default and nothing stands in its way; the
 * hand tab, saying why, when the bill is Mylac, Tally was offline on its last
 * read, or a name is not linked. An unfinished send opens neither: the
 * dialog shows Check Tally until it is settled.
 */
export function openingTab(a: { createDefault: boolean; mylac: boolean; reach: TallyReach["state"]; missingLinks: number; unfinishedSend: boolean }): { tab: "tally" | "hand" | "settle"; reason: HandReason | null } {
  if (a.unfinishedSend) return { tab: "settle", reason: null };
  if (a.mylac) return { tab: "hand", reason: "mylac" };
  if (!a.createDefault) return { tab: "hand", reason: null };
  if (a.reach === "offline") return { tab: "hand", reason: "offline" };
  if (a.missingLinks > 0) return { tab: "hand", reason: "unlinked" };
  return { tab: "tally", reason: null };
}

/**
 * MADE IT IN TALLY MYSELF, WHILE TALLY IS ONLINE (`tally.handBillsWhileOnline`).
 * With "managers", only the Accounts manager records a bill made by hand while
 * Create in Tally could have made it. Anybody still may whenever it could
 * not: a Mylac bill, a name not linked to Tally yet, a bill already made in
 * Tally (refusing that would make it twice), or Tally not answering — which is
 * asked of Tally live (`tallyAnswersNow`), never of the last read, because a
 * read 40 minutes old says nothing about a Create that just failed. Null when
 * it may go ahead; `needsProbe` when only a live look can decide.
 */
export function handWhileOnlineRefusal(a: {
  policy: string;
  isManager: boolean;
  mylac: boolean;
  missingLinks: number;
  reason: string | null | undefined;
  tallyAnswersNow: boolean | null;
}): { refusal: string | null; needsProbe: boolean } {
  if (a.policy !== "managers" || a.isManager || a.mylac || a.missingLinks > 0 || a.reason === "already") return { refusal: null, needsProbe: false };
  if (a.tallyAnswersNow === null) return { refusal: null, needsProbe: true };
  if (!a.tallyAnswersNow) return { refusal: null, needsProbe: false };
  return {
    refusal: "Tally is answering right now, and while it is only the Accounts manager records a bill made by hand. Use Create in Tally — or, if this bill is already in Tally, pick “Already made in Tally”.",
    needsProbe: false,
  };
}

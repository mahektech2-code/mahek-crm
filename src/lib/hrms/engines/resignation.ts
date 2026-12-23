/* ---------------------------------------------------------------------------
 * RESIGNATION AND THE LEAVER'S OWN VIEW OF THEIR STATEMENT (HRMS PRD §11).
 *
 * The employee gives a resignation with the day they intend to leave; HR
 * accepts it, which opens the exit, or declines it. Once management has
 * approved the full and final statement the leaver may read it line by line,
 * say they have seen it, and ask HR a question about it. The company's notice
 * period is a standard (30 days), not a rule this decides: the contract, the
 * category and the law can all differ, so the date is proposed and HR decides.
 *
 * PURE: no I/O.
 * ------------------------------------------------------------------------- */

export type FnfLineLike = { key: string; label: string; paise: number; kind: "pay" | "recover" | "shown"; note?: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** `days` calendar days after an ISO date. */
export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

/** The last working day the standard notice would give, counting the day they give it. */
export const proposedLastDay = (givenOn: string, noticeDays: number) => addDays(givenOn, noticeDays);

/** Calendar days between the day they give notice and the day they intend to go. */
export function noticeGiven(givenOn: string, lastDay: string): number {
  const t = (s: string) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  return Math.round((t(lastDay) - t(givenOn)) / 86400000);
}

export type ResignationCheck = { field: "lastDay" | "reason" | "state"; message: string };

/** Why this resignation cannot be given as it stands, or null. */
export function resignationRefusal(x: { today: string; lastDay: string; reason: string; waiting: boolean; exitUnderWay: boolean }): ResignationCheck | null {
  if (x.exitUnderWay) return { field: "state", message: "HR has already recorded your leaving. Talk to HR if something about it is wrong." };
  if (x.waiting) return { field: "state", message: "You have already given a resignation and it is waiting for HR. Withdraw it first to give a new one." };
  if (!DATE.test(x.lastDay)) return { field: "lastDay", message: "Enter the day you intend to leave" };
  if (x.lastDay < x.today) return { field: "lastDay", message: "The last day can’t be in the past" };
  if (x.reason.trim().length < 3) return { field: "reason", message: "Say why you are leaving" };
  return null;
}

/** What a leaver is told about the notice they are giving, against the standard. */
export function noticeLine(givenOn: string, lastDay: string, standardDays: number): string {
  const days = noticeGiven(givenOn, lastDay);
  if (standardDays <= 0) return `${days} day${days === 1 ? "" : "s"} of notice.`;
  if (days >= standardDays) return `${days} days of notice — the company’s standard is ${standardDays}.`;
  return `${days} day${days === 1 ? "" : "s"} of notice — the company’s standard is ${standardDays}. HR will tell you what that means for you; nothing is deducted automatically.`;
}

/** Management has approved it: until then the figures are a draft and are not the leaver's to read. */
export const statementOpenToLeaver = (x: { lines: FnfLineLike[] | null; approvedAt: Date | string | null }): boolean => !!x.lines && !!x.approvedAt;

/** A short stable signature of what a statement says, so "seen" lapses when HR changes it. */
export function statementHash(lines: FnfLineLike[] | null): string {
  const text = JSON.stringify((lines ?? []).map((l) => [l.key, l.kind, l.paise]));
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export const seenCurrent = (x: { seenHash: string | null; lines: FnfLineLike[] | null }): boolean => !!x.seenHash && x.seenHash === statementHash(x.lines);

/** Why a question cannot be raised now, or null. One open at a time keeps HR's list honest. */
export function disputeRefusal(x: { body: string; open: boolean; settled: boolean }): ResignationCheck | null {
  if (x.body.trim().length < 5) return { field: "reason", message: "Say what you would like HR to look at" };
  if (x.body.length > 2000) return { field: "reason", message: "Keep it under 2,000 characters" };
  if (x.open) return { field: "state", message: "You already have a question with HR. Wait for the answer, or add to it once it is answered." };
  return null;
}

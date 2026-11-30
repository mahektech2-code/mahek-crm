/* ---------------------------------------------------------------------------
 * UPLOAD & BULK FORWARD — the rules, pure.
 *
 * A finished poster goes, unchanged, to many people. MahekOne cannot put a
 * picture into somebody's WhatsApp chat — a web page can only open the chat —
 * so a forward is a list a person works through, and every status is what that
 * person said, never a delivery. Nothing here claims otherwise.
 * ------------------------------------------------------------------------- */

export const FORWARD_MAX = 200;
export const CAPTION_MAX = 1000;
export const TITLE_MAX = 80;

export const FORWARD_STATUSES = ["pending", "opened", "sent", "skipped"] as const;
export type ForwardStatus = (typeof FORWARD_STATUSES)[number];

export const STATUS_LABEL: Record<ForwardStatus, string> = {
  pending: "Not done yet",
  opened: "Chat opened — not counted as sent",
  sent: "Marked sent by you",
  skipped: "Skipped",
};

export function titleProblem(raw: string): string | null {
  const t = raw.trim();
  if (!t) return "needs a name";
  if (t.length > TITLE_MAX) return `must be ${TITLE_MAX} characters or fewer`;
  return null;
}

export function captionProblem(raw: string): string | null {
  return raw.length > CAPTION_MAX ? `The message can be at most ${CAPTION_MAX} characters.` : null;
}

/** One entry each, in the order given, order of first appearance kept. */
export function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = String(raw ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export type RecipientCheck = { ok: true; ids: string[] } | { ok: false; error: string };

/** What may be asked of a forward: at least one, at most FORWARD_MAX, no repeats counted twice. */
export function checkRecipientIds(ids: readonly string[]): RecipientCheck {
  const unique = uniqueIds(ids);
  if (!unique.length) return { ok: false, error: "Choose at least one recipient." };
  if (unique.length > FORWARD_MAX) return { ok: false, error: `At most ${FORWARD_MAX} recipients at a time — you chose ${unique.length}.` };
  return { ok: true, ids: unique };
}

/** Which of the chosen recipients already had this very picture forwarded by this person. */
export function alreadyForwarded(chosen: readonly string[], earlier: ReadonlySet<string>): { fresh: string[]; repeats: string[] } {
  const fresh: string[] = [];
  const repeats: string[] = [];
  for (const id of chosen) (earlier.has(id) ? repeats : fresh).push(id);
  return { fresh, repeats };
}

/**
 * Whether a person may move a recipient from one status to another. Going back
 * to pending is allowed (a mistaken tap); nothing here ever becomes "delivered".
 */
export function canMove(from: ForwardStatus, to: ForwardStatus): boolean {
  if (from === to) return false;
  return (FORWARD_STATUSES as readonly string[]).includes(to);
}

/* ------------------------------------------------------------------ where each person stands */

/** What is known about the company-number send to one person: Kapso's word, or that nobody knows. */
export type SendStatus = "pending" | "unknown" | "sent" | "delivered" | "read" | "failed";

/** Kapso has the message. Nothing else counts as sent by Kapso. */
export const SEND_CONFIRMED: readonly string[] = ["sent", "delivered", "read"];
/** While a send is one of these there is a live message to that person: no second one goes. */
export const SEND_LIVE: readonly string[] = ["pending", "unknown", ...SEND_CONFIRMED];
/** Error codes that mean "we never heard back", so the message may have gone. */
export const UNSURE_CODES: readonly string[] = ["unreachable", "no_id", "server_error"];

/** A send's row read as one of those: an unanswered failure, or one left half way, is "unknown" and not "failed". */
export function sendStatusOf(status: string | null, errorCode: string | null, stale: boolean): SendStatus {
  if (status === "failed") return errorCode && UNSURE_CODES.includes(errorCode) ? "unknown" : "failed";
  if (status === "pending" || !status) return stale ? "unknown" : "pending";
  return status as SendStatus;
}

export const BUCKETS = ["left", "incomplete", "sent", "failed", "skipped"] as const;
export type Bucket = (typeof BUCKETS)[number];
export const BUCKET_LABEL: Record<Bucket, string> = { left: "Not done yet", incomplete: "Not confirmed", sent: "Sent", failed: "Not sent", skipped: "Skipped" };

/**
 * Which tab somebody sits under, from what the person marked AND what Kapso
 * said. "Sent" needs one of the two to say so: an opened chat, or a send Kapso
 * never answered about, is "Not confirmed" and never "Sent".
 */
export function bucketOf(status: ForwardStatus, send: SendStatus | null): Bucket {
  if (send && SEND_CONFIRMED.includes(send)) return "sent";
  if (status === "sent") return "sent";
  if (status === "skipped") return "skipped";
  if (status === "opened" || send === "unknown" || send === "pending") return "incomplete";
  if (send === "failed") return "failed";
  return "left";
}

/**
 * May the company number send to them: "yes", and "select all" takes them;
 * "warn", only when ticked by hand, because they may already have it from the
 * opened chat; "no".
 */
export function pickable(status: ForwardStatus, send: SendStatus | null): "yes" | "warn" | "no" {
  if (send && SEND_LIVE.includes(send)) return "no";
  if (status === "sent" || status === "skipped") return "no";
  return status === "opened" ? "warn" : "yes";
}

/** The most one press of Send carries. */
export const SEND_BATCH = 50;

export type Tally = Record<ForwardStatus, number> & { total: number };

export function tally(statuses: readonly ForwardStatus[]): Tally {
  const t: Tally = { pending: 0, opened: 0, sent: 0, skipped: 0, total: statuses.length };
  for (const s of statuses) t[s] += 1;
  return t;
}

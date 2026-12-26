/* ---------------------------------------------------------------------------
 * RATE OUR SERVICE AFTER DELIVERY — the rules. PURE and client-safe: the
 * customer's card, the staff tab and the save all read these.
 *
 * One rating per order, from the BILLING party only, once the WHOLE order is
 * delivered, for a window of days after it, editable for a few hours.
 * ------------------------------------------------------------------------- */

export const RATING_REASONS = [
  { code: "late", label: "Late delivery" },
  { code: "damaged", label: "Damaged" },
  { code: "short", label: "Short quantity" },
  { code: "wrong_item", label: "Wrong item" },
  { code: "behaviour", label: "Behaviour" },
  { code: "not_received", label: "Not received" },
] as const;

export type RatingReason = (typeof RATING_REASONS)[number]["code"];

export const RATING_COMMENT_MAX = 500;

export function ratingReasonLabel(code: string): string {
  return RATING_REASONS.find((r) => r.code === code)?.label ?? code;
}

export type RatingPolicy = { enabled: boolean; windowDays: number; editHours: number; lowStars: number };

export type StoredRating = { stars: number; reasons: string[]; comment: string | null; createdAt: Date };

/** `new`: not rated yet. `edit`: rated, still changeable. `read`: rated, final. */
export type RatingMode = "new" | "edit" | "read";

function addCalendarDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * What the tracking page draws — or null for no rating box at all. `wholly` is
 * the whole order delivered (every line left, every shipment closed); a
 * delivery reopened makes it false again, which hides the card and keeps the
 * rating.
 */
export function ratingState(f: {
  policy: RatingPolicy;
  view: "full" | "delivery";
  wholly: boolean;
  /** The calendar day the order finished arriving. */
  deliveredDay: string | null;
  today: string;
  existing: StoredRating | null;
  now: Date;
}): { mode: RatingMode; editableUntil: string | null } | null {
  if (!f.policy.enabled || f.view !== "full" || !f.wholly || !f.deliveredDay) return null;
  if (f.today > addCalendarDays(f.deliveredDay, f.policy.windowDays)) return null;
  if (!f.existing) return { mode: "new", editableUntil: null };
  const until = new Date(f.existing.createdAt.getTime() + f.policy.editHours * 3600_000);
  return f.now < until ? { mode: "edit", editableUntil: until.toISOString() } : { mode: "read", editableUntil: null };
}

export type RatingInput = { stars: number; reasons: string[]; comment: string | null };

/**
 * A submission as it arrives from a public page, made safe: whole stars 1 to 5,
 * known reasons only and none on a good rating, the comment trimmed and capped.
 */
export function cleanRating(raw: unknown, lowStars: number): RatingInput | { error: string } {
  const r = (raw ?? {}) as { stars?: unknown; reasons?: unknown; comment?: unknown };
  const stars = Number(r.stars);
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) return { error: "Please tap 1 to 5 stars." };
  const known = new Set<string>(RATING_REASONS.map((x) => x.code));
  const reasons = stars <= lowStars && Array.isArray(r.reasons) ? [...new Set(r.reasons.filter((x): x is string => typeof x === "string" && known.has(x)))] : [];
  const comment = typeof r.comment === "string" ? r.comment.trim().slice(0, RATING_COMMENT_MAX) || null : null;
  return { stars, reasons, comment };
}

/** Told once: the first time an order's rating is low, not on every edit of a low one. */
export function tellsAsLow(stars: number, before: number | null, lowStars: number): boolean {
  return stars <= lowStars && (before === null || before > lowStars);
}

/** The complaint a low rating is raised as, by the first reason given. */
export function complaintCategoryForRating(reasons: string[]): string {
  const by: Record<string, string> = {
    late: "Delivery Delay",
    damaged: "Leakage / Packaging",
    short: "Short Quantity",
    wrong_item: "Wrong Product",
    behaviour: "Sales Service",
    not_received: "Transport Issue",
  };
  return by[reasons[0] ?? ""] ?? "Sales Service";
}

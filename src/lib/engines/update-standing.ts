/**
 * WHERE EACH SALESMAN STANDS ON THE RELEASE BEING ANNOUNCED.
 *
 * The Salesman App raises the update sheet by itself, at a safe moment, and a
 * salesman may say "Remind me later" (`mbos-app/src/engines/update-moment.ts`).
 * The phone reports what it last decided on every request
 * (`x-mbos-update-state`), and App releases turns that, the build the phone
 * runs and when it was last heard from into one line per person: updated,
 * said later (and how often), waiting — on the road, at a shop — or not seen.
 *
 * Pure: the header is parsed here and the standing decided here, so the whole
 * of it is tested without a database.
 */

/** Why the phone did not show the sheet — the handset's own words for it. */
export const UPDATE_WAITS = [
  "nothing",
  "reminded",
  "not-yet",
  "not-in-rollout",
  "at-shop",
  "travelling",
  "moving",
  "busy",
] as const;
export type UpdateWait = (typeof UPDATE_WAITS)[number];

/** What the phone sends. Short keys: it rides on every request. */
export type UpdateState = {
  /** The version on offer, or "restart" for an over-the-air bundle. */
  v: string | null;
  /** How many times he has said "Remind me later" to that version. */
  later: number;
  /** Why the sheet was not shown at the last look. Null: it was shown. */
  wait: UpdateWait | null;
  /** Until when "later" holds, epoch ms. */
  remindAt: number | null;
  /** When the sheet was last put in front of him, epoch ms. */
  shownAt: number | null;
};

const MAX_HEADER = 400;

function finite(n: unknown): number | null {
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/**
 * Read the header suspiciously: it is free text from a device. Anything that
 * is not the shape answers null and is not stored.
 */
export function parseUpdateState(header: string | null): UpdateState | null {
  if (!header || header.length > MAX_HEADER * 3) return null;
  let raw = header;
  try {
    raw = decodeURIComponent(header);
  } catch {
    return null;
  }
  if (raw.length > MAX_HEADER) return null;
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const r = o as Record<string, unknown>;
  const v = typeof r.v === "string" ? r.v.replace(/[^\w.+-]/g, "").slice(0, 24) || null : null;
  const later = finite(r.later);
  const wait = typeof r.wait === "string" && (UPDATE_WAITS as readonly string[]).includes(r.wait) ? (r.wait as UpdateWait) : null;
  return {
    v,
    later: later == null ? 0 : Math.max(0, Math.min(999, Math.floor(later))),
    wait,
    remindAt: finite(r.remindAt),
    shownAt: finite(r.shownAt),
  };
}

/** "1.20.0" against "1.9.3", numerically. Unreadable sorts lowest. */
function compare(a: string, b: string): number {
  const parse = (s: string) => (/^\d+(\.\d+)*$/.test(s) ? s.split(".").map(Number) : null);
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** After this many "later"s the office should pick up the phone. */
export const CALL_AFTER_LATERS = 4;
/** Quieter than this and the phone is "not seen", whatever it last said. */
export const NOT_SEEN_MS = 24 * 3_600_000;

export type StandingKind = "updated" | "later" | "waiting" | "asked" | "not-seen" | "behind" | "unknown";

export type Standing = {
  kind: StandingKind;
  /** The few words in the Status column. */
  label: string;
  /** What follows them, in plain words. Empty when there is nothing to add. */
  detail: string;
  tone: "ok" | "warn" | "danger" | "info" | "muted";
};

const WAIT_WORDS: Record<UpdateWait, string> = {
  nothing: "",
  reminded: "",
  "not-yet": "before the start time",
  "not-in-rollout": "not in the first share",
  "at-shop": "at a shop",
  travelling: "on the road",
  moving: "on the road",
  busy: "in the middle of something",
};

/**
 * `version` is what the phone runs (the version half of its build label);
 * `release` the version being announced. `fmtTime` prints an epoch in the
 * office's zone — passed in, so this stays pure.
 */
export function updateStanding(input: {
  version: string | null;
  release: string;
  state: UpdateState | null;
  lastHeardAt: number | null;
  now: number;
  fmtTime: (ms: number) => string;
  fmtAgo: (ms: number) => string;
}): Standing {
  const { version, release, state, lastHeardAt, now } = input;
  if (version && compare(version, release) >= 0) return { kind: "updated", label: "Updated", detail: "", tone: "ok" };
  if (lastHeardAt == null || now - lastHeardAt > NOT_SEEN_MS) {
    return {
      kind: "not-seen",
      label: "Not seen",
      detail: lastHeardAt == null ? "this phone has never synced" : `phone last synced ${input.fmtAgo(lastHeardAt)}`,
      tone: "muted",
    };
  }
  /* A phone too old to report, or one that has not looked since the release
     went up: all that is known is that it is behind. */
  if (!state || state.v !== release) {
    return { kind: version ? "behind" : "unknown", label: version ? "Not asked yet" : "Not reported", detail: "", tone: "muted" };
  }
  if (state.later > 0 && state.remindAt != null && state.remindAt > now) {
    const times = state.later === 1 ? "Said later" : `Said later ${state.later} times`;
    if (state.later >= CALL_AFTER_LATERS) return { kind: "later", label: times, detail: "call him", tone: "danger" };
    return { kind: "later", label: times, detail: `asks again ${input.fmtTime(state.remindAt)}`, tone: "warn" };
  }
  if (state.wait && state.wait !== "nothing" && state.wait !== "reminded") {
    return { kind: "waiting", label: "Waiting", detail: WAIT_WORDS[state.wait], tone: "info" };
  }
  if (state.later >= CALL_AFTER_LATERS) {
    return { kind: "later", label: `Said later ${state.later} times`, detail: "call him", tone: "danger" };
  }
  return { kind: "asked", label: "Asked", detail: state.shownAt ? `last asked ${input.fmtAgo(state.shownAt)}` : "", tone: "info" };
}

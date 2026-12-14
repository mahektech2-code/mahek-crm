/* ---------------------------------------------------------------------------
 * A SERVER ERROR, MADE INTO SOMETHING THAT CAN BE KEPT.
 *
 * "This screen could not be drawn" shows a code (Next's digest) and nothing
 * else, on purpose: the error itself may hold anything. The error was only
 * ever written to the container's console, and every deploy replaces the
 * container, so a code somebody quoted from yesterday could not be looked up
 * by anyone. `lib/server-errors.ts` now keeps each one in `server_errors`, and
 * Admin Console → Server errors looks a code up.
 *
 * This file decides WHAT is kept, and is pure so it is tested without a
 * database: the digest, the name, the message and the stack, each cut to a
 * length, with the parameters of a failed query taken out (Drizzle prints
 * them on a "params:" line, and they can be a phone number, an OTP hash or a
 * password hash), and Next's own control flow — a redirect, a 404 — refused,
 * because those are not faults.
 * ------------------------------------------------------------------------- */

export const MAX_MESSAGE = 2000;
export const MAX_STACK = 8000;
export const MAX_PATH = 500;

export type ShapedServerError = {
  digest: string;
  name: string;
  message: string;
  stack: string | null;
  cause: string | null;
};

/** Digests Next uses for control flow rather than for a fault. */
const CONTROL_FLOW = /^(NEXT_(REDIRECT|NOT_FOUND|HTTP_ERROR_FALLBACK)|BAILOUT_TO_CLIENT_SIDE_RENDERING|DYNAMIC_SERVER_USAGE|NEXT_PRERENDER_INTERRUPTED|HANGING_PROMISE_REJECTION)/;

/** Drop every "params: …" line a failed query carries, and cut to a length. */
export function scrub(text: string, max: number): string {
  const kept = text
    .split("\n")
    .filter((line) => !/^\s*params:/.test(line))
    .join("\n")
    .trim();
  return kept.length > max ? `${kept.slice(0, max - 1)}…` : kept;
}

function text(v: unknown): string {
  if (v instanceof Error) return v.message;
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/**
 * The thrown value as a row, or null when it is not one to keep: no digest
 * (nobody was shown a code to quote) or Next's own control flow.
 */
export function shapeServerError(err: unknown): ShapedServerError | null {
  const digest =
    typeof err === "object" && err !== null && "digest" in err && (err as { digest?: unknown }).digest != null
      ? String((err as { digest: unknown }).digest)
      : null;
  if (!digest || CONTROL_FLOW.test(digest)) return null;
  const e = err instanceof Error ? err : null;
  const cause = e && "cause" in e && e.cause != null ? scrub(text(e.cause), MAX_MESSAGE) : null;
  return {
    digest: digest.slice(0, 100),
    name: (e?.name ?? typeof err).slice(0, 100),
    message: scrub(text(err), MAX_MESSAGE),
    stack: e?.stack ? scrub(e.stack, MAX_STACK) : null,
    cause: cause || null,
  };
}

/** The session id from a Cookie header, to say whose screen it was. Never stored itself. */
export function sessionIdFromCookie(header: string | string[] | undefined, name: string): string | null {
  const raw = Array.isArray(header) ? header.join("; ") : header;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim();
      return v ? decodeURIComponent(v) : null;
    }
  }
  return null;
}

/**
 * One error, raised by one screen, is reported for each pass that rendered it.
 * Keep the first and drop the repeats a few seconds behind it — and stop
 * altogether past a ceiling a minute, so a screen failing in a loop cannot
 * fill the table. Pure: the caller holds the state and the clock.
 */
export function shouldRecord(
  state: { recent: Map<string, number>; windowStart: number; inWindow: number },
  key: string,
  now: number,
  opts = { repeatMs: 5_000, perMinute: 120 },
): boolean {
  if (now - state.windowStart >= 60_000) {
    state.windowStart = now;
    state.inWindow = 0;
    for (const [k, at] of state.recent) if (now - at >= opts.repeatMs) state.recent.delete(k);
  }
  const last = state.recent.get(key);
  if (last != null && now - last < opts.repeatMs) return false;
  if (state.inWindow >= opts.perMinute) return false;
  state.recent.set(key, now);
  state.inWindow += 1;
  return true;
}

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getConfig } from "@/lib/config/store";
import { SESSION_COOKIE } from "@/lib/auth";
import { recordOccurrence } from "@/lib/server-errors";
import { MAX_MESSAGE, MAX_PATH, MAX_STACK, scrub, shouldRecord } from "@/lib/engines/server-error-shape";

/* ---------------------------------------------------------------------------
 * WHAT BROKE IN A BROWSER, sent back by `components/shell/error-reporter.tsx`.
 *
 * A screen that throws after it loads, a button whose handler fails, a
 * promise nobody caught: the browser shows the person an error screen with no
 * code (or nothing at all), and until now nothing anywhere recorded it. Kept
 * beside the server's errors and grouped into the same problems.
 *
 * Open to anybody, signed in or not (a page that breaks before sign-in is
 * still ours), so it is suspicious: a small body, a shape, a ceiling a minute
 * per caller and per process, and nothing it says is trusted for more than a
 * row. The person is read from the session cookie by the database, never from
 * the body. Answers 204 whatever happens — a reporter must never retry into a
 * failing server.
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";

const MAX_BODY = 24_000;

const bodySchema = z.object({
  kind: z.enum(["boundary", "window", "rejection"]),
  name: z.string().max(100).optional(),
  message: z.string().max(4000),
  stack: z.string().max(16_000).optional(),
  componentStack: z.string().max(8000).optional(),
  path: z.string().max(1000),
  build: z.string().max(64).optional(),
});

const perCaller = new Map<string, { start: number; n: number }>();
const perProcess = { recent: new Map<string, number>(), windowStart: 0, inWindow: 0 };

function allow(caller: string, now: number): boolean {
  const c = perCaller.get(caller);
  if (!c || now - c.start >= 60_000) {
    perCaller.set(caller, { start: now, n: 1 });
    if (perCaller.size > 5_000) for (const [k, v] of perCaller) if (now - v.start >= 60_000) perCaller.delete(k);
    return true;
  }
  c.n += 1;
  return c.n <= 20;
}

export async function POST(request: NextRequest) {
  const done = new NextResponse(null, { status: 204 });
  try {
    if (!(await getConfig())["errorFix.browserErrors"]) return done;
    const raw = await request.text();
    if (raw.length > MAX_BODY) return done;
    const parsed = bodySchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return done;
    const b = parsed.data;

    const sessionId = request.cookies.get(SESSION_COOKIE)?.value ?? null;
    const caller = sessionId ?? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "anon";
    const now = Date.now();
    if (!allow(caller, now)) return done;
    /* 300 a minute across everybody: a broken release must not turn the table into the outage. */
    if (!shouldRecord(perProcess, `${b.message.slice(0, 200)}|${caller}`, now, { repeatMs: 5_000, perMinute: 300 })) return done;

    const path = b.path.split("#")[0].split("?")[0].slice(0, MAX_PATH);
    const stack = [b.stack, b.componentStack ? `Component stack:${b.componentStack}` : null].filter(Boolean).join("\n");
    await recordOccurrence({
      origin: "browser",
      digest: null,
      method: null,
      path,
      routePath: null,
      routeType: b.kind,
      renderSource: null,
      sessionId,
      userAgent: request.headers.get("user-agent")?.slice(0, 300) ?? null,
      name: (b.name || "Error").slice(0, 100),
      message: scrub(b.message, MAX_MESSAGE),
      stack: stack ? scrub(stack, MAX_STACK) : null,
      cause: null,
      build: b.build && /^[\w-]{3,64}$/.test(b.build) ? b.build : null,
    });
  } catch {
    /* A report that cannot be read is dropped; nothing is said back. */
  }
  return done;
}

import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { SESSION_COOKIE } from "@/lib/auth";
import { MAX_PATH, sessionIdFromCookie, shapeServerError, shouldRecord } from "@/lib/engines/server-error-shape";
import { fingerprintOf, problemTitle } from "@/lib/engines/error-autofix";

/* ---------------------------------------------------------------------------
 * KEEPING THE ERROR BEHIND A CODE — and every other error MahekOne catches.
 *
 * Called from `onRequestError` in `src/instrumentation.ts` for every error the
 * server caught while drawing a screen, answering a route or running a Server
 * Action, and from `/api/client-errors` for what broke in a browser. The error
 * went only to the container's console before, which every deploy throws
 * away, so "Quote this when you report it" gave a code nobody could look up.
 * What is kept is decided in `engines/server-error-shape.ts`.
 *
 * Each occurrence is filed under its PROBLEM (`error_problems`, one row per
 * fault, by `fingerprintOf`) in the same statement, and the fix loop is woken
 * off the request path (`error-autofix-service.ts`) — it decides whether the
 * problem is ready to read, came back after a fix, or needs nothing.
 *
 * Nothing here may throw into the request it observes, and a database that is
 * itself the fault must not be asked twice for each error: one statement,
 * caught, and given up on after three seconds.
 * ------------------------------------------------------------------------- */

const throttle = { recent: new Map<string, number>(), windowStart: 0, inWindow: 0 };

type RequestInfo = { path?: string; method?: string; headers?: Record<string, string | string[] | undefined> };
type ContextInfo = { routePath?: string; routeType?: string; renderSource?: string };

export type Occurrence = {
  origin: "server" | "browser";
  digest: string | null;
  method: string | null;
  path: string | null;
  routePath: string | null;
  routeType: string | null;
  renderSource: string | null;
  sessionId: string | null;
  userAgent: string | null;
  name: string;
  message: string;
  stack: string | null;
  cause: string | null;
  build: string | null;
};

/** From `onRequestError`. */
export async function recordServerError(err: unknown, request: RequestInfo, context: ContextInfo): Promise<void> {
  try {
    const shaped = shapeServerError(err);
    if (!shaped) return;
    const ua = request.headers?.["user-agent"];
    await recordOccurrence({
      origin: "server",
      digest: shaped.digest,
      method: request.method ?? null,
      path: request.path ? request.path.slice(0, MAX_PATH) : null,
      routePath: context.routePath ?? null,
      routeType: context.routeType ?? null,
      renderSource: context.renderSource ?? null,
      sessionId: sessionIdFromCookie(request.headers?.cookie, SESSION_COOKIE),
      userAgent: typeof ua === "string" ? ua.slice(0, 300) : null,
      name: shaped.name,
      message: shaped.message,
      stack: shaped.stack,
      cause: shaped.cause,
      build: process.env.MAHEK_BUILD ?? null,
    });
  } catch (e) {
    console.error("[server-errors] could not record:", e instanceof Error ? e.message : e);
  }
}

/**
 * Files one occurrence under its problem, in ONE statement, and wakes the fix
 * loop. Never throws.
 */
export async function recordOccurrence(o: Occurrence): Promise<void> {
  try {
    const key = `${o.origin}|${o.digest ?? o.message.slice(0, 200)}|${o.path ?? ""}`;
    if (!shouldRecord(throttle, key, Date.now())) return;
    const fingerprint = fingerprintOf({ origin: o.origin, routePath: o.routePath, path: o.path, name: o.name, message: o.message, cause: o.cause });
    const title = problemTitle({ name: o.name, message: o.message, cause: o.cause });
    const userSql = o.sessionId ? sql`(select s.user_id from sessions s where s.id = ${o.sessionId})` : sql`null`;

    const write = db.execute(sql`
      with p as (
        insert into error_problems (fingerprint, origin, title, route_path, occurrences, first_build, last_build)
        values (${fingerprint}, ${o.origin}, ${title}, ${o.routePath}, 1, ${o.build}, ${o.build})
        on conflict (fingerprint) do update
          set occurrences = error_problems.occurrences + 1,
              last_seen_at = now(),
              last_build = coalesce(excluded.last_build, error_problems.last_build),
              route_path = coalesce(error_problems.route_path, excluded.route_path),
              updated_at = now()
        returning id, muted_at
      ),
      e as (
        insert into server_errors
          (digest, origin, fingerprint, problem_id, method, path, route_path, route_type, render_source,
           user_id, user_agent, name, message, stack, cause, build)
        select ${o.digest}, ${o.origin}, ${fingerprint}, p.id, ${o.method}, ${o.path}, ${o.routePath},
               ${o.routeType}, ${o.renderSource}, ${userSql}, ${o.userAgent}, ${o.name}, ${o.message},
               ${o.stack}, ${o.cause}, ${o.build}
          from p
        returning id
      )
      select p.id, p.muted_at from p`);

    /* A database that is itself the fault must not hold the error page up:
       wait three seconds at most, and a late failure is still caught. */
    const settled = write.then(
      (rows) => ({ rows: rows as unknown as Array<{ id: number | string; muted_at: unknown }> }),
      (e: unknown) => ({ error: e }),
    );
    const late = new Promise<{ error: Error }>((resolve) => setTimeout(() => resolve({ error: new Error("timed out") }), 3_000).unref?.());
    const out = await Promise.race([settled, late]);
    if ("error" in out) throw out.error;

    const row = out.rows[0];
    if (row && !row.muted_at) {
      const problemId = Number(row.id);
      /* Off the request path: the person waiting for the error page does not wait for a model. */
      void import("@/lib/services/error-autofix-service")
        .then((m) => m.wakeProblem(problemId))
        .catch((e) => console.error("[error-autofix] wake failed:", e instanceof Error ? e.message : e));
    }
  } catch (e) {
    /* The error itself is still on the console, where Next printed it. */
    console.error("[server-errors] could not record:", e instanceof Error ? e.message : e);
  }
}

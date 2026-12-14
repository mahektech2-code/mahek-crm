import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { SESSION_COOKIE } from "@/lib/auth";
import { MAX_PATH, sessionIdFromCookie, shapeServerError, shouldRecord } from "@/lib/engines/server-error-shape";

/* ---------------------------------------------------------------------------
 * KEEPING THE ERROR BEHIND A CODE.
 *
 * Called from `onRequestError` in `src/instrumentation.ts` for every error the
 * server caught while drawing a screen, answering a route or running a Server
 * Action. The error went only to the container's console before, which every
 * deploy throws away, so "Quote this when you report it" gave a code nobody
 * could look up. What is kept is decided in `engines/server-error-shape.ts`.
 *
 * Nothing here may throw into the request it observes, and a database that is
 * itself the fault must not be asked twice for each error: one insert, caught.
 * ------------------------------------------------------------------------- */

const throttle = { recent: new Map<string, number>(), windowStart: 0, inWindow: 0 };

type RequestInfo = { path?: string; method?: string; headers?: Record<string, string | string[] | undefined> };
type ContextInfo = { routePath?: string; routeType?: string; renderSource?: string };

export async function recordServerError(err: unknown, request: RequestInfo, context: ContextInfo): Promise<void> {
  try {
    const shaped = shapeServerError(err);
    if (!shaped) return;
    if (!shouldRecord(throttle, `${shaped.digest}|${request.path ?? ""}`, Date.now())) return;
    const sessionId = sessionIdFromCookie(request.headers?.cookie, SESSION_COOKIE);
    const path = request.path ? request.path.slice(0, MAX_PATH) : null;
    const insert = db.execute(sql`
      insert into server_errors
        (digest, method, path, route_path, route_type, render_source, user_id, name, message, stack, cause, build)
      values (
        ${shaped.digest}, ${request.method ?? null}, ${path}, ${context.routePath ?? null},
        ${context.routeType ?? null}, ${context.renderSource ?? null},
        ${sessionId ? sql`(select s.user_id from sessions s where s.id = ${sessionId})` : null},
        ${shaped.name}, ${shaped.message}, ${shaped.stack}, ${shaped.cause}, ${process.env.MAHEK_BUILD ?? null}
      )`);
    /* A database that is itself the fault must not hold the error page up:
       wait three seconds at most, and a late failure is still caught. */
    const settled = insert.then(
      () => null,
      (e: unknown) => e,
    );
    const late = new Promise<Error>((resolve) => setTimeout(() => resolve(new Error("timed out")), 3_000).unref?.());
    const failure = await Promise.race([settled, late]);
    if (failure) throw failure;
  } catch (e) {
    /* The error itself is still on the console, where Next printed it. */
    console.error("[server-errors] could not record:", e instanceof Error ? e.message : e);
  }
}

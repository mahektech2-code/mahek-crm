import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { asDate } from "@/lib/business-date";

/* ---------------------------------------------------------------------------
 * The reads behind Admin Console → Server errors: look a quoted code up, the
 * latest errors, and the ones that keep coming back. Written by
 * `lib/server-errors.ts`.
 * ------------------------------------------------------------------------- */

export type ServerErrorRow = {
  id: number;
  digest: string;
  occurredAt: Date;
  method: string | null;
  path: string | null;
  routePath: string | null;
  routeType: string | null;
  userName: string | null;
  name: string | null;
  message: string | null;
  stack: string | null;
  cause: string | null;
  build: string | null;
};

export type FrequentServerError = {
  digest: string;
  routePath: string | null;
  message: string | null;
  times: number;
  people: number;
  lastAt: Date;
};

type Raw = Record<string, unknown>;
const many = async (q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as Raw[];
const str = (v: unknown) => (v == null ? null : String(v));

/**
 * A code as a person quotes it: digits, perhaps with Next's "@E123" suffix.
 * Spaces and anything else typed around it are dropped.
 */
export function normaliseCode(raw: string | undefined | null): string | null {
  const code = (raw ?? "").trim().replace(/[^\w@-]/g, "");
  return code ? code.slice(0, 100) : null;
}

/** The newest errors, or every error carrying one code. At most 100. */
export async function serverErrors(code: string | null): Promise<ServerErrorRow[]> {
  const list = await many(sql`
    select e.id, e.digest, e.occurred_at, e.method, e.path, e.route_path, e.route_type,
           u.name as user_name, e.name, e.message, e.stack, e.cause, e.build
      from server_errors e
      left join users u on u.id = e.user_id
     ${code ? sql`where e.digest = ${code} or e.digest like ${`${code}@%`}` : sql``}
     order by e.occurred_at desc
     limit 100`);
  return list.map((r) => ({
    id: Number(r.id),
    digest: String(r.digest),
    occurredAt: asDate(r.occurred_at) ?? new Date(0),
    method: str(r.method),
    path: str(r.path),
    routePath: str(r.route_path),
    routeType: str(r.route_type),
    userName: str(r.user_name),
    name: str(r.name),
    message: str(r.message),
    stack: str(r.stack),
    cause: str(r.cause),
    build: str(r.build),
  }));
}

/** The errors that keep coming back this week, by code and screen. */
export async function frequentServerErrors(): Promise<FrequentServerError[]> {
  const list = await many(sql`
    select e.digest, e.route_path, min(e.message) as message, count(*)::int as times,
           count(distinct e.user_id)::int as people, max(e.occurred_at) as last_at
      from server_errors e
     where e.occurred_at > now() - interval '7 days'
     group by e.digest, e.route_path
     order by count(*) desc, max(e.occurred_at) desc
     limit 10`);
  return list.map((r) => ({
    digest: String(r.digest),
    routePath: str(r.route_path),
    message: str(r.message),
    times: Number(r.times),
    people: Number(r.people),
    lastAt: asDate(r.last_at) ?? new Date(0),
  }));
}

/** The figures above the screen. */
export async function serverErrorCounts(): Promise<{ day: number; week: number; codes: number; screens: number }> {
  const [r] = await many(sql`
    select count(*) filter (where occurred_at > now() - interval '24 hours')::int as day,
           count(*)::int as week,
           count(distinct digest)::int as codes,
           count(distinct route_path)::int as screens
      from server_errors
     where occurred_at > now() - interval '7 days'`);
  return { day: Number(r?.day ?? 0), week: Number(r?.week ?? 0), codes: Number(r?.codes ?? 0), screens: Number(r?.screens ?? 0) };
}

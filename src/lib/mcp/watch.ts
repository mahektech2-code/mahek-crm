import "server-only";
import { and, isNotNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, mcpAuthCodes, mcpCalls, mcpPreviews } from "@/db/schema";
import { ADMIN } from "@/lib/admin-routes";
import { getConfig } from "@/lib/config/store";
import { notifyEvent } from "@/lib/notify-event";
import { today } from "@/lib/recompute";
import { randomUUID } from "node:crypto";
import { detectUnusual, type PersonUse } from "./unusual";

/* ---------------------------------------------------------------------------
 * THE CONNECTOR'S HOURLY WATCH (`runHourly`): keep the request log to its
 * days, clear spent codes and previews, and tell the platform admins about
 * unusual use — once a day per person and kind (the notification's `kind` is
 * the mark, as the Wati quota alert does it).
 * ------------------------------------------------------------------------- */

export async function sweepConnector(): Promise<{ calls: number; codes: number; previews: number }> {
  const config = await getConfig();
  const keep = new Date(Date.now() - config["mcp.keepCallsDays"] * 86_400_000);
  const dayAgo = new Date(Date.now() - 86_400_000);
  const calls = await db.delete(mcpCalls).where(lt(mcpCalls.at, keep)).returning({ id: mcpCalls.id });
  const codes = await db.delete(mcpAuthCodes).where(or(lt(mcpAuthCodes.expiresAt, dayAgo), isNotNull(mcpAuthCodes.usedAt))).returning({ c: mcpAuthCodes.codeHash });
  const previews = await db.delete(mcpPreviews).where(and(lt(mcpPreviews.expiresAt, dayAgo))).returning({ t: mcpPreviews.tokenHash });
  return { calls: calls.length, codes: codes.length, previews: previews.length };
}

async function figures(day: string): Promise<PersonUse[]> {
  /* Text, cast: the window bounds as instants. */
  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const rows = (await db.execute(sql`
    with today_use as (
      select d.user_id, d.rows from mcp_daily d where d.day = ${day}::date and (d.rows > 0 or d.refused > 0)
    ),
    usual as (
      select d.user_id, avg(d.rows)::float as rows from mcp_daily d
      where d.day < ${day}::date and d.day >= ${day}::date - 14 and d.rows > 0
      group by d.user_id
    ),
    hour as (
      select c.user_id,
        count(*) filter (where c.refused)::int as refused,
        count(distinct c.args_hash) filter (where c.tool = 'get_customer')::int as customers
      from mcp_calls c where c.at > ${hourAgo}::timestamptz
      group by c.user_id
    ),
    places as (
      select c.user_id, count(distinct c.ip)::int as ips from mcp_calls c
      where c.at > ${dayAgo}::timestamptz and c.ip is not null group by c.user_id
    )
    select u.id as user_id, u.name as person,
      coalesce(t.rows, 0)::int as rows_today, coalesce(us.rows, 0)::float as rows_usual,
      coalesce(h.refused, 0)::int as refused_hour, coalesce(h.customers, 0)::int as customers_hour,
      coalesce(p.ips, 0)::int as ips_day
    from users u
    left join today_use t on t.user_id = u.id
    left join usual us on us.user_id = u.id
    left join hour h on h.user_id = u.id
    left join places p on p.user_id = u.id
    where t.user_id is not null or h.user_id is not null or p.user_id is not null
  `)) as unknown as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    userId: String(r.user_id),
    person: String(r.person),
    rowsToday: Number(r.rows_today),
    rowsUsual: Number(r.rows_usual),
    refusedHour: Number(r.refused_hour),
    customersHour: Number(r.customers_hour),
    ipsDay: Number(r.ips_day),
  }));
}

export async function watchConnector(): Promise<{ swept: Awaited<ReturnType<typeof sweepConnector>>; flagged: number }> {
  const swept = await sweepConnector();
  const day = await today();
  const found = detectUnusual(await figures(day));
  if (!found.length) return { swept, flagged: 0 };
  const admins = (await db.execute<{ id: string }>(sql`select id from users where role = 'admin' and active = true`)) as unknown as Array<{ id: string }>;
  let flagged = 0;
  for (const u of found) {
    const kind = `mcp-unusual:${day}:${u.kind}:${u.userId}`;
    const said = (await db.execute(sql`select 1 from notifications where kind = ${kind} limit 1`)) as unknown as unknown[];
    if (said.length) continue;
    await notifyEvent("platform.ai_assistant.unusual", {
      message: {
        kind,
        title: `AI assistant: unusual use by ${u.person}`,
        body: `${u.person} ${u.what}. Look at their requests on the AI connector page; you can block them there.`,
        href: ADMIN.connector,
      },
      to: { admins: admins.map((a) => a.id) },
    });
    await db.insert(auditLog).values({
      id: `aud_${randomUUID().slice(0, 12)}`,
      actorId: null,
      action: "mcp.alert",
      entityType: "user",
      entityId: u.userId,
      afterState: { person: u.person, what: u.what, kind: u.kind },
    });
    flagged++;
  }
  return { swept, flagged };
}

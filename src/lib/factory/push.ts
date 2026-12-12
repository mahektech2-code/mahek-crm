import "server-only";
import { after } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { getConfig } from "@/lib/config/store";
import { chunk, looksLikeExpoPushToken, RECEIPT_CHUNK, SEND_CHUNK } from "@/lib/mbos/push-rules";
import type { FactoryCtx } from "./server";
import { hearers, type Ring } from "./push-words";

/* ---------------------------------------------------------------------------
 * Ringing a Factory phone that is not open, through Expo's service.
 *
 * A COURTESY, ALWAYS. The job is already on the person's list and the decision
 * is already saved; every entry here runs after the answer has gone back and
 * swallows its own failures, so a push can never slow or fail the press it
 * rides on.
 *
 * A phone rings for whoever is signed in on it NOW. The token sits on the
 * phone's own row and moves with it when the next person signs in, because
 * most of these phones are shared at a station.
 * ------------------------------------------------------------------------- */

const SEND = "https://exp.host/--/api/v2/push/send";
const RECEIPTS = "https://exp.host/--/api/v2/push/getReceipts";
/** The app's own channel (`factory-mobile/src/native/push.ts`); Android rings only for a channel it knows. */
const CHANNEL = "work-v1";

const q = async <T>(s: ReturnType<typeof sql>) => (await db.execute(s)) as unknown as T[];
const list = (xs: readonly string[]) => sql.join(xs.map((x) => sql`${x}`), sql`, `);

/** The phone says which address it rings on, or that it no longer does. */
export async function keepPushToken(fc: FactoryCtx, deviceId: unknown, token: unknown): Promise<{ ok: boolean }> {
  const id = String(deviceId ?? "");
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return { ok: false };
  const t = typeof token === "string" && token.length <= 200 && looksLikeExpoPushToken(token) ? token : null;
  await db.transaction(async (tx) => {
    /* An app installed again has a new row and the same address: only the newest row may hold it, or one job rings twice. */
    if (t) await tx.execute(sql`update factory_devices set push_token = null, push_ticket = null where push_token = ${t} and id <> ${id}`);
    await tx.execute(sql`
      insert into factory_devices (id, user_id, godown_id, push_token) values (${id}, ${fc.user.id}, ${fc.godown.id}, ${t})
      on conflict (id) do update set user_id = excluded.user_id, godown_id = excluded.godown_id, push_token = excluded.push_token, push_ticket = null`);
  });
  return { ok: true };
}

const post = async (url: string, body: unknown) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  return (await r.json()) as { data?: unknown };
};

/**
 * Expo says an address is dead only in the receipt of an earlier message, so
 * each phone keeps the ticket of its last one and it is read before the next.
 */
async function dropDead(phones: { id: string; ticket: string | null }[]) {
  const asked = phones.filter((p) => p.ticket);
  const dead: string[] = [];
  for (const part of chunk(asked, RECEIPT_CHUNK)) {
    const got = ((await post(RECEIPTS, { ids: part.map((p) => p.ticket) }).catch(() => null))?.data ?? {}) as Record<string, { details?: { error?: string } }>;
    for (const p of part) if (got[p.ticket!]?.details?.error === "DeviceNotRegistered") dead.push(p.id);
  }
  if (dead.length) await db.execute(sql`update factory_devices set push_token = null, push_ticket = null where id in (${list(dead)})`);
  return new Set(dead);
}

async function ring(to: readonly string[], r: Ring) {
  if (!to.length || !(await getConfig())["erp.factory.push"]) return;
  const all = await q<{ id: string; token: string; ticket: string | null }>(sql`
    select id, push_token as token, push_ticket as ticket from factory_devices where push_token is not null and user_id in (${list(to)})`);
  if (!all.length) return;
  const dead = await dropDead(all);
  const phones = all.filter((p) => !dead.has(p.id));
  for (const part of chunk(phones, SEND_CHUNK)) {
    const tickets = ((await post(SEND, part.map((p) => ({ to: p.token, title: r.title, body: r.body, data: { open: r.open }, sound: "default", priority: "high", channelId: CHANNEL })))).data ?? []) as { status?: string; id?: string; message?: string; details?: { error?: string } }[];
    for (const [i, p] of part.entries()) {
      const t = tickets[i];
      const gone = t?.details?.error === "DeviceNotRegistered";
      if (t?.status !== "ok") console.warn("[factory push]", p.id, t?.details?.error ?? t?.message ?? "no ticket");
      await db.execute(gone ? sql`update factory_devices set push_token = null, push_ticket = null where id = ${p.id}` : sql`update factory_devices set push_ticket = ${t?.id ?? null} where id = ${p.id}`);
    }
  }
}

/** Ring these people about this, once the answer has gone back. `find` may read the database; returning null rings nobody. */
export async function ringAfter(fc: FactoryCtx, find: () => Promise<{ to: (string | null | undefined)[]; ring: Ring } | null>): Promise<void> {
  const job = async () => {
    try {
      const r = await find();
      if (r) await ring(hearers(r.to, fc.user.id), r.ring);
    } catch (e) {
      console.error("[factory push]", e instanceof Error ? e.message : e);
    }
  };
  try {
    after(job);
  } catch {
    /* Outside a request (a test, a script) there is nothing to run after. */
    await job();
  }
}

/** A job as a push says it: its department, what is made, when it is due and who is on it. */
export async function jobForPush(id: string) {
  const [t] = await q<{ id: string; proc: string; due: string; item: string | null; team: string[] }>(sql`
    select t.id, t.proc, t.due,
           coalesce(f.name, p.name, g.name) as item,
           array(select distinct m.user_id from factory_task_members m where m.task_id = t.id) as team
      from factory_tasks t
      left join product_formulations f on t.proc = 'mixing' and f.id = t.item
      left join finished_goods g on t.proc = 'filling' and g.id = split_part(t.item, ':', 1)
      left join products p on t.proc = 'packing' and p.id = t.item
     where t.id = ${id}`);
  return t ? { ...t, item: t.item ?? t.id } : null;
}

/** A review item as it was raised, and by whom. */
export async function reviewForPush(id: string) {
  const [it] = await q<{ kind: string; taskId: string; by: string | null }>(sql`select kind, task_id as "taskId", created_by_id as by from factory_reviews where id = ${id}`);
  return it ?? null;
}

/** Who a verdict on an SFG lot matters to: the crew that mixed it, and whoever is in charge of filling. */
export async function lotPeople(godownId: string, lot: string): Promise<string[]> {
  const r = await q<{ id: string }>(sql`
    select m.user_id as id from factory_task_members m join factory_tasks t on t.id = m.task_id
     where t.proc = 'mixing' and t.godown_id = ${godownId} and t.out->>'lot' = ${lot}
    union
    select user_id from factory_team_defaults where proc = 'filling' and role = 'owner'`);
  return r.map((x) => x.id);
}

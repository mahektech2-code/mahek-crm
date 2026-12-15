import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { APP_TIMEZONE } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import { notifyEvent } from "@/lib/notify-event";
import { ADMIN } from "@/lib/admin-routes";
import {
  admit,
  crossedThresholds,
  isBackground,
  laneOf,
  parsePercents,
  pauseAfter429,
  waitBeforeCall,
  WATI_PURPOSES,
  type WatiLane,
  type WatiPurpose,
} from "@/lib/engines/wati-budget";

/* ---------------------------------------------------------------------------
 * THE GATE EVERY WATI CALL GOES THROUGH — the state behind the rules in
 * `engines/wati-budget.ts`.
 *
 * One app container serves production, so the month's count, the ten-second
 * windows and any pause after a 429 are held in memory, with the month read
 * once from `wati_usage` and kept current by adding each call as it goes.
 * Counts are written once a minute (as `integration-usage.ts` does), so a busy
 * minute is one upsert per purpose. A restart re-reads the month and loses at
 * most a minute of counts: an under-count, which errs toward letting a
 * background read through, never toward refusing a send.
 *
 * Nothing here may throw into the call it guards.
 * ------------------------------------------------------------------------- */

type Tally = { calls: number; failures: number; refused: number };

const pending = new Map<WatiPurpose, Tally>();
const recent: Record<WatiLane, number[]> = { read: [], send: [] };
const pausedUntil: Record<WatiLane, number> = { read: 0, send: 0 };

let month: { key: string; total: number; background: number; loadedAt: number } | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

const MONTH_RELOAD_MS = 10 * 60_000;
/** A foreground call waits this long at most for its turn, then goes anyway and lets Wati answer. */
const FOREGROUND_MAX_WAIT_MS = 20_000;
/** A background call does not wait for a pause longer than this; it gives up for this run. */
const BACKGROUND_MAX_WAIT_MS = 15_000;

function monthKey(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: APP_TIMEZONE, year: "numeric", month: "2-digit" }).format(now);
}

async function loadMonth(): Promise<NonNullable<typeof month>> {
  const key = monthKey();
  if (month && month.key === key && Date.now() - month.loadedAt < MONTH_RELOAD_MS) return month;
  try {
    const [r] = (await db.execute<{ total: number; background: number }>(sql`
      with since as (select date_trunc('month', (now() at time zone ${APP_TIMEZONE}))::date as d)
      select greatest(
               (select coalesce(sum(calls), 0) from wati_usage, since where day >= since.d),
               (select coalesce(sum(calls), 0) from integration_usage, since where provider = 'wati' and day >= since.d)
             )::int as total,
             (select coalesce(sum(calls), 0) from wati_usage, since
               where day >= since.d and purpose in ('ticks', 'backfill'))::int as background`)) as unknown as Array<{
      total: number;
      background: number;
    }>;
    // What is counted in memory and not yet written is part of the month too.
    let unflushedTotal = 0;
    let unflushedBackground = 0;
    for (const [p, t] of pending) {
      unflushedTotal += t.calls;
      if (isBackground(p)) unflushedBackground += t.calls;
    }
    month = {
      key,
      total: (r?.total ?? 0) + unflushedTotal,
      background: (r?.background ?? 0) + unflushedBackground,
      loadedAt: Date.now(),
    };
  } catch {
    month = month && month.key === key ? { ...month, loadedAt: Date.now() } : { key, total: 0, background: 0, loadedAt: Date.now() };
  }
  return month;
}

function startFlushing() {
  if (timer) return;
  timer = setInterval(() => void flushWatiUsage(), 60_000);
  timer.unref?.();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Before a call: may it go, and if so, wait for its turn in the lane.
 * A refusal is only ever for background work.
 */
export async function beforeWatiCall(purpose: WatiPurpose): Promise<{ ok: true } | { ok: false; why: string }> {
  try {
    startFlushing();
    const config = await getConfig();
    const m = await loadMonth();
    const verdict = admit(purpose, m, {
      monthlyQuota: config["whatsapp.watiMonthlyQuota"],
      backgroundMonthlyCap: config["whatsapp.watiBackgroundMonthlyCap"],
      backgroundStopPercent: config["whatsapp.watiBackgroundStopPercent"],
    });
    if (!verdict.ok) return verdict;

    const lane = laneOf(purpose);
    const perTen = lane === "send" ? config["whatsapp.watiSendsPer10s"] : config["whatsapp.watiReadsPer10s"];
    const limit = isBackground(purpose) ? BACKGROUND_MAX_WAIT_MS : FOREGROUND_MAX_WAIT_MS;
    let waited = 0;
    for (;;) {
      const now = Date.now();
      recent[lane] = recent[lane].filter((t) => t > now - 10_000);
      const wait = waitBeforeCall({ now, recent: recent[lane], perTenSeconds: perTen, pausedUntil: pausedUntil[lane] });
      if (wait <= 0) break;
      if (waited + wait > limit) {
        if (isBackground(purpose)) return { ok: false, why: "Wati asked us to slow down; trying again next run" };
        break; // foreground goes anyway; Wati gives the answer
      }
      await sleep(wait);
      waited += wait;
    }
    recent[lane].push(Date.now());
    return { ok: true };
  } catch {
    return { ok: true };
  }
}

/** After a call: count it, and pause its lane if Wati said 429. */
export function afterWatiCall(purpose: WatiPurpose, status: number | null, retryAfter: string | null = null): void {
  try {
    const t = pending.get(purpose) ?? { calls: 0, failures: 0, refused: 0 };
    t.calls += 1;
    const failed = status === null || status >= 400;
    if (failed) t.failures += 1;
    if (status === 429) {
      t.refused += 1;
      const lane = laneOf(purpose);
      pausedUntil[lane] = Math.max(pausedUntil[lane], pauseAfter429(retryAfter, Date.now()));
    }
    pending.set(purpose, t);
    if (month && month.key === monthKey()) {
      month.total += 1;
      if (isBackground(purpose)) month.background += 1;
    }
  } catch {
    /* never in the way of the call */
  }
}

/** Write the minute's counts, then tell admins about any threshold newly crossed. */
export async function flushWatiUsage(): Promise<void> {
  if (pending.size === 0) return;
  const batch = [...pending.entries()];
  pending.clear();
  for (const [purpose, t] of batch) {
    try {
      await db.execute(sql`
        insert into wati_usage (day, purpose, calls, failures, refused, updated_at)
        values ((now() at time zone ${APP_TIMEZONE})::date, ${purpose}, ${t.calls}, ${t.failures}, ${t.refused}, now())
        on conflict (day, purpose) do update
          set calls = wati_usage.calls + excluded.calls,
              failures = wati_usage.failures + excluded.failures,
              refused = wati_usage.refused + excluded.refused,
              updated_at = now()`);
    } catch {
      /* a database hiccup costs a minute of counts, never a request */
    }
  }
  try {
    await warnAdmins();
  } catch {
    /* a warning that could not be sent is tried again next minute */
  }
}

/**
 * Tell platform admins the month has crossed a threshold — once a month for
 * each, which the notification's kind records, so a restart does not repeat it.
 */
async function warnAdmins(): Promise<void> {
  const config = await getConfig();
  const quota = config["whatsapp.watiMonthlyQuota"];
  const m = await loadMonth();
  const crossed = crossedThresholds(m.total, quota, parsePercents(config["whatsapp.watiAlertPercents"]));
  const top = crossed.at(-1);
  if (top === undefined) return;
  const kind = `wati-quota:${m.key}:${top}`;
  const said = (await db.execute(sql`select 1 from notifications where kind = ${kind} limit 1`)) as unknown as unknown[];
  if (said.length) return;
  const admins = (await db.execute<{ id: string }>(sql`
    select id from users where role = 'admin' and active = true`)) as unknown as Array<{ id: string }>;
  /* The kind is the once-a-month mark, so everybody told carries it — admins a rule adds included. */
  await notifyEvent("platform.wati_quota.crossed", {
    message: {
      kind,
      title: `WhatsApp: ${top}% of this month's Wati API calls used`,
      body: `${m.total.toLocaleString("en-IN")} of ${quota.toLocaleString("en-IN")} calls used. When the quota runs out, every WhatsApp send fails until the 1st, sign-in codes included. See Admin › Integrations for what is using it.`,
      href: `${ADMIN.integrations}?tab=messaging`,
    },
    to: { admins: admins.map((a) => a.id) },
  });
}

export type WatiMonth = {
  quota: number;
  total: number;
  /** Calls the general counter saw that this ledger has no purpose for — those made before it existed. */
  unsplit: number;
  byPurpose: Array<{ purpose: WatiPurpose; calls: number; failures: number; refused: number }>;
  byDay: Array<{ day: string; calls: number }>;
};

/** This month's calls, for the Integrations page. */
export async function watiMonth(): Promise<WatiMonth> {
  await flushWatiUsage();
  const config = await getConfig();
  const rows = (await db.execute<{ day: string; purpose: string; calls: number; failures: number; refused: number }>(sql`
    select day::text as day, purpose, calls, failures, refused
      from wati_usage
     where day >= date_trunc('month', (now() at time zone ${APP_TIMEZONE}))::date
     order by day`)) as unknown as Array<{ day: string; purpose: string; calls: number; failures: number; refused: number }>;
  const byPurpose = WATI_PURPOSES.map((purpose) => {
    const mine = rows.filter((r) => r.purpose === purpose);
    return {
      purpose,
      calls: mine.reduce((s, r) => s + r.calls, 0),
      failures: mine.reduce((s, r) => s + r.failures, 0),
      refused: mine.reduce((s, r) => s + r.refused, 0),
    };
  }).filter((p) => p.calls > 0);
  const days = new Map<string, number>();
  for (const r of rows) days.set(r.day, (days.get(r.day) ?? 0) + r.calls);
  // Every request to Wati is also counted, unsplit, by `integration-usage.ts`
  // — including the ones made before this ledger existed. The larger is the
  // month; the difference is shown as "not split".
  const [all] = (await db.execute<{ calls: number }>(sql`
    select coalesce(sum(calls), 0)::int as calls from integration_usage
     where provider = 'wati' and day >= date_trunc('month', (now() at time zone ${APP_TIMEZONE}))::date`)) as unknown as Array<{
    calls: number;
  }>;
  const split = byPurpose.reduce((s, p) => s + p.calls, 0);
  return {
    quota: config["whatsapp.watiMonthlyQuota"],
    total: Math.max(split, all?.calls ?? 0),
    unsplit: Math.max(0, (all?.calls ?? 0) - split),
    byPurpose,
    byDay: [...days.entries()].map(([day, calls]) => ({ day, calls })),
  };
}

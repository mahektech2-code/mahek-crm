import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { addDays, APP_TIMEZONE, calendarDate } from "@/lib/business-date";
import { historyWork, skuParts, type HistoryRow, type HistorySave } from "./history-work";
import { inList, type FactoryCtx } from "./server";
import { HISTORY_DAYS, historyKind, type HistoryDay } from "./types";

/* ---------------------------------------------------------------------------
 * MY HISTORY: what this person did on one day, read off the audit trail.
 *
 * Every door in the factory app already writes a sentence to `audit_log` as
 * it acts — "Filling started from L-204", "B-118 loaded on Lorry 2" — so the
 * history is those sentences, not a second record kept beside them. A second
 * record would be one more write on every path, and the path somebody forgot
 * would be the line missing from their day.
 *
 * Only the person's OWN lines, whoever they are. A supervisor reading the
 * floor has the Today and Review screens; this answers "what did I do".
 * Work still queued on the phone is not here — it has not happened as far as
 * the ERP knows — and the screen says so beside the Sync count.
 * ------------------------------------------------------------------------- */

const CAP = 300;
/** The grouped day reads further than the plain list, or a busy loader's box count would be short. */
const WORK_CAP = 2000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function historyFor(fc: FactoryCtx, asked: string | null | undefined): Promise<HistoryDay> {
  const today: string = calendarDate(new Date());
  const day = asked && DAY_RE.test(asked) ? asked : today;
  if (day > today) return { ok: false, error: "That day has not happened yet." };
  if (day < addDays(today, -HISTORY_DAYS)) return { ok: false, error: `History goes back ${HISTORY_DAYS} days.` };
  const rows = (await db.execute(sql`
    select at, action, entity_id as task, after_state as extra
      from audit_log
     where actor_id = ${fc.user.id}
       and actor_app = 'factory'
       and at >= (${day}::date)::timestamp at time zone ${APP_TIMEZONE}
       and at < ((${day}::date) + 1)::timestamp at time zone ${APP_TIMEZONE}
     order by at desc, id desc
     limit ${WORK_CAP}`)) as unknown as { at: string | Date; action: string; task: string | null; extra: Record<string, unknown> | null }[];
  const lines: HistoryRow[] = rows.map((r) => ({
    at: new Date(r.at).toISOString(),
    action: r.action,
    text: String(r.extra?.detail ?? "").trim() || r.action.replace(/^factory\./, ""),
    task: r.task,
    extra: r.extra ?? {},
  }));
  const items = lines.slice(0, CAP).map((r) => ({ at: r.at, kind: historyKind(r.action), text: r.text }));
  return { ok: true, day, today, items, more: lines.length > CAP, work: await workOf(lines) };
}

const q = async <T>(s: ReturnType<typeof sql>) => (await db.execute(s)) as unknown as T[];
const uniq = (xs: (string | null | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x))];
/** Rows for these ids, and no query at all for none. */
const byIds = async <T>(ids: string[], query: (list: ReturnType<typeof inList>) => ReturnType<typeof sql>) => (ids.length ? q<T>(query(inList(ids))) : []);

/** Everything the grouped day is drawn from, read for the lines on it only. */
async function workOf(rows: HistoryRow[]) {
  const saveRows = rows.filter((r) => /^factory\.(mixing|filling|packing)\.save$/.test(r.action));
  const keys = uniq(saveRows.map((r) => r.extra.key as string));
  const tasks = uniq(saveRows.map((r) => r.task));
  const [subs, jobs, starts] = await Promise.all([
    byIds<{ key: string; d: HistorySave["d"]; rows: [string, string][] | null; lot: string | null }>(keys, (l) => sql`
      select key, payload as d, result->'rows' as rows, result->'label'->>'code' as lot from factory_submissions where key in ${l}`),
    byIds<{ id: string; item: string | null }>(tasks, (l) => sql`select id, item from factory_tasks where id in ${l}`),
    byIds<{ id: string; at: string | Date }>(tasks, (l) => sql`
      select entity_id as id, min(at) as at from audit_log
       where actor_app = 'factory' and action = 'factory.task.start' and entity_type = 'factory_task' and entity_id in ${l}
       group by entity_id`),
  ]);
  const item = new Map(jobs.map((j) => [j.id, j.item]));
  for (const r of saveRows) if (r.action === "factory.mixing.save" && r.task) r.extra.item = item.get(r.task);
  /* A mixing save always carries its lot in the result; "—" is the ERP not having answered one. */
  const saves = new Map<string, HistorySave>(subs.map((s) => [s.key, { d: s.d, rows: s.rows ?? [], lot: s.lot && s.lot !== "—" ? s.lot : null }]));
  const drafts = [...saves.values()].map((s) => s.d);
  const orderNos = uniq(rows.filter((r) => r.action === "factory.dispatch.box" && Number(r.extra.order)).map((r) => String(Number(r.extra.order))));
  const [sfg, rm, fg, box, qc, orders] = await Promise.all([
    byIds<{ id: string; name: string }>(uniq(jobs.map((j) => j.item)), (l) => sql`select id, name from product_formulations where id in ${l}`),
    byIds<{ id: string; name: string }>(uniq(drafts.flatMap((d) => (d.rm ?? []).map((x) => x.item))), (l) => sql`select id, name from erp_raw_materials where id in ${l}`),
    byIds<{ id: string; name: string }>(uniq(drafts.map((d) => (d.sku ? skuParts(d.sku)[0] : null))), (l) => sql`
      select g.id, coalesce(b.name, g.name) as name from finished_goods g left join product_brands b on b.id = g.brand_id where g.id in ${l}`),
    byIds<{ id: string; name: string; cpb: number }>(uniq(drafts.map((d) => d.box)), (l) => sql`
      select id, name, cans_per_box as cpb from products where id in ${l}`),
    byIds<{ lot: string; status: string; at: string | Date | null }>(uniq([...saves.values()].map((s) => s.lot)), (l) => sql`
      select lot_code as lot, status, decided_at as at from erp_sfg_qc where lot_code in ${l}`),
    byIds<{ no: number; transporter: string | null; city: string | null }>(orderNos, (l) => sql`
      select distinct on (o.order_no) o.order_no as no, o.transporter, c.city
        from erp_orders o join customers c on c.id = o.delivery_customer_id
       where o.order_no::text in ${l}
       order by o.order_no, o.transporter nulls last`),
  ]);
  const named = (xs: { id: string; name: string }[]) => new Map(xs.map((x) => [x.id, x.name]));
  const iso = (at: string | Date | null) => (at ? new Date(at).toISOString() : null);
  return historyWork({
    rows,
    saves,
    names: { sfg: named(sfg), rm: named(rm), fg: named(fg), box: new Map(box.map((b) => [b.id, { name: b.name, cpb: Number(b.cpb) || 0 }])) },
    started: new Map(starts.map((s) => [s.id, iso(s.at)!])),
    qc: new Map(qc.map((v) => [v.lot, { status: v.status, at: iso(v.at) }])),
    orders: new Map(orders.map((o) => [Number(o.no), { transporter: o.transporter, city: o.city }])),
  });
}

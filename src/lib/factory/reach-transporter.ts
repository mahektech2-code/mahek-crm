import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { erpTransporterGodowns } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { directSql } from "@/lib/erp/direct-delivery";
import { phaseOf, STAGES } from "@/lib/erp/engines/logistics";
import { markAtTransportWith, type ReachStamp } from "@/lib/erp/logistics";
import { erpId } from "@/lib/erp/server";
import type { ErpContext } from "@/lib/erp/access";
import { distanceWords, judgeReach, pinProblem, pinsOfGodowns, reachLimits, transporterKeyOf, validFix, type ReachLimits } from "./reach-rules";
import { erpCtxFor, factoryAudit, type FactoryCtx } from "./server";
import type { RtAskInput, RtAskSave, RtBill, RtGodown, RtGroup, RtKit, RtMarkInput, RtMarkSave } from "./types";

/* ---------------------------------------------------------------------------
 * REACHED TRANSPORTER FROM THE FLOOR.
 *
 * Logistics → To transporter, step 2, done by the loader who took the goods
 * to the transporter's godown — standing there. The phone sends where it is;
 * this module judges it again against the transporter's godown pins with the
 * same rule the phone used (`reach-rules.ts`) and the settings as they are
 * NOW, and only then moves the bills through the desk's own
 * `markAtTransportWith`, so the stage, the event, the audit line, the order
 * book and the customer's tracking cannot tell which door it came in by —
 * except that this door also records where the phone was and how far that is
 * from the pin, which the desk shows as "Verified at godown".
 *
 * A godown with no pin gets one here: the loader's position, when the GPS is
 * sure enough (`erp.factory.pinAccuracyM`), becomes it, marked as set from the
 * factory app by that person. Logistics can move it on the transporter form.
 *
 * Further than the radius, the loader cannot mark; they can send it to the
 * desk (`askSupervisor`) with where they are, and the desk decides.
 *
 * Who: `FactoryCtx.reach` — the Reached transporter department, ticked in
 * Admin → Manage access → Factory, or the Production Head.
 * It needs the network, like Quality check: a reach is judged when it arrives.
 * ------------------------------------------------------------------------- */

const NOT_YOURS = { title: "Not your work", text: "Marking bills reached at the transporter needs the Reached transporter department.", fix: "Ask the office to tick Reached transporter for you in Admin → Manage access → Factory." };

async function limits(): Promise<ReachLimits> {
  const cfg = await getConfig();
  return reachLimits({ radiusM: cfg["erp.factory.reachRadiusM"], accuracyM: cfg["erp.factory.reachAccuracyM"], pinAccuracyM: cfg["erp.factory.pinAccuracyM"] });
}

/** The desk's own handler, run as this person with the Logistics screen. */
function ctxFor(fc: FactoryCtx): ErpContext {
  const base = erpCtxFor(fc);
  return { ...base, screens: new Set([...base.screens, "transport"]) };
}

type BillRow = {
  id: string; orderNo: number; billNo: string | null; party: string; city: string | null; boxes: number | null; litres: number | null;
  dueOn: string | null; stage: string; lrNo: string | null; transporter: string | null; direct: boolean;
};

/**
 * The bills still on their way to a transporter that left THIS godown — a
 * loader at Ambernath has nothing to do with Bhiwandi's — narrowed in SQL to
 * those with no LR and no stage past Dispatched, then by the desk's own
 * `phaseOf`, so the phone and the desk's tab cannot disagree on what is waiting.
 * A bill whose order names no godown is shown everywhere rather than nowhere.
 */
async function openBills(fc: FactoryCtx, only?: string[]): Promise<BillRow[]> {
  const later = STAGES.slice(1) as unknown as string[];
  const rows = (await db.execute(sql`
    select t.id, t.order_no as "orderNo", t.bill_no as "billNo", c.name as party, coalesce(t.area, c.city) as city,
           t.packages as boxes, t.litres::float8 as litres, t.transport_due_on::text as "dueOn",
           t.material_stage as stage, t.lr_no as "lrNo", coalesce(t.transporter, l.transporter) as transporter,
           ${directSql(sql`coalesce(t.transporter, l.transporter)`)} as direct
      from erp_transports t
      join customers c on c.id = t.billing_customer_id
      left join erp_lrs l on l.id = t.lr_id
     where t.material_stage not in ${later}
       and coalesce(btrim(t.lr_no), '') = ''
       ${only ? (only.length ? sql`and t.id in ${only}` : sql`and false`) : sql``}
       and (
         not exists (select 1 from erp_orders o where o.order_no = t.order_no and o.godown_id is not null)
         or exists (select 1 from erp_orders o where o.order_no = t.order_no and o.godown_id = ${fc.godown.id})
       )
     order by t.transport_due_on nulls last, t.bill_date desc nulls last, t.order_no desc
     limit 2000`)) as unknown as BillRow[];
  return rows.filter((r) => phaseOf({ lrNo: r.lrNo, materialStage: r.stage, transporter: r.transporter, direct: Boolean(r.direct) }) === "toTransport" && transporterKeyOf(r.transporter) !== "");
}

type GodownRow = { id: string; transporterId: string; label: string | null; place: string | null; lat: number | null; lng: number | null; sortOrder: number };
type TransporterRow = { id: string; key: string; name: string; phone: string | null };

/** The transporters these keys name, and their godowns — two reads, however many there are. */
async function transportersFor(keys: string[]): Promise<{ byKey: Map<string, TransporterRow>; godowns: Map<string, GodownRow[]> }> {
  const byKey = new Map<string, TransporterRow>();
  const godowns = new Map<string, GodownRow[]>();
  if (!keys.length) return { byKey, godowns };
  const ts = (await db.execute(sql`
    select distinct on (lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')))
           id, lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')) as key, name, phone
      from erp_transporters
     where active and lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')) in ${keys}
     order by lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')), created_at`)) as unknown as TransporterRow[];
  for (const t of ts) byKey.set(t.key, t);
  if (!ts.length) return { byKey, godowns };
  const gs = (await db.execute(sql`
    select g.id, g.transporter_id as "transporterId", g.label, p.name as place, g.lat, g.lng, g.sort_order as "sortOrder"
      from erp_transporter_godowns g
      left join places p on p.id = g.place_id
     where g.transporter_id in ${ts.map((t) => t.id)}
     order by g.sort_order, g.created_at`)) as unknown as GodownRow[];
  for (const g of gs) godowns.set(g.transporterId, [...(godowns.get(g.transporterId) ?? []), g]);
  return { byKey, godowns };
}

const godownLabel = (g: { label: string | null; place: string | null }, i: number) => g.label?.trim() || (g.place ? `Godown · ${g.place}` : i === 0 ? "Main godown" : `Godown ${i + 1}`);
const pinsOf = (gs: RtGodown[]) => pinsOfGodowns(gs);

function toGodowns(rows: GodownRow[]): RtGodown[] {
  return rows.map((g, i) => ({ id: g.id, label: godownLabel(g, i), place: g.place, lat: g.lat == null ? null : Number(g.lat), lng: g.lng == null ? null : Number(g.lng) }));
}

/** The list the phone opens on: every transporter with bills from this godown waiting, its godowns and pins, and the settings to judge by. */
export async function reachKit(fc: FactoryCtx): Promise<RtKit> {
  if (!fc.reach) return { ok: false, ...NOT_YOURS };
  const [lim, bills] = await Promise.all([limits(), openBills(fc)]);
  const byKey = new Map<string, { name: string; bills: RtBill[] }>();
  for (const b of bills) {
    const key = transporterKeyOf(b.transporter);
    const cur = byKey.get(key) ?? { name: String(b.transporter).trim(), bills: [] };
    cur.bills.push({ id: b.id, billNo: b.billNo, orderNo: Number(b.orderNo), party: b.party, city: b.city, boxes: b.boxes == null ? null : Number(b.boxes), litres: b.litres == null ? null : Number(b.litres), dueOn: b.dueOn });
    byKey.set(key, cur);
  }
  const keys = [...byKey.keys()];
  const [{ byKey: masters, godowns }, asks] = await Promise.all([
    transportersFor(keys),
    keys.length
      ? (db.execute(sql`select transporter_key as key, at from factory_reach_requests where status = 'open' and by_id = ${fc.user.id} and transporter_key in ${keys}`) as unknown as Promise<{ key: string; at: Date | string }[]>)
      : Promise.resolve([] as { key: string; at: Date | string }[]),
  ]);
  const asked = new Map(asks.map((a) => [a.key, new Date(String(a.at)).toISOString()]));
  const groups: RtGroup[] = keys.map((key) => {
    const g = byKey.get(key)!;
    const m = masters.get(key) ?? null;
    return {
      key,
      name: m?.name ?? g.name,
      transporterId: m?.id ?? null,
      phone: m?.phone ?? null,
      godowns: m ? toGodowns(godowns.get(m.id) ?? []) : [],
      bills: g.bills,
      asked: asked.has(key) ? { at: asked.get(key)! } : null,
    };
  });
  return { ok: true, ...lim, groups };
}

/** One answer in the phone's own shape. */
const refuse = (title: string, text: string, fix: string, extra: Partial<Extract<RtMarkSave, { ok: false }>> = {}): RtMarkSave => ({ ok: false, title, text, fix, kind: "other", ...extra });

/**
 * Mark these bills reached, the phone standing at the godown. Saves the pin
 * first when asked to and the godown has none. Sent twice (a retry on a bad
 * network), the second answer is "already marked", never a second event.
 */
export async function markReached(fc: FactoryCtx, input: RtMarkInput): Promise<RtMarkSave> {
  if (!fc.reach) return refuse(NOT_YOURS.title, NOT_YOURS.text, NOT_YOURS.fix);
  const key = transporterKeyOf(input?.transporter);
  const ids = Array.isArray(input?.ids) ? [...new Set(input.ids.filter((x): x is string => typeof x === "string" && x.length > 0))].slice(0, 500) : [];
  if (!key || !ids.length) return refuse("Pick the bills", "Nothing was marked.", "Tick the bills you handed over, then press the button again.");
  const fix = input.fix ? { lat: Number(input.fix.lat), lng: Number(input.fix.lng), accuracyM: Number(input.fix.accuracyM) } : null;
  if (!validFix(fix)) return refuse("No location from the phone", "The phone did not say where it is, so nothing was marked.", "Turn on Location for the app, step outside and try again.", { kind: "weak" });

  const lim = await limits();
  const { byKey, godowns } = await transportersFor([key]);
  const master = byKey.get(key) ?? null;
  if (!master)
    return refuse(
      "This transporter has no godown on the list",
      "It is typed on the bills but is not on Logistics → Transporters, so there is no godown to check you against.",
      "Use Send to supervisor — the office marks it, and can add the transporter so next time is checked here.",
      { kind: "noPin" },
    );
  let gds = toGodowns(godowns.get(master.id) ?? []);
  let pinned = false;
  let pinned_label: string | null = null;

  /* ---- saving the pin, where the godown has none */
  const wantPin = input.pin ?? null;
  if (wantPin) {
    const target = wantPin.godownId ? gds.find((g) => g.id === wantPin.godownId) : null;
    if (wantPin.godownId && !target) return refuse("That godown is not on the list any more", "Logistics may have changed this transporter's godowns.", "Go back, refresh, and pick the godown again.");
    /* Somebody pinned it a moment ago: then this is a check against that pin, not a second pin. */
    if (!target || target.lat == null) {
      const problem = pinProblem(fix, lim);
      if (problem) return refuse("GPS is not sharp enough yet", problem, "Step outside, stand still for a few seconds and press again.", { kind: "weak" });
      const label = (wantPin.label ?? "").trim().slice(0, 80) || (target?.label ?? (gds.length ? `Godown ${gds.length + 1}` : "Main godown"));
      const now = new Date();
      if (target) {
        /* Only a godown still without a pin is written: two loaders pinning the same godown at once, the first wins. */
        /* A raw parameter is a string, never a Date: the driver throws on a Date under Node 25+, and that 500 read on the phone as "No network" (mbos-sync-wire.md). */
        const done = (await db.execute(sql`
          update erp_transporter_godowns set lat = ${fix.lat}, lng = ${fix.lng}, pin_from = 'factory', pin_by_id = ${fc.user.id}, pin_at = ${now.toISOString()}::timestamptz, pin_accuracy_m = ${fix.accuracyM}
           where id = ${target.id} and lat is null
          returning id`)) as unknown as { id: string }[];
        if (done.length) {
          pinned = true;
          pinned_label = target.label;
        }
      } else {
        const id = erpId("etg");
        await db.insert(erpTransporterGodowns).values({
          id, transporterId: master.id, label, lat: fix.lat, lng: fix.lng, pinFrom: "factory", pinById: fc.user.id, pinAt: now, pinAccuracyM: fix.accuracyM,
          sortOrder: gds.length,
        });
        pinned = true;
        pinned_label = label;
      }
      if (pinned) {
        await factoryAudit(fc, "factory.reach.pin", null, `Pinned ${master.name} · ${pinned_label} from the godown`, { transporterId: master.id, lat: fix.lat, lng: fix.lng, accuracyM: fix.accuracyM });
        gds = toGodowns((await transportersFor([key])).godowns.get(master.id) ?? []);
      }
    }
  }

  /* ---- the check, against the pins as they are now */
  const j = judgeReach(pinsOf(gds), fix, lim);
  if (j.kind === "weak")
    return refuse("GPS is not sharp enough yet", `The phone reads ±${Math.round(j.accuracyM)} m and needs ±${j.needM} m or better.`, "Step outside, stand still for a few seconds and press again.", { kind: "weak" });
  if (j.kind === "noPin")
    return refuse("This godown has no location yet", "Nobody has saved where this transporter's godown is.", "Save this spot as the godown — stand at its gate first.", { kind: "noPin" });
  if (j.kind === "outside")
    return refuse(
      `You are ${distanceWords(j.distanceM)} from the godown`,
      `Bills can be marked reached only within ${lim.radiusM} m of ${master.name}'s godown (${j.pin.label}).`,
      "Go closer and check again. If you are at the godown already, send it to the supervisor.",
      { kind: "outside", distanceM: j.distanceM, godown: j.pin.label },
    );

  const stamp: ReachStamp = { from: "factory", godownId: j.pin.id, godownLabel: j.pin.label, lat: fix.lat, lng: fix.lng, accuracyM: fix.accuracyM, distanceM: j.distanceM };
  const r = await markAtTransportWith(ctxFor(fc), ids, { stamp, transporterKey: key });
  if (!r.ok) return refuse("Not marked", r.error, "Go back and refresh — the office may have moved these bills already.");
  const { marked, already } = r.data;
  if (marked.length) {
    await factoryAudit(fc, "factory.reach.mark", null, `${marked.length} bill${marked.length === 1 ? "" : "s"} reached ${master.name} · ${j.pin.label} · ${distanceWords(j.distanceM)}`, { transportIds: marked, distanceM: j.distanceM, accuracyM: fix.accuracyM, pinned });
    /* Asked the supervisor earlier and then made it there: the ask is done. */
    await db.execute(sql`update factory_reach_requests set status = 'done', decision = 'mark', decided_by_id = ${fc.user.id}, decided_at = now() where status = 'open' and by_id = ${fc.user.id} and transporter_key = ${key}`);
  }
  const by = already.find((a) => a.by)?.by ?? null;
  const msg = marked.length
    ? `${marked.length} bill${marked.length === 1 ? "" : "s"} reached ${master.name}` + (already.length ? ` · ${already.length} already marked` : "")
    : `Already marked reached${by ? ` by ${by}` : ""}`;
  return { ok: true, msg, marked: marked.length, already: already.length, by, godown: j.pin.label, distanceM: j.distanceM, pinned };
}

/**
 * "I am at the godown but the phone says I'm not." Sent to the desk with where
 * the phone is; one open ask per transporter per person, so asking again
 * replaces it rather than piling up.
 */
export async function askSupervisor(fc: FactoryCtx, input: RtAskInput): Promise<RtAskSave> {
  if (!fc.reach) return { ok: false, ...NOT_YOURS };
  const key = transporterKeyOf(input?.transporter);
  const fix = input?.fix ? { lat: Number(input.fix.lat), lng: Number(input.fix.lng), accuracyM: Number(input.fix.accuracyM) } : null;
  if (!key) return { ok: false, title: "Pick the transporter", text: "Nothing was sent.", fix: "Go back and open the transporter again." };
  if (!validFix(fix)) return { ok: false, title: "No location from the phone", text: "The office needs to see where you are.", fix: "Turn on Location for the app and press again." };
  const wanted = Array.isArray(input.ids) ? input.ids.filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, 500) : [];
  /* Only bills that are really this transporter's and still waiting go on the ask. */
  const bills = (await openBills(fc, wanted)).filter((b) => transporterKeyOf(b.transporter) === key);
  if (!bills.length) return { ok: false, title: "Nothing left to mark", text: "These bills are already marked reached, or moved on.", fix: "Go back to the list." };
  const { byKey, godowns } = await transportersFor([key]);
  const master = byKey.get(key) ?? null;
  const gds = master ? toGodowns(godowns.get(master.id) ?? []) : [];
  const lim = await limits();
  const j = judgeReach(pinsOf(gds), { ...fix, accuracyM: 0 }, lim);
  const distanceM = j.kind === "inside" || j.kind === "outside" ? j.distanceM : null;
  const godownId = input.godownId && gds.some((g) => g.id === input.godownId) ? input.godownId : j.kind === "inside" || j.kind === "outside" ? j.pin.id : null;
  const note = String(input.note ?? "").trim().slice(0, 300) || null;
  const name = master?.name ?? String(bills[0].transporter).trim();
  await db.transaction(async (tx) => {
    await tx.execute(sql`update factory_reach_requests set status = 'dismissed', decision = 'replaced', decided_at = now() where status = 'open' and by_id = ${fc.user.id} and transporter_key = ${key}`);
    await tx.execute(sql`
      insert into factory_reach_requests (id, transporter_key, transporter_name, transporter_id, godown_id, transport_ids, lat, lng, accuracy_m, distance_m, note, by_id)
      values (${erpId("frr")}, ${key}, ${name}, ${master?.id ?? null}, ${godownId}, ARRAY[${sql.join(bills.map((b) => sql`${b.id}`), sql`, `)}]::text[],
              ${fix.lat}, ${fix.lng}, ${fix.accuracyM}, ${distanceM}, ${note}, ${fc.user.id})`);
  });
  await factoryAudit(fc, "factory.reach.ask", null, `Asked the office to mark ${bills.length} bill${bills.length === 1 ? "" : "s"} reached ${name}`, { distanceM, accuracyM: fix.accuracyM, lat: fix.lat, lng: fix.lng });
  return { ok: true, msg: "Sent to the office with where you are. They will mark it, or call you." };
}

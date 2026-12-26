/**
 * The factory floor app, end to end against a real database through the real
 * ERP handlers (PRD §14's checklist).
 *
 *   npm run test:integration
 *
 * Needs `mahekone_test` (npm run test:db). It truncates what it touches.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { impactReport } from "@/lib/impact/registry";
import { accessRevokeKey } from "@/lib/impact/kinds/access-revoke-key";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, users, type User } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { seedFactoryFloor, type SeededFloor } from "./demo-seed";
import { bootstrap, contextFor, factoryAudit, inList, type FactoryCtx } from "./server";
import { historyFor } from "./history";
import { addDays, calendarDate } from "@/lib/business-date";
import { submitJob } from "./post";
import { assignTask, cancelTask, decideReview, requestCorrection, startFillFromLot, startMixingBatch, startPackFromLot } from "./head";
import { isLorryTask, lorryKeyOf, stepsOf, boxCode, stickerCode, emptyBoxShort, fillBoxOptions, fillBoxPlan, fillCheck, fillFromLot, fillableLots, fifoCanLot, mixDeviation, packBatchPlan, packFromLot, packNeeds, recipeLines, recipeProblem, recipeRm, resolveScan, startsOwnBatch, startsOwnFill, stepCheck, taskCode, typedCode } from "./rules";
import { boxInfo, loadBoard, lrKit, saveLr, scanBox, unloadBox } from "./dispatch";
import { lorryBoard, lorryDecide, lorryFind, lorryOverride, lorryScan, lorryUnload, lorryWords } from "./lorry";
import { lorryScanBatch } from "./scan-batch";
import { factoryFindBadge, factoryFindPhone, factorySetPin, factorySignInPin } from "@/lib/actions/factory";
import { lorryPack } from "./lorry-pack";
import { recordDevice } from "./devices";
import { jobForPush, keepPushToken, ringAfter } from "./push";
import { RING } from "./push-words";
import { listFactoryHandsets } from "@/lib/services/factory-handset-service";
import { applyLocal, judgeLorryScan } from "./lorry-judge";
import { cancelFromFloor, raiseFromFloor, requirementKit } from "./purchase";
import { shelfFacts } from "@/lib/erp/stock-check";
import { ensureStickers, stickerPlaces } from "@/lib/erp/dispatch-stickers";
import { setAccess } from "@/lib/actions/access";
import type { Draft, FactoryData, HistoryMade, HistoryOrder, Submission, Task } from "./types";

type Row = Record<string, unknown>;
const q = async <T = Row>(s: ReturnType<typeof sql>) => (await db.execute(s)) as unknown as T[];
let floor: SeededFloor;

async function as(key: string): Promise<{ fc: FactoryCtx; data: FactoryData }> {
  const u = floor.users[key];
  setTestUser(u);
  const fc = (await contextFor(u))!;
  return { fc, data: await bootstrap(fc) };
}

const key = () => "MOB-test-" + randomUUID().slice(0, 10);
const sub = (t: Task, d: Draft, k = key()): Submission => ({ key: k, taskId: t.id, d, savedAt: "10:00" });
const open = (data: FactoryData, proc: string, pred: (t: Task) => boolean = () => true) =>
  data.tasks.find((t) => t.proc === proc && t.status === "ready" && pred(t))!;
const lotOf = (data: FactoryData, type: string, item: string, minAvail = 1) =>
  Object.values(data.lots).find((l) => l.type === type && l.item === item && l.status === "ok" && l.avail >= minAvail && l.loc === data.loc)!;

function mixDraft(data: FactoryData, t: Task, out: number, pour?: Record<string, number>): Draft {
  const sf = data.sfg[t.item!];
  return {
    team: JSON.parse(JSON.stringify(t.team)),
    down: false, downR: null, downMin: null,
    batches: t.batches,
    rm: sf.recipe.map(([rm, per]) => {
      const qty = pour?.[rm] ?? per * (t.batches ?? 1);
      /* The drum a person would pick: one with enough in it, else the fullest. */
      const lot = lotOf(data, "rm", rm, qty) ?? Object.values(data.lots).filter((l) => l.type === "rm" && l.item === rm && l.loc === data.loc).sort((a, b) => b.avail - a.avail)[0];
      return { item: rm, per, lot: lot.code, qty };
    }),
    out,
  };
}

before(async () => {
  await db.execute(sql`
    truncate users, customers, erp_raw_materials, erp_suppliers, erp_inward, erp_tests, erp_purchases, erp_rm_entries,
             erp_sfg_lines, erp_sfg_entries, erp_fg_fills, erp_fg_entries, erp_pack_lines, erp_pack_entries,
             erp_transfers, erp_rm_levels, erp_fg_levels, erp_requisitions, erp_user_powers, erp_godown_staff,
             erp_user_settings, erp_sfg_qc, erp_units, erp_unit_events, erp_orders, erp_batch_codes, erp_order_details,
             erp_recipes, products, finished_goods, product_brands, product_formulations,
             factory_staff, factory_team_defaults, factory_tasks, factory_task_members, factory_submissions,
             factory_reviews, factory_downtime, erp_dispatch_scans, erp_dispatch_stickers, erp_lrs, factory_requirement_sends, erp_stock_counts, audit_log restart identity cascade`);
  await db.execute(sql`update erp_series set last = 0`);
  await db.execute(sql`delete from erp_series where key = 'factoryTask'`);
  /* A packing batch of 20 boxes, so the seed's cans make one full batch and some over. */
  await seedConfig();
  await db.execute(sql`update app_settings set value = '20'::jsonb where key = 'erp.factory.packBatchBoxes'`);
  invalidateConfig();
  floor = await seedFactoryFloor({ pin: "1234" });
  await db.execute(sql`insert into erp_transporters (id, name) values ('etr_factory_shree', 'Shree Roadways') on conflict do nothing`);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("who sees what", () => {
  test("a worker opens the app with their own team's work; somebody without the grant gets nothing", async () => {
    const { fc, data } = await as("anil");
    assert.equal(fc.area, "mixing");
    assert.equal(fc.head, false);
    assert.ok(data.tasks.some((t) => t.proc === "mixing"));
    const [stranger] = await db
      .insert(users)
      .values({ id: "usr_stranger", name: "Not Factory", email: "nf@x.test", phone: "9000000001", passwordHash: "x", role: "associate", initials: "NF" })
      .returning();
    assert.equal(await contextFor(stranger), null, "no Factory grant, no factory");
  });

  test("a scan answers in the step's own terms — wrong stage, wrong material, wrong place", async () => {
    const { data } = await as("kamalkant");
    const t = open(data, "filling");
    const d: Draft = { team: t.team, down: null, downR: null, downMin: null, sku: t.item };
    const rmLot = lotOf(data, "rm", Object.keys(data.rm)[0]);
    const r = resolveScan(rmLot.code, { db: data, purpose: "sfg", meta: {}, task: t, d });
    assert.equal(r.ok, false);
    assert.match((r as { title: string }).title, /not base liquid/);
    const unknown = resolveScan("NOT-A-LOT", { db: data, purpose: "sfg", meta: {}, task: t, d });
    assert.equal((unknown as { title: string }).title, "We do not know this QR");
  });

  test("a code typed off a label is matched however it was spaced or cased, then judged like a scan", async () => {
    const { data } = await as("kamalkant");
    const t = open(data, "filling");
    const lot = lotOf(data, "rm", Object.keys(data.rm)[0]);
    const sloppy = " " + lot.code.toLowerCase().split("").join(" ") + " ";
    assert.equal(typedCode(sloppy, data), lot.code, "the label's own spelling comes back");
    assert.equal(typedCode(taskCode(t).toLowerCase(), data), taskCode(t), "a task sheet's code too");
    assert.equal(typedCode("not a lot", data), "NOTALOT", "an unknown code comes back cleaned, for the scan's check to refuse");
    const d: Draft = { team: t.team, down: null, downR: null, downMin: null, sku: t.item };
    const r = resolveScan(typedCode(sloppy, data), { db: data, purpose: "sfg", meta: {}, task: t, d });
    assert.equal(r.ok, false, "typing is a way to read a label, never a way past the check");
  });
});

describe("mixing", () => {
  test("one batch posts once however many times it is sent", async () => {
    const { fc, data } = await as("anil");
    const t = open(data, "mixing", (x) => data.sfg[x.item!].short === "NC");
    const d = mixDraft(data, t, 990);
    const s = sub(t, d);
    const before = (await q<{ n: number }>(sql`select count(distinct sfg_no)::int as n from erp_sfg_lines`))[0].n;
    const first = await submitJob(fc, s);
    assert.equal(first.kind, "done", JSON.stringify(first));
    const again = await submitJob(fc, s);
    assert.equal(again.kind, "done");
    assert.equal((again as { replay?: boolean }).replay, true, "the second send is answered from the first");
    const after = (await q<{ n: number }>(sql`select count(distinct sfg_no)::int as n from erp_sfg_lines`))[0].n;
    assert.equal(after, before + 1, "exactly one ERP batch");
    const [lot] = await q<{ lot: string; yld: number }>(sql`
      select lot_code as lot, sum(total_use - litres_adjusted)::float8 as yld from erp_sfg_lines where created_by_id = ${fc.user.id} group by lot_code`);
    assert.equal(lot.yld, 990, "the ERP yield is what the tank gauge said");
    const [dup] = await q<{ n: number }>(sql`select count(*)::int as n from audit_log where action = 'factory.duplicate'`);
    assert.equal(dup.n, 1, "the blocked double send is counted for the Machines screen");
  });

  test("the team is recorded by role, and the person who pressed Send is not assumed to be any of them", async () => {
    const [t] = await q<{ id: string }>(sql`select id from factory_tasks where status = 'done' and out->>'key' is not null and proc = 'mixing' limit 1`);
    const members = await q<{ role: string; name: string }>(sql`
      select m.role, u.name from factory_task_members m join users u on u.id = m.user_id where m.task_id = ${t.id} order by m.role`);
    assert.deepEqual(members.map((m) => m.role + ":" + m.name).sort(), ["helper:Gangaram", "operator:Anil", "owner:Rakesh"]);
    const [s] = await q<{ name: string }>(sql`select u.name from factory_submissions s join users u on u.id = s.user_id where s.task_id = ${t.id}`);
    assert.equal(s.name, "Anil");
    const [out] = await q<{ good: number }>(sql`select (out->>'good')::int as good from factory_tasks where id = ${t.id}`);
    assert.equal(out.good, 990, "the batch is counted once for the team, not once per person");
  });

  test("not enough in the drum refuses the whole batch, names the step, and the same key goes through once a second drum makes up the rest", async () => {
    const { fc, data } = await as("anil");
    const t = open(data, "mixing", (x) => data.sfg[x.item!].short === "NANO");
    const mek = Object.keys(data.rm).find((k) => data.rm[k].n === "MEK")!;
    const tol = Object.keys(data.rm).find((k) => data.rm[k].n === "Toluene")!;
    const k = key();
    const lotsBefore = (await q<{ n: number }>(sql`select count(*)::int as n from erp_sfg_lines`))[0].n;
    const bad = await submitJob(fc, sub(t, mixDraft(data, t, 700, { [mek]: 5000 }), k));
    assert.equal(bad.kind, "failed");
    assert.equal((bad as { step: string }).step, "materials");
    assert.equal((await q<{ n: number }>(sql`select count(*)::int as n from erp_sfg_lines`))[0].n, lotsBefore, "nothing posted");
    /* Less than the sheet from one drum is refused too: Next waits until the material matches. */
    const sheetTol = data.sfg[t.item!].recipe.find((r) => r[0] === tol)![1] * (t.batches ?? 1);
    const short = await submitJob(fc, sub(t, mixDraft(data, t, 600, { [tol]: sheetTol - 100 }), k));
    assert.equal(short.kind, "failed");
    assert.equal((short as { step: string }).step, "materials");
    /* The toluene comes from two drums: the sheet less 100 L from one, the last 100 L from another. */
    const d = mixDraft(data, t, 600, { [tol]: sheetTol - 100 });
    const at = d.rm!.findIndex((r) => r.item === tol);
    const other = Object.values(data.lots).find((l) => l.type === "rm" && l.item === tol && l.loc === data.loc && l.code !== d.rm![at].lot && l.avail >= 100)!;
    assert.ok(other, "the seed holds a second toluene lot");
    d.rm!.splice(at + 1, 0, { item: tol, per: d.rm![at].per, lot: other.code, qty: 100, extra: true });
    const fixed = await submitJob(fc, sub(t, d, k));
    assert.equal(fixed.kind, "done", JSON.stringify(fixed));
    const lines = await q<{ lot: string; use: number }>(sql`
      select l.rm_lot_no as lot, l.total_use::float8 as use from erp_sfg_lines l
       where l.lot_code = ${(fixed as { label: { code: string } }).label.code} and l.raw_material_id = ${tol} order by l.created_at`);
    assert.deepEqual(lines.map((x) => x.use), [sheetTol - 100, 100], "one ERP line per drum, both on the same batch");
    assert.equal(lines[1].lot, other.code);
    const [r] = await q<{ kind: string }>(sql`select kind from factory_reviews where task_id = ${t.id} and kind = 'tolerance'`);
    assert.ok(r, "far below the batch sheet goes to the Production Head");
  });

  test("a worker's own recipe posts what he poured, and the Production Head is told how it differs from the batch sheet", async () => {
    const { fc, data } = await as("anil");
    const nc = Object.keys(data.sfg).find((k) => data.sfg[k].short === "NC")!;
    const made = await startMixingBatch(fc, { item: nc, qty: 1 });
    assert.ok(made.ok, JSON.stringify(made));
    const { data: now } = await as("anil");
    const t = now.tasks.find((x) => x.id === (made.ok ? made.data.id : ""))!;
    const sheet = recipeLines(now, t, null);
    assert.ok(sheet.length >= 2, "the seed's NC batch sheet has two materials or more");
    const dropped = sheet[sheet.length - 1].item;
    const added = Object.keys(now.rm).find((k) => !sheet.some((l) => l.item === k) && lotOf(now, "rm", k, 20))!;
    assert.ok(added, "the seed holds a material the NC sheet does not ask for");
    const mine = [...sheet.slice(0, -1).map((l, i) => ({ item: l.item, per: i === 0 ? l.per + 10 : l.per })), { item: added, per: 20 }];

    assert.equal(recipeProblem(mine, now.rm), null);
    assert.match(recipeProblem([], now.rm)!, /at least one/);
    assert.match(recipeProblem([{ item: added, per: null }], now.rm)!, /needs litres/);
    assert.match(recipeProblem([{ item: added, per: 5 }, { item: added, per: 5 }], now.rm)!, /twice/);
    assert.match(recipeProblem([{ item: "gone", per: 5 }], now.rm)!, /not in the ERP/);

    const d: Draft = {
      team: { ...JSON.parse(JSON.stringify(t.team)), op: t.team.op ?? floor.users.rakesh.id }, down: false, downR: null, downMin: null, batches: 1, ownRecipe: true,
      rm: recipeRm(mine).map((r) => ({ ...r, lot: lotOf(now, "rm", r.item, r.per).code, qty: r.per })),
    };
    assert.deepEqual(recipeLines(now, t, d), mine, "the job's first step reads his recipe back");
    assert.equal(mixDeviation(now, t, d).exp, mine.reduce((a, l) => a + l.per, 0), "the yield is held to what his recipe makes");

    const r = await submitJob(fc, sub(t, d));
    assert.equal(r.kind, "done", JSON.stringify(r));
    const used = (await q<{ rm: string }>(sql`select raw_material_id as rm from erp_sfg_lines where lot_code = ${(r as { label: { code: string } }).label.code}`)).map((x) => x.rm);
    assert.ok(used.includes(added), "the added material is in the ERP batch");
    assert.ok(!used.includes(dropped), "the material he took off is not");
    const [rv] = await q<{ kind: string; body: string }>(sql`select kind, body from factory_reviews where task_id = ${t.id} and title = 'Own recipe used'`);
    assert.ok(rv, "the Production Head is told");
    assert.equal(rv.kind, "manual");
    assert.match(rv.body, new RegExp(now.rm[added].n));
    assert.match(rv.body, /batch sheet asks for/);
    const [out] = await q<{ own: boolean }>(sql`select (out->>'ownRecipe')::boolean as own from factory_tasks where id = ${t.id}`);
    assert.equal(out.own, true);
  });

  test("an unfinished own recipe is refused at the first step and nothing posts", async () => {
    const { fc, data } = await as("anil");
    const nc = Object.keys(data.sfg).find((k) => data.sfg[k].short === "NC")!;
    const made = await startMixingBatch(fc, { item: nc, qty: 1 });
    assert.ok(made.ok);
    const { data: now } = await as("anil");
    const t = now.tasks.find((x) => x.id === (made.ok ? made.data.id : ""))!;
    const sheet = recipeLines(now, t, null);
    const extra = Object.keys(now.rm).find((k) => !sheet.some((l) => l.item === k) && lotOf(now, "rm", k, 1))!;
    const d: Draft = {
      team: { ...JSON.parse(JSON.stringify(t.team)), op: t.team.op ?? floor.users.rakesh.id }, down: false, downR: null, downMin: null, batches: 1, ownRecipe: true,
      rm: [
        ...recipeRm(sheet).map((x) => ({ ...x, lot: lotOf(now, "rm", x.item, x.per).code, qty: x.per })),
        { item: extra, per: 0, lot: lotOf(now, "rm", extra, 1).code, qty: 1 },
      ],
    };
    const before = (await q<{ n: number }>(sql`select count(*)::int as n from erp_sfg_lines`))[0].n;
    const r = await submitJob(fc, sub(t, d));
    assert.equal(r.kind, "failed", JSON.stringify(r));
    assert.equal((r as { step: string }).step, "identify", JSON.stringify(r));
    assert.equal((await q<{ n: number }>(sql`select count(*)::int as n from erp_sfg_lines`))[0].n, before, "nothing posted");
  });
});

describe("filling and packing", () => {
  test("a fill goes through the ERP's QC gate and records the damaged cans as its adjustment", async () => {
    const { fc, data } = await as("kamalkant");
    const t = open(data, "filling", (x) => data.sku[x.item!].size === "1 L");
    const k = data.sku[t.item!];
    const d: Draft = {
      team: t.team, down: true, downR: "Cleaning", downMin: 20,
      sku: t.item, sfg: t.sfg!, pm: lotOf(data, "pm", k.pm).code, filled: 100, rej: 3, rejR: "Leaking",
    };
    const r = await submitJob(fc, sub(t, d));
    assert.equal(r.kind, "done", JSON.stringify(r));
    const [fill] = await q<{ cans: number; adj: number }>(sql`select cans, can_adjusted as adj from erp_fg_fills where lot_code = ${(r as { label: { code: string } }).label.code}`);
    assert.deepEqual([fill.cans, fill.adj], [100, 3]);
    const [down] = await q<{ minutes: number }>(sql`select minutes from factory_downtime where task_id = ${t.id}`);
    assert.equal(down.minutes, 20);
  });

  test("a filling worker starts a filling from the SFG lot he scanned, and it posts from that lot", async () => {
    const { fc, data } = await as("kamalkant");
    const me = { head: false, area: "filling" };
    /* A lot AND a product of its base that two cans of fit, with the empty cans
       here — chosen together, because which lot comes first in the seed is not
       fixed, and not every base has a small product. */
    const pick = Object.values(data.lots)
      .filter((l) => l.type === "sfg" && l.status === "ok" && l.loc === data.loc)
      .flatMap((l) => Object.keys(data.sku).filter((k) => data.sku[k].sfg === l.item && data.sku[k].l * 2 <= l.avail && (!data.sku[k].pm || lotOf(data, "pm", data.sku[k].pm, 2))).map((k) => ({ lot: l, item: k })))[0];
    assert.ok(pick, "the seed holds an approved SFG lot here, and a product of its base that fits it");
    const { lot, item } = pick;
    const can = fillFromLot(me, data, lot.code);
    assert.ok(can && can.ok, JSON.stringify(can));
    assert.ok(can.skus.includes(item), "a product of this base fits the lot");
    assert.ok(can.skus.every((k) => data.sku[k].sfg === lot.item), "only products of this base are offered");

    const mix = fillFromLot({ head: false, area: "mixing" }, data, lot.code);
    assert.ok(mix && !mix.ok && !mix.show, "a mixing worker sees the lot and nothing to press");
    const held = fillFromLot(me, { ...data, lots: { ...data.lots, [lot.code]: { ...lot, status: "hold" } } }, lot.code);
    assert.ok(held && !held.ok && held.title === "Cannot fill yet");
    const empty = fillFromLot(me, { ...data, lots: { ...data.lots, [lot.code]: { ...lot, status: "used", avail: 0 } } }, lot.code);
    assert.ok(empty && !empty.ok && empty.title === "Nothing left");
    const packer = fillFromLot({ head: false, area: "packing" }, data, lot.code);
    assert.ok(packer && !packer.ok && packer.show && packer.title === "Not your work", "anybody else who does not fill is told why, not shown a bare OK");

    /* Start a filling on Home: shown to whoever fills, and its scan takes a tank and nothing else. */
    assert.ok(startsOwnFill(me), "a filling worker has the button");
    assert.ok(startsOwnFill({ head: false, area: "packing", areas: ["packing", "filling"] }), "so does one with filling among his departments");
    assert.equal(startsOwnFill({ head: true, area: "head", scopes: ["filling"] }), false, "a supervisor gives tasks instead");
    assert.equal(startsOwnFill({ head: false, area: "mixing" }), false);
    const tankScan = resolveScan(lot.code, { db: data, purpose: "fill", meta: {} });
    assert.ok(tankScan.ok, "a tank here, approved and not empty, is taken");
    const notTank = Object.values(data.lots).find((l) => l.type !== "sfg" && l.status === "ok" && l.loc === data.loc && l.avail > 0);
    assert.ok(notTank, "the seed holds a lot that is not a tank");
    const refused = resolveScan(notTank.code, { db: data, purpose: "fill", meta: {} });
    assert.ok(!refused.ok && refused.title === "This is not a base-liquid tank", JSON.stringify(refused));
    const heldScan = resolveScan(lot.code, { db: { ...data, lots: { ...data.lots, [lot.code]: { ...lot, status: "hold" } } }, purpose: "fill", meta: {} });
    assert.ok(!heldScan.ok, "a tank waiting for QC is refused at the scan");

    const anil = (await as("anil")).fc;
    assert.equal((await startFillFromLot(anil, { lot: lot.code, item, qty: 2 })).ok, false, "mixing staff cannot start a filling");
    setTestUser(floor.users.kamalkant);
    const other = Object.keys(data.sku).find((k) => data.sku[k].sfg !== lot.item);
    if (other) assert.equal((await startFillFromLot(fc, { lot: lot.code, item: other, qty: 1 })).ok, false, "a product of another base is refused");
    assert.equal((await startFillFromLot(fc, { lot: lot.code, item, qty: 0 })).ok, false);

    const made = await startFillFromLot(fc, { lot: lot.code, item, qty: 2 });
    assert.ok(made.ok, JSON.stringify(made));
    const { data: now } = await as("kamalkant");
    const t = now.tasks.find((x) => x.id === (made.ok ? made.data.id : ""))!;
    assert.equal(t.proc, "filling");
    assert.equal(t.sfg, lot.code, "the scanned lot is the job's base tank");
    assert.equal(t.target, 2);
    assert.equal(t.team.owner, floor.users.kamalkant.id, "he is in charge");

    const k = now.sku[item];
    const pm = k.pm ? lotOf(now, "pm", k.pm, 2) : undefined;
    const d: Draft = { team: { ...t.team, op: t.team.op ?? floor.users.kamalkant.id }, down: false, downR: null, downMin: null, sku: item, sfg: lot.code, fromLot: lot.code, pm: pm?.code ?? null, filled: 2, rej: 0, rejR: null };
    const r = await submitJob(fc, sub(t, d));
    assert.equal(r.kind, "done", JSON.stringify(r));
    const [fill] = await q<{ sfg: string; cans: number }>(sql`select sfg_lot_code as sfg, cans from erp_fg_fills where lot_code = ${(r as { label: { code: string } }).label.code}`);
    assert.deepEqual([fill.sfg, fill.cans], [lot.code, 2]);
  });

  test("packing finishes full batches into stock and keeps the remainder out of it", async () => {
    const { fc, data } = await as("ganesh");
    const t = open(data, "packing", (x) => data.box[x.item!].cpb === 12);
    const b = data.box[t.item!];
    const pallets = Object.values(data.lots).filter((l) => l.type === "fg" && l.item === b.sku && l.avail > 0);
    const have = pallets.reduce((a, l) => a + l.avail, 0);
    const boxes = Math.min(b.batch + 5, Math.floor(have / b.cpb));
    assert.ok(boxes > b.batch, "the seed leaves enough cans for one full batch and some over: " + have);
    const entriesBefore = (await q<{ n: number }>(sql`select count(*)::int as n from erp_pack_entries`))[0].n;
    const r = await submitJob(fc, sub(t, { team: t.team, down: false, downR: null, downMin: null, box: t.item, fg: pallets.map((p) => ({ lot: p.code })), boxes }));
    assert.equal(r.kind, "done", JSON.stringify(r));
    const entriesAfter = (await q<{ n: number }>(sql`select count(*)::int as n from erp_pack_entries`))[0].n;
    assert.equal(entriesAfter, entriesBefore + 1, "one batch completed, and only that one reached packing stock");
    const [units] = await q<{ n: number }>(sql`select count(*)::int as n from erp_units where lot_code = ${(r as { label: { code: string } }).label.code}`);
    assert.equal(units.n, b.batch, "each box of the complete batch has its own id");
    const open2 = await q<{ cans: number }>(sql`
      select sum(l.cans)::float8 as cans from erp_pack_lines l join products p on p.id = l.sku_id
       where l.sku_id = ${t.item} group by l.batch_no having sum(l.cans) < max(l.boxes) * max(p.cans_per_box)`);
    assert.equal(open2.length, 1);
    assert.equal(open2[0].cans, (boxes - b.batch) * b.cpb, "the remainder waits in an open batch");
  });

  test("a new packing batch: the open batch is filled first, and only a new batch takes empty boxes", () => {
    assert.deepEqual(packBatchPlan(6, 20, { have: 14, of: 20 }, 1), { intoOpen: 6, newBatches: 0, emptyNeed: 0 });
    assert.deepEqual(packBatchPlan(8, 20, { have: 14, of: 20 }, 1), { intoOpen: 6, newBatches: 1, emptyNeed: 20 });
    assert.deepEqual(packBatchPlan(45, 20, null, 1), { intoOpen: 0, newBatches: 3, emptyNeed: 60 });
    assert.equal(emptyBoxShort(20, null, 1, 20, "Carton", "Here"), null, "a box type the ERP does not count is not refused");
    assert.equal(emptyBoxShort(20, 20, 1, 20, "Carton", "Here"), null);
    assert.match(emptyBoxShort(20, 5, 1, 20, "Carton", "Here") ?? "", /takes 20 empty Carton; 5 are at Here/);
  });

  test("a filling asks only what it cannot work out: the tank, the product and the cans — empty cans and boxes come oldest first", async () => {
    const { fc, data } = await as("kamalkant");
    const me = { head: false, area: "filling" };
    /* The 5 L task: boxed, and not the 1 L one the test above sends. */
    const t = open(data, "filling", (x) => data.sku[x.item!].size === "5 L");
    assert.deepEqual(stepsOf(t), ["identify", "team", "fbox", "review"], "no scan-the-liquid, can-size, scan-the-cans or count step");
    const k = data.sku[t.item!];

    /* Typed rather than scanned: the tanks he can fill from here, oldest first, narrowed by what he types. */
    const tanks = fillableLots(me, data);
    assert.ok(tanks.length > 0 && tanks.every((l) => l.type === "sfg" && l.status === "ok" && l.loc === data.loc && l.avail > 0));
    assert.deepEqual(tanks.map((l) => l.made ?? "9999"), tanks.map((l) => l.made ?? "9999").slice().sort(), "oldest first");
    const one = tanks[0];
    assert.ok(fillableLots(me, data, one.code.slice(-4).toLowerCase()).some((l) => l.code === one.code), "a few letters of the code find it, any case");
    assert.deepEqual(fillableLots(me, data, "NO-SUCH-TANK"), []);
    /* The search under the list: the base liquid's name, however it is spaced or capitalised. */
    const named = data.sfg[one.item].n;
    const said = named.toLowerCase().replace(/\s+/g, "").slice(0, 4);
    assert.ok(fillableLots(me, data, "", undefined, said).some((l) => l.code === one.code), "a few letters of the name find it");
    assert.ok(fillableLots(me, data, "", undefined, said).every((l) => data.sfg[l.item].n.toLowerCase().replace(/\s+/g, "").includes(said) || l.code.toLowerCase().includes(said)));
    assert.deepEqual(fillableLots(me, data, "", undefined, "no such liquid"), []);
    assert.ok(fillableLots(me, data, "", k.sfg).every((l) => l.item === k.sfg), "in a job, only the base its product is made of");
    assert.deepEqual(fillableLots({ head: false, area: "packing" }, data), [], "nothing for somebody who does not fill");

    /* Empty cans: never scanned — the oldest lot here with stock. */
    const can = fifoCanLot(data, k.pm);
    assert.ok(can, "the seed holds empty cans of this size here");
    const cans = Object.values(data.lots).filter((l) => l.type === "pm" && l.item === k.pm && l.loc === data.loc && l.status === "ok");
    assert.equal(can, cans.slice().sort((a, b) => (a.made ?? "").localeCompare(b.made ?? "") || a.code.localeCompare(b.code))[0].code);
    assert.equal(fifoCanLot(data, ""), null, "a fill with no can takes none");

    /* "Is this correct?" says what is missing, in words. */
    const base: Draft = { team: t.team, down: false, downR: null, downMin: null, sku: t.item, sfg: null, pm: can, filled: 10, rej: 0, rejR: null };
    assert.equal(fillCheck(data, base), "Choose the base liquid");
    const d: Draft = { ...base, sfg: t.sfg! };
    assert.equal(fillCheck(data, { ...d, filled: null }), "Enter how many cans you are filling");
    assert.match(fillCheck(data, { ...d, filled: 1e7 }), /^Not enough base liquid/);
    assert.equal(fillCheck(data, { ...d, pm: null }), "", "the empty cans are the ERP's to count: it draws them from every lot, not the oldest alone");
    assert.equal(fillCheck(data, d), "");
    assert.equal(stepCheck(data, t, d, "identify"), "", "the step's check is the same");
    assert.equal(stepCheck(data, t, base, "identify"), "Choose the base liquid", "a job with no tank stops here, not at the office");
    assert.equal(stepCheck(data, t, { ...d, team: { ...d.team, owner: null } }, "team"), "Choose who is doing the refill");

    /* Boxes for packing: worked out from the cans, the box's lot oldest first. */
    const opts = fillBoxOptions(data, t.item);
    assert.ok(opts.length > 0, "a 5 L can is boxed");
    const b = data.box[opts[0]];
    const plan = fillBoxPlan(data, opts[0], b.cpb * 3 + 1)!;
    assert.deepEqual([plan.boxes, plan.loose, plan.need], [3, 1, 3 * (b.empty ?? 1)], "full boxes follow the cans; the rest are left over");
    const lots = data.boxLots?.[opts[0]] ?? [];
    assert.deepEqual(lots.map((l) => l.first), lots.map((l) => l.first).slice().sort(), "box lots come oldest first");
    assert.equal(plan.lot, lots[0]?.code ?? null);
    assert.equal(fillBoxPlan(data, null, 10), null);

    /* It posts as before, and the job keeps what it named for packing. */
    const r = await submitJob(fc, sub(t, { ...d, fbox: opts[0], team: { ...d.team, op: d.team.op ?? floor.users.kamalkant.id } }));
    assert.equal(r.kind, "done", JSON.stringify(r));
    const [row] = await q<{ can: string | null; box: string | null }>(sql`select out->>'emptyCanLot' as can, out->>'packBox' as box from factory_tasks where id = ${t.id}`);
    assert.deepEqual([row.can, row.box], [can, opts[0]]);
  });

  test("a packing worker starts a packing from the FG lot he scanned, and it posts from that lot", async () => {
    const { fc, data } = await as("ganesh");
    const me = { head: false, area: "packing" };
    /* A lot AND a box of its product that it fills and the godown has the empty
       boxes for — chosen together, because which lot comes first in the seed
       is not fixed. */
    const pick = Object.values(data.lots)
      .filter((l) => l.type === "fg" && l.status === "ok" && l.loc === data.loc)
      .flatMap((l) =>
        Object.keys(data.box)
          .filter((b) => {
            if (data.box[b].sku !== l.item || data.box[b].cpb > l.avail) return false;
            const n = packNeeds(data, b, Math.min(2, Math.floor(l.avail / data.box[b].cpb)));
            return !emptyBoxShort(n.emptyNeed, n.emptyHave, n.newBatches, data.box[b].batch, data.box[b].type, data.loc);
          })
          .map((b) => ({ lot: l, item: b })),
      )[0];
    assert.ok(pick, "the seed holds a boxed FG lot here, with the empty boxes to pack it");
    const { lot, item } = pick;
    const can = packFromLot(me, data, lot.code);
    assert.ok(can && can.ok, JSON.stringify(can));
    assert.ok(can.boxes.every((b) => data.box[b].sku === lot.item), "only boxes of this product are offered");
    assert.ok(can.boxes.includes(item));

    const mix = packFromLot({ head: false, area: "mixing" }, data, lot.code);
    assert.ok(mix && !mix.ok && !mix.show, "a mixing worker sees the lot and nothing to press");
    const empty = packFromLot(me, { ...data, lots: { ...data.lots, [lot.code]: { ...lot, status: "used", avail: 0 } } }, lot.code);
    assert.ok(empty && !empty.ok && empty.title === "Nothing left");
    const loose = packFromLot(me, { ...data, box: {} }, lot.code);
    assert.ok(loose && !loose.ok && loose.title === "Not packed in boxes");
    const few = packFromLot(me, { ...data, lots: { ...data.lots, [lot.code]: { ...lot, avail: 1 } } }, lot.code);
    if (Math.min(...can.boxes.map((b) => data.box[b].cpb)) > 1) assert.ok(few && !few.ok && few.title === "Not enough for one box");
    const need = packNeeds(data, item, 2);
    assert.equal(need.cans, 2 * data.box[item].cpb);

    const anil = (await as("anil")).fc;
    assert.equal((await startPackFromLot(anil, { lot: lot.code, item, qty: 1 })).ok, false, "mixing staff cannot start a packing");
    setTestUser(floor.users.ganesh);
    const other = Object.keys(data.box).find((b) => data.box[b].sku !== lot.item);
    if (other) assert.equal((await startPackFromLot(fc, { lot: lot.code, item: other, qty: 1 })).ok, false, "a box of another product is refused");
    assert.equal((await startPackFromLot(fc, { lot: lot.code, item, qty: 0 })).ok, false);

    const qty = Math.min(2, Math.floor(lot.avail / data.box[item].cpb));
    const made = await startPackFromLot(fc, { lot: lot.code, item, qty });
    assert.ok(made.ok, JSON.stringify(made));
    const { data: now } = await as("ganesh");
    const t = now.tasks.find((x) => x.id === (made.ok ? made.data.id : ""))!;
    assert.deepEqual([t.proc, t.item, t.target], ["packing", item, qty]);
    assert.equal(t.team.owner, floor.users.ganesh.id, "he is in charge");

    const d: Draft = { team: { ...t.team, op: t.team.op ?? floor.users.ganesh.id }, down: false, downR: null, downMin: null, box: item, fg: [{ lot: lot.code }], fromLot: lot.code, boxes: qty };
    const r = await submitJob(fc, sub(t, d));
    assert.equal(r.kind, "done", JSON.stringify(r));
    const [drawn] = await q<{ cans: number }>(sql`select coalesce(sum(cans), 0)::int as cans from erp_pack_lines where fg_lot_code = ${lot.code} and remarks = ${"Factory app · " + t.id}`);
    assert.equal(drawn.cans, qty * data.box[item].cpb, "the cans came out of the scanned lot");
  });
});

describe("dispatch", () => {
  test("loading is checked against the allocation, and checking it never marks the order dispatched", async () => {
    const { fc, data } = await as("imran");
    const given = (x: Task) => { const o = data.orders[x.order!]; return !!o && !o.blocked && o.lines.every((ln) => ln.alloc.reduce((a, z) => a + z[1], 0) >= ln.qty); };
    const t = open(data, "dispatch", given);
    const o = data.orders[t.order!];
    const loads = Object.fromEntries(o.lines.flatMap((ln) => ln.alloc.map((a) => [a[0], a[1]])));
    const short = { ...loads, [Object.keys(loads)[0]]: 1 };
    const checks = { seal: true, labels: true, clean: true, papers: true };
    const bad = await submitJob(fc, sub(t, { team: t.team, down: null, downR: null, downMin: null, loads: short, checks, photo: "10:00" }));
    assert.equal(bad.kind, "failed");
    assert.equal((bad as { step: string }).step, "load");
    const ok = await submitJob(fc, sub(t, { team: t.team, down: null, downR: null, downMin: null, loads, checks, photo: "10:00" }));
    assert.equal(ok.kind, "done", JSON.stringify(ok));
    const [v] = await q<{ verification: string; status: string }>(sql`
      select d.verification, d.dispatch_status as status from erp_order_details d join erp_orders o on o.id = d.order_id where o.order_no = ${Number(t.order!.replace("SO-", ""))} limit 1`);
    assert.deepEqual([v.verification, v.status], ["Pending", "Pending"], "the office still sends it");
  });

  test("an order the office has not readied cannot be loaded", async () => {
    const { data } = await as("imran");
    assert.ok(data.tasks.some((t) => t.proc === "dispatch" && t.status === "blocked"));
  });
  test("a box label scanned on the lorry is counted by the ERP's own dispatch scan, once, and can be taken off", async () => {
    const { fc, data } = await as("imran");
    /* The order the test above checked: loaded, still not sent, so still on the floor. */
    const t = data.tasks.find((x) => x.proc === "dispatch" && x.order && data.orders[x.order] && !data.orders[x.order].blocked)!;
    const no = Number(t.order!.replace("SO-", ""));
    const [bc] = await q<{ from: string; lot: string; godown: string; sku: string; cpb: number; fg: string | null }>(sql`
      select b.lot_from as "from", b.lot_code as lot, b.godown_id as godown, o.sku_id as sku, coalesce(p.cans_per_box, 1) as cpb, b.finished_good_id as fg
        from erp_batch_codes b join erp_orders o on o.id = b.order_id join products p on p.id = o.sku_id
       where o.order_no = ${no} limit 1`);
    /* Packing printed a label per box; take one of this lot's, or print one. */
    const [had] = await q<{ id: string }>(sql`select id from erp_units where lot_from = ${bc.from} and lot_code = ${bc.lot} and status = 'available' order by id limit 1`);
    const id = had?.id ?? (bc.from === "pack" ? "BX" : "LU") + "-991231-" + String(Date.now() % 1e6).padStart(6, "0");
    if (!had)
      await db.execute(sql`
        insert into erp_units (id, kind, sku_id, lot_from, lot_code, finished_good_id, seq, cans, godown_id, status)
        values (${id}, ${bc.from === "pack" ? "box" : "loose"}, ${bc.sku}, ${bc.from}, ${bc.lot}, ${bc.fg}, 1, ${bc.from === "pack" ? bc.cpb : 1}, ${bc.godown}, 'available')`);

    assert.equal(boxCode("https://one.mahekindia.com/t/" + id.toLowerCase() + "?x=1"), id, "a QR carrying the tracking link reads as the box");
    const first = await scanBox(fc, t.order!, id);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.board?.boxes.length, 1);
    assert.equal(first.board?.perLot[bc.lot], 1);
    const [u] = await q<{ status: string; by: string }>(sql`select status, scanned_by_id as by from erp_units where id = ${id}`);
    assert.deepEqual([u.status, u.by], ["scanned", fc.user.id], "the desk sees the same box, scanned by the loader");
    const [log] = await q<{ n: number }>(sql`select count(*)::int as n from erp_dispatch_scans where code = ${id} and result = 'ok'`);
    assert.equal(log.n, 1);

    const again = await scanBox(fc, t.order!, id);
    assert.equal(again.ok, false);
    assert.equal((again as { title: string }).title, "Already scanned");
    assert.ok(!again.ok && again.repeat, "the phone is told it is on this order already — amber, not a stop");
    assert.equal((await loadBoard(fc, t.order!))?.boxes.length, 1, "scanned twice, counted once");

    const info = await boxInfo(id);
    assert.ok(info.ok && info.line.includes(t.order!), JSON.stringify(info));

    const off = await unloadBox(fc, t.order!, id);
    assert.equal(off.ok, true, JSON.stringify(off));
    assert.equal(off.board?.boxes.length, 0);
    const [back] = await q<{ status: string }>(sql`select status from erp_units where id = ${id}`);
    assert.equal(back.status, "available");

    const stranger = await scanBox((await as("anil")).fc, t.order!, id);
    assert.equal(stranger.ok, false);
    assert.equal((stranger as { title: string }).title, "Not your work", "mixing does not load lorries");
    const elsewhere = await scanBox(fc, "SO-999999", id);
    assert.equal((elsewhere as { title: string }).title, "This order is not here");
  });

  test("a Ready order with no lots given is not held: scanning on the lorry gives it its lot", async () => {
    const { fc, data } = await as("imran");
    const t = data.tasks.find((x) => x.proc === "dispatch" && x.order && data.orders[x.order] && !data.orders[x.order].blocked)!;
    const no = Number(t.order!.replace("SO-", ""));
    const [bc] = await q<{ from: string; lot: string; godown: string; sku: string; cpb: number; fg: string | null; orderId: string }>(sql`
      select b.lot_from as "from", b.lot_code as lot, b.godown_id as godown, o.sku_id as sku, coalesce(p.cans_per_box, 1) as cpb, b.finished_good_id as fg, o.id as "orderId"
        from erp_batch_codes b join erp_orders o on o.id = b.order_id join products p on p.id = o.sku_id
       where o.order_no = ${no} limit 1`);
    /* The office stopped giving lots: Ready is all an order carries now. */
    await db.execute(sql`delete from erp_batch_codes where order_id in (select id from erp_orders where order_no = ${no})`);
    const before = (await as("imran")).data;
    const o = before.orders[t.order!];
    assert.equal(o.blocked, undefined, "a Ready order is loadable without lots given");
    assert.equal(stepCheck(before, t, {} as Draft, "order"), "");
    assert.match(stepCheck(before, t, {} as Draft, "load"), /still|found/, "the load step asks for the scan");

    const [had] = await q<{ id: string }>(sql`select id from erp_units where lot_from = ${bc.from} and lot_code = ${bc.lot} and status = 'available' order by id limit 1`);
    const id = had?.id ?? (bc.from === "pack" ? "BX" : "LU") + "-991230-" + String(Date.now() % 1e6).padStart(6, "0");
    if (!had)
      await db.execute(sql`
        insert into erp_units (id, kind, sku_id, lot_from, lot_code, finished_good_id, seq, cans, godown_id, status)
        values (${id}, ${bc.from === "pack" ? "box" : "loose"}, ${bc.sku}, ${bc.from}, ${bc.lot}, ${bc.fg}, 1, ${bc.from === "pack" ? bc.cpb : 1}, ${bc.godown}, 'available')`);
    const r = await scanBox(fc, t.order!, id);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(r.ok && r.stale && !r.data, "an allocating box scan answers at once and has the phone fetch the order in the background");
    const after = await bootstrap(fc);
    assert.ok(after.orders[t.order!].lines.some((ln) => ln.alloc.some((a) => a[0] === bc.lot)), "the scanned box's lot is given to the order");
    await unloadBox(fc, t.order!, id);
  });

  test("a lorry is loaded item by item: the server picks the order, the desk judges each box, and it is sent once everything is on", async () => {
    assert.equal(lorryKeyOf("  VRL   Logistics "), lorryKeyOf("vrl logistics"), "spacing and capitals are one lorry");
    assert.equal(lorryKeyOf(null), "L:");
    assert.equal(lorryWords("BX-1 is already scanned onto this order."), "BX-1 is already scanned onto this lorry.", "a loader is never shown an order");
    assert.equal(lorryWords("BX-1 is at Vasai; order 1042 leaves from Bhiwandi."), "BX-1 is at Vasai; this lorry leaves from Bhiwandi.");
    const { fc } = await as("imran");
    /* One Ready line on a lorry of its own, needing exactly one piece of a lot it is given. */
    const [ln] = await q<{ id: string; no: number; sku: string; boxed: boolean; cpb: number; from: string; lot: string; godown: string; fg: string | null }>(sql`
      select o.id, o.order_no as no, o.sku_id as sku, coalesce(pk.empty_boxes_required, 0) > 0 as boxed, coalesce(p.cans_per_box, 1) as cpb,
             b.lot_from as "from", b.lot_code as lot, b.godown_id as godown, b.finished_good_id as fg
        from erp_orders o join erp_batch_codes b on b.order_id = o.id join products p on p.id = o.sku_id
        left join erp_product_packing pk on pk.product_id = p.id
       where o.status = 'Ready' and o.godown_id = ${fc.godown.id} limit 1`);
    assert.ok(ln, "the seed has a Ready line with a lot given");
    await db.execute(sql`update erp_orders set transporter = case when id = ${ln.id} then ' Test  Lorry ' else 'Other Transport' end where godown_id = ${fc.godown.id}`);
    await db.execute(sql`update erp_orders set qty_cans = ${ln.boxed ? ln.cpb : 1} where id = ${ln.id}`);
    await db.execute(sql`delete from erp_units where order_id = ${ln.id}`);
    await db.execute(sql`delete from erp_batch_codes where order_id = ${ln.id} and id <> (select id from erp_batch_codes where order_id = ${ln.id} order by created_at limit 1)`);
    await db.execute(sql`update erp_batch_codes set quantity = 1 where order_id = ${ln.id}`);
    const key = lorryKeyOf("test lorry");
    const id = (ln.from === "pack" ? "BX" : "LU") + "-991229-" + String(Date.now() % 1e6).padStart(6, "0");
    await db.execute(sql`
      insert into erp_units (id, kind, sku_id, lot_from, lot_code, finished_good_id, seq, cans, godown_id, status)
      values (${id}, ${ln.from === "pack" ? "box" : "loose"}, ${ln.sku}, ${ln.from}, ${ln.lot}, ${ln.fg},
              (select coalesce(max(seq), 0) + 1 from erp_units where lot_from = ${ln.from} and lot_code = ${ln.lot}), ${ln.from === "pack" ? ln.cpb : 1}, ${ln.godown}, 'available')`);

    const before = (await as("imran")).data;
    const l = before.lorries?.[key];
    assert.ok(l, "the lorry is on Home: " + JSON.stringify(Object.keys(before.lorries ?? {})));
    assert.equal(l.name, "Test  Lorry");
    assert.deepEqual([l.items.length, l.target, l.loaded, l.orders, l.task], [1, 1, 0, 1, null], "looking starts nothing");

    const find = await lorryFind(fc, id);
    assert.ok(find.ok && find.lorries.some((x) => x.key === key), JSON.stringify(find));
    assert.equal((await lorryScan((await as("anil")).fc, key, id, null)).ok, false, "mixing does not load lorries");

    /* A box of other stock: refused, and it can be asked about against the item still short. */
    const [other] = await q<{ id: string }>(sql`select id from products where id <> ${ln.sku} limit 1`);
    const wrong = "BX-991228-" + String(Date.now() % 1e6).padStart(6, "0");
    await db.execute(sql`
      insert into erp_units (id, kind, sku_id, lot_from, lot_code, seq, cans, godown_id, status)
      values (${wrong}, 'box', ${other.id}, 'pack', 'TESTLOT-X', 1, 1, ${ln.godown}, 'available')`);
    const bad = await lorryScan(fc, key, wrong, null);
    assert.equal(bad.ok, false);
    assert.ok(!bad.ok && bad.override?.some((x) => x.sku === ln.sku), JSON.stringify(bad));
    assert.equal(bad.task, null, "a wrong first scan makes no job");
    const ask = await lorryOverride(fc, key, wrong, ln.sku, "Customer agreed on the phone with Deepa");
    assert.equal(ask.ok, true, JSON.stringify(ask));
    const [ov] = await q<{ order: string; status: string }>(sql`select order_id as "order", status from erp_dispatch_overrides where unit_id = ${wrong}`);
    assert.deepEqual([ov.order, ov.status], [ln.id, "Pending"], "the override names the short line");
    const own = await lorryDecide(fc, key, (await lorryBoard(fc, key))!.overrides[0].id, true, null);
    assert.equal(own.ok, false, "nobody decides their own override");

    const first = await lorryScan(fc, key, id, null);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.ok(first.ok && /^T-/.test(first.task), "the first scan that loads something makes the job");
    const [u] = await q<{ status: string; order: string }>(sql`select status, order_id as "order" from erp_units where id = ${id}`);
    assert.deepEqual([u.status, u.order], ["scanned", ln.id], "the desk holds the box, on the line the server chose");
    const again = await lorryScan(fc, key, id, first.ok ? first.task : null);
    assert.equal(again.ok, false);
    assert.equal((again as { title: string }).title, "Already on the lorry");
    assert.ok(!again.ok && again.repeat, "the phone is told it is on this lorry already — amber, not a stop");
    assert.ok(!bad.ok && !bad.repeat, "wrong stock is a refusal, never a repeat");

    const off = await lorryUnload(fc, key, id);
    assert.equal(off.ok, true, JSON.stringify(off));
    assert.equal(off.board?.boxes.length, 0);
    const on = await lorryScan(fc, key, id, first.ok ? first.task : null);
    assert.ok(on.ok && first.ok && on.task === first.task, "one job per lorry");

    const now = (await as("imran")).data;
    const job = now.tasks.find((t) => first.ok && t.id === first.task)!;
    assert.ok(isLorryTask(job));
    assert.deepEqual(stepsOf(job), ["load", "team", "review"]);
    assert.equal(now.lorries?.[key]?.loaded, 1);
    assert.equal(now.lorries?.[key]?.loader, fc.user.id);
    assert.equal(stepCheck(now, job, {} as Draft, "load"), "");
    const team = { ...job.team, op: job.team.op ?? fc.user.id };
    const sent = await submitJob(fc, sub(job, { team, down: null, downR: null, downMin: null, lorry: key }));
    assert.equal(sent.kind, "done", JSON.stringify(sent));
    const [legacy] = await q<{ status: string }>(sql`select status from factory_tasks where proc = 'dispatch' and order_no = ${String(ln.no)} limit 1`);
    assert.ok(!legacy || legacy.status === "done", "the older one-order job is closed with it");
    const done = (await as("imran")).data;
    assert.equal(done.lorries?.[key]?.sent, true, "loaded and sent: waiting on the office");
    const [v] = await q<{ verification: string }>(sql`select verification from erp_order_details where order_id = ${ln.id}`);
    assert.equal(v.verification, "Pending", "the office still verifies it");
    await lorryUnload(fc, key, id);
  });

  test("an order with dispatch stickers loads by box AND sticker, either first; the sticker pins the line and goes on one box only", async () => {
    assert.equal(stickerCode("ds 234567"), "DS-234567", "typed off the sticker: any case, with or without the dash");
    assert.equal(stickerCode("DS234567"), "DS-234567");
    assert.equal(stickerCode("DS-23456"), null, "six digits, no fewer");
    assert.equal(stickerCode("ds 7k3qx9"), "DS-7K3QX9", "the first stickers' letter ids still read");
    assert.equal(stickerCode("DS-7K3QX0"), null, "a letter id has no 0, O, 1, I or L");
    const { fc } = await as("imran");
    const [ln] = await q<{ id: string; no: number; sku: string; boxed: boolean; cpb: number; from: string; lot: string; godown: string; fg: string | null }>(sql`
      select o.id, o.order_no as no, o.sku_id as sku, coalesce(pk.empty_boxes_required, 0) > 0 as boxed, coalesce(p.cans_per_box, 1) as cpb,
             b.lot_from as "from", b.lot_code as lot, b.godown_id as godown, b.finished_good_id as fg
        from erp_orders o join erp_batch_codes b on b.order_id = o.id join products p on p.id = o.sku_id
        left join erp_product_packing pk on pk.product_id = p.id
       where o.status = 'Ready' and o.godown_id = ${fc.godown.id} and coalesce(pk.empty_boxes_required, 0) > 0 limit 1`);
    assert.ok(ln, "the seed has a boxed Ready line with a lot given");
    await db.execute(sql`update erp_orders set transporter = case when id = ${ln.id} then 'Sticker Lorry' else 'Other Transport' end where godown_id = ${fc.godown.id}`);
    await db.execute(sql`update erp_orders set qty_cans = ${ln.boxed ? ln.cpb * 2 : 2} where id = ${ln.id}`);
    await db.execute(sql`update erp_units set status = 'available', order_id = null where order_id = ${ln.id}`);
    await db.execute(sql`delete from erp_batch_codes where order_id = ${ln.id} and id <> (select id from erp_batch_codes where order_id = ${ln.id} order by created_at limit 1)`);
    await db.execute(sql`update erp_batch_codes set quantity = 2 where order_id = ${ln.id}`);
    const key = lorryKeyOf("sticker lorry");
    const unit = async (prefix: string, sku = ln.sku, lot = ln.lot) => {
      const id = (ln.from === "pack" ? "BX" : "LU") + "-" + prefix + "-" + String(Date.now() % 1e6).padStart(6, "0");
      await db.execute(sql`
        insert into erp_units (id, kind, sku_id, lot_from, lot_code, finished_good_id, seq, cans, godown_id, status)
        values (${id}, ${ln.from === "pack" ? "box" : "loose"}, ${sku}, ${ln.from}, ${lot}, ${sku === ln.sku ? ln.fg : null},
                (select coalesce(max(seq), 0) + 1 from erp_units where lot_from = ${ln.from} and lot_code = ${lot}), ${ln.from === "pack" ? ln.cpb : 1}, ${ln.godown}, 'available')`);
      return id;
    };
    const box1 = await unit("991101"), box2 = await unit("991102");
    const [other] = await q<{ id: string }>(sql`select id from products where id <> ${ln.sku} limit 1`);
    const wrong = await unit("991103", other.id, "TESTLOT-S");

    /* Printed: one id a piece, the same ids printed again, and fewer pieces cancel the last. */
    await ensureStickers(ln.no, new Map([[ln.id, 3]]), fc.user.id);
    const three = (await stickerPlaces(db, [ln.no])).map((x) => x.id);
    await ensureStickers(ln.no, new Map([[ln.id, 3]]), fc.user.id);
    assert.deepEqual((await stickerPlaces(db, [ln.no])).map((x) => x.id), three, "a reprint prints the same ids");
    await ensureStickers(ln.no, new Map([[ln.id, 2]]), fc.user.id);
    const places = await stickerPlaces(db, [ln.no]);
    assert.deepEqual(places.map((x) => [x.pos, x.of]), [[1, 2], [2, 2]], "two pieces: 1 of 2, 2 of 2");
    const [s1, s2] = places.map((x) => x.id);
    const gone = three.find((x) => !places.some((p) => p.id === x))!;

    const board0 = (await lorryBoard(fc, key))!;
    assert.deepEqual(board0.stickers?.map((x) => [x.orderNo, x.loaded, x.total, x.missing]), [[ln.no, 0, 2, [1, 2]]]);

    /* Box first: held, not loaded. Another box before its sticker is refused, and the first is still held. */
    const a = await lorryScan(fc, key, box1, null, null);
    assert.ok(a.ok && a.half?.kind === "box" && a.half.code === box1, JSON.stringify(a));
    const [u0] = await q<{ status: string }>(sql`select status from erp_units where id = ${box1}`);
    assert.equal(u0.status, "available", "half a pair writes nothing");
    const twice = await lorryScan(fc, key, box2, null, box1);
    assert.ok(!twice.ok && twice.title === "Scan its sticker first" && twice.half?.code === box1, JSON.stringify(twice));
    const paired = await lorryScan(fc, key, s1.toLowerCase().replace("-", ""), null, box1);
    assert.ok(paired.ok && !paired.half && paired.title === "On the lorry", JSON.stringify(paired));
    const [u1] = await q<{ status: string; order: string }>(sql`select status, order_id as "order" from erp_units where id = ${box1}`);
    assert.deepEqual([u1.status, u1.order], ["scanned", ln.id]);
    const [st1] = await q<{ unit: string }>(sql`select unit_id as unit from erp_dispatch_stickers where id = ${s1}`);
    assert.equal(st1.unit, box1, "the sticker is paired with its box");
    const rep = await lorryScan(fc, key, s1, null, null);
    assert.ok(!rep.ok && rep.repeat, "the same sticker again: already on, amber, not a stop");

    /* Sticker first: the box of another product does not match it, and nothing is held after. */
    const b = await lorryScan(fc, key, s2, null, null);
    assert.ok(b.ok && b.half?.kind === "sticker" && b.half.code === s2, JSON.stringify(b));
    const mis = await lorryScan(fc, key, wrong, null, s2);
    assert.ok(!mis.ok && mis.title === "Box and sticker do not match" && !mis.half, JSON.stringify(mis));
    const ok2 = await lorryScan(fc, key, box2, null, s2);
    assert.ok(ok2.ok && !ok2.half, JSON.stringify(ok2));
    assert.deepEqual(ok2.ok && ok2.board.stickers?.map((x) => [x.loaded, x.total, x.missing]), [[2, 2, []]]);

    /* A cancelled sticker, a sticker from another lorry, and Home. */
    const cancelled = await lorryScan(fc, key, gone, null, null);
    assert.ok(!cancelled.ok && cancelled.title === "This sticker was cancelled", JSON.stringify(cancelled));
    const [elsewhere] = await q<{ id: string; no: number }>(sql`
      select o.id, o.order_no as no from erp_orders o left join erp_order_details d on d.order_id = o.id
       where o.status = 'Ready' and o.godown_id = ${fc.godown.id} and o.id <> ${ln.id} and coalesce(d.verification, '') <> 'Verified' limit 1`);
    if (elsewhere) {
      await ensureStickers(elsewhere.no, new Map([[elsewhere.id, 1]]), fc.user.id);
      const far = (await stickerPlaces(db, [elsewhere.no])).find((x) => x.lineId === elsewhere.id)!;
      const no = await lorryScan(fc, key, far.id, null, null);
      assert.ok(!no.ok && no.title === "Not for this lorry", JSON.stringify(no));
      const home = await lorryFind(fc, far.id);
      assert.ok(home.ok && home.lorries[0].key === lorryKeyOf("Other Transport"), JSON.stringify(home));
    }

    /* Taken off: its sticker is free for the box that goes on in its place. */
    assert.equal((await lorryUnload(fc, key, box1)).ok, true);
    const [st2] = await q<{ unit: string | null }>(sql`select unit_id as unit from erp_dispatch_stickers where id = ${s1}`);
    assert.equal(st2.unit, null);
    await lorryUnload(fc, key, box2);

    /* Queued together, a box and its sticker pair inside one batch: what the first leaves held is what the second is judged with. */
    const chain = await lorryScanBatch(fc, key, null, null, [{ id: "SC-pair-" + randomUUID(), code: box1 }, { id: "SC-pair-" + randomUUID(), code: s1 }]);
    const [c1, c2] = chain.results;
    assert.ok(c1?.ok && c1.half?.kind === "box", JSON.stringify(chain.results));
    assert.ok(c2?.ok && !c2.half && c2.title === "On the lorry", JSON.stringify(chain.results));
    assert.equal(chain.half, null, "the pair is in: nothing held after it");
    await lorryUnload(fc, key, box1);
  });

  test("a loose can goes on the lorry by its own label, even where the order printed dispatch stickers for its cans", async () => {
    /* Every loose line printed with stickers asked for one on each can, which nobody sticks on a can:
       not one loose sticker was ever paired, and the loaders went to the ERP desk instead. */
    const { fc } = await as("imran");
    /* The seed's loose line, given an FG lot of its own finished good here: earlier tests take its lot away. */
    const [ln] = await q<{ id: string; no: number; sku: string; lot: string; godown: string; fg: string }>(sql`
      select o.id, o.order_no as no, o.sku_id as sku, e.lot_code as lot, o.godown_id as godown, p.finished_good_id as fg
        from erp_orders o join products p on p.id = o.sku_id
        left join erp_product_packing pk on pk.product_id = p.id
        join erp_fg_entries e on e.finished_good_id = p.finished_good_id and e.godown_id = o.godown_id
       where o.status = 'Ready' and o.godown_id = ${fc.godown.id} and coalesce(pk.empty_boxes_required, 0) = 0 limit 1`);
    assert.ok(ln, "the seed has a loose Ready line and an FG lot of what it sells");
    await db.execute(sql`update erp_orders set transporter = case when id = ${ln.id} then 'Loose Lorry' else 'Other Transport' end where godown_id = ${fc.godown.id}`);
    await db.execute(sql`update erp_orders set qty_cans = 2 where id = ${ln.id}`);
    await db.execute(sql`update erp_units set status = 'available', order_id = null where order_id = ${ln.id}`);
    await db.execute(sql`delete from erp_batch_codes where order_id = ${ln.id}`);
    await db.execute(sql`
      insert into erp_batch_codes (id, order_id, lot_from, lot_code, finished_good_id, godown_id, quantity)
      values (${"bc_loose_" + randomUUID()}, ${ln.id}, 'fg', ${ln.lot}, ${ln.fg}, ${ln.godown}, 2)`);
    const key = lorryKeyOf("loose lorry");
    const can = "LU-991104-" + String(Date.now() % 1e6).padStart(6, "0");
    await db.execute(sql`
      insert into erp_units (id, kind, sku_id, lot_from, lot_code, finished_good_id, seq, cans, godown_id, status)
      values (${can}, 'loose', ${ln.sku}, 'fg', ${ln.lot}, ${ln.fg}, (select coalesce(max(seq), 0) + 1 from erp_units where lot_from = 'fg' and lot_code = ${ln.lot}), 1, ${ln.godown}, 'available')`);
    await ensureStickers(ln.no, new Map([[ln.id, 2]]), fc.user.id);
    assert.equal((await stickerPlaces(db, [ln.no])).filter((x) => x.lineId === ln.id).length, 2, "the line has a sticker for each can");

    const board0 = (await lorryBoard(fc, key))!;
    assert.ok((board0.stickers ?? []).every((x) => x.orderNo !== ln.no), "a loose can's sticker is never shown as still to load: " + JSON.stringify(board0.stickers));
    const pack = await lorryPack(fc, key);
    assert.ok(pack && pack.lines.every((l) => !l.stickered), "the phone's own judge does not ask for a sticker either");

    const on = await lorryScan(fc, key, can, null, null);
    assert.ok(on.ok && !on.half && on.title === "On the lorry", JSON.stringify(on));
    const [u] = await q<{ status: string; order: string }>(sql`select status, order_id as "order" from erp_units where id = ${can}`);
    assert.deepEqual([u.status, u.order], ["scanned", ln.id]);
    await lorryUnload(fc, key, can);
    /* Left as the seed had it, for the tests after: no lot on the loose line, no stickers. */
    await db.execute(sql`delete from erp_batch_codes where order_id = ${ln.id}`);
    await db.execute(sql`update erp_dispatch_stickers set status = 'cancelled', unit_id = null where order_id = ${ln.id}`);
  });

  test("queued scans are judged in one call and in order: a refusal stops the batch, and a resend is answered from the scan log", async () => {
    const { fc } = await as("imran");
    const [ln] = await q<{ id: string; no: number; sku: string; boxed: boolean; cpb: number; from: string; lot: string; godown: string; fg: string | null }>(sql`
      select o.id, o.order_no as no, o.sku_id as sku, coalesce(pk.empty_boxes_required, 0) > 0 as boxed, coalesce(p.cans_per_box, 1) as cpb,
             b.lot_from as "from", b.lot_code as lot, b.godown_id as godown, b.finished_good_id as fg
        from erp_orders o join erp_batch_codes b on b.order_id = o.id join products p on p.id = o.sku_id
        left join erp_product_packing pk on pk.product_id = p.id
       where o.status = 'Ready' and o.godown_id = ${fc.godown.id} limit 1`);
    assert.ok(ln, "the seed has a Ready line with a lot given");
    await db.execute(sql`update erp_orders set transporter = case when id = ${ln.id} then 'Batch Lorry' else 'Other Transport' end where godown_id = ${fc.godown.id}`);
    await db.execute(sql`update erp_orders set qty_cans = ${ln.boxed ? ln.cpb * 2 : 2} where id = ${ln.id}`);
    await db.execute(sql`update erp_units set status = 'available', order_id = null where order_id = ${ln.id}`);
    /* The sticker test above printed stickers for this same line: cancelled, it loads by box alone. */
    await db.execute(sql`update erp_dispatch_stickers set status = 'cancelled', unit_id = null where order_id = ${ln.id}`);
    await db.execute(sql`delete from erp_batch_codes where order_id = ${ln.id} and id <> (select id from erp_batch_codes where order_id = ${ln.id} order by created_at limit 1)`);
    await db.execute(sql`update erp_batch_codes set quantity = 2 where order_id = ${ln.id}`);
    const key = lorryKeyOf("batch lorry");
    const unit = async (prefix: string, sku = ln.sku, lot = ln.lot) => {
      const id = (ln.from === "pack" ? "BX" : "LU") + "-" + prefix + "-" + String(Date.now() % 1e6).padStart(6, "0");
      await db.execute(sql`
        insert into erp_units (id, kind, sku_id, lot_from, lot_code, finished_good_id, seq, cans, godown_id, status)
        values (${id}, ${ln.from === "pack" ? "box" : "loose"}, ${sku}, ${ln.from}, ${lot}, ${sku === ln.sku ? ln.fg : null},
                (select coalesce(max(seq), 0) + 1 from erp_units where lot_from = ${ln.from} and lot_code = ${lot}), ${ln.from === "pack" ? ln.cpb : 1}, ${ln.godown}, 'available')`);
      return id;
    };
    const box1 = await unit("991201"), box2 = await unit("991202");
    const [other] = await q<{ id: string }>(sql`select id from products where id <> ${ln.sku} limit 1`);
    const wrong = await unit("991203", other.id, "TESTLOT-B");
    const ids = [0, 1, 2, 3, 4].map(() => "SC-test-" + randomUUID());
    const at = new Date().toISOString();
    /* On, on again, wrong stock, and one more behind it. */
    const scans = [box1, box1, wrong, box2].map((code, i) => ({ id: ids[i], code, at }));

    const r = await lorryScanBatch(fc, key, null, null, scans);
    assert.deepEqual(r.results.map((x) => [x.id, x.ok, !x.ok && !!x.repeat]), [[ids[0], true, false], [ids[1], false, true], [ids[2], false, false]], JSON.stringify(r.results));
    assert.deepEqual(r.notJudged, [ids[3]], "the scan behind the refusal is handed back, not judged");
    assert.ok(r.task && /^T-/.test(r.task), "the first box on made the lorry's job");
    assert.ok(r.board, "one board for the whole batch");
    assert.deepEqual(r.board, await lorryBoard(fc, key), "read after the last scan: the lorry as it stands");
    const statusOf = async () => Object.fromEntries((await q<{ id: string; status: string }>(sql`select id, status from factory_scan_events where id in ${inList(ids)}`)).map((x) => [x.id, x.status]));
    assert.deepEqual(await statusOf(), { [ids[0]]: "accepted", [ids[1]]: "repeat", [ids[2]]: "refused", [ids[3]]: "not_judged" }, "every scan received is on record, judged or not");
    const [u2] = await q<{ status: string }>(sql`select status from erp_units where id = ${box2}`);
    assert.equal(u2.status, "available", "nothing behind a refusal is written");

    /* The answer lost on the way back: the phone sends the same ids, and gets the same answers with nothing written twice. */
    const again = await lorryScanBatch(fc, key, r.task, null, scans.slice(0, 3), [{ id: ids[0], ms: 840 }]);
    assert.deepEqual(again.results, r.results, "a resend is answered from the log");
    assert.ok(again.board, "the board still comes, though nothing was judged");
    const [n] = await q<{ n: number }>(sql`select count(*)::int as n from erp_units where order_id = ${ln.id} and status = 'scanned'`);
    assert.equal(n.n, 1, "one box on, however many times it was sent");
    const [w] = await q<{ ms: number | null }>(sql`select wait_ms as ms from factory_scan_events where id = ${ids[0]}`);
    assert.equal(w.ms, 840, "how long the loader waited is kept against the scan");

    /* Scanned again after the refusal was read: a new id, judged, on the same job. */
    const last = await lorryScanBatch(fc, key, r.task, null, [{ id: ids[4], code: box2 }]);
    assert.ok(last.results[0]?.ok && last.task === r.task, JSON.stringify(last));

    /* An id this phone did not mint is not answered from somebody else's record. */
    const { fc: anil } = await as("anil");
    const theirs = await lorryScanBatch(anil, key, null, null, [{ id: ids[0], code: box1 }]);
    assert.ok(!theirs.results[0]?.ok && theirs.results[0]?.title === "Not counted", JSON.stringify(theirs.results));

    await as("imran");
    await lorryUnload(fc, key, box1);
    await lorryUnload(fc, key, box2);

    /* FOLLOW: the offline-first phone. A refusal stops nothing; what the phone refused is recorded and never judged; what it took and the server will not count is said, and the scan behind it still goes on. */
    const fid = [0, 1, 2, 3].map(() => "SC-follow-" + randomUUID());
    const took = { result: "accepted", line: ln.id, why: "matched", us: 5, packAt: at };
    const said = { result: "refused", line: null, why: "mismatch", us: 5, packAt: at };
    const f1 = await lorryScanBatch(fc, key, last.task, null, [
      { id: fid[0], code: wrong, at, local: said, held: null },
      { id: fid[1], code: box1, at, local: took, held: null },
      { id: fid[2], code: wrong, at, local: took, held: null },
      { id: fid[3], code: box2, at, local: took, held: null },
    ], [], null, true);
    assert.deepEqual(f1.notJudged, [], "follow mode judges the whole batch");
    assert.deepEqual(f1.results.map((x) => [x.id, x.ok]), [[fid[0], false], [fid[1], true], [fid[2], false], [fid[3], true]], JSON.stringify(f1.results));
    assert.deepEqual(await (async () => Object.fromEntries((await q<{ id: string; status: string }>(sql`select id, status from factory_scan_events where id in ${inList(fid)}`)).map((x) => [x.id, x.status])))(),
      { [fid[0]]: "refused", [fid[1]]: "accepted", [fid[2]]: "refused", [fid[3]]: "accepted" });
    const [phoneSaid] = await q<{ text: string; ms: number }>(sql`select result->>'text' as text, judge_ms as ms from factory_scan_events where id = ${fid[0]}`);
    assert.match(phoneSaid.text, /Refused on the phone/, "the phone's refusal is on record as the phone's");
    const [wu] = await q<{ status: string }>(sql`select status from erp_units where id = ${wrong}`);
    assert.equal(wu.status, "available", "a box the phone refused is never counted by the server");
    const [n2] = await q<{ n: number }>(sql`select count(*)::int as n from erp_units where order_id = ${ln.id} and status = 'scanned'`);
    assert.equal(n2.n, 2, "both good boxes on, the one behind a refusal included");
    const resent = await lorryScanBatch(fc, key, last.task, null, [{ id: fid[0], code: wrong, at, local: took, held: null }], [], null, true);
    assert.equal(resent.results[0]?.ok, false, "a resend is answered from the log, whatever the phone says the second time");

    await lorryUnload(fc, key, box1);
    await lorryUnload(fc, key, box2);
  });

  test("the phone's loading pack judges a lorry's scans as the server does, and both answers are kept with whether they agreed", async () => {
    const { fc } = await as("imran");
    const [ln] = await q<{ id: string; sku: string; boxed: boolean; cpb: number; from: string; lot: string; godown: string; fg: string | null }>(sql`
      select o.id, o.sku_id as sku, coalesce(pk.empty_boxes_required, 0) > 0 as boxed, coalesce(p.cans_per_box, 1) as cpb,
             b.lot_from as "from", b.lot_code as lot, b.godown_id as godown, b.finished_good_id as fg
        from erp_orders o join erp_batch_codes b on b.order_id = o.id join products p on p.id = o.sku_id
        left join erp_product_packing pk on pk.product_id = p.id
       where o.status = 'Ready' and o.godown_id = ${fc.godown.id} limit 1`);
    assert.ok(ln, "the seed has a Ready line with a lot given");
    await db.execute(sql`update erp_orders set transporter = case when id = ${ln.id} then 'Shadow Lorry' else 'Other Transport' end where godown_id = ${fc.godown.id}`);
    await db.execute(sql`update erp_orders set qty_cans = ${ln.boxed ? ln.cpb * 2 : 2} where id = ${ln.id}`);
    await db.execute(sql`update erp_units set status = 'available', order_id = null where order_id = ${ln.id}`);
    await db.execute(sql`update erp_dispatch_stickers set status = 'cancelled', unit_id = null where order_id = ${ln.id}`);
    await db.execute(sql`delete from erp_batch_codes where order_id = ${ln.id} and id <> (select id from erp_batch_codes where order_id = ${ln.id} order by created_at limit 1)`);
    await db.execute(sql`update erp_batch_codes set quantity = 2 where order_id = ${ln.id}`);
    const key = lorryKeyOf("shadow lorry");
    const unit = async (prefix: string, sku = ln.sku, lot = ln.lot) => {
      const id = (ln.from === "pack" ? "BX" : "LU") + "-" + prefix + "-" + String(Date.now() % 1e6).padStart(6, "0");
      await db.execute(sql`
        insert into erp_units (id, kind, sku_id, lot_from, lot_code, finished_good_id, seq, cans, godown_id, status)
        values (${id}, ${ln.from === "pack" ? "box" : "loose"}, ${sku}, ${ln.from}, ${lot}, ${sku === ln.sku ? ln.fg : null},
                (select coalesce(max(seq), 0) + 1 from erp_units where lot_from = ${ln.from} and lot_code = ${lot}), ${ln.from === "pack" ? ln.cpb : 1}, ${ln.godown}, 'available')`);
      return id;
    };
    const box1 = await unit("991301"), box2 = await unit("991302");
    const [other] = await q<{ id: string }>(sql`select id from products where id <> ${ln.sku} limit 1`);
    const wrong = await unit("991303", other.id, "TESTLOT-S");
    /* A box from another godown is not in the pack: the phone cannot say, the server can. */
    const elsewhere = await unit("991304");
    await db.execute(sql`update erp_units set godown_id = (select id from erp_godowns where id <> ${ln.godown} limit 1) where id = ${elsewhere}`);

    assert.equal(await lorryPack((await as("anil")).fc, key), null, "the pack is the dispatch team's, like the lorry");
    await as("imran");
    let pack = await lorryPack(fc, key);
    assert.ok(pack && pack.lines.some((l) => l.id === ln.id), "the pack carries the lorry's line");
    assert.ok(pack.units.some((u) => u.id === box1) && pack.units.some((u) => u.id === box2), "and the boxes that could go on it");
    assert.ok(pack.lines.every((l) => l.id === ln.id), "and nothing of another lorry");

    /* The phone judges each as it is read, the pack moving on with every box that goes on. */
    let held: string | null = null;
    const codes = [box1, box1, elsewhere, wrong, box2];
    const locals = codes.map((code) => {
      const j = judgeLorryScan(pack!, code, held);
      pack = applyLocal(pack!, j);
      held = j.held;
      return { result: j.result, line: j.line, why: j.why, us: 40, packAt: pack!.at };
    });
    assert.deepEqual(locals.map((l) => l.result), ["accepted", "repeat", "unknown", "refused", "accepted"], JSON.stringify(locals));
    assert.equal(locals[0].line, ln.id);

    const ids = [0, 1, 2, 3, 4, 5].map(() => "SC-test-" + randomUUID());
    const at = new Date().toISOString();
    const r = await lorryScanBatch(fc, key, null, null, codes.map((code, i) => ({ id: ids[i], code, at, local: locals[i] })));
    assert.deepEqual(r.results.map((x) => (x.ok ? "ok" : x.repeat ? "repeat" : "refused")), ["ok", "repeat", "refused"], "what the loader is told is still the server's");
    /* The box from elsewhere stopped the batch; the rest are sent again, as a loader would. */
    const r2 = await lorryScanBatch(fc, key, r.task, null, [{ id: ids[3], code: wrong, at, local: locals[3] }]);
    assert.equal(r2.results[0]?.ok, false);
    const rows = Object.fromEntries((await q<{ id: string; local: string | null; line: string | null; server: string | null; agree: boolean | null; us: number | null; packAt: string | null }>(sql`
      select id, local_result as local, local_line as line, server_line as server, agree, local_us as us, pack_at::text as "packAt" from factory_scan_events where id in ${inList(ids)}`)).map((x) => [x.id, x]));
    assert.deepEqual([rows[ids[0]].agree, rows[ids[0]].server, rows[ids[0]].us], [true, ln.id, 40], "a box on: the same answer and the same line");
    assert.ok(rows[ids[0]].packAt, "and how old the pack was");
    assert.equal(rows[ids[1]].agree, true, "a repeat agreed");
    assert.equal(rows[ids[2]].agree, null, "a box the pack did not carry is a gap in the pack, not a wrong answer");
    assert.equal(rows[ids[3]].agree, true, "wrong stock refused on both");
    assert.deepEqual([rows[ids[4]].local, rows[ids[4]].agree], ["accepted", null], "behind a refusal: what the phone thought is kept, nothing compared");

    /* A phone that judged wrongly is caught. */
    const wrongly = await lorryScanBatch(fc, key, r.task, null, [{ id: ids[5], code: box2, local: { result: "refused", line: null, why: "mismatch", us: 12, packAt: at } }]);
    assert.ok(wrongly.results[0]?.ok, JSON.stringify(wrongly.results));
    const [caught] = await q<{ agree: boolean | null; server: string | null }>(sql`select agree, server_line as server from factory_scan_events where id = ${ids[5]}`);
    assert.deepEqual([caught.agree, caught.server], [false, ln.id]);

    await lorryUnload(fc, key, box1);
    await lorryUnload(fc, key, box2);
  });

  test("a phone rings for whoever is on it now, for work given to them, and a dead address is dropped", async () => {
    const real = globalThis.fetch;
    const sent: { to: string; title: string; data: { open: unknown } }[] = [];
    let dead: string | null = null;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("getReceipts")) return Response.json({ data: Object.fromEntries(body.ids.map((i: string) => [i, i === dead ? { status: "error", details: { error: "DeviceNotRegistered" } } : { status: "ok" }])) });
      sent.push(...body);
      return Response.json({ data: body.map((m: { to: string }) => ({ status: "ok", id: "ticket-" + m.to })) });
    }) as typeof fetch;
    try {
      const tok = (x: string) => "ExponentPushToken[" + x + "]";
      const { fc: anil } = await as("anil");
      const phone = "FD-ring-" + randomUUID().slice(0, 8);
      assert.deepEqual(await keepPushToken(anil, "x", tok("a")), { ok: false }, "an id that is not one is not kept");
      await keepPushToken(anil, phone, "not a token");
      assert.equal((await q<{ t: string | null }>(sql`select push_token as t from factory_devices where id = ${phone}`))[0].t, null);
      await keepPushToken(anil, phone, tok("a"));

      /* The same app installed again: one address, one phone. */
      const again = "FD-ring-" + randomUUID().slice(0, 8);
      await keepPushToken(anil, again, tok("a"));
      assert.deepEqual((await q<{ id: string }>(sql`select id from factory_devices where push_token = ${tok("a")}`)).map((r) => r.id), [again]);

      const { fc: head, data } = await as("vijay");
      const item = data.tasks.find((t) => t.proc === "mixing")!.item!;
      const made = await assignTask(head, { proc: "mixing", item, qty: 1, due: "16:00" });
      assert.ok(made.ok);
      const job = (await jobForPush(made.data.id))!;
      assert.ok(job.item && job.item !== job.id, "the job is named, not numbered");
      const ringIt = () => ringAfter(head, async () => ({ to: [anil.user.id, head.user.id], ring: RING.given(job.id, job.proc, job.item, job.due) }));
      await ringIt();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].to, tok("a"));
      assert.deepEqual(sent[0].data.open, { task: made.data.id });

      /* The last message's receipt says the app was removed: the phone is dropped, not rung. */
      dead = "ticket-" + tok("a");
      await ringIt();
      assert.equal(sent.length, 1);
      assert.equal((await q<{ t: string | null }>(sql`select push_token as t from factory_devices where id = ${again}`))[0].t, null);

      /* Signed out: the phone rings for nobody. And the setting turns it all off. */
      dead = null;
      await keepPushToken(anil, again, tok("b"));
      await db.execute(sql`update app_settings set value = 'false'::jsonb where key = 'erp.factory.push'`);
      invalidateConfig();
      await ringIt();
      assert.equal(sent.length, 1);
      await db.execute(sql`update app_settings set value = 'true'::jsonb where key = 'erp.factory.push'`);
      invalidateConfig();
      await keepPushToken(anil, again, null);
      await ringIt();
      assert.equal(sent.length, 1);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("a phone describes itself, the console lists it with whoever was on it last, and workers with no phone are listed too", async () => {
    const { fc } = await as("imran");
    const now = Date.parse("2026-11-01T10:00:00Z");
    const id = "FD-test-" + randomUUID().slice(0, 8);
    assert.deepEqual(await recordDevice(fc, { deviceId: "x" }), { ok: false }, "an id that is not one is not kept");
    const ok = await recordDevice(fc, {
      deviceId: id, sentAt: "2026-11-01T10:03:00Z", appVersion: "2.4.0", updateId: "ea6ec37d-bbd9", updateCreatedAt: "2026-11-01T05:00:00Z",
      embedded: false, os: "android", osVersion: "13", apiLevel: 33, manufacturer: "samsung", model: "SM-A145F", network: "wifi", internet: true,
      queuePending: 2, queueHeld: 0, queueOldestAt: "2026-11-01T09:00:00Z", camera: "granted", screen: "360x780", fontScale: 1.3,
      lang: "hi", apiLevelJunk: "x",
    } as never, now);
    assert.deepEqual(ok, { ok: true });
    const [row] = await q<{ user: string; godown: string; skew: number; font: number; model: string; camera: string }>(sql`
      select user_id as user, godown_id as godown, clock_skew_ms as skew, font_scale_pct as font, model, camera from factory_devices where id = ${id}`);
    assert.deepEqual([row.user, row.godown, row.skew, row.font, row.model], [fc.user.id, fc.godown.id, 180_000, 130, "SM-A145F"], "the person and godown are the session's; the clock is 3 min fast");

    /* The same phone, handed to somebody else, with the camera taken away and junk in a field. */
    const { fc: anil } = await as("anil");
    await recordDevice(anil, { deviceId: id, appVersion: "2.4.0", camera: "denied", apiLevel: 99999, sentAt: "not a date" }, now);
    const [again] = await q<{ user: string; camera: string; api: number | null; skew: number | null; model: string | null }>(sql`
      select user_id as user, camera, api_level as api, clock_skew_ms as skew, model from factory_devices where id = ${id}`);
    assert.deepEqual([again.user, again.camera, again.api, again.skew, again.model], [anil.user.id, "denied", null, null, null], "the row is what the phone said last; nonsense is unknown");

    const list = await listFactoryHandsets();
    const phone = list.rows.find((r) => r.deviceId === id);
    assert.ok(phone && phone.name === anil.user.name, "a shared phone shows whoever was on it last");
    assert.equal(phone.appVersion, "2.4.0");
    const imran = list.rows.find((r) => r.userId === fc.user.id);
    assert.ok(imran && imran.deviceId === null, "somebody no phone reports for still has a row: no phone yet");
    assert.equal(list.newest.version, "2.4.0");
  });

  test("an LR uploaded from the phone lands in the register the LR desk reads, and only dispatch may upload one", async () => {
    const { fc } = await as("imran");
    const kit = await lrKit(fc);
    assert.equal(kit.ok, true);
    const none = await saveLr(fc, { lrNo: null, lrDate: null, transporter: null, destination: null, packages: null, freightTerm: null, freightRupees: null, fileId: null, readingId: null });
    assert.equal(none.ok, false, "an LR needs its photo or its number");
    const lr = { lrNo: "bh 4471", lrDate: null, transporter: "Shree Roadways", destination: "Nagpur", packages: 12, freightTerm: "To pay", freightRupees: 1450, fileId: null, readingId: null };
    const saved = await saveLr(fc, lr);
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const [row] = await q<{ lrNo: string; transporter: string; packages: number; freight: number; by: string; status: string }>(sql`
      select lr_no as "lrNo", transporter, packages, freight_paise::int as freight, uploaded_by_id as by, status from erp_lrs`);
    assert.deepEqual([row.lrNo, row.transporter, row.packages, row.freight, row.by], ["BH 4471", "Shree Roadways", 12, 145000, fc.user.id]);
    assert.ok(saved.ok && saved.recent.some((r) => r.lrNo === "BH 4471"));
    const dup = await saveLr(fc, lr);
    assert.equal(dup.ok, false);
    assert.match((dup as { text: string }).text, /already uploaded/);
    const mixing = await saveLr((await as("anil")).fc, { ...lr, lrNo: "BH 4472" });
    assert.equal((mixing as { title: string }).title, "Not your work");
  });

  test("up to twenty LR photos are stored at once, each its own LR, and a resend stores nothing twice", async () => {
    const { saveLrPhotos } = await import("./dispatch");
    const { fc } = await as("imran");
    const file = async (owner: string) => {
      const id = "att_lrb_" + randomUUID().slice(0, 8);
      await db.execute(sql`insert into attachments (id, filename, stored_ref, content_type, size_bytes, status, uploaded_by_id)
                           values (${id}, 'lr.jpg', ${"ref/" + id}, 'image/jpeg', 1000, 'available', ${owner})`);
      return id;
    };
    const mine = await Promise.all(Array.from({ length: 3 }, () => file(fc.user.id)));
    const theirs = await file(floor.users.anil.id);
    const r = await saveLrPhotos(fc, [...mine, theirs]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.stored, 3);
    assert.equal(r.refused, 1, "somebody else's file is not stored");
    const rows = await q<{ n: number }>(sql`select count(*)::int as n from erp_lrs where file_id in (${sql.join(mine.map((m) => sql`${m}`), sql`, `)}) and lr_no is null`);
    assert.equal(rows[0].n, 3, "each photo is its own photo-only LR");
    const again = await saveLrPhotos(fc, mine);
    assert.ok(again.ok && again.stored === 0 && again.already === 3);
    const tooMany = await saveLrPhotos(fc, Array.from({ length: 21 }, (_, i) => "att_x" + i));
    assert.equal(tooMany.ok, false);
    assert.equal((await saveLrPhotos((await as("anil")).fc, mine)).ok, false, "only dispatch uploads LRs");
  });
});

describe("the Production Head", () => {
  test("a worker cannot give work; the head can, and the team comes with it", async () => {
    const { fc: worker, data } = await as("anil");
    const nc = Object.keys(data.sfg).find((k) => data.sfg[k].short === "NC")!;
    const refused = await assignTask(worker, { proc: "mixing", item: nc, qty: 1, due: "16:00" });
    assert.equal(refused.ok, false);
    const { fc: head } = await as("vijay");
    const made = await assignTask(head, { proc: "mixing", item: nc, qty: 2, due: "16:00" });
    assert.ok(made.ok, JSON.stringify(made));
    const members = await q<{ n: number }>(sql`select count(*)::int as n from factory_task_members where task_id = ${made.ok ? made.data.id : ""}`);
    assert.equal(members[0].n, 3);
  });

  test("a mixing worker starts his own batch, in charge of it; nobody outside mixing can", async () => {
    const { fc: anil, data } = await as("anil");
    const nc = Object.keys(data.sfg).find((k) => data.sfg[k].short === "NC")!;
    const pu = Object.keys(data.sfg).find((k) => data.sfg[k].short === "PU")!;
    assert.equal((await startMixingBatch(anil, { item: pu, qty: 1 })).ok, false, "a base with no recipe cannot be started");
    assert.equal((await startMixingBatch(anil, { item: nc, qty: 11 })).ok, false, "ten batches at most");
    assert.equal((await startMixingBatch(anil, { item: nc, qty: 10 })).ok, true, "ten batches is allowed");
    const made = await startMixingBatch(anil, { item: nc, qty: 2 });
    assert.ok(made.ok, JSON.stringify(made));
    const id = made.ok ? made.data.id : "";
    const [t] = await q<{ proc: string; batches: number; status: string; createdBy: string }>(sql`select proc, batches, status, created_by_id as "createdBy" from factory_tasks where id = ${id}`);
    assert.deepEqual([t.proc, t.batches, t.status, t.createdBy], ["mixing", 2, "ready", floor.users.anil.id]);
    const team = await q<{ userId: string; role: string }>(sql`select user_id as "userId", role from factory_task_members where task_id = ${id} order by role, user_id`);
    assert.deepEqual(team.find((m) => m.role === "owner")?.userId, floor.users.anil.id, "the one who starts it is in charge");
    assert.equal(team.filter((m) => m.userId === floor.users.anil.id).length, 1, "and is on the team once");
    assert.ok(team.some((m) => m.userId === floor.users.rakesh.id), "the usual person in charge stays on the team");
    assert.ok(startsOwnBatch({ head: false, area: "filling", areas: ["filling", "mixing"] }), "a worker with mixing among his departments");
    assert.equal(startsOwnBatch({ head: true, area: "head" }), false, "a supervisor gives tasks instead");
    assert.equal(startsOwnBatch({ head: false, area: "packing" }), false);
    const { fc: sunita } = await as("sunita");
    assert.equal((await startMixingBatch(sunita, { item: nc, qty: 1 })).ok, false, "packing cannot start a mixing batch");
  });

  test("Start pressed again for the same base opens the job already made, with the new count", async () => {
    const { fc: anil, data } = await as("anil");
    const nc = Object.keys(data.sfg).find((k) => data.sfg[k].short === "NC")!;
    const first = await startMixingBatch(anil, { item: nc, qty: 1 });
    const again = await startMixingBatch(anil, { item: nc, qty: 4 });
    assert.ok(first.ok && again.ok);
    assert.equal(again.ok && again.data.id, first.ok && first.data.id, "one job, not two");
    const [t] = await q<{ batches: number }>(sql`select batches from factory_tasks where id = ${first.ok ? first.data.id : ""}`);
    assert.equal(t.batches, 4, "the count he chose the second time");
    /* Once anything of it has been sent, Start makes a new job. */
    await db.execute(sql`insert into factory_submissions (key, task_id, user_id, payload, status) values (${key()}, ${first.ok ? first.data.id : ""}, ${floor.users.anil.id}, '{}'::jsonb, 'failed')`);
    const third = await startMixingBatch(anil, { item: nc, qty: 1 });
    assert.ok(third.ok && first.ok && third.data.id !== first.data.id);
    /* Somebody else's job of the same base is never his to reopen. */
    const { fc: head } = await as("vijay");
    const given = await assignTask(head, { proc: "mixing", item: nc, qty: 2, due: "16:00" });
    const mine = await startMixingBatch(anil, { item: nc, qty: 2 });
    assert.ok(given.ok && mine.ok && given.data.id !== mine.data.id);
    /* The tests after this pick the first open NC job: leave none of these behind. */
    await db.execute(sql`update factory_tasks set status = 'cancelled' where id in ${inList([first, third, given, mine].map((x) => (x.ok ? x.data.id : "")))}`);
  });

  test("a job is cancelled by the worker who started it or a supervisor, never once it is being sent", async () => {
    const { fc: anil, data } = await as("anil");
    const nc = Object.keys(data.sfg).find((k) => data.sfg[k].short === "NC")!;
    const { fc: head } = await as("vijay");
    const given = await assignTask(head, { proc: "mixing", item: nc, qty: 1, due: "16:00" });
    assert.ok(given.ok);
    const givenId = given.ok ? given.data.id : "";
    assert.equal((await cancelTask(anil, { id: givenId, reason: "Not needed today" })).ok, false, "a worker cannot cancel a job he was given");
    assert.equal((await cancelTask(head, { id: givenId, reason: "" })).ok, false, "a reason is asked");
    assert.ok((await cancelTask(head, { id: givenId, reason: "Not needed today" })).ok, "the supervisor can");
    assert.ok((await cancelTask(head, { id: givenId, reason: "Not needed today" })).ok, "asking twice is not an error");

    const own = await startMixingBatch(anil, { item: nc, qty: 1 });
    const ownId = own.ok ? own.data.id : "";
    const { fc: sunita } = await as("sunita");
    assert.equal((await cancelTask(sunita, { id: ownId, reason: "Made twice" })).ok, false, "not hers");
    const { fc: anil2 } = await as("anil");
    assert.ok((await cancelTask(anil2, { id: ownId, reason: "Made twice" })).ok, "his own");
    const [row] = await q<{ status: string }>(sql`select status from factory_tasks where id = ${ownId}`);
    assert.equal(row.status, "cancelled");
    const { data: after } = await as("anil");
    assert.ok(!after.tasks.some((x) => x.id === ownId || x.id === givenId), "off the list for everybody");
    const [a] = await q<{ detail: string }>(sql`select after_state->>'detail' as detail from audit_log where action = 'factory.task.cancel' and entity_id = ${ownId}`);
    assert.match(a.detail, /Made twice/);

    const busy = await startMixingBatch(anil2, { item: nc, qty: 1 });
    const busyId = busy.ok ? busy.data.id : "";
    await db.execute(sql`insert into factory_submissions (key, task_id, user_id, payload, status) values (${key()}, ${busyId}, ${floor.users.anil.id}, '{}'::jsonb, 'processing')`);
    assert.equal((await cancelTask(anil2, { id: busyId, reason: "Made twice" })).ok, false, "being sent");
    const [still] = await q<{ status: string }>(sql`select status from factory_tasks where id = ${busyId}`);
    assert.equal(still.status, "ready");
    await db.execute(sql`update factory_tasks set status = 'cancelled' where id = ${busyId}`);
  });

  test("a correction changes nothing until somebody else approves it, and then goes through the ERP", async () => {
    const { fc: head } = await as("vijay");
    const [t] = await q<{ id: string; lot: string; rej: number }>(sql`
      select id, out->>'lot' as lot, (out->>'rej')::int as rej from factory_tasks where proc = 'filling' and status = 'done' and out->>'key' is not null limit 1`);
    const asked = await requestCorrection(head, t.id, "Rejected count was wrong", "test", t.rej + 2);
    assert.ok(asked.ok, JSON.stringify(asked));
    const [item] = await q<{ id: string }>(sql`select id from factory_reviews where task_id = ${t.id} and kind = 'correction' and status = 'open'`);
    const self = await decideReview(head, item.id, "Approve correction", 0, "Checked on the floor — correct");
    assert.equal(self.ok, false, "the person who asked does not approve their own change");
    const [second] = await db.insert(users).values({ id: "usr_head2", name: "Second Head", email: "h2@x.test", phone: "9000000002", passwordHash: "x", role: "manager", initials: "SH" }).returning();
    await db.insert(appAccess).values({ id: "aca_head2", userId: second.id, app: "factory", role: "manager" });
    await db.execute(sql`insert into erp_godown_staff (godown_id, user_id) values ('erpg_bhiwandi', ${second.id})`);
    setTestUser(second as User);
    const fc2 = (await contextFor(second as User))!;
    const ok = await decideReview(fc2, item.id, "Approve correction", 0, "Checked on the floor — correct");
    assert.ok(ok.ok, JSON.stringify(ok));
    const [fill] = await q<{ adj: number }>(sql`select can_adjusted as adj from erp_fg_fills where lot_code = ${t.lot}`);
    assert.equal(fill.adj, t.rej + 2);
    const [hist] = await q<{ n: number }>(sql`select count(*)::int as n from audit_log where entity_id = ${t.id} and action = 'factory.review.decide'`);
    assert.equal(hist.n, 1, "the decision and its reason are in the job's history");
  });
});

describe("the floor, read once for every phone asking at once", () => {
  test("phones asking together share one build, and none is answered from a build older than its question", async () => {
    const anil = (await contextFor(floor.users.anil))!;
    const kamal = (await contextFor(floor.users.kamalkant))!;
    /* The first starts a build; the two asking while it runs share the next one. */
    const [, a, b] = await Promise.all([bootstrap(kamal), bootstrap(anil), bootstrap(kamal)]);
    assert.equal(a.lots, b.lots, "one build of the godown's lots, shared");
    assert.notEqual(a.emp, b.emp, "each phone's own copy of the people");
    assert.equal(a.emp[anil.user.id].ph, "9850220231", "my own number");
    assert.equal(b.emp[anil.user.id].ph, "", "never somebody else's");

    /* A asks; a job is written while A's build runs; B asks after the write and must see it. */
    const first = bootstrap(anil);
    const [{ id: tid }] = await q<{ id: string }>(sql`
      insert into factory_tasks (id, proc, godown_id, work_date, due, status, item, batches, created_by_id)
      values ('T-COALESCE', 'mixing', ${anil.godown.id}, ${calendarDate(new Date())}::date, '23:59', 'ready', ${floor.formulations.nc}, 1, null)
      returning id`);
    const second = await bootstrap(kamal);
    await first;
    assert.ok(second.tasks.some((t) => t.id === tid), "the phone that asked after the write sees it");
    await db.execute(sql`delete from factory_tasks where id = ${tid}`);
    const third = await bootstrap(anil);
    assert.ok(!third.tasks.some((t) => t.id === tid), "and nothing is kept once answered");
  });
});

describe("offline, old phones, and never an error", () => {
  test("a job from the queue that the ERP now refuses is HELD for the supervisor, not failed", async () => {
    const { fc, data } = await as("kamalkant");
    const t = open(data, "filling");
    const k = data.sku[t.item!];
    const s = { ...sub(t, { team: t.team, down: false, downR: null, downMin: null, sku: t.item, sfg: t.sfg!, pm: lotOf(data, "pm", k.pm).code, filled: 999999, rej: 0 }), queued: true };
    const r = await submitJob(fc, s);
    assert.equal(r.kind, "held", JSON.stringify(r));
    const [rev] = await q<{ kind: string }>(sql`select kind from factory_reviews where change->>'key' = ${s.key}`);
    assert.equal(rev.kind, "unposted");
    const again = await submitJob(fc, s);
    assert.equal(again.kind, "held", "sending it again answers the same, and raises nothing new");
    const [n] = await q<{ n: number }>(sql`select count(*)::int as n from factory_reviews where change->>'key' = ${s.key}`);
    assert.equal(n.n, 1);
    const { data: after } = await as("kamalkant");
    assert.equal(after.tasks.find((x) => x.id === t.id)?.status, "held", "the worker sees it is with the supervisor and cannot do it twice");
  });

  test("an old page's payload — text numbers, an HH:MM time, no version — still posts", async () => {
    const { fc, data } = await as("anil");
    const t = open(data, "mixing", (x) => data.sfg[x.item!].short === "NC");
    const d = mixDraft(data, t, 1000) as unknown as Record<string, unknown>;
    const old = {
      key: key(),
      taskId: t.id,
      savedAt: "09:15",
      d: { ...d, batches: String(t.batches), out: "1000", rm: (d.rm as Record<string, unknown>[]).map((x) => ({ ...x, qty: String(x.qty) })) },
    } as unknown as Submission;
    const r = await submitJob(fc, old);
    assert.equal(r.kind, "done", JSON.stringify(r));
  });

  test("work saved more than 48 hours before it arrived goes to the supervisor, who can put it in", async () => {
    const { fc: head, data } = await as("vijay");
    const nc = Object.keys(data.sfg).find((k) => data.sfg[k].short === "NC")!;
    const made = await assignTask(head, { proc: "mixing", item: nc, qty: 1, due: "16:00" });
    assert.ok(made.ok);
    const { fc, data: d2 } = await as("anil");
    const t = d2.tasks.find((x) => x.id === (made.ok ? made.data.id : ""))!;
    const s = { ...sub(t, mixDraft(d2, t, 995)), savedAt: new Date(Date.now() - 50 * 3_600_000).toISOString(), v: 2, queued: true };
    const r = await submitJob(fc, s);
    assert.equal(r.kind, "held");
    const { fc: head2, data: d3 } = await as("vijay");
    const item = d3.review.find((x) => x.kind === "unposted" && x.task === t.id)!;
    assert.deepEqual(item.acts, ["Put it in the ERP", "Close — not needed"]);
    const ok = await decideReview(head2, item.id, item.acts[0], 0, "Checked on the floor — correct");
    assert.ok(ok.ok, JSON.stringify(ok));
    const [row] = await q<{ status: string; by: string }>(sql`
      select s.status, u.name as by from factory_submissions s join erp_sfg_lines l on l.created_by_id = s.user_id join users u on u.id = l.created_by_id
       where s.key = ${s.key} limit 1`);
    assert.equal(row.status, "done");
    assert.equal(row.by, "Anil", "posted under the worker who did it, not the head who approved it");
    const [day] = await q<{ d: string }>(sql`select batch_date::text as d from erp_sfg_lines where created_by_id = ${fc.user.id} order by created_at desc limit 1`);
    assert.equal(day.d, new Date(Date.now() - 50 * 3_600_000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }), "dated the day the work was done");
  });
});

describe("staffed from Admin Console → Access, with department-level permissions", () => {
  let admin: User;
  const grant = (role: "associate" | "manager") => [{ app: "factory", modules: ["factory.app"], role }];
  before(async () => {
    const [a] = await db.insert(users).values({ id: "usr_console", name: "Console Admin", email: "console@x.test", phone: "9000000009", passwordHash: "x", role: "admin", initials: "CA" }).returning();
    await db.insert(appAccess).values({ id: "aca_console", userId: a.id, app: "admin", role: "admin" });
    admin = a as User;
  });

  test("the Access dialog's place writes the department and the crew seat, and taking the app away takes them", async () => {
    const [p] = await db.insert(users).values({ id: "usr_newhelper", name: "New Helper", email: "nh@x.test", phone: "9000000010", passwordHash: "x", role: "associate", initials: "NH" }).returning();
    setTestUser(admin);
    const r = await setAccess({ userId: p.id, grants: grant("associate") as never, factoryPlace: { depts: ["packing"], crews: { packing: "helper" }, badge: "EMP-9010", hrConfirmed: false } });
    assert.ok(r.ok, r.ok ? "" : r.error);
    const [row] = await q<{ area: string; badge: string; confirmed: boolean }>(sql`select area, badge_code as badge, hr_confirmed as confirmed from factory_staff where user_id = ${p.id}`);
    assert.deepEqual([row.area, row.badge, row.confirmed], ["packing", "EMP-9010", false]);
    const [seat] = await q<{ role: string }>(sql`select role from factory_team_defaults where user_id = ${p.id} and proc = 'packing'`);
    assert.equal(seat.role, "helper");
    const fc = (await contextFor(p as User))!;
    assert.equal(fc.area, "packing");
    assert.equal(fc.head, false);

    setTestUser(admin);
    const report = await impactReport("admin-access-revoke", accessRevokeKey(p.id, ["factory"]));
    assert.ok(report.ok, report.ok ? "" : report.error);
    assert.equal(report.data.items.find((i) => i.label === "place on the factory floor")?.count, 1);
    const gone = await setAccess({ userId: p.id, grants: [], confirmation: { typed: report.data.confirmWord, fingerprint: report.data.fingerprint } });
    assert.ok(gone.ok);
    assert.equal((await q(sql`select 1 from factory_staff where user_id = ${p.id}`)).length, 0);
  });

  test("the whole floor needs the manager level", async () => {
    const [p] = await db.insert(users).values({ id: "usr_wannahead", name: "Wanna Head", email: "wh@x.test", phone: "9000000011", passwordHash: "x", role: "associate", initials: "WH" }).returning();
    setTestUser(admin);
    const r = await setAccess({ userId: p.id, grants: grant("associate") as never, factoryPlace: { depts: ["head"], crews: {}, badge: null, hrConfirmed: true } });
    assert.equal(r.ok, false);
  });

  test("a manager of one department supervises that department and no other", async () => {
    const [p] = await db.insert(users).values({ id: "usr_mixsup", name: "Mixing Supervisor", email: "ms@x.test", phone: "9000000012", passwordHash: "x", role: "manager", initials: "MS" }).returning();
    await db.execute(sql`insert into erp_godown_staff (godown_id, user_id) values ('erpg_bhiwandi', ${p.id})`);
    setTestUser(admin);
    const r = await setAccess({ userId: p.id, grants: grant("manager") as never, factoryPlace: { depts: ["mixing"], crews: {}, badge: null, hrConfirmed: true } });
    assert.ok(r.ok, r.ok ? "" : r.error);
    setTestUser(p as User);
    const fc = (await contextFor(p as User))!;
    assert.equal(fc.head, true);
    assert.equal(fc.scope, "mixing");
    const data = await bootstrap(fc);
    assert.ok(data.tasks.length && data.tasks.every((t) => t.proc === "mixing"), "their floor is their department");
    const nc = Object.keys(data.sfg).find((k) => data.sfg[k].short === "NC")!;
    assert.ok((await assignTask(fc, { proc: "mixing", item: nc, qty: 1, due: "16:00" })).ok);
    const sku = Object.keys(data.box)[0];
    const other = await assignTask(fc, { proc: "packing", item: sku, qty: 10, due: "16:00" });
    assert.equal(other.ok, false, "packing is not theirs to give");

    const { fc: head, data: all } = await as("vijay");
    assert.equal(head.scope, null, "the Production Head is the whole floor");
    assert.ok(new Set(all.tasks.map((t) => t.proc)).size > 1);
  });

  test("somebody can work several departments: a crew seat in each, jobs from each, nothing from the rest", async () => {
    const [p] = await db.insert(users).values({ id: "usr_twodept", name: "Two Dept", email: "td@x.test", phone: "9000000013", passwordHash: "x", role: "associate", initials: "TD" }).returning();
    await db.execute(sql`insert into erp_godown_staff (godown_id, user_id) values ('erpg_bhiwandi', ${p.id})`);
    setTestUser(admin);
    const bad = await setAccess({ userId: p.id, grants: grant("associate") as never, factoryPlace: { depts: ["mixing", "nowhere"] as never, crews: {}, badge: null, hrConfirmed: true } });
    assert.equal(bad.ok, false, "an unknown department is refused, never dropped");
    const seatless = await setAccess({ userId: p.id, grants: grant("associate") as never, factoryPlace: { depts: ["mixing"], crews: { packing: "helper" }, badge: null, hrConfirmed: true } });
    assert.equal(seatless.ok, false, "a seat needs its department ticked");
    const r = await setAccess({ userId: p.id, grants: grant("associate") as never, factoryPlace: { depts: ["packing", "mixing"], crews: { mixing: "helper", packing: "operator" }, badge: null, hrConfirmed: true } });
    assert.ok(r.ok, r.ok ? "" : r.error);
    const [row] = await q<{ area: string; areas: string[] }>(sql`select area, areas from factory_staff where user_id = ${p.id}`);
    assert.deepEqual([row.area, row.areas], ["mixing", ["mixing", "packing"]], "stored in department order, home first");
    const seats = await q<{ proc: string; role: string }>(sql`select proc, role from factory_team_defaults where user_id = ${p.id} order by proc`);
    assert.deepEqual(seats.map((x) => x.proc + ":" + x.role), ["mixing:helper", "packing:operator"]);
    const fc = (await contextFor(p as User))!;
    assert.deepEqual(fc.areas, ["mixing", "packing"]);
    assert.equal(fc.head, false);
    const { worksOn } = await import("./server");
    assert.ok(worksOn(fc, "mixing") && worksOn(fc, "packing"));
    assert.equal(worksOn(fc, "filling"), false, "a department they were not given is not theirs");

    /* A manager of two departments supervises both, and only those. */
    setTestUser(admin);
    assert.ok((await setAccess({ userId: p.id, grants: grant("manager") as never, factoryPlace: { depts: ["mixing", "packing"], crews: {}, badge: null, hrConfirmed: true } })).ok);
    const mc = (await contextFor(p as User))!;
    assert.deepEqual(mc.scopes, ["mixing", "packing"]);
    assert.equal(mc.scope, null, "an old phone reads one department, and there are two");
    const data = await bootstrap(mc);
    assert.ok(data.tasks.every((t) => t.proc === "mixing" || t.proc === "packing"));
    assert.equal((await assignTask(mc, { proc: "filling", item: Object.keys(data.sku)[0], qty: 1, due: "16:00" })).ok, false, "filling is not theirs to give");
  });
});

describe("stock check, each department its own stock", () => {
  test("any item of any kind is listed blind to the whole floor, checked, judged against the book, and a mismatch takes a reason", async () => {
    const { stockKit, saveStockCheck, saveCheckReason } = await import("./counts");
    const { fc } = await as("vijay");
    const kit = await stockKit(fc);
    assert.ok(kit.ok);
    assert.deepEqual(kit.stages, ["rm", "sfg", "fg", "pack"]);
    for (const stage of ["rm", "sfg", "fg", "pack"] as const) assert.ok(kit.items.some((i) => i.stage === stage && i.here), `${stage} is listed`);
    assert.ok(kit.items.every((i) => !("book" in i)), "the list never carries the book");

    const fgItem = kit.items.find((i) => i.stage === "fg" && i.here)!;
    const k = "CHK-" + randomUUID().slice(0, 8);
    const r = await saveStockCheck(fc, { stage: "fg", itemId: fgItem.id, qty: 0, key: k });
    assert.ok(r.ok && r.kind === "check" && r.unit === "Cans" && !r.matched && (r.book ?? 0) > 0, JSON.stringify(r));
    const again = await saveStockCheck(fc, { stage: "fg", itemId: fgItem.id, qty: 0, key: k });
    assert.ok(again.ok && again.replay && again.id === r.id);
    assert.ok((await saveCheckReason(fc, "check", r.id, "Not entered yet")).ok);
    const after = await stockKit(fc);
    assert.ok(after.ok && after.items.find((i) => i.stage === "fg" && i.id === fgItem.id)?.checkedToday?.matched === false);

    const packItem = kit.items.find((i) => i.stage === "pack" && i.here)!;
    const p0 = await saveStockCheck(fc, { stage: "pack", itemId: packItem.id, qty: 0, key: "CHK-" + randomUUID().slice(0, 8) });
    assert.ok(p0.ok && p0.unit === "Boxes");
    const p1 = await saveStockCheck(fc, { stage: "pack", itemId: packItem.id, qty: p0.book!, key: "CHK-" + randomUUID().slice(0, 8) });
    assert.ok(p1.ok && p1.matched, "counting what the book holds matches");
  });

  test("mixing checks chemicals and SFG, filling cans, drums, FG and boxes packed, packing empty boxes and stationery — and nothing else", async () => {
    const { stockKit, saveStockCheck, saveOfficeCount } = await import("./counts");
    const types = new Map((await q<{ id: string; t: string }>(sql`select id, material_type as t from erp_raw_materials`)).map((r) => [r.id, r.t]));
    const kitOf = async (who: string) => {
      const { fc } = await as(who);
      const kit = await stockKit(fc);
      assert.ok(kit.ok);
      return { fc, kit, rmTypes: new Set(kit.items.filter((i) => i.stage === "rm").map((i) => types.get(i.id))) };
    };

    const mixing = await kitOf("anil");
    assert.deepEqual(mixing.kit.stages, ["rm", "sfg"]);
    assert.deepEqual([...mixing.rmTypes], ["Chemical"]);
    assert.ok(mixing.kit.items.some((i) => i.stage === "sfg"));
    assert.ok(!mixing.kit.items.some((i) => i.stage === "fg" || i.stage === "pack"));

    const filling = await kitOf("kamalkant");
    assert.deepEqual(filling.kit.stages, ["rm", "fg", "pack"]);
    assert.ok([...filling.rmTypes].every((t) => t === "Can" || t === "Drum") && filling.rmTypes.size > 0, [...filling.rmTypes].join());

    const packing = await kitOf("sunita");
    assert.deepEqual(packing.kit.stages, ["rm"]);
    assert.ok([...packing.rmTypes].every((t) => t === "Box" || t === "Stationary") && packing.rmTypes.size > 0, [...packing.rmTypes].join());

    /* The server refuses what the list hides, because a URL is not a list. */
    const fgItem = filling.kit.items.find((i) => i.stage === "fg")!;
    const refused = await saveStockCheck(mixing.fc, { stage: "fg", itemId: fgItem.id, qty: 1, key: "CHK-" + randomUUID().slice(0, 8) });
    assert.ok(!refused.ok && refused.title === "Not your department's stock");
    const chemical = mixing.kit.items.find((i) => i.stage === "rm" && i.here)!;
    assert.equal((await saveStockCheck(packing.fc, { stage: "rm", itemId: chemical.id, qty: 1, key: "CHK-" + randomUUID().slice(0, 8) })).ok, false);

    /* The office's count of a chemical is mixing's, not packing's. */
    const { openCount } = await import("@/lib/erp/stock-check");
    const opened = await db.transaction((tx) => openCount(tx, { kind: "event", rawMaterialId: chemical.id, godownId: mixing.fc.godown.id, reason: "A spill", byId: mixing.fc.user.id }));
    const pk = await stockKit(packing.fc);
    assert.ok(pk.ok && !pk.office.some((t) => t.id === opened.id), "packing is not offered a chemical's count");
    const notTheirs = await saveOfficeCount(packing.fc, { id: opened.id, qty: 0 });
    assert.ok(!notTheirs.ok && notTheirs.kind === "notAllowed");
    const mk = await stockKit(mixing.fc);
    assert.ok(mk.ok && mk.office.some((t) => t.id === opened.id), "mixing is offered it");
    const c = await saveOfficeCount(mixing.fc, { id: opened.id, qty: 0 });
    assert.ok(c.ok && c.kind === "count" && c.no, JSON.stringify(c));
    const resent = await saveOfficeCount(mixing.fc, { id: opened.id, qty: 0 });
    assert.ok(resent.ok && resent.replay, "a resend of a saved count is not an error");
  });
});

describe("quality check of SFG lots, with the Testing list", () => {
  test("Mixing & Blending decides a lot test by test; approving needs every test passed, rejecting needs a reason", async () => {
    const { qcKit, saveQcDecision } = await import("./qc");
    const { refValues } = await import("@/lib/erp/refs");
    const tests = await refValues("testingList");
    assert.ok(tests.length >= 2, "the seeded Testing list has tests to ask");
    const pass = Object.fromEntries(tests.map((t) => [t, "Pass"]));

    for (const name of ["pooja", "sujit", "vijay"]) {
      const { fc: other } = await as(name);
      assert.equal(other.qc, false, name + " is not in Mixing & Blending and does not decide QC");
      assert.equal((await qcKit(other)).ok, false);
      assert.equal((await saveQcDecision(other, { lot: "x", verdict: "Approved", results: pass, note: null })).ok, false);
    }

    const { fc } = await as("anil");
    assert.equal(fc.qc, true, "somebody placed in Mixing & Blending decides QC");
    const kit = await qcKit(fc);
    assert.ok(kit.ok);
    assert.deepEqual(kit.tests, tests, "the phone is asked the Testing list's active tests");
    const lot = kit.decided[0];
    assert.ok(lot && lot.status === "Approved", "the seeded lot was approved this week");

    const noReason = await saveQcDecision(fc, { lot: lot.lot, verdict: "Rejected", results: { [tests[0]]: "Fail" }, note: null });
    assert.ok(!noReason.ok && /why/i.test(noReason.title), "a reject needs a reason");
    const rej = await saveQcDecision(fc, { lot: lot.lot, verdict: "Rejected", results: { [tests[0]]: "Fail" }, note: "Smells off" });
    assert.ok(rej.ok, JSON.stringify(rej));
    const [stored] = await q<{ status: string; tests: Record<string, string>; note: string }>(sql`select status, tests, note from erp_sfg_qc where lot_code = ${lot.lot}`);
    assert.deepEqual(stored, { status: "Rejected", tests: { [tests[0]]: "Fail" }, note: "Smells off" });
    const { data } = await as("sujit");
    assert.equal(data.lots[lot.lot]?.status, "hold", "a rejected lot is held from filling");

    const { fc: qc } = await as("rakesh");
    const missing = await saveQcDecision(qc, { lot: lot.lot, verdict: "Approved", results: { [tests[0]]: "Pass" }, note: null });
    assert.ok(!missing.ok && missing.test === tests[1], "every test must be answered to approve");
    const failed = await saveQcDecision(qc, { lot: lot.lot, verdict: "Approved", results: { ...pass, [tests[1]]: "Fail" }, note: null });
    assert.ok(!failed.ok && failed.test === tests[1], "a failed test cannot be approved");
    const ok = await saveQcDecision(qc, { lot: lot.lot, verdict: "Approved", results: { ...pass, Invented: "Pass" }, note: null });
    assert.ok(ok.ok, JSON.stringify(ok));
    const [back] = await q<{ status: string; tests: Record<string, string> }>(sql`select status, tests from erp_sfg_qc where lot_code = ${lot.lot}`);
    assert.deepEqual(back, { status: "Approved", tests: pass }, "only the list's tests are stored");
    const audit = await q<{ action: string }>(sql`select action from audit_log where entity_id = ${lot.lot} and action like 'erp.sfg.qc%' order by at`);
    assert.deepEqual(audit.slice(-2).map((a) => a.action), ["erp.sfg.qcReject", "erp.sfg.qcApprove"], "the ERP's history reads the same");
  });
});

describe("purchase requirements from the floor", () => {
  test("only the in-charge, a supervisor over the department and the Production Head raise them", async () => {
    assert.deepEqual((await as("rakesh")).fc.reqDepts, ["mixing"], "in charge of mixing");
    assert.deepEqual((await as("anil")).fc.reqDepts, [], "an operator asks for nothing");
    assert.deepEqual((await as("vijay")).fc.reqDepts, ["mixing", "filling", "packing"], "the head raises for all three");
    const { fc } = await as("anil");
    const r = await raiseFromFloor(fc, { key: "REQ-anil", dept: "mixing", requiredBy: "2999-01-01", priority: "Medium", lines: [{ itemId: "x", counted: 1, need: 1 }] });
    assert.equal(r.ok, false);
  });

  test("the kit lists the department's items and never a stock figure", async () => {
    const { fc } = await as("rakesh");
    const kit = await requirementKit(fc);
    assert.ok(kit.ok);
    const items = kit.depts[0].items;
    assert.ok(items.length > 0);
    assert.ok(items.every((i) => i.cat === "Chemical"), "Mixing asks for chemicals only");
    const words = JSON.stringify(kit);
    assert.doesNotMatch(words, /"(book|stock|avail|onHand|reconciled)"/, "no book figure travels to the phone");
  });

  test("an older APK's count is still taken as a stock check that holds nothing; the answer is matches or not, and a resend raises nothing twice", async () => {
    const { fc } = await as("rakesh");
    const kit = await requirementKit(fc);
    assert.ok(kit.ok);
    const [a, b] = kit.depts[0].items;
    const fa = await shelfFacts(a.id, fc.godown.id);
    const counted = Math.round((fa.book + fa.pendingIn) * 1000) / 1000;
    const input = {
      key: "REQ-test-" + randomUUID().slice(0, 8),
      dept: "mixing" as const,
      requiredBy: "2999-01-01",
      priority: "Urgent" as const,
      remarks: "For Friday",
      lines: [
        { itemId: a.id, counted, need: 400 },
        { itemId: b.id, counted: 987654, need: 200 },
      ],
    };
    const r = await raiseFromFloor(fc, input);
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual(r.lines.map((l) => l.verdict), ["matched", "flagged"]);
    assert.ok(!JSON.stringify(r).includes(String(fa.book)) || fa.book === counted, "the answer never carries the book");

    const rows = await q<{ dept: string; qty: number; by: string; status: string; counted: number; counter: string }>(sql`
      select r.department as dept, r.required_qty::float8 as qty, r.created_by_id as by, c.status, c.counted_qty::float8 as counted, c.counted_by_id as counter
        from erp_requisitions r join erp_stock_counts c on c.requisition_id = r.id
       where r.req_no = ${Number(r.no.replace("REQ-", ""))} order by r.required_qty desc`);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((x) => x.dept === "Mixing & Blending" && x.by === fc.user.id && x.counter === fc.user.id));
    assert.deepEqual(rows.map((x) => x.status), ["matched", "flagged"]);

    const again = await raiseFromFloor(fc, input);
    assert.ok(again.ok && again.replay, "a resend answers from the first save");
    const [{ n }] = await q<{ n: number }>(sql`select count(*)::int as n from erp_requisitions where req_no = ${Number(r.no.replace("REQ-", ""))}`);
    assert.equal(n, 2, "nothing raised twice");

    const listed = await requirementKit(fc);
    assert.ok(listed.ok);
    const card = listed.reqs.find((x) => x.no === r.no)!;
    assert.deepEqual(card.lines.map((l) => l.countState).sort(), ["flagged", "matched"]);
    assert.ok(card.lines.every((l) => l.counted != null), "the in-charge sees what they counted");
  });

  test("a department asks only for its own categories, and an item needs no count", async () => {
    const { fc } = await as("rakesh");
    const [can] = await q<{ id: string }>(sql`select id from erp_raw_materials where material_type = 'Can' and active limit 1`);
    const notMine = await raiseFromFloor(fc, { key: "REQ-can-" + randomUUID().slice(0, 6), dept: "mixing", requiredBy: "2999-01-01", priority: "Medium", lines: [{ itemId: can.id, counted: 0, need: 10 }] });
    assert.equal(notMine.ok, false, "Mixing does not buy cans");
    const kit = await requirementKit(fc);
    assert.ok(kit.ok);
    const noCount = await raiseFromFloor(fc, { key: "REQ-nc-" + randomUUID().slice(0, 6), dept: "mixing", requiredBy: "2999-01-01", priority: "Medium", lines: [{ itemId: kit.depts[0].items[0].id, need: 10 }] });
    assert.ok(noCount.ok, JSON.stringify(noCount));
    assert.ok(noCount.lines.every((l) => l.verdict === undefined && l.counted === undefined), "nothing was counted, so nothing is judged");
    const [{ n }] = await q<{ n: number }>(sql`
      select count(*)::int as n from erp_stock_counts c join erp_requisitions r on r.id = c.requisition_id
       where r.req_no = ${Number(noCount.no.replace("REQ-", ""))}`);
    assert.equal(n, 0, "raising a requirement opens no count");
  });

  test("an item is cancelled from the floor until it is on a PO", async () => {
    const { fc } = await as("rakesh");
    const kit = await requirementKit(fc);
    assert.ok(kit.ok);
    const req = kit.reqs.find((x) => x.lines.length >= 2)!;
    const line = req.lines[0];
    const done = await cancelFromFloor(fc, line.id, "Asked for by mistake");
    assert.ok(done.ok);
    const twice = await cancelFromFloor(fc, line.id, "Again");
    assert.equal(twice.ok, false);
    const { fc: other } = await as("sunita");
    assert.equal((await cancelFromFloor(other, req.lines[1].id, "Not mine")).ok, false, "another department's item is not theirs to cancel");
  });
});

describe("my history", () => {
  test("a person sees their own day, newest first, and nobody else's", async () => {
    const { fc: me } = await as("sunita");
    const other = (await contextFor(floor.users["ganesh"]))!;
    await factoryAudit(me, "factory.filling.save", null, "Filled 40 cans of HIST-A");
    await factoryAudit(me, "factory.dispatch.box", null, "B-HIST loaded on Lorry 2");
    await factoryAudit(other, "factory.filling.save", null, "Somebody else's HIST-B");
    const day = await historyFor(me, null);
    assert.ok(day.ok);
    const mine = day.items.filter((i) => i.text.includes("HIST"));
    assert.deepEqual(mine.map((i) => [i.kind, i.text]), [["load", "B-HIST loaded on Lorry 2"], ["job", "Filled 40 cans of HIST-A"]]);
    assert.equal(day.day, calendarDate(new Date()));

    const yesterday = await historyFor(me, addDays(String(calendarDate(new Date())), -1));
    assert.ok(yesterday.ok && !yesterday.items.some((i) => i.text.includes("HIST")), "today's work is not on yesterday");
    assert.equal((await historyFor(me, addDays(String(calendarDate(new Date())), 1))).ok, false, "tomorrow has not happened");
  });

  /* Everything the tests above saved is on today, so the grouped day is read off real postings. */
  test("the day is grouped by what each person made and loaded, from what the saves stored", async () => {
    /* The lorry tests above take every box back off, so two are loaded here to stay. */
    const { fc: loader } = await as("sunita");
    const [{ no }] = await q<{ no: number }>(sql`select order_no as no from erp_orders where transporter is not null order by order_no limit 1`);
    await factoryAudit(loader, "factory.dispatch.box", null, "BX-HIST-1 loaded", { order: no, box: "BX-HIST-1", sticker: "DS-HIST-1" });
    await factoryAudit(loader, "factory.dispatch.box", null, "BX-HIST-2 loaded", { order: no, box: "BX-HIST-2" });
    const made: HistoryMade[] = [];
    const orders: HistoryOrder[] = [];
    for (const key of Object.keys(floor.users)) {
      const fc = await contextFor(floor.users[key]);
      if (!fc) continue;
      const day = await historyFor(fc, null);
      assert.ok(day.ok && day.work, "a day carries its grouping");
      made.push(...day.work.made);
      orders.push(...day.work.orders);
    }
    for (const proc of ["mixing", "filling", "packing"] as const) {
      const card = made.find((m) => m.proc === proc);
      assert.ok(card, "a " + proc + " job was saved, so it has a card");
      assert.ok(card.name && !/^(Base liquid|Filling|Packing|Material)\b/.test(card.name), proc + " is named by its product: " + card.name);
      assert.ok(card.qty > 0 && card.used.length > 0 && card.times.some(([l]) => l === "Saved"), proc + " says how much, from what and when");
    }
    assert.ok(made.filter((m) => m.proc === "mixing").every((m) => m.used.every((u) => u.name !== "Material" && u.lot !== "—")), "materials are named with their lots");
    const mine = orders.find((o) => o.order === Number(no))!;
    assert.deepEqual(mine.boxes.map((b) => b.code), ["BX-HIST-1", "BX-HIST-2"], "loaded boxes sit under their order");
    assert.ok(mine.transporter, "and under its transporter");
  });
});

describe("signing in", () => {
  test("three wrong PINs shut the PIN, even the right one, until a new PIN is chosen", async () => {
    const u = floor.users["sunita"];
    const first = await factorySignInPin(u.id, "0000");
    assert.deepEqual(first, { ok: false, error: "wrongPin", left: 2 });
    assert.deepEqual(await factorySignInPin(u.id, "0001"), { ok: false, error: "wrongPin", left: 1 });
    assert.deepEqual(await factorySignInPin(u.id, "0002"), { ok: false, error: "pinLocked" });
    /* Shut before the digits are read, so the right PIN says nothing either. */
    assert.deepEqual(await factorySignInPin(u.id, floor.pin), { ok: false, error: "pinLocked" });
    const who = await factoryFindPhone(String(u.phone));
    assert.ok(who.ok && who.who.pinLocked, "the phone is told to go straight to the SMS code");

    /* The SMS code signs them in and leads here; a new PIN opens the PIN again. */
    setTestUser(u);
    assert.deepEqual(await factorySetPin("4826"), { ok: true });
    setTestUser(null);
    const again = await factoryFindPhone(String(u.phone));
    assert.ok(again.ok && !again.who.pinLocked);
    assert.deepEqual(await factorySignInPin(u.id, "0000"), { ok: false, error: "wrongPin", left: 2 }, "the count starts again from three");
    await db.execute(sql`update factory_staff set pin_failures = 0 where user_id = ${u.id}`);
  });

  test("guesses sent all at once are counted as they arrive: three tries, however many in parallel", async () => {
    const u = floor.users["sunita"];
    const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => factorySignInPin(u.id, String(1000 + i))));
    const wrong = answers.filter((a) => !a.ok && a.error === "wrongPin").length;
    const shut = answers.filter((a) => !a.ok && a.error === "pinLocked").length;
    assert.equal(wrong + shut, 12);
    assert.equal(wrong, 2, "two are told how many are left; the third and every one after is shut");
    const [row] = (await db.execute(sql`select pin_failures as n from factory_staff where user_id = ${u.id}`)) as unknown as { n: number }[];
    assert.equal(Number(row.n), 3);
    await db.execute(sql`update factory_staff set pin_failures = 0 where user_id = ${u.id}`);
    await db.execute(sql`delete from sign_in_failures`);
  });

  test("a badge code that matches nobody counts as a failed sign-in, and enough of them shut the lookup", async () => {
    const answers = [];
    for (let i = 0; i < 12; i++) answers.push(await factoryFindBadge("NO-SUCH-BADGE"));
    assert.equal(answers[0].ok, false);
    assert.equal(!answers[0].ok && answers[0].error, "notFound");
    const last = answers[answers.length - 1];
    assert.ok(!last.ok && last.error !== "notFound", "the lookup is refused, not answered");
    await db.execute(sql`delete from sign_in_failures`);
  });
});

describe("a mixing job's batch count", () => {
  test("a part batch (1.5) changed inside the job is what the ERP gets and what the job keeps; 0 and 1.3 are refused", async () => {
    const { fc: anil, data } = await as("anil");
    const nc = Object.keys(data.sfg).find((k) => data.sfg[k].short === "NC")!;
    assert.equal((await startMixingBatch(anil, { item: nc, qty: 1.1 })).ok, false, "not on the quarter grid");
    const made = await startMixingBatch(anil, { item: nc, qty: 0.75 });
    assert.ok(made.ok, JSON.stringify(made));
    const { data: now } = await as("anil");
    const t = now.tasks.find((x) => x.id === (made.ok ? made.data.id : ""))!;
    /* Last in the file, and small: the drums are the seed's, shared with every test before it.
       His own recipe of 10 L of the fullest material keeps it to 15 L for one and a half batches. */
    const fullest = Object.values(now.lots).filter((l) => l.type === "rm" && l.loc === now.loc && l.status === "ok").sort((x, y) => y.avail - x.avail)[0];
    assert.ok(fullest && fullest.avail >= 15, "the seed still has a drum with 15 L in it");
    const d: Draft = {
      team: { ...JSON.parse(JSON.stringify(t.team)), op: t.team.op ?? floor.users.rakesh.id }, down: false, downR: null, downMin: null, out: null,
      batches: 1.5, ownRecipe: true, rm: [{ item: fullest.item, per: 10, lot: fullest.code, qty: 15 }],
    };
    for (const bad of [0, 1.3]) {
      const refused = await submitJob(anil, sub(t, { ...d, batches: bad }));
      assert.equal(refused.kind, "failed");
      assert.equal((refused as { step: string | null }).step, "identify", `a count of ${bad} goes back to the first step`);
    }

    const r = await submitJob(anil, sub(t, d));
    assert.equal(r.kind, "done", JSON.stringify(r));
    const [erp] = await q<{ batches: number }>(sql`select batches::float8 as batches from erp_sfg_lines where lot_code = ${(r as { label: { code: string } }).label.code} limit 1`);
    assert.equal(erp.batches, 1.5, "the ERP batch is one and a half batches");
    const [job] = await q<{ batches: number }>(sql`select batches from factory_tasks where id = ${t.id}`);
    assert.equal(job.batches, 1.5, "and so is the job, for the plan figures");
  });
});

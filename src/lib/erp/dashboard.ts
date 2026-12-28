import "server-only";
import { syncDrumStock } from "./drum-stock";
import { isOpenRequest } from "./engines/bill-request";
import { drumsInUse } from "./drums";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { APP_TIMEZONE, calendarDate } from "@/lib/business-date";
import type { ErpContext } from "./access";
import { visibleAlerts } from "./alerts";
import { incompletePackIds } from "./counts";
import { ALERT_LABEL, type AlertKind } from "./engines/alerts";
import { unbilledPaidLines } from "./freight-bills";
import { erpLink } from "./registry";
import { today } from "./screens/common";
import { pricedLines, purchaseOrderViews, requirementWork } from "./screens/purchase-flow";
import { poTotals } from "./engines/purchase-flow";
import { requestStatus } from "./screens/complaints";
import { returnsSummary } from "./returns";
import { loadCustomers, partyStatus } from "./screens/masters";
import { fgReorderRows, rmReorderRows } from "./screens/movement";
import { detailRows, isWorkingLine, orderLines, ORDER_STATUSES } from "./screens/sales";
import { scopeFor } from "./window";
import { fgLots, packLots, rmLots, sfgLots } from "./stock";
import { controlWork, fullCountDue, type ControlWork } from "./stock-check";
import { openMismatches } from "./floor-checks";
import { adjustmentReasonLabel } from "./engines/stock-check";
import type { Tone } from "./ui";
import { fd, nf } from "./ui";
import { cashPeople } from "./cash-people";
import { CASH_SOURCE_LABEL, CASH_SOURCES } from "./engines/money";
import { moneyOverview, seesBalances } from "./money";

/* ---------------------------------------------------------------------------
 * The ERP dashboard (PRD §6, spec §13.6): what needs attention now, from data
 * the modules already hold. Every tile names the rows it counted, so opening
 * it lands on exactly those rows; a tile for a screen the person does not
 * hold — or a money figure without its power — is never built at all. "G"
 * tiles follow the working location; the rest are company-wide.
 * ------------------------------------------------------------------------- */

export type Tile = {
  l: string;
  v: string;
  sub?: string;
  tone?: Tone;
  href: string;
};

export type Section = { t: string; tiles: Tile[] };

/** A link to a screen, pre-filtered to the ids a tile counted. */
export function tileHref(screen: string, ids: string[] | null, label: string): string {
  return ids ? erpLink(screen, { f: ids.join(","), fl: label }) : erpLink(screen);
}

type Row = Record<string, unknown>;
const q = async (s: ReturnType<typeof sql>) => (await db.execute(s)) as unknown as Row[];
const rupees = (p: number) => `₹${nf(Math.round(p / 100))}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const asDate = (v: unknown) => (v instanceof Date ? v : new Date(String(v)));

/** Loads each shared reading once, however many tiles read it. */
function memo<T>(fn: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | null = null;
  return () => (p ??= fn());
}

export async function dashboardSections(ctx: ErpContext, godownName: string | null): Promise<Section[]> {
  const has = (k: string) => ctx.screens.has(k);
  const pw = (p: string) => (ctx.powers as ReadonlySet<string>).has(p);
  const inG = (g: unknown) => !godownName || g === godownName;
  const day = today();
  const month = day.slice(0, 7);
  const out: Section[] = [];
  const push = (t: string, tiles: Tile[]) => {
    if (tiles.length) out.push({ t, tiles });
  };
  /* Open work, and this month's dispatches — what the tiles count, never the book. */
  const lines = memo(() => orderLines({ openWork: true }));
  const details = memo(() => detailRows({ window: { scope: scopeFor({ label: "Dispatch date", default: "month" }, { pd: "", ids: null }, null, day), on: "dispatch" } }, { withUnverified: true }));

  /*
   * EVERY READ STARTS NOW, TOGETHER. The sections below are drawn in order and
   * used to read in order too — fifteen round trips, each waiting for the one
   * before, on the page everybody opens first. Each is started here, once,
   * for exactly the sections this person holds, and a section awaits its own.
   */
  const start = <T,>(on: boolean, f: () => Promise<T>): Promise<T> | null => {
    if (!on) return null;
    const p = f();
    p.catch(() => {});
    return p;
  };
  const stockStages: Record<string, () => Promise<{ godown: string; stock: number; value: number | null }[]>> = {
    rmStock: async () => (await rmLots()).map((l) => ({ godown: l.godown, stock: l.stock, value: l.ratePaise == null ? null : l.ratePaise * l.stock })),
    sfgStock: async () => (await sfgLots()).map((l) => ({ godown: l.godown, stock: l.stock, value: l.ratePaise == null ? null : l.ratePaise * l.stock })),
    fgStock: async () => (await fgLots()).map((l) => ({ godown: l.godown, stock: l.stock, value: l.perCanPaise == null ? null : l.perCanPaise * l.stock })),
    packStock: async () => (await packLots()).map((l) => ({ godown: l.godown, stock: l.stock, value: l.perBoxPaise == null ? null : l.perBoxPaise * l.stock })),
  };
  const pre = {
    alerts: start(has("alerts"), () => visibleAlerts(ctx.screens, ctx.powers, "open")),
    control: start(has("stockCheck"), () => Promise.all([controlWork(), fullCountDue(), openMismatches()])),
    work: start(has("requisitions"), () => requirementWork(ctx)),
    pos: start(has("purchaseOrders"), () => purchaseOrderViews({ status: ["Pending approval", "Approved", "Sent", "Partly received"] })),
    stock: Object.fromEntries(Object.entries(stockStages).map(([k, f]) => [k, start(has(k), f)])),
    incomplete: start(has("packBatches"), () => incompletePackIds()),
    reorderRm: start(has("reorderRm"), () => rmReorderRows()),
    reorderFg: start(has("reorderFg"), () => fgReorderRows()),
    lines: start(["orders", "pendingOrders", "readyOrders", "labels"].some(has), lines),
    details: start(has("orderDetails"), details),
    returns: start(has("vendorReturns") || has("customerReturns"), () => returnsSummary()),
    customers: start(has("customers") && pw("customerStatus"), () => loadCustomers()),
  };

  /* ============================================================ alerts */
  if (has("alerts")) {
    const alerts = (await pre.alerts)!;
    const by = new Map<string, string[]>();
    alerts.forEach((a) => by.set(a.kind, [...(by.get(a.kind) ?? []), a.id]));
    push(
      "Alerts",
      alerts.length
        ? [...by.entries()]
            .sort((a, b) => b[1].length - a[1].length)
            .map(([kind, ids]) => ({ l: ALERT_LABEL[kind as AlertKind] ?? kind, v: nf(ids.length), tone: "danger" as Tone, href: tileHref("alerts", ids, ALERT_LABEL[kind as AlertKind] ?? kind) }))
        : [{ l: "Open alerts", v: "0", sub: "nothing unusual found", href: tileHref("alerts", null, "") }],
    );
  }

  /* ================================================ inventory accuracy */
  /*
   * Counting is its own work now: no requirement waits on a count, so this
   * section is about the shelves, not about buying.
   */
  if (has("stockCheck")) {
    /* The control's own steps — counts to do, red flags, recounts, what is
       under investigation, adjustments to approve, counted right first time —
       are the Inventory Accuracy Control strip at the top of the page
       (`accuracyFlow`), drawn for exactly the people this section is. Listing
       them here again put every one of those numbers on the screen twice.
       This section carries what the strip does not. */
    const [w, full, mism] = (await pre.control)!;
    const ids = (l: { id: string; godown: string }[]) => l.filter((x) => inG(x.godown)).map((x) => x.id);
    const acc: Tile[] = [];
    const mis = ids(mism);
    acc.push({ l: "Stock check mismatches", v: nf(mis.length), sub: mis.length ? "the floor count differs from the book" : "every check matched or was reviewed", tone: mis.length ? "danger" : undefined, href: tileHref("floorChecks", mis.length ? mis : null, "Mismatch") });
    acc.push({ l: "Missing records", v: nf(w.missing), sub: "documents with no stock entry", tone: w.missing ? "warn" : undefined, href: tileHref("missingRecords", null, "") });
    if (w.repeatCauses.length)
      acc.push({ l: "Most frequent cause", v: nf(w.repeatCauses[0].n), sub: `${adjustmentReasonLabel(w.repeatCauses[0].reason)} · approved adjustments over 90 days${w.repeatCauses.length > 1 ? `, then ${adjustmentReasonLabel(w.repeatCauses[1].reason).toLowerCase()}` : ""}`, tone: w.repeatCauses[0].n >= 3 ? "warn" : undefined, href: tileHref("stockAdjustments", null, "") });
    if (full.due) acc.push({ l: "Full count due", v: "Due", sub: full.last ? `last full count ${full.last} · every ${full.everyDays} days` : `no full count yet · one is due every ${full.everyDays} days`, tone: "warn", href: tileHref("countTasks", null, "") });
    push("Stock checks", acc);
  }

  /* ========================================================== purchase */
  const purchase: Tile[] = [];
  /* THE PURCHASE FLOW, one tile per step that is waiting on somebody. */
  if (has("requisitions")) {
    const work = (await pre.work)!;
    const ids = (stage: string) => (work[stage] ?? []).filter((r) => inG(r.godown)).map((r) => r.id);
    const tile = (stage: string, l: string, sub: string, tone: Tone | undefined, always = false) => {
      const list = ids(stage);
      if (list.length || always) purchase.push({ l, v: nf(list.length), sub, tone: list.length ? tone : undefined, href: tileHref("requisitions", list, stage) });
    };
    tile("Waiting for PO number", "Requirements · waiting for PO number", "quotation items — buy on the Quotation manager, link its PO number", "warn", true);
    tile("Create PO", "Requirements · create PO", "direct purchases — create the PO at the item's price", "brand", true);
    tile("Create or link PO", "Requirements · create or link PO", "buyer decision — create a PO or link one", "brand");
    const open = Object.entries(work)
      .filter(([s]) => !["Received", "Cancelled", "Closed", "Closed short"].includes(s) && !s.endsWith("(before POs)"))
      .flatMap(([, r]) => r);
    const reqRows = (await q(sql`select id, priority, required_by::text as by from erp_requisitions`)) as { id: string; priority: string; by: string | null }[];
    const openIds = new Set(open.filter((r) => inG(r.godown)).map((r) => r.id));
    const urgent = reqRows.filter((r) => openIds.has(r.id) && r.priority === "Urgent").map((r) => r.id);
    purchase.push({ l: "Urgent open requirements", v: nf(urgent.length), tone: urgent.length ? "danger" : undefined, href: tileHref("requisitions", urgent, "Urgent") });
    const late = reqRows.filter((r) => openIds.has(r.id) && r.by && r.by < day).map((r) => r.id);
    if (late.length) purchase.push({ l: "Requirements past their date", v: nf(late.length), sub: "required by a date already gone", tone: "danger", href: tileHref("requisitions", late, "Past its required date") });
  }
  if (has("purchaseOrders")) {
    const pos = (await pre.pos)!.filter((p) => inG(p.godown));
    const by = (st: string) => pos.filter((p) => p.po.status === st).map((p) => p.po.id);
    /* No PO is approved any more; only one raised before that still waits, and the tile shows only while one does. */
    if (by("Pending approval").length)
      purchase.push({
        l: "POs awaiting approval",
        v: nf(by("Pending approval").length),
        sub: pw("approvePurchaseOrder") ? "raised before approval was dropped — you approve these" : "raised before approval was dropped",
        tone: "warn",
        href: tileHref("purchaseOrders", by("Pending approval"), "Pending approval"),
      });
    purchase.push({ l: "POs to send to the supplier", v: nf(by("Approved").length), sub: "created, not sent yet", tone: by("Approved").length ? "brand" : undefined, href: tileHref("purchaseOrders", by("Approved"), "Approved") });
    const waiting = pos.filter((p) => ["Approved", "Sent", "Partly received"].includes(p.po.status)).map((p) => p.po.id);
    purchase.push({ l: "POs awaiting delivery", v: nf(waiting.length), href: tileHref("purchaseOrders", waiting, "Awaiting delivery") });
    const overdue = pos.filter((p) => ["Approved", "Sent", "Partly received"].includes(p.po.status) && p.po.deliveryDate < day).map((p) => p.po.id);
    if (overdue.length) purchase.push({ l: "PO deliveries overdue", v: nf(overdue.length), tone: "danger", href: tileHref("purchaseOrders", overdue, "Delivery overdue") });
    if (pw("viewPurchaseMoney")) {
      const value = pos.filter((p) => p.po.status !== "Pending approval").reduce((a, p) => a + poTotals(pricedLines(p), p.po.freightPaise).totalPaise, 0);
      purchase.push({ l: "Open PO value", v: rupees(value), sub: "approved, not yet fully received", href: tileHref("purchaseOrders", waiting, "Awaiting delivery") });
    }
  }
  if (has("inward")) {
    const ids = (
      await q(sql`
        select i.id, g.name as godown from erp_inward i join erp_godowns g on g.id = i.godown_id
         where (i.testing_required and not exists (select 1 from erp_tests t where t.inward_id = i.id))
            or (not i.testing_required and not exists (select 1 from erp_purchases p where p.inward_id = i.id))`)
    )
      .filter((r) => inG(r.godown))
      .map((r) => String(r.id));
    purchase.push({ l: "Goods received awaiting routing", v: nf(ids.length), sub: "no test, or no register row, yet", tone: ids.length ? "warn" : undefined, href: tileHref("inward", ids, "Awaiting routing") });
  }
  if (has("testing")) {
    const ids = (await q(sql`select t.id, g.name as godown from erp_tests t join erp_godowns g on g.id = t.godown_id where t.status <> 'Verified'`)).filter((r) => inG(r.godown)).map((r) => String(r.id));
    purchase.push({ l: "Tests awaiting verification", v: nf(ids.length), sub: pw("verifyTest") ? "you verify these" : "the verifier decides", tone: ids.length ? "warn" : undefined, href: tileHref("testing", ids, "Not verified") });
  }
  if (has("register")) {
    const rows = await q(sql`
      select p.id, p.status, p.bill_received as bill, p.rate_paise::float8 as rate, p.quantity::float8 as qty, p.gst_bp as gst,
             p.feed_adjusted_amount_paise::float8 as feed, p.purchase_date::text as date, g.name as godown
        from erp_purchases p join erp_godowns g on g.id = p.godown_id`);
    const noRate = rows.filter((r) => inG(r.godown) && !(Number(r.rate) > 0)).map((r) => String(r.id));
    purchase.push({ l: "Purchases with missing rate", v: nf(noRate.length), sub: "not in stock until rated", tone: noRate.length ? "danger" : undefined, href: tileHref("register", noRate, "Rate missing") });
    if (pw("viewPurchaseMoney")) {
      const billless = rows.filter((r) => r.bill !== "Received").map((r) => String(r.id));
      purchase.push({ l: "Bills not received", v: nf(billless.length), href: tileHref("register", billless, "Bill not received") });
      for (const st of ["Pending", "Invoice Received", "Purchase Matched", "Purchase Verified"]) {
        const ids = rows.filter((r) => r.status === st).map((r) => String(r.id));
        if (ids.length) purchase.push({ l: `Purchases · ${st}`, v: nf(ids.length), href: tileHref("register", ids, st) });
      }
      const thisMonth = rows.filter((r) => String(r.date).startsWith(month) && Number(r.rate) > 0);
      const value = thisMonth.reduce((a, r) => {
        const sub = Number(r.qty) * Number(r.rate);
        return a + Math.round(sub + (sub * Number(r.gst)) / 10000 - Number(r.feed ?? 0));
      }, 0);
      purchase.push({ l: "Purchase value this month", v: rupees(value), sub: `${plural(thisMonth.length, "purchase")}, with GST`, href: tileHref("register", thisMonth.map((r) => String(r.id)), "This month") });
    }
  }
  push("Purchase", purchase);

  /* ============================================================= stock */
  const stock: Tile[] = [];
  const stages: { key: string; label: string; unit: string }[] = [
    { key: "rmStock", label: "Raw material", unit: "" },
    { key: "sfgStock", label: "SFG", unit: "L" },
    { key: "fgStock", label: "Loose FG", unit: "cans" },
    { key: "packStock", label: "Boxed", unit: "boxes" },
  ];
  for (const st of stages) {
    if (!has(st.key)) continue;
    const lots = (await pre.stock[st.key])!.filter((l) => l.stock > 0 && inG(l.godown));
    const total = lots.reduce((a, l) => a + l.stock, 0);
    /* Raw material is held in kg, litres and pieces at once: a total across them adds unlike
       things, so its tile says the lots and nothing more. */
    stock.push({ l: `${st.label} lots`, v: nf(lots.length), sub: st.unit ? `${nf(total)} ${st.unit}` : "with stock, in their own units", href: tileHref(st.key, null, "") });
    if (pw("viewCost")) {
      const value = lots.reduce((a, l) => a + (l.value ?? 0), 0);
      const unpriced = lots.filter((l) => l.value == null).length;
      stock.push({ l: `${st.label} value`, v: rupees(value), sub: unpriced ? `${plural(unpriced, "lot")} without a cost` : "at cost", href: tileHref(st.key, null, "") });
    }
  }
  if (["rmLog", "sfgLog", "fgLog", "packLog"].some(has)) {
    const [{ n }] = await q(sql`
      select (
        (select count(*) from erp_rm_entries e where e.source_type = 'purchase' and not exists (select 1 from erp_purchases p where p.id = e.source_id)) +
        (select count(*) from erp_sfg_entries e where e.source_type = 'sfg' and not exists (select 1 from erp_sfg_lines l where l.id = e.source_id)) +
        (select count(*) from erp_fg_entries e where e.source_type = 'fill' and not exists (select 1 from erp_fg_fills f where f.id = e.source_id)) +
        (select count(*) from erp_pack_entries e where e.source_type = 'batch' and not exists (select 1 from erp_pack_lines l where l.batch_no = e.source_id))
      )::int as n`);
    if (Number(n)) stock.push({ l: "Orphaned inventory entries", v: nf(Number(n)), sub: "their source document was deleted", tone: "danger", href: tileHref(has("rmLog") ? "rmLog" : "sfgLog", null, "") });
  }
  push("Stock", stock);

  /* ======================================================== production */
  const prod: Tile[] = [];
  if (has("packBatches")) {
    const ids = (await pre.incomplete)!;
    const mine = ids.length ? (await q(sql`select l.id, g.name as godown from erp_pack_lines l join erp_godowns g on g.id = l.godown_id where l.id in ${ids}`)).filter((r) => inG(r.godown)).map((r) => String(r.id)) : [];
    prod.push({ l: "Incomplete packing batches", v: nf(mine.length), sub: "boxes not in stock until the cans match", tone: mine.length ? "warn" : undefined, href: tileHref("packBatches", mine, "Incomplete") });
  }
  if (has("sfgBatches") || has("fgFill") || has("packBatches")) {
    const g = godownName;
    for (const [label, since] of [
      ["today", day],
      ["this month", `${month}-01`],
    ] as const) {
      const [p] = await q(sql`
        select
          (select count(distinct sfg_no) from erp_sfg_lines l join erp_godowns w on w.id = l.godown_id where l.batch_date >= ${since} and (${g}::text is null or w.name = ${g}))::int as sfg,
          (select coalesce(sum(total_use - litres_adjusted), 0) from erp_sfg_lines l join erp_godowns w on w.id = l.godown_id where l.batch_date >= ${since} and (${g}::text is null or w.name = ${g}))::float8 as litres,
          (select count(*) from erp_fg_fills f join erp_godowns w on w.id = f.godown_id where f.fill_date >= ${since} and (${g}::text is null or w.name = ${g}))::int as fills,
          (select coalesce(sum(cans - can_adjusted), 0) from erp_fg_fills f join erp_godowns w on w.id = f.godown_id where f.fill_date >= ${since} and (${g}::text is null or w.name = ${g}))::float8 as cans,
          (select count(*) from erp_pack_entries e join erp_godowns w on w.id = e.godown_id where e.source_type = 'batch' and e.entry_date >= ${since} and (${g}::text is null or w.name = ${g}))::int as packs,
          (select coalesce(sum(boxes), 0) from erp_pack_entries e join erp_godowns w on w.id = e.godown_id where e.source_type = 'batch' and e.entry_date >= ${since} and (${g}::text is null or w.name = ${g}))::float8 as boxes`);
      prod.push({
        l: `Production ${label}`,
        v: `${nf(Number(p.litres))} L`,
        sub: `${plural(Number(p.sfg), "SFG batch", "SFG batches")} · ${plural(Number(p.fills), "filling")}, ${nf(Number(p.cans))} cans · ${plural(Number(p.packs), "packing batch", "packing batches")}, ${nf(Number(p.boxes))} boxes`,
        href: tileHref(has("sfgBatches") ? "sfgBatches" : has("fgFill") ? "fgFill" : "packBatches", null, ""),
      });
    }
  }
  if (has("transfers")) {
    const rows = await q(sql`
      select t.id, t.item_type as type, f.name as "from", w.name as "to", w.reserved, t.transfer_date::text as date
        from erp_transfers t join erp_godowns f on f.id = t.from_godown_id join erp_godowns w on w.id = t.to_godown_id`);
    const todays = rows.filter((r) => r.date === day && (inG(r.from) || inG(r.to))).map((r) => String(r.id));
    prod.push({ l: "Transfers today", v: nf(todays.length), href: tileHref("transfers", todays, "Today") });
    if (pw("lostStock")) {
      const lost = rows.filter((r) => r.reserved && String(r.date).startsWith(month));
      const byType = new Map<string, number>();
      lost.forEach((r) => byType.set(String(r.type), (byType.get(String(r.type)) ?? 0) + 1));
      prod.push({ l: "Written off this month", v: nf(lost.length), sub: [...byType.entries()].map(([t, n]) => `${n} ${t}`).join(" · ") || "nothing written off", tone: lost.length ? "danger" : undefined, href: tileHref("transfers", lost.map((r) => String(r.id)), "Lost this month") });
    }
  }
  if (has("reorderRm")) {
    const rows = (await pre.reorderRm)!.filter((r) => inG(r.godown));
    prod.push({ l: "Raw items to re-order", v: nf(rows.length), sub: "followed items below their level", tone: rows.length ? "danger" : undefined, href: tileHref("reorderRm", null, "") });
  }
  if (has("reorderFg")) {
    const rows = (await pre.reorderFg)!.filter((r) => inG(r.godown));
    prod.push({ l: "Finished goods below minimum", v: nf(rows.length), tone: rows.length ? "danger" : undefined, href: tileHref("reorderFg", null, "") });
  }
  push("Production and re-order", prod);

  /* ============================================================= sales */
  const sales: Tile[] = [];
  if (["orderHub", "mrpCheck", "toHold"].some(has)) {
    /* The Order Hub: TOs waiting for Accounts, orders waiting at the MRP check, and every hold. */
    const { orderHubCounts } = await import("./screens/order-hub");
    const c = await orderHubCounts();
    if (has("orderHub")) {
      sales.push({ l: "TOs with Accounts", v: nf(c.orderHub), sub: "waiting for Accounts to approve", tone: c.orderHub ? "warn" : undefined, href: tileHref("orderHub", null, "") });
      if (c.hubCorrection) sales.push({ l: "TOs sent back", v: nf(c.hubCorrection), sub: "waiting for whoever took them", tone: "warn", href: tileHref("hubCorrection", null, "") });
    }
    if (has("mrpCheck")) sales.push({ l: "Orders at the MRP check", v: nf(c.mrpCheck), sub: "approved by Accounts, waiting for the Production Head", tone: c.mrpCheck ? "warn" : undefined, href: tileHref("mrpCheck", null, "") });
    if (has("mrpCheck") && c.mrpHold) sales.push({ l: "Held at the MRP check", v: nf(c.mrpHold), sub: "release clears them to Under Process", tone: "warn", href: tileHref("mrpHold", null, "") });
    if (has("toHold")) sales.push({ l: "On hold", v: nf(c.toHold), sub: "TOs and orders held by any desk", tone: c.toHold ? "danger" : undefined, href: tileHref("toHold", null, "") });
  }
  if (["orders", "pendingOrders", "readyOrders", "labels"].some(has)) {
    const ls = await lines();
    const open = ls.filter((l) => !l.inDetails && inG(l.godown));
    if (has("orders"))
      for (const st of ORDER_STATUSES) {
        const ids = open.filter((l) => l.o.status === st).map((l) => l.o.id);
        if (ids.length) sales.push({ l: `Orders · ${st}`, v: nf(ids.length), href: tileHref("orders", ids, st) });
      }
    const ready = open.filter((l) => l.o.status === "Ready" && l.o.entryStatus !== "Done");
    const short = ready.filter((l) => l.allocation === "Add More Quantity").map((l) => l.o.id);
    const toBill = ready.filter((l) => l.allocation === "Done" && !isOpenRequest(l.billRequest?.status)).map((l) => l.o.id);
    /* The planned dispatch date, said as today and late — never a status. */
    const dueToday = open.filter((l) => l.due === "today").map((l) => l.o.id);
    const late = open.filter((l) => l.due === "late").map((l) => l.o.id);
    const screen = has("readyOrders") ? "readyOrders" : "orders";
    sales.push({ l: "Allocation short", v: nf(short.length), sub: "ready, lots still to allocate", tone: short.length ? "warn" : undefined, href: tileHref(screen, short, "Allocation short") });
    sales.push({ l: "Ready to bill", v: nf(toBill.length), sub: "allocated, bill not yet requested from Accounts", href: tileHref(screen, toBill, "Ready to bill") });
    sales.push({ l: "Dispatch today", v: nf(dueToday.length), sub: "planned for today", href: tileHref("orders", dueToday, "Dispatch today") });
    sales.push({ l: "Dispatch late", v: nf(late.length), sub: "planned for a day already past", tone: late.length ? "danger" : undefined, href: tileHref("orders", late, "Dispatch late") });
    const missing = ls.filter((l) => l.o.status !== "Cancel" && (!l.o.tallyBillNo || l.o.ratePaise == null)).map((l) => l.o.id);
    sales.push({ l: "Missing bill no / rate", v: nf(missing.length), tone: missing.length ? "warn" : undefined, href: tileHref("orders", missing, "Bill or rate missing") });
    if (pw("approveParty")) {
      const pend = ls.filter((l) => l.o.partyStatus === "Pending").map((l) => l.o.id);
      sales.push({ l: "Orders for a pending party", v: nf(pend.length), sub: "approve, or activate the party", tone: pend.length ? "warn" : undefined, href: tileHref("orders", pend, "Pending party") });
    }
    if (has("labels")) {
      const labels = ls.filter((l) => isWorkingLine(l) && inG(l.godown));
      sales.push({ l: "Labels to print", v: nf(labels.reduce((a, l) => a + l.labels, 0)), sub: plural(labels.length, "line"), href: tileHref("labels", null, "") });
    }
  }
  if (has("orderDetails")) {
    const { rows } = await details();
    const mine = rows.filter((r) => inG(r.l.godown));
    const unverified = mine.filter((r) => !r.d.verification || r.d.verification === "Pending").map((r) => r.l.o.id);
    sales.push({ l: "Awaiting dispatch verification", v: nf(unverified.length), sub: "enter the date once it has left", tone: unverified.length ? "warn" : undefined, href: tileHref("orderDetails", unverified, "Not verified") });
    const dispatched = mine.filter((r) => r.d.verification === "Verified");
    const todayIds = dispatched.filter((r) => r.d.dispatchDate === day).map((r) => r.l.o.id);
    const monthRows = dispatched.filter((r) => (r.d.dispatchDate ?? "").startsWith(month));
    sales.push({ l: "Dispatched today", v: nf(todayIds.length), href: tileHref("orderDetails", todayIds, "Dispatched today") });
    sales.push({ l: "Dispatched this month", v: nf(monthRows.length), href: tileHref("orderDetails", monthRows.map((r) => r.l.o.id), "Dispatched this month") });
    if (pw("viewSalesAmounts")) {
      const amount = monthRows.reduce((a, r) => a + (r.amount ?? 0), 0);
      const final = monthRows.reduce((a, r) => a + (r.final ?? 0), 0);
      sales.push({ l: "Sales value this month", v: rupees(amount), sub: `${rupees(final)} with GST and freight`, href: tileHref("orderDetails", monthRows.map((r) => r.l.o.id), "Sales this month") });
    }
    if (pw("viewCost")) {
      const known = monthRows.filter((r) => r.margin != null);
      const m = known.reduce((a, r) => a + (r.margin ?? 0), 0);
      sales.push({ l: "Margin this month", v: rupees(m), sub: known.length < monthRows.length ? `${plural(monthRows.length - known.length, "line")} without a cost` : "after lot costing and credit notes", tone: m < 0 ? "danger" : undefined, href: tileHref("orderDetails", monthRows.map((r) => r.l.o.id), "Margin this month") });
    }
  }
  push("Sales", sales);

  /* ========================================================= logistics */
  const logistics: Tile[] = [];
  if (has("freight")) {
    /* Transport expenses: transporters' bills still to pay, and Paid-freight dispatches nobody has entered a bill for. */
    const [[due], unbilled] = await Promise.all([
      q(sql`select count(*)::int as n, coalesce(sum(amount_paise), 0)::bigint as paise from erp_freight_bills where status = 'pending'`),
      unbilledPaidLines(),
    ]);
    const n = Number(due?.n ?? 0);
    logistics.push({
      l: "Transport bills to pay",
      v: nf(n),
      sub: `${n ? rupees(Number(due?.paise ?? 0)) : "Nothing pending"}${unbilled ? ` · ${plural(unbilled, "dispatch", "dispatches")} with no bill` : ""}`,
      tone: unbilled ? "warn" : undefined,
      href: tileHref("freight", null, ""),
    });
  }
  if (has("transport")) {
    /* The logistics flow's four steps, each opening its tab of the desk. */
    const { phaseOf, CLOSED } = await import("./engines/logistics");
    const { directSql } = await import("./direct-delivery");
    const rows = await q(sql`select id, lr_no as lr, transporter, ${directSql(sql`transporter`)} as direct, material_stage as stage, reminder_date::text as reminder, transport_due_on::text as due, issue from erp_transports where material_stage <> ${"Close - Received to Party"}`);
    const phase = (r: Row) => phaseOf({ lrNo: (r.lr as string | null) ?? null, materialStage: String(r.stage), transporter: (r.transporter as string | null) ?? null, direct: Boolean(r.direct) });
    const toT = rows.filter((r) => phase(r) === "toTransport");
    const dueT = toT.filter((r) => r.due && String(r.due) <= day).map((r) => String(r.id));
    logistics.push({ l: "Going to the transporter", v: nf(toT.length), sub: dueT.length ? `${dueT.length} due today or late` : undefined, tone: dueT.length ? "warn" : undefined, href: tileHref("toTransport", null, "") });
    const lrP = rows.filter((r) => phase(r) === "lrPending").map((r) => String(r.id));
    const [{ n: lrs }] = (await q(sql`select count(*)::int as n from erp_lrs where status = 'unassigned'`)) as { n: number }[];
    logistics.push({ l: "Waiting for the LR", v: nf(lrP.length), sub: Number(lrs) ? `${lrs} LR${Number(lrs) === 1 ? "" : "s"} uploaded to attach` : undefined, tone: Number(lrs) ? "warn" : undefined, href: tileHref("pendingLr", null, "") });
    const road = rows.filter((r) => phase(r) === "onRoad");
    logistics.push({ l: "On the road", v: nf(road.length), href: tileHref("trackLr", null, "") });
    const due = road.filter((r) => r.reminder && String(r.reminder) <= day && r.stage !== CLOSED).map((r) => String(r.id));
    logistics.push({ l: "Transporter calls due", v: nf(due.length), tone: due.length ? "warn" : undefined, href: tileHref("trackLr", due, "Call due") });
    const issues = road.filter((r) => r.issue).map((r) => String(r.id));
    if (issues.length) logistics.push({ l: "Problems on the road", v: nf(issues.length), tone: "danger", href: tileHref("trackLr", issues, "With a problem") });
    const [{ n: msgs }] = (await q(sql`select count(*)::int as n from erp_transport_messages where status in ('to_send', 'failed')`)) as { n: number }[];
    if (Number(msgs)) logistics.push({ l: "Customer messages to send", v: nf(msgs), tone: "warn", href: tileHref("lrMessages", null, "") });
  }
  push("Logistics", logistics);

  /* ========================================================== requests */
  const req: Tile[] = [];
  if (["requests", "issueCn"].some(has)) {
    /* The CRM's complaints — one record, whichever app raised it. */
    const rows = (await q(sql`select id, status, cn_status as "cnStatus", request_cn as cn, created_at as raised, resolved_at as resolved from complaints where category = 'product_quality'`)).map((r) => ({ id: r.id, cn: r.cn, raised: r.raised, resolved: r.resolved, word: requestStatus({ status: String(r.status), cnStatus: (r.cnStatus as string | null) ?? null }) }));
    if (has("requests"))
      for (const st of ["Requested", "Accepted", "Rejected"] as const) {
        const ids = rows.filter((r) => r.word === st).map((r) => String(r.id));
        req.push({ l: `Complaints · ${st}`, v: nf(ids.length), tone: st === "Requested" && ids.length ? "warn" : undefined, href: tileHref("requests", ids, st) });
      }
    if (has("issueCn")) {
      const ids = rows.filter((r) => r.word === "Accepted" && r.cn).map((r) => String(r.id));
      req.push({ l: "Credit notes to issue", v: nf(ids.length), tone: ids.length ? "warn" : undefined, href: tileHref("issueCn", ids, "To issue") });
    }
    if (has("requests")) {
      const resolved = rows.filter((r) => r.resolved && calendarDate(asDate(r.resolved)).startsWith(month));
      const hours = resolved.map((r) => (asDate(r.resolved).getTime() - asDate(r.raised).getTime()) / 3600000);
      const avg = hours.length ? hours.reduce((a, h) => a + h, 0) / hours.length : null;
      req.push({ l: "Average response time", v: avg == null ? "—" : avg < 48 ? `${Math.round(avg)} h` : `${Math.round(avg / 24)} days`, sub: `${plural(resolved.length, "request")} resolved this month`, href: tileHref("requests", resolved.map((r) => String(r.id)), "Resolved this month") });
    }
  }
  push("Requests and credit notes", req);

  /* ================================================= empty drums and scrap */
  if (has("emptyDrums") || has("drumReturns") || has("scrapSales")) {
    await syncDrumStock();
    const scrap: Tile[] = [];
    const drums = await q(sql`select id, status, godown, supplier, recorded_on as on from (
      select d.id, d.status, g.name as godown, s.name as supplier, (d.recorded_at at time zone ${APP_TIMEZONE})::date::text as recorded_on
        from erp_empty_drums d join erp_godowns g on g.id = d.godown_id left join erp_suppliers s on s.id = d.supplier_id) x`);
    /* Drums still full, by owner — read off the GRNs, never stored. */
    const full = await drumsInUse();
    const fullOf = (o: string | null, here = false) => full.filter((l) => l.ownership === o && (!here || inG(l.godown))).reduce((n, l) => n + l.inUse, 0);
    if (has("emptyDrums")) {
      const avail = drums.filter((d) => d.status === "available" && inG(d.godown)).map((d) => String(d.id));
      const mahekFull = fullOf("mahek", true);
      scrap.push({ l: "Mahek-owned empty drums available", v: nf(avail.length), sub: (godownName ? `at ${godownName}` : "every godown") + (mahekFull ? ` · ${nf(mahekFull)} still in use` : ""), href: tileHref("emptyDrums", null, "") });
      const review = drums.filter((d) => d.status === "review").map((d) => String(d.id));
      const unsetFull = fullOf(null);
      if (review.length || unsetFull)
        scrap.push({
          l: "Drums with no owner recorded",
          v: nf(review.length + unsetFull),
          sub: [review.length ? `${nf(review.length)} empty to classify` : null, unsetFull ? `${nf(unsetFull)} still in use` : null].filter(Boolean).join(" · "),
          tone: "warn",
          href: tileHref("drumReview", null, ""),
        });
    }
    if (has("emptyDrums") || has("drumReturns")) {
      const ret = drums.filter((d) => d.status === "returnable");
      const oldest = ret.map((d) => String(d.on)).sort()[0];
      /* A supplier's drums still full are owed back too, only not yet. */
      const inUse = fullOf("returnable");
      const inUseLine = inUse ? ` · ${nf(inUse)} still in use` : "";
      scrap.push({
        l: "Supplier-returnable drums pending",
        v: nf(ret.length),
        sub: (oldest ? `oldest waiting since ${fd(oldest)} · ${new Set(ret.map((d) => d.supplier)).size} supplier${new Set(ret.map((d) => d.supplier)).size === 1 ? "" : "s"}` : "nothing empty yet") + inUseLine,
        tone: oldest && Date.parse(day) - Date.parse(oldest) > 60 * 86_400_000 ? "warn" : undefined,
        href: tileHref(has("drumReturns") ? "drumPending" : "drumReturnable", null, ""),
      });
    }
    if (has("scrapSales")) {
      const [m] = await q(sql`
        select count(*)::int as n, coalesce(sum(amount_paise), 0)::float8 as v,
               coalesce(sum(case when category = 'Empty Metal Drum' then quantity else 0 end), 0)::float8 as drums
          from erp_scrap_sales where status = 'confirmed' and to_char(sale_date, 'YYYY-MM') = ${month}`);
      scrap.push({ l: "Scrap sold this month", v: rupees(Number(m?.v ?? 0)), sub: `${plural(Number(m?.n ?? 0), "sale")} · ${nf(Number(m?.drums ?? 0))} drums`, href: tileHref("scrapSales", null, "") });
      const [o] = await q(sql`
        select coalesce(sum(greatest(s.amount_paise - coalesce((select sum(a.amount_paise) from erp_scrap_allocations a where a.sale_id = s.id and a.voided_at is null), 0), 0)), 0)::float8 as v,
               count(*) filter (where s.amount_paise > coalesce((select sum(a.amount_paise) from erp_scrap_allocations a where a.sale_id = s.id and a.voided_at is null), 0)
                                  and coalesce(s.due_date, s.sale_date) < ${day}::date)::int as late
          from erp_scrap_sales s where s.status = 'confirmed'`);
      const late = Number(o?.late ?? 0);
      scrap.push({ l: "Scrap receivables outstanding", v: rupees(Number(o?.v ?? 0)), sub: late ? `${plural(late, "sale")} past due` : "nothing past due", tone: late ? "danger" : undefined, href: tileHref("scrapReceivables", null, "") });
    }
    push("Empty drums and scrap", scrap);
  }

  /* ================================================== material returns */
  if (has("vendorReturns") || has("customerReturns")) {
    const m = (await pre.returns)!;
    const money = ctx.administrator || pw("viewPurchaseMoney") || pw("returnApprove");
    const t: Tile[] = [];
    if (has("vendorReturns")) {
      t.push({ l: "Purchase returns pending", v: nf(m.vendor.pending), sub: `${plural(m.vendor.completed, "return")} sent back · ${nf(m.vendor.qty)} returned`, tone: m.vendor.pending ? "warn" : undefined, href: tileHref("vendorReturns", null, "") });
      if (money) t.push({ l: "Debit notes issued", v: rupees(m.vendor.debitNotePaise), sub: "taken off supplier payouts", href: tileHref("debitNotes", null, "") });
    }
    if (has("customerReturns")) {
      t.push({ l: "Customer returns awaiting QC", v: nf(m.customer.pendingQc), sub: `${nf(m.customer.litres)} L on open returns · in quarantine, not saleable`, tone: m.customer.pendingQc ? "warn" : undefined, href: tileHref("returnQc", null, "") });
      if (money) t.push({ l: "Credit notes issued on returns", v: rupees(m.customer.creditNotePaise), sub: plural(m.customer.total, "customer return"), href: tileHref("customerReturns", null, "") });
      t.push({ l: "Recovered from returns", v: `${nf(m.customer.recoveredLitres)} L`, sub: `reused or reworked · ${nf(m.customer.reworkedLitres)} L sent to rework`, href: tileHref("reworkOrders", null, "") });
      t.push({ l: "Chemical scrap from returns", v: `${nf(m.customer.scrapKg)} kg`, sub: money ? `${rupees(m.customer.scrapSalesPaise)} of Chemical Scrap sold` : "sellable from Scrap sales", href: tileHref("customerReturns", null, "") });
      t.push({ l: "Waste from returns", v: `${nf(m.customer.wasteLitres)} L`, sub: money ? `${rupees(m.customer.wasteCostPaise)} disposal cost` : "disposed of, never saleable", href: tileHref("wasteDisposals", null, "") });
    }
    push("Material returns", t);
  }

  /* ======================================================== petty cash */
  if (has("expenses")) {
    /* The same reads the module's own overview draws, so a tile and the board cannot disagree. */
    const o = await moneyOverview(today());
    /* Balances are the accountant's and an administrator's only (`seesBalances`). */
    const sees = seesBalances({ approver: ctx.powers.has("approveMoney"), administrator: ctx.administrator });
    const tiles: Tile[] = (sees ? o.accounts : []).map((a) => ({ l: a.name, v: rupees(a.balance), sub: a.kind === "bank" && a.unmatched ? `${a.unmatched} bank lines not matched` : "balance", tone: a.balance < 0 && a.kind !== "bank" ? ("danger" as Tone) : undefined, href: tileHref(a.kind === "bank" ? (a.id === "macc_icici" ? "stmtIcici" : "stmtKotak") : a.kind === "petty" ? "stmtPetty" : "stmtCash", null, "") }));
    /* The company's cash by which cash it is, and each person's own for them. */
    if (has("cashPeople")) {
      const cash = await cashPeople({ id: ctx.user.id, approver: ctx.powers.has("approveMoney"), administrator: ctx.administrator }, { period: "all", history: "all" }, today());
      const href = tileHref("cashPeople", null, "");
      if (sees) for (const src of CASH_SOURCES) tiles.push({ l: CASH_SOURCE_LABEL[src], v: rupees(cash.total.bySource[src]), sub: "of the cash held", tone: cash.total.bySource[src] < 0 ? "danger" : undefined, href });
      else if (cash.total.balance) tiles.push({ l: "Company cash with you", v: rupees(cash.total.balance), sub: "in your name", href });
    }
    if (ctx.powers.has("approveMoney")) tiles.push({ l: "Waiting for review", v: nf(o.review.n + o.pettyReview.n), sub: rupees(o.review.paise + o.pettyReview.paise), tone: o.review.n + o.pettyReview.n ? ("warn" as Tone) : undefined, href: tileHref("moneyReview", null, "") });
    if (o.advancesOpen.n) tiles.push({ l: "Advances open", v: nf(o.advancesOpen.n), sub: `${rupees(o.advancesOpen.withThem)} with employees${o.advancesOpen.late ? ` · ${o.advancesOpen.late} late` : ""}`, tone: o.advancesOpen.late ? ("danger" as Tone) : undefined, href: tileHref("advances", null, "") });
    push("Petty Cash", tiles);
  }

  /* ========================================================= customers */
  const cust: Tile[] = [];
  if (has("customers") && pw("customerStatus")) {
    const pending = (await pre.customers)!.filter((c) => partyStatus(c) === "Pending");
    cust.push({ l: "Customers pending activation", v: nf(pending.length), sub: "an admin activates them", tone: pending.length ? "warn" : undefined, href: tileHref("customers", pending.map((c) => c.id), "Pending") });
  }
  push("Customers", cust);

  return out;
}

/** The owner's paragraph for yesterday, if the nightly pass has written it. */
export async function latestDigest(): Promise<{ day: string; text: string; servedBy: string | null } | null> {
  const rows = await q(sql`select day::text as day, text, served_by as "servedBy" from erp_digests order by day desc limit 1`);
  return rows[0] ? { day: String(rows[0].day), text: String(rows[0].text), servedBy: (rows[0].servedBy as string) ?? null } : null;
}


/* ----------------------------------------------- the control, as a flow */

export type FlowStep = { l: string; v: number; sub: string; href: string; tone?: Tone };

/**
 * Inventory Accuracy Control drawn as the flow it is, with what is waiting at
 * each step — the strip at the top of the dashboard. Every number opens the
 * records behind it. Null for somebody who holds neither end of it.
 */
export async function accuracyFlow(ctx: ErpContext, godownName: string | null): Promise<{ steps: FlowStep[]; accuracy: ControlWork["accuracy"] } | null> {
  if (!ctx.screens.has("stockCheck")) return null;
  const inG = (g: unknown) => !godownName || g === godownName;
  const w = await controlWork();
  const ids = (l: { id: string; godown: string }[]) => l.filter((x) => inG(x.godown)).map((x) => x.id);
  /* Counting runs on its own clock — cycle counts, counts somebody asked for — and no purchase waits on it. */
  const dueNow = w.toCount.filter((c) => c.due && inG(c.godown)).length;
  return {
    accuracy: w.accuracy,
    steps: [
      { l: "To count", v: ids(w.toCount).length, sub: dueNow ? `${dueNow} due today or overdue · book hidden` : "to count, book hidden", href: tileHref("countTasks", null, ""), tone: ids(w.toCount).length ? "info" : undefined },
      { l: "Red flag", v: ids(w.flags).length, sub: "beyond tolerance · stock control told", href: tileHref("stockFlags", ids(w.flags), "Red flag"), tone: ids(w.flags).length ? "danger" : undefined },
      { l: "Recount", v: ids(w.recounts).length, sub: "by somebody else", href: tileHref("stockFlags", ids(w.recounts), "Recount out"), tone: ids(w.recounts).length ? "warn" : undefined },
      { l: "Investigate", v: ids(w.investigating).length, sub: "under investigation", href: tileHref("stockFlags", ids(w.investigating), "Investigating"), tone: ids(w.investigating).length ? "warn" : undefined },
      { l: "Approve", v: ids(w.adjustments).length, sub: "stock adjustments", href: tileHref("stockAdjustments", ids(w.adjustments), "Pending approval"), tone: ids(w.adjustments).length ? "danger" : undefined },
    ],
  };
}

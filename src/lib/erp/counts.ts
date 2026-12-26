import "server-only";
import { cache } from "react";
import { APP_TIMEZONE } from "@/lib/business-date";
import { and, isNull, eq, or, lte, sql } from "drizzle-orm";
import { db } from "@/db";
import { erpInward, erpPurchases, erpTests } from "@/db/schema";
import type { ErpContext } from "./access";
import { fgReorderRows, rmReorderRows } from "./screens/movement";
import { detailedOrdersOf, isBillRequestedLine, isInvoiceToCheckLine, isPendingLine, isStickerLine, isToBillLine, isToVerifyLine, isWorkingLine, orderLines } from "./screens/sales";

/* ---------------------------------------------------------------------------
 * The sidebar's badges: work waiting on a screen (untested inward lines,
 * pending LRs, orders from pending customers…). Each phase adds the counts for
 * the screens it builds, and each count is the SAME function the dashboard
 * tile uses to name its rows, so a badge never disagrees with the list it
 * opens.
 * ------------------------------------------------------------------------- */

/** Inward lines nobody has sent to testing or to the register yet. */
export async function inwardAwaitingIds(): Promise<string[]> {
  return (await db.select({ id: erpInward.id }).from(erpInward).where(isNull(erpInward.routed))).map((r) => r.id);
}

/** Tests the verifier has not decided yet. */
export async function testsAwaitingIds(): Promise<string[]> {
  /* Lot testing's To test (a line routed to testing with no test yet — its row is the inward line) and To verify. */
  const [untested, undecided] = await Promise.all([
    db
      .select({ id: erpInward.id })
      .from(erpInward)
      .where(and(eq(erpInward.routed, "Testing"), sql`not exists (select 1 from erp_tests t where t.inward_id = ${erpInward.id})`)),
    db.select({ id: erpTests.id }).from(erpTests).where(isNull(erpTests.decidedAt)),
  ]);
  return [...untested, ...undecided].map((r) => r.id);
}

/** Register rows with no rate — which is why they are not in stock. */
export async function rateMissingIds(): Promise<string[]> {
  return (
    await db
      .select({ id: erpPurchases.id })
      .from(erpPurchases)
      .where(or(isNull(erpPurchases.ratePaise), lte(erpPurchases.ratePaise, 0)))
  ).map((r) => r.id);
}

/** Bills not yet received for a purchase. */
export async function billsAwaitingIds(): Promise<string[]> {
  return (
    await db
      .select({ id: erpPurchases.id })
      .from(erpPurchases)
      .where(and(or(isNull(erpPurchases.billReceived), eq(erpPurchases.billReceived, "Bill Not Received"))))
  ).map((r) => r.id);
}

/** Packing lines whose batch does not yet draw exactly its cans — boxes that are not in stock. */
export async function incompletePackIds(): Promise<string[]> {
  /* The batch's cans as a window over ONE pass of the table, rather than a
     second scan grouped and joined back: same rows, a third of the time. */
  const rows = (await db.execute(sql`
    select x.id from (
      select l.id, l.sku_id, l.boxes, sum(l.cans) over (partition by l.batch_no) as used
        from erp_pack_lines l where l.batch_no is not null
    ) x
      join products p on p.id = x.sku_id
     where x.used <> x.boxes * p.cans_per_box
  `)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

/** Open order lines not yet in order details, the Pending Orders list's own rule. */
export async function salesCounts() {
  /* Every badge is open work, so open work is all that is read — never the book. */
  const lines = await orderLines({ openWork: true });
  const detailed = detailedOrdersOf(lines);
  const pending = lines.filter((l) => isPendingLine(l, detailed));
  const working = lines.filter(isWorkingLine);
  const toAllocate = lines.filter((l) => l.o.status === "Ready" && l.o.entryStatus !== "Done" && l.allocation === "Add More Quantity");
  const pendingParty = lines.filter((l) => l.o.partyStatus === "Pending" && !l.inDetails);
  const toVerify = lines.filter(isToVerifyLine);
  const toBill = lines.filter(isToBillLine);
  const billRequested = lines.filter(isBillRequestedLine);
  const invoiceToCheck = lines.filter(isInvoiceToCheckLine);
  const stickersDue = lines.filter(isStickerLine);
  return { lines, pending, working, toAllocate, pendingParty, toVerify, toBill, billRequested, invoiceToCheck, stickersDue };
}

/** Detail lines still waiting for dispatch verification. */
export async function unverifiedIds(): Promise<string[]> {
  /* One indexed read, not the order details screen's whole build: a badge is a number.
     erp_order_details_unverified_idx holds exactly these rows (migration 0314). */
  const rows = (await db.execute(sql`
    select d.order_id as id from erp_order_details d join erp_orders o on o.id = d.order_id
     where d.verification is null or d.verification = 'Pending'
  `)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * The Logistics badge is the work waiting on the desk right now: LRs uploaded
 * and not attached, calls to a transporter owed today, and customer messages
 * to send by hand. Requests awaiting a decision and expenses awaiting
 * verification ride on the same pass.
 */
export async function logisticsCounts() {
  const [lrs, calls, msgs, req, exp] = await Promise.all([
    db.execute(sql`select id from erp_lrs where status = 'unassigned'`) as unknown as Promise<{ id: string }[]>,
    db.execute(sql`
      select id from erp_transports
       where material_stage <> 'Close - Received to Party' and coalesce(lr_no, '') <> ''
         and reminder_date <= (now() at time zone ${APP_TIMEZONE})::date
    `) as unknown as Promise<{ id: string }[]>,
    db.execute(sql`select id from erp_transport_messages where status in ('to_send', 'failed')`) as unknown as Promise<{ id: string }[]>,
    db.execute(sql`select id from complaints where status = 'open' and category = 'product_quality'`) as unknown as Promise<{ id: string }[]>,
    db.execute(sql`select id from erp_expenses where status = 'Pending'`) as unknown as Promise<{ id: string }[]>,
  ]);
  /* One figure per Logistics tab — LRs to attach, calls due on the road,
     messages to send — so each tab's badge is its own work and the sidebar
     badge is their sum. */
  return { pendingLr: lrs.map((r) => r.id), trackLr: calls.map((r) => r.id), lrMessages: msgs.map((r) => r.id), requested: req.map((r) => r.id), pendingExpenses: exp.map((r) => r.id) };
}

/**
 * The work waiting on each list, by module key: the sidebar badge of a screen
 * is the sum over its tabs, and each tab draws its own. Asked once per request.
 */
export const erpNavCounts = cache((ctx: ErpContext) => navCounts(ctx, null));

/**
 * ONLY THE COUNTS A TAB STRIP DRAWS. A screen's tabs carry their own badges,
 * and they used to be read off the whole sidebar's — every badge in the ERP,
 * the re-order planner and the open order book among them, forty-odd
 * statements — on every tab click, to label four tabs. Most strips draw no
 * count at all (Stock's four), and a click on one now reads nothing. Each
 * figure is still the job the sidebar runs, so a tab and its badge cannot
 * disagree. `keys` is the strip's module keys, comma-joined, so a request
 * asking twice asks once.
 */
export const erpCountsFor = cache((ctx: ErpContext, keys: string) => navCounts(ctx, new Set(keys.split(","))));

async function navCounts(ctx: ErpContext, only: ReadonlySet<string> | null): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const jobs: Promise<void>[] = [];
  /* Whether a job is wanted: always for the sidebar, and for a tab strip only when it draws one of the keys the job fills. */
  const wants = (...keys: string[]) => !only || keys.some((k) => only.has(k));
  if (wants("requisitions", "purchaseOrders") && (ctx.screens.has("requisitions") || ctx.screens.has("purchaseOrders")))
    jobs.push(
      import("./screens/purchase-flow").then(async ({ purchaseFlowCounts }) => {
        const c = await purchaseFlowCounts(ctx);
        if (ctx.screens.has("requisitions")) out.requisitions = c.requisitions;
        if (ctx.screens.has("purchaseOrders")) out.purchaseOrders = c.purchaseOrders;
      }),
    );
  if (wants("inward") && ctx.screens.has("inward")) jobs.push(inwardAwaitingIds().then((x) => void (out.inward = x.length)));
  if (wants("testing") && ctx.screens.has("testing")) jobs.push(testsAwaitingIds().then((x) => void (out.testing = x.length)));
  if (wants("register") && ctx.screens.has("register") && ctx.powers.has("viewPurchaseMoney"))
    jobs.push(rateMissingIds().then((x) => void (out.register = x.length)));
  if (wants("packBatches") && ctx.screens.has("packBatches")) jobs.push(incompletePackIds().then((x) => void (out.packBatches = x.length)));
  if (wants("reorderRm") && ctx.screens.has("reorderRm")) jobs.push(rmReorderRows().then((x) => void (out.reorderRm = x.length)));
  if (wants("reorderFg") && ctx.screens.has("reorderFg")) jobs.push(fgReorderRows().then((x) => void (out.reorderFg = x.length)));
  if (wants("pendingOrders", "readyOrders", "verifyOrders", "toBill", "billRequested", "invoiceCheck", "labels") && (ctx.screens.has("pendingOrders") || ctx.screens.has("readyOrders")))
    jobs.push(
      salesCounts().then((c) => {
        out.pendingOrders = c.pending.length;
        out.readyOrders = c.toAllocate.length;
        out.verifyOrders = new Set(c.toVerify.map((l) => l.o.orderNo)).size;
        out.toBill = new Set(c.toBill.map((l) => l.o.orderNo)).size;
        out.billRequested = new Set(c.billRequested.map((l) => l.o.orderNo)).size;
        out.invoiceCheck = new Set(c.invoiceToCheck.map((l) => l.o.orderNo)).size;
        out.labels = new Set(c.stickersDue.map((l) => l.o.orderNo)).size;
      }),
    );
  if (wants("orderHub", "hubCorrection", "mrpCheck", "mrpHold", "toHold") && ["orderHub", "mrpCheck", "toHold"].some((k) => ctx.screens.has(k)))
    jobs.push(
      import("./screens/order-hub").then(async ({ orderHubCounts }) => {
        const c = await orderHubCounts();
        if (ctx.screens.has("orderHub")) {
          out.orderHub = c.orderHub;
          out.hubCorrection = c.hubCorrection;
        }
        if (ctx.screens.has("mrpCheck")) {
          out.mrpCheck = c.mrpCheck;
          out.mrpHold = c.mrpHold;
        }
        if (ctx.screens.has("toHold")) out.toHold = c.toHold;
      }),
    );
  if (wants("orderDetails") && ctx.screens.has("orderDetails")) jobs.push(unverifiedIds().then((x) => void (out.orderDetails = x.length)));
  if (wants("pendingLr", "trackLr", "lrMessages", "requests", "expenses") && ["pendingLr", "requests", "expenses"].some((k) => ctx.screens.has(k)))
    jobs.push(
      logisticsCounts().then((c) => {
        if (ctx.screens.has("pendingLr")) {
          out.pendingLr = c.pendingLr.length;
          out.trackLr = c.trackLr.length;
          out.lrMessages = c.lrMessages.length;
        }
        if (ctx.screens.has("requests")) out.requests = c.requested.length;
        if (ctx.screens.has("expenses")) out.expenses = c.pendingExpenses.length;
      }),
    );
  /* The dispatch desk's badge is overrides somebody is waiting on; Boxes' is boxes on the shelf with no label yet; QC waiting sits on SFG batches beside incomplete packing. */
  if (wants("dispatch") && ctx.screens.has("dispatch") && ctx.powers.has("dispatchOverride"))
    jobs.push((db.execute(sql`select count(*)::int as n from erp_dispatch_overrides where status = 'Pending'`) as unknown as Promise<{ n: number }[]>).then((r) => void (out.dispatch = Number(r[0]?.n ?? 0))));
  if (wants("units") && ctx.screens.has("units"))
    jobs.push((db.execute(sql`select count(*)::int as n from erp_units where status = 'available' and label_printed_at is null`) as unknown as Promise<{ n: number }[]>).then((r) => void (out.units = Number(r[0]?.n ?? 0))));
  if (wants("sfgBatches") && ctx.screens.has("sfgBatches") && ctx.powers.has("approveSfgQc"))
    jobs.push(
      (db.execute(sql`select count(distinct l.lot_code)::int as n from erp_sfg_lines l left join erp_sfg_qc q on q.lot_code = l.lot_code where coalesce(q.status, 'Pending') = 'Pending'`) as unknown as Promise<{ n: number }[]>).then(
        (r) => void (out.sfgBatches = Number(r[0]?.n ?? 0)),
      ),
    );
  /* Inventory accuracy: counts due, red flags still open, and — for whoever approves them — adjustments waiting. */
  if (wants("countTasks", "stockFlags", "stockAdjustments") && ["countTasks", "stockFlags", "stockAdjustments"].some((k) => ctx.screens.has(k)))
    jobs.push(
      (db.execute(sql`
        select (select count(*) from erp_stock_counts where status = 'open' and due_date <= (now() at time zone ${APP_TIMEZONE})::date)::int as due,
               (select count(*) from erp_stock_counts where recount_of_id is null and status in ('flagged', 'investigating'))::int as flags,
               (select count(*) from erp_stock_adjustments where status = 'pending')::int as adj
      `) as unknown as Promise<{ due: number; flags: number; adj: number }[]>).then((r) => {
        out.countTasks = Number(r[0]?.due ?? 0);
        out.stockFlags = Number(r[0]?.flags ?? 0);
        if (ctx.powers.has("stockControl")) out.stockAdjustments = Number(r[0]?.adj ?? 0);
      }),
    );
  /* Empty drums: drums whose owner nobody has recorded, corrections waiting for an approver, and receipts not yet matched. */
  if (wants("drumReview", "drumAdjustments", "cashReceipts") && ["drumReview", "drumAdjustments", "cashReceipts"].some((k) => ctx.screens.has(k)))
    jobs.push(
      (db.execute(sql`
        select (select count(*) from erp_empty_drums where status = 'review')::int as review,
               (select count(*) from erp_drum_adjustments where status = 'pending')::int as adj,
               (select count(*) from erp_cash_receipts r where r.status = 'active'
                   and r.amount_paise > coalesce((select sum(a.amount_paise) from erp_scrap_allocations a where a.receipt_id = r.id and a.voided_at is null), 0))::int as unmatched
      `) as unknown as Promise<{ review: number; adj: number; unmatched: number }[]>).then((r) => {
        if (ctx.screens.has("drumReview")) out.drumReview = Number(r[0]?.review ?? 0);
        if (ctx.screens.has("drumAdjustments") && ctx.powers.has("scrapApprove")) out.drumAdjustments = Number(r[0]?.adj ?? 0);
        if (ctx.screens.has("cashReceipts") && ctx.powers.has("scrapAccounts")) out.cashReceipts = Number(r[0]?.unmatched ?? 0);
      }),
    );
  /* Petty Cash: what waits for the accountant — expenses to review and bank lines nothing explains — and advances whose bills are late. */
  if (wants("moneyReview", "bankLines", "advances") && ctx.screens.has("moneyReview"))
    jobs.push(
      (db.execute(sql`
        select (select count(*) from erp_money_txns where status = 'active' and review = 'to_review')::int as review,
               (select count(*) from erp_bank_lines l where l.status = 'open' and not exists (select 1 from erp_bank_matches m where m.line_id = l.id and m.voided_at is null))::int as lines,
               (select count(*) from erp_advances a where a.status = 'open' and a.bills_due_on < (now() at time zone ${APP_TIMEZONE})::date
                   and not exists (select 1 from erp_money_txns t where t.advance_id = a.id and t.kind = 'expense' and t.status = 'active'))::int as late
      `) as unknown as Promise<{ review: number; lines: number; late: number }[]>).then((r) => {
        if (ctx.powers.has("approveMoney")) {
          out.moneyReview = Number(r[0]?.review ?? 0);
          out.bankLines = Number(r[0]?.lines ?? 0);
        }
        out.advances = Number(r[0]?.late ?? 0);
      }),
    );
  /* Material returns: returns waiting for an approver, outwards prepared and not confirmed, and material waiting in quarantine for QC. */
  if (wants("vendorReturns", "returnOutwards", "returnQc") && ["vendorReturns", "returnOutwards", "returnQc"].some((k) => ctx.screens.has(k)))
    jobs.push(
      (db.execute(sql`
        select (select count(*) from erp_purchase_returns where status = 'pending')::int as approve,
               (select count(*) from erp_return_outwards where status = 'draft')::int as outward,
               (select count(*) from erp_customer_returns r where r.status = 'open' and r.received_qty is not null and (r.received_qty > coalesce((
                  select sum(d.quantity) from erp_return_dispositions d where d.customer_return_id = r.id and d.status = 'active'), 0) or exists (select 1 from erp_return_dispositions h where h.customer_return_id = r.id and h.status = 'active' and (h.needs_qc and h.held_qty > 0 and h.qc_passed_at is null or exists (select 1 from erp_return_replacements p where p.disposition_id = h.id and p.status = 'pending')))))::int as qc
      `) as unknown as Promise<{ approve: number; outward: number; qc: number }[]>).then((r) => {
        if (ctx.screens.has("vendorReturns") && (ctx.administrator || ctx.powers.has("returnApprove"))) out.vendorReturns = Number(r[0]?.approve ?? 0);
        if (ctx.screens.has("returnOutwards")) out.returnOutwards = Number(r[0]?.outward ?? 0);
        if (ctx.screens.has("returnQc") && (ctx.administrator || ctx.powers.has("returnQc"))) out.returnQc = Number(r[0]?.qc ?? 0);
      }),
    );
  await Promise.all(jobs);
  return out;
}

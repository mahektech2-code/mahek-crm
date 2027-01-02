import "server-only";
import { randomUUID } from "node:crypto";
import { deliveredByOf } from "@/lib/delivered-by";
import { APP_TIMEZONE, calendarDate } from "@/lib/business-date";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  customers,
  erpBatchCodes,
  erpBillRequests,
  erpFollowups,
  erpGodowns,
  erpOrderDetails,
  erpOrderReviews,
  erpOrders,
  erpTransports,
  priceListDiscountTerms,
  priceLists,
  products,
  users,
  type PriceDiscountKind,
} from "@/db/schema";
import { err, fieldErr, okVoid, type Err, type Result } from "@/lib/result";
import { answerOpenSend, checkOpenSend, createBillInTally, tallyBillRecorded, tallyBillUnrecorded, tallyLinksFor, tallyReachNow, unfinishedSends, type TallyBillLine, type TallyBillMade } from "@/lib/services/tally-bill-service";
import { handDateRefusal, handNumberRefusal, handWhileOnlineRefusal, openingTab, readHandReason, spellTypedNumber } from "@/lib/tally/manual-bill";
import { probeTallyHosts } from "@/lib/services/tally-sync-service";
import { canFor } from "@/lib/access-control";
import { ADMIN } from "@/lib/admin-routes";
import { billPrefix } from "@/lib/tally/sales-voucher";
import { resolvePriceList, type CustomerGeo, type Resolution } from "@/lib/engines/price-resolution";
import { discountTermSentence } from "@/lib/price-list-labels";
import { weightFor } from "@/lib/catalogue";
import { getConfig } from "@/lib/config/store";
import { lineAuthority } from "@/lib/engines/order-price-authority";
import type { DiscountLevel } from "@/lib/engines/price-math";
import { stamp } from "@/lib/format";
import { activeScopesAndLists, chainedRate, geographyOf, resolveOptions, rowsForLists } from "@/lib/services/price-list-service";
import type { ErpContext } from "../access";
import { listedTransporterName, transporterChoices } from "../transporter-rename";
import { freightWord, isMahekVehicle, MAHEK_VEHICLE, CLOSED, PORTER, isPorter, needsSignedCopy } from "../engines/logistics";
import { erpAudit, erpId, int, num, paise, rupeesField, stampLine, text, visibleCols, withoutHidden, type ScreenModule } from "../server";
import type { ActionSpec, BulkSpec, CellValue, FieldSpec, FormSpec, ListRow, StatSpec } from "../ui";
import { fd, fillOf, inr, nf, withFills } from "../ui";
import {
  addDaysIso,
  allocationState,
  allocationTarget,
  billFigures,
  boxQuantity,
  daysBetween,
  labelCount,
  costedRate,
  lotCosting,
  margin,
  freightRecoveredPaise,
  monthId,
  orderType,
  readyStockCheck,
  standingInstructions,
  targetReached,
  type Allocation,
  type OrderType,
} from "../engines/sales";
import { fgLevelAvailable, fgLots, fgRates, lockLot, packBatchCosting, packLots } from "../stock";
import { erpOrdersLive, orderNosOf, syncBookOrders } from "../book";
import { erpLink } from "../registry";
import { pageMap, readOnceKeyed } from "../read-memo";
import { later, withLater } from "../lazy-row";
import { REGISTER_DEFAULT, monthWindow } from "../period";
import { type LoadScope, tooWide, unscoped, windowWhere } from "../window";
import { issuedCreditNotes } from "./complaints";
import { type Col, godownField, godownIdByName, godownOptions, has, inTx, refuse, today } from "./common";
import { markDispatched, scanGateFor, scannedOnAllocation } from "../dispatch";
import { dropLineStickers, releaseSticker } from "../dispatch-stickers";
import { unitEvent } from "../units";
import { erpDispatchHref, erpLabelsHref, erpTraceHref, orderTraceCode } from "../trace-links";
import { notifyEvent } from "@/lib/notify-event";
import type { EventKey, SlotOf } from "@/lib/notification-events";
import {
  billingOf,
  dispatchOf,
  invoiceChanges,
  invoiceKey,
  invoiceShareRefusal,
  logisticsOf,
  ORDER_SOURCES,
  TAKEN_SOURCES,
  orderBillBlockers,
  orderStatusOf,
  productionOf,
  type InvoiceHolder,
  type InvoiceSnapshot,
} from "../engines/order-flow";
import { assignTripsAtDispatch } from "../trips";
import { freightSharesFor, type LineFreight } from "../freight-bills";
import { freightBillNo } from "../engines/freight-bill";
import { bindInvoiceFile, closeHold, holdSentences, invoiceFileFor, invoiceFilesFor, openHolds, recordHold, sendWords, syncOrderTracking, tellHold, type OpenHold } from "../order-tracking";
import { reasonByLabel } from "../engines/order-tracking";
import { loadCustomers, partyStatus, type CustomerRow } from "./masters";
import { idOfLabel, PARTY_FIELDS, sharedPartyLabels } from "../party-labels";
import { gateRefusal, lineCleared } from "../engines/order-hub";
import { THIRD_PARTY_NOT_BILLED } from "@/lib/services/third-party-activity";
import { approvalLinesRefusal, createIntake, describeDuplicate, DuplicateFoundError, editIntake, type Intake, type IntakeLine } from "../order-hub";
import { confirmImpact } from "@/lib/impact/registry";
import { impactBatchKey } from "@/lib/impact/batch-key";
import { readConfirmation } from "@/lib/impact/types";
import { roundedTotal } from "@/lib/bill-round";
import { cancelledNumberRefusal } from "@/lib/services/cancelled-invoices";
import { billSummary } from "@/lib/erp/bill-summary";
import { isOpenRequest, lockedByRequest, waitedMinutes, waitedText } from "../engines/bill-request";

/* ---------------------------------------------------------------------------
 * Sales orders (spec §11): the taken-order line, its lot allocations, the
 * label export and order details, where a line is billed and dispatched.
 *
 * Everything a detail line shows is read LIVE from its order line, as the
 * source reads it; the detail row holds only what dispatch adds. A lot
 * allocation takes stock the moment it is written, under the lot's lock, and
 * deleting it gives the stock back.
 * ------------------------------------------------------------------------- */

export const ORDER_STATUSES = ["Under Process", "Ready", "Hold From Office", "Cancel"];

/** Where a line stands against the day it is planned to leave: said from the date, never typed. */
export type Due = "today" | "tomorrow" | "late" | null;

export function dueOf(dispatchOn: string | null, dispatched: boolean, status: string, now: string): Due {
  if (!dispatchOn || dispatched || status === "Cancel") return null;
  if (dispatchOn < now) return "late";
  if (dispatchOn === now) return "today";
  return dispatchOn === addDaysIso(now, 1) ? "tomorrow" : null;
}

const DUE_WORD: Record<NonNullable<Due>, string> = { today: "Dispatch today", tomorrow: "Dispatch tomorrow", late: "Dispatch late" };

/* ============================================================ the lines */

export type Sku = {
  id: string;
  name: string;
  fgId: string | null;
  cpb: number;
  litresPerCan: number;
  /** One box's weight on a boxed SKU, one can's on a loose one or a drum — `weightBasis` says which. */
  weightGrams: number | null;
  weightBasis: "box" | "can";
  boxType: string | null;
  empty: number;
  /** Retired in the catalogue. One awaiting its legacy ID is NOT retired and stays orderable here. */
  retired?: boolean;
};

/* The catalogue and the price book are the same for every line on a page and are asked for by each sales reading; read once per page. */
export function skuCatalogue(): Promise<Map<string, Sku>> {
  return readOnceKeyed("erp.skuCatalogue", readSkuCatalogue);
}

async function readSkuCatalogue(): Promise<Map<string, Sku>> {
  const rows = (await db.execute(sql`
    select p.id, p.name, p.finished_good_id as "fgId", p.cans_per_box as cpb,
           coalesce(p.millilitres_per_can, fg.millilitres)::float8 / 1000 as "litresPerCan",
           p.weight_grams::float8 as "weightGrams", p.weight_basis::text as "weightBasis", (not p.active and p.status = 'ok') as retired, pk.box_type as "boxType", coalesce(pk.empty_boxes_required, 0) as empty
      from products p
      left join finished_goods fg on fg.id = p.finished_good_id
      left join erp_product_packing pk on pk.product_id = p.id
  `)) as unknown as Sku[];
  return new Map(rows.map((r) => [r.id, { ...r, cpb: Number(r.cpb), litresPerCan: Number(r.litresPerCan ?? 0), weightGrams: r.weightGrams == null ? null : Number(r.weightGrams), empty: Number(r.empty) }]));
}

/** A boxed SKU sells from packing stock in boxes; a loose one from FG stock in cans. */
const isBoxed = (s: Sku) => s.empty > 0;

/**
 * WHAT A LINE WEIGHS, not what one of its SKU weighs. The catalogue stores a
 * box's weight on a boxed SKU and a can's on a loose one or a drum, and the
 * order screens printed that figure bare — so 64 one-litre cans in two boxes
 * of 32 read as 29 kg, the weight of one box. `weightFor` is the catalogue's
 * one rule for turning the stored figure into a quantity's: the box weight ×
 * the boxes (a part box still travels, so it rounds up), or the can weight ×
 * the order quantity where there is no box. The printed dispatch label keeps
 * the stored figure: a label goes on one box.
 */
function lineWeightKg(qtyCans: number, sku: Sku): number | null {
  const grams = weightFor(qtyCans, { cansPerBox: sku.cpb, millilitresPerCan: null, weightGrams: sku.weightGrams, weightBasis: sku.weightBasis });
  return grams == null ? null : Math.round(grams) / 1000;
}

/**
 * The price-list rate for a party and an SKU (spec §11.2), off the list THE
 * ACCOUNTS APP APPLIES to that party — `resolvePriceList`, the
 * rule its price-list screens and its variance report already price by: a
 * list named for the customer, then their salesman, beat, area, city,
 * district, state, customer type, everybody, narrowest wins. Then the SKU's
 * row off the CRM's own chain (`chainedRate` in the price-list service): the
 * first list that names the party AND has a row for the SKU, so a party on a
 * one-rate "agreed prices" list keeps every other SKU's rate from the list
 * beneath it. A dash ("not for sale on this list") is the list saying so about
 * that SKU and does not fall through. With a quantity the slab it falls in is
 * the rate. The rate is the list's ex-GST rate, because order details adds GST
 * on top (decision recorded in the phase 4 PR).
 *
 * THERE IS NO SIBLING-PACK FALLBACK any more. It used to borrow a rate from
 * "another SKU of the same FG product", chosen by whichever row the database
 * returned first — a 1 L can priced at the 20 L rate on one read and the 5 L
 * on the next, and a rate the CRM never quoted. An SKU no list prices has no
 * list rate, and the form says so.
 *
 * A list's discounts are SAID, never applied. Every kind a list can carry is
 * conditional — advance payment, prompt payment, a quantity, "other" — and the
 * old reading took a term with no threshold to be flat, which on prod is MP &
 * CG's 3% for advance payment: given to every order of theirs the day their
 * list started resolving. The form prints the terms; the person types the
 * discount the party has earned.
 *
 * It used to match the party's price TAG against a list's NAME. The tags are
 * the sheet's ("Pan Maharashtra", "WESTERN LINE") and the names are Accounts'
 * ("Western line Paid — 1 Aug 2026"), so on prod not one of 446 parties
 * matched and every rate was typed, while Accounts resolved a list for 206.
 *
 * The FORM fills as of today, with no quantity, because a fill is keyed on
 * the party and the SKU alone. The SAVE prices as of the ORDER'S OWN DATE and
 * its cans: a back-dated order across a revision takes the rate in force on
 * its date, not today's. Where the rate on the line is still the figure the
 * form filled in, it is the list's figure and is re-read for the date and the
 * quantity; a rate somebody typed over it stands.
 */
type AppliedList = { id: string; name: string; /** Its discount terms, in the Accounts app's words: "3% off for advance payment". */ terms: string[] };

type PriceBook = {
  /** The list in force for this party on the day (today where none is given), or null where none applies. */
  listOf: (customerId: string, day?: string) => AppliedList | null;
  /** The SKU's rate for the party on the day, at the quantity where one is given. */
  rateOf: (customerId: string, sku: Sku | undefined, day?: string, cans?: number | null) => number | null;
};

async function priceBook(customerIds: Iterable<string>): Promise<PriceBook> {
  const [book, geo] = await Promise.all([readOnceKeyed("erp.priceBook", readPriceBook), partyGeography([...new Set(customerIds)])]);
  const resolved = new Map<string, Resolution | null>();
  const resolutionOf = (customerId: string, day: string) => {
    const key = `${customerId}|${day}`;
    if (!resolved.has(key)) {
      const g = geo.get(customerId);
      resolved.set(key, g ? resolvePriceList(g, book.scopes, book.lists, day, book.opts) : null);
    }
    return resolved.get(key)!;
  };
  return {
    listOf(customerId, day = today()) {
      const r = resolutionOf(customerId, day);
      return r ? { id: r.listId, name: r.listName, terms: book.terms.get(r.listId) ?? [] } : null;
    },
    rateOf(customerId, sku, day = today(), cans) {
      if (!sku) return null;
      const picked = chainedRate(resolutionOf(customerId, day), book.rows, sku.id, cans);
      return picked?.row?.rateExGstPaise ?? null;
    },
  };
}

/** Every list that can price, its scopes, rows and discount terms: the half of the book that does not depend on the party. */
async function readPriceBook() {
  const [{ scopes, lists }, opts, terms] = await Promise.all([
    activeScopesAndLists(),
    resolveOptions(),
    db
      .select({ list: priceListDiscountTerms.priceListId, kind: priceListDiscountTerms.kind, percentBp: priceListDiscountTerms.percentBp, thresholdLitres: priceListDiscountTerms.thresholdLitres, thresholdPaise: priceListDiscountTerms.thresholdPaise })
      .from(priceListDiscountTerms)
      .innerJoin(priceLists, eq(priceLists.id, priceListDiscountTerms.priceListId))
      .where(inArray(priceLists.status, ["published", "superseded"]))
      .orderBy(asc(priceListDiscountTerms.percentBp), asc(priceListDiscountTerms.id)),
  ]);
  /* The SAME rows the CRM prices from, slabs and dashes included. */
  const rows = await rowsForLists(lists.map((l) => l.id), null);
  const said = new Map<string, string[]>();
  for (const t of terms) said.set(t.list, [...(said.get(t.list) ?? []), discountTermSentence({ ...t, kind: t.kind as PriceDiscountKind, thresholdPaise: t.thresholdPaise == null ? null : Number(t.thresholdPaise) })]);
  return { scopes, lists, opts, terms: said, rows };
}

/** Where these parties are, for the price-list resolver — read by id, and within a page never one read twice. */
async function partyGeography(ids: string[]): Promise<Map<string, CustomerGeo>> {
  const known = pageMap<Promise<CustomerGeo | undefined>>("erp.partyGeography");
  if (!known) return geographyOf(ids);
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length) {
    const got = geographyOf(missing);
    for (const id of missing) known.set(id, got.then((m) => m.get(id)));
    got.catch(() => missing.forEach((id) => known.delete(id)));
  }
  const found = await Promise.all(ids.map((id) => known.get(id)));
  const out = new Map<string, CustomerGeo>();
  ids.forEach((id, i) => {
    const g = found[i];
    if (g) out.set(id, g);
  });
  return out;
}

export type OrderLine = {
  o: typeof erpOrders.$inferSelect;
  godown: string;
  billing: CustomerRow;
  delivery: CustomerRow;
  sku: Sku;
  type: OrderType;
  boxed: boolean;
  boxes: number;
  boxesValid: boolean;
  /** What the line weighs, in kg: a box's weight × its boxes, or a can's × its cans (`weightFor`). */
  weightKg: number | null;
  labels: number;
  allocated: number;
  allocations: number;
  allocation: Allocation;
  inDetails: boolean;
  /** Some line of the same order is in order details. */
  orderDetailed: boolean;
  /** Dispatch-verified: the goods have left. */
  dispatched: boolean;
  /** The independent invoice check on the billed line: Pending | Approved | Rejected, or null before billing. */
  invoiceCheck: string | null;
  invoiceCheckedById: string | null;
  invoiceCheckedAt: Date | null;
  invoiceCheckNote: string | null;
  /** Who billed the line — the person the invoice checker must not be. */
  billedById: string | null;
  /** The order's LATEST bill request (`erp_bill_requests`), whatever its status, or null where none was ever made. */
  billRequest: BillRequestRef | null;
  gstBp: number | null;
  vehicleNo: string | null;
  /** The bill's transport record, once the line has left. */
  transport: { stage: string | null; hasLr: boolean; issue: string | null } | null;
  due: Due;
  si: string;
  by: string | null;
};

export type BillRequestRef = {
  id: string;
  status: string;
  note: string | null;
  reason: string | null;
  requestedById: string | null;
  requestedBy: string | null;
  requestedAt: Date;
  startedBy: string | null;
  startedAt: Date | null;
  decidedBy: string | null;
  decidedAt: Date | null;
};

/**
 * WHICH ORDER LINES TO READ — said in SQL, never filtered out of the whole
 * book in memory. The book is every line Mahek has ever sold (22,154 on the
 * day it was imported) and grows every day; reading it whole to draw one page,
 * three times a request for the badges, is what took the server past its heap.
 *
 *  - `openWork`: still being worked — not cancelled, and not both billed and
 *    dispatch-verified. Every working list, badge and dashboard tile is a
 *    subset of it, and it is as large as the godown's backlog, not the history.
 *  - `window`: a register's period (`window.ts`), on the order date or on the
 *    dispatch date. The record a link opens and the ids a tile names widen it.
 *  - `ids` / `orderNos`: exactly these, for an action, a form or one order's labels.
 *
 * Filters given together all apply. No filter at all is refused: there is no
 * caller that needs the whole book, and a default that read it would be the
 * one somebody forgets.
 */
export type LineFilter = {
  openWork?: boolean;
  window?: { scope: LoadScope; on: "order" | "dispatch" };
  ids?: string[];
  orderNos?: number[];
  /** Only lines that have reached order details (billed). */
  billed?: boolean;
  /** Only lines that are NOT open work — cancelled, or billed and dispatch-verified. `openWork`'s exact complement: the two together are every line. */
  closedWork?: boolean;
};

/** Order lines with what the screens derive from them — the one reading every sales list shares. */
export async function orderLines(f: LineFilter): Promise<OrderLine[]> {
  return readOnceKeyed(`orderLines:${JSON.stringify(f)}`, () => readLines(f));
}

const openWorkSql = () =>
  sql`${erpOrders.status} <> 'Cancel' and not (${erpOrders.entryStatus} = 'Done' and ${erpOrderDetails.verification} is not distinct from 'Verified')`;

function lineWhere(f: LineFilter) {
  const where = [];
  if (f.ids) where.push(f.ids.length ? sql`${erpOrders.id} in ${f.ids}` : sql`false`);
  if (f.orderNos) where.push(f.orderNos.length ? sql`${erpOrders.orderNo} in ${f.orderNos}` : sql`false`);
  if (f.billed) where.push(sql`${erpOrderDetails.orderId} is not null`);
  if (f.openWork) where.push(openWorkSql());
  /* `is not true`, so a line the open-work test answers NULL about is still read by one of the two. */
  if (f.closedWork) {
    /* The closed lines are the whole history: only ever asked of named orders or lines. */
    if (!f.ids && !f.orderNos && !f.window) throw new Error("closedWork is the history: name the orders, the lines or a window.");
    where.push(sql`(${openWorkSql()}) is not true`);
  }
  if (f.window) where.push(windowWhere(f.window.on === "dispatch" ? sql`${erpOrderDetails.dispatchDate}` : sql`${erpOrders.orderDate}`, sql`${erpOrders.id}`, f.window.scope));
  if (!where.length) throw new Error("orderLines needs a filter: openWork, a window, ids or orderNos.");
  return sql.join(where, sql` and `);
}

/** How many lines a filter holds — one count, so a register can refuse a period too long to build. */
export async function countLines(f: LineFilter): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(erpOrders)
    .leftJoin(erpOrderDetails, eq(erpOrderDetails.orderId, erpOrders.id))
    .where(lineWhere(f));
  return Number(r?.n ?? 0);
}

async function readLines(f: LineFilter): Promise<OrderLine[]> {
  const rows = await db
    .select({
      o: erpOrders,
      godown: erpGodowns.name,
      by: users.name,
      verification: erpOrderDetails.verification,
      detailRow: sql<boolean>`${erpOrderDetails.orderId} is not null`,
      invoiceCheck: erpOrderDetails.invoiceCheck,
      invoiceCheckedById: erpOrderDetails.invoiceCheckedById,
      invoiceCheckedAt: erpOrderDetails.invoiceCheckedAt,
      invoiceCheckNote: erpOrderDetails.invoiceCheckNote,
      billedById: erpOrderDetails.createdById,
      gstBp: erpOrderDetails.gstBp,
      vehicleNo: erpOrderDetails.vehicleNo,
      /* The bill's transport record, for the logistics word — one row by primary key. */
      transport: sql<{ stage: string | null; hasLr: boolean; issue: string | null } | null>`(select json_build_object('stage', t.material_stage, 'hasLr', (t.lr_id is not null or coalesce(t.lr_no, '') <> ''), 'issue', t.issue) from erp_transports t where t.id = "erp_order_details"."transport_id")`,
      /* The order's latest bill request — one probe of erp_bill_requests_order_idx. */
      billRequest: sql<Record<string, string | null> | null>`(select json_build_object('id', r.id, 'status', r.status, 'note', r.note, 'reason', r.reason, 'requestedById', r.requested_by_id, 'requestedBy', ru.name, 'requestedAt', r.requested_at, 'startedBy', su.name, 'startedAt', r.started_at, 'decidedBy', du.name, 'decidedAt', r.decided_at) from erp_bill_requests r left join users ru on ru.id = r.requested_by_id left join users su on su.id = r.started_by_id left join users du on du.id = r.decided_by_id where r.order_no = "erp_orders"."order_no" order by r.requested_at desc limit 1)`,
      /* What is allocated to the line and in how many batch codes: one probe of the order index, not two. */
      alloc: sql<[number, number]>`(select json_build_array(coalesce(sum(b.quantity), 0)::float8, count(*)) from erp_batch_codes b where b.order_id = "erp_orders"."id")`,
    })
    .from(erpOrders)
    .innerJoin(erpGodowns, eq(erpGodowns.id, erpOrders.godownId))
    .leftJoin(users, eq(users.id, erpOrders.createdById))
    .leftJoin(erpOrderDetails, eq(erpOrderDetails.orderId, erpOrders.id))
    .where(lineWhere(f))
    .orderBy(desc(erpOrders.orderNo), desc(erpOrders.orderDate), asc(erpOrders.createdAt));
  if (!rows.length) return [];
  const [parties, skus, detailed] = await Promise.all([
    customersById([...new Set(rows.flatMap((r) => [r.o.billingCustomerId, r.o.deliveryCustomerId]))]),
    skuCatalogue(),
    ordersWithADetail([...new Set(rows.map((r) => r.o.orderNo))]),
  ]);
  const now = today();
  const out: OrderLine[] = [];
  for (const r of rows) {
    const account = parties.get(r.o.billingCustomerId);
    const receiver = parties.get(r.o.deliveryCustomerId) ?? account;
    const sku = skus.get(r.o.skuId);
    if (!account || !receiver || !sku) continue;
    /* The order's own freight and delivery stand over the customer's, for everything read off this line. */
    const billing = { ...account, freightTerm: r.o.freightTerm ?? account.freightTerm };
    const delivery = { ...receiver, freightTerm: r.o.freightTerm ?? receiver.freightTerm, deliveryType: r.o.deliveryType ?? receiver.deliveryType };
    const type = orderType(sku.boxType);
    const boxed = isBoxed(sku);
    const { boxes, valid } = boxQuantity(r.o.qtyCans, sku.cpb, !boxed);
    const allocated = Number(r.alloc?.[0] ?? 0);
    const verified = r.verification === "Verified";
    out.push({
      o: r.o,
      godown: r.godown,
      billing,
      delivery,
      sku,
      type,
      boxed,
      boxes,
      boxesValid: valid,
      weightKg: lineWeightKg(r.o.qtyCans, sku),
      labels: labelCount(type, boxes, r.o.qtyCans),
      allocated,
      allocations: Number(r.alloc?.[1] ?? 0),
      allocation: allocationState(allocationTarget(boxed, boxes, r.o.qtyCans), allocated),
      inDetails: !!r.detailRow,
      orderDetailed: detailed.has(r.o.orderNo),
      dispatched: verified,
      invoiceCheck: r.detailRow ? (r.invoiceCheck ?? "Pending") : null,
      invoiceCheckedById: r.invoiceCheckedById ?? null,
      invoiceCheckedAt: r.invoiceCheckedAt ? new Date(r.invoiceCheckedAt) : null,
      invoiceCheckNote: r.invoiceCheckNote ?? null,
      billedById: r.billedById ?? null,
      billRequest: billRequestRef(r.billRequest),
      gstBp: r.gstBp == null ? null : Number(r.gstBp),
      vehicleNo: r.vehicleNo ?? null,
      transport: r.transport ? { stage: r.transport.stage ?? null, hasLr: !!r.transport.hasLr, issue: r.transport.issue ?? null } : null,
      due: dueOf(r.o.dispatchOn, verified, r.o.status, now),
      si: standingInstructions({ instructions: delivery.p?.standingInstructions ?? null, deliveryType: delivery.deliveryType, paymentType: delivery.freightTerm, weightType: delivery.p?.weightType ?? null }),
      by: r.by,
    });
  }
  return out;
}

function billRequestRef(j: Record<string, string | null> | null): BillRequestRef | null {
  if (!j?.id) return null;
  const at = (v: string | null | undefined) => (v ? new Date(v) : null);
  return {
    id: j.id,
    status: j.status ?? "requested",
    note: j.note ?? null,
    reason: j.reason ?? null,
    requestedById: j.requestedById ?? null,
    requestedBy: j.requestedBy ?? null,
    requestedAt: at(j.requestedAt) ?? new Date(0),
    startedBy: j.startedBy ?? null,
    startedAt: at(j.startedAt),
    decidedBy: j.decidedBy ?? null,
    decidedAt: at(j.decidedAt),
  };
}

/**
 * Which of these orders have ANY line in order details — the Pending list's
 * rule, asked of the order rather than the line because its other lines may be
 * outside the read. It was an EXISTS on every line read, which Postgres
 * answered by joining the whole order book to the whole of order details on
 * every read of the open book; asked of the read's own order numbers it is an
 * index lookup on erp_orders_no_idx.
 */
async function ordersWithADetail(orderNos: number[]): Promise<Set<number>> {
  const out = new Set<number>();
  for (let i = 0; i < orderNos.length; i += 5000) {
    const rows = (await db.execute(sql`
      select distinct o.order_no as n from erp_orders o join erp_order_details d on d.order_id = o.id
       where o.order_no in ${orderNos.slice(i, i + 5000)}`)) as unknown as { n: number }[];
    for (const r of rows) out.add(Number(r.n));
  }
  return out;
}

/** The customers these lines name — never the whole customer book, and within a page never one read twice. */
async function customersById(ids: string[]): Promise<Map<string, CustomerRow>> {
  const known = pageMap<Promise<CustomerRow | undefined>>("erp.customersById");
  if (!known) return readCustomersById(ids);
  const missing = [...new Set(ids)].filter((id) => !known.has(id));
  if (missing.length) {
    const got = readCustomersById(missing);
    for (const id of missing) known.set(id, got.then((m) => m.get(id)));
    got.catch(() => missing.forEach((id) => known.delete(id)));
  }
  const found = await Promise.all(ids.map((id) => known.get(id)));
  const out = new Map<string, CustomerRow>();
  ids.forEach((id, i) => {
    const c = found[i];
    if (c) out.set(id, c);
  });
  return out;
}

async function readCustomersById(ids: string[]): Promise<Map<string, CustomerRow>> {
  const out = new Map<string, CustomerRow>();
  for (let i = 0; i < ids.length; i += 1000) for (const c of await loadCustomers(inArray(customers.id, ids.slice(i, i + 1000)), { any: true })) out.set(c.id, c);
  return out;
}

/** The orders some of these lines belong to that have a billed line — the Pending list's rule, read off the lines. */
export function detailedOrdersOf(lines: OrderLine[]): Set<number> {
  return new Set(lines.filter((l) => l.orderDetailed).map((l) => l.o.orderNo));
}

/**
 * Why an ORDER cannot be billed yet, in the order the office has to fix them,
 * read off every line of it (`orderBillBlockers`). One order is one complete
 * bill (PRD rule 1): the order is billed whole, once the back office has
 * verified it and every line not cancelled is Ready. A line that will go later
 * is moved to a new, linked order instead of holding the bill (rule 2).
 *
 * Mahek Plus asked for "Done" and then "Add To Order Details" for one fact;
 * billing is one step, and it records the Tally invoice number as it happens.
 */
export function billBlockersFor(order: OrderLine[]): string[] {
  const gates = [...new Set(order.filter((l) => l.o.status !== "Cancel").map((l) => gateRefusal(l.o)).filter((x): x is string => !!x))].map((x) => x.charAt(0).toLowerCase() + x.slice(1));
  return [...gates, ...orderBillBlockers(
    order.map((l) => ({
      id: l.o.id,
      label: l.sku.name,
      status: l.o.status,
      orderCheck: l.o.orderCheck,
      partyPending: l.o.partyStatus === "Pending",
      ratePaise: l.o.ratePaise,
      billed: l.inDetails,
    })),
  )];
}

/** The PRD's separate status words for one line (rule 4): each its own domain, none overwriting another. */
export function lineDomains(l: OrderLine, toScan: string | null = null) {
  const facts = { status: l.o.status, orderCheck: l.o.orderCheck, billed: l.inDetails, invoiceCheck: l.invoiceCheck, toScan, dispatched: l.dispatched, transport: l.transport, request: l.billRequest?.status ?? null };
  return { order: orderStatusOf(facts), production: productionOf(l.o.status), billing: billingOf(facts), dispatch: dispatchOf(facts), logistics: logisticsOf(facts) };
}

function lineFlags(l: OrderLine): string[] {
  const f: string[] = [];
  if (l.o.status !== "Cancel" && !l.inDetails) {
    if (l.o.orderCheck === "Correction") f.push("orderCorrection");
    else if (l.o.orderCheck !== "Verified") f.push("orderToVerify");
  }
  if (l.o.status === "Under Process") f.push("underProcess");
  if (l.o.status === "Under Process" && l.o.productionCheck === "Cleared" && l.o.productionMode === "scheduled") f.push("mrpScheduled");
  if (l.o.status === "Ready" && l.o.entryStatus !== "Done") f.push(l.allocation === "Done" ? "readyAlloc" : "readyShort");
  if (!l.inDetails && l.o.ratePaise == null) f.push("billMissing");
  if (!l.inDetails && l.o.status !== "Cancel" && isOpenRequest(l.billRequest?.status)) f.push(l.billRequest!.status === "in_progress" ? "billInTally" : "billRequested");
  if (!l.inDetails && l.o.status !== "Cancel" && l.billRequest?.status === "sent_back") f.push("billSentBack");
  if (l.o.partyStatus === "Pending") f.push("pendingParty");
  if (l.inDetails && !l.dispatched) f.push(l.invoiceCheck === "Approved" ? "invoiceApproved" : l.invoiceCheck === "Rejected" ? "invoiceRejected" : "invoiceToCheck");
  if (l.o.linkedFromOrderNo) f.push("linkedOrder");
  if (l.due) f.push(l.due === "today" ? "dueToday" : l.due === "tomorrow" ? "dueTomorrow" : "late");
  return f;
}

/* ===================================================== the order's checks */

type Tx0 = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** What the invoice checker is shown, and what a later change is measured against. */
export function invoiceSnapshot(order: OrderLine[]): InvoiceSnapshot {
  const billed = order.filter((l) => l.inDetails && l.o.status !== "Cancel");
  const first = billed[0] ?? order[0];
  return {
    invoiceNo: first?.o.tallyBillNo ?? null,
    invoiceDate: first?.o.invoiceDate ?? null,
    lines: billed.map((l) => ({ id: l.o.id, skuId: l.o.skuId, qtyCans: l.o.qtyCans, ratePaise: l.o.ratePaise, discountBp: l.o.discountBp, gstBp: l.gstBp, transportCostPaise: l.o.transportCostPaise })),
  };
}

/** A line of the order's check history (`erp_order_reviews`), appended and never edited. */
export async function addReview(
  tx: Tx0 | typeof db,
  ctx: ErpContext,
  orderNo: number,
  kind: "order" | "invoice",
  result: "submitted" | "verified" | "correction" | "approved" | "rejected" | "reset",
  note: string | null,
  snapshot: Record<string, unknown> = {},
) {
  await tx.insert(erpOrderReviews).values({ id: erpId("orv"), orderNo, kind, result, note, snapshot, byId: ctx.user.id });
}

export type OrderReview = { orderNo: number; kind: string; result: string; note: string | null; by: string | null; at: Date };

/** The check history of these orders, newest first. */
export async function reviewsFor(orderNos: number[]): Promise<Map<number, OrderReview[]>> {
  const out = new Map<number, OrderReview[]>();
  if (!orderNos.length) return out;
  const rows = await db
    .select({ orderNo: erpOrderReviews.orderNo, kind: erpOrderReviews.kind, result: erpOrderReviews.result, note: erpOrderReviews.note, by: users.name, at: erpOrderReviews.at })
    .from(erpOrderReviews)
    .leftJoin(users, eq(users.id, erpOrderReviews.byId))
    .where(inArray(erpOrderReviews.orderNo, [...new Set(orderNos)]))
    .orderBy(desc(erpOrderReviews.at));
  for (const r of rows) out.set(r.orderNo, [...(out.get(r.orderNo) ?? []), r]);
  return out;
}

const REVIEW_WORD: Record<string, string> = {
  submitted: "sent to check",
  verified: "verified",
  correction: "sent back for correction",
  approved: "approved",
  rejected: "rejected",
  reset: "back to check",
};

/** "Invoice approved by Pooja · 26 Oct, 14:05 — rate corrected" — one history line. */
export function reviewLine(r: OrderReview): string {
  const when = stamp(r.at);
  return `${r.kind === "order" ? "Order" : "Invoice"} ${REVIEW_WORD[r.result] ?? r.result}${r.by ? ` by ${r.by}` : ""} · ${when}${r.note ? ` — ${r.note}` : ""}`;
}

/** The people who hold a power by grant — who is told when work for that power arrives. Administrators read their lists. */
async function holdersOf(power: string): Promise<string[]> {
  const rows = (await db.execute(sql`select p.user_id as id from erp_user_powers p join users u on u.id = p.user_id where p.power = ${power} and u.active`)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

/** One event, the record's people in one slot; who is told beyond them is the Admin Console's. */
async function tell<K extends EventKey>(
  key: K,
  slot: SlotOf<K>,
  userIds: (string | null | undefined)[],
  title: string,
  body: string,
  href: string,
  kind: "info" | "warn" = "info",
) {
  const ids = [...new Set(userIds.filter((x): x is string => !!x))];
  await notifyEvent(key, { message: { title, body, href, kind }, to: { [slot]: ids } as never }).catch(() => undefined);
}

/**
 * A MATERIAL CHANGE TO AN UNBILLED ORDER GOES BACK TO THE BACK OFFICE. Once
 * verified, a changed quantity, delivery party, rate, discount or an added line
 * is not what was verified, so the order is Pending again and the history says
 * why. A billed order is the invoice checker's to look at instead.
 */
async function reopenOrderCheck(ctx: ErpContext, orderNo: number, why: string) {
  const order = (await orderLines({ orderNos: [orderNo] })).filter((l) => l.o.status !== "Cancel");
  if (!order.length || order.some((l) => l.inDetails)) return;
  const was = order[0].o.orderCheck;
  if (was === "Pending") return;
  await db.transaction(async (tx) => {
    await tx.update(erpOrders).set({ orderCheck: "Pending", updatedAt: new Date(), updatedById: ctx.user.id }).where(and(eq(erpOrders.orderNo, orderNo), sql`${erpOrders.status} <> 'Cancel'`));
    await addReview(tx, ctx, orderNo, "order", was === "Correction" ? "submitted" : "reset", why);
  });
}

/**
 * ANY CHANGE TO AN INVOICE'S FIGURES AFTER IT WAS CHECKED SENDS IT BACK
 * (PRD step 6). `before` is the snapshot taken before the write; nothing is
 * reset where the figures did not move. A rejected invoice that is corrected
 * goes back to the checker the same way.
 */
export async function reopenInvoiceCheck(ctx: ErpContext, orderNo: number, before: InvoiceSnapshot) {
  const order = await orderLines({ orderNos: [orderNo] });
  const billed = order.filter((l) => l.inDetails && !l.dispatched);
  if (!billed.length) return;
  const was = billed[0].invoiceCheck;
  if (was === "Pending") return;
  const changed = invoiceChanges(before, invoiceSnapshot(order));
  if (!changed.length) return;
  await db.transaction(async (tx) => {
    await tx
      .update(erpOrderDetails)
      .set({ invoiceCheck: "Pending", invoiceCheckedById: null, invoiceCheckedAt: null, updatedAt: new Date(), updatedById: ctx.user.id })
      .where(inArray(erpOrderDetails.orderId, billed.map((l) => l.o.id)));
    await addReview(tx, ctx, orderNo, "invoice", was === "Rejected" ? "submitted" : "reset", `Changed: ${changed.join(", ")}`, invoiceSnapshot(order) as unknown as Record<string, unknown>);
  });
  await tell("erp.invoice.check_again", "checkers", await holdersOf("checkInvoices"), `Invoice to check again · order ${orderNo}`, `${billed[0].billing.name}: ${changed.join(", ")}.`, erpLink("invoiceCheck", {}));
}

/* ============================================================== forms */

/**
 * ACCOUNTS SAID THE CUSTOMER DECIDES how these goods travel, so no order may
 * assume it: "Delivered by" opens empty and has to be chosen.
 */
function customerDecides(p: CustomerRow): boolean {
  return deliveredByOf(p.deliveredBy, p.p?.transporter) === "customer_decides";
}

/** "Delivered by" as an order already written opens: its own transporter answers it, else the party may have to. */
function deliveredByInit(transporter: string | null | undefined, party: CustomerRow): string {
  if (isMahekVehicle(transporter)) return MAHEK_VEHICLE;
  if (isPorter(transporter)) return PORTER;
  return !transporter?.trim() && customerDecides(party) ? "" : "Transporter";
}

function deliveryChoiceRefusal(h: Record<string, string>, party: CustomerRow) {
  if (!customerDecides(party) || (DELIVERED_BY as readonly string[]).includes((h.deliveredBy ?? "").trim())) return null;
  return fieldErr("deliveredBy", `${party.name} decides how the goods travel. Ask them, then pick Transporter, ${MAHEK_VEHICLE} or ${PORTER}.`);
}

const ASK_THE_CUSTOMER = "Decide by customer — ask them, then pick below";

export async function orderForm(ctx: ErpContext, fixed?: { orderNo: number; date: string; godown: string; billing: string; delivery: string; transporter: string; source: string }, keepSkuIds: string[] = []): Promise<FormSpec> {
  const [gds, parties, shops, skus, carriers] = await Promise.all([godownOptions(ctx, { lost: false }), loadCustomers(), thirdPartyShops(), skuCatalogue(), transporterChoices()]);
  const active = parties.filter((p) => partyStatus(p) !== "Deactive");
  const shared = await sharedPartyLabels();
  const keyOf = (p: CustomerRow) => shared.get(p.id) ?? p.name;
  const names = active.map(keyOf).sort((a, b) => a.localeCompare(b));
  const deliveryNames = withShops(names, shops.map(keyOf));
  const party: Record<string, { c: string; si: string; t: string }> = {};
  for (const p of [...shops, ...active])
    party[keyOf(p)] = {
      c: p.city ?? "",
      si: standingInstructions({ instructions: p.p?.standingInstructions ?? null, deliveryType: p.deliveryType, paymentType: p.freightTerm, weightType: p.p?.weightType ?? null }),
      t: p.p?.transporter ?? "",
    };
  /* THE PARTY'S USUAL TRANSPORTER, filled into the order as its default and
     changeable there; an order never writes it back to the party. A party
     whose own transporter is our vehicle opens on it. A saved name the list
     does not carry is still shown, and says so. */
  const offered = carriers.filter((c) => !needsSignedCopy(c));
  const listed = new Map(carriers.map((c) => [c.trim().toLowerCase(), c]));
  const ownDefault: Record<string, string> = {};
  const usual: Record<string, string> = {};
  const ask: Record<string, string> = {};
  for (const p of [...shops, ...active])
    if (customerDecides(p)) {
      ask[keyOf(p)] = ASK_THE_CUSTOMER;
      ownDefault[keyOf(p)] = "";
    }
  const notListed: Record<string, string> = {};
  const noteUnlisted = (name: string) => {
    if (name && !needsSignedCopy(name) && !listed.has(name.trim().toLowerCase())) notListed[name] = `${name} — Not on the list`;
  };
  for (const [name, v] of Object.entries(party)) {
    if (isMahekVehicle(v.t)) ownDefault[name] = MAHEK_VEHICLE;
    else if (isPorter(v.t)) ownDefault[name] = PORTER;
    else if (v.t.trim()) {
      usual[name] = listed.get(v.t.trim().toLowerCase()) ?? v.t;
      noteUnlisted(usual[name]);
    }
  }
  noteUnlisted(fixed?.transporter ?? "");
  const byReceiver = { by: ["delivery", "billing"], first: true };
  const skuList = [...skus.values()].sort((a, b) => a.name.localeCompare(b.name));
  const cpb: Record<string, number> = {};
  const loose: Record<string, boolean> = {};
  for (const s of skuList) {
    cpb[s.name] = s.cpb;
    loose[s.name] = !isBoxed(s);
  }
  const seeRate = ctx.powers.has("viewSalesRate");
  const seeAmounts = ctx.powers.has("viewSalesAmounts");
  const pricing = seeRate || seeAmounts ? await priceFills(active, skuList, keyOf) : null;
  /* The open TOs this one could repeat: the review page warns before Save, as the server does after it. */
  /* "Add to order" opens with its party chosen, so its price list is filled now rather than on a pick that never comes. */
  return withFills({
    screen: "orders",
    id: fixed ? "more" : "new",
    title: fixed ? `Add to order ${fixed.orderNo}` : "New order",
    sub: fixed
      ? "One line per SKU."
      : "Saves as a TO number. Accounts approve it, and that makes the order number. The rate fills in from the price list the Accounts app applies to the billing party; type it where the list has none.",
    submit: fixed ? "Save order" : "Save as TO",
    lineLabel: fixed ? "SKU" : "Line",
    ...(fixed
      ? {}
      : {
          review: {
            fields: ["source", "billing", "transporter"],
            lineCols: ["sku", "qty", ...(seeRate && pricing ? ["rate"] : [])],
            ...(seeRate && pricing ? { amount: { qty: "qty", rate: "rate", ...(seeAmounts ? { discount: "discount" } : {}) } } : {}),
            notice: "This saves as a TO number. It gets its order number once Accounts approve it, and you can change it until then.",
          },
        }),
    init: fixed
      ? { orderFixed: String(fixed.orderNo), date: fixed.date, godown: fixed.godown, billing: fixed.billing, delivery: fixed.delivery, transporter: needsSignedCopy(fixed.transporter) ? "" : fixed.transporter, deliveredBy: isMahekVehicle(fixed.transporter) ? MAHEK_VEHICLE : isPorter(fixed.transporter) ? PORTER : "Transporter", source: fixed.source }
      : { date: today(), godown: ctx.workingGodown?.name ?? "", deliveredBy: "Transporter" },
    data: { party, cpb, loose },
    ...(fixed ? {} : { confirmParty: PARTY_FIELDS }),
    header: ([
      { k: "orderNo", l: "Number", t: "derived", calc: "order.no" },
      { k: "date", l: "Date", t: "date", req: true, readOnly: !!fixed },
      { k: "source", l: "Order received by", t: "select", req: true, opts: [...ORDER_SOURCES], readOnly: !!fixed && !!fixed.source, hint: "WhatsApp, a phone call or a Sales Order." },
      godownField(gds, { readOnly: !!fixed }),
      { k: "billing", l: "Billing party", t: "select", req: true, opts: names, readOnly: !!fixed },
      { k: "delivery", l: "Delivery party", t: "select", opts: deliveryNames, hint: "Blank delivers to the billing party. Third-party shops are listed too.", readOnly: !!fixed },
      { k: "city", l: "City", t: "derived", calc: "order.city" },
      { k: "si", l: "Standing instructions", t: "derived", calc: "order.si" },
      { k: "deliveryAsk", l: "Customer's choice", t: "text", readOnly: true, untagged: true, wide: true, when: { k: "deliveryAsk", notEmpty: true }, fillBy: { ...byReceiver, map: ask, otherwise: "" } },
      {
        k: "deliveredBy",
        l: "Delivered by",
        t: "select",
        req: true,
        opts: [...DELIVERED_BY],
        hint: "A Mahek Vehicle carries no LR — the customer-signed copy closes the delivery.",
        fillBy: { ...byReceiver, map: ownDefault, otherwise: "Transporter" },
      },
      { k: "transporter", l: "Transporter", t: "select", opts: offered, optLabels: notListed, when: { k: "deliveredBy", eq: "Transporter" }, hint: "Starts as the delivery party's usual transporter. A change here is for this order only.", fillBy: { ...byReceiver, map: usual, otherwise: "" } },
      VEHICLE_FIELD,
      { k: "dispatchOn", l: "Dispatch on", t: "date", hint: "The day it should leave — the requested date, if the customer gave one. The lists say today, tomorrow or late from it." },
      ...(pricing ? ([{ k: "priceList", l: "Price list", t: "text", readOnly: true, untagged: true, fillBy: { by: ["billing"], map: pricing.list, otherwise: "" } }] as FieldSpec[]) : []),
      ...(pricing && seeAmounts
        ? ([{ k: "listTerms", l: "List discounts", t: "text", readOnly: true, untagged: true, wide: true, hint: "Each depends on how the party pays or how much it takes, so none is applied for you: type the discount on the line.", fillBy: { by: ["billing"], map: pricing.terms, otherwise: "" } }] as FieldSpec[])
        : []),
    ] as FieldSpec[]).map((f) => (fixed || f.sec ? f : { ...f, sec: "Party" })),
    line: [
      { k: "sku", l: "Description of goods", t: "select", req: true, opts: skuList.filter((s) => !s.retired || keepSkuIds.includes(s.id)).map((s) => s.name) },
      { k: "qty", l: "Order qty (cans)", t: "num", req: true, min: 1 },
      { k: "boxes", l: "Box quantity", t: "derived", calc: "order.boxes" },
      ...(seeRate && pricing
        ? ([{ k: "rate", l: "Rate (₹)", t: "num", min: 0, hint: "From the price list. Blank where it has no rate for this SKU: type one.", fillBy: { by: ["priceList", "sku"], map: pricing.rate, otherwise: "" } }] as FieldSpec[])
        : []),
      ...(seeAmounts ? ([{ k: "discount", l: "Discount %", t: "num", min: 0, max: 100, hint: DISCOUNT_HINT }] as FieldSpec[]) : []),
      { k: "remark", l: "Remark / customer instructions", t: "area", mic: true },
    ],
  });
}


/** "from TO-1042 · accounts approved by Deepa · MRP cleared by Ravi 18 Nov", per order — the group heading's last fact. */
async function orderGateWords(orderNos: number[]): Promise<Map<number, string>> {
  if (!orderNos.length) return new Map();
  const rows = (await db.execute(sql`
    select o.order_no as "orderNo", max(i.to_no) as "toNo",
           max(au.name) as "accountsBy", bool_and(o.accounts_check = 'Approved') as approved,
           max(pu.name) as "productionBy", max(o.production_checked_at) as "productionAt", bool_and(o.production_check = 'Cleared') as cleared
      from erp_orders o
      left join erp_order_intakes i on i.id = o.intake_id
      left join users au on au.id = o.accounts_checked_by_id
      left join users pu on pu.id = o.production_checked_by_id
     where o.order_no in ${orderNos} and o.source = 'erp' and o.status <> 'Cancel'
     group by o.order_no`)) as unknown as { orderNo: number; toNo: number | null; accountsBy: string | null; approved: boolean; productionBy: string | null; productionAt: Date | null; cleared: boolean }[];
  return new Map(
    rows.map((r) => [
      Number(r.orderNo),
      [
        r.toNo ? `from TO-${r.toNo}` : null,
        r.approved && r.accountsBy ? `accounts approved by ${r.accountsBy}` : null,
        r.cleared && r.productionBy ? `MRP cleared by ${r.productionBy}${r.productionAt ? ` ${fd(calendarDate(new Date(r.productionAt)))}` : ""}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
    ]),
  );
}

/**
 * EDIT A TO: the New order form, filled with the TO. Only while it is a TO —
 * once it has its order number nothing about it changes.
 */
export async function intakeForm(ctx: ErpContext, intake: Intake, lines: IntakeLine[], screen: string): Promise<FormSpec> {
  const base = await orderForm(ctx, undefined, lines.map((l) => l.skuId));
  const [skus, parties, gds] = await Promise.all([skuCatalogue(), loadCustomers(), godownOptions(ctx, { lost: false })]);
  const skuName = new Map([...skus.values()].map((x) => [x.id, x.name]));
  const shared = await sharedPartyLabels();
  const partyName = new Map(parties.map((p) => [p.id, shared.get(p.id) ?? p.name]));
  const godownName = gds.find((g) => g.id === intake.godownId)?.name ?? "";
  const taken = !!intake.orderSource && (TAKEN_SOURCES as readonly string[]).includes(intake.orderSource);
  const billing = partyName.get(intake.billingCustomerId) ?? "";
  const delivery = intake.deliveryCustomerId && intake.deliveryCustomerId !== intake.billingCustomerId ? (partyName.get(intake.deliveryCustomerId) ?? "") : "";
  /* The TO's own transporter stands; only a blank one shows the party's usual. Nothing is written until Save. */
  const carrierField = base.header.find((f) => f.k === "transporter")!;
  const saved = intake.transporter ?? "";
  const transporter = needsSignedCopy(saved) ? "" : saved || (fillOf(carrierField, { delivery, billing }) ?? "");
  const unlisted = saved && !needsSignedCopy(saved) && !carrierField.opts?.some((o) => o.toLowerCase() === saved.trim().toLowerCase());
  return {
    ...base,
    screen,
    id: "editTo",
    recordId: intake.id,
    title: `Edit TO-${intake.toNo}`,
    sub: "Saving sends it back to Accounts for approval.",
    submit: "Save TO",
    review: base.review ? { ...base.review, dup: undefined, notice: "Saving clears both checks. It stays a TO until both are done again." } : undefined,
    /* A TO taken on a call or on the Salesman App keeps where it was taken. */
    header: base.header
      .map((f) => (f.k === "source" && taken ? { ...f, opts: [intake.orderSource!], readOnly: true } : f))
      .map((f) => (f.k === "transporter" && unlisted ? { ...f, optLabels: { ...f.optLabels, [saved]: `${saved} — Not on the list` } } : f)),
    init: {
      date: intake.orderDate,
      source: taken ? intake.orderSource! : intake.orderSource && (ORDER_SOURCES as readonly string[]).includes(intake.orderSource) ? intake.orderSource : "Other",
      godown: godownName,
      billing,
      delivery,
      deliveredBy: deliveredByInit(intake.transporter, parties.find((x) => x.id === (intake.deliveryCustomerId ?? intake.billingCustomerId)) ?? parties.find((x) => x.id === intake.billingCustomerId)!),
      transporter,
      vehicleNo: intake.vehicleNo ?? "",
      dispatchOn: intake.dispatchOn ?? "",
    },
    initLines: lines.map((l) => ({
      sku: skuName.get(l.skuId) ?? "",
      qty: String(l.qtyCans),
      rate: rupeesField(l.ratePaise),
      discount: l.discountBp == null ? "" : String(l.discountBp / 100),
      remark: l.remark ?? "",
    })),
  };
}

/** Said under every Discount box: the limit is checked on save, rate and discount together. */
const DISCOUNT_HINT = "Up to what your level may give on its own. A rate typed under the list counts as a discount too.";

/**
 * What the order form fills in from the price lists: each party's list by
 * name, its discount terms, and each list's rate for each SKU keyed on that
 * name. A party none applies to is named as such rather than left blank, so
 * picking it clears the rates the previous party's list filled in.
 */
async function priceFills(active: CustomerRow[], skuList: Sku[], keyOf: (p: CustomerRow) => string): Promise<{ list: Record<string, string>; terms: Record<string, string>; rate: Record<string, string> }> {
  const prices = await priceBook(active.map((p) => p.id));
  const label = new Map<string, string>();
  const taken = new Set<string>();
  const list: Record<string, string> = {};
  const terms: Record<string, string> = {};
  const rate: Record<string, string> = {};
  const day = today();
  for (const p of active) {
    const l = prices.listOf(p.id, day);
    if (l && !label.has(l.id)) {
      /* Two published lists can share a name; the rates are keyed on it, so it has to be unique here. */
      let name = l.name;
      for (let n = 2; taken.has(name); n++) name = `${l.name} (${n})`;
      taken.add(name);
      label.set(l.id, name);
      for (const s of skuList) {
        const r = prices.rateOf(p.id, s, day);
        if (r != null) rate[`${name}|${s.name}`] = rupeesField(r);
      }
    }
    list[keyOf(p)] = l ? label.get(l.id)! : NO_PRICE_LIST;
    terms[keyOf(p)] = l?.terms.length ? l.terms.join(" · ") : l ? "None on this list" : "";
  }
  return { list, terms, rate };
}

const NO_PRICE_LIST = "None applies to this party";

const FREIGHT_CHOICES: Record<string, string> = { paid_by_customer: "Paid by customer", paid: "Paid — built into the price", to_pay: "To pay — the shop pays on delivery" };
const DELIVERY_CHOICES: Record<string, string> = { "Door Delivery": "Door delivery", "Godown Delivery": "Godown delivery" };

/** The offered choices, plus whatever older word is already stored, so opening the form never blanks it. */
function choices(offered: Record<string, string>, current: string): { opts: string[]; optLabels: Record<string, string> } {
  const opts = Object.keys(offered);
  return { opts: current && !opts.includes(current) ? [...opts, current] : opts, optLabels: offered };
}

/** Freight and delivery as the form shows them for a line. */
const termsShown = (l: OrderLine) => ({ freightTerm: l.billing.freightTerm ?? l.delivery.freightTerm ?? "", deliveryType: l.delivery.deliveryType ?? "" });

async function editForm(ctx: ErpContext, id: string): Promise<FormSpec | null> {
  const [l] = await orderLines({ ids: [id] });
  if (!l) return null;
  const [book, shops, carriers] = await Promise.all([loadCustomers(), thirdPartyShops(), transporterChoices()]);
  const shared = await sharedPartyLabels();
  const keyOf = (p: CustomerRow) => shared.get(p.id) ?? p.name;
  const names = withShops(book.filter((p) => partyStatus(p) !== "Deactive").map(keyOf), shops.map(keyOf));
  const seeRate = ctx.powers.has("viewSalesRate");
  const seeAmounts = ctx.powers.has("viewSalesAmounts");
  const locked = l.inDetails || l.allocations > 0;
  /* A dispatched line opens for its carrier, vehicle and remark: its status, day and freight are history. */
  const gone = l.dispatched;
  const terms = termsShown(l);
  return {
    screen: "orders",
    id: "edit",
    recordId: id,
    title: `Dispatch details · order ${l.o.orderNo} · ${l.sku.name}`,
    /* No edits once an order has its order number (the Order Hub): only how and when it leaves. */
    sub: `${gone ? "It has left: only who delivers it and the remark can change." : locked ? "Lots are allocated to this line. Its goods, quantity, party and price are fixed." : "Its goods, quantity, party and price are fixed: the order has its order number."} Freight, Delivery, Delivered by and the vehicle number apply to the whole order.`,
    submit: "Save",
    init: {
      status: ORDER_STATUSES.includes(l.o.status) ? l.o.status : "Under Process",
      dispatchOn: l.o.dispatchOn ?? "",
      delivery: keyOf(l.delivery),
      freightTerm: terms.freightTerm,
      deliveryType: terms.deliveryType,
      transporter: needsSignedCopy(l.o.transporter) ? "" : (l.o.transporter ?? ""),
      vehicleNo: l.o.vehicleNo ?? "",
      deliveredBy: deliveredByInit(l.o.transporter, l.delivery),
      qty: String(l.o.qtyCans),
      rate: rupeesField(l.o.ratePaise),
      discount: l.o.discountBp == null ? "" : String(l.o.discountBp / 100),
      transport: rupeesField(l.o.transportCostPaise),
      remark: l.o.remark ?? "",
    },
    header: [
      { k: "status", l: "Status", t: "select", req: true, opts: ORDER_STATUSES, readOnly: gone, sec: "Order", hint: "Under Process and Ready are production's; Hold From Office and Cancel are the order's." },
      { k: "dispatchOn", l: "Dispatch on", t: "date", readOnly: gone, hint: "Blank: not planned yet." },
      { k: "delivery", l: "Delivery party", t: "select", req: true, opts: names, readOnly: true },
      { k: "freightTerm", l: "Freight", t: "select", ...choices(FREIGHT_CHOICES, terms.freightTerm), readOnly: gone, hint: "For this order only; starts as the customer's. The rate does not change." },
      { k: "deliveryType", l: "Delivery", t: "select", ...choices(DELIVERY_CHOICES, terms.deliveryType), readOnly: gone, hint: "For this order only; starts as the customer's." },
      { k: "deliveredBy", l: "Delivered by", t: "select", req: true, opts: [...DELIVERED_BY] },
      { k: "transporter", l: "Transporter", t: "select", opts: carriers.filter((c) => !needsSignedCopy(c)), when: { k: "deliveredBy", eq: "Transporter" }, hint: "From the transporter list. A new one is added under Transporters first." },
      VEHICLE_FIELD,
      { k: "qty", l: "Order qty (cans)", t: "num", req: true, min: 1, readOnly: true, sec: "Quantity and price" },
      ...(seeRate ? ([{ k: "rate", l: "Rate (₹)", t: "num", min: 0, readOnly: true }] as FieldSpec[]) : []),
      ...(seeAmounts ? ([{ k: "discount", l: "Discount %", t: "num", min: 0, max: 100, readOnly: true }] as FieldSpec[]) : []),
      { k: "transport", l: "Freight charged to the customer (₹)", t: "num", min: 0, readOnly: gone, sec: "Billing", hint: "Added to the bill. Not the transport payment, which Logistics records against the trip." },
      { k: "remark", l: "Remark", t: "area", mic: true },
    ],
  };
}



async function allocateForm(ctx: ErpContext, id: string): Promise<FormSpec | null> {
  const [l] = await orderLines({ ids: [id] });
  if (!l) return null;
  const lots = l.boxed
    ? (await packLots()).filter((x) => x.skuId === l.sku.id && x.godownId === l.o.godownId && x.stock > 0).map((x) => ({ code: x.batchNo, stock: x.stock }))
    : (await fgLots()).filter((x) => x.skuId === l.sku.id && x.godownId === l.o.godownId && x.stock > 0).map((x) => ({ code: x.lotCode, stock: x.stock }));
  const target = allocationTarget(l.boxed, l.boxes, l.o.qtyCans);
  const required = Math.max(0, target - l.allocated);
  const avail: Record<string, number> = {};
  lots.forEach((x) => (avail[x.code] = x.stock));
  const unit = l.boxed ? "Box" : "Can";
  return {
    screen: "orders",
    id: "allocate",
    recordId: id,
    title: `Allocate a lot · order ${l.o.orderNo}`,
    sub: `${l.sku.name} at ${l.godown}. ${l.boxed ? "Boxes from packing stock." : "Cans from FG stock."} Scan a lot label into the lot field, or pick one.`,
    submit: "Allocate",
    init: { required: String(required), qty: String(required) },
    data: { avail, required, sku: l.sku.name, from: l.boxed ? "FG Packing Inventory" : "Finish Goods Inventory", unit: l.boxed ? "boxes" : "cans" },
    header: [
      { k: "sku", l: "Description of goods", t: "derived", calc: "alloc.sku" },
      { k: "requiredShown", l: `Required ${unit.toLowerCase()} quantity`, t: "derived", calc: "alloc.required" },
      { k: "from", l: "Lot code from", t: "derived", calc: "alloc.from" },
      { k: "lot", l: "Lot code", t: "scan", req: true, opts: lots.map((x) => x.code), hint: lots.length ? "Scan or type; the list shows lots with stock here." : "No lot of this SKU has stock at this godown." },
      { k: "avail", l: `Available ${unit.toLowerCase()} quantity`, t: "derived", calc: "alloc.avail" },
      { k: "qty", l: "Quantity", t: "num", req: true, min: 1, qtyUnit: { base: l.boxed ? "boxes" : "cans" } },
    ],
  };
}

/* ============================================================ list rows */

/**
 * EVERY ORDER-LINE COLUMN, said once. The Orders tabs and Billing & dispatch
 * each typed their own list, and one key had drifted into three headings
 * ("Transporter" / "Transport name", "Qty" / "Order qty", "Labels" / "No of
 * label"). A tab picks the keys it draws; the heading, kind and power are
 * the column's own.
 */
const ORDER_COL: Record<string, Col> = {
  orderId: { k: "orderId", l: "Order id", t: "mono" },
  orderNo: { k: "orderNo", l: "Order no", t: "mono" },
  date: { k: "date", l: "Order date", t: "d" },
  source: { k: "source", l: "Received by", t: "t" },
  status: { k: "status", l: "Status", t: "s" },
  orderStatus: { k: "orderStatus", l: "Order", t: "s" },
  production: { k: "production", l: "Production", t: "s" },
  billingStatus: { k: "billingStatus", l: "Billing", t: "s" },
  dispatchStatus: { k: "dispatchStatus", l: "Dispatch", t: "s" },
  logistics: { k: "logistics", l: "Logistics", t: "s" },
  billing: { k: "billing", l: "Billing party", t: "b" },
  delivery: { k: "delivery", l: "Delivery party", t: "t" },
  sku: { k: "sku", l: "Description of goods", t: "t", w: 240 },
  qty: { k: "qty", l: "Order qty", t: "n" },
  boxes: { k: "boxes", l: "Boxes", t: "n" },
  rate: { k: "rate", l: "Rate", t: "m", pw: "viewSalesRate" },
  discount: { k: "discount", l: "Discount %", t: "n", pw: "viewSalesAmounts" },
  alloc: { k: "alloc", l: "Allocation", t: "s" },
  entry: { k: "entry", l: "Entry", t: "s" },
  bill: { k: "bill", l: "Tally invoice no", t: "mono" },
  invoiceDate: { k: "invoiceDate", l: "Invoice date", t: "d" },
  transporter: { k: "transporter", l: "Transporter", t: "t" },
  area: { k: "area", l: "Area", t: "t" },
  city: { k: "city", l: "City", t: "t" },
  /* Where the order came from and who let it through: "from TO-1042 · accounts approved by Deepa · MRP cleared by Ravi 18 Nov". */
  gates: { k: "gates", l: "Checks", t: "t" },
  labels: { k: "labels", l: "Stickers", t: "n" },
  type: { k: "type", l: "Type", t: "s" },
  remark: { k: "remark", l: "Remark", t: "t" },
  /* What the LINE weighs (`lineWeightKg`), never one box's — the figure a
     lorry is booked by, so it sits beside the boxes it is counted from. */
  weight: { k: "weight", l: "Weight", t: "n", u: " kg" },
  godown: { k: "godown", l: "Godown", t: "t" },
  f: { k: "f", l: "Flags", t: "f" },
};

const orderCol = (k: keyof typeof ORDER_COL, over: Partial<Col> = {}): Col => ({ ...ORDER_COL[k], ...over });
const orderCols = (keys: (keyof typeof ORDER_COL)[], over: Partial<Record<string, Partial<Col>>> = {}): Col[] => keys.map((k) => orderCol(k, over[k]));

/**
 * THE ORDERS TABS, one step of the PRD's flow each:
 *   verifyOrders   orders awaiting the back office's verification (step 2)
 *   readyOrders    under production and Ready (steps 3–4)
 *   toBill         Ready material whose bill nobody has asked for yet (step 5)
 *   billRequested  bills asked of Accounts, waiting for them to confirm (step 5b)
 *   invoiceCheck   invoices awaiting the independent check, or rejected (step 6)
 *   labels         approved invoices whose dispatch stickers are due (step 7)
 *   pendingOrders  what the office is holding
 *   orders         the register: every line
 */
type Scope = "orders" | "pendingOrders" | "readyOrders" | "labels" | "verifyOrders" | "toBill" | "billRequested" | "invoiceCheck";

/**
 * THE FIGURE CARDS over each Orders tab: what the lines come to, and the one
 * or two things on that tab somebody has to act on — each a tap away from the
 * rows it counts. The money is not here: an order line carries a rate behind
 * a power, never a value to add up.
 */
const ORDER_FIGURES: StatSpec[] = [
  { l: "Lines" },
  { l: "Orders", kind: "distinct", k: "orderNo" },
  { l: "Cans", kind: "sum", k: "qty" },
  { l: "Weight", kind: "sum", k: "weight", missing: "without a weight" },
];
const late: StatSpec = { l: "Late", where: { flag: "late" }, tone: "danger" };
const dueToday: StatSpec = { l: "Due today", where: { flag: "dueToday" }, tone: "brand" };
const ORDER_STATS: Record<Scope, StatSpec[]> = {
  verifyOrders: [...ORDER_FIGURES, { l: "Pending party", where: { flag: "pendingParty" }, tone: "warn" }, late],
  readyOrders: [...ORDER_FIGURES, { l: "Short of allocation", where: { flag: "readyShort" }, tone: "danger" }, late],
  toBill: [...ORDER_FIGURES, { l: "Sent back", where: { flag: "billSentBack" }, tone: "danger" }, dueToday, late],
  billRequested: [{ l: "Lines" }, { l: "Orders", kind: "distinct", k: "orderNo" }, { l: "Waiting for Accounts", where: { flag: "billRequested" }, tone: "warn" }, { l: "Being made in Tally", where: { flag: "billInTally" }, tone: "info" }, dueToday, late],
  invoiceCheck: [{ l: "Lines" }, { l: "Invoices", kind: "distinct", k: "bill" }, { l: "Weight", kind: "sum", k: "weight", missing: "without a weight" }, { l: "To check", where: { flag: "invoiceToCheck" }, tone: "warn" }, { l: "Rejected", where: { flag: "invoiceRejected" }, tone: "danger" }],
  labels: [{ l: "Lines" }, { l: "Orders", kind: "distinct", k: "orderNo" }, { l: "Stickers", kind: "sum", k: "labels" }, { l: "Weight", kind: "sum", k: "weight", missing: "without a weight" }, dueToday, late],
  pendingOrders: [...ORDER_FIGURES, late],
  orders: [...ORDER_FIGURES, { l: "Under process", where: { flag: "underProcess" }, tone: "info" }, late],
};

/**
 * The two lists' own rules, said ONCE: the Pending and Ready tabs, their
 * sidebar badges and the dashboard all read these, so a badge cannot count a
 * different set from the list it opens.
 */
export function isPendingLine(l: OrderLine, detailedOrders: Set<number>): boolean {
  /* Neither Under Process nor Ready: those two are the Under process & ready
     tab's (`isWorkingLine`), and a line belongs to ONE tab. Mahek Plus's
     Pending view had no status test, so every line sat there from entry to
     billing and the same line was on two tabs at once; leaving out only Ready
     kept every Under Process line on both. What is left is what the office is
     holding — Hold From Office, or a status nobody has worked yet. */
  return (
    l.o.status !== "Cancel" &&
    l.o.status !== "Ready" &&
    l.o.status !== "Under Process" &&
    l.sku.name !== "Empty Drum" &&
    !detailedOrders.has(l.o.orderNo)
  );
}

/** Being worked on: Ready or Under Process, and not yet done. Also the Labels tab's rows. */
export function isWorkingLine(l: OrderLine): boolean {
  /* An order made through the Order Hub reaches production only once Accounts
     approved it and the Production Head cleared it (`lineCleared`). Every line
     from before the hub carries both as cleared. */
  return (l.o.status === "Ready" || l.o.status === "Under Process") && l.o.entryStatus !== "Done" && lineCleared(l.o);
}

/** Awaiting the back office: not cancelled, not billed, and its order not verified. */
export function isToVerifyLine(l: OrderLine): boolean {
  return l.o.status !== "Cancel" && !l.inDetails && l.o.orderCheck !== "Verified";
}

/** Ready material awaiting billing: Ready, the order verified, not yet billed, and its bill not already asked of Accounts. */
export function isToBillLine(l: OrderLine): boolean {
  return l.o.status === "Ready" && l.o.orderCheck === "Verified" && !l.inDetails && !isOpenRequest(l.billRequest?.status);
}

/** A bill asked of Accounts and not yet confirmed: the Bill requested tab, and Accounts' own page. */
export function isBillRequestedLine(l: OrderLine): boolean {
  return l.o.status !== "Cancel" && !l.inDetails && isOpenRequest(l.billRequest?.status);
}

/** An invoice for the checker: billed, not yet approved, not gone. */
export function isInvoiceToCheckLine(l: OrderLine): boolean {
  return l.inDetails && !l.dispatched && l.o.status !== "Cancel" && l.invoiceCheck !== "Approved";
}

/**
 * Dispatch stickers due: every line being made or ready, billed or not, until
 * it leaves. It used to wait for the invoice check's approval, and Mahek
 * stickers the boxes while they are still on the floor — so the tab stood
 * empty while the godown stickered by hand. A pending check holds nothing
 * here (dispatch itself waits for it); a rejected invoice does. A billed line counts whatever its status
 * now says; an old sheet line finished outside the ERP (entry Done, never
 * billed here) does not.
 */
export function isStickerLine(l: OrderLine): boolean {
  return l.o.status !== "Cancel" && !l.dispatched && l.invoiceCheck !== "Rejected" && (isWorkingLine(l) || l.inDetails);
}

function inScope(scope: Scope, l: OrderLine, detailedOrders: Set<number>): boolean {
  if (scope === "orders") return true;
  if (scope === "pendingOrders") return isPendingLine(l, detailedOrders);
  if (scope === "verifyOrders") return isToVerifyLine(l);
  if (scope === "toBill") return isToBillLine(l);
  if (scope === "billRequested") return isBillRequestedLine(l);
  if (scope === "invoiceCheck") return isInvoiceToCheckLine(l);
  if (scope === "labels") return isStickerLine(l);
  return isWorkingLine(l);
}

/** The orders list is the register: every line, read by order date. The other three are open work. */
const ORDERS_WINDOW = { label: "Order date", default: REGISTER_DEFAULT } as const;

/**
 * The lines a list draws, read in SQL: the register through its window, a
 * working list as open work, and "Show the whole order" (ids) as exactly those.
 * Null where the window holds more than one load may build.
 */
async function listLines(scope: Scope, s: LoadScope | undefined): Promise<{ lines: OrderLine[]; wide: { n: number; cap: number } | null; openWork: boolean }> {
  if (s?.ids?.length) return { lines: await orderLines({ ids: s.ids }), wide: null, openWork: false };
  if (scope !== "orders") return { lines: await orderLines({ openWork: true }), wide: null, openWork: true };
  const f: LineFilter = { window: { scope: s ?? unscoped(), on: "order" } };
  const wide = tooWide(await countLines(f), f.window!.scope);
  return { lines: wide ? [] : await orderLines(f), wide, openWork: false };
}

/** The order the lines are read in (`readLines`): newest order first, then its date, then the line as it was entered. */
function byReadOrder(a: OrderLine, b: OrderLine): number {
  return b.o.orderNo - a.o.orderNo || (a.o.orderDate < b.o.orderDate ? 1 : a.o.orderDate > b.o.orderDate ? -1 : 0) || a.o.createdAt.getTime() - b.o.createdAt.getTime();
}

/**
 * EVERY LINE OF THESE ORDERS, without reading the open book twice. An order is
 * billed, checked and dispatched whole, so a working tab needs its orders'
 * other lines too — and it used to read them all again by order number: the
 * whole open book a second time on every load, to learn about the handful of
 * lines that had already left. Where `read` is the open book, every open line
 * of these orders is already in hand; only their closed lines (cancelled, or
 * billed and dispatch-verified) are asked for.
 */
async function linesOfOrders(read: OrderLine[], orderNos: number[], readIsOpenWork: boolean): Promise<OrderLine[]> {
  if (!orderNos.length) return [];
  if (!readIsOpenWork) return orderLines({ orderNos });
  const want = new Set(orderNos);
  const closed = await orderLines({ orderNos, closedWork: true });
  return [...read.filter((l) => want.has(l.o.orderNo)), ...closed].sort(byReadOrder);
}

const NO_DATA: Record<Scope, string> = {
  orders: "No sales orders yet.",
  pendingOrders: "Nothing on hold. Every open line is Under Process, Ready or billed.",
  readyOrders: "Nothing under process or ready.",
  verifyOrders: "Every order has been verified by the back office.",
  toBill: "No Ready material waiting for its bill.",
  billRequested: "No bill is waiting for Accounts.",
  invoiceCheck: "No invoice waiting for its check.",
  labels: "Nothing under process or ready is waiting for its dispatch stickers.",
};

/** The invoice prompt, asked when an order is billed and when its invoice is changed. */
function invoicePrompt(title: string, sub: string, init: Record<string, string>, withFile = false): NonNullable<ActionSpec["prompt"]> {
  return {
    title,
    sub,
    submit: "Save",
    fields: [
      { k: "invoiceNo", l: "Tally invoice no.", t: "text", req: true },
      { k: "invoiceDate", l: "Invoice date", t: "date", req: true },
      ...(withFile
        ? [{ k: "invoiceFile", l: "Invoice PDF", t: "photo", wide: true, hint: "The Tally invoice as a PDF or photo. The checker sees it beside the order; the customer can open it from their tracking link once the invoice is approved. It can be added later too." } as FieldSpec]
        : []),
    ],
    init,
  };
}

/* ------------------------------------------ customer tracking: holds (PRD §7) */

/** The hold dialog: a reason from the list, the sentence the customer reads (filled from the reason), and a note they never do. */
function holdPrompt(orderNo: number | null, kit: { labels: string[]; sentence: Record<string, string> }): NonNullable<ActionSpec["prompt"]> {
  return {
    title: orderNo ? `Put order ${orderNo} on hold` : "Put these orders on hold",
    sub: "The customer sees the reason on their tracking page. Every line not yet dispatched goes to Hold From Office.",
    submit: "Put on hold",
    fields: [
      { k: "reason", l: "Reason", t: "select", opts: kit.labels, req: true },
      {
        k: "customerText",
        l: "Message the customer will see",
        t: "area",
        req: true,
        wide: true,
        fillBy: { by: ["reason"], map: kit.sentence, otherwise: "" },
        hint: "Filled from the reason. You may shorten it; keep it polite and blame nobody.",
      },
      { k: "internalNote", l: "Internal note — never shown to the customer", t: "area", wide: true, mic: true },
      { k: "nextUpdateOn", l: "Next update by", t: "date" },
      { k: "notify", l: "Tell the customer on WhatsApp", t: "pick", opts: ["Yes", "No"], def: "Yes" },
    ],
  };
}

const RESOLVE_PROMPT = (h: OpenHold): NonNullable<ActionSpec["prompt"]> => ({
  title: `Resolve the hold on order ${h.orderNo}`,
  sub: "The hold and its resolution both stay in the order's history. The lines go back to Under Process; those that were Ready are marked Ready again if the stock is still there.",
  submit: "Resolve hold",
  fields: [
    { k: "resolution", l: "What changed (the customer sees this)", t: "area", req: true, wide: true, mic: true },
    { k: "notify", l: "Tell the customer on WhatsApp", t: "pick", opts: ["Yes", "No"], def: "No" },
  ],
});

const INVOICE_FILE_PROMPT = (orderNo: number, replacing: boolean): NonNullable<ActionSpec["prompt"]> => ({
  title: `${replacing ? "Replace" : "Upload"} the invoice PDF · order ${orderNo}`,
  sub: "The customer can open it from their tracking link once the invoice is approved. Replacing the PDF of an approved invoice sends it back to the checker.",
  submit: "Save",
  fields: [{ k: "file", l: "Invoice PDF", t: "photo", req: true, wide: true }],
});

const CORRECTION_PROMPT = (what: string): NonNullable<ActionSpec["prompt"]> => ({
  title: `Send ${what} back for correction`,
  submit: "Send back",
  fields: [{ k: "reason", l: "What needs correcting", t: "area", req: true, mic: true }],
});

/* ------------------------------------------- step 5: the bill, made by Accounts */

/** The Request bill dialog: nothing to type but an optional note, because Accounts make the bill. */
const REQUEST_PROMPT = (orderNo: number | null, lines: number): NonNullable<ActionSpec["prompt"]> => ({
  title: orderNo ? `Ask Accounts to make the bill · order ${orderNo}` : "Ask Accounts to make these bills",
  sub: orderNo
    ? `Accounts make one bill in Tally for the whole order — ${plural(lines)}. Until they confirm it the order shows Bill requested and cannot be changed.`
    : "Accounts make the bills in Tally; one customer's orders may go on one invoice. Until they confirm a bill its order shows Bill requested and cannot be changed.",
  submit: "Request bill",
  fields: [{ k: "note", l: "Note for Accounts (optional)", t: "area", wide: true, mic: true, hint: "e.g. the customer wants the bill before 3 pm, or which transporter it goes with." }],
});

/** What an unbilled order offers about its bill: ask for it, take the ask back, or say who is making it. */
function billRequestActions(l: OrderLine, live: OrderLine[], blockers: string[], requester: boolean): ActionSpec[] {
  const r = l.billRequest;
  const noPower = requester ? "" : "Asking Accounts for a bill needs the Request bills power";
  if (r?.status === "requested")
    return [{ id: "withdrawBill", l: "Withdraw bill request", why: noPower, confirm: `Take the bill request for order ${l.o.orderNo} back from Accounts? It goes back to Ready to bill.` }];
  if (r?.status === "in_progress")
    return [{ id: "withdrawBill", l: "Withdraw bill request", why: `${r.startedBy ?? "Accounts"} started making it in Tally: ask them to send it back` }];
  return [
    {
      id: "requestBill",
      l: r?.status === "sent_back" ? "Fix and request again" : "Request bill",
      primary: !blockers.length && requester,
      why: noPower || (blockers.length ? `Needs ${blockers.join("; ")}` : ""),
      prompt: REQUEST_PROMPT(l.o.orderNo, live.length),
    },
  ];
}

/** Bill no, bill date and — for whoever may see sales amounts — the final bill amount; "—" until the order is billed. */
function billFacts(order: OrderLine[], seeAmounts: boolean) {
  const bill = billSummary(
    order.map((x) => ({
      billed: x.inDetails,
      cancelled: x.o.status === "Cancel",
      billNo: x.o.tallyBillNo,
      billDate: x.o.invoiceDate,
      finalPaise: billFigures({ type: x.type, qtyCans: x.o.qtyCans, litresPerCan: x.sku.litresPerCan, ratePaise: x.o.ratePaise, discountBp: x.o.discountBp, transportCostPaise: x.o.transportCostPaise, gstBp: x.gstBp ?? 1800 }).finalPaise,
    })),
  );
  return [
    { l: "Bill no", v: bill.billNo ?? "—" },
    { l: "Bill date", v: bill.billDate ? fd(bill.billDate) : "—" },
    ...(seeAmounts ? [{ l: "Final bill amount", v: bill.totalPaise == null ? "—" : inr(bill.totalPaise), der: true }] : []),
  ];
}

function orderList(scope: Scope): ScreenModule {
  return {
    key: scope,
    ...(scope === "orders" ? { window: ORDERS_WINDOW } : {}),
    async load(ctx, s) {
      const { lines, wide, openWork } = await listLines(scope, s);
      const detailedOrders = detailedOrdersOf(lines);
      const shown = lines.filter((l) => inScope(scope, l, detailedOrders));
      const labels = scope === "labels";
      const checking = scope === "invoiceCheck";
      const DOMAINS = ["orderStatus", "production", "billingStatus", "dispatchStatus"] as const;
      const all: Col[] = labels
        ? orderCols(["orderNo", "date", "billing", "delivery", "sku", "qty", "weight", "bill", "invoiceDate", "type", "labels", "transporter", "area", "godown", "f"], { billing: { t: "t" }, delivery: { t: "b" } })
        : checking
          ? orderCols(["orderNo", "date", "billing", "delivery", "transporter", "sku", "qty", "weight", "rate", "discount", "bill", "invoiceDate", "billingStatus", "godown", "f"])
          : orderCols([
              "orderNo",
              "date",
              ...DOMAINS,
              ...(scope === "orders" ? (["logistics"] as const) : []),
              "billing",
              "delivery",
              "sku",
              "qty",
              "boxes",
              "weight",
              "rate",
              "discount",
              "alloc",
              "bill",
              "source",
              "transporter",
              /* The delivery party's city, named in each order's group heading
                 below — a heading only draws a column the list carries. */
              "city",
              "gates",
              "labels",
              "godown",
              "f",
            ]);
      const { cols, hidden, hiddenKeys } = visibleCols(all, has(ctx));
      /* A Pending customer's order is approved in the ERP only while the ERP
         is not live; once it is, the Accounts queue decides it. */
      const approver = ctx.powers.has("approveParty") && !(await erpOrdersLive());
      const verifier = ctx.powers.has("verifyOrders");
      const checker = ctx.powers.has("checkInvoices");
      const requester = ctx.powers.has("requestBill");
      const holdKit = await holdSentences("hold");
      /* Reading only, so any ticked line can take it, whatever state its order is in. */
      const billingViewBulk: BulkSpec = { id: "billingView", l: "Billing view", client: "billingView", fits: false };
      const bulk: BulkSpec[] =
        labels
          ? []
          : checking
            ? [billingViewBulk, { id: "printInvoices", l: "Print invoices", client: "printInvoices" as const, fits: false as const }]
            : [
              billingViewBulk,
              ...(verifier && (scope === "verifyOrders" || scope === "orders") ? [{ id: "verifyOrder", l: "Verify order" }] : []),
              { id: "ready", l: "Ready" },
              { id: "underProcess", l: "Under Process" },
              { id: "hold", l: "Put on hold", prompt: holdPrompt(null, holdKit) },
              /* Which of the selection can be cancelled, and what the order book does with it. */
              { id: "cancel", l: "Cancel", impact: { kind: "erp-order-cancel" } },
              ...(approver ? [{ id: "approve", l: "Approved By Admin" }] : []),
              /* Bills are made by Accounts: the factory asks for several at once. Accounts may put one customer's on one Tally invoice. */
              ...(requester && (scope === "toBill" || scope === "readyOrders" || scope === "orders") ? [{ id: "requestBill", l: "Request bills", prompt: REQUEST_PROMPT(null, 0) }] : []),
              ...(requester && scope === "billRequested" ? [{ id: "withdrawBill", l: "Withdraw requests", confirm: "Take these bill requests back from Accounts? Only a request Accounts have not started is withdrawn." }] : []),
              /* Every billed line carries the invoice PDF action, and only a billed line has an invoice to print. */
              ...(scope === "orders" ? [{ id: "printInvoices", l: "Print invoices", client: "printInvoices" as const, fits: "invoiceFile" }] : []),
            ];
      const byNo = new Map<number, OrderLine[]>();
      /* An order is billed, checked and dispatched WHOLE, so its blockers are read off every line of it — not only the ones this tab draws. */
      const orderNos = [...new Set(shown.map((l) => l.o.orderNo))];
      const whole = await linesOfOrders(lines, orderNos, openWork);
      whole.forEach((l) => byNo.set(l.o.orderNo, [...(byNo.get(l.o.orderNo) ?? []), l]));
      const continued = new Map<number, number[]>();
      if (orderNos.length) {
        const rows = (await db.execute(sql`select distinct order_no as n, linked_from_order_no as f from erp_orders where linked_from_order_no in ${orderNos}`)) as unknown as { n: number; f: number }[];
        for (const r of rows) continued.set(Number(r.f), [...(continued.get(Number(r.f)) ?? []), Number(r.n)]);
      }
      const [prices, reviews, gates, holdsOpen, invoiceFiles, gateWords, corrects] = await Promise.all([
        /* Read for the lines drawn, not inside orderLines: the badges and the dashboard count lines and never price them. */
        priceBook(shown.map((l) => l.billing.id)),
        reviewsFor(orderNos),
        scanGateFor(db, shown.filter((l) => l.inDetails && !l.dispatched).map((l) => l.o.id)),
        openHolds(orderNos),
        invoiceFilesFor(orderNos),
        labels ? Promise.resolve(new Map<number, string>()) : orderGateWords(orderNos),
        canFor(ctx.user, "invoice.correct"),
      ]);
      return {
        spec: {
          screen: scope,
          cols,
          hidden,
          stats: ORDER_STATS[scope],
          filters: labels ? ["transporter", "billing", "sku", "area"] : ["orderStatus", "production", "billingStatus", "dispatchStatus", "billing", "transporter", "city", "source", "qty", "weight"],
          groups: labels ? ["transporter"] : ["orderNo"],
          groupHead: labels ? undefined : ["date", "billing", "delivery", "transporter", "city", "godown", "gates"],
          groupHeadStrong: ["delivery", "transporter", "city"],
          groupHeadUnlessSame: { delivery: "billing" },
          groupSel: !labels,
          /* An order's weight, or a transporter's on the Stickers tab — what
             the lorry is booked by. A line whose SKU has no weight in the
             catalogue is counted and said, or the total reads as the whole. */
          agg: [
            { k: "labels", l: "stickers" },
            { k: "weight", l: "kg", missing: "without a weight" },
          ],
          godownKey: "godown",
          groupInvoice: labels ? undefined : "invoice",
          /* The order's other acts sit behind ⋯ on each line; Ready stays a button beside it. */
          rowMenu: labels ? undefined : ["hold", "customer", "trace", "labels", "cancel"],
          /* Stickers go on by the lorry: one print for every order a transporter takes. */
          groupPrint: labels ? { k: "orderNo", l: "Print stickers", href: erpLabelsHref({ orders: [] }) } : undefined,
          sortDefault: labels ? ["sku", 1] : undefined,
          bulk: bulk.length ? bulk : undefined,
          noDataLine: NO_DATA[scope],
        },
        tooWide: wide,
        rows: shown.map((l): ListRow => {
          const order = byNo.get(l.o.orderNo) ?? [l];
          const live = order.filter((x) => x.o.status !== "Cancel");
          const billed = live.some((x) => x.inDetails);
          const dispatched = live.some((x) => x.dispatched);
          const d = lineDomains(l, gates.get(l.o.id) ?? null);
          const hasPdf = invoiceFiles.has(l.o.orderNo);
          /* The drawer — its actions and fields — is built only for a row something reads (`lazy-row.ts`): the twenty-five sent, never the nine hundred the list counts. */
          const actions = (): ActionSpec[] => {
          const blockers = billBlockersFor(order);
          const ownBill = live.some((x) => x.inDetails && x.billedById === ctx.user.id);
          const printable = isStickerLine(l);
          return labels
            ? [
                { id: "labels", l: `Print dispatch stickers · order ${l.o.orderNo}`, primary: true, href: erpLabelsHref({ order: l.o.orderNo }) },
                { id: "edit", l: "Dispatch details", loadsForm: true, why: l.o.status === "Cancel" ? "This line is cancelled" : "" },
              ]
            : [
                /* No Edit order and no Undo verification: an order with its order
                   number is not changed (the Order Hub). An older order still
                   waiting for the back office is verified here as before. */
                ...(verifier && !billed && l.o.status !== "Cancel" && l.o.orderCheck !== "Verified"
                  ? [
                      { id: "verifyOrder", l: "Verify order", primary: true, confirm: `Verify order ${l.o.orderNo} — ${l.billing.name}, ${live.length} line${live.length === 1 ? "" : "s"} — against what the customer asked for?` } as ActionSpec,
                      { id: "correctOrder", l: "Send back for correction", why: l.o.orderCheck === "Correction" ? "Already sent back" : "", prompt: CORRECTION_PROMPT(`order ${l.o.orderNo}`) } as ActionSpec,
                    ]
                  : []),
                ...statusActions(l, { prompt: holdPrompt(l.o.orderNo, holdKit), open: holdsOpen.get(l.o.orderNo) ?? null }),
                ...(holdsOpen.get(l.o.orderNo)?.kind === "hold" && holdsOpen.get(l.o.orderNo)?.department === "office" ? [{ id: "resolveHold", l: "Resolve hold", primary: true, prompt: RESOLVE_PROMPT(holdsOpen.get(l.o.orderNo)!) } as ActionSpec] : []),
                ...(billed
                  ? [
                      { id: "unbill", l: "Undo billing", why: finalInvoice(live) ? FINAL_INVOICE : "", impact: { kind: "erp-order-unbill", id: l.o.id } } as ActionSpec,
                      { id: "invoiceFile", l: hasPdf ? "Replace invoice PDF" : "Add invoice PDF", why: hasPdf && finalInvoice(live) ? FINAL_INVOICE : "", primary: checking && !hasPdf, prompt: INVOICE_FILE_PROMPT(l.o.orderNo, hasPdf) } as ActionSpec,
                      changeInvoiceAction(l, finalInvoice(live)),
                      ...(corrects ? [correctInvoiceLink(l.o.orderNo)] : []),
                    ]
                  : billRequestActions(l, live, blockers, requester)),
                ...(checker && l.inDetails && !l.dispatched
                  ? [
                      {
                        id: "approveInvoice",
                        l: "Approve invoice",
                        primary: checking && l.invoiceCheck !== "Approved",
                        why: l.invoiceCheck === "Approved" ? "Already approved" : !hasPdf ? "Add the invoice PDF first" : ownBill && !ctx.administrator ? "You entered this bill; somebody else checks it" : "",
                        confirm: `Approve invoice ${l.o.tallyBillNo ?? ""} for order ${l.o.orderNo}? You have checked the customer, goods, quantities, rate and discount against the order.`,
                      } as ActionSpec,
                      {
                        id: "rejectInvoice",
                        l: "Reject invoice",
                        why: l.invoiceCheck === "Rejected" ? "Already rejected" : ownBill && !ctx.administrator ? "You entered this bill; somebody else checks it" : "",
                        prompt: { title: `Reject invoice · order ${l.o.orderNo}`, submit: "Reject", fields: [{ k: "reason", l: "Reason", t: "area", req: true, mic: true }] },
                      } as ActionSpec,
                    ]
                  : []),
                ...(approver && (l.o.partyStatus === "Pending" || l.o.accountsCheck === "Pending") ? [{ id: "approve", l: "Approved By Admin" } as ActionSpec] : []),
                ...(editsOrders(ctx) && l.o.status !== "Cancel"
                  ? [{ id: "editOrder", l: "Edit order", loadsForm: true, why: billed ? "Billed: undo billing to change it" : dispatched ? "It has left" : (lockedByRequest(l.billRequest?.status, l.o.orderNo) ?? "") } as ActionSpec]
                  : []),
                { id: "edit", l: "Dispatch details", loadsForm: true, why: l.o.status === "Cancel" ? "This line is cancelled" : "" },
                { id: "select", l: "Show the whole order", href: erpLink("orders", { f: order.map((x) => x.o.id).join(","), fl: `Order ${l.o.orderNo}` }) },
                { id: "customer", l: "View customer", href: erpLink("customers", { open: l.billing.id }) },
                ...(l.o.status === "Ready" && !l.dispatched ? [{ id: "scan", l: "Scan boxes at dispatch", href: erpDispatchHref(l.o.orderNo) } as ActionSpec] : []),
                ...(l.o.status !== "Cancel" ? [{ id: "labels", l: "Print dispatch stickers", href: printable ? erpLabelsHref({ order: l.o.orderNo }) : undefined, why: printable ? "" : l.dispatched ? "It has left." : l.invoiceCheck === "Rejected" ? "The invoice was rejected." : "Once it is under process or ready." } as ActionSpec] : []),
                { id: "trace", l: "Trace this order", href: erpTraceHref(orderTraceCode(l.o.orderNo)) },
                {
                  id: "delete",
                  l: "Delete",
                  why: l.inDetails ? "It is billed" : l.allocations ? "Release its batch codes first" : "",
                  /* The order book, the back office's check and the floor's loading job move with it. */
                  impact: { kind: "erp-order-line", id: l.o.id },
                },
              ];
          };
          return withLater<ListRow>({
            id: l.o.id,
            v: withoutHidden(
              {
                orderId: l.o.id,
                orderNo: String(l.o.orderNo),
                date: l.o.orderDate,
                source: l.o.orderSource,
                status: l.o.status,
                orderStatus: d.order,
                production: d.production,
                billingStatus: d.billing,
                dispatchStatus: d.dispatch,
                logistics: d.logistics,
                billing: l.billing.name,
                delivery: l.delivery.name,
                sku: l.sku.name,
                qty: l.o.qtyCans,
                boxes: l.boxed ? l.boxes : null,
                rate: l.o.ratePaise,
                discount: l.o.discountBp == null ? null : l.o.discountBp / 100,
                alloc: l.allocation,
                entry: l.o.entryStatus,
                bill: l.o.tallyBillNo,
                invoiceDate: l.o.invoiceDate,
                transporter: l.o.transporter ?? l.delivery.p?.transporter ?? "—",
                invoice: billed ? `${hasPdf ? "y" : "n"}:${l.o.orderNo}` : null,
                labels: l.labels,
                type: l.type,
                remark: l.o.remark,
                area: l.delivery.area,
                city: l.delivery.city,
                gates: gateWords.get(l.o.orderNo) ?? "",
                weight: l.weightKg,
                godown: l.godown,
              },
              hiddenKeys,
            ),
            flags: lineFlags(l),
            title: l.delivery.name,
            header: [l.due ? DUE_WORD[l.due] : "", l.si.replace(/( - )+$/, "") || `${l.sku.name} · ${nf(l.o.qtyCans)} cans`].filter(Boolean).join(" · "),
            fields: later(() => {
              const history = (reviews.get(l.o.orderNo) ?? []).slice(0, 6);
              const next = continued.get(l.o.orderNo) ?? [];
              return [
              /* The pop-up's order summary. Not on Dispatch stickers, whose pop-up has none. */
              ...(labels ? [] : billFacts(l.o.status === "Cancel" ? [] : order, ctx.powers.has("viewSalesAmounts"))),
              { l: "Order", v: d.order, der: true },
              { l: "Production", v: d.production ?? "—", der: true },
              { l: "Billing", v: d.billing ?? "—", der: true },
              { l: "Dispatch", v: d.dispatch ?? "—", der: true },
              ...(d.logistics ? [{ l: "Logistics", v: d.logistics, der: true }] : []),
              { l: "Order received by", v: l.o.orderSource ?? "Not recorded" },
              { l: "Order verified", v: l.o.orderCheck === "Verified" ? (l.o.orderCheckedAt ? `Yes · ${stamp(l.o.orderCheckedAt)}` : "Yes (before verification was asked)") : l.o.orderCheck === "Correction" ? `Sent back — ${l.o.orderCheckNote ?? ""}` : "Not yet" },
              ...(l.inDetails
                ? [
                    { l: "Tally invoice", v: `${l.o.tallyBillNo ?? "—"}${l.o.invoiceDate ? ` · ${fd(l.o.invoiceDate)}` : ""}` },
                    {
                      l: "Invoice check",
                      v:
                        l.invoiceCheck === "Approved"
                          ? l.invoiceCheckedAt
                            ? `Approved · ${stamp(l.invoiceCheckedAt)}`
                            : "Approved (before the check was asked)"
                          : l.invoiceCheck === "Rejected"
                            ? `Rejected — ${l.invoiceCheckNote ?? ""}`
                            : "Waiting for the checker",
                    },
                  ]
                : []),
              ...(l.o.linkedFromOrderNo ? [{ l: "Moved out of", v: `Order ${l.o.linkedFromOrderNo}` }] : []),
              ...(next.length ? [{ l: "Continued on", v: next.map((n) => `Order ${n}`).join(", ") }] : []),
              { l: "Dispatch on", v: l.o.dispatchOn ? fd(l.o.dispatchOn) : "Not planned" },
              { l: "Standing instructions", v: l.si || "—", der: true },
              { l: "Area", v: l.delivery.area ?? "—", der: true },
              { l: "Type", v: l.type, der: true },
              { l: "Allocated", v: `${nf(l.allocated)} of ${nf(allocationTarget(l.boxed, l.boxes, l.o.qtyCans))} ${l.boxed ? "boxes" : "cans"} · ${l.allocations} batch code${l.allocations === 1 ? "" : "s"}`, der: true },
              { l: "Weight", v: l.weightKg == null ? "—" : `${nf(l.weightKg)} kg`, der: true },
              { l: "Price list", v: prices.listOf(l.billing.id)?.name ?? "None applies to the billing party", der: true },
              ...(ctx.powers.has("viewSalesRate") ? [{ l: "Rate 2 (live price list)", v: inr(prices.rateOf(l.billing.id, l.sku)) || "—", der: true }] : []),
              { l: "Freight charged to the customer", v: inr(l.o.transportCostPaise) },
              { l: "Party status", v: l.o.partyStatus ?? "—" },
              { l: "Remark / customer instructions", v: l.o.remark || "—" },
              ...(history.length ? [{ l: "Check history", v: history.map(reviewLine).join("\n"), der: true }] : []),
              ];
            }),
            actions: later(actions),
            /* The customer's view of the whole order — read when the tab opens, not for every row of the list. */
            ...(labels
              ? {}
              : (() => {
                  const tracking = { kind: "orderTracking", data: { orderNo: l.o.orderNo, hold: holdsOpen.get(l.o.orderNo)?.reason ?? null } };
                  if (!billed) return { panel: tracking };
                  const invoice = later(() => ({ kind: "orderInvoice", data: invoicePanelData(l.o.orderNo, live, ctx, l.o.transporter ?? l.delivery.p?.transporter ?? null) }));
                  /* On the checker's tab the invoice is what is opened for; elsewhere it is a tab beside tracking. */
                  return checking ? { panel: invoice, panels: [tracking] } : { panel: tracking, panels: later(() => [invoice.build()]) };
                })()),
            by: stampLine(l.by, l.o.createdAt),
          });
        }),
      };
    },
    ...lineHandlers(scope),
  };
}

/* ============================================================ handlers */

async function lines(ids: string[]): Promise<OrderLine[]> {
  const set = new Set(ids);
  return (await orderLines({ ids })).filter((l) => set.has(l.o.id));
}

/**
 * `guard` is the refusal, said again in the UPDATE itself. The checks callers
 * make are read before the write, so a Cancel racing Bill-it or Do-Verified
 * could cancel a line billed or dispatched a moment earlier; with the guard in
 * the WHERE such a line is skipped and said so.
 */
async function setMany(ctx: ErpContext, ids: string[], values: Partial<typeof erpOrders.$inferInsert>, action: string, msg: (n: number) => string, guard?: SQL): Promise<Result<unknown>> {
  if (!ids.length) return err("Nothing selected.");
  const done = (
    await db
      .update(erpOrders)
      .set({ ...values, updatedAt: new Date(), updatedById: ctx.user.id })
      .where(guard ? and(inArray(erpOrders.id, ids), guard) : inArray(erpOrders.id, ids))
      .returning({ id: erpOrders.id })
  ).map((r) => r.id);
  if (!done.length) return err("Not changed: those lines were billed, allocated or dispatched a moment ago. Refresh and look again.", "conflict");
  await erpAudit(ctx, action, "erp_order", done.join(","), null, values);
  await syncBookOrders(await orderNosOf(done));
  const missed = ids.length - done.length;
  return okVoid(msg(done.length) + (missed ? `. ${plural(missed)} not changed — billed, allocated or dispatched a moment ago` : ""));
}

/** A line nobody has dispatch-verified, and — for a Cancel — not billed and holding no batch codes. Mirrors `doStatus`'s refusals. */
const statusGuard = (status: string): SQL =>
  status === "Cancel"
    ? sql`not exists (select 1 from erp_order_details d where d.order_id = ${erpOrders.id}) and not exists (select 1 from erp_batch_codes b where b.order_id = ${erpOrders.id})`
    : sql`not exists (select 1 from erp_order_details d where d.order_id = ${erpOrders.id} and d.verification = 'Verified')`;

const plural = (n: number) => `${n} line${n === 1 ? "" : "s"}`;

/** Where a line's stock is counted: packed boxes for a boxed SKU, filled cans for a loose one. */
const stockKey = (l: OrderLine) => `${l.boxed ? "pack" : "fg"}|${l.sku.id}|${l.o.godownId}`;
const stillToAllocate = (l: OrderLine) => Math.max(0, allocationTarget(l.boxed, l.boxes, l.o.qtyCans) - l.allocated);

/**
 * READY IS REFUSED WITHOUT STOCK. A line is Ready only where its godown holds
 * the boxes (or cans) it needs, after what the lines already Ready and not yet
 * allocated will take — `readyStockCheck` is the rule. The lines that pass are
 * marked; each that fails is named with what it needs against what is there.
 */
/** The lines among these that the shelf cannot cover, each with the sentence that says so. */
async function stockShortfalls(asked: { l: OrderLine; need: number }[]): Promise<Map<string, string>> {
  /* What the lines already Ready will take: open work, by definition. */
  const all = await orderLines({ openWork: true });
  const onShelf = await fgLevelAvailable();
  const free = new Map(asked.map(({ l }) => [stockKey(l), onShelf(l.sku.id, l.boxed, l.o.godownId)]));
  const askedIds = new Set(asked.map(({ l }) => l.o.id));
  const reserved = new Map<string, number>();
  for (const l of all) if (l.o.status === "Ready" && !l.dispatched && !askedIds.has(l.o.id)) reserved.set(stockKey(l), (reserved.get(stockKey(l)) ?? 0) + stillToAllocate(l));
  const byId = new Map(asked.map(({ l }) => [l.o.id, l]));
  const out = new Map<string, string>();
  for (const a of readyStockCheck(asked.map(({ l, need }) => ({ id: l.o.id, key: stockKey(l), need })), free, reserved)) {
    if (a.ok) continue;
    const l = byId.get(a.id)!;
    out.set(a.id, `order ${l.o.orderNo} · ${l.sku.name} at ${l.godown} needs ${nf(a.need)} ${l.boxed ? "boxes" : "cans"}, ${nf(a.free)} in stock`);
  }
  return out;
}

async function doReady(ctx: ErpContext, ids: string[]) {
  const asked = (await lines(ids)).filter((l) => l.o.status !== "Ready");
  if (!asked.length) return err("Those lines are already Ready.", "rule_violation");
  /* PRD step 3: production starts on a VERIFIED order, so Ready waits for the back office. */
  const unverified = asked.filter((l) => l.o.orderCheck !== "Verified" || !lineCleared(l.o));
  const checkable = asked.filter((l) => l.o.orderCheck === "Verified" && lineCleared(l.o));
  const notVerified = [...new Map(unverified.map((l) => [l.o.orderNo, l.o.orderCheck !== "Verified" ? "is not verified by the back office yet" : `is not cleared: ${gateRefusal(l.o)?.toLowerCase()}`])).entries()].map(([n, why]) => `order ${n} ${why}`);
  if (!checkable.length) return err(`Not marked Ready: ${notVerified.join("; ")}.`, "rule_violation");
  const short = await stockShortfalls(checkable.map((l) => ({ l, need: stillToAllocate(l) })));
  const ok = checkable.filter((l) => !short.has(l.o.id)).map((l) => l.o.id);
  const why = [...[...short.values()].map((x) => `stock is not there: ${x}`), ...notVerified].join("; ");
  if (!ok.length) return err(`Not marked Ready: ${why}. Pack or move the stock first, then mark it Ready.`, "rule_violation");
  const res = await setMany(ctx, ok, { status: "Ready" }, "erp.order.ready", (n) => `Marked Ready · ${plural(n)}`);
  if (res.ok) await tellReadyToBill(ok);
  if (res.ok && why) return okVoid(`Marked Ready · ${plural(ok.length)}. Not marked — ${why}.`);
  return res;
}

/** PRD step 4: once every live line of an order is Ready, the back office is told its bill can be made. */
async function tellReadyToBill(ids: string[]) {
  const nos = await orderNosOf(ids);
  const whole = await orderLines({ orderNos: nos });
  const ready: OrderLine[] = [];
  for (const n of nos) {
    const live = whole.filter((l) => l.o.orderNo === n && l.o.status !== "Cancel");
    if (live.length && live.every((l) => l.o.status === "Ready" && !l.inDetails)) ready.push(live[0]);
  }
  if (!ready.length) return;
  const to = await holdersOf("requestBill");
  for (const l of ready) await tell("erp.order.ready_to_bill", "requesters", to, `Ready to bill · order ${l.o.orderNo}`, `${l.billing.name}: the material is Ready. Request its bill from Accounts.`, erpLink("toBill", {}));
}

/**
 * A STATUS MOVES EITHER WAY. Any line not yet dispatch-verified can be put at
 * any status, back as well as forward — the edit form always allowed it, and
 * the row and bulk actions now offer the same. Two checks stay because they
 * protect stock, not the order of steps: Ready needs the stock on the shelf
 * (`doReady`), and Cancel needs the line unbilled and its batch codes released,
 * since an allocated lot is counted out of stock until it is let go. Ready also
 * needs the order verified by the back office (PRD step 3).
 */
const STATUS_ACTION: Record<string, string> = { "Under Process": "underProcess", "Hold From Office": "hold", Cancel: "cancel" };
function statusActions(l: OrderLine, hold?: { prompt: NonNullable<ActionSpec["prompt"]>; open: OpenHold | null }): ActionSpec[] {
  const out: ActionSpec[] = [];
  if (l.o.status !== "Ready")
    out.push({
      id: "ready",
      l: "Ready",
      primary: l.o.status !== "Cancel" && l.o.orderCheck === "Verified",
      why: l.dispatched ? "It has been dispatch-verified" : l.o.orderCheck !== "Verified" ? "The back office has not verified the order yet" : "",
    });
  for (const st of ["Under Process", "Hold From Office", "Cancel"]) {
    if (l.o.status === st) continue;
    const why = l.dispatched
      ? "It has been dispatch-verified"
      : lockedByRequest(l.billRequest?.status, l.o.orderNo)
        ? "The bill is requested from Accounts"
      : st === "Cancel" && l.inDetails
        ? "It is billed; undo billing first"
        : st === "Cancel" && l.allocations
          ? "Release its batch codes first"
          : "";
    if (st === "Hold From Office" && hold) {
      out.push({ id: "hold", l: "Put order on hold", why: why || (hold.open ? `The order is already ${hold.open.kind === "hold" ? "on hold" : "marked delayed"}` : ""), prompt: hold.prompt } as ActionSpec);
      continue;
    }
    out.push({ id: STATUS_ACTION[st], l: st === "Cancel" ? "Cancel line" : st, why, impact: st === "Cancel" ? { kind: "erp-order-cancel", id: l.o.id } : undefined } as ActionSpec);
  }
  return out;
}
async function doStatus(ctx: ErpContext, ids: string[], status: string) {
  const ls = (await lines(ids)).filter((l) => l.o.status !== status);
  if (!ls.length) return err(`Those lines are already ${status}.`, "rule_violation");
  const refused: string[] = [];
  const ok: string[] = [];
  for (const l of ls) {
    const locked = lockedByRequest(l.billRequest?.status, l.o.orderNo);
    if (locked) {
      refused.push(locked.charAt(0).toLowerCase() + locked.slice(1));
      continue;
    }
    const why = l.dispatched
      ? "dispatch-verified"
      : status === "Cancel" && l.inDetails
        ? "billed — undo billing first"
        : status === "Cancel" && l.allocations
          ? "has batch codes — release them first"
          : "";
    if (why) refused.push(`order ${l.o.orderNo} · ${l.sku.name} is ${why}`);
    else ok.push(l.o.id);
  }
  if (!ok.length) return err(`Not changed: ${refused.join("; ")}.`, "rule_violation");
  const action = `erp.order.${STATUS_ACTION[status] ?? "status"}`;
  const res = await setMany(ctx, ok, { status }, action, (n) => `${plural(n)} ${status}`, statusGuard(status));
  /* Lines moved off Hold From Office by hand: once none of an order's live lines
     is held, its hold is over — closed in the history, so the customer's page
     never says "on hold" about an order being worked. */
  if (res.ok && status !== "Hold From Office") {
    const nos = [...new Set(ls.filter((l) => ok.includes(l.o.id) && l.o.status === "Hold From Office").map((l) => l.o.orderNo))];
    const open = await openHolds(nos);
    for (const [no, h] of open) {
      if (h.kind !== "hold") continue;
      const still = (await orderLines({ orderNos: [no] })).some((l) => l.o.status === "Hold From Office");
      if (!still) await closeHold(ctx.user.id, h.id, status === "Cancel" ? "Order cancelled." : "Preparation resumed.");
    }
    if (open.size) await syncOrderTracking(nos, { userId: ctx.user.id });
  }
  if (res.ok && refused.length) return okVoid(`${plural(ok.length)} ${status}. Not changed: ${refused.join("; ")}.`);
  return res;
}
const doUnder = (ctx: ErpContext, ids: string[]) => doStatus(ctx, ids, "Under Process");
/**
 * "Approved By Admin", the ERP's own check on a Pending customer — used only
 * while the ERP is not where orders are taken. With `erp.orders.live` on, the
 * order is in the Accounts approval queue instead and the answer arrives
 * through `afterBookDecision`; a second door here would be two approvals.
 */
async function doApprove(ctx: ErpContext, ids: string[]) {
  if (await erpOrdersLive()) return err("Accounts approve a new customer's order now, from their approval queue.", "rule_violation");
  if (!ctx.powers.has("approveParty")) return err("Only an admin or the office approves a pending party's order.", "not_permitted");
  /* With the ERP not yet the order book, an order the Order Hub made is approved here too. */
  return setMany(ctx, ids, { partyStatus: "Approved By Admin", accountsCheck: "Approved", accountsCheckedById: ctx.user.id, accountsCheckedAt: new Date() }, "erp.order.approveParty", (n) => `${plural(n)} approved`);
}

/** Every line of the orders these lines belong to — the unit the PRD's checks, bill and dispatch work on. */
async function wholeOrders(ids: string[]): Promise<Map<number, OrderLine[]>> {
  const nos = await orderNosOf(ids);
  const out = new Map<number, OrderLine[]>();
  for (const l of await orderLines({ orderNos: nos })) out.set(l.o.orderNo, [...(out.get(l.o.orderNo) ?? []), l]);
  return out;
}

/* --------------------------------------------- step 2: the back office's check */

async function doVerifyOrder(ctx: ErpContext, ids: string[]) {
  if (!ctx.powers.has("verifyOrders")) return err("The back office verifies orders: it needs the Verify orders power.", "not_permitted");
  const orders = await wholeOrders(ids);
  const done: number[] = [];
  const refused: string[] = [];
  for (const [no, order] of orders) {
    const live = order.filter((l) => l.o.status !== "Cancel");
    if (!live.length) refused.push(`order ${no} is cancelled`);
    else if (live.some((l) => l.inDetails)) refused.push(`order ${no} is already billed`);
    else if (live.every((l) => l.o.orderCheck === "Verified")) refused.push(`order ${no} is already verified`);
    else {
      await db.transaction(async (tx) => {
        await tx
          .update(erpOrders)
          .set({ orderCheck: "Verified", orderCheckedById: ctx.user.id, orderCheckedAt: new Date(), orderCheckNote: null, updatedAt: new Date(), updatedById: ctx.user.id })
          .where(inArray(erpOrders.id, live.map((l) => l.o.id)));
        await addReview(tx, ctx, no, "order", "verified", null, {
          billing: live[0].billing.name,
          delivery: live[0].delivery.name,
          lines: live.map((l) => ({ sku: l.sku.name, qty: l.o.qtyCans, rate: l.o.ratePaise, discount: l.o.discountBp })),
        });
      });
      await erpAudit(ctx, "erp.order.verify", "erp_order", String(no), { orderCheck: live[0].o.orderCheck }, { orderCheck: "Verified" });
      done.push(no);
    }
  }
  if (!done.length) return err(`Not verified: ${refused.join("; ")}.`, "rule_violation");
  /* Verified is confirmed: the customer's tracking link is made and the confirmation goes. */
  await syncOrderTracking(done, { userId: ctx.user.id });
  return okVoid(`Verified · order${done.length === 1 ? "" : "s"} ${done.join(", ")}${refused.length ? `. Not verified: ${refused.join("; ")}` : ""}`);
}


async function doCorrectOrder(ctx: ErpContext, id: string, values: Record<string, string>) {
  if (!ctx.powers.has("verifyOrders")) return err("The back office verifies orders: it needs the Verify orders power.", "not_permitted");
  const reason = text(values.reason);
  if (!reason) return fieldErr("reason", "Say what needs correcting");
  const [order] = [...(await wholeOrders([id])).values()];
  const live = (order ?? []).filter((l) => l.o.status !== "Cancel");
  if (!live.length) return err("That order has no live lines.", "not_found");
  if (live.some((l) => l.inDetails)) return err("The order is billed; the invoice checker sends it back now.", "rule_violation");
  const no = live[0].o.orderNo;
  await db.transaction(async (tx) => {
    await tx
      .update(erpOrders)
      .set({ orderCheck: "Correction", orderCheckedById: ctx.user.id, orderCheckedAt: new Date(), orderCheckNote: reason, updatedAt: new Date(), updatedById: ctx.user.id })
      .where(inArray(erpOrders.id, live.map((l) => l.o.id)));
    await addReview(tx, ctx, no, "order", "correction", reason);
  });
  await erpAudit(ctx, "erp.order.correction", "erp_order", String(no), null, { reason });
  await tell("erp.order.needs_correcting", "creator", [live[0].o.createdById], `Order ${no} needs correcting`, `${live[0].billing.name}: ${reason}`, erpLink("verifyOrders", {}), "warn");
  return okVoid(`Order ${no} sent back for correction`);
}

/* ------------------------------------------ customer tracking: holds and the invoice PDF */

const yes = (v: string | undefined) => (v ?? "Yes") !== "No";

/**
 * PUT ON HOLD (PRD §7): an order, never a line — every live line not yet
 * dispatched goes to Hold From Office, the status each had is remembered so
 * resolving puts it back, and the reason is kept with the sentence the
 * customer reads and the note they never do. Goods that have left are
 * Logistics' to report as a delay. One open hold per order.
 */
async function doPutOnHold(ctx: ErpContext, ids: string[], values: Record<string, string>): Promise<Result<unknown>> {
  const reason = reasonByLabel(text(values.reason) ?? "");
  if (!reason || reason.kind === "delay") return fieldErr("reason", "Pick the reason");
  const orders = await wholeOrders(ids);
  const open = await openHolds([...orders.keys()]);
  const done: number[] = [];
  const holdIds: string[] = [];
  const refused: string[] = [];
  for (const [no, order] of orders) {
    const live = order.filter((l) => l.o.status !== "Cancel");
    const here = live.filter((l) => !l.dispatched);
    if (!live.length) refused.push(`order ${no} is cancelled`);
    else if (!here.length) refused.push(`order ${no} has left the factory — report a delay on Logistics`);
    else if (open.get(no)) refused.push(`order ${no} is already on hold`);
    else if (lockedByRequest(order[0].billRequest?.status, no)) refused.push(lockedByRequest(order[0].billRequest?.status, no)!.replace(/^A/, "a"));
    else {
      const lineStatuses = Object.fromEntries(here.map((l) => [l.o.id, l.o.status]));
      let res: Result<{ holdId: string }> | null = null;
      await db.transaction(async (tx) => {
        res = await recordHold(
          ctx,
          no,
          { kind: "hold", reason: reason.code, customerText: text(values.customerText) ?? "", internalNote: text(values.internalNote), nextUpdateOn: text(values.nextUpdateOn), lineStatuses },
          tx as unknown as typeof db,
        );
        if (!res.ok) return;
        await tx
          .update(erpOrders)
          .set({ status: "Hold From Office", updatedAt: new Date(), updatedById: ctx.user.id })
          .where(inArray(erpOrders.id, here.map((l) => l.o.id)));
      });
      const r = res as Result<{ holdId: string }> | null;
      if (!r) continue;
      if (!r.ok) {
        if (orders.size === 1) return r;
        refused.push(`order ${no}: ${r.error}`);
        continue;
      }
      await erpAudit(ctx, "erp.order.hold", "erp_order", String(no), { lines: lineStatuses }, { reason: reason.code, customerText: values.customerText, internalNote: values.internalNote ?? null });
      done.push(no);
      holdIds.push(r.data.holdId);
    }
  }
  if (!done.length) return err(`Not put on hold: ${refused.join("; ")}.`, "rule_violation");
  await syncBookOrders(done);
  const told = { sent: 0, toSend: 0, skipped: 0, failed: 0 };
  for (const h of holdIds) {
    const o = await tellHold(h, ctx.user.id, yes(values.notify));
    if (o) for (const k of Object.keys(told) as (keyof typeof told)[]) told[k] += o[k];
  }
  return okVoid(`On hold · order${done.length === 1 ? "" : "s"} ${done.join(", ")}${refused.length ? `. Not held: ${refused.join("; ")}` : ""}${sendWords(told)}`);
}

/** Resolving puts each held line back where it was: Under Process, and Ready again where it was Ready and the stock is still on the shelf. */
async function doResolveHold(ctx: ErpContext, id: string, values: Record<string, string>): Promise<Result<unknown>> {
  const resolution = text(values.resolution);
  if (!resolution) return fieldErr("resolution", "Say what changed");
  const [order] = [...(await wholeOrders([id])).values()];
  if (!order?.length) return err("That line no longer exists.", "not_found");
  const no = order[0].o.orderNo;
  const h = (await openHolds([no])).get(no);
  if (!h) return err(`Order ${no} is not on hold.`, "rule_violation");
  /* A desk's hold is released by that desk, which checks it again (To Hold). */
  if (h.department === "accounts") return err(`Order ${no} is on hold with Accounts. They release it from Order approvals.`, "rule_violation");
  if (h.department === "production") return err(`Order ${no} is on hold with the Production Head. It is released from To Hold, back to the MRP check.`, "rule_violation");
  const held = order.filter((l) => l.o.status === "Hold From Office" && !l.dispatched && h.lineStatuses[l.o.id] && h.lineStatuses[l.o.id] !== "Hold From Office");
  const wasReady = held.filter((l) => h.lineStatuses[l.o.id] === "Ready").map((l) => l.o.id);
  let closed: Result<OpenHold> | null = null;
  await db.transaction(async (tx) => {
    closed = await closeHold(ctx.user.id, h.id, resolution, tx as unknown as typeof db);
    if (!closed.ok || !held.length) return;
    await tx
      .update(erpOrders)
      .set({ status: "Under Process", updatedAt: new Date(), updatedById: ctx.user.id })
      .where(inArray(erpOrders.id, held.map((l) => l.o.id)));
  });
  const c = closed as Result<OpenHold> | null;
  if (!c?.ok) return c ?? err("The hold could not be resolved.", "conflict");
  await erpAudit(ctx, "erp.order.holdResolved", "erp_order", String(no), { holdId: h.id }, { resolution });
  let ready = "";
  if (wasReady.length) {
    const r = await doReady(ctx, wasReady);
    ready = r.ok ? ` · ${r.message ?? "Ready again"}` : ` · left Under Process: ${r.error}`;
  } else await syncBookOrders([no]);
  const told = await tellHold(h.id, ctx.user.id, yes(values.notify));
  return okVoid(`Hold on order ${no} resolved${ready}${sendWords(told)}`);
}

/** The Tally invoice as a PDF, on a billed order — added later, or replaced. Replacing an approved invoice's is a correction (`finalInvoice`). */
async function doInvoiceFile(ctx: ErpContext, id: string, values: Record<string, string>): Promise<Result<unknown>> {
  const fileId = text(values.file);
  if (!fileId) return fieldErr("file", "Choose the invoice PDF");
  const [order] = [...(await wholeOrders([id])).values()];
  const billed = (order ?? []).filter((l) => l.inDetails && l.o.status !== "Cancel");
  if (!billed.length) return err("The order is not billed yet; Bill it takes the invoice PDF.", "rule_violation");
  const no = billed[0].o.orderNo;
  const had = await invoiceFileFor(no);
  if (had && finalInvoice(billed)) return err(`${FINAL_INVOICE}.`, "not_permitted");
  let bound = false;
  await db.transaction(async (tx) => {
    bound = await bindInvoiceFile(tx as unknown as typeof db, fileId, no, ctx.user.id);
  });
  if (!bound) return fieldErr("file", "That file could not be attached — upload it again.");
  await erpAudit(ctx, "erp.order.invoiceFile", "erp_order", String(no), had ? { file: had.id } : null, { file: fileId });
  await syncOrderTracking([no], { userId: ctx.user.id });
  return okVoid(`Invoice PDF ${had ? "replaced" : "added"} · order ${no}`);
}

/* ---------------------------------------------------- step 5: the bill */

/**
 * Every other live order already carrying this invoice number — one row per
 * order, with its party, its date and the number as it was SPELLED there.
 * `[[:space:]]` rather than a backslash class: inside a JS template literal a
 * backslash-s is cooked to a plain "s", so spaces were never stripped and
 * "MMI/26-27/ 900" did not match "MMI/26-27/900".
 */
/**
 * AN APPROVED INVOICE IS AN ADMINISTRATOR'S. Until its check passes the people
 * making it still correct it here; from then on every change — number, date,
 * GST, PDF, taking it back out of billing — is a correction with a reason and a
 * history, made from Admin Console → Invoices by whoever holds
 * `invoice.correct`. Neither Accounts nor the factory does.
 */
const finalInvoice = (ls: { inDetails: boolean; dispatched: boolean; invoiceCheck: string | null }[]) => ls.some((l) => l.inDetails && (l.dispatched || l.invoiceCheck === "Approved"));
const FINAL_INVOICE = "The invoice is approved, so only an administrator corrects or cancels it (Admin Console → Invoices)";

function changeInvoiceAction(l: OrderLine, final: boolean): ActionSpec {
  const prompt = invoicePrompt(`Change the invoice · order ${l.o.orderNo}`, "It has not been approved yet.", { invoiceNo: l.o.tallyBillNo ?? "", invoiceDate: l.o.invoiceDate ?? today() });
  return { id: "changeInvoice", l: "Change invoice", why: final ? FINAL_INVOICE : "", prompt };
}

/** The way to the correction form, for whoever may use it. */
const correctInvoiceLink = (orderNo: number): ActionSpec => ({ id: "correctInvoice", l: "Correct or cancel invoice", href: ADMIN.invoice(`erp:${orderNo}`) });

export async function invoiceHolders(except: number[], key: string): Promise<(InvoiceHolder & { spelled: string })[]> {
  const rows = (await db.execute(sql`
    select distinct on (o.order_no) o.order_no as n, o.billing_customer_id as "billingId", c.name as "billingName",
           o.invoice_date::text as "invoiceDate", o.tally_bill_no as spelled
      from erp_orders o join customers c on c.id = o.billing_customer_id
     where o.order_no not in ${except} and o.status <> 'Cancel'
       /* Billed orders only: Undo billing leaves the old number on the order, and it holds nothing. */
       and (o.entry_status = 'Done' or exists (select 1 from erp_order_details d where d.order_id = o.id))
       and upper(regexp_replace(coalesce(o.tally_bill_no, ''), '[[:space:]]', '', 'g')) = ${key}
     order by o.order_no
  `)) as unknown as { n: number; billingId: string; billingName: string; invoiceDate: string | null; spelled: string }[];
  return rows.map((r) => ({ orderNo: Number(r.n), billingId: r.billingId, billingName: r.billingName, invoiceDate: r.invoiceDate, spelled: r.spelled }));
}

/** "shared with order 8590" — said back when a number joins orders already on it. */
const sharedWith = (holders: InvoiceHolder[]) =>
  holders.length ? ` · shared with order${holders.length === 1 ? "" : "s"} ${holders.map((h) => h.orderNo).join(", ")}` : "";

function readInvoice(values: Record<string, string>): { no: string; key: string; date: string } | Result<never> {
  const no = text(values.invoiceNo);
  const key = invoiceKey(no);
  if (!no || !key) return fieldErr("invoiceNo", "The Tally invoice number is required");
  const date = text(values.invoiceDate);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return fieldErr("invoiceDate", "The invoice date is required");
  return { no, key, date };
}

/**
 * BILL IT: the office has made the bill in Tally, and records its number and
 * date against the WHOLE order, which then waits for the invoice check. One
 * order is one complete bill (rule 1) — but one Tally invoice may cover
 * SEVERAL orders for the same party, so a number already on another order is
 * accepted where that order has the same party and the same invoice date
 * (`invoiceShareRefusal`), and refused, naming it, where it does not. Several
 * orders can be billed onto one invoice at once from the bulk bar; it is all
 * of them or none.
 *
 * Each order still gets its own bill in the book (`syncBookOrders`), under the
 * Tally number for the first and `<tally>/ERP<order>` for the rest, because
 * outstanding, collections and allocation are all kept per bill.
 */
async function doBill(ctx: ErpContext, ids: string[], values: Record<string, string>, opts: { requests?: { ids: string[]; app: "erp" | "accounts" } } = {}) {
  const inv = readInvoice(values);
  if ("ok" in inv) return inv;
  const orders = [...(await wholeOrders(ids)).entries()];
  if (!orders.length) return err("That line no longer exists.", "not_found");
  const notBillable = billRefusal(orders);
  if (notBillable) return notBillable;
  const party = orders[0][1][0].billing;
  const nos = orders.map(([no]) => no);
  const holders = await invoiceHolders(nos, inv.key);
  const refusal = (await cancelledNumberRefusal(inv.no)) ?? invoiceShareRefusal(inv.no, party.id, inv.date, holders);
  if (refusal) return fieldErr("invoiceNo", refusal);
  /* Joining an invoice takes the number as it is already written, so the book
     sees one spelling — "mmi/26-27/ 900" would be a different bill number. */
  if (holders.length) inv.no = holders[0].spelled;
  const live = orders.flatMap(([, order]) => order.filter((l) => l.o.status !== "Cancel"));
  try {
  await db.transaction(async (tx) => {
    await tx
      .update(erpOrders)
      .set({ tallyBillNo: inv.no, invoiceDate: inv.date, entryStatus: "Done", updatedAt: new Date(), updatedById: ctx.user.id })
      .where(inArray(erpOrders.id, live.map((l) => l.o.id)));
    await tx
      .insert(erpOrderDetails)
      .values(live.map((l) => ({ orderId: l.o.id, invoiceCheck: "Pending", createdById: ctx.user.id, updatedById: ctx.user.id })))
      .onConflictDoNothing();
    /* The PDF is the invoice's: attached once, to the first order it covers; every order sharing the invoice shows it. */
    await bindInvoiceFile(tx as unknown as typeof db, text(values.invoiceFile), nos[0], ctx.user.id);
    /* Accounts confirming their requests: the request is closed in the same transaction as the bill, so neither is ever half-done. */
    if (opts.requests?.ids.length) {
      const closed = await tx
        .update(erpBillRequests)
        .set({ status: "billed", decidedById: ctx.user.id, decidedAt: new Date(), tallyBillNo: inv.no, invoiceDate: inv.date })
        .where(and(inArray(erpBillRequests.id, opts.requests.ids), inArray(erpBillRequests.status, ["requested", "in_progress"])))
        .returning({ id: erpBillRequests.id });
      if (closed.length !== opts.requests.ids.length) throw new BillRaceError();
    }
    for (const no of nos) {
      const mine = live.filter((l) => l.o.orderNo === no);
      await addReview(tx, ctx, no, "invoice", "submitted", `Invoice ${inv.no} of ${fd(inv.date)}`, {
        invoiceNo: inv.no,
        invoiceDate: inv.date,
        lines: mine.map((l) => ({ id: l.o.id, sku: l.sku.name, qty: l.o.qtyCans, rate: l.o.ratePaise, discount: l.o.discountBp })),
      });
    }
  });
  } catch (e) {
    if (e instanceof BillRaceError) return err("Somebody else confirmed, sent back or withdrew one of these requests a moment ago. Reload and look again.", "conflict");
    throw e;
  }
  await erpAudit(ctx, "erp.order.bill", "erp_order", live.map((l) => l.o.id).join(","), null, { invoiceNo: inv.no, invoiceDate: inv.date, orderNos: nos }, opts.requests?.app);
  await syncBookOrders(nos);
  const which = `order${nos.length === 1 ? "" : "s"} ${nos.join(", ")}`;
  await tell("erp.invoice.to_check", "checkers", await holdersOf("checkInvoices"), `Invoice to check · ${which}`, `${party.name}: invoice ${inv.no}, ${plural(live.length)}${sharedWith(holders)}.`, erpLink("invoiceCheck", {}));
  return okVoid(`${nos.length === 1 ? "Order" : "Orders"} ${nos.join(", ")} billed · invoice ${inv.no}${sharedWith(holders)}`);
}


class BillRaceError extends Error {}

/** Why these orders cannot be one bill — asked by Bill it, and asked BEFORE a voucher is sent to Tally, not after. */
function billRefusal(orders: Array<[number, OrderLine[]]>): Err | null {
  const refused: string[] = [];
  for (const [no, order] of orders) {
    if (order.some((l) => l.inDetails)) refused.push(`order ${no} is already billed`);
    else {
      const blockers = billBlockersFor(order);
      if (blockers.length) refused.push(`order ${no} needs ${blockers.join("; ")}`);
    }
  }
  if (refused.length) return err(`Not billed: ${refused.join("; ")}.`, "rule_violation");
  const party = orders[0][1][0].billing;
  const otherParty = orders.find(([, order]) => order[0].billing.id !== party.id);
  if (otherParty) return err(`One invoice is for one party: order ${orders[0][0]} is billed to ${party.name} and order ${otherParty[0]} to ${otherParty[1][0].billing.name}.`, "rule_violation");
  return null;
}

/**
 * What a voucher for these orders carries, line by line, off `billFigures` —
 * the same figures the bill here is made of. Null for a line with no rate
 * (Bill it refuses those anyway).
 */
function tallyLinesOf(live: OrderLine[]): TallyBillLine[] {
  return live.map((l) => {
    const f = billFigures({ type: l.type, qtyCans: l.o.qtyCans, litresPerCan: l.sku.litresPerCan, ratePaise: l.o.ratePaise, discountBp: l.o.discountBp, transportCostPaise: l.o.transportCostPaise, gstBp: l.gstBp ?? 1800 });
    return {
      productId: l.o.skuId,
      productName: l.sku.name,
      qty: l.o.qtyCans,
      grossPaise: f.amountPaise ?? 0,
      discountBp: l.o.discountBp ?? 0,
      discountPaise: f.discountedPaise ?? 0,
      transportPaise: l.o.transportCostPaise || 0,
      gstBp: l.gstBp ?? 1800,
    };
  });
}

/** The party, place and dispatch a voucher for these lines names — the billing party's GSTIN and state, the delivery party's transport. */
function tallyBillFacts(live: OrderLine[]) {
  const first = live[0];
  const d = first.delivery;
  return {
    customer: { id: first.billing.id, name: first.billing.name, gstin: first.billing.gstin ?? null, state: first.billing.p?.state ?? null },
    dispatch: {
      shippedBy: first.o.transporter ?? d.p?.transporter ?? null,
      destination: d.city ?? null,
      terms: [d.deliveryType, freightWord(d.freightTerm)].filter((t): t is string => !!t && !!t.trim()),
    },
  };
}

/** A bill with no GST is Mylac's, and Mylac's bills are not in this Tally company: those keep the typed number. */
const isMylacBill = (live: OrderLine[]) => live.every((l) => (l.gstBp ?? 1800) === 0);

/**
 * WHAT CONFIRM WOULD SEND TO TALLY for these requests — the Tally names it
 * would use and the ones still to link, the totals, and whether it is a bill
 * this Tally makes at all. Read by the Confirm dialog before anything is sent.
 */
export async function tallyBillPreview(requestIds: string[], isManager = false) {
  const rows = await openRequestsById(requestIds);
  const lineIds = rows.length ? (await db.select({ id: erpOrders.id }).from(erpOrders).where(inArray(erpOrders.orderNo, rows.map((r) => r.orderNo)))).map((r) => r.id) : [];
  const orders = lineIds.length ? [...(await wholeOrders(lineIds)).entries()] : [];
  const live = orders.flatMap(([, order]) => order.filter((l) => l.o.status !== "Cancel"));
  const config = await getConfig();
  const reach = await tallyReachNow(Date.now());
  const sends = await unfinishedSends();
  const mine = sends.find((w) => w.requestIds.some((id) => requestIds.includes(id))) ?? null;
  const openSend = mine ? { number: mine.number, status: mine.status, at: new Date(mine.at).toISOString() } : null;
  const createDefault = config["tally.createBills"];
  const prefix = billPrefix(String(config["tally.billNumberFormat"] ?? ""), calendarDate(new Date()));
  const shape = (p: { refusal: string | null; mylac: boolean; links: Awaited<ReturnType<typeof tallyLinksFor>> | null; customerId?: string }) => {
    const missingLinks = p.links ? (p.links.party.ledger ? 0 : 1) + p.links.items.filter((i) => i.problem).length : 0;
    /* Managers-only by hand (`tally.handBillsWhileOnline`): told up front, decided on Confirm with Tally asked live. */
    const handLimited = config["tally.handBillsWhileOnline"] === "managers" && !isManager && !p.mylac && missingLinks === 0;
    return { ...p, reach, openSend, createDefault, prefix, handLimited, opening: openingTab({ createDefault, mylac: p.mylac, reach: reach.state, missingLinks, unfinishedSend: !!openSend }) };
  };
  if (!live.length) return shape({ refusal: "These orders have no lines to bill.", mylac: false, links: null });
  const refusal = billRefusal(orders);
  if (isMylacBill(live)) return shape({ refusal: refusal?.error ?? null, mylac: true, links: null });
  if (live.some((l) => (l.gstBp ?? 1800) === 0)) return shape({ refusal: "Some lines carry GST and some do not: a Mahek Marketing India bill and a Mylac bill cannot be one invoice.", mylac: false, links: null });
  const facts = tallyBillFacts(live);
  const links = await tallyLinksFor(facts.customer, live.map((l) => ({ id: l.o.skuId, name: l.sku.name })));
  return shape({ refusal: refusal?.error ?? null, mylac: false, links, customerId: facts.customer.id });
}

/**
 * CONFIRM, CREATING THE BILL IN TALLY (`tally.createBills`). Every rule Bill
 * it asks is asked first; then the voucher is sent and Tally gives it the next
 * number; only then is the bill recorded here, with that number. If recording
 * fails after Tally made it, the write is marked `unrecorded` and the refusal
 * says which voucher now stands in Tally alone.
 */
async function confirmInTally(user: ErpContext["user"], rows: Awaited<ReturnType<typeof openRequestsById>>, lineIds: string[], values: Record<string, string>): Promise<Result & { invoiceNo?: string }> {
  const orders = [...(await wholeOrders(lineIds)).entries()];
  if (!orders.length) return err("That order no longer exists.", "not_found");
  const refusal = billRefusal(orders);
  if (refusal) return refusal;
  const live = orders.flatMap(([, order]) => order.filter((l) => l.o.status !== "Cancel"));
  if (live.some((l) => (l.gstBp ?? 1800) === 0)) return err("Some lines carry GST and some do not: a Mahek Marketing India bill and a Mylac bill cannot be one invoice.", "rule_violation");
  const facts = tallyBillFacts(live);
  const made = await createBillInTally({
    userId: user.id,
    requestIds: rows.map((r) => r.id),
    orderNos: orders.map(([no]) => no),
    customer: facts.customer,
    lines: tallyLinesOf(live),
    dispatch: facts.dispatch,
    date: calendarDate(new Date()),
  });
  if (!made.ok) return made;
  return recordTallyBill(user, rows, lineIds, made.data, values.invoiceFile ?? "", "Created in Tally as");
}

/** The voucher stands in Tally: record the bill here under its number, or say it now stands in Tally alone. */
async function recordTallyBill(user: ErpContext["user"], rows: { id: string }[], lineIds: string[], made: TallyBillMade, invoiceFile: string, said: string): Promise<Result & { invoiceNo?: string }> {
  const { writeId, number, date } = made;
  const res = await doBill(accountsCtx(user), lineIds, { invoiceNo: number, invoiceDate: date, invoiceFile }, { requests: { ids: rows.map((r) => r.id), app: "accounts" } });
  if (!res.ok) {
    await tallyBillUnrecorded(writeId, res.error);
    return err(`${number} WAS created in Tally, but the bill could not be recorded here: ${res.error} — ${number} now stands in Tally alone. Fix that and Confirm again (it records ${number}, it does not make another), or cancel ${number} in Tally. It is listed under Accounts → Tally.`, "conflict");
  }
  await tallyBillRecorded(writeId);
  return { ...res, invoiceNo: number, message: `${said} ${number} · ${res.message ?? "billed"}` };
}

/** Whoever asked for these bills hears they are billed — the same words whichever way it was made. */
async function tellBilled(rows: { requestedById: string | null; orderNo: number }[], invoiceNo: string) {
  const asked = [...new Set(rows.map((r) => r.requestedById).filter((x): x is string => !!x))];
  const nos = rows.map((r) => r.orderNo);
  await tell("erp.bill.billed", "requesters", asked, `Billed in Tally · order${nos.length === 1 ? "" : "s"} ${nos.join(", ")}`, `Accounts confirmed invoice ${invoiceNo}. It goes to the invoice check next.`, erpLink("invoiceCheck", {}));
}

/** The requests are open and nobody else is making them — asked by Confirm, Check Tally and a person's answer alike. */
async function openRequestsFor(user: ErpContext["user"], requestIds: string[]) {
  const rows = await openRequestsById(requestIds);
  if (rows.length !== requestIds.length || rows.some((r) => !isOpenRequest(r.status)))
    return err("One of these requests is no longer open: it was confirmed, sent back or withdrawn. Reload and look again.", "conflict");
  const other = rows.find((r) => r.status === "in_progress" && r.startedById && r.startedById !== user.id);
  if (other) return err(`Order ${other.orderNo}'s bill is being made by somebody else.`, "conflict");
  const lineIds = (await db.select({ id: erpOrders.id }).from(erpOrders).where(inArray(erpOrders.orderNo, rows.map((r) => r.orderNo)))).map((r) => r.id);
  if (!lineIds.length) return err("That order no longer exists.", "not_found");
  return { rows, lineIds };
}

/**
 * CHECK TALLY: a send for this bill got no answer. Tally's list settles it —
 * there, and the bill is recorded under that number; not there, and the send
 * is closed so either tab may be used. Never makes a voucher.
 */
export async function checkTallyBill(user: ErpContext["user"], requestIds: string[]): Promise<Result> {
  const got = await openRequestsFor(user, requestIds);
  if ("ok" in got) return got;
  const looked = await checkOpenSend(requestIds);
  if (!looked.ok) return looked;
  if (!looked.data.found) return okVoid("Not in Tally: that send made nothing. Confirm it again either way.");
  const res = await recordTallyBill(user, got.rows, got.lineIds, looked.data.found, "", "Found in Tally:");
  if (!res.ok) return res;
  await markMadeIn(got.rows.map((r) => r.id), "tally", null);
  await tellBilled(got.rows, res.invoiceNo ?? looked.data.found.number);
  return res;
}

/**
 * A PERSON'S ANSWER when Tally can't be asked whether an unanswered send
 * landed: they looked on the office PC. "It is there" records the bill under
 * that number; "it is not" frees it. Audited with their name.
 */
export async function answerTallyBill(user: ErpContext["user"], requestIds: string[], verdict: "in" | "out"): Promise<Result> {
  const got = await openRequestsFor(user, requestIds);
  if ("ok" in got) return got;
  const answered = await answerOpenSend(requestIds, verdict, user.name);
  if (!answered.ok) return answered;
  await erpAudit(accountsCtx(user), "erp.order.answerTallySend", "erp_order_no", got.rows.map((r) => r.orderNo).join(","), null, { verdict }, "accounts");
  if (!answered.data.send) return okVoid("Noted: not in Tally. Its number is free — confirm this bill again either way.");
  const res = await recordTallyBill(user, got.rows, got.lineIds, answered.data.send, "", "Recorded from Tally:");
  if (!res.ok) return res;
  await markMadeIn(got.rows.map((r) => r.id), "tally", null);
  await tellBilled(got.rows, res.invoiceNo ?? answered.data.send.number);
  return res;
}

async function markMadeIn(requestIds: string[], madeIn: "tally" | "hand", handReason: string | null) {
  await db.update(erpBillRequests).set({ madeIn, handReason }).where(inArray(erpBillRequests.id, requestIds));
}

/* --------------------------------------- step 5: asking Accounts for the bill */

/**
 * REQUEST BILL. The factory no longer makes the bill: it asks Accounts, who
 * make it in Tally and confirm it with the invoice number (`confirmBills`).
 * Each order is checked as Bill it checked it — the whole order, verified,
 * every line Ready, rates in, cleared — and a request already open is said,
 * not doubled (the unique index would refuse it anyway). Several at once is
 * several requests; whether they share a Tally invoice is Accounts' call.
 */
async function doRequestBill(ctx: ErpContext, ids: string[], values: Record<string, string>) {
  if (!ctx.powers.has("requestBill")) return err("Asking Accounts for a bill needs the Request bills power.", "not_permitted");
  const orders = [...(await wholeOrders(ids)).entries()];
  if (!orders.length) return err("That line no longer exists.", "not_found");
  const note = text(values.note);
  const refused: string[] = [];
  const asked: { no: number; party: string; lines: number }[] = [];
  for (const [no, order] of orders) {
    const live = order.filter((l) => l.o.status !== "Cancel");
    const r = order[0].billRequest;
    if (!live.length) refused.push(`order ${no} is cancelled`);
    else if (live.some((l) => l.inDetails)) refused.push(`order ${no} is already billed`);
    else if (isOpenRequest(r?.status)) refused.push(`order ${no} is already requested`);
    else {
      const blockers = billBlockersFor(order);
      if (blockers.length) refused.push(`order ${no} needs ${blockers.join("; ")}`);
      else asked.push({ no, party: live[0].billing.name, lines: live.length });
    }
  }
  if (!asked.length) return err(`Not requested: ${refused.join("; ")}.`, "rule_violation");
  const made: number[] = [];
  for (const a of asked) {
    const [row] = await db
      .insert(erpBillRequests)
      .values({ id: erpId("brq"), orderNo: a.no, note, requestedById: ctx.user.id })
      .onConflictDoNothing()
      .returning({ id: erpBillRequests.id });
    if (row) made.push(a.no);
    else refused.push(`order ${a.no} was requested by somebody else a moment ago`);
  }
  if (made.length) {
    await erpAudit(ctx, "erp.order.requestBill", "erp_order_no", made.join(","), null, { note });
    const told = asked.filter((a) => made.includes(a.no));
    await tellAccountsBillers(
      "erp.bill.requested",
      `Bill to make in Tally · ${told.length === 1 ? `order ${told[0].no}` : `${told.length} orders`}`,
      `${[...new Set(told.map((a) => a.party))].join(", ")}${note ? ` — “${note}”` : ""}`,
    );
  }
  if (!made.length) return err(`Not requested: ${refused.join("; ")}.`, "conflict");
  const said = `Bill requested from Accounts · order${made.length === 1 ? "" : "s"} ${made.join(", ")}`;
  return okVoid(refused.length ? `${said}. Not requested: ${refused.join("; ")}.` : said);
}

/** WITHDRAW: the factory takes its request back — only while nobody in Accounts has started it. */
async function doWithdrawBill(ctx: ErpContext, ids: string[]) {
  if (!ctx.powers.has("requestBill")) return err("Withdrawing a bill request needs the Request bills power.", "not_permitted");
  const orders = [...(await wholeOrders(ids)).entries()];
  const back: number[] = [];
  const refused: string[] = [];
  for (const [no, order] of orders) {
    const r = order[0].billRequest;
    if (r?.status === "in_progress") refused.push(`${r.startedBy ?? "Accounts"} started making order ${no}'s bill in Tally — ask them to send it back`);
    else if (r?.status !== "requested") refused.push(`order ${no} has no open bill request`);
    else {
      const done = await db
        .update(erpBillRequests)
        .set({ status: "withdrawn", decidedById: ctx.user.id, decidedAt: new Date() })
        .where(and(eq(erpBillRequests.id, r.id), eq(erpBillRequests.status, "requested")))
        .returning({ id: erpBillRequests.id });
      if (done.length) back.push(no);
      else refused.push(`Accounts started order ${no}'s bill a moment ago`);
    }
  }
  if (!back.length) return err(`Not withdrawn: ${refused.join("; ")}.`, "rule_violation");
  await erpAudit(ctx, "erp.order.withdrawBill", "erp_order_no", back.join(","));
  await tellAccountsBillers("erp.bill.withdrawn", `Bill request withdrawn · order${back.length === 1 ? "" : "s"} ${back.join(", ")}`, "The factory took it back; there is nothing to make in Tally for it.");
  const said = `Bill request withdrawn · order${back.length === 1 ? "" : "s"} ${back.join(", ")}`;
  return okVoid(refused.length ? `${said}. Not withdrawn: ${refused.join("; ")}.` : said);
}

/** The Accounts people who make bills: whoever holds the Accounts app with its Bills to make in Tally page. */
async function accountsBillers(): Promise<string[]> {
  const rows = (await db.execute(sql`select distinct a.user_id as id from app_access a join users u on u.id = a.user_id where a.app = 'accounts' and u.active`)) as unknown as { id: string }[];
  const { canOpenModule } = await import("@/lib/access");
  const out: string[] = [];
  for (const r of rows) if (await canOpenModule(r.id, "accounts.tally-bills")) out.push(r.id);
  return out;
}

async function tellAccountsBillers(key: "erp.bill.requested" | "erp.bill.withdrawn" | "erp.bill.undone", title: string, body: string, kind: "info" | "warn" = "info") {
  await tell(key, "billers", await accountsBillers().catch(() => []), title, body, "/accounts/tally-bills", kind);
}

/* ----------------------------------------- Accounts' side of the request */

export type BillRequestRow = {
  requestId: string;
  status: "requested" | "in_progress";
  orderNo: number;
  billingId: string;
  billingName: string;
  city: string | null;
  lines: { sku: string; qty: number; ratePaise: number | null; discountBp: number | null; amountPaise: number }[];
  /** The bill's total as Tally will print it: every line with GST, rounded to the rupee. */
  totalPaise: number;
  beforeGstPaise: number;
  gstPaise: number;
  roundOffPaise: number;
  note: string | null;
  requestedBy: string | null;
  requestedById: string | null;
  requestedAt: string;
  startedBy: string | null;
  startedById: string | null;
  startedAt: string | null;
  waitedMinutes: number;
  waited: string;
  /** Why it could not be billed now, if the order moved since it was asked (it would be refused at Confirm). */
  blockers: string[];
  dispatchOn: string | null;
  transporter: string | null;
};

/**
 * EVERY OPEN BILL REQUEST, oldest first — Accounts' Bills to make in Tally
 * page and its badge. Read off the open book like every working list, so the
 * page and the ERP's Bill requested tab cannot disagree about which orders
 * are waiting.
 */
export async function openBillRequests(nowMs: number): Promise<BillRequestRow[]> {
  const ls = (await orderLines({ openWork: true })).filter(isBillRequestedLine);
  if (!ls.length) return [];
  const nos = [...new Set(ls.map((l) => l.o.orderNo))];
  const whole = await linesOfOrders(ls, nos, false);
  const byNo = new Map<number, OrderLine[]>();
  for (const l of whole) byNo.set(l.o.orderNo, [...(byNo.get(l.o.orderNo) ?? []), l]);
  const starters = new Map<string, string | null>();
  const ids = [...new Set(ls.map((l) => l.billRequest!.id))];
  for (const r of await db.select({ id: erpBillRequests.id, by: erpBillRequests.startedById }).from(erpBillRequests).where(inArray(erpBillRequests.id, ids))) starters.set(r.id, r.by);
  const out: BillRequestRow[] = [];
  for (const no of nos) {
    const order = byNo.get(no) ?? [];
    const live = order.filter((l) => l.o.status !== "Cancel");
    const first = live[0];
    const r = first?.billRequest;
    if (!first || !r || !isOpenRequest(r.status)) continue;
    let exact = 0;
    let before = 0;
    const lines = live.map((l) => {
      const f = billFigures({ type: l.type, qtyCans: l.o.qtyCans, litresPerCan: l.sku.litresPerCan, ratePaise: l.o.ratePaise, discountBp: l.o.discountBp, transportCostPaise: l.o.transportCostPaise, gstBp: l.gstBp ?? 1800 });
      exact += f.finalPaise ?? 0;
      /* `discountedPaise` is the DISCOUNT, not what is left after it: read as the
         net it showed ₹0 for every line without one. The line is the amount
         less the discount; transport is taxed with it, so it is before GST too. */
      const net = (f.amountPaise ?? 0) - (f.discountedPaise ?? 0);
      before += net + (l.o.transportCostPaise || 0);
      return { sku: l.sku.name, qty: l.o.qtyCans, ratePaise: l.o.ratePaise, discountBp: l.o.discountBp, amountPaise: net };
    });
    const total = roundedTotal(exact);
    const mins = waitedMinutes(r.requestedAt.getTime(), nowMs);
    out.push({
      requestId: r.id,
      status: r.status as "requested" | "in_progress",
      orderNo: no,
      billingId: first.billing.id,
      billingName: first.billing.name,
      city: first.billing.city ?? null,
      lines,
      totalPaise: total,
      beforeGstPaise: before,
      gstPaise: Math.round(exact) - before,
      roundOffPaise: total - Math.round(exact),
      note: r.note,
      requestedBy: r.requestedBy,
      requestedById: r.requestedById,
      requestedAt: r.requestedAt.toISOString(),
      startedBy: r.startedBy,
      startedById: starters.get(r.id) ?? null,
      startedAt: r.startedAt?.toISOString() ?? null,
      waitedMinutes: mins,
      waited: waitedText(mins),
      blockers: billBlockersFor(order),
      dispatchOn: first.o.dispatchOn ?? null,
      transporter: first.o.transporter ?? first.delivery.p?.transporter ?? null,
    });
  }
  return out.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}

/** One Tally bill Accounts confirmed — orders billed together share it, so they are one row. */
export type BilledRequestRow = {
  requestIds: string[];
  orderNos: number[];
  billingId: string;
  billingName: string;
  invoiceNo: string;
  invoiceDate: string | null;
  /** The bill's total as Tally prints it: every line with GST, rounded to the rupee once for the whole invoice. */
  totalPaise: number;
  madeIn: "tally" | "hand" | null;
  handReason: string | null;
  confirmedBy: string | null;
  confirmedAt: string;
};

/**
 * EVERY BILL ACCOUNTS CONFIRMED IN A WINDOW — Bills to make in Tally › Billed
 * today. Read off the requests (who confirmed, when, how, why) and the
 * orders' own lines for the total, so it is the figure Tally was given.
 */
export async function billedRequestsBetween(from: Date, until: Date): Promise<BilledRequestRow[]> {
  const reqs = await db
    .select({
      id: erpBillRequests.id,
      orderNo: erpBillRequests.orderNo,
      invoiceNo: erpBillRequests.tallyBillNo,
      invoiceDate: erpBillRequests.invoiceDate,
      madeIn: erpBillRequests.madeIn,
      handReason: erpBillRequests.handReason,
      decidedAt: erpBillRequests.decidedAt,
      by: users.name,
    })
    .from(erpBillRequests)
    .leftJoin(users, eq(users.id, erpBillRequests.decidedById))
    .where(and(eq(erpBillRequests.status, "billed"), sql`${erpBillRequests.decidedAt} >= ${from.toISOString()}::timestamptz and ${erpBillRequests.decidedAt} < ${until.toISOString()}::timestamptz`));
  if (!reqs.length) return [];
  const byNo = new Map<number, OrderLine[]>();
  for (const l of await orderLines({ orderNos: [...new Set(reqs.map((r) => r.orderNo))] })) if (l.o.status !== "Cancel") byNo.set(l.o.orderNo, [...(byNo.get(l.o.orderNo) ?? []), l]);
  const exactOf = (no: number) =>
    (byNo.get(no) ?? []).reduce(
      (n, l) => n + (billFigures({ type: l.type, qtyCans: l.o.qtyCans, litresPerCan: l.sku.litresPerCan, ratePaise: l.o.ratePaise, discountBp: l.o.discountBp, transportCostPaise: l.o.transportCostPaise, gstBp: l.gstBp ?? 1800 }).finalPaise ?? 0),
      0,
    );
  /* Orders billed together carry one number: one row, its total rounded once, as the voucher is. */
  const groups = new Map<string, typeof reqs>();
  for (const r of reqs) {
    const k = r.invoiceNo ? r.invoiceNo.toUpperCase().replace(/\s+/g, "") : r.id;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const out: BilledRequestRow[] = [];
  for (const g of groups.values()) {
    const first = g[0];
    const party = byNo.get(first.orderNo)?.[0]?.billing;
    const last = g.reduce((m, r) => ((r.decidedAt?.getTime() ?? 0) > (m.decidedAt?.getTime() ?? 0) ? r : m), first);
    out.push({
      requestIds: g.map((r) => r.id),
      orderNos: g.map((r) => r.orderNo).sort((a, b) => a - b),
      billingId: party?.id ?? "",
      billingName: party?.name ?? "—",
      invoiceNo: first.invoiceNo ?? "",
      invoiceDate: first.invoiceDate,
      totalPaise: roundedTotal(g.reduce((n, r) => n + exactOf(r.orderNo), 0)),
      madeIn: first.madeIn === "tally" || first.madeIn === "hand" ? first.madeIn : null,
      handReason: first.handReason,
      confirmedBy: last.by,
      confirmedAt: (last.decidedAt ?? new Date(0)).toISOString(),
    });
  }
  return out.sort((a, b) => b.confirmedAt.localeCompare(a.confirmedAt));
}

/** How many bills Accounts have to make, and how long the oldest has waited — the sidebar badge. One indexed read, not the page's build. */
export async function openBillRequestCount(): Promise<{ n: number; oldestAt: Date | null }> {
  const [r] = (await db.execute(sql`
    select count(distinct r.order_no)::int as n, min(r.requested_at) as oldest from erp_bill_requests r
     where r.status in ('requested', 'in_progress')
       and exists (select 1 from erp_orders o where o.order_no = r.order_no and o.status <> 'Cancel')
       and not exists (select 1 from erp_orders o join erp_order_details d on d.order_id = o.id where o.order_no = r.order_no)
  `)) as unknown as { n: number; oldest: string | Date | null }[];
  return { n: Number(r?.n ?? 0), oldestAt: r?.oldest ? new Date(r.oldest) : null };
}

/** The ERP context an Accounts person acts with here: their own account, no ERP powers, and every write audited as Accounts. */
export function accountsCtx(user: ErpContext["user"]): ErpContext {
  return { user, actor: user, viewingAs: null, level: null, administrator: false, powers: new Set(), screens: new Set(), assignedGodowns: [], workingGodown: null, designation: null, department: null };
}

async function openRequestsById(ids: string[]) {
  if (!ids.length) return [];
  return db.select().from(erpBillRequests).where(inArray(erpBillRequests.id, ids));
}

/** START: "I am making this one in Tally", so two people never make the same bill. */
export async function startBills(user: ErpContext["user"], requestIds: string[]): Promise<Result> {
  const rows = await openRequestsById(requestIds);
  const taken = rows.filter((r) => r.status === "in_progress" && r.startedById !== user.id);
  const closed = rows.filter((r) => !isOpenRequest(r.status));
  if (!rows.length || closed.length === rows.length) return err("That request is no longer open: it was confirmed, sent back or withdrawn.", "conflict");
  const mine = rows.filter((r) => r.status === "requested").map((r) => r.id);
  if (mine.length) {
    await db
      .update(erpBillRequests)
      .set({ status: "in_progress", startedById: user.id, startedAt: new Date() })
      .where(and(inArray(erpBillRequests.id, mine), eq(erpBillRequests.status, "requested")));
    await erpAudit(accountsCtx(user), "erp.order.startBill", "erp_order_no", rows.filter((r) => mine.includes(r.id)).map((r) => r.orderNo).join(","), null, null, "accounts");
  }
  if (taken.length && !mine.length) return err(`Somebody else is already making order ${taken.map((r) => r.orderNo).join(", ")}'s bill.`, "conflict");
  return okVoid(`Making it in Tally · order${rows.length === 1 ? "" : "s"} ${rows.map((r) => r.orderNo).join(", ")}`);
}

/**
 * CONFIRM BILL: Accounts made it in Tally and give its number, date and PDF.
 * This is Bill it, done by Accounts — every check it made is made again here
 * (`doBill`), the requests close in the same transaction as the bill, and the
 * person confirming is recorded as the one who entered it, so they are not the
 * one who checks the invoice. Several requests for one party may share one
 * invoice (Bill together).
 */
export async function confirmBills(user: ErpContext["user"], requestIds: string[], values: Record<string, string>): Promise<Result> {
  const got = await openRequestsFor(user, requestIds);
  if ("ok" in got) return got;
  const { rows, lineIds } = got;
  const config = await getConfig();
  const mylac = isMylacBill(await linesOfRequests(lineIds));
  /* Two ways in (docs/agents/tally.md, "Two ways to confirm"): the tab the person chose, else the default. */
  const mode = values.mode === "tally" || values.mode === "hand" ? values.mode : config["tally.createBills"] && !mylac ? "tally" : "hand";
  if (mode === "tally") {
    if (mylac) return err("A Mylac bill (no GST) is not in this Tally company: make it there by hand and type its number.", "rule_violation");
    const r = await confirmInTally(user, rows, lineIds, values);
    if (!r.ok) return r;
    await markMadeIn(rows.map((x) => x.id), "tally", null);
    await tellBilled(rows, r.invoiceNo ?? "");
    return r;
  }

  /* BY HAND: Accounts made it in Tally and type its number. */
  const reason = mylac ? { text: values.handReason ? readHandReasonText(values) : "Mylac bill" } : readHandReason(values.handReason, values.handReasonOther, config["tally.createBills"]);
  if ("error" in reason) return fieldErr("handReason", reason.error);
  const gate = await handGate(user, mylac, lineIds, values.handReason, config["tally.handBillsWhileOnline"]);
  if (gate) return fieldErr("handReason", gate);
  const date = text(values.invoiceDate) ?? "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const late = handDateRefusal(date, calendarDate(new Date()));
    if (late) return fieldErr("invoiceDate", late);
  }
  const typed = text(values.invoiceNo) ?? "";
  const invoiceNo = typed && !mylac ? spellTypedNumber(typed, billPrefix(String(config["tally.billNumberFormat"] ?? ""), /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : calendarDate(new Date()))) : typed;
  const held = handNumberRefusal(invoiceNo, rows.map((r) => r.id), await unfinishedSends());
  if (held) return fieldErr("invoiceNo", held);
  const res = await doBill(accountsCtx(user), lineIds, { ...values, invoiceNo }, { requests: { ids: rows.map((r) => r.id), app: "accounts" } });
  if (!res.ok) return res;
  await markMadeIn(rows.map((x) => x.id), "hand", reason.text);
  if (reason.text) await erpAudit(accountsCtx(user), "erp.order.billByHand", "erp_order_no", rows.map((r) => r.orderNo).join(","), null, { invoiceNo, reason: reason.text }, "accounts");
  await tellBilled(rows, invoiceNo);
  return res;
}

/**
 * MANAGERS-ONLY BY HAND (`tally.handBillsWhileOnline`): the refusal, or null.
 * Asked of the Accounts manager's grant (`payment.confirm` — the decisions
 * that are that level's alone), the Tally links, and — only when nothing else
 * decides — Tally itself, live.
 */
async function handGate(user: ErpContext["user"], mylac: boolean, lineIds: string[], reason: string | undefined, policy: string): Promise<string | null> {
  if (policy !== "managers") return null;
  const isManager = await canFor(user, "payment.confirm");
  const missingLinks = isManager || mylac || reason === "already" ? 0 : await missingTallyLinks(await linesOfRequests(lineIds));
  const facts = { policy, isManager, mylac, missingLinks, reason };
  const first = handWhileOnlineRefusal({ ...facts, tallyAnswersNow: null });
  if (!first.needsProbe) return first.refusal;
  return handWhileOnlineRefusal({ ...facts, tallyAnswersNow: (await probeTallyHosts(3000)).some((p) => p.online) }).refusal;
}

/** How many of a bill's names — its party, its products — are not linked to Tally yet. */
async function missingTallyLinks(live: OrderLine[]): Promise<number> {
  if (!live.length) return 0;
  const links = await tallyLinksFor(tallyBillFacts(live).customer, live.map((l) => ({ id: l.o.skuId, name: l.sku.name })));
  return (links.party.ledger ? 0 : 1) + links.items.filter((i) => i.problem).length;
}

/** A reason on a Mylac bill, where it was given anyway. */
function readHandReasonText(values: Record<string, string>): string | null {
  const r = readHandReason(values.handReason, values.handReasonOther, false);
  return "error" in r ? null : r.text;
}

/** The live lines of these order lines' orders — to tell a Mylac bill before deciding how to confirm it. */
async function linesOfRequests(lineIds: string[]): Promise<OrderLine[]> {
  return [...(await wholeOrders(lineIds)).values()].flat().filter((l) => l.o.status !== "Cancel");
}

/** SEND BACK: Accounts cannot make this bill as asked — the reason goes to whoever requested it, and the order is Ready to bill again. */
export async function sendBackBills(user: ErpContext["user"], requestIds: string[], reason: string): Promise<Result> {
  const why = reason.trim();
  if (!why) return fieldErr("reason", "Say what needs fixing — the factory reads it.");
  const rows = (await openRequestsById(requestIds)).filter((r) => isOpenRequest(r.status));
  if (!rows.length) return err("That request is no longer open: it was confirmed, sent back or withdrawn.", "conflict");
  const other = rows.find((r) => r.status === "in_progress" && r.startedById && r.startedById !== user.id);
  if (other) return err(`Order ${other.orderNo}'s bill is being made by somebody else; they send it back.`, "conflict");
  await db
    .update(erpBillRequests)
    .set({ status: "sent_back", reason: why, decidedById: user.id, decidedAt: new Date() })
    .where(and(inArray(erpBillRequests.id, rows.map((r) => r.id)), inArray(erpBillRequests.status, ["requested", "in_progress"])));
  const nos = rows.map((r) => r.orderNo);
  await erpAudit(accountsCtx(user), "erp.order.sendBackBill", "erp_order_no", nos.join(","), null, { reason: why }, "accounts");
  const to = [...new Set(rows.map((r) => r.requestedById).filter((x): x is string => !!x))];
  await tell("erp.bill.sent_back", "requesters", to, `Bill sent back · order${nos.length === 1 ? "" : "s"} ${nos.join(", ")}`, `Accounts: “${why}”. Fix it and request the bill again.`, erpLink("toBill", {}), "warn");
  return okVoid(`Sent back to the factory · order${nos.length === 1 ? "" : "s"} ${nos.join(", ")}`);
}

/** Taking an order back out of billing, until it has been dispatch-verified. Its invoice check goes with it. */
async function doUnbill(ctx: ErpContext, ids: string[]) {
  const orders = await wholeOrders(ids);
  const back: OrderLine[] = [];
  const refused: string[] = [];
  for (const [no, order] of orders) {
    const billed = order.filter((l) => l.inDetails);
    if (!billed.length) continue;
    if (billed.some((l) => l.dispatched)) refused.push(`order ${no} has been dispatch-verified`);
    else if (finalInvoice(billed)) refused.push(`invoice ${billed[0].o.tallyBillNo ?? ""} on order ${no} is approved; an administrator cancels it (Admin Console → Invoices)`);
    else back.push(...billed);
  }
  if (!back.length) return err(refused.length ? `Not undone: ${refused.join("; ")}.` : "Only a billed order that has not been dispatch-verified goes back.", "rule_violation");
  const ids2 = back.map((l) => l.o.id);
  const nos = [...new Set(back.map((l) => l.o.orderNo))];
  await db.transaction(async (tx) => {
    await tx.delete(erpOrderDetails).where(inArray(erpOrderDetails.orderId, ids2));
    await tx.update(erpOrders).set({ entryStatus: "Not Done", updatedAt: new Date(), updatedById: ctx.user.id }).where(inArray(erpOrders.id, ids2));
    for (const n of nos) await addReview(tx, ctx, n, "invoice", "reset", "Billing undone");
  });
  await erpAudit(ctx, "erp.order.unbill", "erp_order", ids2.join(","));
  await syncBookOrders(nos);
  /* An order Accounts billed on request goes back to THEM, not to Ready to
     bill: the Tally bill exists, and only Accounts can cancel or reuse it. */
  const reopened = await db
    .update(erpBillRequests)
    .set({ status: "requested", startedById: null, startedAt: null, decidedById: null, decidedAt: null, note: sql`case when coalesce(${erpBillRequests.note}, '') = '' then 'Billing undone in the ERP: cancel or reuse the Tally bill' else ${erpBillRequests.note} || ' · Billing undone in the ERP: cancel or reuse the Tally bill' end` })
    .where(and(inArray(erpBillRequests.orderNo, nos), eq(erpBillRequests.status, "billed"), sql`${erpBillRequests.id} in (select distinct on (order_no) id from erp_bill_requests where order_no in ${nos} order by order_no, requested_at desc)`))
    .returning({ orderNo: erpBillRequests.orderNo, bill: erpBillRequests.tallyBillNo });
  if (reopened.length)
    await tellAccountsBillers(
      "erp.bill.undone",
      `Billing undone · order${reopened.length === 1 ? "" : "s"} ${reopened.map((r) => r.orderNo).join(", ")}`,
      `The ERP took ${reopened.map((r) => r.bill ?? "the bill").join(", ")} back out of billing. Cancel it in Tally or confirm it again.`,
      "warn",
    );
  return okVoid(`Order${nos.length === 1 ? "" : "s"} ${nos.join(", ")} back out of billing`);
}

/**
 * CHANGE INVOICE changes the INVOICE, so where the old number is shared it
 * moves every order on it — one Tally document has one number and one date,
 * and correcting it on one order would leave the others disagreeing. Taking a
 * single order off a shared invoice is Undo billing, then Bill it again.
 *
 * ONCE APPROVED it is an administrator's correction (`finalInvoice`), made
 * from Admin Console → Invoices. The transport record and the bill request hold
 * their own copy of the number, so those move with it.
 */
async function doChangeInvoice(ctx: ErpContext, id: string, values: Record<string, string>) {
  const inv = readInvoice(values);
  if ("ok" in inv) return inv;
  const [order] = [...(await wholeOrders([id])).values()];
  const billed = (order ?? []).filter((l) => l.inDetails);
  if (!billed.length) return err("The order is not billed; Bill it records the invoice.", "rule_violation");
  const no = billed[0].o.orderNo;
  const party = billed[0].billing;
  const oldKey = invoiceKey(billed[0].o.tallyBillNo);
  const sharing = oldKey ? (await invoiceHolders([no], oldKey)).filter((h) => h.billingId === party.id).map((h) => h.orderNo) : [];
  const byNo = new Map<number, OrderLine[]>([[no, order]]);
  if (sharing.length) for (const l of await orderLines({ orderNos: sharing })) byNo.set(l.o.orderNo, [...(byNo.get(l.o.orderNo) ?? []), l]);
  if (finalInvoice([...byNo.values()].flat())) return err(`${FINAL_INVOICE}.`, "not_permitted");
  const nos = [...byNo.keys()];
  const refusal = (await cancelledNumberRefusal(inv.no)) ?? invoiceShareRefusal(inv.no, party.id, inv.date, await invoiceHolders(nos, inv.key));
  if (refusal) return fieldErr("invoiceNo", refusal);
  const before = new Map(nos.map((n) => [n, invoiceSnapshot(byNo.get(n)!)]));
  await db
    .update(erpOrders)
    .set({ tallyBillNo: inv.no, invoiceDate: inv.date, updatedAt: new Date(), updatedById: ctx.user.id })
    .where(inArray(erpOrders.id, [...byNo.values()].flat().filter((l) => l.inDetails).map((l) => l.o.id)));
  if (oldKey) {
    await db.execute(sql`update erp_transports set bill_no = ${inv.no}
       where order_no in ${nos} and upper(regexp_replace(coalesce(bill_no, ''), '[[:space:]]', '', 'g')) = ${oldKey}`);
    await db.execute(sql`update erp_bill_requests set tally_bill_no = ${inv.no}, invoice_date = ${inv.date}
       where order_no in ${nos} and upper(regexp_replace(coalesce(tally_bill_no, ''), '[[:space:]]', '', 'g')) = ${oldKey}`);
  }
  const was = before.get(no)!;
  await erpAudit(ctx, "erp.order.invoice", "erp_order", nos.join(","), { invoiceNo: was.invoiceNo, invoiceDate: was.invoiceDate }, { invoiceNo: inv.no, invoiceDate: inv.date, orderNos: nos });
  for (const n of nos) await reopenInvoiceCheck(ctx, n, before.get(n)!);
  /* Accounts allow one bill per number, so orders sharing an invoice have one
     bill under it and the rest suffixed. The bill holding the plain number is
     written first, or a rename would hand it to a different order. */
  const plain = (await db.execute(sql`
    select external_ref as ref from bills
     where external_ref in ${nos.map((n) => `ERPBILL-${n}`)} and bill_no not like '%/ERP%'`)) as unknown as { ref: string }[];
  const holds = new Set(plain.map((p) => p.ref));
  await syncBookOrders([...nos].sort((a, b) => Number(holds.has(`ERPBILL-${b}`)) - Number(holds.has(`ERPBILL-${a}`)) || a - b));
  return okVoid(nos.length === 1 ? `Invoice on order ${no} is now ${inv.no}` : `Invoice on orders ${nos.join(", ")} is now ${inv.no}`);
}

/* ---------------------------------------- step 6: the independent invoice check */

async function invoiceForCheck(ctx: ErpContext, id: string): Promise<{ no: number; billed: OrderLine[]; order: OrderLine[] } | Result<never>> {
  if (!ctx.powers.has("checkInvoices")) return err("The invoice checker approves invoices: it needs the Check invoices power.", "not_permitted");
  const [order] = [...(await wholeOrders([id])).values()];
  const billed = (order ?? []).filter((l) => l.inDetails && l.o.status !== "Cancel");
  if (!billed.length) return err("That order is not billed.", "rule_violation");
  if (billed.some((l) => l.dispatched)) return err("The order has been dispatch-verified.", "rule_violation");
  /* PRD step 6 and §8: the checker is not the person who entered the bill. */
  if (!ctx.administrator && billed.some((l) => l.billedById === ctx.user.id)) return err("You entered this bill, so somebody else checks it.", "not_permitted");
  return { no: billed[0].o.orderNo, billed, order: order! };
}

async function doApproveInvoice(ctx: ErpContext, id: string) {
  const got = await invoiceForCheck(ctx, id);
  if ("ok" in got) return got;
  if (got.billed.every((l) => l.invoiceCheck === "Approved")) return err("That invoice is already approved.", "rule_violation");
  if (!(await invoiceFileFor(got.no))) return err("Add the invoice PDF first — an invoice is checked against its PDF.", "rule_violation");
  await db.transaction(async (tx) => {
    await tx
      .update(erpOrderDetails)
      .set({ invoiceCheck: "Approved", invoiceCheckedById: ctx.user.id, invoiceCheckedAt: new Date(), invoiceCheckNote: null, updatedAt: new Date(), updatedById: ctx.user.id })
      .where(inArray(erpOrderDetails.orderId, got.billed.map((l) => l.o.id)));
    await addReview(tx, ctx, got.no, "invoice", "approved", null, invoiceSnapshot(got.order) as unknown as Record<string, unknown>);
  });
  await erpAudit(ctx, "erp.invoice.approve", "erp_order", String(got.no));
  await syncOrderTracking([got.no], { userId: ctx.user.id });
  return okVoid(`Invoice ${got.billed[0].o.tallyBillNo ?? ""} approved · order ${got.no} can be dispatched`);
}

async function doRejectInvoice(ctx: ErpContext, id: string, values: Record<string, string>) {
  const reason = text(values.reason);
  if (!reason) return fieldErr("reason", "Say why the invoice is rejected");
  const got = await invoiceForCheck(ctx, id);
  if ("ok" in got) return got;
  await db.transaction(async (tx) => {
    await tx
      .update(erpOrderDetails)
      .set({ invoiceCheck: "Rejected", invoiceCheckedById: ctx.user.id, invoiceCheckedAt: new Date(), invoiceCheckNote: reason, updatedAt: new Date(), updatedById: ctx.user.id })
      .where(inArray(erpOrderDetails.orderId, got.billed.map((l) => l.o.id)));
    await addReview(tx, ctx, got.no, "invoice", "rejected", reason, invoiceSnapshot(got.order) as unknown as Record<string, unknown>);
  });
  await erpAudit(ctx, "erp.invoice.reject", "erp_order", String(got.no), null, { reason });
  await tell(
    "erp.invoice.rejected",
    "billers",
    got.billed.map((l) => l.billedById),
    `Invoice rejected · order ${got.no}`,
    `${got.billed[0].billing.name}, invoice ${got.billed[0].o.tallyBillNo ?? ""}: ${reason}`,
    erpLink("invoiceCheck", {}),
    "warn",
  );
  return okVoid(`Invoice on order ${got.no} rejected and returned for correction`);
}

/* ------------------------------------- rule 2: goods that go later, on a new order */


/** What the Invoice tab is handed with the row: the order's lines (rates only where the person may see them) and its transporter. */
function invoicePanelData(orderNo: number, live: OrderLine[], ctx: ErpContext, transporter: string | null) {
  const rate = ctx.powers.has("viewSalesRate");
  const disc = ctx.powers.has("viewSalesAmounts");
  return {
    orderNo,
    transporter: transporter && transporter !== "—" ? transporter : null,
    lines: live.map((x) => ({ sku: x.sku.name, qty: x.o.qtyCans, rate: rate ? x.o.ratePaise : null, discount: disc && x.o.discountBp != null ? x.o.discountBp / 100 : null })),
  };
}

function lineHandlers(scope: Scope): Pick<ScreenModule, "actions" | "bulk" | "forms" | "formLoaders"> {
  return {
    bulk: {
      verifyOrder: (ctx, ids) => doVerifyOrder(ctx, ids),
      unverifyOrder: async () => err("Verification is not undone: the order has its order number. Cancel it and take a new order instead.", "rule_violation"),
      ready: (ctx, ids) => doReady(ctx, ids),
      underProcess: (ctx, ids) => doUnder(ctx, ids),
      hold: (ctx, ids, values) => doPutOnHold(ctx, ids, values ?? {}),
      async cancel(ctx, ids, values) {
        const refusal = await confirmImpact("erp-order-cancel", impactBatchKey(ids), readConfirmation(values));
        return refusal ?? doStatus(ctx, ids, "Cancel");
      },
      async unbill(ctx, ids, values) {
        const refusal = await confirmImpact("erp-order-unbill", impactBatchKey(ids), readConfirmation(values));
        return refusal ?? doUnbill(ctx, ids);
      },
      approve: (ctx, ids) => doApprove(ctx, ids),
      requestBill: (ctx, ids, values) => doRequestBill(ctx, ids, values ?? {}),
      withdrawBill: (ctx, ids) => doWithdrawBill(ctx, ids),
      bill: async () => err("Accounts make bills now: use Request bill, and they confirm it on Bills to make in Tally.", "rule_violation"),
    },
    actions: {
      verifyOrder: (ctx, id) => doVerifyOrder(ctx, [id]),
      unverifyOrder: async () => err("Verification is not undone: the order has its order number. Cancel it and take a new order instead.", "rule_violation"),
      correctOrder: (ctx, id, values) => doCorrectOrder(ctx, id, values),
      ready: (ctx, id) => doReady(ctx, [id]),
      underProcess: (ctx, id) => doUnder(ctx, [id]),
      hold: (ctx, id, values) => doPutOnHold(ctx, [id], values ?? {}),
      resolveHold: (ctx, id, values) => doResolveHold(ctx, id, values ?? {}),
      invoiceFile: (ctx, id, values) => doInvoiceFile(ctx, id, values ?? {}),
      async cancel(ctx, id, values) {
        const refusal = await confirmImpact("erp-order-cancel", id, readConfirmation(values));
        return refusal ?? doStatus(ctx, [id], "Cancel");
      },
      requestBill: (ctx, id, values) => doRequestBill(ctx, [id], values ?? {}),
      withdrawBill: (ctx, id) => doWithdrawBill(ctx, [id]),
      bill: async () => err("Accounts make bills now: use Request bill, and they confirm it on Bills to make in Tally.", "rule_violation"),
      async unbill(ctx, id, values) {
        const refusal = await confirmImpact("erp-order-unbill", id, readConfirmation(values));
        return refusal ?? doUnbill(ctx, [id]);
      },
      changeInvoice: (ctx, id, values) => doChangeInvoice(ctx, id, values),
      approveInvoice: (ctx, id) => doApproveInvoice(ctx, id),
      rejectInvoice: (ctx, id, values) => doRejectInvoice(ctx, id, values),
      moveOut: async () => err("Goods, cans, prices and parties are changed with Edit order (the Production Head, or whoever holds Edit orders), until it is billed.", "rule_violation"),
      approve: (ctx, id) => doApprove(ctx, [id]),
      async delete(ctx, id, values) {
        const [l] = await lines([id]);
        if (!l) return err("That line no longer exists.", "not_found");
        if (l.inDetails) return err("A billed line is not deleted; undo its billing first.", "rule_violation");
        const locked = lockedByRequest(l.billRequest?.status, l.o.orderNo);
        if (locked) return err(`${locked}.`, "rule_violation");
        if (l.allocations) return err("Release its batch codes first; they hold stock.", "rule_violation");
        /* Also refuses — as a sentence, not a foreign-key error — a line a box
           was scanned against, a dispatch override names, or a return came back on. */
        const refusal = await confirmImpact("erp-order-line", id, readConfirmation(values));
        if (refusal) return refusal;
        await db.transaction(async (tx) => {
          /* Mahek Plus's retired follow-up remark held the line by a foreign
             key, so a line that carried one could never be deleted at all. */
          await tx.delete(erpFollowups).where(eq(erpFollowups.orderId, id));
          await dropLineStickers(tx, [id]);
          await tx.delete(erpOrders).where(eq(erpOrders.id, id));
        });
        await erpAudit(ctx, "erp.order.delete", "erp_order", id, l.o, null);
        await reopenOrderCheck(ctx, l.o.orderNo, `${l.sku.name} deleted`);
        await syncBookOrders([l.o.orderNo]);
        return okVoid("Line deleted");
      },
    },
    formLoaders: {
      edit: editForm,
      editOrder: editOrderForm,
      allocate: allocateForm,
    },
    forms: {
      ...(scope === "orders" ? { new: (ctx, h, ls) => saveOrder(ctx, h, ls) } : {}),
      more: async () => err("Goods, cans, prices and parties are changed with Edit order (the Production Head, or whoever holds Edit orders), until it is billed.", "rule_violation"),
      edit: (ctx, h, _l, id) => saveEdit(ctx, h, id),
      editOrder: (ctx, h, ls, id) => saveEditOrder(ctx, h, ls, id),
      allocate: (ctx, h, _l, id) => saveAllocation(ctx, h, id),
    },
  };
}

/**
 * The billing party a form names: a shared name's own label, or a name. A bare
 * name two accounts carry is refused rather than guessed between.
 */
async function partyByName(name: string | null): Promise<Result<CustomerRow | null>> {
  if (!name) return { ok: true, data: null };
  const shared = await sharedPartyLabels();
  const id = idOfLabel(shared, name);
  const found = await loadCustomers(id ? eq(customers.id, id) : eq(customers.name, name));
  if (!id && found.filter((p) => shared.has(p.id)).length > 1) return fieldErr("billing", sharedRefusal(name));
  return { ok: true, data: found[0] ?? null };
}

const sharedRefusal = (name: string) => `More than one party is named "${name}". Pick the one with the right city from the list.`;

/**
 * Third-party shops: delivered to, billed through a distributor. They are
 * mostly leads with no dispatch profile, so the party book leaves them out —
 * but they are exactly who a delivery party usually is.
 */
async function thirdPartyShops(): Promise<CustomerRow[]> {
  return (await loadCustomers(eq(customers.thirdParty, true), { any: true })).filter((p) => partyStatus(p) !== "Deactive");
}

function withShops(names: string[], shops: string[]): string[] {
  return [...new Set([...names, ...shops])].sort((a, b) => a.localeCompare(b));
}

/**
 * The delivery party a form names. Read from the whole book, not just the
 * party book, preferring an account we invoice and then a third-party shop
 * where two records share a name. Blank means the billing party; a name that
 * matches nobody is refused rather than quietly becoming the billing party.
 */
async function deliveryByName(name: string | null, fallback: CustomerRow): Promise<Result<CustomerRow>> {
  if (!name) return { ok: true, data: fallback };
  const shared = await sharedPartyLabels();
  const id = idOfLabel(shared, name);
  if (id) {
    const [one] = await loadCustomers(eq(customers.id, id), { any: true });
    if (one && partyStatus(one) !== "Deactive") return { ok: true, data: one };
  }
  const rank = (p: CustomerRow) => (p.kind === "customer" ? 0 : p.thirdParty ? 1 : 2);
  const live = (await loadCustomers(eq(customers.name, name), { any: true })).filter((c) => partyStatus(c) !== "Deactive").sort((a, b) => rank(a) - rank(b));
  if (live.filter((c) => shared.has(c.id)).length > 1) return fieldErr("delivery", sharedRefusal(name));
  const [p] = live;
  return p ? { ok: true, data: p } : fieldErr("delivery", `No party named "${name}". Pick one from the list, or leave it blank to deliver to the billing party.`);
}

/**
 * WHO MAY TAKE WHAT OFF A PRICE ON THIS FORM — the CRM's rule, asked of the ERP
 * grant. `pricing.associateMaxDiscountBp` for an associate, the manager's
 * ceiling for an ERP manager, and everything for an ERP administrator, exactly
 * as `discountAuthority` answers the CRM's call panel. A typed rate under the
 * list is a discount too (`lineAuthority`), so typing ₹90 for a ₹100 list rate
 * is refused wherever 10% off would be.
 */
type PriceAuthority = { level: DiscountLevel; ceilings: { associateMaxBp: number; managerMaxBp: number } };

async function priceAuthorityOf(ctx: ErpContext): Promise<PriceAuthority> {
  const config = await getConfig();
  return {
    level: ctx.administrator ? "admin" : (ctx.level ?? "associate"),
    ceilings: { associateMaxBp: config["pricing.associateMaxDiscountBp"], managerMaxBp: config["pricing.managerMaxDiscountBp"] },
  };
}

type PriceDecision = { listRatePaise: number | null; rateSetById: string | null; rateSetAt: Date | null; discountAuthorisedById: string | null };

/** One line's rate and discount, allowed or refused, with whose decision it was. */
function decidePrice(
  ctx: ErpContext,
  authority: PriceAuthority,
  line: { listRatePaise: number | null; ratePaise: number | null; discountBp: number | null },
): { ok: true; values: PriceDecision } | { ok: false; field: "rate" | "discount"; reason: string } {
  const verdict = lineAuthority(line, authority.level, authority.ceilings);
  if (!verdict.allowed) {
    /* On the discount where the discount alone is too much; on the rate where the typed rate is what took it over. */
    const discountAlone = lineAuthority({ ...line, ratePaise: line.listRatePaise }, authority.level, authority.ceilings);
    return { ok: false, field: !discountAlone.allowed || !verdict.rateOverridden ? "discount" : "rate", reason: verdict.reason ?? "That price is below what you may give on your own." };
  }
  return {
    ok: true,
    values: {
      listRatePaise: line.listRatePaise,
      rateSetById: verdict.rateOverridden ? ctx.user.id : null,
      rateSetAt: verdict.rateOverridden ? new Date() : null,
      discountAuthorisedById: verdict.needsAuthority ? ctx.user.id : null,
    },
  };
}

export async function saveOrder(ctx: ErpContext, h: Record<string, string>, ls: Record<string, string>[], editTo?: { id: string; toNo: number }): Promise<Result<unknown>> {
  const godownId = await godownIdByName(text(h.godown));
  if (!godownId) return fieldErr("godown", "Godown is required");
  const asked = await partyByName(text(h.billing));
  if (!asked.ok) return asked;
  const billing = asked.data;
  if (billing && billing.thirdParty) return fieldErr("billing", `${billing.name} ${THIRD_PARTY_NOT_BILLED}`);
  if (!billing) return fieldErr("billing", "Billing party is required");
  if (partyStatus(billing) === "Deactive") return fieldErr("billing", "This party is deactivated");
  /* A draft read off a WhatsApp message came by WhatsApp, whatever the form was sent with. */
  const source = text(h.source) ?? (text(h.inboxId) ? "WhatsApp" : null);
  const takenSource = !!editTo && !!source && (TAKEN_SOURCES as readonly string[]).includes(source);
  if (!source || (!(ORDER_SOURCES as readonly string[]).includes(source) && !takenSource)) return fieldErr("source", "Say how the order was received");
  const named = await deliveryByName(text(h.delivery), billing);
  if (!named.ok) return named;
  const delivery = named.data;
  if (!ls.length) return err("Add at least one SKU.");
  const [skus, prices] = await Promise.all([skuCatalogue(), priceBook([billing.id])]);
  const byName = new Map([...skus.values()].map((s) => [s.name, s]));
  /* A TO being edited keeps a retired product it already carries. */
  const onTo = new Set(editTo ? ((await db.execute(sql`select sku_id as id from erp_order_intake_lines where intake_id = ${editTo.id}`)) as unknown as { id: string }[]).map((r) => r.id) : []);
  /* The order is priced as of its own date, not today's (a back-dated order across a revision). */
  const orderDate = text(h.date) ?? today();
  const seeRate = ctx.powers.has("viewSalesRate");
  const seeAmounts = ctx.powers.has("viewSalesAmounts");
  const authority = await priceAuthorityOf(ctx);
  const parsed: ({ sku: Sku; qty: number; rate: number | null; discount: number | null; remark: string | null } & PriceDecision)[] = [];
  for (let i = 0; i < ls.length; i++) {
    const l = ls[i];
    const sku = byName.get(l.sku ?? "");
    if (!sku) return fieldErr(`l${i}.sku`, "Pick an SKU");
    if (sku.retired && !onTo.has(sku.id)) return fieldErr(`l${i}.sku`, "That product is retired. Pick another.");
    const qty = int(l.qty);
    if (qty == null || qty <= 0) return fieldErr(`l${i}.qty`, "Minus Quantity Not Allowed");
    if (!boxQuantity(qty, sku.cpb, !isBoxed(sku)).valid) return fieldErr(`l${i}.qty`, "INVALID");
    /* What the form filled (today, no quantity), and what the list says for
       THIS order's date and cans. A rate still equal to the fill is the
       list's own figure, so it is re-read for the date and the quantity; a
       rate somebody typed over it is theirs and stands. */
    const filledRate = prices.rateOf(billing.id, sku);
    const listRate = prices.rateOf(billing.id, sku, orderDate, qty);
    /* Somebody who cannot see the rate cannot set it either: the list decides. */
    const typedRaw = seeRate ? paise(l.rate) : null;
    const typedRate = typedRaw != null && filledRate != null && typedRaw === filledRate && listRate != null ? null : typedRaw;
    const typedDisc = seeAmounts ? num(l.discount) : null;
    if (typedDisc != null && (typedDisc < 0 || typedDisc > 100)) return fieldErr(`l${i}.discount`, "Discount must be between 0 and 100");
    const rate = typedRate ?? listRate;
    const discount = typedDisc != null ? Math.round(typedDisc * 100) : null;
    const decided = decidePrice(ctx, authority, { listRatePaise: listRate, ratePaise: rate, discountBp: discount });
    if (!decided.ok) return fieldErr(`l${i}.${decided.field}`, decided.reason);
    parsed.push({ sku, qty, rate, discount, remark: text(l.remark), ...decided.values });
  }
  /* One order number is fixed once made: nothing is added to it (the Order Hub). */
  if (int(h.orderFixed) != null) return err("This order has its order number, so it can no longer be changed. Take a new order for these goods.", "rule_violation");
  const date = text(h.date) ?? today();
  const unchosen = deliveryChoiceRefusal(h, delivery);
  if (unchosen) return unchosen;
  const carrier = await listedTransporterName(db, text(carrierOf(h)), delivery.p?.transporter);
  if (!carrier.ok) return fieldErr("transporter", carrier.error);
  const intakeLines = parsed.map((p) => ({
    skuId: p.sku.id,
    qtyCans: p.qty,
    ratePaise: p.rate,
    discountBp: p.discount,
    listRatePaise: p.listRatePaise,
    rateSetById: p.rateSetById,
    rateSetAt: p.rateSetAt,
    discountAuthorisedById: p.discountAuthorisedById,
    remark: p.remark,
  }));
  if (editTo) {
    const res = await editIntake(
      ctx.user.id,
      editTo.id,
      { orderSource: source, orderDate: date, godownId, billingId: billing.id, deliveryId: delivery.id, transporter: carrier.name ?? delivery.p?.transporter ?? null, vehicleNo: h.vehicleNo === undefined && isPorter(carrier.name ?? delivery.p?.transporter) ? undefined : vehicleOf(carrier.name ?? delivery.p?.transporter ?? null, h.vehicleNo, null), dispatchOn: text(h.dispatchOn) },
      intakeLines,
    );
    if (!res.ok) return res;
    await erpAudit(ctx, "erp.intake.edit", "erp_order_intake", editTo.id, null, { toNo: editTo.toNo, lines: parsed.length });
    return okVoid(`TO-${editTo.toNo} saved · back with Accounts`);
  }
  /* THE ORDER HUB: a new order is a TO number until the back office and the
     Production Head have both checked it; the second check makes the order
     number and writes the order lines (`order-hub.ts`). */
  /* THE DUPLICATE CHECK: the same parties, the same items, the same day. An
     unanswered match stops the save and the form asks "Same order" or
     "Different order" (`order-hub.ts`); a "different" answer comes back with
     the TO it looked like and the reason. */
  const dupOf = text(h.dupOf);
  const dupReason = text(h.dupReason);
  let made: Awaited<ReturnType<typeof createIntake>>;
  try {
    made = await createIntake(
      ctx.user.id,
      {
        origin: "erp",
        orderSource: source,
        orderDate: date,
        godownId,
        billingId: billing.id,
        deliveryId: delivery.id,
        transporter: carrier.name ?? delivery.p?.transporter ?? null,
        vehicleNo: vehicleOf(carrier.name ?? delivery.p?.transporter ?? null, h.vehicleNo, null),
        dispatchOn: text(h.dispatchOn),
        inboxId: text(h.inboxId),
        takenById: ctx.user.id,
        lines: intakeLines,
      },
      undefined,
      { duplicate: dupOf ? { decision: "different", ofId: dupOf, reason: dupReason ?? "" } : null, onDuplicate: "ask" },
    );
  } catch (e) {
    if (e instanceof DuplicateFoundError) {
      if (dupOf && !dupReason) return fieldErr("dupReason", "Say why it is a different order");
      const found = await describeDuplicate(e.match, e.newLines);
      return { ok: false, error: e.message, code: "duplicate", detail: found };
    }
    throw e;
  }
  await erpAudit(ctx, "erp.intake.create", "erp_order_intake", made.id, null, { toNo: made.toNo, lines: parsed.length, billing: billing.name, source });
  const noRate = parsed.filter((p) => p.rate == null).length;
  const applied = prices.listOf(billing.id, date);
  return okVoid(
    `TO-${made.toNo} saved · ${plural(parsed.length)} · waiting for Accounts to approve it${made.duplicateOf ? " · marked a different order" : ""}${noRate ? ` · ${noRate} without a rate: ${applied ? `none on ${applied.name}` : "no price list applies to the party"} - Accounts add it before approving` : ""}`,
  );
}

/* ===================================================== edit until Bill it */

/** Who edits a numbered order (Option A): the Production Head, or an ERP administrator. */
/**
 * WHO EDITS AN ORDER before it is billed: an administrator, the Production
 * Head (`productionCheck`), or somebody given `editOrders` — the accounts desk
 * that bills, who otherwise had to ask the Production Head for every changed
 * rate or quantity (Nov 2026). `editOrders` carries no MRP check.
 */
function editsOrders(ctx: ErpContext): boolean {
  return ctx.administrator || ctx.powers.has("productionCheck") || ctx.powers.has("editOrders");
}

/**
 * THE WHOLE ORDER IN ONE MODAL, for the Production Head, until it is billed.
 * Goods, cans, rates, discounts, the parties, the transporter and the dispatch
 * day can all change, a line can be added or taken off, and nothing is asked
 * again. A line whose product changes, that is taken off, or whose cans drop
 * gives its allocated lots and scanned boxes back to the shelf, and a Ready
 * line the shelf can no longer cover goes back to Under Process.
 */
async function editOrderForm(ctx: ErpContext, id: string): Promise<FormSpec | null> {
  const [one] = await lines([id]);
  if (!one) return null;
  const all = (await orderLines({ orderNos: [one.o.orderNo] })).filter((l) => l.o.status !== "Cancel");
  if (!all.length) return null;
  const first = all[0];
  const shared = await sharedPartyLabels();
  const billingKey = shared.get(first.billing.id) ?? first.billing.name;
  const deliveryKey = shared.get(first.delivery.id) ?? first.delivery.name;
  const base = await orderForm(ctx, {
    orderNo: first.o.orderNo,
    date: first.o.orderDate,
    godown: first.godown,
    billing: billingKey,
    delivery: deliveryKey,
    transporter: first.o.transporter ?? "",
    source: first.o.orderSource ?? "",
  }, all.map((l) => l.sku.id));
  const seeRate = ctx.powers.has("viewSalesRate");
  const seeAmounts = ctx.powers.has("viewSalesAmounts");
  return withFills({
    ...base,
    confirmParty: PARTY_FIELDS,
    id: "editOrder",
    recordId: id,
    title: `Edit order ${first.o.orderNo} · ${first.billing.name}`,
    sub: "Editable until Bill it. Edited by the Production Head. Saved changes need no approval again.",
    submit: "Save changes",
    init: {
      ...base.init,
      dispatchOn: first.o.dispatchOn ?? "",
      billing: billingKey,
      delivery: first.delivery.id !== first.billing.id ? deliveryKey : "",
      transporter: needsSignedCopy(first.o.transporter) ? "" : (first.o.transporter ?? ""),
      vehicleNo: first.o.vehicleNo ?? "",
      deliveredBy: deliveredByInit(first.o.transporter, first.delivery),
    },
    header: base.header.map((f) =>
      f.k === "billing" || f.k === "delivery" || f.k === "dispatchOn" || f.k === "transporter" || f.k === "deliveredBy" || f.k === "vehicleNo" ? { ...f, readOnly: false } : f,
    ),
    initLines: all.map((l) => ({
      lineId: l.o.id,
      sku: l.sku.name,
      qty: String(l.o.qtyCans),
      ...(seeRate ? { rate: rupeesField(l.o.ratePaise) } : {}),
      ...(seeAmounts ? { discount: l.o.discountBp == null ? "" : String(l.o.discountBp / 100) } : {}),
      remark: l.o.remark ?? "",
    })),
  });
}

/** Gives a line's allocated lots and scanned boxes back to the shelf, inside the edit's transaction. */
export async function releaseLine(tx: Tx0, l: OrderLine, userId: string, why: string): Promise<number> {
  await tx.delete(erpBatchCodes).where(eq(erpBatchCodes.orderId, l.o.id));
  const units = (await tx.execute(sql`select id, godown_id as "godownId" from erp_units where order_id = ${l.o.id} and status = 'scanned' for update`)) as unknown as { id: string; godownId: string | null }[];
  for (const u of units) {
    await tx.execute(sql`update erp_units set status = 'available', order_id = null, scanned_at = null, scanned_by_id = null, updated_at = now() where id = ${u.id}`);
    await releaseSticker(tx, u.id);
    await unitEvent(tx, { unitId: u.id, event: "unscanned", from: "scanned", to: "available", orderId: l.o.id, godownId: u.godownId, note: `${why} on order ${l.o.orderNo}`, byId: userId });
  }
  return units.length;
}

async function saveEditOrder(ctx: ErpContext, h: Record<string, string>, ls: Record<string, string>[], id?: string): Promise<Result<unknown>> {
  if (!editsOrders(ctx)) return err("Only the Production Head, or somebody given Edit orders, changes an order.", "not_permitted");
  if (!id) return err("No order named.", "not_found");
  const [one] = await lines([id]);
  if (!one) return err("That order no longer exists.", "not_found");
  const no = one.o.orderNo;
  const all = (await orderLines({ orderNos: [no] })).filter((l) => l.o.status !== "Cancel");
  if (!all.length) return err(`Order ${no} is cancelled.`, "rule_violation");
  if (all.some((l) => l.inDetails || l.dispatched)) return err(`Order ${no} is billed, so it can no longer be changed. Undo billing first.`, "rule_violation");
  const locked = lockedByRequest(all[0].billRequest?.status, no);
  if (locked) return err(`${locked}.`, "rule_violation");
  if (!ls.length) return err("An order keeps at least one line. To drop the whole order, cancel it.", "rule_violation");
  const head = all[0];
  const asked = text(h.billing) ? await partyByName(text(h.billing)) : { ok: true as const, data: head.billing };
  if (!asked.ok) return asked;
  const billing = asked.data;
  if (!billing) return fieldErr("billing", "Pick a billing party from the list");
  if (billing.id !== head.billing.id && partyStatus(billing) === "Deactive") return fieldErr("billing", "This party is deactivated");
  if (billing.id !== head.billing.id && billing.thirdParty) return fieldErr("billing", `${billing.name} ${THIRD_PARTY_NOT_BILLED}`);
  const named = await deliveryByName(text(h.delivery), billing);
  if (!named.ok) return named;
  const delivery = named.data;
  /* What may be saved unlisted: the order's own, or the receiving party's usual, which the form fills in. */
  const unchosen = deliveryChoiceRefusal(h, delivery);
  if (unchosen) return unchosen;
  const typed = text(carrierOf(h));
  const usual = delivery.p?.transporter;
  const carrier = await listedTransporterName(db, typed, typed && usual?.trim().toLowerCase() === typed.toLowerCase() ? usual : head.o.transporter);
  if (!carrier.ok) return fieldErr("transporter", carrier.error);
  const [skus, prices, authority] = await Promise.all([skuCatalogue(), priceBook([billing.id]), priceAuthorityOf(ctx)]);
  const byName = new Map([...skus.values()].map((x) => [x.name, x]));
  const byId = new Map(all.map((l) => [l.o.id, l]));
  const seeRate = ctx.powers.has("viewSalesRate");
  const seeAmounts = ctx.powers.has("viewSalesAmounts");

  type Parsed = { i: number; was: OrderLine | null; sku: Sku; qty: number; rate: number | null; discount: number | null; remark: string | null; price: PriceDecision | null };
  const parsed: Parsed[] = [];
  for (let i = 0; i < ls.length; i++) {
    const v = ls[i];
    const was = v.lineId ? (byId.get(v.lineId) ?? null) : null;
    if (v.lineId && !was) return err("A line on this order changed while it was open. Close it and open the order again.", "conflict");
    const sku = byName.get(v.sku ?? "");
    if (!sku) return fieldErr(`l${i}.sku`, "Pick an SKU");
    const qty = int(v.qty);
    if (qty == null || qty <= 0) return fieldErr(`l${i}.qty`, "Minus Quantity Not Allowed");
    if (!boxQuantity(qty, sku.cpb, !isBoxed(sku)).valid) return fieldErr(`l${i}.qty`, "INVALID");
    const same = !!was && was.sku.id === sku.id;
    if (sku.retired && !all.some((l) => l.sku.id === sku.id)) return fieldErr(`l${i}.sku`, "That product is retired. Pick another.");
    const listRate = prices.rateOf(billing.id, sku, head.o.orderDate, qty);
    const rate = seeRate ? paise(v.rate) : same ? was!.o.ratePaise : listRate;
    const typedDisc = seeAmounts ? num(v.discount) : null;
    if (typedDisc != null && (typedDisc < 0 || typedDisc > 100)) return fieldErr(`l${i}.discount`, "Discount must be between 0 and 100");
    const discount = seeAmounts ? (typedDisc == null ? null : Math.round(typedDisc * 100)) : same ? was!.o.discountBp : null;
    const moved = !same || rate !== was!.o.ratePaise || (discount ?? null) !== (was!.o.discountBp ?? null);
    let price: PriceDecision | null = null;
    if (moved) {
      const decided = decidePrice(ctx, authority, { listRatePaise: listRate, ratePaise: rate, discountBp: discount });
      if (!decided.ok) return fieldErr(`l${i}.${decided.field}`, decided.reason);
      price = decided.values;
    }
    parsed.push({ i, was: same ? was : null, sku, qty, rate, discount, remark: text(v.remark), price });
  }
  const shared = { billingCustomerId: billing.id, deliveryCustomerId: delivery.id, transporter: carrier.name ?? delivery.p?.transporter ?? null, vehicleNo: vehicleOf(carrier.name ?? delivery.p?.transporter ?? null, h.vehicleNo, head.o.vehicleNo), dispatchOn: text(h.dispatchOn) };
  const done = await writeOrderEdit(no, all, head, parsed, shared, ctx.user.id, " · Taken off by the Production Head");
  await erpAudit(ctx, "erp.order.editWhole", "erp_order", String(no), { lines: all.length }, { lines: parsed.length, removed: done.removed, returnedBoxes: done.returned, backToUnderProcess: done.short });
  await syncBookOrders([no]);
  return okVoid(editSavedWords(no, done));
}

/** What an edit gave back, in the toast's words. */
function editSavedWords(no: number, done: { returned: number; short: number }): string {
  const { returned, short } = done;
  return [`Order ${no} saved`, returned ? `${returned} scanned box${returned === 1 ? "" : "es"} back on the shelf` : "", short ? `${short} line${short === 1 ? "" : "s"} back to Under Process (not enough stock)` : ""].filter(Boolean).join(" · ");
}

type EditedLine = { was: OrderLine | null; sku: Sku; qty: number; rate: number | null; discount: number | null; remark: string | null; price: PriceDecision | null };
type EditShared = { billingCustomerId: string; deliveryCustomerId: string; transporter: string | null; vehicleNo: string | null; dispatchOn: string | null };

/**
 * THE WRITE HALF OF AN ORDER EDIT, whoever is editing: lines taken off are
 * cancelled and give their lots and boxes back, kept lines are rewritten, new
 * ones are added under the same order number, every line follows the shared
 * header, and a Ready line the shelf can no longer cover goes back to Under
 * Process. The caller has already decided what the lines may be, audits, and
 * rewrites the book (`syncBookOrders`).
 */
async function writeOrderEdit(no: number, all: OrderLine[], head: OrderLine, parsed: EditedLine[], shared: EditShared, userId: string, takenOffNote: string): Promise<{ returned: number; removed: number; short: number }> {
  const keptIds = new Set(parsed.filter((p) => p.was).map((p) => p.was!.o.id));
  const removed = all.filter((l) => !keptIds.has(l.o.id));
  let returned = 0;
  await db.transaction(async (tx) => {
    for (const l of removed) {
      returned += await releaseLine(tx, l, userId, "Line taken off");
      await tx
        .update(erpOrders)
        .set({ status: "Cancel", remark: sql`trim(both ' ' from coalesce(${erpOrders.remark}, '') || ${takenOffNote})`, updatedAt: new Date(), updatedById: userId })
        .where(eq(erpOrders.id, l.o.id));
    }
    for (const p of parsed) {
      if (p.was) {
        if (p.qty < p.was.o.qtyCans && (p.was.allocations > 0 || p.was.allocated > 0)) returned += await releaseLine(tx, p.was, userId, "Cans lowered");
        await tx
          .update(erpOrders)
          .set({
            ...shared,
            qtyCans: p.qty,
            ratePaise: p.rate,
            discountBp: p.discount,
            ...(p.price ? { listRatePaise: p.price.listRatePaise, rateSetById: p.price.rateSetById, rateSetAt: p.price.rateSetAt, discountAuthorisedById: p.price.discountAuthorisedById } : {}),
            remark: p.remark,
            updatedAt: new Date(),
            updatedById: userId,
          })
          .where(eq(erpOrders.id, p.was.o.id));
      } else {
        await tx.insert(erpOrders).values({
          id: `ODID-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`,
          orderNo: no,
          orderDate: head.o.orderDate,
          godownId: head.o.godownId,
          ...shared,
          freightTerm: head.o.freightTerm,
          deliveryType: head.o.deliveryType,
          skuId: p.sku.id,
          qtyCans: p.qty,
          ratePaise: p.rate,
          discountBp: p.discount,
          listRatePaise: p.price?.listRatePaise ?? null,
          rateSetById: p.price?.rateSetById ?? null,
          rateSetAt: p.price?.rateSetAt ?? null,
          discountAuthorisedById: p.price?.discountAuthorisedById ?? null,
          remark: p.remark,
          status: "Under Process",
          partyStatus: head.o.partyStatus,
          orderSource: head.o.orderSource,
          orderCheck: head.o.orderCheck,
          orderCheckedById: head.o.orderCheckedById,
          orderCheckedAt: head.o.orderCheckedAt,
          intakeId: head.o.intakeId,
          accountsCheck: head.o.accountsCheck,
          accountsCheckedById: head.o.accountsCheckedById,
          accountsCheckedAt: head.o.accountsCheckedAt,
          productionCheck: head.o.productionCheck,
          productionCheckedById: head.o.productionCheckedById,
          productionCheckedAt: head.o.productionCheckedAt,
          createdById: userId,
          updatedById: userId,
        });
      }
    }
    /* Every other line of the order follows the parties, transporter and dispatch day. */
    await tx.update(erpOrders).set({ ...shared, updatedAt: new Date(), updatedById: userId }).where(and(eq(erpOrders.orderNo, no), sql`${erpOrders.status} <> 'Cancel'`));
  });
  /* A Ready line the shelf can no longer cover goes back to Under Process. */
  const after = (await orderLines({ orderNos: [no] })).filter((l) => l.o.status === "Ready" && !l.dispatched);
  const short = await stockShortfalls(after.map((l) => ({ l, need: stillToAllocate(l) })));
  if (short.size) await db.update(erpOrders).set({ status: "Under Process", updatedAt: new Date(), updatedById: userId }).where(inArray(erpOrders.id, [...short.keys()]));
  return { returned, removed: removed.length, short: short.size };
}

/* ------------------------------------------- Accounts edit while approving */

/** One line as Accounts may leave it, against the line it was (null for a line they added). */
export type AccountsOrderLine = { lineId: string | null; skuId: string; qtyCans: number; ratePaise: number | null; discountBp: number | null };

/** A numbered order's lines as Accounts see them to edit, with the parts they may not change. */
export type AccountsOrderEdit = {
  orderNo: number;
  billing: string;
  delivery: string;
  godown: string;
  lines: (AccountsOrderLine & { lineId: string; name: string })[];
};

async function openLinesOf(no: number): Promise<Result<OrderLine[]>> {
  const all = (await orderLines({ orderNos: [no] })).filter((l) => l.o.status !== "Cancel");
  if (!all.length) return err(`Order ${no} is cancelled.`, "rule_violation");
  if (all.some((l) => l.inDetails || l.dispatched)) return err(`Order ${no} is billed, so it can no longer be changed.`, "rule_violation");
  return { ok: true, data: all };
}

/** The lines of order `no` for Accounts' edit — refused once it is cancelled or billed. Callers check who is asking. */
export async function orderForAccountsEdit(no: number): Promise<Result<AccountsOrderEdit>> {
  const got = await openLinesOf(no);
  if (!got.ok) return got;
  const head = got.data[0];
  return {
    ok: true,
    data: {
      orderNo: no,
      billing: head.billing.name,
      delivery: head.delivery.name,
      godown: head.godown,
      lines: got.data.map((l) => ({ lineId: l.o.id, skuId: l.sku.id, name: l.sku.name, qtyCans: l.o.qtyCans, ratePaise: l.o.ratePaise ?? null, discountBp: l.o.discountBp ?? null })),
    },
  };
}

/**
 * ACCOUNTS CHANGE A NUMBERED ORDER'S LINES while it waits for their approval
 * (Option A): product, cans, rate, discount, a line added or taken off. The
 * billing and delivery parties, the godown, the transporter and the dispatch
 * day are NOT theirs and are carried over from the order as it stands, so no
 * input can move them. The rate Accounts type is the decision — there is no
 * ERP price authority to ask, exactly as approving a TO with changed lines.
 * Writes through `writeOrderEdit`, the Production Head's own write. The caller
 * checks the person, that the order is still waiting for Accounts, audits and
 * syncs the book.
 */
export async function editOrderLinesByAccounts(userId: string, no: number, input: AccountsOrderLine[]): Promise<Result<{ message: string; before: AccountsOrderLine[]; after: AccountsOrderLine[] }>> {
  const got = await openLinesOf(no);
  if (!got.ok) return got;
  const all = got.data;
  const head = all[0];
  const refusal = approvalLinesRefusal(input, { rateRequired: false });
  if (refusal) return refusal.index < 0 ? err(refusal.message, "validation") : fieldErr(`l${refusal.index}.${refusal.field}`, refusal.message);
  const [skus, prices] = await Promise.all([skuCatalogue(), priceBook([head.billing.id])]);
  const byId = new Map(all.map((l) => [l.o.id, l]));
  const parsed: EditedLine[] = [];
  for (let i = 0; i < input.length; i++) {
    const v = input[i];
    const was = v.lineId ? (byId.get(v.lineId) ?? null) : null;
    if (v.lineId && !was) return err("A line on this order changed while it was open. Close it and open the order again.", "conflict");
    const sku = skus.get(v.skuId);
    if (!sku) return fieldErr(`l${i}.skuId`, "Pick the product");
    if (!all.some((l) => l.sku.id === sku.id)) {
      const [live] = (await db.execute(sql`select 1 from products where id = ${sku.id} and active`)) as unknown as unknown[];
      if (!live) return fieldErr(`l${i}.skuId`, "That product is not in the active catalogue.");
    }
    if (!boxQuantity(v.qtyCans, sku.cpb, !isBoxed(sku)).valid) return fieldErr(`l${i}.qtyCans`, `Cans must make whole boxes of ${sku.cpb}`);
    const same = !!was && was.sku.id === sku.id;
    const rateMoved = !same || v.ratePaise !== (was!.o.ratePaise ?? null);
    const discMoved = !same || (v.discountBp ?? null) !== (was!.o.discountBp ?? null);
    const price: PriceDecision | null =
      rateMoved || discMoved
        ? {
            listRatePaise: prices.rateOf(head.billing.id, sku, head.o.orderDate, v.qtyCans),
            rateSetById: rateMoved ? userId : (was!.o.rateSetById ?? null),
            rateSetAt: rateMoved ? new Date() : (was!.o.rateSetAt ?? null),
            discountAuthorisedById: discMoved && v.discountBp ? userId : same ? (was!.o.discountAuthorisedById ?? null) : null,
          }
        : null;
    parsed.push({ was: same ? was : null, sku, qty: v.qtyCans, rate: v.ratePaise, discount: v.discountBp, remark: was?.o.remark ?? null, price });
  }
  /* The header as it stands: Accounts change the lines and nothing else. */
  const shared: EditShared = { billingCustomerId: head.o.billingCustomerId, deliveryCustomerId: head.o.deliveryCustomerId, transporter: head.o.transporter ?? null, vehicleNo: head.o.vehicleNo ?? null, dispatchOn: head.o.dispatchOn ?? null };
  const done = await writeOrderEdit(no, all, head, parsed, shared, userId, " · Taken off by Accounts");
  return {
    ok: true,
    data: {
      message: editSavedWords(no, done),
      before: all.map((l) => ({ lineId: l.o.id, skuId: l.sku.id, qtyCans: l.o.qtyCans, ratePaise: l.o.ratePaise ?? null, discountBp: l.o.discountBp ?? null })),
      after: input,
    },
  };
}

/**
 * WHAT PINS THE CARRIER once the goods have left: an LR somebody issued, a
 * delivery already recorded, or money shared out against the trip they went on.
 */
async function carrierLock(orderNo: number): Promise<string | null> {
  const [r] = (await db.execute(sql`
    select bool_or(t.lr_id is not null or coalesce(t.lr_no, '') <> '') as lr,
           bool_or(t.material_stage = ${CLOSED}) as delivered,
           bool_or(exists (select 1 from erp_transport_allocations a where a.transport_id = t.id and not a.reversed)
                or exists (select 1 from erp_freight_bill_lines f join erp_orders o on o.id = f.order_id where o.order_no = t.order_no and f.live)) as paid
      from erp_transports t
     where t.order_no = ${orderNo}
       and exists (select 1 from erp_order_details d where d.transport_id = t.id)
  `)) as unknown as { lr: boolean | null; delivered: boolean | null; paid: boolean | null }[];
  if (r?.delivered) return `Order ${orderNo} is delivered, so who delivered it cannot change.`;
  if (r?.lr) return `Order ${orderNo} has an LR, so who delivers it cannot change. Take it off the LR first.`;
  if (r?.paid) return `Order ${orderNo} has transport money or a freight bill against it. Reverse that first.`;
  return null;
}

/**
 * THE BILL AND ITS TRIP FOLLOW THE ORDER. Logistics reads the bill, so a changed
 * carrier or vehicle goes onto it — except where an LR is attached, which is the
 * word on who has the goods. A dispatched bill also takes the new number on its
 * dispatch record and moves to that vehicle's trip for the day.
 */
async function moveConsignments(tx: Tx, orderNo: number, was: string | null, now: string | null, vehicleNo: string | null, userId: string) {
  if (!now) return;
  /* A plate belongs to a Porter: moving on to one takes its number, moving off one drops it. */
  const vehicleMoves = isPorter(now) || isPorter(was);
  const rows = (await tx.execute(sql`
    select t.id, (select max(d.dispatch_date)::text from erp_order_details d where d.transport_id = t.id and d.verification = 'Verified') as date
      from erp_transports t
     where t.order_no = ${orderNo} and t.lr_id is null and t.material_stage <> ${CLOSED}
  `)) as unknown as { id: string; date: string | null }[];
  for (const r of rows) {
    await tx
      .update(erpTransports)
      .set({
        transporter: now,
        ...(vehicleMoves ? { vehicleNo, tripId: null } : {}),
        ...(isPorter(now) && r.date ? { trackStatus: "Track", reminderDate: today() } : {}),
        updatedAt: new Date(),
        updatedById: userId,
      })
      .where(eq(erpTransports.id, r.id));
    if (vehicleMoves && r.date) {
      await tx.update(erpOrderDetails).set({ vehicleNo, updatedAt: new Date(), updatedById: userId }).where(eq(erpOrderDetails.transportId, r.id));
      await assignTripsAtDispatch(tx, [{ transportId: r.id, date: r.date, vehicleNo, driver: null, transporter: now }], userId);
    }
  }
}

async function saveEdit(ctx: ErpContext, h: Record<string, string>, id?: string): Promise<Result<unknown>> {
  if (!id) return err("No line named.", "not_found");
  const [l] = await lines([id]);
  if (!l) return err("That line no longer exists.", "not_found");
  const status = text(h.status);
  if (!status || !ORDER_STATUSES.includes(status)) return fieldErr("status", "Status is required");
  /* NO EDITS ONCE AN ORDER HAS ITS ORDER NUMBER (the Order Hub). The goods,
     quantity, delivery party, rate and discount are what was checked and
     approved; a form or a crafted post that sends others is refused. */
  const qty = l.o.qtyCans;
  const typedQty = int(h.qty);
  if (typedQty != null && typedQty !== qty) return fieldErr("qty", "Goods, cans, prices and parties are changed with Edit order (the Production Head, or whoever holds Edit orders), until it is billed.");
  if ((ctx.powers.has("viewSalesRate") && h.rate != null && paise(h.rate) !== (l.o.ratePaise ?? null)) || (ctx.powers.has("viewSalesAmounts") && h.discount != null && (num(h.discount) == null ? null : Math.round(num(h.discount)! * 100)) !== (l.o.discountBp ?? null)))
    return err("Goods, cans, prices and parties are changed with Edit order (the Production Head, or whoever holds Edit orders), until it is billed.", "rule_violation");
  /* Ready through the edit form is the same claim as the Ready button, checked the same way. */
  if (status === "Ready" && l.o.status !== "Ready") {
    if (l.o.orderCheck !== "Verified") return fieldErr("status", "The back office has not verified this order yet");
    const gate = gateRefusal(l.o);
    if (gate) return fieldErr("status", gate);
    const need = Math.max(0, allocationTarget(l.boxed, boxQuantity(qty, l.sku.cpb, !l.boxed).boxes, qty) - l.allocated);
    const short = (await stockShortfalls([{ l, need }])).get(l.o.id);
    if (short) return fieldErr("status", `Stock is not there: ${short}`);
  }
  if (l.dispatched && (status !== l.o.status || (text(h.dispatchOn) ?? null) !== (l.o.dispatchOn ?? null) || (paise(h.transport) ?? 0) !== (l.o.transportCostPaise ?? 0)))
    return err("This line has left: only who delivers it and the remark can change.", "rule_violation");
  const unchosen = deliveryChoiceRefusal(h, l.delivery);
  if (unchosen) return unchosen;
  const transporter = await listedTransporterName(db, text(carrierOf(h)), l.o.transporter);
  if (!transporter.ok) return fieldErr("transporter", transporter.error);
  /* WHO DELIVERS IT IS A FACT ABOUT THE ORDER: it and the vehicle number go on every line. */
  const vehicleNo = vehicleOf(transporter.name, h.vehicleNo, l.o.vehicleNo);
  const moved = (transporter.name ?? "") !== (l.o.transporter ?? "") || (vehicleNo ?? "") !== (l.o.vehicleNo ?? "");
  const order = await orderLines({ orderNos: [l.o.orderNo] });
  const left = order.filter((x) => x.dispatched && x.o.status !== "Cancel");
  /* Untouched keeps what is stored, so an order nobody changed goes on following the customer. */
  const shown = termsShown(l);
  const picked = (typed: string | undefined, was: string, stored: string | null) => (typed === undefined || (text(typed) ?? "") === was ? stored : text(typed));
  const freightTerm = picked(h.freightTerm, shown.freightTerm, l.o.freightTerm);
  const deliveryType = picked(h.deliveryType, shown.deliveryType, l.o.deliveryType);
  const termsMoved = freightTerm !== l.o.freightTerm || deliveryType !== l.o.deliveryType;
  if (termsMoved && left.length) return err(`Order ${l.o.orderNo} has left, wholly or in part: its freight and delivery can no longer change.`, "rule_violation");
  if (moved && left.length) {
    if (isPorter(transporter.name) && !vehicleNo) return fieldErr("vehicleNo", "It has left by Porter: enter the vehicle number");
    const held = await carrierLock(l.o.orderNo);
    if (held) return err(held, "rule_violation");
  }
  const values: Partial<typeof erpOrders.$inferInsert> = {
    status,
    dispatchOn: text(h.dispatchOn),
    qtyCans: qty,
    deliveryCustomerId: l.o.deliveryCustomerId,
    transporter: transporter.name,
    vehicleNo,
    freightTerm,
    deliveryType,
    transportCostPaise: paise(h.transport) ?? 0,
    remark: text(h.remark),
  };
  const before = invoiceSnapshot(order);
  await db.transaction(async (tx) => {
    await tx.update(erpOrders).set({ ...values, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(erpOrders.id, id));
    if (termsMoved) {
      await tx
        .update(erpOrders)
        .set({ freightTerm, deliveryType, updatedAt: new Date(), updatedById: ctx.user.id })
        .where(and(eq(erpOrders.orderNo, l.o.orderNo), sql`${erpOrders.status} <> 'Cancel'`));
    }
    if (!moved) return;
    await tx
      .update(erpOrders)
      .set({ transporter: transporter.name, vehicleNo, updatedAt: new Date(), updatedById: ctx.user.id })
      .where(and(eq(erpOrders.orderNo, l.o.orderNo), sql`${erpOrders.status} <> 'Cancel'`));
    await moveConsignments(tx, l.o.orderNo, l.o.transporter, transporter.name, vehicleNo, ctx.user.id);
  });
  await erpAudit(ctx, "erp.order.edit", "erp_order", id, l.o, values);
  /* The freight charged moves the invoice's figures: the checker looks again. */
  if (l.inDetails) await reopenInvoiceCheck(ctx, l.o.orderNo, before);
  await syncBookOrders([l.o.orderNo]);
  return okVoid("Line saved");
}

async function saveAllocation(ctx: ErpContext, h: Record<string, string>, id?: string): Promise<Result<unknown>> {
  if (!id) return err("No line named.", "not_found");
  const lot = text(h.lot);
  if (!lot) return fieldErr("lot", "Lot code is required");
  const qty = num(h.qty);
  if (qty == null || qty <= 0) return fieldErr("qty", "Invalid Quantity Or Wait For Synchronization");
  /* Allocations are cans or boxes, never a fraction: 2.5 boxes allocated is a target no scan of whole boxes ever reaches. */
  if (!Number.isInteger(qty)) return fieldErr("qty", "Allocate whole cans or boxes.");
  const [l] = await lines([id]);
  if (!l) return err("That line no longer exists.", "not_found");
  if (l.o.status !== "Ready") return err("Lots are allocated once the line is Ready.", "rule_violation");
  if (l.boxed && !l.boxesValid) return err("The box quantity is not whole; fix the order quantity first.", "rule_violation");
  return inTx(async (tx) => {
    /* The LINE as well as the lot: two allocations to one line from two lots held different lot locks, both summed the line's
       allocations before either wrote, and the line ended above its target. Only allocations take this lock, so it waits on
       nothing else. The status is read again under it, since it was read before the transaction. */
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`erp:alloc:${id}`}))`);
    const [now] = (await tx.execute(sql`select status from erp_orders where id = ${id}`)) as unknown as { status: string }[];
    if (now?.status !== "Ready") return refuse(err("Lots are allocated once the line is Ready.", "rule_violation"));
    await lockLot(tx, l.boxed ? "pack" : "fg", lot, l.o.godownId);
    const src = l.boxed
      ? (await packLots(tx, { rates: false })).find((x) => x.batchNo === lot && x.godownId === l.o.godownId && x.skuId === l.sku.id)
      : (await fgLots(tx, { rates: false })).find((x) => x.lotCode === lot && x.godownId === l.o.godownId && x.skuId === l.sku.id);
    if (!src) return refuse(fieldErr("lot", `No ${l.boxed ? "packing batch" : "FG lot"} ${lot} of this SKU has stock at ${l.godown}`));
    const [{ allocated }] = (await tx.execute(sql`select coalesce(sum(quantity), 0)::float8 as allocated from erp_batch_codes where order_id = ${id}`)) as unknown as { allocated: number }[];
    const required = allocationTarget(l.boxed, l.boxes, l.o.qtyCans) - Number(allocated);
    if (qty > required + 1e-9 || qty > src.stock + 1e-9) return refuse(fieldErr("qty", "Invalid Quantity Or Wait For Synchronization"));
    await tx.insert(erpBatchCodes).values({
      id: erpId("bc"),
      orderId: id,
      lotFrom: l.boxed ? "pack" : "fg",
      lotCode: lot,
      finishedGoodId: l.boxed ? null : "finishedGoodId" in src ? src.finishedGoodId : null,
      godownId: l.o.godownId,
      quantity: qty,
      createdById: ctx.user.id,
    });
    await erpAudit(ctx, "erp.batchCode.create", "erp_batch_code", id, null, { lot, qty });
    const left = required - qty;
    return okVoid(left > 0 ? `${nf(qty)} from ${lot} · ${nf(left)} still to allocate` : `${nf(qty)} from ${lot} · allocation Done`);
  });
}

/* ========================================================= batch codes */

const BATCH_WINDOW = { label: "Allocation date", default: REGISTER_DEFAULT } as const;

const batchCodes: ScreenModule = {
  key: "batchCodes",
  window: BATCH_WINDOW,
  async load(ctx, s) {
    const scope = s ?? unscoped();
    const where = windowWhere(sql`(${erpBatchCodes.createdAt} at time zone ${APP_TIMEZONE})::date`, sql`${erpBatchCodes.id}`, scope);
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(erpBatchCodes).where(where);
    const wide = tooWide(Number(n), scope);
    const [rows, fg, pack] = await Promise.all([
      db
        .select({ b: erpBatchCodes, o: erpOrders, sku: products.name, godown: erpGodowns.name, by: users.name, verified: erpOrderDetails.verification })
        .from(erpBatchCodes)
        .innerJoin(erpOrders, eq(erpOrders.id, erpBatchCodes.orderId))
        .innerJoin(products, eq(products.id, erpOrders.skuId))
        .innerJoin(erpGodowns, eq(erpGodowns.id, erpBatchCodes.godownId))
        .leftJoin(erpOrderDetails, eq(erpOrderDetails.orderId, erpOrders.id))
        .leftJoin(users, eq(users.id, erpBatchCodes.createdById))
        .where(wide ? sql`false` : where)
        .orderBy(desc(erpBatchCodes.createdAt)),
      fgLots(),
      packLots(),
    ]);
    const fgRate = new Map(fg.map((l) => [`${l.finishedGoodId}|${l.lotCode}`, l.ratePaise]));
    const packRate = new Map(pack.map((l) => [l.batchNo, l.perCanPaise]));
    const all: Col[] = [
      { k: "orderNo", l: "Order no", t: "mono" },
      { k: "sku", l: "Description of goods", t: "b", w: 240 },
      { k: "from", l: "Lot code from", t: "s" },
      { k: "lot", l: "Lot code", t: "mono" },
      { k: "qty", l: "Quantity", t: "n" },
      { k: "costing", l: "Costing", t: "m", pw: "viewCost" },
      { k: "godown", l: "Godown", t: "t" },
      { k: "date", l: "Allocated", t: "d" },
    ];
    const { cols, hidden, hiddenKeys } = visibleCols(all, has(ctx));
    return {
      spec: { screen: "batchCodes", cols, hidden, groups: ["godown"], godownKey: "godown", noDataLine: "No lots allocated yet. Lots are allocated on the Dispatch desk, by scanning the boxes." },
      tooWide: wide,
      rows: rows.map((r): ListRow => {
        const dispatched = r.verified === "Verified";
        return {
          id: r.b.id,
          v: withoutHidden(
            {
              orderNo: String(r.o.orderNo),
              orderId: r.o.id,
              sku: r.sku,
              from: r.b.lotFrom === "pack" ? "FG Packing Inventory" : "Finish Goods Inventory",
              lot: r.b.lotCode,
              qty: r.b.quantity,
              costing: costedRate(r.b.lotFrom === "pack" ? packRate.get(r.b.lotCode) : fgRate.get(`${r.b.finishedGoodId}|${r.b.lotCode}`)),
              godown: r.godown,
              date: calendarDate(r.b.createdAt),
            },
            hiddenKeys,
          ),
          flags: [],
          title: `${r.b.lotCode} → order ${r.o.orderNo}`,
          header: `${nf(r.b.quantity)} ${r.b.lotFrom === "pack" ? "boxes" : "cans"} of ${r.sku}`,
          actions: [
            {
              id: "qty",
              l: "Change quantity",
              why: dispatched ? "The order has been dispatch-verified" : "",
              prompt: { title: "Change the allocated quantity", sub: `${r.b.lotCode} · order ${r.o.orderNo}`, submit: "Save", fields: [{ k: "qty", l: "Quantity", t: "num", req: true, min: 1, qtyUnit: { base: "Pcs" } }], init: { qty: String(r.b.quantity) } },
            },
            { id: "release", l: "Release", why: dispatched ? "The order has been dispatch-verified" : "", impact: { kind: "erp-batch-release", id: r.b.id } },
          ],
          by: stampLine(r.by, r.b.createdAt),
        };
      }),
    };
  },
  actions: {
    async qty(ctx, id, values) {
      const qty = num(values.qty);
      if (qty == null || qty <= 0) return fieldErr("qty", "Invalid Quantity Or Wait For Synchronization");
      if (!Number.isInteger(qty)) return fieldErr("qty", "Allocate whole cans or boxes.");
      const [b] = await db.select().from(erpBatchCodes).where(eq(erpBatchCodes.id, id));
      if (!b) return err("That allocation no longer exists.", "not_found");
      const [l] = await lines([b.orderId]);
      if (!l) return err("Its order line no longer exists.", "not_found");
      const [d] = await db.select({ v: erpOrderDetails.verification }).from(erpOrderDetails).where(eq(erpOrderDetails.orderId, b.orderId));
      if (d?.v === "Verified") return err("The order has been dispatch-verified.", "rule_violation");
      return inTx(async (tx) => {
        await lockLot(tx, b.lotFrom, b.lotCode, b.godownId);
        const stock = b.lotFrom === "pack"
          ? ((await packLots(tx, { rates: false })).find((x) => x.batchNo === b.lotCode && x.godownId === b.godownId)?.stock ?? 0)
          : ((await fgLots(tx, { rates: false })).find((x) => x.lotCode === b.lotCode && x.godownId === b.godownId && x.finishedGoodId === b.finishedGoodId)?.stock ?? 0);
        /* A-18: this row's own quantity is not counted against it. */
        const [{ others }] = (await tx.execute(sql`select coalesce(sum(quantity), 0)::float8 as others from erp_batch_codes where order_id = ${b.orderId} and id <> ${id}`)) as unknown as { others: number }[];
        const required = allocationTarget(l.boxed, l.boxes, l.o.qtyCans) - Number(others);
        const onIt = await scannedOnAllocation(b.orderId, b.lotCode);
        if (qty < onIt) return refuse(fieldErr("qty", `${onIt} scanned box${onIt === 1 ? " is" : "es are"} on this lot; take them off at the Dispatch desk first`));
        if (qty > required + 1e-9 || qty > stock + b.quantity + 1e-9) return refuse(fieldErr("qty", "Invalid Quantity Or Wait For Synchronization"));
        await tx.update(erpBatchCodes).set({ quantity: qty }).where(eq(erpBatchCodes.id, id));
        await erpAudit(ctx, "erp.batchCode.qty", "erp_batch_code", id, { quantity: b.quantity }, { quantity: qty });
        return okVoid("Allocation saved");
      });
    },
    async release(ctx, id, values) {
      const [b] = await db.select().from(erpBatchCodes).where(eq(erpBatchCodes.id, id));
      if (!b) return err("That allocation no longer exists.", "not_found");
      const refusal = await confirmImpact("erp-batch-release", id, readConfirmation(values));
      if (refusal) return refusal;
      const [d] = await db.select({ v: erpOrderDetails.verification }).from(erpOrderDetails).where(eq(erpOrderDetails.orderId, b.orderId));
      if (d?.v === "Verified") return err("The order has been dispatch-verified.", "rule_violation");
      /* A billed line was billed on these lots. Taking one away would leave a
         bill for goods no longer set aside, so billing is undone first. */
      if (d) return err("The line is billed. Undo its billing first.", "rule_violation");
      const onIt = await scannedOnAllocation(b.orderId, b.lotCode);
      if (onIt) return err(`${onIt} box${onIt === 1 ? " is" : "es are"} scanned against this lot; take ${onIt === 1 ? "it" : "them"} off at the Dispatch desk first.`, "rule_violation");
      await db.delete(erpBatchCodes).where(eq(erpBatchCodes.id, id));
      await erpAudit(ctx, "erp.batchCode.release", "erp_batch_code", id, b, null);
      return okVoid(`${nf(b.quantity)} back in ${b.lotCode}`);
    },
  },
};

/* ======================================================= order details */

type DetailRow = {
  /** Freight cost the customer paid back on a "Paid by customer" line, already off `costing`. */
  freightRecovered: number;
  l: OrderLine;
  d: typeof erpOrderDetails.$inferSelect;
  amount: number | null;
  discounted: number | null;
  final: number | null;
  litres: number;
  company: string;
  costing: number | null;
  /**
   * Where `costing` came from: the lots the dispatch desk allocated, or — for a
   * line that left before anybody allocated one — the old order sheet's own
   * "Lotcode Costing" (`sheet_costing_paise`). Null exactly when costing is.
   */
  costSource: "lots" | "sheet" | null;
  /** Why `costing` is null, in words — said on the drawer instead of a bare dash (FB-14). */
  notCostedWhy: string | null;
  /**
   * This line's live share of a transporter's bill (Logistics → Transport
   * expenses), split by litres — pending or paid. Part of `costing` where the
   * cost comes from lots; a sheet-costed line already carries the sheet's
   * whole cost, so it is shown and not added again.
   */
  freight: LineFreight | null;
  margin: number | null;
  /** Credit notes issued on this line's bill and goods, before GST. */
  creditNote: number | null;
  monthId: string | null;
};

/**
 * What the credit notes issued against a line's bill and goods take off its
 * margin. A credit note comes off the bill WITH GST, and the margin is before
 * GST, so it is taken back to the line's own rate.
 */
const creditKey = (l: OrderLine) => `${l.o.billingCustomerId}|${l.o.tallyBillNo ?? ""}|${l.sku.name}`;
const creditWeight = (l: OrderLine) => Math.max(1, l.o.qtyCans * (l.o.ratePaise ?? 0));

/** A credit note is per bill and SKU; where a bill carries that SKU on two lines, each gives back its share. */
function creditOf(credits: Map<string, number>, weights: Map<string, number>, l: OrderLine, gstBp: number): number | null {
  const paid = credits.get(creditKey(l));
  if (paid == null) return null;
  const share = creditWeight(l) / (weights.get(creditKey(l)) ?? creditWeight(l));
  return Math.round((paid * share * 10000) / (10000 + gstBp));
}

/**
 * Billed lines, with their figures. `f` says which, in SQL (`LineFilter`); it
 * is always narrowed to billed lines. With `withUnverified` the lines still
 * waiting for dispatch verification are added whatever the window — they are
 * work, and a period that hid them would hide the backlog.
 *
 * The MONTHLY sale (a customer's dispatched value in a month) is a fact about
 * whole months, so it is summed over every billed line in the months the rows
 * fall in, not over the rows a window happens to hold.
 */
export async function detailRows(f: LineFilter, opts: { withUnverified?: boolean; withCancelled?: boolean } = {}): Promise<{ rows: DetailRow[]; billTotal: Map<string, number>; monthly: Map<string, number> }> {
  const [main, open] = await Promise.all([
    orderLines({ ...f, billed: true }),
    opts.withUnverified ? orderLines({ billed: true, openWork: true }) : Promise.resolve([] as OrderLine[]),
  ]);
  const seen = new Set(main.map((l) => l.o.id));
  /* A billed line that is Cancel is an invoice an administrator cancelled after
     the goods left: no sale, no margin. Only the register draws it, at nothing. */
  const ls = [...main, ...open.filter((l) => !seen.has(l.o.id))].filter((l) => opts.withCancelled || l.o.status !== "Cancel");
  const ids = ls.map((l) => l.o.id);
  const [details, costs, credits, freight] = await Promise.all([
    ids.length ? db.select().from(erpOrderDetails).where(inArray(erpOrderDetails.orderId, ids)) : Promise.resolve([] as (typeof erpOrderDetails.$inferSelect)[]),
    allocationCosts(ids),
    issuedCreditNotes(),
    freightSharesFor(ids),
  ]);
  /* The term the dispatch left on: the transport record's, else the billing party's — what Transport expenses reads. */
  const transportIds = [...new Set(details.map((d) => d.transportId).filter((x): x is string => !!x))];
  const transportTerm = new Map(
    transportIds.length
      ? (await db.select({ id: erpTransports.id, term: erpTransports.paymentType }).from(erpTransports).where(inArray(erpTransports.id, transportIds))).map((t) => [t.id, t.term] as const)
      : [],
  );
  const byId = new Map(ls.map((l) => [l.o.id, l]));
  const weights = new Map<string, number>();
  for (const d of details) {
    const l = byId.get(d.orderId);
    if (l && l.o.status !== "Cancel") weights.set(creditKey(l), (weights.get(creditKey(l)) ?? 0) + creditWeight(l));
  }
  const rows: DetailRow[] = [];
  for (const d of details) {
    const l = byId.get(d.orderId);
    if (!l) continue;
    const cancelled = l.o.status === "Cancel";
    const worked = billFigures({ type: l.type, qtyCans: l.o.qtyCans, litresPerCan: l.sku.litresPerCan, ratePaise: l.o.ratePaise, discountBp: l.o.discountBp, transportCostPaise: l.o.transportCostPaise, gstBp: d.gstBp });
    const bill = cancelled ? { ...worked, amountPaise: 0, discountedPaise: 0, finalPaise: 0 } : worked;
    /* An allocated lot always wins, even one with no rate yet. Only a line nobody
       allocated a lot to falls back on the sheet's cost, which is the WHOLE cost
       the sheet took off the amount — extras included, so none are added. */
    const allocated = (costs.get(l.o.id) ?? []).map((c) => (l.type === "Drum" ? c.rate : c.perCan));
    const share = freight.get(l.o.id) ?? null;
    const booked = d.extraExpensesPaise == null && !share ? null : (d.extraExpensesPaise ?? 0) + (share?.amountPaise ?? 0);
    const recovered = freightRecoveredPaise({ freightTerm: (d.transportId ? transportTerm.get(d.transportId) : null) ?? l.billing.freightTerm, chargedPaise: l.o.transportCostPaise, sharePaise: share?.amountPaise ?? null, otherPaise: d.extraExpensesPaise });
    const extras = booked == null ? null : booked - recovered;
    const costing = cancelled ? null : allocated.length
      ? lotCosting({ type: l.type, qtyCans: l.o.qtyCans, litres: bill.litres, costs: allocated, extraPaise: extras })
      : (d.sheetCostingPaise ?? null);
    rows.push({
      l,
      d,
      amount: bill.amountPaise,
      discounted: bill.discountedPaise,
      final: bill.finalPaise,
      litres: bill.litres,
      company: bill.company,
      costing,
      costSource: costing == null ? null : allocated.length ? "lots" : "sheet",
      notCostedWhy: costing != null ? null : cancelled ? "the invoice was cancelled" : allocated.length ? "a lot it drew has no rate (or a rate of zero)" : "no lot allocated",
      freight: share,
      freightRecovered: recovered,
      margin: margin({ amountPaise: bill.amountPaise, discountedPaise: bill.discountedPaise, costingPaise: costing, creditNotePaise: creditOf(credits, weights, l, d.gstBp) }),
      creditNote: creditOf(credits, weights, l, d.gstBp),
      monthId: monthId(d.dispatchDate),
    });
  }
  const billTotal = new Map<string, number>();
  for (const r of rows) {
    const bk = `${r.l.o.orderNo}|${r.l.o.billingCustomerId}`;
    billTotal.set(bk, (billTotal.get(bk) ?? 0) + (r.final ?? 0));
  }
  /* The bill is a round figure, as the Tally invoice is; each line keeps its exact amount. */
  for (const [k, v] of billTotal) billTotal.set(k, roundedTotal(v));
  return { rows, billTotal, monthly: await monthlySalesFor(rows.map((r) => r.d.dispatchDate)) };
}

/**
 * Each customer's dispatched value per month (keyed `<monthId>|<customer>`),
 * for the months these days fall in — each summed over the WHOLE month, so a
 * period that cuts a month in half cannot halve the figure beside it.
 */
export async function monthlySalesFor(days: (string | null)[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const months = [...new Set(days.map((d) => d?.slice(0, 7)).filter((m): m is string => !!m))];
  for (const m of months) {
    const w = monthWindow(m);
    const scope: LoadScope = { pd: `c:${w.from}:${w.to}`, window: w, ids: null, open: null };
    const ls = (await orderLines({ billed: true, window: { scope, on: "dispatch" } })).filter((l) => l.o.status !== "Cancel");
    const ds = ls.length ? await db.select({ id: erpOrderDetails.orderId, gst: erpOrderDetails.gstBp, day: erpOrderDetails.dispatchDate }).from(erpOrderDetails).where(inArray(erpOrderDetails.orderId, ls.map((l) => l.o.id))) : [];
    const d = new Map(ds.map((x) => [x.id, x]));
    for (const l of ls) {
      const x = d.get(l.o.id);
      const id = monthId(x?.day ?? null);
      if (!x || !id) continue;
      const bill = billFigures({ type: l.type, qtyCans: l.o.qtyCans, litresPerCan: l.sku.litresPerCan, ratePaise: l.o.ratePaise, discountBp: l.o.discountBp, transportCostPaise: l.o.transportCostPaise, gstBp: x.gst });
      const mk = `${id}|${l.o.billingCustomerId}`;
      out.set(mk, (out.get(mk) ?? 0) + (bill.amountPaise ?? 0));
    }
  }
  return out;
}

/**
 * Each order line's allocated lots' rates, in BOTH bases: `rate` is per can or
 * per litre as the lot is costed, `perCan` is always one can's value. A can line
 * multiplies by cans, so it must take `perCan` — taking `rate` priced a can line
 * that drew a litre-costed lot at cans × the price of ONE LITRE.
 */
type AllocRate = { rate: number | null; perCan: number | null };
async function allocationCosts(orderIds: string[]): Promise<Map<string, AllocRate[]>> {
  if (!orderIds.length) return new Map();
  /* The rates of the lots these lines drew — usually used up by now, so asked for by name rather than read off stock. */
  const codes = await db.select().from(erpBatchCodes).where(inArray(erpBatchCodes.orderId, orderIds));
  const [fg, pack] = await Promise.all([
    fgRates([...new Set(codes.filter((b) => b.lotFrom !== "pack").map((b) => b.lotCode))]),
    packBatchCosting([...new Set(codes.filter((b) => b.lotFrom === "pack").map((b) => b.lotCode))]),
  ]);
  const packRate = new Map([...pack].map(([k, c]) => [k, c.amountPaise == null || !c.cans ? null : Math.round(c.amountPaise / c.cans)]));
  const out = new Map<string, AllocRate[]>();
  for (const b of codes) {
    const fgr = b.lotFrom === "pack" ? null : (fg.get(`${b.finishedGoodId}|${b.lotCode}`) ?? null);
    const pr = b.lotFrom === "pack" ? (packRate.get(b.lotCode) ?? null) : null;
    const c: AllocRate = b.lotFrom === "pack" ? { rate: pr, perCan: pr } : { rate: fgr?.ratePaise ?? null, perCan: fgr?.perCanPaise ?? null };
    out.set(b.orderId, [...(out.get(b.orderId) ?? []), c]);
  }
  return out;
}

/** Order details is a register too: billed lines by dispatch date, plus every line still awaiting verification. */
const DETAILS_WINDOW = { label: "Dispatch date", default: REGISTER_DEFAULT } as const;

const orderDetails: ScreenModule = {
  key: "orderDetails",
  window: DETAILS_WINDOW,
  async load(ctx, s) {
    const scope = s ?? unscoped();
    const f: LineFilter = scope.ids?.length ? { ids: scope.ids } : { window: { scope, on: "dispatch" } };
    const wide = scope.ids?.length ? null : tooWide(await countLines({ ...f, billed: true }), scope);
    const [{ rows, billTotal, monthly }, targetRows] = await Promise.all([
      wide ? Promise.resolve({ rows: [] as DetailRow[], billTotal: new Map<string, number>(), monthly: new Map<string, number>() }) : detailRows(f, { withUnverified: !scope.ids?.length, withCancelled: true }),
      db.execute(sql`select customer_id as c, year as y, month as m, target_amount as t from monthly_targets`) as unknown as Promise<{ c: string; y: number; m: number; t: number }[]>,
    ]);
    /* The customer's target for the month a line was dispatched in — the CRM's
       Monthly Targets, the one customer target in MahekOne. */
    const targets = new Map(targetRows.map((x) => [`${x.c}|${monthId(`${x.y}-${String(x.m).padStart(2, "0")}-01`)}`, Number(x.t)]));
    const byNo = new Map<number, string[]>();
    rows.forEach((r) => byNo.set(r.l.o.orderNo, [...(byNo.get(r.l.o.orderNo) ?? []), r.l.o.id]));
    const gates = await scanGateFor(db, rows.filter((r) => r.d.verification !== "Verified").map((r) => r.l.o.id));
    const [invoiceFiles, corrects] = await Promise.all([invoiceFilesFor([...byNo.keys()]), canFor(ctx.user, "invoice.correct")]);
    const all: Col[] = [
      ...orderCols(["date", "orderNo", "billing", "sku", "qty"]),
      { k: "amount", l: "Amount", t: "m", pw: "viewSalesAmounts" },
      orderCol("rate"),
      { k: "billTotal", l: "Bill total", t: "m", pw: "viewSalesAmounts" },
      orderCol("discount"),
      { k: "dispatchDate", l: "Dispatch date", t: "d" },
      { k: "invoiceCheck", l: "Invoice check", t: "s" },
      { k: "verification", l: "Dispatch", t: "s" },
      { k: "vehicle", l: "Vehicle", t: "mono" },
      { k: "follow", l: "Transport follow-up", t: "t" },
      { k: "monthly", l: "Monthly sale", t: "m", pw: "viewSalesAmounts" },
      { k: "si", l: "Standing instructions", t: "t" },
      { k: "discounted", l: "Discounted amount", t: "m", pw: "viewSalesAmounts" },
      ...orderCols(["area", "transporter"]),
      { k: "transport", l: "Transport cost", t: "m" },
      { k: "extra", l: "Extra expenses", t: "m" },
      /* This line's share of the transporter's bill, split by litres on Logistics → Transport expenses. */
      { k: "freightShare", l: "Transport expense", t: "m", pw: "viewCost" },
      orderCol("bill"),
      { k: "payment", l: "Payment type", t: "t", pw: "viewCost" },
      { k: "margin", l: "Margin", t: "m", pw: "viewCost" },
      { k: "monthId", l: "Month", t: "t" },
      ...orderCols(["godown", "f"]),
    ];
    const { cols, hidden, hiddenKeys } = visibleCols(all, has(ctx));
    const amounts = ctx.powers.has("viewSalesAmounts");
    const cost = ctx.powers.has("viewCost");
    return {
      spec: {
        screen: "orderDetails",
        cols,
        hidden,
        stats: [
          { l: "Lines" },
          { l: "Orders", kind: "distinct", k: "orderNo" },
          { l: "Amount", kind: "sum", k: "amount", tone: "brand" },
          { l: "Not dispatched", where: { flag: "notVerified" }, tone: "warn" },
          { l: "Boxes to scan", where: { flag: "toScan" }, tone: "info" },
          { l: "Invoice rejected", where: { flag: "invoiceRejected" }, tone: "danger" },
        ],
        filters: ["verification", "invoiceCheck", "billing", "transporter", "area", "payment", "monthId", "amount"],
        groups: ["orderNo"],
        groupHead: ["date", "billing", "billTotal", "dispatchDate", "bill", "transporter", "area", "godown"],
        groupInvoice: "invoice",
        godownKey: "godown",
        bulk: [
          { id: "verify", l: "Confirm dispatch", prompt: DISPATCH_PROMPT("Every selected order leaves whole: each needs its invoice approved and every box scanned.") },
          { id: "extra", l: "Extra expenses", prompt: EXTRA_EXPENSE_PROMPT },
          /* Every line here is billed, so every one has an invoice. */
          { id: "printInvoices", l: "Print invoices", client: "printInvoices", fits: false },
        ],
        noDataLine: "Nothing billed yet. An order arrives here once it is billed; it is dispatched after its invoice is approved.",
      },
      tooWide: wide,
      rows: rows
        .sort((a, b) => (a.l.o.orderDate < b.l.o.orderDate ? 1 : a.l.o.orderDate > b.l.o.orderDate ? -1 : b.d.createdAt.getTime() - a.d.createdAt.getTime()))
        .map((r): ListRow => {
          const l = r.l;
          const d = r.d;
          const monthSale = r.monthId ? (monthly.get(`${r.monthId}|${l.o.billingCustomerId}`) ?? 0) : 0;
          const target = r.monthId ? (targets.get(`${l.o.billingCustomerId}|${r.monthId}`) ?? null) : null;
          const flags: string[] = [];
          if (!d.verification || d.verification === "Pending") flags.push("notVerified");
          const gate = gates.get(l.o.id) ?? null;
          if (gate) flags.push("toScan");
          if (d.verification !== "Verified") flags.push(d.invoiceCheck === "Approved" ? "invoiceApproved" : d.invoiceCheck === "Rejected" ? "invoiceRejected" : "invoiceToCheck");
          if (d.verification === "Verified" && !d.vehicleNo) flags.push("noVehicle");
          if (r.monthId && targetReached(monthSale, target)) flags.push("targetReached");
          /* Only somebody who may see the cost is told the margin went below zero. */
          if (cost && r.margin != null && r.margin < 0) flags.push("marginNegative");
          const verifiable = !d.verification || d.verification === "Pending";
          /* The invoice check is required before dispatch: a pending check holds the goods as a rejected one does. */
          const approved = d.invoiceCheck === "Approved";
          const rejected = d.invoiceCheck === "Rejected";
          const final = approved || d.verification === "Verified";
          const voided = l.o.status === "Cancel";
          const actions: ActionSpec[] = voided ? [{ id: "trace", l: "Trace this order", href: erpTraceHref(orderTraceCode(l.o.orderNo)) }] : [
            {
              id: "verify",
              l: "Confirm dispatch",
              primary: verifiable && !gate && approved,
              why: d.verification === "Verified" ? "Already dispatched." : rejected ? "The invoice was rejected; correct it first." : !approved ? "Waiting for the invoice check." : gate ? `Boxes to scan: ${gate}.` : "",
              prompt: DISPATCH_PROMPT(`Order ${l.o.orderNo} leaves whole — every billed line of it.`, l.o.vehicleNo),
            },
            ...(ctx.administrator && d.verification !== "Not Verify" ? [{ id: "notVerify", l: "Mark not verified", impact: { kind: "erp-dispatch-unverify", id: d.orderId } } as ActionSpec] : []),
            {
              id: "extra",
              l: "Extra expenses",
              why: d.extraExpensesPaise != null ? "Already entered" : "",
              prompt: EXTRA_EXPENSE_PROMPT,
            },
            { id: "edit", l: "Dispatch details", loadsForm: true, why: l.o.status === "Cancel" ? "This line is cancelled" : "" },
            { id: "invoiceFile", l: invoiceFiles.has(l.o.orderNo) ? "Replace invoice PDF" : "Add invoice PDF", why: invoiceFiles.has(l.o.orderNo) && final ? FINAL_INVOICE : "", primary: !invoiceFiles.has(l.o.orderNo), prompt: INVOICE_FILE_PROMPT(l.o.orderNo, invoiceFiles.has(l.o.orderNo)) },
            { id: "gst", l: "Change GST", why: final ? FINAL_INVOICE : "", prompt: { title: "GST", submit: "Save", fields: [{ k: "gst", l: "GST", t: "select", req: true, opts: ["18%", "0%"] }], init: { gst: d.gstBp ? "18%" : "0%" } } },
            /* The same two the Orders tabs carry, so a bill found here is undone or corrected here (`lineHandlers`). Both refuse once the order has left. */
            { id: "unbill", l: "Undo billing", why: final ? FINAL_INVOICE : "", impact: { kind: "erp-order-unbill", id: l.o.id } },
            changeInvoiceAction(l, final),
            ...(corrects ? [correctInvoiceLink(l.o.orderNo)] : []),
            { id: "select", l: "Show the whole order", href: erpLink("orderDetails", { f: (byNo.get(l.o.orderNo) ?? []).join(","), fl: `Order ${l.o.orderNo}` }) },
            { id: "view", l: "Open the order", href: erpLink("orders", { open: l.o.id }) },
            { id: "scan", l: gate ? "Scan its boxes" : "Dispatch desk", primary: !!gate, href: erpDispatchHref(l.o.orderNo) },
            { id: "labels", l: "Print dispatch stickers", href: !rejected && d.verification !== "Verified" ? erpLabelsHref({ order: l.o.orderNo }) : undefined, why: d.verification === "Verified" ? "It has left." : rejected ? "The invoice was rejected." : "" },
            { id: "trace", l: "Trace this order", href: erpTraceHref(orderTraceCode(l.o.orderNo)) },
          ];
          const credit = l.billing.creditDays ?? null;
          return {
            id: l.o.id,
            v: withoutHidden(
              {
                follow: d.transportFollowUp,
                date: l.o.orderDate,
                orderNo: String(l.o.orderNo),
                billing: l.billing.name,
                sku: l.sku.name,
                rate: l.o.ratePaise,
                billTotal: billTotal.get(`${l.o.orderNo}|${l.o.billingCustomerId}`) ?? null,
                discount: l.o.discountBp == null ? null : l.o.discountBp / 100,
                dispatchDate: d.dispatchDate,
                invoiceCheck: d.invoiceCheck,
                verification: voided ? "Invoice cancelled" : d.verification === "Verified" ? "Dispatched" : d.verification === "Not Verify" ? "Not verified" : gate ? "Scanning" : approved ? "Ready to dispatch" : rejected ? "Invoice rejected" : "Waiting for the invoice check",
                vehicle: d.vehicleNo,
                qty: l.o.qtyCans,
                monthly: r.monthId ? monthSale : null,
                amount: r.amount,
                si: l.si,
                discounted: r.discounted,
                orderId: l.o.id,
                area: l.delivery.area,
                transporter: l.o.transporter ?? l.delivery.p?.transporter ?? null,
                transport: l.o.transportCostPaise,
                extra: d.extraExpensesPaise,
                freightShare: r.freight?.amountPaise ?? null,
                bill: l.o.tallyBillNo,
                invoice: `${invoiceFiles.has(l.o.orderNo) ? "y" : "n"}:${l.o.orderNo}`,
                payment: l.billing.freightTerm === "paid_by_customer" ? "Paid by customer" : l.billing.freightTerm,
                margin: r.margin,
                monthId: r.monthId,
                godown: l.godown,
              } as Record<string, CellValue>,
              hiddenKeys,
            ),
            flags,
            title: `${l.billing.name} · order ${l.o.orderNo}`,
            header: `${l.sku.name} · ${nf(l.o.qtyCans)} cans${d.dispatchDate ? ` · dispatched ${fd(d.dispatchDate)}` : ""}`,
            fields: [
              { l: "Delivery party", v: l.delivery.name },
              { l: "Type", v: l.type === "Drum" ? "Drum" : "Can", der: true },
              { l: "Litres dispatched", v: nf(r.litres), der: true },
              { l: "GST", v: d.gstBp ? "18%" : "0%" },
              { l: "Company", v: r.company, der: true },
              ...(r.freight && cost
                ? [{ l: "Transport expense", v: `${inr(r.freight.amountPaise)} · ${freightBillNo(r.freight.billNo)} (${r.freight.status === "paid" ? "paid" : "not paid yet"})`, der: true }]
                : []),
              ...(amounts ? [{ l: "Final amount", v: r.final == null ? "—" : inr(r.final), der: true }] : []),
              ...(cost
                ? [
                    { l: "Lot-code costing", v: r.costing == null ? `Not costed — ${r.notCostedWhy ?? "no cost"}` : r.costSource === "sheet" ? `${inr(r.costing)} · from the old order sheet` : inr(r.costing), der: true },
                    { l: "Cost price per can", v: r.costing == null ? "—" : inr(Math.round(r.costing / l.o.qtyCans)), der: true },
                    { l: "Credit note amount (before GST)", v: r.creditNote == null ? "—" : inr(r.creditNote) },
                  ]
                : []),
              { l: "Order fulfil days", v: d.dispatchDate ? String(daysBetween(l.o.orderDate, d.dispatchDate)) : "—", der: true },
              { l: "Credit days", v: credit == null ? "—" : String(credit), der: true },
              { l: "Due date", v: d.dispatchDate && credit != null ? fd(addDaysIso(d.dispatchDate, credit)) : "—", der: true },
              { l: "Segment and counter type", v: `${l.delivery.p?.segment ?? ""} ${(l.delivery.p?.counterTypes ?? []).join(", ")}`.trim() || "—", der: true },
              { l: "Salesman", v: l.delivery.salesPerson ?? "—", der: true },
              ...(amounts ? [{ l: "Monthly target", v: target == null ? "—" : inr(target), der: true }] : []),
              { l: "Dispatch status", v: d.dispatchStatus },
              { l: "Tally invoice", v: `${l.o.tallyBillNo ?? "—"}${l.o.invoiceDate ? ` · ${fd(l.o.invoiceDate)}` : ""}` },
              { l: "Invoice check", v: d.invoiceCheck === "Approved" ? (d.invoiceCheckedAt ? `Approved · ${stamp(d.invoiceCheckedAt)}` : "Approved") : d.invoiceCheck === "Rejected" ? `Rejected — ${d.invoiceCheckNote ?? ""}` : "Waiting for the checker" },
              ...(d.verification === "Verified" ? [{ l: "Vehicle", v: d.vehicleNo ?? "Not recorded" }, { l: "Driver / transporter", v: d.driver ?? "—" }, { l: "Dispatch remark", v: d.dispatchRemark ?? "—" }] : []),
            ],
            actions,
            panel: { kind: "orderInvoice", data: invoicePanelData(l.o.orderNo, [l], ctx, l.o.transporter ?? l.delivery.p?.transporter ?? null) },
            by: stampLine(null, d.createdAt).replace(/^Created/, "Added to order details"),
          };
        }),
    };
  },
  formLoaders: { edit: editForm },
  forms: { edit: (ctx, h, _l, id) => saveEdit(ctx, h, id) },
  bulk: {
    verify: (ctx, ids, values) => verify(ctx, ids, values),
    extra: (ctx, ids, values) => setExtraExpenses(ctx, ids, values),
  },
  actions: {
    verify: (ctx, id, values) => verify(ctx, [id], values),
    extra: (ctx, id, values) => setExtraExpenses(ctx, [id], values),
    invoiceFile: (ctx, id, values) => doInvoiceFile(ctx, id, values ?? {}),
    async unbill(ctx, id, values) {
      const refusal = await confirmImpact("erp-order-unbill", id, readConfirmation(values));
      return refusal ?? doUnbill(ctx, [id]);
    },
    changeInvoice: (ctx, id, values) => doChangeInvoice(ctx, id, values),
    async notVerify(ctx, id, values) {
      if (!ctx.administrator) return err("Only an administrator marks a line not verified.", "not_permitted");
      const refusal = await confirmImpact("erp-dispatch-unverify", id, readConfirmation(values));
      if (refusal) return refusal;
      await db.update(erpOrderDetails).set({ verification: "Not Verify", updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(erpOrderDetails.orderId, id));
      await erpAudit(ctx, "erp.detail.notVerify", "erp_order_detail", id);
      await syncBookOrders(await orderNosOf([id]));
      return okVoid("Marked not verified");
    },
    async gst(ctx, id, values) {
      const gst = values.gst === "0%" ? 0 : values.gst === "18%" ? 1800 : null;
      if (gst == null) return fieldErr("gst", "GST is required");
      const [d] = await db.select().from(erpOrderDetails).where(eq(erpOrderDetails.orderId, id));
      if (!d) return err("That line is not in order details.", "not_found");
      if (d.verification === "Verified" || d.invoiceCheck === "Approved") return err(`${FINAL_INVOICE}.`, "not_permitted");
      const nos = await orderNosOf([id]);
      const before = invoiceSnapshot(await orderLines({ orderNos: nos }));
      await db.update(erpOrderDetails).set({ gstBp: gst, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(erpOrderDetails.orderId, id));
      for (const n of nos) await reopenInvoiceCheck(ctx, n, before);
      await erpAudit(ctx, "erp.detail.gst", "erp_order_detail", id, { gstBp: d.gstBp }, { gstBp: gst });
      await syncBookOrders(await orderNosOf([id]));
      return okVoid(`GST ${values.gst} · billed by ${gst ? "Mahek Marketing India" : "Mylac"}`);
    },
  },
};

/** Who takes the goods to the party: a transporter (proof: the LR) or our own vehicle (proof: the customer-signed copy). */
export const DELIVERED_BY = ["Transporter", MAHEK_VEHICLE, PORTER] as const;

/** Asked only for a Porter. Optional on an order — one is often booked last — and required at dispatch. */
const VEHICLE_FIELD: FieldSpec = { k: "vehicleNo", l: "Vehicle number", t: "text", when: { k: "deliveredBy", eq: PORTER }, hint: "The Porter's vehicle. It can be left for now; dispatch asks for it." };

const plateText = (v: string | undefined | null) => text(v ?? undefined)?.toUpperCase().replace(/\s+/g, " ") ?? null;

/** The vehicle number an order keeps beside its carrier: a Porter's only. `kept` stands for a form that never sent the box. */
function vehicleOf(carrier: string | null, sent: string | undefined, kept: string | null): string | null {
  if (!isPorter(carrier)) return null;
  return sent === undefined ? kept : plateText(sent);
}

/**
 * The transporter a form means. "Delivered by: Mahek Vehicle" IS the transporter;
 * an older page that sends no `deliveredBy` keeps meaning what its transporter box says.
 */
export function carrierOf(h: Record<string, string>): string {
  if ((h.deliveredBy ?? "").trim() === MAHEK_VEHICLE) return MAHEK_VEHICLE;
  if ((h.deliveredBy ?? "").trim() === PORTER) return PORTER;
  if ((h.deliveredBy ?? "").trim() === "Transporter" && needsSignedCopy(h.transporter)) return "";
  return h.transporter ?? "";
}

/** What dispatch records as the goods leave (PRD step 9) — asked on the row, the bulk bar and the Dispatch desk alike. */
export const DISPATCH_PROMPT = (sub: string, vehicleNo?: string | null): NonNullable<ActionSpec["prompt"]> => ({
  title: "Confirm dispatch",
  sub,
  submit: "Dispatch",
  fields: [
    { k: "date", l: "Dispatch date", t: "date", req: true },
    { k: "vehicle", l: "Vehicle / tempo / truck no.", t: "text", hint: "Needed for a Mahek Vehicle or a Porter. Bills on the same vehicle the same day travel as one trip in Logistics." },
    { k: "driver", l: "Driver or transporter", t: "text", hint: "For a Mahek Vehicle: the driver's name and mobile — Logistics rings them for updates." },
    { k: "remark", l: "Dispatch remark or exception", t: "area", mic: true },
  ],
  init: { date: today(), ...(vehicleNo ? { vehicle: vehicleNo } : {}) },
});

/**
 * CONFIRM DISPATCH: the date, the vehicle, Verified and Dispatched, stamped.
 *
 * An order leaves WHOLE (rule 1 — one order, one bill): asking for one line
 * dispatches every billed line of its order, and the order goes only when its
 * invoice has been APPROVED by the checker (step 6) and every box on it has
 * been scanned. Goods that will go later were moved to an order of their own
 * before billing, so there is no part to leave behind.
 */
async function verify(ctx: ErpContext, ids: string[], values: Record<string, string>): Promise<Result<unknown>> {
  const date = text(values.date);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return fieldErr("date", "Dispatch date is required");
  const vehicle = plateText(values.vehicle);
  const driver = text(values.driver);
  const remark = text(values.remark);
  const orders = await wholeOrders(ids);
  const details = await db.select().from(erpOrderDetails).where(inArray(erpOrderDetails.orderId, [...orders.values()].flat().map((l) => l.o.id)));
  const d = new Map(details.map((x) => [x.orderId, x]));
  const go: OrderLine[] = [];
  const refused: string[] = [];
  for (const [no, order] of orders) {
    const billed = order.filter((l) => l.inDetails && l.o.status !== "Cancel");
    const waiting = billed.filter((l) => {
      const v = d.get(l.o.id)?.verification;
      return !v || v === "Pending";
    });
    if (!waiting.length) {
      refused.push(`order ${no} has ${billed.length ? "already left" : "no bill"}`);
      continue;
    }
    const unbilled = order.filter((l) => l.o.status !== "Cancel" && !l.inDetails);
    if (unbilled.length) {
      refused.push(`order ${no} has ${plural(unbilled.length)} not on its bill`);
      continue;
    }
    if (waiting.some((l) => d.get(l.o.id)?.invoiceCheck !== "Approved")) {
      refused.push(`order ${no}'s invoice ${waiting.some((l) => d.get(l.o.id)?.invoiceCheck === "Rejected") ? "was rejected" : "is waiting for the invoice check"}`);
      continue;
    }
    const earlier = waiting.find((l) => date < l.o.orderDate);
    if (earlier) return fieldErr("date", `Order ${earlier.o.orderNo} was taken on ${fd(earlier.o.orderDate)}; it cannot leave before that`);
    go.push(...waiting);
  }
  /* A line whose lots carry box ids leaves only once every box on it has been scanned at the dispatch desk — and the order leaves whole, so one unscanned line holds it. */
  const gates = await scanGateFor(db, go.map((l) => l.o.id));
  const held = new Set(go.filter((l) => gates.get(l.o.id)).map((l) => l.o.orderNo));
  for (const no of held) {
    const l = go.find((x) => x.o.orderNo === no && gates.get(x.o.id))!;
    refused.push(`order ${no} · ${l.sku.name} has ${gates.get(l.o.id)} still to scan at the Dispatch desk`);
  }
  const leaving = go.filter((l) => !held.has(l.o.orderNo));
  if (!leaving.length) return err(`Not dispatched: ${refused.join("; ")}.`, "rule_violation");
  /* OUR OWN VEHICLE IS RUNG FOR UPDATES, so it cannot leave unnamed: which vehicle, and who is driving it. */
  const own = leaving.find((l) => isMahekVehicle(l.o.transporter ?? l.delivery.p?.transporter));
  if (own && !vehicle) return fieldErr("vehicle", `Order ${own.o.orderNo} goes in a Mahek Vehicle — enter the vehicle number`);
  if (own && !driver) return fieldErr("driver", `Order ${own.o.orderNo} goes in a Mahek Vehicle — enter the driver's name and mobile`);
  /* What was typed now stands; a Porter left blank here keeps the number already on the order. */
  const vehicleFor = (l: OrderLine) => vehicle ?? l.o.vehicleNo ?? null;
  const unnamed = leaving.find((l) => isPorter(l.o.transporter ?? l.delivery.p?.transporter) && !vehicleFor(l));
  if (unnamed) return fieldErr("vehicle", `Order ${unnamed.o.orderNo} goes by Porter — enter the vehicle number`);
  await db.transaction(async (tx) => {
    for (const no of new Set(leaving.map((l) => l.o.orderNo))) {
      const mine = leaving.filter((l) => l.o.orderNo === no);
      const plate = vehicleFor(mine[0]);
      await tx
        .update(erpOrderDetails)
        .set({ verification: "Verified", dispatchStatus: "Dispatched", dispatchedAt: new Date(), dispatchDate: date, vehicleNo: plate, driver, dispatchRemark: remark, updatedAt: new Date(), updatedById: ctx.user.id })
        .where(inArray(erpOrderDetails.orderId, mine.map((l) => l.o.id)));
      if (isPorter(mine[0].o.transporter ?? mine[0].delivery.p?.transporter))
        await tx.update(erpOrders).set({ vehicleNo: plate, updatedAt: new Date(), updatedById: ctx.user.id }).where(inArray(erpOrders.id, mine.map((l) => l.o.id)));
    }
    await markDispatched(tx, leaving.map((l) => l.o.id), ctx.user.id, date);
    /* §18: what was verified together leaves as one consignment, and reaches Logistics now — on the trip its vehicle makes. */
    await openTransports(tx, leaving, date, ctx.user.id, new Map([...d].map(([k, v]) => [k, v.extraExpensesPaise ?? null])));
  });
  const nos = [...new Set(leaving.map((l) => l.o.orderNo))];
  await erpAudit(ctx, "erp.detail.verify", "erp_order_detail", leaving.map((l) => l.o.id).join(","), null, { dispatchDate: date, vehicle, driver, remark });
  await syncBookOrders(nos);
  /* Logistics picks it up from here: boxes, tracking link, the first line of its timeline. */
  await (await import("../logistics")).afterDispatch(ctx, nos);
  return okVoid(`Dispatched · order${nos.length === 1 ? "" : "s"} ${nos.join(", ")}${vehicle ? ` on ${vehicle}` : " · no vehicle recorded"}${refused.length ? `. Not dispatched: ${refused.join("; ")}` : ""}`);
}

/* ======================================================= the hand-over to Logistics */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * DISPATCH-VERIFIED LINES BECOME A CONSIGNMENT, every time. Lines of one order
 * and one bill verified together are one `erp_transports` row; a line verified
 * later joins that row only while it is still at the gate (no LR, not yet at
 * the transporter) and was opened by a verify of this order. Anything else —
 * an order shipped in a second go, or an order number that already carries a
 * row from the Taken Order history, closed or on the road — opens a row of its
 * own. Until 0279 the table was unique on the order number and those lines
 * opened nothing, so they never reached Logistics.
 *
 * Writes `erp_order_details.transport_id` for each line. Returns the order
 * numbers touched, for `afterDispatch`.
 */
export async function openTransports(
  tx: Tx | typeof db,
  ls: OrderLine[],
  date: string,
  userId: string | null,
  extra: Map<string, number | null> = new Map(),
): Promise<number[]> {
  const groups = new Map<string, OrderLine[]>();
  for (const l of ls) {
    const k = `${l.o.orderNo}|${l.o.tallyBillNo ?? ""}`;
    groups.set(k, [...(groups.get(k) ?? []), l]);
  }
  for (const g of groups.values()) {
    const first = g[0];
    /* A line already on a consignment (verified, un-verified, verified again) stays on it. */
    const have = (await tx.execute(sql`
      select d.order_id as id, d.transport_id as tid from erp_order_details d
        join erp_transports t on t.id = d.transport_id
       where d.order_id in ${g.map((l) => l.o.id)}
    `)) as unknown as { id: string; tid: string }[];
    const placed = new Set(have.map((h) => h.id));
    const rest = g.filter((l) => !placed.has(l.o.id));
    if (!rest.length) continue;
    const [open] = (await tx.execute(sql`
      select t.id from erp_transports t
       where t.order_no = ${first.o.orderNo}
         and coalesce(t.bill_no, '') = ${first.o.tallyBillNo ?? ""}
         and t.lr_id is null and coalesce(t.lr_no, '') = ''
         and t.material_stage = 'Dispatched'
         and exists (select 1 from erp_order_details d where d.transport_id = t.id)
       order by t.created_at desc
       limit 1
       for update
    `)) as unknown as { id: string }[];
    let tid = open?.id ?? null;
    if (!tid) {
      const [taken] = (await tx.execute(sql`select 1 from erp_transports where id = ${rest[0].o.id}`)) as unknown as unknown[];
      tid = taken ? erpId("etrn") : rest[0].o.id;
      const expense = rest.map((l) => extra.get(l.o.id)).find((v) => v != null) ?? null;
      await tx.insert(erpTransports).values({
        id: tid,
        orderNo: first.o.orderNo,
        billDate: date,
        billingCustomerId: first.o.billingCustomerId,
        billNo: first.o.tallyBillNo,
        transporter: first.o.transporter ?? first.delivery.p?.transporter ?? null,
        /* Our own vehicle is on the road the moment it leaves, and the driver is rung from today. */
        ...(needsSignedCopy(first.o.transporter ?? first.delivery.p?.transporter) ? { trackStatus: "Track", reminderDate: date } : {}),
        area: first.delivery.area,
        paymentType: first.billing.freightTerm,
        extraExpensePaise: expense,
        updatedById: userId,
      });
    }
    await tx.update(erpOrderDetails).set({ transportId: tid }).where(inArray(erpOrderDetails.orderId, rest.map((l) => l.o.id)));
    /* The vehicle dispatch recorded puts the bill on that vehicle's trip for the day (PRD step 10). */
    const [veh] = (await tx.execute(sql`
      select d.vehicle_no as "vehicleNo", d.driver from erp_order_details d
       where d.order_id in ${rest.map((l) => l.o.id)} and d.vehicle_no is not null
       limit 1
    `)) as unknown as { vehicleNo: string | null; driver: string | null }[];
    await assignTripsAtDispatch(tx, [{ transportId: tid, date, vehicleNo: veh?.vehicleNo ?? null, driver: veh?.driver ?? null, transporter: first.o.transporter ?? first.delivery.p?.transporter ?? null }], userId);
  }
  return [...new Set(ls.map((l) => l.o.orderNo))];
}

/**
 * THE NET UNDER THE HAND-OVER. Every line dispatch-verified in the last
 * `erp.logistics.syncDays` that is on no consignment gets one, dated its own
 * dispatch date — the lines the old one-row-per-order rule skipped, and any a
 * failed write left behind. Run when Logistics opens and hourly; a line already
 * placed costs nothing.
 */
export async function syncDispatchedTransports(userId: string | null, days: number): Promise<number> {
  const rows = (await db.execute(sql`
    select d.order_id as id, d.dispatch_date::text as date
      from erp_order_details d
     where d.verification = 'Verified'
       and d.dispatch_date is not null
       and d.dispatch_date >= (now() at time zone ${APP_TIMEZONE})::date - ${days}::int
       and (d.transport_id is null or not exists (select 1 from erp_transports t where t.id = d.transport_id))
  `)) as unknown as { id: string; date: string }[];
  if (!rows.length) return 0;
  const all = await lines(rows.map((r) => r.id));
  const byDate = new Map<string, OrderLine[]>();
  const dateOf = new Map(rows.map((r) => [r.id, r.date]));
  for (const l of all) {
    const day = dateOf.get(l.o.id)!;
    byDate.set(day, [...(byDate.get(day) ?? []), l]);
  }
  const extras = new Map(
    (await db.select({ id: erpOrderDetails.orderId, x: erpOrderDetails.extraExpensesPaise }).from(erpOrderDetails).where(inArray(erpOrderDetails.orderId, all.map((l) => l.o.id)))).map((r) => [r.id, r.x ?? null]),
  );
  const orderNos = new Set<number>();
  for (const [day, ls] of byDate) {
    const nos = await db.transaction((tx) => openTransports(tx, ls, day, userId, extras));
    nos.forEach((n) => orderNos.add(n));
  }
  if (orderNos.size) await (await import("../logistics")).afterDispatchFor(userId, [...orderNos]);
  return all.length;
}

/** Asked wherever a line's extra expenses are entered: Orders → Billing & dispatch and Logistics → Paid freight. */
export const EXTRA_EXPENSE_PROMPT: NonNullable<ActionSpec["prompt"]> = {
  title: "Enter extra expenses",
  submit: "Save",
  fields: [{ k: "amount", l: "Extra expenses (₹)", t: "num", req: true, min: 0 }],
};

/**
 * ONE writer for a line's extra expenses, whichever screen it is entered on.
 * The bill's transport record carries the same figure (copied when it opened),
 * so it is written there too — Orders used to skip that half.
 */
export async function setExtraExpenses(ctx: ErpContext, ids: string[], values: Record<string, string>): Promise<Result<unknown>> {
  const amount = paise(values.amount);
  if (amount == null || amount < 0) return fieldErr("amount", "Extra expenses are required");
  const res = await db
    .update(erpOrderDetails)
    .set({ extraExpensesPaise: amount, updatedAt: new Date(), updatedById: ctx.user.id })
    .where(and(inArray(erpOrderDetails.orderId, ids), sql`${erpOrderDetails.extraExpensesPaise} is null`))
    .returning({ id: erpOrderDetails.orderId });
  if (!res.length) return err("Extra expenses are already entered on these lines.", "rule_violation");
  await db.execute(sql`
    update erp_transports t set extra_expense_paise = ${amount}
     where t.extra_expense_paise is null
       and (t.id in ${res.map((r) => r.id)}
            or t.id in (select d.transport_id from erp_order_details d where d.order_id in ${res.map((r) => r.id)}))
  `);
  await erpAudit(ctx, "erp.detail.extra", "erp_order_detail", res.map((r) => r.id).join(","), null, { amount });
  return okVoid(`Extra expenses on ${plural(res.length)}`);
}

/* ============================================================ dispatch register */

/**
 * WHAT IS STILL TO GO OUT, for the dispatch team: every line Under Process or
 * Ready that has not been dispatch-verified — who it is billed to, where it is
 * delivered, what it is, what it weighs and who carries it. Nothing that has
 * left is here; that is Billing & dispatch and Logistics. A billed line still
 * on the floor stays until it is verified, because the lorry has not taken it.
 *
 * Read-only: every column carries an Excel filter (`ListSpec.colFilters`), and
 * the work itself is done where it always was — a row opens the order on the
 * Orders screen, the dispatch desk or the sticker print.
 */
export function isRegisterLine(l: OrderLine): boolean {
  return (
    (l.o.status === "Under Process" || l.o.status === "Ready") &&
    !l.dispatched &&
    /* An old sheet line finished outside the ERP (entry Done, never billed here) is not waiting for anything. */
    (l.o.entryStatus !== "Done" || l.inDetails)
  );
}

const DUE_SHORT: Record<NonNullable<Due>, string> = { today: "Today", tomorrow: "Tomorrow", late: "Late" };

/** The line's transporter, the delivery party's default said as one rather than drawn as set on the line. */
function registerTransporter(l: OrderLine): string {
  if (l.o.transporter) return l.o.transporter;
  const def = l.delivery.p?.transporter;
  return def ? `${def} (party default)` : "No transporter";
}

const dispatchRegister: ScreenModule = {
  key: "dispatchRegister",
  async load(ctx, s) {
    const all = s?.ids?.length ? await orderLines({ ids: s.ids }) : await orderLines({ openWork: true });
    const shown = all.filter(isRegisterLine);
    const cols: Col[] = [
      orderCol("orderNo", { l: "Order ID" }),
      orderCol("billing", { l: "Customer (billing party)" }),
      orderCol("delivery"),
      orderCol("sku", { l: "Product" }),
      orderCol("weight", { l: "Weight" }),
      orderCol("transporter", { l: "Transport" }),
      orderCol("status"),
      { k: "when", l: "Due", t: "t" },
      orderCol("qty", { l: "Cans" }),
      orderCol("boxes"),
      orderCol("city", { l: "Delivery city" }),
      orderCol("bill", { l: "Bill no." }),
      orderCol("date"),
      orderCol("godown"),
    ];
    return {
      spec: {
        screen: "dispatchRegister",
        cols,
        hidden: [],
        readOnly: true,
        /* Its column funnels became sections of the one Filters pop-up. */
        filters: ["billing", "delivery", "sku", "transporter", "when", "city", "weight", "qty", "boxes"],
        stats: [
          { l: "Orders", kind: "distinct", k: "orderNo" },
          { l: "Lines" },
          { l: "Boxes", kind: "sum", k: "boxes" },
          { l: "Weight", kind: "sum", k: "weight", missing: "without a weight" },
          { l: "Today", where: { k: "when", in: ["Today"] }, tone: "brand" },
          { l: "Tomorrow", where: { k: "when", in: ["Tomorrow"] } },
          { l: "Late", where: { k: "when", in: ["Late"] }, tone: "danger" },
        ],
        /* Ticking rows reads what they add up to — the lorry is booked by the weight. */
        selectSum: [
          { k: "weight", l: "kg", missing: "without a weight" },
          { k: "boxes", l: "boxes", one: "box" },
          { k: "qty", l: "cans", one: "can" },
          { k: "orderNo", l: "orders", one: "order", kind: "distinct" },
          { k: "delivery", l: "delivery parties", one: "delivery party", kind: "distinct" },
        ],
        chips: "status",
        groups: ["orderNo"],
        groupSel: true,
        agg: [
          { k: "boxes", l: "boxes" },
          { k: "weight", l: "kg", missing: "without a weight" },
        ],
        godownKey: "godown",
        noDataLine: "Nothing waiting to go out. Lines appear here once they are Under Process or Ready, and leave once they are dispatch-verified.",
      },
      rows: shown.map((l): ListRow => ({
        id: l.o.id,
        v: {
          orderNo: String(l.o.orderNo),
          billing: l.billing.name,
          delivery: l.delivery.name,
          sku: l.sku.name,
          weight: l.weightKg,
          transporter: registerTransporter(l),
          status: l.o.status,
          when: l.due ? DUE_SHORT[l.due] : l.o.dispatchOn ? "Later" : "Not planned",
          qty: l.o.qtyCans,
          boxes: l.boxed ? l.boxes : null,
          city: l.delivery.city,
          bill: l.o.tallyBillNo,
          date: l.o.orderDate,
          godown: l.godown,
        },
        flags: lineFlags(l),
        title: l.delivery.name,
        header: [`Order ${l.o.orderNo}`, l.due ? DUE_WORD[l.due] : "", l.si.replace(/( - )+$/, "")].filter(Boolean).join(" · "),
        fields: [
          { l: "Billing party", v: l.billing.name },
          { l: "Delivery party", v: `${l.delivery.name}${l.delivery.city ? ` · ${l.delivery.city}` : ""}` },
          { l: "Product", v: `${l.sku.name} · ${nf(l.o.qtyCans)} cans${l.boxed ? ` · ${nf(l.boxes)} boxes` : ""}` },
          { l: "Weight", v: l.weightKg == null ? "No weight in the catalogue for this SKU" : `${nf(l.weightKg)} kg`, der: true },
          { l: "Transport", v: registerTransporter(l) },
          { l: "Dispatch on", v: l.o.dispatchOn ? fd(l.o.dispatchOn) : "Not planned" },
          { l: "Tally invoice", v: l.o.tallyBillNo ? `${l.o.tallyBillNo}${l.o.invoiceDate ? ` · ${fd(l.o.invoiceDate)}` : ""}` : "Not billed yet" },
          { l: "Standing instructions", v: l.si || "—", der: true },
          { l: "Remark / customer instructions", v: l.o.remark || "—" },
        ],
        actions: [
          { id: "open", l: "Open the order", primary: true, href: erpLink("orders", { f: l.o.id, fl: `Order ${l.o.orderNo}` }) },
          ...(l.o.status === "Ready" ? [{ id: "scan", l: "Scan boxes at dispatch", href: erpDispatchHref(l.o.orderNo) } as ActionSpec] : []),
          { id: "labels", l: "Print dispatch stickers", href: erpLabelsHref({ order: l.o.orderNo }) },
        ],
        by: stampLine(l.by, l.o.createdAt),
      })),
    };
  },
};

export const SALES_SCREENS: ScreenModule[] = [
  orderList("orders"),
  orderList("verifyOrders"),
  orderList("pendingOrders"),
  orderList("readyOrders"),
  orderList("toBill"),
  orderList("billRequested"),
  orderList("invoiceCheck"),
  batchCodes,
  orderList("labels"),
  orderDetails,
  dispatchRegister,
];

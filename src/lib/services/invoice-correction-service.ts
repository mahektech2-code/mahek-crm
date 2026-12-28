import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  attachments,
  auditLog,
  bills,
  complaints,
  customers,
  erpOrderDetails,
  erpOrders,
  erpOrderTracking,
  invoiceCorrections,
  mbosDeletions,
  orders,
  paymentReceipts,
  payments,
  sheetOrderRows,
  tallyEinvoices,
  tallyVouchers,
  type InvoiceFieldChange,
} from "@/db/schema";
import { roundedTotal } from "@/lib/bill-round";
import { calendarDate, type BusinessDate } from "@/lib/business-date";
import {
  creditNoted,
  liveGstPapers,
  onlyChanged,
  parseInvoiceRef,
  readDraft,
  releaseAll,
  releaseExcess,
  type CancelDraft,
  type DraftLine,
  type EditDraft,
  type InvoiceDraft,
  type MoneyPlan,
  type PaidLine,
} from "@/lib/engines/invoice-correction";
import { matchKey, tallyNumberOf } from "@/lib/engines/tally-compare";
import { bookBillRef, erpOrdersLive, syncBookOrders } from "@/lib/erp/book";
import { invoiceKey, type InvoiceSnapshot } from "@/lib/erp/engines/order-flow";
import { billFigures, orderType } from "@/lib/erp/engines/sales";
import { bindInvoiceFile, invoiceFilesFor, regenerateTracking } from "@/lib/erp/order-tracking";
import { accountsCtx, addReview, invoiceHolders, invoiceSnapshot, orderLines, releaseLine, reopenInvoiceCheck, skuCatalogue, type OrderLine, type Sku } from "@/lib/erp/screens/sales";
import { money, shortDate } from "@/lib/format";
import { recomputeBillPaid, recomputeBillStatuses, recomputeBuyingCycle, recomputeFollowUpState, recomputeOutstanding, today } from "@/lib/recompute";
import { err, fieldErr, ok, type Result } from "@/lib/result";
import type { User } from "@/db/schema";
import { cancelledNumberRefusal } from "./cancelled-invoices";
import { recomputeSalesPerformance } from "./performance-service";
import { isThirdPartyShop } from "./third-party-activity";

/* ---------------------------------------------------------------------------
 * A SALES INVOICE CORRECTED OR CANCELLED, at any stage, by the platform
 * administrator. The rules are in `engines/invoice-correction.ts`; the reasons
 * in docs/agents/invoice-corrections.md. In short:
 *
 *  - an invoice is corrected WHOLE: every ERP order on its number;
 *  - the ERP's lines are what is corrected, and the order book, the bill, the
 *    ledger, targets and performance are rebuilt from them;
 *  - stock never moves for goods that left. They come back only as a customer
 *    return. Orders still here give their lots and boxes back;
 *  - no money is lost: what the bill can no longer hold goes on account;
 *  - nothing is written to Tally. The correction waits on "Update in Tally".
 *
 * `planCorrection` answers the impact modal AND the act, so what was shown and
 * what is written are one reading. Callers check `invoice.correct`.
 * ------------------------------------------------------------------------- */

const newId = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type InvoiceStateLine = DraftLine & { id: string; name: string; dispatched: boolean; amountPaise: number };
export type InvoiceStateBill = { id: string; ref: string; orderNo: number | null; orderId: string | null; billNo: string; amount: number; paid: number };
export type InvoiceState = {
  ref: string;
  /** `erp`: lines behind it. `bill`: a bill from the sheets or typed, whose lines MahekOne does not hold. */
  kind: "erp" | "bill";
  invoiceNo: string;
  invoiceDate: string;
  customer: { id: string; name: string };
  /** Null where the orders went to different parties. */
  delivery: { id: string; name: string } | null;
  orderNos: number[];
  lines: InvoiceStateLine[];
  bills: InvoiceStateBill[];
  amountPaise: number;
  paidPaise: number;
  dispatched: "none" | "some" | "all";
  file: { id: string; filename: string } | null;
  gstPapers: string | null;
  tallyParty: string | null;
  stamp: string;
};

const stampOf = (v: unknown) => createHash("sha1").update(JSON.stringify(v)).digest("hex").slice(0, 20);

type LoadedErp = { state: InvoiceState; byNo: Map<number, OrderLine[]>; all: Map<number, OrderLine[]> };

const lineFigure = (sku: Sku, l: Pick<DraftLine, "qtyCans" | "ratePaise" | "discountBp" | "gstBp" | "transportCostPaise">) =>
  billFigures({ type: orderType(sku.boxType), qtyCans: l.qtyCans, litresPerCan: sku.litresPerCan, ratePaise: l.ratePaise, discountBp: l.discountBp, transportCostPaise: l.transportCostPaise, gstBp: l.gstBp }).finalPaise ?? 0;

/** What each order's bill comes to — the book's own arithmetic (`book.ts`). */
function amountsByOrder(lines: DraftLine[], skus: Map<string, Sku>): Map<number, number> {
  const out = new Map<number, number>();
  for (const l of lines) out.set(l.orderNo, (out.get(l.orderNo) ?? 0) + lineFigure(skus.get(l.skuId)!, l));
  for (const [no, v] of out) out.set(no, roundedTotal(v));
  return out;
}

/** The invoice's papers and party in Tally's stored copy, whichever company it is in. */
async function tallyFactsOf(numbers: string[]): Promise<{ papers: string | null; party: string | null }> {
  const tails = [...new Set(numbers.map((n) => n.replace(/^.*\D/, "").replace(/^0+/, "")).filter(Boolean))];
  if (!tails.length) return { papers: null, party: null };
  const keys = new Set(numbers.map((n) => matchKey(tallyNumberOf(n))));
  /* Narrowed in SQL by the running number, matched exactly here: Tally's padding is not a difference. */
  const ends = (col: typeof tallyVouchers.voucherNumber | typeof tallyEinvoices.voucherNumber) => sql`(${sql.join(tails.map((t) => sql`${col} like ${`%${t}`}`), sql` or `)})`;
  const [papers, vouchers] = await Promise.all([
    db.select().from(tallyEinvoices).where(ends(tallyEinvoices.voucherNumber)),
    db
      .select({ number: tallyVouchers.voucherNumber, party: tallyVouchers.party })
      .from(tallyVouchers)
      .where(and(ends(tallyVouchers.voucherNumber), eq(tallyVouchers.cancelled, false), sql`${tallyVouchers.removedAt} is null`, sql`${tallyVouchers.voucherType} not ilike '%receipt%'`)),
  ]);
  const live = papers.filter((p) => p.voucherNumber && keys.has(matchKey(p.voucherNumber))).map((p) => liveGstPapers(p));
  return { papers: live.find((x): x is string => !!x) ?? null, party: vouchers.find((v) => v.number && keys.has(matchKey(v.number)))?.party ?? null };
}

async function loadErp(orderNo: number): Promise<LoadedErp | null> {
  const own = await orderLines({ orderNos: [orderNo] });
  const first = own.find((l) => l.inDetails && l.o.status !== "Cancel" && l.o.source === "erp");
  if (!first) return null;
  const key = invoiceKey(first.o.tallyBillNo);
  const sharing = key ? (await invoiceHolders([orderNo], key)).filter((h) => h.billingId === first.billing.id).map((h) => h.orderNo) : [];
  const all = new Map<number, OrderLine[]>();
  for (const l of sharing.length ? [...own, ...(await orderLines({ orderNos: sharing }))] : own) if (l.o.source === "erp") all.set(l.o.orderNo, [...(all.get(l.o.orderNo) ?? []), l]);
  const byNo = new Map<number, OrderLine[]>();
  for (const [no, ls] of [...all].sort(([a], [b]) => a - b)) {
    const billed = ls.filter((l) => l.inDetails && l.o.status !== "Cancel");
    if (billed.length) byNo.set(no, billed);
  }
  const nos = [...byNo.keys()];
  const flat = [...byNo.values()].flat();
  const [held, files] = await Promise.all([
    db.select().from(bills).where(inArray(bills.externalRef, nos.map(bookBillRef))),
    invoiceFilesFor(nos),
  ]);
  const lines: InvoiceStateLine[] = flat.map((l) => {
    const d: DraftLine = {
      id: l.o.id,
      orderNo: l.o.orderNo,
      skuId: l.sku.id,
      qtyCans: l.o.qtyCans,
      ratePaise: l.o.ratePaise ?? 0,
      discountBp: l.o.discountBp ?? 0,
      gstBp: l.gstBp ?? 1800,
      transportCostPaise: l.o.transportCostPaise,
    };
    return { ...d, id: l.o.id, name: l.sku.name, dispatched: l.dispatched, amountPaise: lineFigure(l.sku, d) };
  });
  const billRows = held.map((b) => ({ id: b.id, ref: b.externalRef!, orderNo: Number(b.externalRef!.slice("ERPBILL-".length)), orderId: b.orderId, billNo: b.billNo, amount: b.amount, paid: b.paidAmount }));
  const deliveries = [...new Set(flat.map((l) => l.delivery.id))];
  const invoiceNo = first.o.tallyBillNo ?? `ERP-${orderNo}`;
  const tally = await tallyFactsOf([invoiceNo]);
  const sent = flat.filter((l) => l.dispatched).length;
  const skus = new Map(flat.map((l) => [l.sku.id, l.sku]));
  /* The date Accounts show on the bill, where there is one: that is the date being corrected. */
  const billDate = held.map((b) => b.billDate).sort()[0];
  const invoiceDate = first.o.invoiceDate ?? billDate ?? first.o.orderDate;
  const state: Omit<InvoiceState, "stamp"> = {
    ref: `erp:${nos[0]}`,
    kind: "erp",
    invoiceNo,
    invoiceDate,
    customer: { id: first.billing.id, name: first.billing.name },
    delivery: deliveries.length === 1 ? { id: first.delivery.id, name: first.delivery.name } : null,
    orderNos: nos,
    lines,
    bills: billRows,
    amountPaise: [...amountsByOrder(lines, skus).values()].reduce((n, v) => n + v, 0),
    paidPaise: billRows.reduce((n, b) => n + b.paid, 0),
    dispatched: sent === 0 ? "none" : sent === flat.length ? "all" : "some",
    file: files.get(nos[0]) ?? null,
    gstPapers: tally.papers,
    tallyParty: tally.party,
  };
  return { state: { ...state, stamp: stampOf(state) }, byNo, all };
}

async function loadBill(billId: string): Promise<InvoiceState | null> {
  const [r] = await db.select({ b: bills, customer: customers.name }).from(bills).innerJoin(customers, eq(customers.id, bills.customerId)).where(eq(bills.id, billId));
  if (!r) return null;
  const tally = await tallyFactsOf([r.b.billNo]);
  const no = /^SHEETPAY-(\d+)$/.exec(r.b.externalRef ?? "");
  const state: Omit<InvoiceState, "stamp"> = {
    ref: `bill:${r.b.id}`,
    kind: "bill",
    invoiceNo: r.b.billNo,
    invoiceDate: r.b.billDate,
    customer: { id: r.b.customerId, name: r.customer },
    delivery: null,
    orderNos: no ? [Number(no[1])] : [],
    lines: [],
    bills: [{ id: r.b.id, ref: r.b.externalRef ?? r.b.id, orderNo: no ? Number(no[1]) : null, orderId: r.b.orderId, billNo: r.b.billNo, amount: r.b.amount, paid: r.b.paidAmount }],
    amountPaise: r.b.amount,
    paidPaise: r.b.paidAmount,
    dispatched: "all",
    file: null,
    gstPapers: tally.papers,
    tallyParty: tally.party,
  };
  return { ...state, stamp: stampOf(state) };
}

/** The invoice a reference names, as it stands. An order copied in from the order sheet answers with its bill. */
export async function invoiceState(ref: string): Promise<InvoiceState | null> {
  const r = parseInvoiceRef(ref);
  if (!r) return null;
  if (r.kind === "bill") {
    const [b] = await db.select({ ref: bills.externalRef }).from(bills).where(eq(bills.id, r.billId));
    const erp = /^ERPBILL-(\d+)$/.exec(b?.ref ?? "");
    return erp ? ((await loadErp(Number(erp[1])))?.state ?? null) : loadBill(r.billId);
  }
  const erp = await loadErp(r.orderNo);
  if (erp) return erp.state;
  const [sheet] = await db.select({ id: bills.id }).from(bills).where(eq(bills.externalRef, `SHEETPAY-${r.orderNo}`));
  return sheet ? loadBill(sheet.id) : null;
}

/* ============================================================ the plan */

type BillPlan = { bill: InvoiceStateBill; newAmount: number | null; money: MoneyPlan };
export type CorrectionPlan = {
  draft: InvoiceDraft;
  state: InvoiceState;
  changes: InvoiceFieldChange[];
  newAmountPaise: number;
  newCustomer: { id: string; name: string } | null;
  bills: BillPlan[];
  onAccountPaise: number;
  /** Something Tally or GST holds is changing. */
  onPaper: boolean;
  blockers: string[];
  /** The first refusal's field, for the form. */
  field?: string;
};

const pct = (bp: number) => `${bp / 100}%`;
const day = (d: string | null) => (d ? shortDate(d) : null);
const lineWords = (l: DraftLine, name: string) => [name, `${l.qtyCans} ${l.qtyCans === 1 ? "can" : "cans"}`, `${money(l.ratePaise)} rate`, l.discountBp ? `${pct(l.discountBp)} off` : "", `GST ${pct(l.gstBp)}`, l.transportCostPaise ? `${money(l.transportCostPaise)} freight` : ""].filter(Boolean).join(" · ");

async function paidLinesOf(billIds: string[]): Promise<Map<string, PaidLine[]>> {
  const out = new Map<string, PaidLine[]>();
  if (!billIds.length) return out;
  const rows = await db
    .select({ id: payments.id, billId: payments.billId, amount: payments.amount, paidAt: payments.paidAt, status: paymentReceipts.status, source: paymentReceipts.source, key: paymentReceipts.idempotencyKey })
    .from(payments)
    .innerJoin(paymentReceipts, eq(paymentReceipts.id, payments.receiptId))
    .where(inArray(payments.billId, billIds));
  for (const r of rows)
    out.set(r.billId!, [
      ...(out.get(r.billId!) ?? []),
      { id: r.id, amount: r.amount, paidAt: r.paidAt, status: r.status, creditNote: (r.key ?? "").startsWith("creditnote:"), assumed: ASSUMED.has(r.source) },
    ]);
  return out;
}
/** Settlements an import assumed (`outstanding-import-service.ts`): never money somebody recorded. */
const ASSUMED = new Set(["sheet_import", "tally_outstanding"]);

const SHEETS_WRITE = "Order sheets still write this bill (the ERP does not take the orders yet), so a correction here would be overwritten on the next sync. Correct it in the sheet.";

/** Everything a correction would do, and every reason it cannot — read by the modal and again by the act. */
export async function planCorrection(raw: string): Promise<CorrectionPlan | { error: string; field?: string }> {
  const read = readDraft(raw);
  if ("error" in read) return read;
  const { draft } = read;
  const state = await invoiceState(draft.ref);
  if (!state) return { error: "That invoice is no longer there: it was cancelled or taken out of billing." };
  const blockers: string[] = [];
  let field: string | undefined;
  const block = (why: string, f?: string) => {
    if (!blockers.length) field = f;
    blockers.push(why);
  };
  if (state.stamp !== draft.stamp) block("This invoice changed since you opened it. Close this, reload and correct it again.");
  if (state.kind === "bill" && state.bills[0].ref.startsWith("SHEETPAY-") && !(await erpOrdersLive())) block(SHEETS_WRITE);

  const paid = await paidLinesOf(state.bills.map((b) => b.id));
  const noted = state.bills.filter((b) => creditNoted(paid.get(b.id) ?? []) > 0);
  const creditFirst = (what: string) =>
    noted.length && block(`A credit note of ${money(noted.reduce((n, b) => n + creditNoted(paid.get(b.id)!), 0))} is issued on this invoice. Cancel it first (Accounts → Credit notes), then ${what}.`);

  if (draft.act === "cancel") {
    creditFirst("cancel the invoice");
    if (state.gstPapers && !draft.gst) block(gstSentence(state.gstPapers), "gst");
    const plans = state.bills.map((bill) => ({ bill, newAmount: null, money: releaseAll(paid.get(bill.id) ?? []) }));
    return {
      draft,
      state,
      changes: [
        { field: "Invoice", before: "Live", after: "Cancelled" },
        { field: "Amount", before: money(state.amountPaise), after: money(0) },
      ],
      newAmountPaise: 0,
      newCustomer: null,
      bills: plans,
      onAccountPaise: plans.reduce((n, p) => n + p.money.onAccountPaise, 0),
      onPaper: true,
      blockers,
      field,
    };
  }

  const skus = await skuCatalogue();
  const customerMoves = draft.customerId !== state.customer.id;
  let newCustomer: { id: string; name: string } | null = null;
  if (customerMoves) {
    const [c] = await db.select({ id: customers.id, name: customers.name, thirdParty: customers.thirdParty, deletedAt: customers.deletedAt, dead: customers.leadDeadAt }).from(customers).where(eq(customers.id, draft.customerId));
    if (!c || c.deletedAt) block("That customer is no longer in MahekOne.", "customer");
    else if (c.dead) block(`${c.name} is a Dead lead, so nothing can be billed to it.`, "customer");
    else if (isThirdPartyShop(c)) block(`${c.name} is a third-party shop: its distributor is billed, not the shop.`, "customer");
    if (c) newCustomer = { id: c.id, name: c.name };
    creditFirst("move the invoice");
  }
  let deliveryName: string | null = null;
  if (draft.deliveryCustomerId && draft.deliveryCustomerId !== state.delivery?.id) {
    const [c] = await db.select({ name: customers.name, deletedAt: customers.deletedAt, dead: customers.leadDeadAt }).from(customers).where(eq(customers.id, draft.deliveryCustomerId));
    if (!c || c.deletedAt || c.dead) block("The party the goods went to is no longer in MahekOne.", "delivery");
    else deliveryName = c.name;
  }

  const numberMoves = invoiceKey(draft.invoiceNo) !== invoiceKey(state.invoiceNo);
  if (numberMoves) {
    const key = invoiceKey(draft.invoiceNo)!;
    const burnt = await cancelledNumberRefusal(draft.invoiceNo);
    if (burnt) block(burnt, "invoiceNo");
    const [holder] = await invoiceHolders(state.orderNos.length ? state.orderNos : [0], key);
    if (holder) block(`Invoice ${draft.invoiceNo} is already on order ${holder.orderNo}, billed to ${holder.billingName}.`, "invoiceNo");
    else {
      const [held] = (await db.execute(sql`
        select c.name from bills b join customers c on c.id = b.customer_id
         where upper(regexp_replace(b.bill_no, '[[:space:]]', '', 'g')) = ${key}
           and ${state.bills.length ? sql`b.id not in ${state.bills.map((b) => b.id)}` : sql`true`}
         limit 1`)) as unknown as { name: string }[];
      if (held) block(`Accounts already have bill ${draft.invoiceNo} for ${held.name}.`, "invoiceNo");
    }
  }
  if (draft.invoiceDate > calendarDate(new Date())) block("The invoice date cannot be in the future.", "invoiceDate");

  const changes: InvoiceFieldChange[] = [
    { field: "Customer", before: state.customer.name, after: newCustomer?.name ?? state.customer.name },
    { field: "Goods went to", before: state.delivery?.name ?? null, after: deliveryName ?? state.delivery?.name ?? null },
    { field: "Invoice number", before: state.invoiceNo, after: draft.invoiceNo },
    { field: "Invoice date", before: day(state.invoiceDate), after: day(draft.invoiceDate) },
  ];

  let newAmountPaise = draft.amountPaise ?? 0;
  let amounts = new Map<number, number>();
  if (draft.lines) {
    const was = new Map(state.lines.map((l) => [l.id, l]));
    for (const [i, l] of draft.lines.entries()) {
      const sku = skus.get(l.skuId);
      const old = l.id ? was.get(l.id) : undefined;
      if (!sku) block(`Line ${i + 1}: pick the product.`, `l${i}`);
      if (l.id && !old) block(`Line ${i + 1} is no longer on this invoice.`, `l${i}`);
      if (old && old.orderNo !== l.orderNo) block(`Line ${i + 1} belongs to order ${old.orderNo}.`, `l${i}`);
      if (!state.orderNos.includes(l.orderNo)) block(`Order ${l.orderNo} is not on this invoice.`, `l${i}`);
      if (sku && !l.id) changes.push({ field: `Added · order ${l.orderNo}`, before: null, after: lineWords(l, sku.name) });
      if (sku && old && lineWords(l, sku.name) !== lineWords(old, old.name)) changes.push({ field: `${old.name}${state.orderNos.length > 1 ? ` · order ${old.orderNo}` : ""}`, before: lineWords(old, l.skuId === old.skuId ? "" : old.name), after: lineWords(l, l.skuId === old.skuId ? "" : sku.name) });
    }
    const kept = new Set(draft.lines.map((l) => l.id));
    for (const l of state.lines) if (!kept.has(l.id)) changes.push({ field: `Taken off · order ${l.orderNo}`, before: lineWords(l, l.name), after: null });
    for (const no of state.orderNos) if (!draft.lines.some((l) => l.orderNo === no)) block(`Order ${no} would have nothing left on it. Keep one of its products, or cancel the invoice.`, "lines");
    if (draft.lines.every((l) => skus.has(l.skuId))) {
      amounts = amountsByOrder(draft.lines, skus);
      newAmountPaise = [...amounts.values()].reduce((n, v) => n + v, 0);
    }
  }
  changes.push({ field: "Amount", before: money(state.amountPaise), after: money(newAmountPaise) });
  if (draft.fileId) {
    if (state.kind === "bill") block("This bill's PDF is not kept in MahekOne.", "file");
    changes.push({ field: "Invoice PDF", before: state.file?.filename ?? null, after: "Replaced" });
  }
  const moved = onlyChanged(changes);
  if (!moved.length) block("Nothing has been changed.");

  const plans: BillPlan[] = state.bills.map((bill) => {
    const lines = paid.get(bill.id) ?? [];
    const newAmount = bill.orderNo != null && draft.lines ? (amounts.get(bill.orderNo) ?? 0) : newAmountPaise;
    /* Assumed settlements belong to the bill, not to anybody's account: they move with it. */
    if (customerMoves) return { bill, newAmount, money: { ...releaseAll(lines), trim: releaseExcess(lines.filter((l) => l.assumed), newAmount).trim } };
    if (creditNoted(lines) > newAmount) block(`Credit notes on ${bill.billNo} come to ${money(creditNoted(lines))}, more than the ${money(newAmount)} it would be. Cancel one first (Accounts → Credit notes).`);
    return { bill, newAmount, money: releaseExcess(lines, newAmount) };
  });
  const onPaper = moved.some((c) => c.field !== "Invoice PDF" && c.field !== "Goods went to");
  if (onPaper && state.gstPapers && !draft.gst) block(gstSentence(state.gstPapers), "gst");

  return { draft, state, changes: moved, newAmountPaise, newCustomer, bills: plans, onAccountPaise: plans.reduce((n, p) => n + p.money.onAccountPaise, 0), onPaper, blockers, field };
}

const gstSentence = (papers: string) =>
  `Tally shows ${papers} live on this invoice. GST needs it cancelled on the portal (within 24 hours of making it), or a GST credit note issued. Do that first, then say which, with its number.`;

/* ============================================================ the writes */

/** Payments off a bill: whole lines unpointed, a part split off, an assumed settlement shrunk. */
async function moveMoney(tx: Tx, plan: BillPlan, userId: string) {
  const { release, trim } = plan.money;
  for (const t of trim) {
    const [line] = await tx.select({ receiptId: payments.receiptId, amount: payments.amount }).from(payments).where(eq(payments.id, t.id));
    if (!line) continue;
    if (t.amount > 0) await tx.update(payments).set({ amount: t.amount, updatedAt: new Date(), updatedById: userId }).where(eq(payments.id, t.id));
    else await tx.delete(payments).where(eq(payments.id, t.id));
    /* The receipt says what its lines say; one with nothing left on it was only ever the assumption. */
    const [{ left }] = (await tx.execute(sql`select coalesce(sum(amount), 0)::float8 as left from payments where receipt_id = ${line.receiptId}`)) as unknown as { left: number }[];
    if (Number(left) > 0) await tx.update(paymentReceipts).set({ amount: Number(left), updatedAt: new Date() }).where(eq(paymentReceipts.id, line.receiptId));
    else await tx.delete(paymentReceipts).where(eq(paymentReceipts.id, line.receiptId));
  }
  for (const r of release) {
    if (r.whole) {
      await tx.update(payments).set({ billId: null, updatedAt: new Date(), updatedById: userId }).where(and(eq(payments.id, r.id), eq(payments.billId, plan.bill.id)));
      continue;
    }
    const [line] = await tx.select().from(payments).where(eq(payments.id, r.id));
    await tx.update(payments).set({ amount: line.amount - r.amount, updatedAt: new Date(), updatedById: userId }).where(eq(payments.id, r.id));
    await tx.insert(payments).values({
      id: newId("pay"),
      receiptId: line.receiptId,
      billId: null,
      customerId: line.customerId,
      amount: r.amount,
      paidAt: line.paidAt,
      mode: line.mode,
      externalRef: `split:${line.id}`,
      recordedById: line.recordedById,
      createdById: userId,
      updatedById: userId,
    });
  }
}

/** A bill that is gone from a customer, or altogether, leaves the phones that hold it. */
const tellPhones = (tx: Tx, billIds: string[], reason: string) =>
  billIds.length ? tx.insert(mbosDeletions).values(billIds.map((entityId) => ({ id: newId("mdel"), entity: "customer_bills", entityId, userId: null, reason }))) : Promise.resolve();

class Moved extends Error {}

/** Same invoice as was planned, read again behind the locks. */
async function stillAs(plan: CorrectionPlan) {
  const now = await invoiceState(plan.draft.ref);
  if (now?.stamp !== plan.state.stamp) throw new Moved();
}

async function locks(tx: Tx, plan: CorrectionPlan) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`invoice:${invoiceKey(plan.state.invoiceNo)}`}))`);
  for (const c of [...new Set([plan.state.customer.id, plan.newCustomer?.id].filter((x): x is string => !!x))].sort()) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ledger:${c}`}))`);
  if (plan.state.bills.length) await tx.execute(sql`select id from bills where id in ${plan.state.bills.map((b) => b.id)} order by id for update`);
  if (plan.state.kind === "erp") await tx.execute(sql`select id from erp_orders where order_no in ${plan.state.orderNos} order by id for update`);
}

async function editErpLines(tx: Tx, plan: CorrectionPlan, draft: EditDraft, byNo: Map<number, OrderLine[]>, userId: string) {
  const at = new Date();
  const was = new Map([...byNo.values()].flat().map((l) => [l.o.id, l]));
  const detail = new Map((await tx.select().from(erpOrderDetails).where(inArray(erpOrderDetails.orderId, [...was.keys()]))).map((d) => [d.orderId, d]));
  const kept = new Set<string>();
  /** The goods left, so the line stays as the record of them; only its money ends. */
  const end = async (l: OrderLine) => {
    if (!l.dispatched) {
      await releaseLine(tx, l, userId, "Taken off a corrected invoice");
      await tx.delete(erpOrderDetails).where(eq(erpOrderDetails.orderId, l.o.id));
    }
    await tx.update(erpOrders).set({ status: "Cancel", remark: sql`trim(both ' ' from coalesce(${erpOrders.remark}, '') || ' · Taken off the invoice in a correction')`, updatedAt: at, updatedById: userId }).where(eq(erpOrders.id, l.o.id));
  };
  const priced = (l: DraftLine, old: OrderLine | null) => ({
    ratePaise: l.ratePaise,
    discountBp: l.discountBp,
    transportCostPaise: l.transportCostPaise,
    ...(old?.o.ratePaise !== l.ratePaise ? { rateSetById: userId, rateSetAt: at } : {}),
    ...((old?.o.discountBp ?? 0) !== l.discountBp ? { discountAuthorisedById: userId } : {}),
  });
  for (const l of draft.lines!) {
    const old = l.id ? was.get(l.id)! : null;
    if (old && (old.sku.id === l.skuId || !old.dispatched)) {
      kept.add(old.o.id);
      if (!old.dispatched && (old.sku.id !== l.skuId || l.qtyCans < old.o.qtyCans)) await releaseLine(tx, old, userId, "Invoice corrected");
      await tx
        .update(erpOrders)
        .set({
          skuId: l.skuId,
          qtyCans: l.qtyCans,
          ...priced(l, old),
          ...(old.dispatched && l.qtyCans !== old.o.qtyCans ? { dispatchedQtyCans: old.o.dispatchedQtyCans ?? old.o.qtyCans } : {}),
          updatedAt: at,
          updatedById: userId,
        })
        .where(eq(erpOrders.id, old.o.id));
      if (old.gstBp !== l.gstBp) await tx.update(erpOrderDetails).set({ gstBp: l.gstBp, updatedAt: at, updatedById: userId }).where(eq(erpOrderDetails.orderId, old.o.id));
      continue;
    }
    /* Another product on goods that left, or a line added: a new line, billed and dispatched as its order is, with nothing physical behind it. */
    const like = old ?? byNo.get(l.orderNo)![0];
    const d = detail.get(like.o.id)!;
    const id = `ODID-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
    const { id: _id, createdAt: _c, updatedAt: _u, remark: _r, stickersAt: _s, stickersById: _sb, listRatePaise: _l, sourceRef: _sr, ...head } = like.o;
    void [_id, _c, _u, _r, _s, _sb, _l, _sr];
    await tx.insert(erpOrders).values({ ...head, id, skuId: l.skuId, qtyCans: l.qtyCans, ...priced(l, null), dispatchedQtyCans: like.dispatched ? 0 : null, remark: "Added in an invoice correction", createdById: userId, updatedById: userId });
    await tx.insert(erpOrderDetails).values({
      orderId: id,
      gstBp: l.gstBp,
      dispatchStatus: d.dispatchStatus,
      dispatchedAt: d.dispatchedAt,
      dispatchDate: d.dispatchDate,
      verification: d.verification,
      transportId: d.transportId,
      invoiceCheck: d.invoiceCheck,
      invoiceCheckedById: d.invoiceCheckedById,
      invoiceCheckedAt: d.invoiceCheckedAt,
      vehicleNo: d.vehicleNo,
      driver: d.driver,
      createdById: d.createdById,
      updatedById: userId,
    });
  }
  for (const l of was.values()) if (!kept.has(l.o.id)) await end(l);

  /* The header is every line's, a cancelled one's included: the book reads the party off the order's first line. */
  const nos = plan.state.orderNos;
  await tx
    .update(erpOrders)
    .set({
      billingCustomerId: draft.customerId,
      ...(draft.deliveryCustomerId ? { deliveryCustomerId: draft.deliveryCustomerId } : {}),
      tallyBillNo: draft.invoiceNo,
      invoiceDate: draft.invoiceDate,
      ...(draft.invoiceDate !== plan.state.invoiceDate ? { bookBillDate: draft.invoiceDate } : {}),
      updatedAt: at,
      updatedById: userId,
    })
    .where(inArray(erpOrders.orderNo, nos));
  /* The transport record and the bill request keep their own copy of the number. */
  const key = invoiceKey(plan.state.invoiceNo);
  const same = (col: string) => sql`upper(regexp_replace(coalesce(${sql.raw(col)}, ''), '[[:space:]]', '', 'g')) = ${key}`;
  await tx.execute(sql`update erp_transports set billing_customer_id = ${draft.customerId}, bill_no = case when ${same("bill_no")} then ${draft.invoiceNo} else bill_no end where order_no in ${nos}`);
  await tx.execute(sql`update erp_bill_requests set tally_bill_no = ${draft.invoiceNo}, invoice_date = ${draft.invoiceDate} where order_no in ${nos} and ${same("tally_bill_no")}`);
}

async function cancelErpLines(tx: Tx, draft: CancelDraft, byNo: Map<number, OrderLine[]>, userId: string) {
  const at = new Date();
  for (const [no, ls] of byNo) {
    const ids = ls.map((l) => l.o.id);
    if (ls.some((l) => l.dispatched)) {
      /* The goods are with the customer. The lines stay as the record of them; they are no longer a sale. */
      await tx.update(erpOrders).set({ status: "Cancel", remark: sql`trim(both ' ' from coalesce(${erpOrders.remark}, '') || ' · Invoice cancelled after dispatch')`, updatedAt: at, updatedById: userId }).where(inArray(erpOrders.id, ids));
      continue;
    }
    await tx.delete(erpOrderDetails).where(inArray(erpOrderDetails.orderId, ids));
    if (draft.undispatched === "order_too") {
      for (const l of ls) await releaseLine(tx, l, userId, "Invoice and order cancelled");
      await tx.update(erpOrders).set({ status: "Cancel", entryStatus: "Not Done", remark: sql`trim(both ' ' from coalesce(${erpOrders.remark}, '') || ' · Cancelled with its invoice')`, updatedAt: at, updatedById: userId }).where(inArray(erpOrders.id, ids));
      continue;
    }
    /* The dead invoice's PDF is not the next bill's: kept, under a name no order reads. */
    await tx.update(attachments).set({ parentId: `${no} cancelled`, updatedAt: at }).where(and(eq(attachments.parentType, "erp_invoice"), eq(attachments.parentId, String(no))));
    /* Back out of billing, as Undo billing leaves it — and without the dead number. The request goes back to Accounts. */
    await tx.update(erpOrders).set({ entryStatus: "Not Done", tallyBillNo: null, invoiceDate: null, bookBillDate: null, updatedAt: at, updatedById: userId }).where(inArray(erpOrders.id, ids));
    await tx.execute(sql`
      update erp_bill_requests set status = 'requested', started_by_id = null, started_at = null, decided_by_id = null, decided_at = null, tally_bill_no = null, invoice_date = null,
             note = trim(both ' ·' from coalesce(note, '') || ' · Invoice cancelled by the administrator: make a new bill')
       where status = 'billed' and id = (select id from erp_bill_requests where order_no = ${no} order by requested_at desc limit 1)`);
  }
}

/** A bill with no ERP lines: the bill, its order, and the ERP's copy of the sheet's lines. */
async function writeBill(tx: Tx, plan: CorrectionPlan) {
  const { state, draft } = plan;
  const b = state.bills[0];
  const at = new Date();
  const mirror = b.orderNo == null ? null : and(eq(erpOrders.orderNo, b.orderNo), eq(erpOrders.source, "sheet"));
  const others = b.orderId ? ((await tx.execute(sql`select 1 from bills where order_id = ${b.orderId} and id <> ${b.id} limit 1`)) as unknown as unknown[]).length > 0 : false;
  if (draft.act === "cancel") {
    if (b.orderId && !others) await tx.update(orders).set({ status: "cancelled", cancelledAt: at, updatedAt: at }).where(eq(orders.id, b.orderId));
    if (mirror) await tx.update(erpOrders).set({ status: "Cancel", updatedAt: at }).where(mirror);
    /* The sheet's rows are what the price and litre reports read. The sheets are no longer synced (`SHEETS_WRITE`), so this holds. */
    if (b.orderNo != null) await tx.update(sheetOrderRows).set({ status: "withdrawn" }).where(eq(sheetOrderRows.orderNumber, String(b.orderNo)));
    await tx.delete(bills).where(eq(bills.id, b.id));
    return;
  }
  await tx.update(bills).set({ customerId: draft.customerId, billNo: draft.invoiceNo, billDate: draft.invoiceDate, amount: plan.newAmountPaise, updatedAt: at }).where(eq(bills.id, b.id));
  if (b.orderId && !others)
    await tx
      .update(orders)
      .set({
        customerId: draft.customerId,
        ...(plan.newAmountPaise !== state.amountPaise ? { totalAmount: plan.newAmountPaise, netAmountPaise: sql`round(${orders.netAmountPaise}::numeric * ${plan.newAmountPaise} / ${Math.max(1, state.amountPaise)})::bigint` } : {}),
        updatedAt: at,
      })
      .where(eq(orders.id, b.orderId));
  if (mirror) await tx.update(erpOrders).set({ billingCustomerId: draft.customerId, tallyBillNo: draft.invoiceNo, invoiceDate: draft.invoiceDate, updatedAt: at }).where(mirror);
}

/** Does it, all or nothing, then rebuilds what is derived. The caller has checked who is asking and what they were shown. */
export async function applyCorrection(user: User, raw: string, hat: { role: string | null; app: string | null }): Promise<Result> {
  const plan = await planCorrection(raw);
  if ("error" in plan) return plan.field ? fieldErr(plan.field, plan.error) : err(plan.error);
  if (plan.blockers.length) return plan.field ? fieldErr(plan.field, plan.blockers[0]) : err(plan.blockers[0], "rule_violation");
  const { state, draft } = plan;
  const ctx = accountsCtx(user);
  const loaded = state.kind === "erp" ? await loadErp(state.orderNos[0]) : null;
  if (loaded && loaded.state.stamp !== state.stamp) return err("This invoice changed a moment ago.", "conflict");
  const byNo = loaded?.byNo ?? new Map<number, OrderLine[]>();
  const before = new Map<number, InvoiceSnapshot>([...(loaded?.all ?? [])].map(([no, ls]) => [no, invoiceSnapshot(ls)]));
  const moves = !!plan.newCustomer;
  const billIds = state.bills.map((b) => b.id);
  const id = newId("ivc");
  const gone = draft.act === "cancel";
  const tallyWatched = plan.onPaper && (await tallyIsRead());

  try {
    await db.transaction(async (tx) => {
      await locks(tx, plan);
      await stillAs(plan);
      for (const b of plan.bills) await moveMoney(tx, b, user.id);
      if (moves) {
        /* What an import assumed paid is a fact about the bill, so it goes with it. */
        await tx.execute(sql`update payment_receipts r set customer_id = ${plan.newCustomer!.id}, updated_at = now() from payments p where p.receipt_id = r.id and p.bill_id in ${billIds.length ? billIds : [""]}`);
        if (billIds.length) await tx.update(payments).set({ customerId: plan.newCustomer!.id, updatedAt: new Date() }).where(inArray(payments.billId, billIds));
      }
      if ((gone || moves) && billIds.length) {
        /* A complaint is about this customer's goods; it stays theirs, without a bill that is no longer. */
        await tx.update(complaints).set({ billId: null, updatedAt: new Date() }).where(inArray(complaints.billId, billIds));
        await tellPhones(tx, billIds, gone ? "invoice cancelled" : "invoice moved to another customer");
      }
      if (state.kind === "bill") await writeBill(tx, plan);
      else if (draft.act === "edit") await editErpLines(tx, plan, draft, byNo, user.id);
      else await cancelErpLines(tx, draft, byNo, user.id);
      if (draft.act === "edit" && draft.fileId && !(await bindInvoiceFile(tx as unknown as typeof db, draft.fileId, state.orderNos[0], user.id))) throw new FileLost();
      if (state.kind === "erp") for (const no of state.orderNos) await addReview(tx, ctx, no, "invoice", "correction", `${gone ? "Invoice cancelled" : "Invoice corrected"} by the administrator: ${draft.reason}`);

      /* The newer correction is what Tally has to match; it carries what the older one was still waiting for. */
      const { stamp: _stamp, ...shown } = state;
      void _stamp;
      const carried = tallyWatched ? await supersede(tx, [state.invoiceNo]) : [];
      const oldNumbers = [...new Set([...carried, ...(gone || (draft.act === "edit" && invoiceKey(draft.invoiceNo) !== invoiceKey(state.invoiceNo)) ? [state.invoiceNo] : [])])].filter((n) => gone || (draft.act === "edit" && invoiceKey(n) !== invoiceKey(draft.invoiceNo)));
      const row = {
        id,
        kind: draft.act,
        way: gone ? (state.kind === "bill" ? "sheet" : state.dispatched !== "none" ? "after_dispatch" : (draft as CancelDraft).undispatched) : null,
        invoiceNo: state.invoiceNo,
        invoiceNoAfter: draft.act === "edit" ? draft.invoiceNo : null,
        invoiceDate: state.invoiceDate,
        invoiceDateAfter: draft.act === "edit" ? draft.invoiceDate : null,
        customerId: state.customer.id,
        customerIdAfter: draft.act === "edit" ? draft.customerId : null,
        amountPaise: state.amountPaise,
        amountAfterPaise: plan.newAmountPaise,
        orderNos: state.orderNos,
        billRefs: state.bills.flatMap((b) => [b.id, b.ref]).concat(state.kind === "erp" ? state.orderNos.map(bookBillRef) : []),
        dispatched: state.dispatched !== "none",
        changes: plan.changes,
        beforeState: { ...shown, tallyGone: oldNumbers, tallyPartyWas: moves ? state.tallyParty : null },
        afterState: draft.act === "edit" ? { customerId: draft.customerId, invoiceNo: draft.invoiceNo, invoiceDate: draft.invoiceDate, lines: draft.lines, amountPaise: plan.newAmountPaise } : null,
        onAccountPaise: plan.onAccountPaise,
        reason: draft.reason,
        gstDeclaration: draft.gst?.kind ?? null,
        gstReference: draft.gst?.reference ?? null,
        tallyState: tallyWatched ? "pending" : "not_needed",
        byId: user.id,
      } satisfies typeof invoiceCorrections.$inferInsert;
      await tx.insert(invoiceCorrections).values({ ...row, billRefs: [...new Set(row.billRefs)] });
      await tx.insert(auditLog).values({
        id: newId("aud"),
        actorId: user.id,
        actorRole: hat.role as never,
        actorApp: hat.app as never,
        action: gone ? "invoice.cancelled" : "invoice.corrected",
        entityType: "invoice",
        entityId: state.invoiceNo,
        beforeState: { invoiceNo: state.invoiceNo, customerId: state.customer.id, amount: state.amountPaise, ...Object.fromEntries(plan.changes.map((c) => [c.field, c.before])) } as never,
        afterState: { correctionId: id, reason: draft.reason, amount: plan.newAmountPaise, onAccount: plan.onAccountPaise, ...Object.fromEntries(plan.changes.map((c) => [c.field, c.after])) } as never,
      });
    });
  } catch (e) {
    if (e instanceof Moved) return err("This invoice changed a moment ago.", "conflict");
    if (e instanceof FileLost) return fieldErr("file", "That file could not be attached — upload it again.");
    throw e;
  }

  await rebuildAfter(plan, before, ctx);
  const onAccount = plan.onAccountPaise ? ` · ${money(plan.onAccountPaise)} is on ${state.customer.name}'s account` : "";
  const tally = tallyWatched ? " · Update it in Tally" : "";
  return ok(undefined, `Invoice ${state.invoiceNo} ${gone ? "cancelled" : "corrected"}${onAccount}${tally}`);
}

class FileLost extends Error {}

/** Older corrections still waiting on this number: superseded, and the numbers they were waiting to see gone. */
async function supersede(tx: Tx, numbers: string[]): Promise<string[]> {
  const pending = await tx.select({ id: invoiceCorrections.id, after: invoiceCorrections.invoiceNoAfter, before: invoiceCorrections.beforeState }).from(invoiceCorrections).where(and(eq(invoiceCorrections.kind, "edit"), eq(invoiceCorrections.tallyState, "pending")));
  const keys = new Set(numbers.map((n) => invoiceKey(n)));
  const mine = pending.filter((p) => keys.has(invoiceKey(p.after)));
  if (mine.length) await tx.update(invoiceCorrections).set({ tallyState: "superseded" }).where(inArray(invoiceCorrections.id, mine.map((m) => m.id)));
  return mine.flatMap((m) => (m.before as { tallyGone?: string[] }).tallyGone ?? []);
}

async function tallyIsRead(): Promise<boolean> {
  const [r] = await db.select({ g: tallyVouchers.guid }).from(tallyVouchers).limit(1);
  return !!r;
}

/** Every derived figure the correction touched, rebuilt from what it wrote. */
async function rebuildAfter(plan: CorrectionPlan, before: Map<number, InvoiceSnapshot>, ctx: ReturnType<typeof accountsCtx>) {
  const { state, draft } = plan;
  const people = [...new Set([state.customer.id, plan.newCustomer?.id].filter((x): x is string => !!x))];
  /* First: the book keeps a bill while its paid figure is not zero. */
  for (const c of people) await recomputeBillPaid(c);
  if (state.kind === "erp") {
    if (draft.act === "edit") for (const [no, snap] of before) await reopenInvoiceCheck(ctx, no, snap);
    const plain = new Set(state.bills.filter((b) => !b.billNo.includes("/ERP")).map((b) => b.orderNo));
    await syncBookOrders([...state.orderNos].sort((a, b) => Number(plain.has(b)) - Number(plain.has(a)) || a - b));
    if (plan.newCustomer) {
      /* The old link opened the old customer's invoice; it must not open the new one's. */
      const linked = await db.select({ no: erpOrderTracking.orderNo }).from(erpOrderTracking).where(and(inArray(erpOrderTracking.orderNo, state.orderNos), sql`${erpOrderTracking.revokedAt} is null`));
      for (const no of new Set(linked.map((l) => l.no))) await regenerateTracking(ctx, no);
    }
  }
  for (const c of people) await recomputeBillPaid(c);
  await recomputeBillStatuses();
  for (const c of people) {
    await recomputeBuyingCycle(c);
    await recomputeOutstanding(c);
    await recomputeFollowUpState(c);
  }
  await rebuildPerformance(state).catch((e) => console.error("[invoice-correction] performance rebuild failed; the hourly rebuild will do it", e));
}

/** The months this sale was counted in: the order's, which targets read, and the bill's. */
async function rebuildPerformance(state: InvoiceState) {
  const rows = state.orderNos.length
    ? await db.selectDistinct({ m: sql<string>`to_char(${erpOrders.orderDate}, 'YYYY-MM')` }).from(erpOrders).where(inArray(erpOrders.orderNo, state.orderNos))
    : [];
  const now: BusinessDate = await today();
  for (const period of new Set([...rows.map((r) => r.m), state.invoiceDate.slice(0, 7)])) if (period <= now.slice(0, 7)) await recomputeSalesPerformance(period, now);
}


import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, ilike, inArray, ne, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  auditLog,
  bills,
  complaintStatusHistory,
  complaints,
  creditNoteLines,
  creditNotes,
  customers,
  erpCustomerProfiles,
  orders,
  paymentReceipts,
  payments,
  users,
} from "@/db/schema";
import { requireCapability } from "../access-control";
import { getConfig } from "../config/store";
import { checkCreditNote, cnReason, exGst, gstBpOf, type CnBill, type CnLineInput, type CnSku } from "../engines/credit-note";
import { money } from "../format";
import { today } from "../recompute";
import { err, ok, okVoid, type Result } from "../result";
import { billPrefix, nextBillNumber, parseImportResult, placeOfSupply } from "../tally/sales-voucher";
import { buildCreditNoteVoucher } from "../tally/credit-note-voucher";
import { createComplaint } from "./complaint-create";
import { applyToLedger } from "./receipt-service";
import { readTallyNumbers, tallyLinksFor } from "./tally-bill-service";
import { ask, parseHosts, TallyUnreachable } from "./tally-sync-service";

/* ---------------------------------------------------------------------------
 * ADD CN — raise, approve, Tally, ledger.
 *
 * A clerk raises: nothing moves. An approver approves: the Credit Note voucher
 * goes to Tally, and only with Tally's number on it does the money reach the
 * ledger, as the same confirmed Adjustment receipt every other credit note is
 * (`creditnote:<complaint>`), so cancelling and reversing it already work. The
 * complaint is the record and its `cn_status` the state.
 * ------------------------------------------------------------------------- */

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type CnCustomerHit = { id: string; name: string; city: string | null; phone: string | null };

export async function searchCnCustomers(query: string): Promise<CnCustomerHit[]> {
  await requireCapability("creditnote.raise");
  const q = query.trim();
  if (q.length < 2) return [];
  const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
  return db
    .select({ id: customers.id, name: customers.name, city: customers.city, phone: customers.phone })
    .from(customers)
    .where(or(ilike(customers.name, like), ilike(customers.city, like), ilike(customers.phone, like)))
    .orderBy(asc(customers.name))
    .limit(12);
}

/**
 * A customer's bills with what is open, what other credit notes already hold,
 * and the SKUs behind each. A bill whose order states no line amounts is taken
 * whole.
 */
async function billsOf(x: Tx | typeof db, customerId: string, ignoreComplaint?: string): Promise<CnBill[]> {
  const rows = await x
    .select({
      id: bills.id,
      billNo: bills.billNo,
      billDate: bills.billDate,
      amount: bills.amount,
      paid: bills.paidAmount,
      position: bills.paymentPosition,
      lines: orders.lineItems,
    })
    .from(bills)
    .leftJoin(orders, eq(orders.id, bills.orderId))
    .where(eq(bills.customerId, customerId))
    .orderBy(desc(bills.billDate), desc(bills.id))
    .limit(300);
  if (!rows.length) return [];

  const held = await x
    .select({ billId: creditNoteLines.billId, n: sql<string>`sum(${creditNoteLines.amountPaise})` })
    .from(creditNoteLines)
    .innerJoin(complaints, eq(complaints.id, creditNoteLines.complaintId))
    .where(
      and(
        inArray(creditNoteLines.billId, rows.map((r) => r.id)),
        inArray(complaints.cnStatus, ["under_review", "approved"]),
        ignoreComplaint ? ne(complaints.id, ignoreComplaint) : undefined,
      ),
    )
    .groupBy(creditNoteLines.billId);
  const heldOf = new Map(held.map((h) => [h.billId, Number(h.n)]));

  return rows.map((r) => {
    const bySku = new Map<string, { billed: number; net: number; netStated: boolean }>();
    for (const l of r.lines ?? []) {
      if (!l.product || !(l.amount > 0)) continue;
      const s = bySku.get(l.product) ?? { billed: 0, net: 0, netStated: true };
      s.billed += l.amount;
      s.net += l.netAmount ?? 0;
      s.netStated &&= !!l.netAmount;
      bySku.set(l.product, s);
    }
    const skus: CnSku[] = [...bySku].map(([product, s]) => ({ product, billedPaise: s.billed, gstBp: gstBpOf(s.billed, s.netStated ? s.net : undefined) }));
    return {
      id: r.id,
      billNo: r.billNo,
      billDate: r.billDate,
      amount: Number(r.amount),
      open: Math.max(0, Number(r.amount) - Number(r.paid)),
      held: heldOf.get(r.id) ?? 0,
      unstated: r.position === "unstated",
      skus: skus.length ? skus : [{ product: null, billedPaise: Number(r.amount), gstBp: 1800 }],
    };
  });
}

export type CnCustomer = {
  id: string;
  name: string;
  city: string | null;
  phone: string | null;
  salesman: string | null;
  backOffice: string | null;
  salesManager: string | null;
  outstanding: number;
  waiting: number;
  bills: CnBill[];
};

export async function cnCustomer(customerId: string): Promise<CnCustomer | null> {
  await requireCapability("creditnote.raise");
  const [c] = await db.execute<{ id: string; name: string; city: string | null; phone: string | null; salesman: string | null; backOffice: string | null; salesManager: string | null; outstanding: string | null; waiting: number }>(sql`
    select cu.id, cu.name, cu.city, cu.phone,
           coalesce(nullif(cu.sales_person_name, ''), s.name) as salesman,
           coalesce(b.name, nullif(cu.back_office_name, '')) as "backOffice",
           coalesce(m.name, nullif(cu.sales_manager_person_name, '')) as "salesManager",
           cu.outstanding,
           (select count(*)::int from credit_notes n join complaints k on k.id = n.complaint_id
             where k.customer_id = cu.id and k.cn_status in ('under_review', 'approved')) as waiting
      from customers cu
      left join users s on s.id = cu.sales_am_id
      left join users b on b.id = cu.back_office_am_id
      left join users m on m.id = cu.sales_manager_id
     where cu.id = ${customerId}`);
  if (!c) return null;
  return { ...c, outstanding: Number(c.outstanding ?? 0), waiting: Number(c.waiting), bills: await billsOf(db, customerId) };
}

export type RaiseInput = {
  customerId: string;
  reason: string;
  remarks: string;
  keepExcess: boolean;
  lines: CnLineInput[];
  /** A telecaller's request this answers. */
  complaintId?: string | null;
};

export async function raiseCreditNote(input: RaiseInput): Promise<Result<{ complaintId: string; total: number }>> {
  const ctx = await requireCapability("creditnote.raise");
  const reason = cnReason(input.reason);
  if (!reason) return err("Choose a CN reason.", "validation");
  const [customer] = await db.select({ id: customers.id, name: customers.name }).from(customers).where(eq(customers.id, input.customerId));
  if (!customer) return err("That customer no longer exists.", "not_found");
  const remarks = input.remarks.trim();
  const now = new Date();
  /* Warm the settings cache: createComplaint reads it, and must not ask for a second connection inside the transaction. */
  await getConfig();

  const made = await db.transaction(async (tx): Promise<Result<{ complaintId: string; total: number }>> => {
    /* One raise per customer at a time, so two clerks cannot both take a bill's open balance. */
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`cn-raise:${customer.id}`}))`);

    const wanted = new Set(input.lines.map((l) => l.billId));
    const chosen = (await billsOf(tx, customer.id)).filter((b) => wanted.has(b.id));
    const check = checkCreditNote({ reason: input.reason, remarks, lines: input.lines, bills: chosen, keepExcess: input.keepExcess });
    if (check.errors.length) return err(check.errors[0], "validation", check.errors.map((message) => ({ field: "lines", message })));

    let complaintId = input.complaintId ?? null;
    if (complaintId) {
      const [c] = await tx.select().from(complaints).where(eq(complaints.id, complaintId)).for("update");
      if (!c || c.customerId !== customer.id) return err("That request no longer exists.", "not_found");
      if (!c.requestCn || !["requested", "under_review"].includes(c.cnStatus ?? "requested")) return err("That request has already been decided.", "conflict");
      const [already] = await tx.select({ id: creditNotes.complaintId }).from(creditNotes).where(eq(creditNotes.complaintId, complaintId));
      if (already) return err("A credit note has already been raised for that request.", "conflict");
    } else {
      /* The record a direct credit note hangs on, resolved as it is written: nobody has a complaint to chase. */
      complaintId = await createComplaint(
        {
          customerId: customer.id,
          loggedById: ctx.user.id,
          loggedByName: ctx.user.name,
          category: reason.category,
          description: remarks ? `${reason.label}: ${remarks}` : reason.label,
          requestCn: true,
        },
        tx,
      );
      await tx.update(complaints).set({ status: "resolved", resolvedAt: now, resolvedById: ctx.user.id }).where(eq(complaints.id, complaintId));
      await tx.insert(complaintStatusHistory).values({ id: id("csh"), complaintId, fromStatus: "open", toStatus: "resolved", changedById: ctx.user.id, note: "Credit note raised by accounts" });
    }

    await tx
      .update(complaints)
      .set({ cnStatus: "under_review", cnAmount: check.total, billId: check.lines[0].billId, goodsDescription: null, updatedById: ctx.user.id, updatedAt: now })
      .where(eq(complaints.id, complaintId));
    await tx.insert(creditNotes).values({
      complaintId,
      reason: input.reason,
      remarks: remarks || null,
      keepExcess: input.keepExcess,
      fromRequest: !!input.complaintId,
      raisedById: ctx.user.id,
    });
    await tx.insert(creditNoteLines).values(
      check.lines.map((l, i) => ({
        id: id("cnl"),
        complaintId: complaintId!,
        position: i,
        billId: l.billId,
        product: l.product,
        billedPaise: l.billedPaise,
        mode: l.mode,
        value: Math.round(l.value),
        amountPaise: l.amountPaise,
        gstBp: l.gstBp,
      })),
    );
    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId: ctx.user.id,
      actorRole: ctx.authorisedBy,
      actorApp: ctx.authorisedIn,
      action: "creditnote.raise",
      entityType: "complaint",
      entityId: complaintId,
      afterState: { amount: check.total, reason: input.reason, lines: check.lines } as never,
    });
    return ok({ complaintId, total: check.total }, `${money(check.total)} credit note sent for approval`);
  });
  return made;
}

export type CnRecord = {
  complaintId: string;
  customerId: string;
  customerName: string;
  status: string;
  reasonLabel: string;
  remarks: string | null;
  amount: number;
  raisedByName: string | null;
  raisedAt: Date;
  decidedByName: string | null;
  rejectReason: string | null;
  tallyStatus: string | null;
  tallyNumber: string | null;
  tallyError: string | null;
  lines: Array<{ billNo: string; product: string | null; billedPaise: number; mode: string; value: number; amountPaise: number; marginPaise: number }>;
};

/** Waiting for approval or Tally, or lately rejected. */
export async function raisedCreditNotes(statuses: Array<"under_review" | "approved" | "rejected">, limit = 100): Promise<CnRecord[]> {
  await requireCapability("payment.record");
  const rows = await db
    .select({ n: creditNotes, c: complaints, customerName: customers.name })
    .from(creditNotes)
    .innerJoin(complaints, eq(complaints.id, creditNotes.complaintId))
    .innerJoin(customers, eq(customers.id, complaints.customerId))
    .where(inArray(complaints.cnStatus, statuses))
    .orderBy(desc(creditNotes.raisedAt))
    .limit(limit);
  if (!rows.length) return [];
  const lines = await db
    .select({ l: creditNoteLines, billNo: bills.billNo })
    .from(creditNoteLines)
    .innerJoin(bills, eq(bills.id, creditNoteLines.billId))
    .where(inArray(creditNoteLines.complaintId, rows.map((r) => r.c.id)))
    .orderBy(asc(creditNoteLines.position));
  const people = [...new Set(rows.flatMap((r) => [r.n.raisedById, r.n.decidedById]).filter((x): x is string => !!x))];
  const names = new Map((await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, people))).map((u) => [u.id, u.name]));
  return rows.map(({ n, c, customerName }) => ({
    complaintId: c.id,
    customerId: c.customerId,
    customerName,
    status: c.cnStatus ?? "under_review",
    reasonLabel: cnReason(n.reason)?.label ?? n.reason,
    remarks: n.remarks,
    amount: Number(c.cnAmount ?? 0),
    raisedByName: names.get(n.raisedById) ?? null,
    raisedAt: n.raisedAt,
    decidedByName: n.decidedById ? (names.get(n.decidedById) ?? null) : null,
    rejectReason: n.rejectReason,
    tallyStatus: n.tallyStatus,
    tallyNumber: n.tallyNumber,
    tallyError: n.tallyError,
    lines: lines
      .filter((x) => x.l.complaintId === c.id)
      .map(({ l, billNo }) => ({ billNo, product: l.product, billedPaise: l.billedPaise, mode: l.mode, value: l.value, amountPaise: l.amountPaise, marginPaise: exGst(l.amountPaise, l.gstBp) })),
  }));
}

async function load(complaintId: string) {
  const [row] = await db
    .select({ n: creditNotes, c: complaints, customer: { id: customers.id, name: customers.name, gstin: customers.gstin, state: erpCustomerProfiles.state } })
    .from(creditNotes)
    .innerJoin(complaints, eq(complaints.id, creditNotes.complaintId))
    .innerJoin(customers, eq(customers.id, complaints.customerId))
    .leftJoin(erpCustomerProfiles, eq(erpCustomerProfiles.customerId, customers.id))
    .where(eq(creditNotes.complaintId, complaintId));
  if (!row) return null;
  const lines = await db.select().from(creditNoteLines).where(eq(creditNoteLines.complaintId, complaintId)).orderBy(asc(creditNoteLines.position));
  return { ...row, lines };
}

type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;

/** What each bill takes: up to what is open on it; the rest stays on account. */
async function allocate(x: Tx | typeof db, row: Loaded) {
  const share = new Map<string, number>();
  for (const l of row.lines) share.set(l.billId, (share.get(l.billId) ?? 0) + l.amountPaise);
  const open = await x.select({ id: bills.id, billNo: bills.billNo, amount: bills.amount, paid: bills.paidAmount }).from(bills).where(inArray(bills.id, [...share.keys()]));
  const out: Array<{ billId: string | null; billNo: string | null; amountPaise: number }> = [];
  let onAccount = 0;
  for (const [billId, amount] of share) {
    const b = open.find((o) => o.id === billId)!;
    const take = Math.min(amount, Math.max(0, Number(b.amount) - Number(b.paid)));
    if (take > 0) out.push({ billId, billNo: b.billNo, amountPaise: take });
    onAccount += amount - take;
  }
  if (onAccount > 0) out.push({ billId: null, billNo: null, amountPaise: onAccount });
  return out;
}

/** The customer's Tally party ledger, and names to choose from where there is none. */
export async function creditNoteParty(complaintId: string) {
  await requireCapability("creditnote.issue");
  const row = await load(complaintId);
  if (!row) return null;
  return (await tallyLinksFor(row.customer, [])).party;
}

/**
 * Approve: Tally first, then the ledger. Anything that stops the send leaves it
 * approved and waiting, with the reason; approving again sends it. A send whose
 * end is unknown is looked for in Tally before anything is sent again.
 */
export async function approveCreditNote(complaintId: string): Promise<Result<{ issued: boolean }>> {
  const ctx = await requireCapability("creditnote.issue");

  const done = await db.transaction(async (tx): Promise<Result<{ issued: boolean; customerId?: string }>> => {
    /* One at a time: the number is one past the highest, and reject waits on the same lock. */
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('tally-credit-note'))`);
    const row = await load(complaintId);
    if (!row) return err("That credit note no longer exists.", "not_found");
    const status = row.c.cnStatus;
    if (status === "issued") return ok({ issued: true }, "Already issued");
    if (status !== "under_review" && status !== "approved") return err("That credit note is not waiting for approval.", "conflict");

    const unanswered = row.n.tallyStatus === "sending" || row.n.tallyStatus === "unknown";
    if (!unanswered && row.n.tallyStatus !== "created") {
      const wanted = new Set(row.lines.map((l) => l.billId));
      const now = (await billsOf(db, row.customer.id, complaintId)).filter((b) => wanted.has(b.id));
      const check = checkCreditNote({
        reason: row.n.reason,
        remarks: row.n.remarks ?? "",
        keepExcess: row.n.keepExcess,
        bills: now.map((b) => ({ ...b, skus: row.lines.filter((l) => l.billId === b.id).map((l) => ({ product: l.product, billedPaise: l.billedPaise, gstBp: l.gstBp })) })),
        lines: row.lines.map((l) => ({ billId: l.billId, product: l.product, mode: "amount" as const, value: l.amountPaise })),
      });
      if (check.errors.length) return err(`Cannot be approved as raised: ${check.errors[0]} Reject it and raise it again.`, "rule_violation");
    }

    /* The approval stands whatever Tally does, so it is written outside this transaction. */
    await db.update(complaints).set({ cnStatus: "approved", updatedById: ctx.user.id, updatedAt: new Date() }).where(eq(complaints.id, complaintId));
    await db.update(creditNotes).set({ decidedById: ctx.user.id, decidedAt: new Date() }).where(eq(creditNotes.complaintId, complaintId));

    const note = (v: Partial<typeof creditNotes.$inferInsert>) => db.update(creditNotes).set(v).where(eq(creditNotes.complaintId, complaintId));
    const wait = async (why: string, v: Partial<typeof creditNotes.$inferInsert> = {}) => {
      await note({ tallyError: why, ...v });
      return ok({ issued: false }, `Approved. Waiting for Tally: ${why}. Nothing has changed on the bills.`);
    };

    let number = row.n.tallyNumber;
    let date = row.n.tallyDate;
    if (row.n.tallyStatus !== "created") {
      const config = await getConfig();
      const t = (k: "tally.creditNoteVoucherType" | "tally.creditNoteNumberFormat" | "tally.creditNoteLedger" | "tally.cgstLedger" | "tally.sgstLedger" | "tally.igstLedger" | "tally.companyStateCode") => String(config[k] ?? "").trim();
      const hosts = parseHosts(config["tally.hosts"]);
      if (!hosts.length) return wait("no Tally PCs are set (Settings → Accounts → Tally)");
      const links = await tallyLinksFor(row.customer, []);
      if (!links.party.ledger) return wait(`${row.customer.name} is not linked to a Tally party ledger`);
      const place = placeOfSupply({ gstin: row.customer.gstin, state: row.customer.state }, t("tally.companyStateCode"));
      if ("error" in place) return wait(place.error);
      const timeoutMs = config["tally.timeoutSeconds"] * 1000;
      const read = await readTallyNumbers(hosts, config["tally.company"], config["tally.otherCompanies"], timeoutMs);
      if ("why" in read) return wait(`Tally could not be reached (${read.why})`);

      const tight = (s: string) => s.toUpperCase().replace(/\s+/g, "");
      if (unanswered && number && date && read.taken.some((n) => n && tight(n) === tight(number!))) {
        if (row.n.tallyCompany !== read.company) return wait(`voucher ${number} was sent to ${row.n.tallyCompany}, which is not the company open in Tally now`);
        await note({ tallyStatus: "created", tallyError: null });
      } else {
        date = await today();
        const prefix = billPrefix(t("tally.creditNoteNumberFormat"), date);
        const sent = await db.select({ n: creditNotes.tallyNumber }).from(creditNotes).where(and(eq(creditNotes.tallyCompany, read.company), eq(creditNotes.tallyStatus, "created")));
        number = nextBillNumber(prefix, [...read.taken, ...sent.map((r) => r.n)]);
        const allocations = await allocate(db, row);
        const voucher = buildCreditNoteVoucher({
          company: read.company,
          voucherType: t("tally.creditNoteVoucherType"),
          number,
          date,
          party: { ledger: links.party.ledger, gstin: row.customer.gstin?.trim().toUpperCase() || null, state: place.state, interstate: place.interstate },
          lines: row.lines,
          allocations,
          ledgers: { discount: t("tally.creditNoteLedger"), cgst: t("tally.cgstLedger"), sgst: t("tally.sgstLedger"), igst: t("tally.igstLedger") },
          narration: `MahekOne credit note ${complaintId}: ${cnReason(row.n.reason)?.label ?? row.n.reason}`,
        });
        if ("error" in voucher) return wait(voucher.error);

        /* On record before it is sent, so a send that never comes back is still known. */
        await note({ tallyStatus: "sending", tallyCompany: read.company, tallyNumber: number, tallyDate: date, tallyRequest: voucher.xml, tallyError: null, tallySentAt: new Date() });
        let answer: string;
        try {
          answer = await ask(read.host, voucher.xml, timeoutMs);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          if (e instanceof TallyUnreachable) return wait(`Tally did not answer while making ${number} (${message}); it is looked for before anything is sent again`, { tallyStatus: "unknown" });
          return wait(`Tally refused it: ${message}`, { tallyStatus: "failed" });
        }
        const res = parseImportResult(answer);
        if (res.created !== 1) return wait(`Tally refused it: ${res.message ?? `it reported ${res.errors} errors`}`, { tallyStatus: "failed", tallyResponse: answer.slice(0, 20000) });
        await note({ tallyStatus: "created", tallyResponse: answer.slice(0, 20000) });
      }
    }

    /* Tally has it. Now the money, as every credit note is written. */
    const [locked] = await tx.select().from(complaints).where(eq(complaints.id, complaintId)).for("update");
    if (locked.cnStatus !== "approved") return err("That credit note changed while it was being sent. Check voucher " + number + " in Tally.", "conflict");
    const receiptId = id("rcp");
    const now = new Date();
    const total = row.lines.reduce((s, l) => s + l.amountPaise, 0);
    await tx.insert(paymentReceipts).values({
      id: receiptId,
      customerId: row.customer.id,
      amount: total,
      receivedAt: date!,
      mode: "Adjustment",
      reference: number,
      note: `Credit note ${number}`,
      status: "confirmed",
      source: "accounts",
      reportedById: row.n.raisedById,
      confirmedById: ctx.user.id,
      confirmedAt: now,
      idempotencyKey: `creditnote:${complaintId}`,
      createdById: ctx.user.id,
      updatedById: ctx.user.id,
    });
    for (const [i, a] of (await allocate(tx, row)).entries()) {
      await tx.insert(payments).values({
        id: id("pay"),
        receiptId,
        billId: a.billId,
        customerId: row.customer.id,
        amount: a.amountPaise,
        paidAt: date!,
        mode: "Adjustment",
        reference: number,
        externalRef: i === 0 ? `creditnote:${complaintId}` : `creditnote:${complaintId}:${i}`,
        recordedById: ctx.user.id,
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      });
    }
    await tx
      .update(complaints)
      .set({ cnStatus: "issued", cnReference: number, cnDate: date, updatedById: ctx.user.id, updatedAt: now })
      .where(eq(complaints.id, complaintId));
    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId: ctx.user.id,
      actorRole: ctx.authorisedBy,
      actorApp: ctx.authorisedIn,
      action: "creditnote.issue",
      entityType: "complaint",
      entityId: complaintId,
      beforeState: { cnStatus: "approved" } as never,
      afterState: { cnStatus: "issued", amount: total, reference: number, receiptId } as never,
    });
    return ok({ issued: true, customerId: row.customer.id }, `Credit note ${number} issued for ${money(total)}`);
  });

  if (!done.ok) return done;
  if (done.data.customerId) await applyToLedger(done.data.customerId);
  return ok({ issued: done.data.issued }, done.message);
}

export async function rejectCreditNote(complaintId: string, reason: string): Promise<Result> {
  const ctx = await requireCapability("creditnote.issue");
  const why = reason.trim();
  if (!why) return err("Say why it is being rejected.", "validation", [{ field: "reason", message: "A reason is required." }]);

  return db.transaction(async (tx): Promise<Result> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('tally-credit-note'))`);
    const row = await load(complaintId);
    if (!row) return err("That credit note no longer exists.", "not_found");
    if (row.c.cnStatus === "rejected") return okVoid("Already rejected");
    if (row.c.cnStatus !== "under_review" && row.c.cnStatus !== "approved") return err("That credit note is not waiting for approval.", "conflict");
    if (row.n.tallyStatus && row.n.tallyStatus !== "failed")
      return err(`Voucher ${row.n.tallyNumber} may already be in Tally. Send it again to settle that before rejecting.`, "conflict");
    await tx
      .update(complaints)
      .set({ cnStatus: "rejected", resolutionNotes: [row.c.resolutionNotes, `Credit note rejected: ${why}`].filter(Boolean).join("\n"), updatedById: ctx.user.id, updatedAt: new Date() })
      .where(eq(complaints.id, complaintId));
    await tx.update(creditNotes).set({ decidedById: ctx.user.id, decidedAt: new Date(), rejectReason: why }).where(eq(creditNotes.complaintId, complaintId));
    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId: ctx.user.id,
      actorRole: ctx.authorisedBy,
      actorApp: ctx.authorisedIn,
      action: "creditnote.refuse",
      entityType: "complaint",
      entityId: complaintId,
      beforeState: { cnStatus: row.c.cnStatus } as never,
      afterState: { cnStatus: "rejected", reason: why, amount: Number(row.c.cnAmount ?? 0) } as never,
    });
    return okVoid("Credit note rejected");
  });
}


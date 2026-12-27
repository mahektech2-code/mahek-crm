import "server-only";
import { isThirdPartyShop, mayTakeReceipt } from "./third-party-activity";
import { cache } from "react";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { auditLog, bills, complaints, customers, paymentReceipts, payments } from "@/db/schema";
import {
  assertCustomerInScope,
  canFor,
  requireCapability,
  resolveScope,
  scopedUserIds, scopedToUsers,} from "../access-control";
import { getConfig } from "../config/store";
import { ALLOCATION_MODES, allocate, optionRequest, type AllocatableBill, type AllocationMode } from "../engines/allocation";
import {
  blocksSilentDuplicate,
  matchReceipts,
  type MatchCandidate,
  type MatchEntry,
  type ReceiptMatch,
} from "../engines/receipt-match";
import { effectiveDueDate } from "../engines/escalation";
import { billCreditDaysSql } from "../bill-terms";
import { addDays, daysBetween, type BusinessDate } from "../business-date";
import {
  recomputeBillPaid,
  recomputeBillStatuses,
  recomputeFollowUpState,
  recomputeOutstanding,
  today,
} from "../recompute";
import { bindAttachments } from "./attachment-service";
import { closeRemindersOnEvidence } from "./worklist-services";
import { err, ok, okVoid, type Result } from "../result";
import { CRM_EVENT, writeTimelineEvents } from "../timeline";
import { money } from "../format";

/* ---------------------------------------------------------------------------
 * Receipts — money arriving, and whether the business has seen it.
 *
 * A receipt is one arrival of money. Its allocation lines say which bills it
 * settles. Between the two sits a status, and that status is the whole point:
 * a telecaller told on a call that the customer has paid can write it down
 * immediately, the customer stops being chased for it, and NOTHING moves in
 * the ledger until accounts find the money in the bank.
 *
 * The alternative — which this replaces — was that the telecaller's word
 * reduced outstanding on the spot. A transfer that never landed then erased
 * real debt from every screen, with nobody's name against the decision.
 * ------------------------------------------------------------------------- */

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

const rupees = (paise: number) =>
  `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;

/* ------------------------------------------------------------- open bills */

export type OpenBill = {
  id: string;
  billNo: string;
  billDate: string;
  dueDate: string;
  amount: number;
  paid: number;
  balance: number;
  daysOverdue: number;
  /**
   * Paise claimed against this bill by receipts nobody has confirmed — reported
   * AND held. A hold is still somebody claiming this money settles this bill;
   * leaving it out would show a bill as unclaimed while a person in accounts is
   * actively looking for the very payment against it.
   */
  reported: number;
  orderId: string | null;
};

/**
 * What is open on an account, oldest first, with the money already claimed
 * against each bill shown beside it. Accounts need that second figure at the
 * moment of entry: without it the same UTR gets applied twice, once by the
 * telecaller who was told about it and once by whoever is looking at the bank.
 */
export async function openBillsFor(customerId: string): Promise<OpenBill[]> {
  const [customer] = await db.select().from(customers).where(eq(customers.id, customerId));
  if (!customer) return [];
  await assertCustomerInScope(customer);

  const config = await getConfig();
  const day = await today();

  const rows = await db
    .select({
      bill: bills,
      creditDays: billCreditDaysSql,
      // Every column of the outer table is written out in full — a bare
      // "id" inside a correlated subquery binds to the inner table.
      reported: sql<number>`coalesce((
        select sum(p.amount) from payments p
          join payment_receipts r on r.id = p.receipt_id
         where p.bill_id = bills.id and r.status in ('reported','held')
      ), 0)::bigint`,
    })
    .from(bills)
    .where(and(eq(bills.customerId, customerId), gt(sql`${bills.amount} - ${bills.paidAmount}`, 0)))
    .orderBy(asc(bills.billDate), asc(bills.billNo));

  return rows.map(({ bill: b, creditDays, reported }) => {
    const due = effectiveDueDate(
      {
        id: b.id,
        billNo: b.billNo,
        billDate: b.billDate,
        dueDate: b.dueDate,
        creditDays: creditDays === null ? null : Number(creditDays),
        amount: b.amount,
        paid: b.paidAmount,
        disputed: b.disputed,
      },
      config,
    );
    return {
      id: b.id,
      billNo: b.billNo,
      billDate: b.billDate,
      dueDate: due,
      amount: b.amount,
      paid: b.paidAmount,
      balance: b.amount - b.paidAmount,
      daysOverdue: due < day ? Math.round((Date.parse(day) - Date.parse(due)) / 86_400_000) : 0,
      reported: Number(reported ?? 0),
      orderId: b.orderId,
    };
  });
}

/* --------------------------------------------------------- recording money */

export const receiptSchema = z.object({
  customerId: z.string().min(1),
  /** Paise. */
  amount: z.number().int().positive(),
  receivedAt: z.string().min(1),
  mode: z.string().min(1),
  reference: z.string().trim().optional(),
  /** The date on the cheque. Past or future are both ordinary. */
  instrumentDate: z.string().trim().optional(),
  note: z.string().trim().optional(),
  /** Nothing said: `payments.defaultAllocation` decides, which is on account. */
  allocation: z.enum(ALLOCATION_MODES).optional(),
  /**
   * Which end of the book an automatic spread starts from. Meaningless for the
   * other two modes, which have already been told which bills.
   */
  order: z.enum(["oldest", "newest"]).optional(),
  selectedBillIds: z.array(z.string()).default([]),
  /** Paise against each bill id, for a custom split. */
  custom: z.record(z.string(), z.number().int().nonnegative()).default({}),
  /** Only these bills may take the money, whichever option is used. Empty with it given: all on account. */
  onlyBillIds: z.array(z.string()).optional(),
  source: z
    .enum(["accounts", "collections_call", "bills_screen", "sheet_import"])
    .default("accounts"),
  idempotencyKey: z.string().min(8),
  attachmentIds: z.array(z.string()).default([]),
});

export type RecordReceiptInput = z.input<typeof receiptSchema>;

export type RecordReceiptResult = {
  receiptId: string;
  status: "reported" | "held" | "confirmed";
  allocated: number;
  onAccount: number;
  billsTouched: number;
};

export async function recordReceipt(
  raw: RecordReceiptInput,
): Promise<Result<RecordReceiptResult>> {
  const parsed = receiptSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return err(issue.message, "validation", [
      { field: issue.path.join("."), message: issue.message },
    ]);
  }
  const input = parsed.data;

  const ctx = await requireCapability("payment.record");
  const config = await getConfig();

  const [customer] = await db
    .select()
    .from(customers)
    .where(eq(customers.id, input.customerId));
  if (!customer) return err("That customer no longer exists.", "not_found");
  await assertCustomerInScope(customer);

  if (!config["payments.modes"].includes(input.mode)) {
    return err("That is not a payment mode we record.", "validation", [
      { field: "mode", message: "Pick one of the offered modes." },
    ]);
  }

  const day = await today();
  if (input.receivedAt > day) {
    return err("Money cannot have arrived in the future.", "validation", [
      { field: "receivedAt", message: "Pick today or a day already past." },
    ]);
  }

  /*
   * A cheque without its date is a cheque nobody can act on.
   *
   * Asked of EVERYBODY, unlike the reference. The reasoning that exempts a
   * telecaller from supplying a UTR does not carry across: a customer who says
   * they have paid by cheque is holding the cheque, and "what date is on it" is
   * a question that can be asked on the same call. Without it, accounts cannot
   * tell a cheque due to be banked this morning from one dated next month, and
   * the customer cannot be spared a chase they do not deserve.
   */
  const dated = config["payments.datedModes"].includes(input.mode);
  if (dated && !input.instrumentDate) {
    return err(`A ${input.mode.toLowerCase()} needs the date written on it.`, "validation", [
      {
        field: "instrumentDate",
        message: "Enter the date on the instrument — it may be past or future.",
      },
    ]);
  }
  // Deliberately no bound in either direction. A post-dated cheque is the
  // ordinary case, and a stale-dated one is exactly the kind that goes quiet
  // in a drawer until somebody notices.
  if (!dated && input.instrumentDate) {
    return err(`A ${input.mode.toLowerCase()} does not carry a date of its own.`, "validation", [
      { field: "instrumentDate", message: "Leave this blank for this mode." },
    ]);
  }

  // Re-running a save that already succeeded returns the same receipt rather
  // than a second one. The form retries; the money arrived once.
  const [dupe] = await db
    .select({ id: paymentReceipts.id, status: paymentReceipts.status })
    .from(paymentReceipts)
    .where(eq(paymentReceipts.idempotencyKey, input.idempotencyKey));
  if (dupe) {
    return ok(
      {
        receiptId: dupe.id,
        // The status it actually has. Flattening a held receipt to "reported"
        // here would tell a retried save the wrong thing about its own money.
        status:
          dupe.status === "confirmed"
            ? "confirmed"
            : dupe.status === "held"
              ? "held"
              : "reported",
        allocated: 0,
        onAccount: 0,
        billsTouched: 0,
      },
      "Already recorded",
    );
  }

  const open = await openBillsFor(input.customerId);
  /* A third-party shop owes Mahek only what Mahek already billed it. With
     nothing open there is no receivable to raise a receipt against. */
  if (isThirdPartyShop(customer) && !(await mayTakeReceipt(input.customerId))) {
    return err(
      `${customer.name} is a third-party shop with nothing owed to Mahek, so no receipt is raised. Money for its distributor's bill goes on the distributor's account.`,
      "rule_violation",
      [{ field: "amount", message: "Nothing owed by this shop." }],
    );
  }
  /*
   * A BILL OFFERS ITS WHOLE UNCONFIRMED BALANCE, and money somebody has merely
   * reported against it does not reduce that.
   *
   * It used to. `paid + reported` was subtracted so that two people writing
   * down one transfer could not over-credit an account — a real failure, and
   * the reasoning was sound when it was the only guard there was. What it also
   * did was make a bill with a reported payment against it look settled: zero
   * available, nothing to allocate to, and accounts unable to record the money
   * they were holding the statement for. The customer still owed it — nothing
   * unconfirmed ever touched `paid_amount` — so the ledger and the entry
   * screen disagreed about the same bill, and the screen was the one people
   * were working from.
   *
   * The duplicate is now caught where it actually happens: `matchesForEntry`
   * asks "is this the same money somebody already wrote down?" at the moment
   * of entry, and an exact or reference match has to be answered before a
   * second receipt can be saved. That is a better place for it in every way —
   * it asks a person a question they can answer, instead of silently making a
   * bill unavailable and leaving them to work out why.
   *
   * What is claimed is still carried on the row, and every screen shows it.
   */
  const among = input.onlyBillIds ? new Set(input.onlyBillIds) : null;
  const unsaid = optionRequest(config["payments.defaultAllocation"]);
  const allocatable: AllocatableBill[] = open.filter((b) => !among || among.has(b.id)).map((b) => ({
    id: b.id,
    billNo: b.billNo,
    billDate: b.billDate,
    amount: b.amount,
    paid: b.paid,
  }));

  const result = allocate(allocatable, {
    mode: input.allocation ?? unsaid.mode,
    order: input.order ?? (input.allocation ? "oldest" : unsaid.order),
    amount: input.amount,
    selectedBillIds: input.selectedBillIds,
    custom: input.custom,
    allowOnAccount: config["payments.allowOnAccountRemainder"],
  });
  if (result.errors.length) {
    return err(result.errors[0], "validation", [
      { field: "allocation", message: result.errors.join(" ") },
    ]);
  }

  /*
   * Who is recording it decides whether it is believed. The Accounts desk
   * holds the bank statement, so what they enter is confirmed as it is
   * written — asking them to confirm their own entry on a second screen would
   * be a queue of their own keystrokes. Everybody else reports.
   *
   * The union rather than this request's level: somebody standing in the CRM
   * who is also an Accounts manager is still the person with the statement
   * open, and making them re-enter it there would be a second queue of the
   * same keystrokes.
   */
  const confirms =
    (await canFor(ctx.user, "payment.confirm")) && input.source !== "collections_call";
  const status = confirms ? "confirmed" : "reported";

  /*
   * A reference is demanded of whoever ASSERTS the money is in the bank, and
   * of nobody else.
   *
   * Accounts match a receipt against the statement by this string, so one
   * confirmed without it is money nobody can find again. But a telecaller
   * relaying what a customer said on the phone usually has no UTR to give,
   * and refusing the save would lose the claim entirely — which costs more
   * than a receipt accounts have to go looking for. They are reporting, not
   * asserting, and the person who does assert it will supply the reference.
   */
  if (
    confirms &&
    config["payments.referenceRequiredModes"].includes(input.mode) &&
    !input.reference
  ) {
    return err(`A ${input.mode.toLowerCase()} needs its reference.`, "validation", [
      {
        field: "reference",
        message: "Enter the UTR, cheque number or transaction reference.",
      },
    ]);
  }

  const receiptId = id("rcp");
  const now = new Date();

  const raced = await db.transaction(async (tx) => {
    /* MONEY THAT COUNTS AT ONCE IS ALLOCATED ONE ENTRY AT A TIME per customer.
       The split above was worked out from the cached paid figures; two
       accounts entries saved together both saw the oldest bill open, both
       filled it, and it read paid twice while the next stayed open. Under the
       lock the bills it touches are re-read from their confirmed lines, and a
       difference refuses the save rather than over-filling a bill. Reported
       money does not touch a bill's paid figure, so it does not wait. */
    if (confirms) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"ledger:" + input.customerId}))`);
      const billIds = result.lines.map((l) => l.billId).filter((b): b is string => Boolean(b));
      if (billIds.length) {
        // The same row locks a confirm takes, so a confirm and an entry
        // against one bill wait for each other too.
        await tx.execute(sql`
          select b.id from bills b where b.id in (${sql.join(billIds.map((b) => sql`${b}`), sql`, `)})
           order by b.id for update`);
        const live = (await tx.execute(sql`
          select p.bill_id, coalesce(sum(p.amount), 0)::bigint as paid
            from payments p join payment_receipts r on r.id = p.receipt_id
           where r.status = 'confirmed' and p.bill_id in (${sql.join(billIds.map((b) => sql`${b}`), sql`, `)})
           group by p.bill_id`)) as unknown as { bill_id: string; paid: number }[];
        const paidNow = new Map(live.map((r) => [r.bill_id, Number(r.paid)]));
        if (billIds.some((b) => (paidNow.get(b) ?? 0) !== Number(open.find((o) => o.id === b)?.paid ?? 0))) {
          return true;
        }
      }
    }

    await tx.insert(paymentReceipts).values({
      id: receiptId,
      customerId: input.customerId,
      amount: input.amount,
      receivedAt: input.receivedAt,
      mode: input.mode,
      reference: input.reference || null,
      instrumentDate: input.instrumentDate || null,
      note: input.note || null,
      status,
      source: input.source,
      reportedById: ctx.user.id,
      confirmedById: confirms ? ctx.user.id : null,
      confirmedAt: confirms ? now : null,
      idempotencyKey: input.idempotencyKey,
      createdById: ctx.user.id,
      updatedById: ctx.user.id,
    });

    for (const line of result.lines) {
      await tx.insert(payments).values({
        id: id("pay"),
        receiptId,
        billId: line.billId,
        customerId: input.customerId,
        amount: line.amount,
        paidAt: input.receivedAt,
        mode: input.mode,
        reference: input.reference || null,
        // One key per line, so a retried save cannot double-apply any of them.
        externalRef: `${input.idempotencyKey}:${line.billId ?? "on-account"}`,
        recordedById: ctx.user.id,
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      });
    }

    // §1.1 — into the shared stream, in the same transaction. Whether the
    // business has SEEN the money is the whole difference between these two
    // sentences, so the status is in the words rather than implied.
    await writeTimelineEvents(tx, [
      {
        customerId: input.customerId,
        eventType: CRM_EVENT.payment,
        sourceApp: "crm",
        sourceRecordId: receiptId,
        occurredAt: now,
        actorUserId: ctx.user.id,
        summary: confirms
          ? `${money(input.amount)} received by ${input.mode.toLowerCase()} — confirmed by accounts`
          : `${money(input.amount)} reported by ${input.mode.toLowerCase()} — awaiting confirmation by accounts`,
      },
    ]);

    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId: ctx.user.id,
      // Which hat allowed it — see `audit_log.actor_role`.
      actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
      action: "payment.record",
      entityType: "payment_receipt",
      entityId: receiptId,
      afterState: {
        amount: input.amount,
        status,
        mode: input.mode,
        reference: input.reference ?? null,
        allocation: input.allocation,
        lines: result.lines,
      } as never,
    });
    return false;
  });
  if (raced) {
    // Rebuilt so the next try reads the bills as they now stand.
    await recomputeBillPaid(input.customerId);
    return err("Another payment for this customer was saved a moment ago. Look at the bills again and save.", "conflict");
  }

  // §5.2 — outside the transaction on purpose. A proof photograph that failed
  // to upload is not worth rolling back money that has actually arrived.
  if (input.attachmentIds.length) {
    await bindAttachments(input.attachmentIds, "payment_receipt", receiptId).catch(
      () => {},
    );
  }

  if (confirms) {
    await applyToLedger(input.customerId);
    await closePaymentPromises(input.customerId, receiptId, ctx.user.id);
  }

  const billsTouched = result.lines.filter((l) => l.billId).length;
  return ok(
    {
      receiptId,
      status,
      allocated: result.allocated,
      onAccount: result.onAccount,
      billsTouched,
    },
    confirms
      ? `${rupees(input.amount)} received from ${customer.name}`
      : `${rupees(input.amount)} recorded — waiting for accounts to confirm it`,
  );
}

/**
 * MONEY THAT ARRIVED CLOSES THE PROMISE TO PAY IT — and only money that
 * actually arrived.
 *
 * Called from the two paths that CONFIRM, never from `applyToLedger` itself,
 * although that is the one place every route to confirmed money passes
 * through. Rejecting and reversing pass through it too, and they are money
 * going the other way: a promise closed there would be closed by the discovery
 * that the customer had not paid.
 *
 * A credit note is not one of these either. It writes a confirmed receipt to
 * settle a bill against goods returned, and AGENTS.md is explicit that an
 * adjustment is not money arriving — a promise to pay is not met by us
 * allowing a claim.
 */
async function closePaymentPromises(
  customerId: string,
  receiptId: string,
  actorId: string,
): Promise<void> {
  const day = await today();
  await closeRemindersOnEvidence(db, {
    customerId,
    event: { kind: "payment", on: day },
    sourceId: receiptId,
    actorId,
  });
}

/**
 * Every cached figure that follows from confirmed money, in dependency order.
 * Each of these reads what the one before it wrote, so the order is not
 * cosmetic.
 */
export async function applyToLedger(customerId: string): Promise<void> {
  /*
   * A bill that money recorded in the APP has touched is a bill somebody has
   * spoken for. Two marks, both set here rather than at each call site,
   * because every route to confirmed money passes through this function and a
   * decision recorded in three places is a decision missed in one:
   *
   *   `payment_decided_at` — when it was decided. Only ever set once, so it
   *   keeps saying WHEN rather than drifting to the latest touch.
   *
   *   `payment_position`   — that it has been stated at all. Unconditional,
   *   because a bill can be `unstated` while already carrying a decided
   *   timestamp from before this column existed, and the whole point is that
   *   `unstated` means nobody has said. Recording money against it IS saying.
   *
   * `source <> 'sheet_import'` is what keeps the two apart: a receipt the
   * spreadsheet wrote is not somebody deciding, which is the entire subject of
   * this change.
   */
  await db.execute(sql`
    update bills set
      payment_decided_at = coalesce(bills.payment_decided_at, now()),
      payment_position = 'stated'
    where bills.id in (
        select p.bill_id from payments p
        join payment_receipts r on r.id = p.receipt_id
        where r.customer_id = ${customerId}
          and r.source <> 'sheet_import'
          and p.bill_id is not null
      )
      and (bills.payment_decided_at is null or bills.payment_position <> 'stated')`);

  await recomputeBillPaid(customerId);
  await recomputeBillStatuses();
  await recomputeOutstanding(customerId);
  // A fully settled account leaves the collections worklist immediately.
  await recomputeFollowUpState(customerId);
}

/* --------------------------------------------------------- the confirm queue */

export type PendingReceipt = {
  receiptId: string;
  customerId: string;
  customerName: string;
  amount: number;
  receivedAt: string;
  mode: string;
  reference: string | null;
  note: string | null;
  source: string;
  reportedBy: string | null;
  reportedAt: string;
  waitingHours: number;

  /* ------------------------------------------------- a dated instrument */
  /** The date written on the cheque. Null on modes that carry no date. */
  instrumentDate: string | null;
  /**
   * The cheque is dated today or earlier, so it can be banked — which means
   * somebody should be looking for it on the statement now. A post-dated one
   * is not asking for anything yet, and must not be flagged as though it were.
   */
  bankableNow: boolean;
  /** Days since it became bankable. Negative while still post-dated. */
  bankableDays: number | null;
  /** What it would settle, if confirmed. */
  lines: Array<{ billId: string | null; billNo: string | null; amount: number }>;
  /** The customer's whole open balance, for context. */
  outstanding: number;

  /* ------------------------------------------------------------ the hold */
  status: "reported" | "held";
  heldByName: string | null;
  holdReason: string | null;
  /** Whole days since it was parked. Null on anything not held. */
  heldDays: number | null;
  /**
   * Past `payments.holdStaleDays`. A hold never expires, so this flag is the
   * whole of what stops one being forgotten — and the customer behind it has
   * been getting no calls and no messages for every one of those days.
   */
  holdStale: boolean;
};

/**
 * Everything waiting on accounts, longest wait first.
 *
 * HELD RECEIPTS ARE ON THIS LIST, not filtered off it. A hold is work in
 * progress rather than work finished: somebody is part-way through finding the
 * money in a bank statement, and the customer is silent on collections until
 * they finish. Hiding held rows would make the list look shorter and the
 * customer disappear from both screens at once, which is the exact failure the
 * held-back strips in the CRM exist to prevent.
 */
export async function pendingReceipts(): Promise<PendingReceipt[]> {
  await requireCapability("payment.record");
  const config = await getConfig();
  const day = await today();

  const rows = await db
    .select({
      receipt: paymentReceipts,
      customerName: customers.name,
      outstanding: customers.outstanding,
      reportedBy: sql<string | null>`(
        select u.name from users u where u.id = payment_receipts.reported_by_id
      )`,
      heldByName: sql<string | null>`(
        select u.name from users u where u.id = payment_receipts.held_by_id
      )`,
      waitingHours: sql<number>`
        round(extract(epoch from (now() - payment_receipts.created_at)) / 3600)::int`,
      // Whole days on hold, in the business's own zone. A bare subtraction
      // against `now()` answers in the server's, and Neon runs in GMT.
      heldDays: sql<number | null>`case when payment_receipts.held_at is null then null else
        ((now() at time zone 'Asia/Kolkata')::date
         - (payment_receipts.held_at at time zone 'Asia/Kolkata')::date) end`,
    })
    .from(paymentReceipts)
    .innerJoin(customers, eq(customers.id, paymentReceipts.customerId))
    .where(inArray(paymentReceipts.status, ["reported", "held"]))
    .orderBy(asc(paymentReceipts.createdAt));

  if (!rows.length) return [];

  const lines = await db
    .select({
      receiptId: payments.receiptId,
      billId: payments.billId,
      billNo: bills.billNo,
      amount: payments.amount,
    })
    .from(payments)
    .leftJoin(bills, eq(bills.id, payments.billId))
    .where(
      inArray(
        payments.receiptId,
        rows.map((r) => r.receipt.id),
      ),
    );

  const byReceipt = new Map<string, PendingReceipt["lines"]>();
  for (const l of lines) {
    const list = byReceipt.get(l.receiptId) ?? [];
    list.push({ billId: l.billId, billNo: l.billNo, amount: Number(l.amount) });
    byReceipt.set(l.receiptId, list);
  }

  return rows.map(({ receipt: r, ...rest }) => ({
    receiptId: r.id,
    customerId: r.customerId,
    customerName: rest.customerName,
    amount: Number(r.amount),
    receivedAt: r.receivedAt,
    mode: r.mode,
    reference: r.reference,
    note: r.note,
    source: r.source,
    reportedBy: rest.reportedBy,
    reportedAt: r.createdAt.toISOString(),
    waitingHours: Number(rest.waitingHours ?? 0),
    lines: byReceipt.get(r.id) ?? [],
    outstanding: Number(rest.outstanding ?? 0),
    instrumentDate: r.instrumentDate,
    bankableNow: Boolean(r.instrumentDate && r.instrumentDate <= day),
    bankableDays: r.instrumentDate ? daysBetween(r.instrumentDate, day) : null,
    status: r.status === "held" ? "held" : "reported",
    heldByName: rest.heldByName ?? null,
    holdReason: r.holdReason,
    heldDays: rest.heldDays === null ? null : Number(rest.heldDays),
    holdStale:
      rest.heldDays !== null &&
      Number(rest.heldDays) >= config["payments.holdStaleDays"],
  }));
}

export async function pendingReceiptCount(): Promise<number> {
  // Held rows are counted too. The badge says how much money accounts have
  // still to decide on, and a hold is undecided — leaving it out would let a
  // queue of holds read as an empty desk.
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(paymentReceipts)
    .where(inArray(paymentReceipts.status, ["reported", "held"]));
  return Number(row?.n ?? 0);
}

/* --------------------------------------------------------- payment history */

export type PaymentHistoryRow = {
  receiptId: string;
  customerId: string;
  customerName: string;
  amount: number;
  receivedAt: string;
  createdAt: string;
  mode: string;
  reference: string | null;
  note: string | null;
  /** The date on a cheque, where the mode carries one — the Edit dialog starts from it. */
  instrumentDate: string | null;
  status: "reported" | "held" | "confirmed" | "rejected" | "reversed";
  sentence: string;
  lines: Array<{ billId: string | null; billNo: string | null; amount: number }>;

  reportedByName: string | null;
  /** Who recorded it — they may correct their own while it is still `reported`. */
  reportedById: string | null;
  heldByName: string | null;
  holdReason: string | null;
  confirmedByName: string | null;
  /** Who last touched a rejected/reversed row — neither action has its own actor column. */
  decidedByName: string | null;
  rejectReason: string | null;
};

export const PAYMENT_HISTORY_LIMIT = 1000;

/**
 * Every payment recorded or decided on, whatever its status — "what did I
 * (or we) do" rather than "what still needs a decision", which is the
 * confirm queue's job (`pendingReceipts`) and stops the moment a receipt is
 * decided.
 *
 * Windowed and capped the same way `listInteractions` is for CRM Call
 * History: a wide-enough server read, with Today/This week/etc. filtering
 * left to the screen. Accounts has no per-clerk scope (`scopeForUser`
 * returns `{kind:"all"}` for the role), so there is nothing to narrow
 * server-side beyond the window — a "mine" view is an actor filter over this
 * same flat set, not a different query.
 */
export async function paymentHistory(days = 90): Promise<PaymentHistoryRow[]> {
  await requireCapability("payment.record");
  const day = await today();
  const since = addDays(day, -days);

  const rows = await db
    .select({
      receipt: paymentReceipts,
      customerName: customers.name,
      reportedByName: sql<string | null>`(
        select u.name from users u where u.id = payment_receipts.reported_by_id
      )`,
      heldByName: sql<string | null>`(
        select u.name from users u where u.id = payment_receipts.held_by_id
      )`,
      confirmedByName: sql<string | null>`(
        select u.name from users u where u.id = payment_receipts.confirmed_by_id
      )`,
      decidedByName: sql<string | null>`(
        select u.name from users u where u.id = payment_receipts.updated_by_id
      )`,
    })
    .from(paymentReceipts)
    .innerJoin(customers, eq(customers.id, paymentReceipts.customerId))
    .where(gt(paymentReceipts.receivedAt, since))
    .orderBy(desc(paymentReceipts.createdAt))
    .limit(PAYMENT_HISTORY_LIMIT);

  if (!rows.length) return [];

  const lines = await db
    .select({
      receiptId: payments.receiptId,
      billId: payments.billId,
      billNo: bills.billNo,
      amount: payments.amount,
    })
    .from(payments)
    .leftJoin(bills, eq(bills.id, payments.billId))
    .where(
      inArray(
        payments.receiptId,
        rows.map((r) => r.receipt.id),
      ),
    );

  const byReceipt = new Map<string, PaymentHistoryRow["lines"]>();
  const allocatedByReceipt = new Map<string, number>();
  for (const l of lines) {
    const list = byReceipt.get(l.receiptId) ?? [];
    list.push({ billId: l.billId, billNo: l.billNo, amount: Number(l.amount) });
    byReceipt.set(l.receiptId, list);
    if (l.billId) {
      allocatedByReceipt.set(l.receiptId, (allocatedByReceipt.get(l.receiptId) ?? 0) + Number(l.amount));
    }
  }

  return rows.map(({ receipt: r, ...rest }) => ({
    receiptId: r.id,
    customerId: r.customerId,
    customerName: rest.customerName,
    amount: Number(r.amount),
    receivedAt: r.receivedAt,
    createdAt: r.createdAt.toISOString(),
    mode: r.mode,
    reference: r.reference,
    note: r.note,
    instrumentDate: (r.instrumentDate as string | null) ?? null,
    status: r.status,
    sentence: receiptStatusSentence({
      mode: r.mode,
      reference: r.reference,
      amount: Number(r.amount),
      allocated: allocatedByReceipt.get(r.id) ?? 0,
      status: r.status,
      rejectReason: r.rejectReason,
    }),
    lines: byReceipt.get(r.id) ?? [],
    reportedByName: rest.reportedByName,
    reportedById: r.reportedById,
    heldByName: rest.heldByName,
    holdReason: r.holdReason,
    confirmedByName: rest.confirmedByName,
    decidedByName: rest.decidedByName,
    rejectReason: r.rejectReason,
  }));
}

/* ------------------------------------------------------------------- hold */

/**
 * Park a payment while accounts look for it in the bank statement.
 *
 * The customer comes OFF collections entirely — no calls, no reminder messages
 * — and stays off until somebody decides. That is the point: we are part-way
 * through establishing whether their money arrived, and chasing them through
 * it is worse than any call not made.
 *
 * The quiet does not expire, which is deliberately unlike a bare report. A
 * report is an unanswered claim and its quiet has to lapse, or a customer
 * could silence their own account for good by saying they had paid. A hold is
 * a named person's judgement, and the thing that keeps it honest is that it
 * ages in plain sight on accounts' own list rather than lapsing behind their
 * back.
 */
export async function holdReceipt(
  receiptId: string,
  reason: string,
): Promise<Result<{ receiptId: string }>> {
  const ctx = await requireCapability("payment.confirm");

  if (!reason.trim()) {
    /*
     * Required, for the same reason declining an order is.
     *
     * A hold takes the customer off the collections list, so the telecaller
     * who was chasing them stops hearing about them — and when the customer
     * rings to ask why nobody has been in touch, "the system says they are on
     * hold" is not an answer anybody can give down a phone.
     */
    return err("Say what is being checked.", "validation", [
      { field: "reason", message: "A reason is required." },
    ]);
  }

  const [receipt] = await db
    .select()
    .from(paymentReceipts)
    .where(eq(paymentReceipts.id, receiptId));
  if (!receipt) return err("That receipt no longer exists.", "not_found");

  if (receipt.status === "held") return ok({ receiptId }, "Already on hold");
  if (receipt.status !== "reported") {
    return err(
      receipt.status === "confirmed"
        ? "That payment has already been confirmed. Reverse it if it turned out not to be money."
        : "That payment has already been decided. It cannot be put on hold now.",
      "conflict",
    );
  }

  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(paymentReceipts)
      .set({
        status: "held",
        heldById: ctx.user.id,
        heldAt: now,
        holdReason: reason.trim(),
        updatedById: ctx.user.id,
        updatedAt: now,
      })
      .where(eq(paymentReceipts.id, receiptId));

    // §1.1 — the telecaller's own screens read this stream, and this is the
    // event that explains a customer going quiet on their worklist.
    await writeTimelineEvents(tx, [
      {
        customerId: receipt.customerId,
        eventType: CRM_EVENT.payment,
        // The shared stream knows two apps. Accounts writes as `crm` because
        // that is the book this event belongs to — the telecaller's customer
        // timeline is where it has to be readable.
        sourceApp: "crm",
        sourceRecordId: receiptId,
        occurredAt: now,
        actorUserId: ctx.user.id,
        summary: `${money(Number(receipt.amount))} put on hold by accounts — ${reason.trim()}`,
      },
    ]);

    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId: ctx.user.id,
      // Which hat allowed it — see `audit_log.actor_role`.
      actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
      action: "payment.hold",
      entityType: "payment_receipt",
      entityId: receiptId,
      beforeState: { status: receipt.status } as never,
      afterState: {
        status: "held",
        reason: reason.trim(),
        amount: Number(receipt.amount),
      } as never,
    });
  });

  // Nothing about the money changed — a hold counts no more than a report did
  // — but the collections state has to be rebuilt, because the customer is now
  // held off the worklist and their row on it should go at once.
  await recomputeFollowUpState(receipt.customerId);

  return ok(
    { receiptId },
    `${rupees(Number(receipt.amount))} on hold — ${await customerName(receipt.customerId)} will not be chased until you decide`,
  );
}

async function customerName(customerId: string): Promise<string> {
  const [row] = await db
    .select({ name: customers.name })
    .from(customers)
    .where(eq(customers.id, customerId));
  return row?.name ?? "the customer";
}

/* ------------------------------------------------------- confirm and reject */

/**
 * How the money should be split when it is confirmed.
 *
 * Omitted means keep the allocation the receipt already carries, which is what
 * confirming has always meant. Supplied means accounts looked at it and
 * decided differently — the same three instructions the record form offers,
 * run through the same pure engine, so the preview in the drawer and the write
 * on the server cannot disagree about where the money went.
 */
export type ConfirmAllocation = {
  mode: AllocationMode;
  /** `auto` only — which end of the book to spread from. Defaults to oldest. */
  order?: "oldest" | "newest";
  selectedBillIds?: string[];
  custom?: Record<string, number>;
};

export async function confirmReceipt(
  receiptId: string,
  allocation?: ConfirmAllocation,
): Promise<Result<{ receiptId: string; cleared: boolean }>> {
  return confirmReceiptWith(receiptId, allocation, null);
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Thrown inside a transaction to roll it back and hand a refusal out. */
class Refused extends Error {
  constructor(public readonly result: Result<never>) {
    super(result.ok ? "refused" : result.error);
  }
}

/**
 * What accounts saw on the bank statement, written over what was taken down a
 * phone — inside the same transaction as the confirmation, so a confirmation
 * that is refused leaves the receipt exactly as it was.
 */
type BankCorrection = {
  patch: { reference?: string; receivedAt?: string; mode?: string };
  before: { status: string; reference: string | null; receivedAt: string };
};

async function confirmReceiptWith(
  receiptId: string,
  allocation: ConfirmAllocation | undefined,
  correction: BankCorrection | null,
): Promise<Result<{ receiptId: string; cleared: boolean }>> {
  const ctx = await requireCapability("payment.confirm");
  const config = await getConfig();

  const [receipt] = await db
    .select()
    .from(paymentReceipts)
    .where(eq(paymentReceipts.id, receiptId));
  if (!receipt) return err("That receipt no longer exists.", "not_found");
  // A held receipt is confirmable: holding is a pause in the middle of this
  // decision, not a different decision.
  if (receipt.status !== "reported" && receipt.status !== "held") {
    return err(
      receipt.status === "confirmed"
        ? "Somebody has already confirmed this one."
        : "That receipt was rejected. It cannot be confirmed without being recorded again.",
      "conflict",
    );
  }

  /*
   * Where accounts have RE-POINTED the money, the lines are rewritten before
   * anything is confirmed.
   *
   * This is also the way out of a dead end. The allocation was worked out when
   * the money was reported, and a bill it named may have been settled by
   * something else since; that used to refuse the confirmation outright and
   * leave rejecting-and-re-recording as the only path — which loses the
   * telecaller's claim, the date it was made and the reference, to fix a
   * problem that is only about which bill. Re-pointing it is the honest fix,
   * and it is still a person deciding rather than the code moving money on its
   * own.
   */
  if (allocation) {
    const redone = await reallocate(receipt, allocation, config);
    if (!redone.ok) return redone;
  } else {
    const stale = await staleLines(receiptId);
    if (stale.length) {
      return err(
        `${stale.join(", ")} ${stale.length === 1 ? "has" : "have"} been settled since this was reported. Change what it settles, or reject it and record the payment again.`,
        "conflict",
      );
    }
  }

  try {
    await db.transaction(async (tx) => {
      /*
       * TWO CONFIRMS AT ONCE CANNOT BOTH APPLY.
       *
       * The status check above and the stale check are reads, and two people (or
       * one double-click) could both pass them: the same receipt confirmed twice,
       * or two receipts against one bill each finding room that only one of them
       * has. So the bills this receipt names are locked, the room on them is
       * asked again from CONFIRMED lines as well as `paid_amount` (which is
       * rebuilt only after the commit), and the status only moves from an
       * undecided one.
       */
      // The receipt first, so a re-point cannot rewrite its lines between the
      // bill locks below and the status moving.
      await tx.execute(sql`select id from payment_receipts where id = ${receiptId} for update`);
      await tx.execute(sql`
        select b.id from bills b
         where b.id in (select p.bill_id from payments p where p.receipt_id = ${receiptId} and p.bill_id is not null)
         order by b.id
           for update`);
      const stale = await staleLinesIn(tx, receiptId);
      if (stale.length) {
        throw new Refused(
          err(
            `${stale.join(", ")} ${stale.length === 1 ? "has" : "have"} been settled since this was reported. Change what it settles, or reject it and record the payment again.`,
            "conflict",
          ),
        );
      }

      if (correction) {
        const p = correction.patch;
        if (p.reference !== undefined || p.receivedAt !== undefined || p.mode !== undefined) {
          await tx
            .update(paymentReceipts)
            .set({ ...p, updatedById: ctx.user.id, updatedAt: new Date() })
            .where(eq(paymentReceipts.id, receiptId));
          /* And on its lines: slow payers, cash flow, the late-payment figure and
             "payments confirmed" all read `payments.paid_at`, not the receipt. */
          await tx
            .update(payments)
            .set({
              ...(p.receivedAt !== undefined ? { paidAt: p.receivedAt } : {}),
              ...(p.mode !== undefined ? { mode: p.mode } : {}),
              ...(p.reference !== undefined ? { reference: p.reference } : {}),
              updatedById: ctx.user.id,
              updatedAt: new Date(),
            })
            .where(eq(payments.receiptId, receiptId));
        }
        await tx.insert(auditLog).values({
          id: id("aud"),
          actorId: ctx.user.id,
          // Which hat allowed it — see `audit_log.actor_role`.
          actorRole: ctx.authorisedBy,
          actorApp: ctx.authorisedIn,
          action: "payment.matchedToBankEntry",
          entityType: "payment_receipt",
          entityId: receiptId,
          beforeState: correction.before as never,
          // The second receipt that WAS NOT written is the fact worth recording:
          // without this line, the account shows one payment and nothing says a
          // person decided it was one payment rather than two.
          afterState: {
            reference: p.reference ?? correction.before.reference,
            receivedAt: p.receivedAt ?? correction.before.receivedAt,
            mode: p.mode ?? null,
            duplicateAvoided: true,
          } as never,
        });
      }

      const moved = await tx
        .update(paymentReceipts)
        .set({
          status: "confirmed",
          confirmedById: ctx.user.id,
          confirmedAt: new Date(),
          updatedById: ctx.user.id,
          updatedAt: new Date(),
        })
        .where(and(eq(paymentReceipts.id, receiptId), inArray(paymentReceipts.status, ["reported", "held"])))
        .returning({ id: paymentReceipts.id });
      if (!moved.length) throw new Refused(err("Somebody has already decided this one.", "conflict"));
      await tx.insert(auditLog).values({
        id: id("aud"),
        actorId: ctx.user.id,
        // Which hat allowed it — see `audit_log.actor_role`.
        actorRole: ctx.authorisedBy,
          actorApp: ctx.authorisedIn,
        action: "payment.confirm",
        entityType: "payment_receipt",
        entityId: receiptId,
        // The status it actually came from. `reported` was hardcoded here, which
        // would now record a hold of nine days as though nobody had touched it.
        beforeState: {
          status: receipt.status,
          holdReason: receipt.holdReason,
        } as never,
        afterState: {
          status: "confirmed",
          amount: receipt.amount,
          reallocated: Boolean(allocation),
        } as never,
      });
    });
  } catch (e) {
    if (e instanceof Refused) return e.result;
    throw e;
  }

  await applyToLedger(receipt.customerId);
  await closePaymentPromises(receipt.customerId, receiptId, ctx.user.id);

  const [customer] = await db
    .select({ outstanding: customers.outstanding, name: customers.name })
    .from(customers)
    .where(eq(customers.id, receipt.customerId));

  const cleared = Number(customer?.outstanding ?? 0) <= 0;
  return ok(
    { receiptId, cleared },
    cleared
      ? `${rupees(Number(receipt.amount))} confirmed — ${customer?.name} owes nothing`
      : `${rupees(Number(receipt.amount))} confirmed`,
  );
}

/* ------------------------------------------------------- correcting a claim */

export const receiptCorrectionSchema = z.object({
  /** Paise. */
  amount: z.number().int().positive().optional(),
  receivedAt: z.string().min(1).optional(),
  mode: z.string().min(1).optional(),
  /** Empty clears it. */
  reference: z.string().trim().optional(),
  /** Empty clears it. Required of a dated mode, refused of the others. */
  instrumentDate: z.string().trim().optional(),
  note: z.string().trim().optional(),
});

export type ReceiptCorrection = z.input<typeof receiptCorrectionSchema>;

/**
 * CORRECT A RECEIPT NOBODY HAS DECIDED YET — the amount, the dates, the mode,
 * the reference, the note.
 *
 * Before this, a mistyped amount on a reported payment had one way out:
 * reject it and record it again, which throws away the claim, the day it was
 * made and whatever the telecaller wrote down, to fix one figure. Rejecting
 * says "the money never arrived", which is not what happened.
 *
 * WHO. Accounts (`payment.confirm`) on a `reported` or `held` receipt; the
 * person who recorded it on their own, while it is still `reported` — once
 * Accounts have it on hold they are the ones looking at it. A CONFIRMED
 * receipt is never corrected: it has counted, and the honest path is to
 * reverse it from the statement and record the right one.
 *
 * WHAT MOVES. Nothing that counts: every money path keys on `confirmed`, so
 * correcting an undecided claim changes no balance. A new amount is spread
 * again over the SAME bills it named, through the same pure `allocate` the
 * record form runs, so the claim keeps pointing where the person said; what
 * no longer fits goes on account (or is refused, where the setting refuses
 * that). The reason is required and kept, with the before and after, in the
 * audit log.
 */
export async function correctReceipt(
  receiptId: string,
  raw: ReceiptCorrection,
  reason: string,
): Promise<Result<{ receiptId: string }>> {
  const parsed = receiptCorrectionSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return err(issue.message, "validation", [{ field: issue.path.join("."), message: issue.message }]);
  }
  const fix = parsed.data;
  const why = (reason ?? "").trim();
  if (why.length < 5) {
    return err("Say what was wrong — it is kept with the change.", "validation", [
      { field: "reason", message: "A few words on what was wrong." },
    ]);
  }

  const recorder = await requireCapability("payment.record").catch(() => null);
  const accounts = recorder ? await canFor(recorder.user, "payment.confirm") : false;
  const ctx = accounts ? await requireCapability("payment.confirm") : recorder;
  if (!ctx) return err("You cannot change payments.", "not_permitted");
  const config = await getConfig();

  const [receipt] = await db.select().from(paymentReceipts).where(eq(paymentReceipts.id, receiptId));
  if (!receipt) return err("That receipt no longer exists.", "not_found");
  if (receipt.status !== "reported" && receipt.status !== "held") {
    return err(
      receipt.status === "confirmed"
        ? "It has been confirmed, so it has counted. Reverse it from the customer's statement and record the right one."
        : "It has already been decided, so there is nothing left to correct.",
      "conflict",
    );
  }
  if (!accounts) {
    if (receipt.reportedById !== ctx.user.id) {
      return err("Only the person who recorded it, or Accounts, can correct it.", "not_permitted");
    }
    if (receipt.status !== "reported") {
      return err("Accounts have it on hold now — ask them to correct it.", "not_permitted");
    }
    const [customer] = await db.select().from(customers).where(eq(customers.id, receipt.customerId));
    if (!customer) return err("That customer no longer exists.", "not_found");
    await assertCustomerInScope(customer);
  }

  const next = {
    amount: fix.amount ?? Number(receipt.amount),
    receivedAt: fix.receivedAt ?? String(receipt.receivedAt),
    mode: fix.mode ?? receipt.mode,
    reference: fix.reference === undefined ? receipt.reference : fix.reference || null,
    instrumentDate:
      fix.instrumentDate === undefined
        ? (receipt.instrumentDate as string | null)
        : fix.instrumentDate || null,
    note: fix.note === undefined ? receipt.note : fix.note || null,
  };
  const before = {
    amount: Number(receipt.amount),
    receivedAt: String(receipt.receivedAt),
    mode: receipt.mode,
    reference: receipt.reference,
    instrumentDate: (receipt.instrumentDate as string | null) ?? null,
    note: receipt.note,
  };
  const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== before[k]);
  if (!changed.length) return ok({ receiptId }, "Nothing to change.");

  if (!config["payments.modes"].includes(next.mode)) {
    return err("That is not a payment mode we record.", "validation", [
      { field: "mode", message: "Pick one of the offered modes." },
    ]);
  }
  if (next.receivedAt > (await today())) {
    return err("Money cannot have arrived in the future.", "validation", [
      { field: "receivedAt", message: "Pick today or a day already past." },
    ]);
  }
  const dated = config["payments.datedModes"].includes(next.mode);
  if (dated && !next.instrumentDate) {
    return err(`A ${next.mode.toLowerCase()} needs the date written on it.`, "validation", [
      { field: "instrumentDate", message: "Enter the date on the instrument — it may be past or future." },
    ]);
  }
  if (!dated && next.instrumentDate) {
    /* Switching away from a cheque drops its date rather than refusing the switch. */
    next.instrumentDate = null;
  }

  /* A new amount is spread again over the bills it already named. */
  let lines: { billId: string | null; amount: number }[] | null = null;
  if (next.amount !== before.amount) {
    const own = await db
      .select({ billId: payments.billId })
      .from(payments)
      .where(eq(payments.receiptId, receiptId));
    const named = [...new Set(own.map((l) => l.billId).filter((b): b is string => Boolean(b)))];
    const open = await openBillsFor(receipt.customerId);
    /* Filled in the order the claim named them, each up to what it still owes —
       a smaller figure settles less rather than being refused for not
       settling everything, and what does not fit goes on account. */
    const custom: Record<string, number> = {};
    let left = next.amount;
    for (const billId of named) {
      const bill = open.find((o) => o.id === billId);
      if (!bill || left <= 0) continue;
      const take = Math.min(left, Math.max(0, bill.amount - bill.paid));
      if (take > 0) custom[billId] = take;
      left -= take;
    }
    const result = allocate(
      open.map((b) => ({ id: b.id, billNo: b.billNo, billDate: b.billDate, amount: b.amount, paid: b.paid })),
      {
        mode: "custom",
        amount: next.amount,
        selectedBillIds: [],
        custom,
        allowOnAccount: config["payments.allowOnAccountRemainder"],
      },
    );
    if (result.errors.length) {
      return err(result.errors[0], "validation", [{ field: "amount", message: result.errors.join(" ") }]);
    }
    lines = result.lines;
  }

  try {
    await db.transaction(async (tx) => {
      const moved = await tx
        .update(paymentReceipts)
        .set({
          amount: next.amount,
          receivedAt: next.receivedAt,
          mode: next.mode,
          reference: next.reference,
          instrumentDate: next.instrumentDate,
          note: next.note,
          updatedById: ctx.user.id,
          updatedAt: new Date(),
        })
        .where(and(eq(paymentReceipts.id, receiptId), inArray(paymentReceipts.status, ["reported", "held"])))
        .returning({ id: paymentReceipts.id });
      if (!moved.length) throw new Refused(err("Somebody has decided this one in the meantime.", "conflict"));

      if (lines) {
        await tx.delete(payments).where(eq(payments.receiptId, receiptId));
        for (const line of lines) {
          await tx.insert(payments).values({
            id: id("pay"),
            receiptId,
            billId: line.billId,
            customerId: receipt.customerId,
            amount: line.amount,
            paidAt: next.receivedAt,
            mode: next.mode,
            reference: next.reference,
            externalRef: `${receiptId}:corrected:${line.billId ?? "on-account"}`,
            recordedById: ctx.user.id,
            createdById: ctx.user.id,
            updatedById: ctx.user.id,
          });
        }
      } else {
        /* Slow payers, cash flow and the late-payment figure read the LINES' date and mode. */
        await tx
          .update(payments)
          .set({ paidAt: next.receivedAt, mode: next.mode, reference: next.reference, updatedById: ctx.user.id, updatedAt: new Date() })
          .where(eq(payments.receiptId, receiptId));
      }

      await tx.insert(auditLog).values({
        id: id("aud"),
        actorId: ctx.user.id,
        actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
        action: "payment.corrected",
        entityType: "payment_receipt",
        entityId: receiptId,
        beforeState: { ...before, status: receipt.status } as never,
        afterState: { ...next, changed, reason: why, ...(lines ? { lines } : {}) } as never,
      });
    });
  } catch (e) {
    if (e instanceof Refused) return e.result;
    throw e;
  }

  await applyToLedger(receipt.customerId);
  const words: Record<string, string> = {
    amount: "amount",
    receivedAt: "date",
    mode: "mode",
    reference: "reference",
    instrumentDate: "cheque date",
    note: "note",
  };
  return ok({ receiptId }, `Corrected: ${changed.map((k) => words[k]).join(", ")}.`);
}

export type MyReportedReceipt = {
  receiptId: string;
  amount: number;
  receivedAt: string;
  mode: string;
  reference: string | null;
  instrumentDate: string | null;
  note: string | null;
  reportedAt: string;
};

/**
 * The claims THIS person recorded for one customer that Accounts have not
 * looked at yet — the ones `correctReceipt` lets them fix themselves. Held
 * ones are left out on purpose: once Accounts hold it they are the ones
 * looking. The caller has already been through the customer's scope.
 */
export async function myReportedReceipts(
  customerId: string,
  userId: string,
): Promise<{ receipts: MyReportedReceipt[]; correct: { modes: string[]; datedModes: string[]; today: string } }> {
  const [rows, config, day] = await Promise.all([
    db
      .select()
      .from(paymentReceipts)
      .where(
        and(
          eq(paymentReceipts.customerId, customerId),
          eq(paymentReceipts.reportedById, userId),
          eq(paymentReceipts.status, "reported"),
        ),
      )
      .orderBy(desc(paymentReceipts.createdAt)),
    getConfig(),
    today(),
  ]);
  return {
    receipts: rows.map((r) => ({
      receiptId: r.id,
      amount: Number(r.amount),
      receivedAt: String(r.receivedAt),
      mode: r.mode,
      reference: r.reference,
      instrumentDate: (r.instrumentDate as string | null) ?? null,
      note: r.note,
      reportedAt: r.createdAt.toISOString(),
    })),
    correct: { modes: config["payments.modes"], datedModes: config["payments.datedModes"], today: day },
  };
}

/* ------------------------------------------------ correcting counted money */

export type ReceiptForEdit = {
  receiptId: string;
  customerName: string;
  amount: number;
  status: "reported" | "held" | "confirmed" | "rejected" | "reversed";
  receivedAt: string;
  reportedAt: string;
  mode: string;
  reference: string | null;
  instrumentDate: string | null;
  note: string | null;
  /** How much of it is not against any bill, paise. */
  onAccount: number;
  correct: { modes: string[]; datedModes: string[]; today: string };
};

/**
 * What the Edit payment dialog opens with, wherever a payment is listed —
 * Payment history, the customer statement. Accounts (`payment.confirm`) may
 * open any; the person who recorded a still-`reported` one may open theirs.
 */
export async function receiptForEdit(receiptId: string): Promise<Result<ReceiptForEdit>> {
  const ctx = await requireCapability("payment.record");
  const accounts = await canFor(ctx.user, "payment.confirm");
  const [r] = await db
    .select({ receipt: paymentReceipts, customerName: customers.name })
    .from(paymentReceipts)
    .innerJoin(customers, eq(customers.id, paymentReceipts.customerId))
    .where(eq(paymentReceipts.id, receiptId));
  if (!r) return err("That payment no longer exists.", "not_found");
  if (!accounts && !(r.receipt.reportedById === ctx.user.id && r.receipt.status === "reported")) {
    return err("Only Accounts, or the person who recorded it while it waits, can edit this payment.", "not_permitted");
  }
  const [loose] = await db.select({ paise: sql<string>`coalesce(sum(${payments.amount}), 0)` }).from(payments).where(and(eq(payments.receiptId, receiptId), isNull(payments.billId)));
  const config = await getConfig();
  return ok({
    receiptId,
    customerName: r.customerName,
    amount: Number(r.receipt.amount),
    status: r.receipt.status,
    receivedAt: String(r.receipt.receivedAt),
    reportedAt: r.receipt.createdAt.toISOString(),
    mode: r.receipt.mode,
    reference: r.receipt.reference,
    instrumentDate: (r.receipt.instrumentDate as string | null) ?? null,
    onAccount: Number(loose?.paise ?? 0),
    note: r.receipt.note,
    correct: { modes: config["payments.modes"], datedModes: config["payments.datedModes"], today: await today() },
  });
}

/**
 * EDIT A PAYMENT THAT HAS ALREADY COUNTED — what Accounts record themselves.
 *
 * Accounts' own entries are confirmed the moment they are saved, so the
 * claim-only `correctReceipt` never reached them: a mistyped figure on money
 * Accounts entered had no Edit anywhere, only Reverse on the customer
 * statement and record it again by hand. This is that pair done as ONE act:
 * the original is marked `reversed` with the reason, a corrected confirmed
 * receipt is written against the SAME bills (filled in order, each up to what
 * it would owe without the original, the rest on account), and the ledger is
 * rebuilt. The statement shows both — the figure that was there and the one
 * that replaced it — and the audit links them.
 *
 * Refused: a credit note's receipt (cancel it on Credit notes), and a payment
 * matched to a bank statement line (undo the match first — the match names
 * this receipt and its amount).
 */
export async function amendConfirmedReceipt(
  receiptId: string,
  raw: ReceiptCorrection,
  reason: string,
): Promise<Result<{ receiptId: string }>> {
  const parsed = receiptCorrectionSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return err(issue.message, "validation", [{ field: issue.path.join("."), message: issue.message }]);
  }
  const fix = parsed.data;
  const why = (reason ?? "").trim();
  if (why.length < 5) {
    return err("Say what was wrong — it is kept with the change.", "validation", [
      { field: "reason", message: "A few words on what was wrong." },
    ]);
  }
  const ctx = await requireCapability("payment.confirm");
  const config = await getConfig();

  const [receipt] = await db.select().from(paymentReceipts).where(eq(paymentReceipts.id, receiptId));
  if (!receipt) return err("That payment no longer exists.", "not_found");
  if (receipt.status !== "confirmed") {
    return err(
      receipt.status === "reported" || receipt.status === "held"
        ? "It has not counted yet — use Correct on it instead."
        : "It no longer counts, so there is nothing to edit.",
      "conflict",
    );
  }
  if (receipt.idempotencyKey.startsWith("creditnote:")) {
    return err("This is a credit note. Cancel it on Credit notes and issue the right one.", "rule_violation");
  }
  const [matched] = (await db.execute(sql`
    select 1 as one from erp_bank_matches where receipt_id = ${receiptId} and voided_at is null limit 1`)) as unknown as { one: number }[];
  if (matched) {
    return err("It is matched to a bank statement line. Undo the match on Bank statement management first.", "rule_violation");
  }

  const next = {
    amount: fix.amount ?? Number(receipt.amount),
    receivedAt: fix.receivedAt ?? String(receipt.receivedAt),
    mode: fix.mode ?? receipt.mode,
    reference: fix.reference === undefined ? receipt.reference : fix.reference || null,
    instrumentDate: fix.instrumentDate === undefined ? ((receipt.instrumentDate as string | null) ?? null) : fix.instrumentDate || null,
    note: fix.note === undefined ? receipt.note : fix.note || null,
  };
  const before = {
    amount: Number(receipt.amount),
    receivedAt: String(receipt.receivedAt),
    mode: receipt.mode,
    reference: receipt.reference,
    instrumentDate: (receipt.instrumentDate as string | null) ?? null,
    note: receipt.note,
  };
  const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== before[k]);
  if (!changed.length) return ok({ receiptId }, "Nothing to change.");

  if (!config["payments.modes"].includes(next.mode)) {
    return err("That is not a payment mode we record.", "validation", [{ field: "mode", message: "Pick one of the offered modes." }]);
  }
  if (next.receivedAt > (await today())) {
    return err("Money cannot have arrived in the future.", "validation", [{ field: "receivedAt", message: "Pick today or a day already past." }]);
  }
  const dated = config["payments.datedModes"].includes(next.mode);
  if (dated && !next.instrumentDate) {
    return err(`A ${next.mode.toLowerCase()} needs the date written on it.`, "validation", [
      { field: "instrumentDate", message: "Enter the date on the instrument — it may be past or future." },
    ]);
  }
  if (!dated) next.instrumentDate = null;

  /* The same bills, in the order it named them, each up to what it would owe
     with the original's money taken off it again. */
  const own = await db.select({ billId: payments.billId, amount: payments.amount }).from(payments).where(eq(payments.receiptId, receiptId));
  const named = [...new Set(own.map((l) => l.billId).filter((b): b is string => Boolean(b)))];
  const ownOn = new Map<string, number>();
  for (const l of own) if (l.billId) ownOn.set(l.billId, (ownOn.get(l.billId) ?? 0) + Number(l.amount));
  const billRows = named.length
    ? await db.select({ id: bills.id, amount: bills.amount, paid: bills.paidAmount }).from(bills).where(inArray(bills.id, named))
    : [];
  const lines: { billId: string | null; amount: number }[] = [];
  let left = next.amount;
  for (const billId of named) {
    const b = billRows.find((x) => x.id === billId);
    if (!b || left <= 0) continue;
    const room = Math.max(0, Number(b.amount) - (Number(b.paid) - (ownOn.get(billId) ?? 0)));
    const take = Math.min(left, room);
    if (take > 0) lines.push({ billId, amount: take });
    left -= take;
  }
  if (left > 0) {
    if (!config["payments.allowOnAccountRemainder"]) {
      return err("The new amount is more than the bills it named still owe, and money on account is switched off.", "validation", [
        { field: "amount", message: "More than those bills owe." },
      ]);
    }
    lines.push({ billId: null, amount: left });
  }

  const newId = id("rcp");
  const now = new Date();
  try {
    await db.transaction(async (tx) => {
      const moved = await tx
        .update(paymentReceipts)
        .set({ status: "reversed", rejectReason: `Corrected: ${why}`, updatedById: ctx.user.id, updatedAt: now })
        .where(and(eq(paymentReceipts.id, receiptId), eq(paymentReceipts.status, "confirmed")))
        .returning({ id: paymentReceipts.id });
      if (!moved.length) throw new Refused(err("Somebody changed this payment in the meantime.", "conflict"));

      await tx.insert(paymentReceipts).values({
        id: newId,
        customerId: receipt.customerId,
        amount: next.amount,
        receivedAt: next.receivedAt,
        mode: next.mode,
        reference: next.reference,
        instrumentDate: next.instrumentDate,
        note: next.note,
        status: "confirmed",
        source: receipt.source,
        reportedById: receipt.reportedById,
        confirmedById: ctx.user.id,
        confirmedAt: now,
        idempotencyKey: `amend:${receiptId}`,
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      });
      for (const line of lines) {
        await tx.insert(payments).values({
          id: id("pay"),
          receiptId: newId,
          billId: line.billId,
          customerId: receipt.customerId,
          amount: line.amount,
          paidAt: next.receivedAt,
          mode: next.mode,
          reference: next.reference,
          externalRef: `amend:${newId}:${line.billId ?? "on-account"}`,
          recordedById: ctx.user.id,
          createdById: ctx.user.id,
          updatedById: ctx.user.id,
        });
      }
      await writeTimelineEvents(tx, [
        {
          customerId: receipt.customerId,
          eventType: CRM_EVENT.payment,
          sourceApp: "crm",
          sourceRecordId: newId,
          occurredAt: now,
          actorUserId: ctx.user.id,
          summary: `${money(before.amount)} payment corrected to ${money(next.amount)} by ${next.mode.toLowerCase()} — ${why}`,
        },
      ]);
      await tx.insert(auditLog).values({
        id: id("aud"),
        actorId: ctx.user.id,
        actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
        action: "payment.amended",
        entityType: "payment_receipt",
        entityId: newId,
        beforeState: { ...before, receiptId } as never,
        afterState: { ...next, receiptId: newId, replaces: receiptId, changed, reason: why, lines } as never,
      });
    });
  } catch (e) {
    if (e instanceof Refused) return e.result;
    throw e;
  }

  await applyToLedger(receipt.customerId);
  const words: Record<string, string> = { amount: "amount", receivedAt: "date", mode: "mode", reference: "reference", instrumentDate: "cheque date", note: "note" };
  return ok({ receiptId: newId }, `Corrected: ${changed.map((k) => words[k]).join(", ")}. The old entry shows as reversed on the statement.`);
}

export async function rejectReceipt(
  receiptId: string,
  reason: string,
): Promise<Result<{ receiptId: string }>> {
  const ctx = await requireCapability("payment.confirm");

  if (!reason.trim()) {
    // The telecaller has to ring the customer back and say something. "Rejected"
    // on its own gives them nothing to say.
    return err("Say why the payment is being rejected.", "validation", [
      { field: "reason", message: "A reason is required." },
    ]);
  }

  const [receipt] = await db
    .select()
    .from(paymentReceipts)
    .where(eq(paymentReceipts.id, receiptId));
  if (!receipt) return err("That receipt no longer exists.", "not_found");
  if (receipt.status === "rejected") {
    return ok({ receiptId }, "Already rejected");
  }
  /*
   * ONLY MONEY NOBODY HAS CONFIRMED CAN BE REJECTED. Rejecting says "this
   * never arrived", on the statement the customer reads; money that was
   * confirmed did arrive, and taking it back is a reversal — which has its own
   * word, its own impact check, and gives a credit note back to its complaint.
   */
  if (receipt.status === "confirmed" || receipt.status === "reversed") {
    return err(
      receipt.status === "confirmed"
        ? "That payment has already been confirmed. Reverse it instead if the money did not stay."
        : "That payment has already been reversed — it no longer counts.",
      "conflict",
    );
  }

  const rejected = await db.transaction(async (tx) => {
    const moved = await tx
      .update(paymentReceipts)
      .set({
        status: "rejected",
        rejectReason: reason.trim(),
        updatedById: ctx.user.id,
        updatedAt: new Date(),
      })
      .where(and(eq(paymentReceipts.id, receiptId), inArray(paymentReceipts.status, ["reported", "held"])))
      .returning({ id: paymentReceipts.id });
    if (!moved.length) return false;
    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId: ctx.user.id,
      // Which hat allowed it — see `audit_log.actor_role`.
      actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
      action: "payment.reject",
      entityType: "payment_receipt",
      entityId: receiptId,
      beforeState: { status: receipt.status } as never,
      // The amount is recorded here, not left to be joined back later: the log
      // has to say what was rejected, and a receipt somebody later re-records
      // under a new id would leave this row describing nothing.
      afterState: {
        status: "rejected",
        reason: reason.trim(),
        amount: Number(receipt.amount),
      } as never,
    });
    return true;
  });
  // Somebody else decided it between the read and the write.
  if (!rejected) return err("Somebody has already decided this one.", "conflict");

  // Nothing confirmed moves, but the collections state is rebuilt by the same
  // pass: the customer is back on the worklist once the claim is gone.
  await applyToLedger(receipt.customerId);

  return ok({ receiptId }, `${rupees(Number(receipt.amount))} rejected`);
}

/**
 * Taking back money that counted.
 *
 * A cheque clears and then bounces. The same transfer is entered twice. A
 * receipt is applied to the wrong customer and both accounts are wrong until
 * somebody says so. All of these are ordinary, and until now the only way to
 * express any of them was `rejected` — which is a different fact and says so
 * on the statement: "never arrived". A customer who paid, and whose payment
 * later failed, must not be told on the one document they might dispute that
 * their money was never seen.
 *
 * So it is its own status. Nothing else had to be taught about it: every money
 * path in the app keys on `confirmed`, so a receipt that stops being confirmed
 * stops counting everywhere at once — `paid_amount`, outstanding, the aging
 * strip, the collections worklist, the slow-payer flag.
 *
 * WHAT IT DOES NOT DO IS DELETE. The row keeps its amount, its reference and
 * its date, gains a reason, and stays on the customer's statement. A payment
 * that arrived and was taken back is a fact about the account — dropping it
 * leaves the next person wondering why the balance moved twice.
 *
 * ONLY A CONFIRMED RECEIPT CAN BE REVERSED. A reported one has not counted
 * yet, so there is nothing to take back and `rejectReceipt` is the honest
 * answer; being strict here is what keeps the two words meaning different
 * things a year from now.
 */
export async function reverseReceipt(
  receiptId: string,
  reason: string,
): Promise<Result<{ receiptId: string }>> {
  // The same capability as confirming, and for the same reason: accounts hold
  // the bank statement, and taking money back off an account is the same kind
  // of decision as putting it on.
  const ctx = await requireCapability("payment.confirm");

  if (!reason.trim()) {
    // Somebody has to ring the customer and say something, and "reversed" on
    // its own gives them nothing to say. It also lands on the statement.
    return err("Say why the payment is being reversed.", "validation", [
      { field: "reason", message: "A reason is required." },
    ]);
  }

  const [receipt] = await db
    .select()
    .from(paymentReceipts)
    .where(eq(paymentReceipts.id, receiptId));
  if (!receipt) return err("That receipt no longer exists.", "not_found");

  if (receipt.status === "reversed") return ok({ receiptId }, "Already reversed");
  if (receipt.status === "rejected") {
    return err("That payment was already rejected — it never counted.", "validation");
  }
  if (receipt.status !== "confirmed") {
    return err(
      "Only a confirmed payment can be reversed. Reject it instead — it has not counted yet.",
      "validation",
    );
  }
  /* A bank line matched to this receipt counts the match whatever the
     receipt's status, so reversing it left the line "matched" with nothing
     counting the money — it never came back to the to-do list. The same rule
     amend already keeps: undo the match first, then reverse. */
  const [matched] = (await db.execute(sql`
    select 1 as one from erp_bank_matches where receipt_id = ${receiptId} and voided_at is null limit 1`)) as unknown as { one: number }[];
  if (matched) {
    return err("It is matched to a bank statement line. Undo the match on Bank statement management first.", "rule_violation");
  }

  let raced = false;
  await db.transaction(async (tx) => {
    const flipped = await tx
      .update(paymentReceipts)
      .set({
        status: "reversed",
        // The same column rejection uses: one place a receipt says why it is
        // not money, whichever way it stopped being money.
        rejectReason: reason.trim(),
        updatedById: ctx.user.id,
        updatedAt: new Date(),
      })
      // Still confirmed: a second click, or an amend landing first, finds
      // nothing to reverse rather than writing a second audit row.
      .where(and(eq(paymentReceipts.id, receiptId), eq(paymentReceipts.status, "confirmed")))
      .returning({ id: paymentReceipts.id });
    if (flipped.length === 0) {
      raced = true;
      return;
    }

    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId: ctx.user.id,
      // Which hat allowed it — see `audit_log.actor_role`.
      actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
      action: "payment.reverse",
      entityType: "payment_receipt",
      entityId: receiptId,
      beforeState: { status: receipt.status } as never,
      // The amount is written here rather than joined back later, exactly as
      // rejection does: the log has to say what was taken back on its own.
      afterState: {
        status: "reversed",
        reason: reason.trim(),
        amount: Number(receipt.amount),
      } as never,
    });

    /* A credit note's receipt reversed on the statement IS the credit note
       cancelled — the complaint must not go on saying "issued" over money
       that no longer counts. `cancelCreditNote` is the same act from the
       Credit notes screen. */
    if (receipt.idempotencyKey.startsWith("creditnote:")) {
      await tx
        .update(complaints)
        .set({ cnStatus: "cancelled", updatedById: ctx.user.id, updatedAt: new Date() })
        .where(
          and(
            eq(complaints.id, receipt.idempotencyKey.slice("creditnote:".length)),
            eq(complaints.cnStatus, "issued"),
          ),
        );
    }
  });

  if (raced) return err("That payment changed a moment ago. Refresh and look again.", "conflict");

  // Giving the money back to the bills it settled is a rebuild, never a
  // subtraction — which is what makes confirming, reversing and re-recording
  // all land on the same answer.
  await applyToLedger(receipt.customerId);

  return ok({ receiptId }, `${rupees(Number(receipt.amount))} reversed`);
}

/**
 * Rewrite where a not-yet-confirmed receipt's money goes.
 *
 * Runs the SAME pure engine the record form runs, against what is open right
 * now, so the preview accounts read in the drawer is the arithmetic that gets
 * written. Only the lines of this receipt are replaced — the receipt's amount,
 * date, reference and who reported it are untouched, because none of those are
 * accounts' to change from a review screen.
 *
 * `paid + reported` is what a bill offers, minus THIS receipt's own claim on
 * it: without that subtraction a receipt re-pointed at the bill it already
 * names would find its own money in the way and refuse to fit.
 */
async function reallocate(
  receipt: { id: string; customerId: string; amount: number; receivedAt: string; mode: string; reference: string | null },
  allocation: ConfirmAllocation,
  config: Awaited<ReturnType<typeof getConfig>>,
): Promise<Result<void>> {
  const ctx = await requireCapability("payment.confirm");
  const open = await openBillsFor(receipt.customerId);

  const ownLines = await db
    .select({ billId: payments.billId, amount: payments.amount })
    .from(payments)
    .where(eq(payments.receiptId, receipt.id));
  const own = new Map<string, number>();
  for (const l of ownLines) {
    if (l.billId) own.set(l.billId, (own.get(l.billId) ?? 0) + Number(l.amount));
  }

  // The whole unconfirmed balance, exactly as `recordReceipt` offers it — the
  // claim other undecided receipts have on a bill is shown, never subtracted.
  const allocatable: AllocatableBill[] = open.map((b) => ({
    id: b.id,
    billNo: b.billNo,
    billDate: b.billDate,
    amount: b.amount,
    paid: b.paid,
  }));

  const result = allocate(allocatable, {
    mode: allocation.mode,
    order: allocation.order,
    amount: Number(receipt.amount),
    selectedBillIds: allocation.selectedBillIds ?? [],
    custom: allocation.custom ?? {},
    allowOnAccount: config["payments.allowOnAccountRemainder"],
  });
  if (result.errors.length) {
    return err(result.errors[0], "validation", [
      { field: "allocation", message: result.errors.join(" ") },
    ]);
  }

  const moved = await db.transaction(async (tx) => {
    /* Only while it is still undecided. A re-point landing just after another
       accounts user confirmed the receipt used to rewrite the lines of money
       that already counted — past the confirm's bill locks, so a bill could
       read paid twice. The confirm takes this same row lock first. */
    const [still] = (await tx.execute(sql`
      select status from payment_receipts where id = ${receipt.id} for update`)) as unknown as { status: string }[];
    if (!still || (still.status !== "reported" && still.status !== "held")) return false;

    await tx.delete(payments).where(eq(payments.receiptId, receipt.id));
    for (const line of result.lines) {
      await tx.insert(payments).values({
        id: id("pay"),
        receiptId: receipt.id,
        billId: line.billId,
        customerId: receipt.customerId,
        amount: line.amount,
        paidAt: receipt.receivedAt,
        mode: receipt.mode,
        reference: receipt.reference,
        // Keyed on the receipt and the bill, so re-pointing twice cannot leave
        // two lines claiming the same money against the same bill.
        externalRef: `${receipt.id}:realloc:${line.billId ?? "on-account"}`,
        recordedById: ctx.user.id,
        createdById: ctx.user.id,
        updatedById: ctx.user.id,
      });
    }

    await tx.insert(auditLog).values({
      id: id("aud"),
      actorId: ctx.user.id,
      // Which hat allowed it — see `audit_log.actor_role`.
      actorRole: ctx.authorisedBy,
        actorApp: ctx.authorisedIn,
      action: "payment.reallocate",
      entityType: "payment_receipt",
      entityId: receipt.id,
      beforeState: { lines: ownLines } as never,
      afterState: { mode: allocation.mode, lines: result.lines } as never,
    });
    return true;
  });
  if (!moved) return err("Somebody has already decided this one. Refresh and look again.", "conflict");

  return okVoid();
}

/**
 * The same question as `staleLines`, asked inside the confirming transaction
 * once the bills are locked, and asked of CONFIRMED lines as well as of
 * `paid_amount`: a confirmation that committed a moment ago has not rebuilt
 * that cache yet, and reading it alone would let a second one through.
 */
async function staleLinesIn(tx: Tx, receiptId: string): Promise<string[]> {
  const rows = (await tx.execute(sql`
    select b.bill_no as "billNo", p.amount::bigint as amount,
           (b.amount - greatest(b.paid_amount, coalesce((
              select sum(o.amount) from payments o
                join payment_receipts r on r.id = o.receipt_id
               where o.bill_id = b.id and r.status = 'confirmed' and o.receipt_id <> ${receiptId}
           ), 0)))::bigint as balance
      from payments p
      join bills b on b.id = p.bill_id
     where p.receipt_id = ${receiptId}`)) as unknown as { billNo: string; amount: string | number; balance: string | number }[];
  /* db.execute hands bigints back as text. */
  return rows.filter((r) => Number(r.amount) > Number(r.balance)).map((r) => r.billNo);
}

/** Bills a pending receipt names that no longer have room for its line. */
async function staleLines(receiptId: string): Promise<string[]> {
  const rows = await db
    .select({
      billNo: bills.billNo,
      amount: payments.amount,
      balance: sql<number>`(bills.amount - bills.paid_amount)::bigint`,
    })
    .from(payments)
    .innerJoin(bills, eq(bills.id, payments.billId))
    .where(eq(payments.receiptId, receiptId));

  return rows
    .filter((r) => Number(r.amount) > Number(r.balance))
    .map((r) => r.billNo);
}

/* --------------------------------------------------------- reported quiet */

export type ReportedQuiet = {
  customerId: string;
  amount: number;
  reportedOn: string;
  /** True where ANY of this customer's undecided money is on hold. */
  held: boolean;
  /** The reason on the oldest hold, for the sentence the telecaller reads. */
  holdReason: string | null;
  /** The latest date on an undecided cheque, where any of them carries one. */
  postDatedTo: string | null;
};

/**
 * Customers with money reported against them and not yet decided on. The
 * collections cadence reads this to leave them alone — chasing somebody who
 * paid this morning is the fastest way to lose them.
 *
 * Two kinds of quiet come out of one query, and which it is matters. A bare
 * report is an unanswered claim, and its quiet EXPIRES so that nobody can
 * silence their own account by making one. A hold is somebody in accounts
 * deciding to look for the money, and its quiet does not expire — see
 * `reportedQuiet` in the follow-up engine, which is the one place that
 * difference is applied.
 *
 * A customer with both is treated as held. The strongest reason to leave
 * somebody alone is the one that should win, and a hold is a person saying so.
 */
/*
 * MEMOIZED PER REQUEST, like `getPaymentFollowUpPlan` beside it.
 *
 * This is one grouped aggregate over every undecided receipt in the book, and
 * it answers a question about the WHOLE book however few customers the caller
 * cares about. `paymentCadenceFor` then reads a single key out of it — and the
 * reminders list calls that once per pending reminder, so a screen with forty
 * of them scanned `payment_receipts` forty times to read forty rows out of one
 * map. The collections worklist asks for the same map again in the same
 * request.
 *
 * Nothing about the answer can change inside a request: a receipt confirmed
 * mid-render is not a thing that happens, and every write path recomputes
 * after it commits rather than reading this.
 */
export const reportedQuietByCustomer = cache(async function reportedQuietByCustomer(): Promise<
  Map<string, ReportedQuiet>
> {
  const rows = await db
    .select({
      customerId: paymentReceipts.customerId,
      amount: sql<number>`sum(payment_receipts.amount)::bigint`,
      reportedOn: sql<string>`max((payment_receipts.created_at at time zone 'Asia/Kolkata')::date)`,
      held: sql<boolean>`bool_or(payment_receipts.status = 'held')`,
      // The oldest hold's reason: the one that has been keeping them quiet
      // longest is the one worth naming.
      holdReason: sql<string | null>`(
        array_agg(payment_receipts.hold_reason order by payment_receipts.held_at asc nulls last)
        filter (where payment_receipts.status = 'held')
      )[1]`,
      // The LATEST of them. Two cheques dated a fortnight apart mean the
      // customer is not finished paying until the second one can be banked,
      // and taking the earlier would put them back on the list in between.
      postDatedTo: sql<string | null>`max(payment_receipts.instrument_date)`,
    })
    .from(paymentReceipts)
    .where(inArray(paymentReceipts.status, ["reported", "held"]))
    .groupBy(paymentReceipts.customerId);

  return new Map(
    rows.map((r) => [
      r.customerId,
      {
        customerId: r.customerId,
        amount: Number(r.amount ?? 0),
        reportedOn: r.reportedOn,
        held: Boolean(r.held),
        holdReason: r.holdReason ?? null,
        postDatedTo: r.postDatedTo ?? null,
      },
    ]),
  );
});

/**
 * The latest day each customer paid us anything, for the cooling quiet a
 * payment buys (`payments.paidCoolingDays`).
 *
 * Reported, held and confirmed all count — a customer who paid today has paid
 * today whether or not accounts have found it yet, and a reported payment's
 * own quiet ends the moment it is confirmed, which is exactly when this one
 * has to carry on. Rejected and reversed money never arrived as far as anybody
 * can stand behind. A credit note or an adjustment is not the customer paying,
 * so it buys nothing. A received date in the future is a typo, not a payment.
 *
 * Only the recent past is read: nothing older than the longest cooling the
 * setting allows can hold anybody back. Memoized per request for the same
 * reason `reportedQuietByCustomer` is.
 */
export const lastPaidOnByCustomer = cache(async function lastPaidOnByCustomer(
  day: BusinessDate,
): Promise<Map<string, string>> {
  const rows = await db.execute<{ customer_id: string; paid_on: string }>(sql`
    select r.customer_id, max(r.received_at)::text as paid_on
      from payment_receipts r
     where r.status in ('reported', 'held', 'confirmed')
       and r.received_at <= ${day}::date
       and r.received_at >= ${day}::date - 31
       and coalesce(r.idempotency_key, '') not like 'creditnote:%'
       and r.mode not in ('Credit note', 'Adjustment')
     group by r.customer_id
  `);
  return new Map(rows.map((r) => [r.customer_id, r.paid_on]));
});

/* ------------------------------------------- money we already know about */

/**
 * Undecided receipts on this customer, for the matcher.
 *
 * Only `reported` and `held`. Confirmed money is already in the ledger and
 * offering it as a match would invite somebody to confirm it twice; rejected
 * and reversed money is a decision already taken, and re-opening it from a
 * data-entry screen is not what that screen is for.
 */
export async function matchCandidatesFor(
  customerId: string,
): Promise<MatchCandidate[]> {
  const rows = await db
    .select({
      receipt: paymentReceipts,
      reportedByName: sql<string | null>`(
        select u.name from users u where u.id = payment_receipts.reported_by_id
      )`,
      reportedOn: sql<string>`(payment_receipts.created_at at time zone 'Asia/Kolkata')::date`,
    })
    .from(paymentReceipts)
    .where(
      and(
        eq(paymentReceipts.customerId, customerId),
        inArray(paymentReceipts.status, ["reported", "held"]),
      ),
    )
    .orderBy(asc(paymentReceipts.createdAt));

  return rows.map(({ receipt: r, ...rest }) => ({
    receiptId: r.id,
    amount: Number(r.amount),
    receivedAt: r.receivedAt,
    mode: r.mode,
    reference: r.reference,
    status: r.status === "held" ? ("held" as const) : ("reported" as const),
    reportedByName: rest.reportedByName ?? null,
    reportedOn: rest.reportedOn,
    note: r.holdReason ?? r.note,
  }));
}

export type ReceiptMatchView = ReceiptMatch & {
  /** Whether recording a NEW receipt alongside this should take a deliberate act. */
  blocking: boolean;
};

/**
 * What accounts should be shown before they record a payment from the bank
 * statement: money somebody has already written down that looks like this
 * money.
 *
 * The telecaller hears about a payment on the phone days before the transfer
 * appears on a statement. Both records are honest and both describe one
 * payment; entered separately, the customer is credited twice and somebody
 * untangles it months later against a customer who is certain they paid once.
 */
export async function matchesForEntry(
  customerId: string,
  entry: MatchEntry,
): Promise<ReceiptMatchView[]> {
  await requireCapability("payment.record");
  const config = await getConfig();

  const matches = matchReceipts(await matchCandidatesFor(customerId), entry, {
    matchWindowDays: config["payments.matchWindowDays"],
    matchTolerancePercent: config["payments.matchTolerancePercent"],
  });

  return matches.map((m) => ({ ...m, blocking: blocksSilentDuplicate(m) }));
}

/**
 * The bank entry IS the money somebody already reported.
 *
 * Confirms the receipt that already exists rather than writing a second one —
 * which is the entire point, because two rows for one payment is the failure
 * this is here to prevent. What accounts know that the telecaller did not is
 * written onto it on the way past: the reference off the statement, the day it
 * actually landed, and where the money should go.
 *
 * The typed confirmation is checked HERE and not only in the dialog. Merging
 * two records of money is not a thing to do on a stray click, and a check that
 * lives only in the interface is not a check.
 */
export async function confirmAsMatch(input: {
  receiptId: string;
  /** Paise, as the accounts user typed it back. Must equal the receipt. */
  confirmAmount: number;
  /** From the bank statement, where the reported receipt had none. */
  reference?: string;
  receivedAt?: string;
  mode?: string;
  allocation?: ConfirmAllocation;
}): Promise<Result<{ receiptId: string; cleared: boolean }>> {
  await requireCapability("payment.confirm");

  const [receipt] = await db
    .select()
    .from(paymentReceipts)
    .where(eq(paymentReceipts.id, input.receiptId));
  if (!receipt) return err("That receipt no longer exists.", "not_found");
  if (receipt.status !== "reported" && receipt.status !== "held") {
    return err(
      receipt.status === "confirmed"
        ? "Somebody has already confirmed that one — this money is in the ledger."
        : "That receipt has already been decided.",
      "conflict",
    );
  }

  if (input.confirmAmount !== Number(receipt.amount)) {
    return err(
      `That is not the amount on the payment being confirmed. Type ${rupees(Number(receipt.amount))} to confirm it.`,
      "validation",
      [{ field: "confirmAmount", message: "The amount does not match." }],
    );
  }

  /*
   * What accounts saw is written over what was taken down a phone.
   *
   * Only where they actually supplied it: a blank reference on the form must
   * not wipe one the telecaller managed to get. The AMOUNT is deliberately not
   * touched — a different amount is a different payment, and this path exists
   * only for the case where the two are the same money.
   *
   * Held to the rules `recordReceipt` holds a new receipt to — a listed mode,
   * a day that has happened — and written INSIDE the confirmation, onto the
   * receipt and its lines together, so a confirmation that is refused leaves
   * nothing edited behind it.
   */
  const patch: BankCorrection["patch"] = {};
  if (input.reference?.trim()) patch.reference = input.reference.trim();
  if (input.receivedAt) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.receivedAt)) {
      return err("Enter the date the money arrived.", "validation", [
        { field: "receivedAt", message: "Pick the date on the bank statement." },
      ]);
    }
    if (input.receivedAt > (await today())) {
      return err("Money cannot have arrived in the future.", "validation", [
        { field: "receivedAt", message: "Pick today or a day already past." },
      ]);
    }
    patch.receivedAt = input.receivedAt;
  }
  if (input.mode) {
    if (!(await getConfig())["payments.modes"].includes(input.mode)) {
      return err("That is not a payment mode we record.", "validation", [
        { field: "mode", message: "Pick one of the offered modes." },
      ]);
    }
    patch.mode = input.mode;
  }

  return confirmReceiptWith(input.receiptId, input.allocation, {
    patch,
    before: {
      status: receipt.status,
      reference: receipt.reference,
      receivedAt: receipt.receivedAt,
    },
  });
}

/* ------------------------------------------------------------------ search */

export type PaymentSearchHit = {
  customerId: string;
  customerName: string;
  /** Why this customer matched, shown under the name. */
  matchedOn: string;
  outstanding: number;
  openBills: number;
};

/**
 * One box over every way a payment names its customer: the customer, a bill
 * number, the order number the customer quotes down the phone, and the
 * reference on a receipt already recorded. All four land on the same answer —
 * a customer — because that is what the next screen needs.
 */
/**
 * ONE customer in the shape the payment search answers with, for the party
 * somebody CONFIRMED in "Similar Party Names Found" and who therefore was not
 * among the hits they tapped. Same scope as the search: a customer outside the
 * person's book answers nothing.
 */
export async function paymentHitFor(customerId: string): Promise<PaymentSearchHit | null> {
  const ctx = await resolveScope();
  const [r] = await db
    .select({
      id: customers.id,
      name: customers.name,
      outstanding: customers.outstanding,
      openBills: sql<number>`(
        select count(*) from bills b
         where b.customer_id = customers.id and b.amount > b.paid_amount
      )::int`,
    })
    .from(customers)
    .where(and(eq(customers.id, customerId), scopedToUsers(scopedUserIds(ctx.scope))))
    .limit(1);
  if (!r) return null;
  return {
    customerId: r.id,
    customerName: r.name,
    outstanding: Number(r.outstanding ?? 0),
    openBills: Number(r.openBills ?? 0),
    matchedOn: "Party you confirmed",
  };
}

export async function paymentSearch(query: string): Promise<PaymentSearchHit[]> {
  const q = query.trim();
  if (q.length < 2) return [];

  const ctx = await resolveScope();
  const ids = scopedUserIds(ctx.scope);
  const like = `%${q}%`;
  const digits = q.replace(/\D/g, "");

  const rows = await db
    .select({
      id: customers.id,
      name: customers.name,
      outstanding: customers.outstanding,
      openBills: sql<number>`(
        select count(*) from bills b
         where b.customer_id = customers.id and b.amount > b.paid_amount
      )::int`,
      billMatch: sql<string | null>`(
        select b.bill_no from bills b
         where b.customer_id = customers.id and b.bill_no ilike ${like}
         limit 1
      )`,
      orderMatch: sql<string | null>`(
        select o.external_ref from orders o
         where o.customer_id = customers.id and o.external_ref ilike ${like}
         limit 1
      )`,
      referenceMatch: sql<string | null>`(
        select r.reference from payment_receipts r
         where r.customer_id = customers.id and r.reference ilike ${like}
         limit 1
      )`,
    })
    .from(customers)
    .where(
      and(
        scopedToUsers(ids),
        or(
          sql`${customers.name} ilike ${like}`,
          sql`${customers.contactPerson} ilike ${like}`,
          digits.length >= 4 ? sql`${customers.phone} like ${`%${digits}%`}` : undefined,
          sql`exists (select 1 from bills b where b.customer_id = customers.id and b.bill_no ilike ${like})`,
          sql`exists (select 1 from orders o where o.customer_id = customers.id and o.external_ref ilike ${like})`,
          sql`exists (select 1 from payment_receipts r where r.customer_id = customers.id and r.reference ilike ${like})`,
        ),
      ),
    )
    .orderBy(desc(customers.outstanding))
    .limit(12);

  return rows.map((r) => ({
    customerId: r.id,
    customerName: r.name,
    outstanding: Number(r.outstanding ?? 0),
    openBills: Number(r.openBills ?? 0),
    matchedOn: r.billMatch
      ? `Bill ${r.billMatch}`
      : r.orderMatch
        ? `Order ${r.orderMatch}`
        : r.referenceMatch
          ? `Reference ${r.referenceMatch}`
          : "Customer",
  }));
}

/* ------------------------------------------------------------------ ledger */

export type LedgerEntry = {
  at: string;
  kind: "bill" | "receipt";
  ref: string;
  detail: string;
  /** Paise added to what the customer owes. */
  debit: number;
  /** Paise taken off it. */
  credit: number;
  status: string | null;
  /**
   * Bill lines only. Paise claimed against this bill by receipts nobody has
   * confirmed — reported AND held. It is NOT taken off the balance, because
   * nothing unconfirmed has arrived; it is said on the row so that somebody
   * reading the statement knows why the bill is still standing after the
   * customer told them it was paid.
   */
  claimed?: number;
  /** Set on receipt lines only — what a reversal acts on. */
  receiptId?: string;
  /** Set on bill lines only. */
  billId?: string;
  /**
   * Bill lines: confirmed money that has landed on this bill
   * (`bills.paidAmount`). Receipt lines: unset.
   */
  paid?: number;
  /** Bill lines: nobody has stated whether this bill was paid. */
  unstated?: boolean;
  /**
   * WHICH MONEY WENT WHERE, on the row itself. A receipt line lists the bills
   * it was allocated to; a bill line lists the receipts allocated to it. One
   * read of `payments`, folded both ways, so the two sides cannot disagree.
   * Every allocation is listed whatever the receipt's status — a rejected
   * receipt's lines are drawn struck through rather than hidden, for the same
   * reason the receipt itself stays on the statement.
   */
  links?: LedgerLink[];
  /** Receipt lines: the part of the receipt not against any bill. */
  onAccount?: number;
  /** Running balance after this entry. Confirmed money only. */
  balance: number;
};

export type LedgerLink = {
  /** The bill's id on a receipt line, the receipt's id on a bill line. */
  id: string;
  /** Bill number, or the receipt's reference (falling back to its mode). */
  label: string;
  /** Receipt lines: the receipt's mode. Bill lines: unset. */
  mode?: string;
  at: string;
  /** Paise of this allocation. */
  amount: number;
  /** The RECEIPT's status — what decides whether this allocation counts. */
  status: string;
  /**
   * Receipt lines only: the bill's full amount and what is still due on it
   * today (confirmed money only), so a payment can say whether it CLEARED a
   * bill or paid PART of one.
   */
  billAmount?: number;
  billDue?: number;
  /**
   * Bill lines only: the whole receipt and how many bills it was split
   * across, so a bill can say it got ₹20,000 OF a ₹70,000 payment.
   */
  receiptAmount?: number;
  receiptBills?: number;
};

export type CustomerLedger = {
  customerId: string;
  customerName: string;
  /** What was owed before the range opened (confirmed money only). */
  openingBalance: number;
  /**
   * What was owed at the end of the range — the opening balance plus what was
   * billed less what was received inside it. With no range it is the balance
   * after the last entry on the account.
   */
  closingBalance: number;
  entries: LedgerEntry[];
  totals: { billed: number; received: number; outstanding: number; onAccount: number };
  /** Reported but undecided — shown apart, because it is not money yet. */
  awaiting: { count: number; amount: number };
};

/**
 * The one thing a statement leaves out.
 *
 * A reversed receipt normally belongs on a statement, and emphatically so: a
 * cheque that cleared and bounced is a fact about the account, and the customer
 * may well dispute the balance against this document. These are different. The
 * 9,370 receipts this excludes were never payments — they were written by an
 * earlier sheet import which assumed every bill was settled on the day it was
 * raised, and `scripts/tally-receipts.ts` reversed them when Tally's registers
 * said what had actually arrived. Nothing happened on those dates. Nobody's
 * money moved and nobody made a decision.
 *
 * Printing them puts 967 red "reversed" rows on one customer's statement and
 * some on 513 of them, each implying a payment that failed. That is not
 * history, it is an artifact of a bug wearing history's clothes — and it is
 * worse than a gap, because a reader has no way to tell it from the real
 * reversals sitting beside it.
 *
 * They are HIDDEN rather than deleted. The rows are the only record of what the
 * book used to claim and the only way to check or undo that migration, so they
 * stay where the audit log and the revert script can still find them. The mark
 * is `updated_by_id`, which only that script writes; the eighteen reversals a
 * person made by hand carry somebody's user id instead and still print.
 */
export const NOT_ON_STATEMENT = sql`not (
  ${paymentReceipts.source} = 'sheet_import'
  and ${paymentReceipts.status} = 'reversed'
  and ${paymentReceipts.updatedById} = 'system:tally-records'
)`;

/**
 * A statement: what was billed, what came in, and what is left after each
 * line. Rejected receipts stay on it — a transfer that never landed is a fact
 * about the account, and dropping it leaves a telecaller wondering why the
 * balance did not move.
 *
 * The running balance counts confirmed money only, so it agrees with
 * `customers.outstanding` at the bottom. Anything still waiting on accounts is
 * reported separately rather than folded in.
 */
/**
 * The sentence a person reads for one receipt, whatever its status.
 *
 * Pulled out of `customerLedger` so `paymentHistory` can read the exact same
 * wording — two independent copies of "on hold with accounts, being
 * checked" is how the two screens drift apart within a release.
 */
export function receiptStatusSentence(r: {
  mode: string;
  reference: string | null;
  amount: number;
  /** What of `amount` actually landed on a bill; the rest is on account. */
  allocated: number;
  status: "reported" | "held" | "confirmed" | "rejected" | "reversed";
  rejectReason: string | null;
}): string {
  const onAccount = r.amount - r.allocated;
  // The projection writes "Not stated" as a mode, meaning the sheet never
  // said how the money arrived. Printed raw it reads as a fault rather than
  // as a fact about the record, so it is turned into a sentence here.
  const parts = [r.mode === "Not stated" ? "Payment · method not recorded" : r.mode];
  if (r.reference) parts.push(r.reference);
  if (onAccount > 0) parts.push(`${rupees(onAccount)} on account`);
  if (r.status === "reported") parts.push("waiting for accounts");
  // Its own words: somebody in accounts HAS looked at this one and is
  // checking it, which is a different thing to tell a customer asking why
  // their balance has not moved.
  if (r.status === "held") parts.push("on hold with accounts, being checked");
  if (r.status === "rejected") parts.push(r.rejectReason ?? "rejected");
  // Said in its own words. "Never arrived" would be wrong about a cheque
  // that cleared and then bounced, and this is the document a customer
  // disputes a balance against.
  if (r.status === "reversed") parts.push(`reversed — ${r.rejectReason ?? "no reason recorded"}`);
  return parts.join(" · ");
}

export async function customerLedger(
  customerId: string,
  range?: { from?: string; to?: string },
): Promise<CustomerLedger | null> {
  const [customer] = await db.select().from(customers).where(eq(customers.id, customerId));
  if (!customer) return null;
  await assertCustomerInScope(customer);
  return ledgerForCustomer(customer, range);
}

/**
 * The statement itself, for a customer whose scope the CALLER has already
 * established.
 *
 * Split out of `customerLedger` for the handset: MBOS authenticates a device
 * token rather than a browser session, so `assertCustomerInScope` — which asks
 * the session — cannot answer for it, and `scopedCustomer` asks the same
 * question of the principal instead. What must NOT be split is the arithmetic:
 * a salesman reading a shopkeeper his balance and an accounts clerk reading the
 * same account have to be reading one function, or they quote two debts.
 * Exported only for callers that have already checked; anything reached from a
 * session goes through `customerLedger`.
 */
export async function ledgerForCustomer(
  customer: { id: string; name: string; outstanding: number | null },
  range?: { from?: string; to?: string },
): Promise<CustomerLedger> {
  const customerId = customer.id;

  const billRows = await db
    .select()
    .from(bills)
    .where(eq(bills.customerId, customerId))
    .orderBy(asc(bills.billDate));

  const receiptRows = await db
    .select({
      receipt: paymentReceipts,
      allocated: sql<number>`coalesce((
        select sum(p.amount) from payments p
         where p.receipt_id = payment_receipts.id and p.bill_id is not null
      ), 0)::bigint`,
    })
    .from(paymentReceipts)
    .where(and(eq(paymentReceipts.customerId, customerId), NOT_ON_STATEMENT))
    .orderBy(asc(paymentReceipts.receivedAt));

  type Row = Omit<LedgerEntry, "balance"> & { sort: string };
  const rows: Row[] = [];

  /* Every allocation line on the account, folded both ways. */
  const billById = new Map(billRows.map((b) => [b.id, b]));
  const receiptById = new Map(receiptRows.map(({ receipt }) => [receipt.id, receipt]));
  const linksByBill = new Map<string, LedgerLink[]>();
  const linksByReceipt = new Map<string, LedgerLink[]>();
  for (const a of await db
    .select({
      receiptId: payments.receiptId,
      billId: payments.billId,
      amount: payments.amount,
    })
    .from(payments)
    .where(and(eq(payments.customerId, customerId), isNotNull(payments.billId)))
    .orderBy(asc(payments.paidAt))) {
    if (!a.billId || !a.receiptId) continue;
    const r = receiptById.get(a.receiptId);
    const b = billById.get(a.billId);
    if (!r || !b) continue;
    const amount = Number(a.amount);
    const onBill = linksByBill.get(b.id) ?? [];
    onBill.push({
      id: r.id,
      label: r.reference ?? r.mode,
      mode: r.mode,
      at: r.receivedAt,
      amount,
      status: r.status,
    });
    linksByBill.set(b.id, onBill);
    const onReceipt = linksByReceipt.get(r.id) ?? [];
    onReceipt.push({
      id: b.id,
      label: b.billNo,
      at: b.billDate,
      amount,
      status: r.status,
      billAmount: Number(b.amount),
      billDue: Math.max(0, Number(b.amount) - Number(b.paidAmount)),
    });
    linksByReceipt.set(r.id, onReceipt);
  }

  /*
   * What is CLAIMED against each bill and not yet confirmed, so the bill line
   * can say it. A telecaller writes down that the customer paid bill 0804; the
   * bill goes on standing at its full amount, correctly, and to anybody reading
   * the statement afterwards it looks as though the claim was never made. This
   * is the mark that says otherwise — beside the bill, not subtracted from it.
   */
  const claimedByBill = new Map<string, number>();
  for (const row of await db
    .select({
      billId: payments.billId,
      claimed: sql<number>`coalesce(sum(payments.amount), 0)::bigint`,
    })
    .from(payments)
    .innerJoin(paymentReceipts, eq(paymentReceipts.id, payments.receiptId))
    .where(
      and(
        eq(payments.customerId, customerId),
        isNotNull(payments.billId),
        inArray(paymentReceipts.status, ["reported", "held"]),
      ),
    )
    .groupBy(payments.billId)) {
    if (row.billId) claimedByBill.set(row.billId, Number(row.claimed));
  }

  for (const b of billRows) {
    rows.push({
      at: b.billDate,
      sort: `${b.billDate}-0-${b.billNo}`,
      kind: "bill",
      ref: b.billNo,
      detail: b.disputed ? "Bill raised · disputed" : "Bill raised",
      debit: Number(b.amount),
      credit: 0,
      status: b.status,
      claimed: claimedByBill.get(b.id) ?? 0,
      billId: b.id,
      paid: Number(b.paidAmount),
      unstated: b.paymentPosition === "unstated",
      links: linksByBill.get(b.id) ?? [],
    });
  }

  for (const { receipt: r, allocated } of receiptRows) {
    const detail = receiptStatusSentence({
      mode: r.mode,
      reference: r.reference,
      amount: Number(r.amount),
      allocated: Number(allocated),
      status: r.status,
      rejectReason: r.rejectReason,
    });
    rows.push({
      at: r.receivedAt,
      sort: `${r.receivedAt}-1-${r.id}`,
      kind: "receipt",
      // The reference column is for a reference. Where there is none, say so
      // rather than repeating the mode into it — "Not stated · Not stated"
      // across two columns looks like a broken row.
      ref: r.reference ?? (r.mode === "Not stated" ? "—" : r.mode),
      detail,
      debit: 0,
      // Only confirmed money comes off the balance. A reported receipt shows on
      // the statement as a line worth nothing yet, which is what it is.
      credit: r.status === "confirmed" ? Number(r.amount) : 0,
      status: r.status,
      // Carried so the statement can act on the line somebody is looking at.
      // Reversing a payment starts with finding it, and this is where anybody
      // looking for one already is.
      receiptId: r.id,
      links: linksByReceipt.get(r.id) ?? [],
      onAccount: Math.max(0, Number(r.amount) - Number(allocated)),
    });
  }

  for (const list of linksByBill.values()) {
    for (const l of list) {
      l.receiptAmount = Number(receiptById.get(l.id)?.amount ?? 0);
      l.receiptBills = linksByReceipt.get(l.id)?.length ?? 1;
    }
  }
  // A split payment lists its bills oldest first, which is how allocation
  // spends money and how anybody reads a run of bills.
  for (const list of linksByReceipt.values()) list.sort((a, b) => a.at.localeCompare(b.at));

  rows.sort((a, b) => a.sort.localeCompare(b.sort));

  const from = range?.from;
  const to = range?.to;
  let opening = 0;
  const entries: LedgerEntry[] = [];
  let balance = 0;

  let closing = 0;
  for (const r of rows) {
    balance += r.debit - r.credit;
    if (from && r.at < from) {
      opening = balance;
      closing = balance;
      continue;
    }
    if (to && r.at > to) continue;
    closing = balance;
    const { sort: _sort, ...entry } = r;
    void _sort;
    entries.push({ ...entry, balance });
  }

  const shown = entries;
  const billed = shown.reduce((s, e) => s + e.debit, 0);
  const received = shown.reduce((s, e) => s + e.credit, 0);

  // Undecided money is reported AND held. A hold counts no more than a report
  // does, so leaving it out of "awaiting" understates what the customer has
  // claimed and nobody has settled.
  const awaitingRows = receiptRows.filter(
    (r) => r.receipt.status === "reported" || r.receipt.status === "held",
  );
  const onAccountTotal = receiptRows
    .filter((r) => r.receipt.status === "confirmed")
    .reduce((s, r) => s + (Number(r.receipt.amount) - Number(r.allocated)), 0);

  return {
    customerId,
    customerName: customer.name,
    openingBalance: opening,
    closingBalance: closing,
    entries: shown,
    totals: {
      billed,
      received,
      outstanding: Number(customer.outstanding ?? 0),
      onAccount: onAccountTotal,
    },
    awaiting: {
      count: awaitingRows.length,
      amount: awaitingRows.reduce((s, r) => s + Number(r.receipt.amount), 0),
    },
  };
}

/**
 * The first date anything happened on an account — its oldest bill or
 * receipt — so the statement offers only years the account has entries in.
 */
export async function earliestLedgerDate(customerId: string): Promise<string | null> {
  const [row] = await db.execute<{ d: string | null }>(sql`
    select least(
      (select min(bill_date) from bills where customer_id = ${customerId}),
      (select min(received_at) from payment_receipts where customer_id = ${customerId})
    )::text as d
  `);
  return row?.d ?? null;
}

/** Money received and not yet spent against a bill. */
export async function onAccountBalance(customerId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(payments.amount), 0)::bigint` })
    .from(payments)
    .innerJoin(paymentReceipts, eq(paymentReceipts.id, payments.receiptId))
    .where(
      and(
        eq(payments.customerId, customerId),
        isNull(payments.billId),
        eq(paymentReceipts.status, "confirmed"),
      ),
    );
  return Number(row?.total ?? 0);
}

import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, customers, paymentReceipts, payments } from "@/db/schema";
import { requireCapability } from "../access-control";
import { APP_TIMEZONE } from "../business-date";
import { allocate } from "../engines/allocation";
import { money } from "../format";
import { applyToLedger, openBillsFor, type ConfirmAllocation } from "./receipt-service";
import { err, ok, type Result } from "../result";

/* ---------------------------------------------------------------------------
 * Money on account.
 *
 * A payment line with no bill against it. Real, confirmed money that is simply
 * not pointed at anything yet — a round-figure transfer against an awkward
 * balance, or money sent before the bill existed.
 *
 * It was created and consumed silently: `allocate()` makes these lines, and
 * nothing listed them, so a customer could carry a credit for months while
 * appearing on the collections worklist for a bill that credit would have
 * settled. This is the screen that shows them, what became of each, and puts
 * them against bills.
 * ------------------------------------------------------------------------- */

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

export type OnAccountHolder = {
  customerId: string;
  customerName: string;
  /** Paise sitting unallocated on confirmed receipts. */
  amount: number;
  /** What they still owe, from the derived cache. */
  outstanding: number;
  /** The bill applying it would settle first, where there is one. */
  oldestOpenBillId: string | null;
  oldestOpenBillNo: string | null;
  oldestOpenBalance: number;
  /** How many receipts the credit is spread across. */
  receipts: number;
};

export async function onAccountHolders(): Promise<OnAccountHolder[]> {
  await requireCapability("payment.record");

  const rows = await db.execute<{
    customer_id: string;
    customer_name: string;
    amount: number;
    outstanding: number;
    receipts: number;
    bill_id: string | null;
    bill_no: string | null;
    bill_balance: number;
  }>(sql`
    with credit as (
      select p.customer_id,
             sum(p.amount)::bigint as amount,
             count(distinct p.receipt_id)::int as receipts
        from payments p
        join payment_receipts r on r.id = p.receipt_id
       where p.bill_id is null and r.status = 'confirmed'
       group by p.customer_id
      having sum(p.amount) > 0
    ),
    oldest as (
      select distinct on (b.customer_id)
             b.customer_id, b.id as bill_id, b.bill_no,
             (b.amount - b.paid_amount)::bigint as balance
        from bills b
       where b.amount > b.paid_amount
       order by b.customer_id, b.bill_date asc, b.bill_no asc
    )
    select credit.customer_id, c.name as customer_name, credit.amount,
           c.outstanding, credit.receipts,
           oldest.bill_id, oldest.bill_no,
           coalesce(oldest.balance, 0) as bill_balance
      from credit
      join customers c on c.id = credit.customer_id
      left join oldest on oldest.customer_id = credit.customer_id
     order by credit.amount desc
  `);

  return rows.map((r) => ({
    customerId: r.customer_id,
    customerName: r.customer_name,
    amount: Number(r.amount ?? 0),
    outstanding: Number(r.outstanding ?? 0),
    receipts: Number(r.receipts ?? 0),
    oldestOpenBillId: r.bill_id,
    oldestOpenBillNo: r.bill_no,
    oldestOpenBalance: Number(r.bill_balance ?? 0),
  }));
}

export type OnAccountEntry = {
  at: string;
  kind: "held" | "applied";
  /** Paise. */
  amount: number;
  /** `held`: how it arrived. `applied`: the bill it settled. */
  what: string;
  /** `held`: the reference. `applied`: who moved it. */
  detail: string | null;
};

/** One customer's on-account ledger: what is held now, receipt by receipt, and every time some was put against a bill. */
export async function onAccountLedger(customerId: string): Promise<OnAccountEntry[]> {
  await requireCapability("payment.record");
  const [held, applied] = await Promise.all([
    db.execute<{ at: string; amount: string; what: string; detail: string | null }>(sql`
      select r.received_at::text as at, sum(p.amount)::text as amount, r.mode as what, max(r.reference) as detail
        from payments p join payment_receipts r on r.id = p.receipt_id
       where p.customer_id = ${customerId} and p.bill_id is null and r.status = 'confirmed'
       group by r.id, r.received_at, r.mode`),
    db.execute<{ at: string; amount: string; what: string; detail: string | null }>(sql`
      select (a.at at time zone ${sql.raw(`'${APP_TIMEZONE}'`)})::date::text as at, a.after_state->>'amount' as amount,
             a.after_state->>'billNo' as what, u.name as detail
        from audit_log a left join users u on u.id = a.actor_id
       where a.action = 'payment.apply_on_account' and a.after_state->>'customerId' = ${customerId}
       order by a.at desc limit 200`),
  ]);
  const read = (kind: OnAccountEntry["kind"]) => (r: { at: string; amount: string; what: string; detail: string | null }): OnAccountEntry => ({ ...r, kind, amount: Number(r.amount) });
  return [...held.map(read("held")), ...applied.map(read("applied"))].sort((a, b) => b.at.localeCompare(a.at));
}

/** Thrown inside the apply's transaction to roll it back when a line moved. */
class OnAccountRaced extends Error {}

/**
 * Put a customer's credit against their bills: oldest first unless the person
 * said otherwise — newest first, the bills they ticked, or their own split.
 *
 * The lines are moved, not duplicated: the same money that arrived is now said
 * to have settled something. A line larger than what a bill takes is SPLIT, and
 * whatever no bill takes stays on account.
 *
 * Nothing here writes `bills.paid_amount`. It rewrites the allocation and then
 * asks `recomputeBillPaid` to rebuild the figure from confirmed lines, which
 * is what makes applying, and any later rejection of the receipt, land on the
 * same answer.
 */
export async function applyOnAccount(
  customerId: string,
  how: ConfirmAllocation = { mode: "auto" },
): Promise<Result<{ applied: number; bills: string[] }>> {
  const ctx = await requireCapability("payment.confirm");
  if (how.mode === "on-account") return err("It is already on account. Choose the bills it should settle.", "validation");

  const [customer] = await db.select({ name: customers.name }).from(customers).where(eq(customers.id, customerId));
  if (!customer) return err("That customer no longer exists.", "not_found");

  const [lines, open] = await Promise.all([
    // The credit, oldest arrival first — money sent longest ago is spent first.
    db
      .select({ id: payments.id, receiptId: payments.receiptId, amount: payments.amount, paidAt: payments.paidAt, mode: payments.mode, reference: payments.reference })
      .from(payments)
      .innerJoin(paymentReceipts, eq(paymentReceipts.id, payments.receiptId))
      .where(and(eq(payments.customerId, customerId), isNull(payments.billId), eq(paymentReceipts.status, "confirmed")))
      .orderBy(asc(payments.paidAt), asc(payments.id)),
    openBillsFor(customerId),
  ]);

  const credit = lines.reduce((sum, l) => sum + Number(l.amount), 0);
  if (credit <= 0) return err(`${customer.name} is not holding anything on account.`, "conflict");
  if (!open.length) {
    return err(`${customer.name} has nothing open to apply it to. It stays on account and is offered against their next bill.`, "conflict");
  }

  const split = allocate(
    open.map((b) => ({ id: b.id, billNo: b.billNo, billDate: b.billDate, amount: b.amount, paid: b.paid })),
    { ...how, amount: credit },
  );
  if (split.errors.length) return err(split.errors[0], "validation", [{ field: "allocation", message: split.errors.join(" ") }]);
  const targets = split.lines.flatMap((l) => (l.billId ? [{ billId: l.billId, billNo: l.billNo!, amount: l.amount }] : []));

  /* ONE APPLY PER CUSTOMER AT A TIME, and every line moved only if it is
     still the on-account line that was read. Two clicks used to read the same
     ₹10,000 line, each point ₹6,000 of it at the bill and each insert a
     ₹4,000 remainder: ₹14,000 of lines for ₹10,000 received. Each bill's
     balance is re-read from its lines under the lock too, because its cached
     paid figure is only rebuilt after the first apply commits. */
  const raced = await db
    .transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"ledger:" + customerId}))`);
      const ids = sql.join(targets.map((t) => sql`${t.billId}`), sql`, `);
      // And the bills' rows, in id order: the locks a confirm and a direct entry take on them.
      const live = (await tx.execute(sql`select id, amount::text as amount from bills where id in (${ids}) order by id for update`)) as unknown as { id: string; amount: string }[];
      const paid = (await tx.execute(sql`
        select p.bill_id as id, sum(p.amount)::text as paid from payments p join payment_receipts r on r.id = p.receipt_id
         where p.bill_id in (${ids}) and r.status = 'confirmed' group by p.bill_id`)) as unknown as { id: string; paid: string }[];
      for (const t of targets) {
        const bill = live.find((b) => b.id === t.billId);
        const was = open.find((b) => b.id === t.billId)!;
        if (!bill || Number(bill.amount) !== was.amount || Number(paid.find((p) => p.id === t.billId)?.paid ?? 0) !== was.paid) return true;
      }

      const queue = targets.map((t) => ({ ...t }));
      for (const line of lines) {
        if (!queue.length) break;
        const value = Number(line.amount);
        let left = value;
        const parts: Array<{ billId: string | null; amount: number }> = [];
        while (left > 0 && queue.length) {
          const take = Math.min(left, queue[0].amount);
          parts.push({ billId: queue[0].billId, amount: take });
          left -= take;
          queue[0].amount -= take;
          if (!queue[0].amount) queue.shift();
        }
        if (left > 0) parts.push({ billId: null, amount: left });
        const [first, ...rest] = parts;
        const moved = await tx
          .update(payments)
          .set({ billId: first.billId, amount: first.amount, updatedById: ctx.user.id })
          .where(and(eq(payments.id, line.id), isNull(payments.billId), eq(payments.amount, value)))
          .returning({ id: payments.id });
        if (!moved.length) throw new OnAccountRaced();
        for (const [i, part] of rest.entries()) {
          await tx.insert(payments).values({
            id: id("pay"),
            // The rest belongs to the same arrival of money, so it keeps the
            // receipt it came in on rather than becoming a second one.
            receiptId: line.receiptId,
            billId: part.billId,
            customerId,
            amount: part.amount,
            paidAt: line.paidAt,
            mode: line.mode,
            reference: line.reference,
            externalRef: `split:${line.id}${i ? `:${i}` : ""}`,
            recordedById: ctx.user.id,
            createdById: ctx.user.id,
            updatedById: ctx.user.id,
          });
        }
      }

      for (const t of targets) {
        await tx.insert(auditLog).values({
          id: id("aud"),
          actorId: ctx.user.id,
          // Which hat allowed it — see `audit_log.actor_role`.
          actorRole: ctx.authorisedBy,
          actorApp: ctx.authorisedIn,
          action: "payment.apply_on_account",
          entityType: "bill",
          entityId: t.billId,
          afterState: { amount: t.amount, billNo: t.billNo, customerId, dueDate: open.find((b) => b.id === t.billId)!.dueDate, mode: how.mode } as never,
        });
      }
      return false;
    })
    .catch((e) => {
      if (e instanceof OnAccountRaced) return true;
      throw e;
    });
  if (raced) return err(`${customer.name}'s account changed a moment ago. Refresh and apply again.`, "conflict");

  // The receipt path's rebuild, which also marks the bill `stated`: money
  // pointed at a bill in the app is somebody speaking for it.
  await applyToLedger(customerId);

  return ok(
    { applied: split.allocated, bills: targets.map((t) => t.billNo) },
    `${money(split.allocated)} applied to ${targets.length === 1 ? targets[0].billNo : `${targets.length} bills`}`,
  );
}

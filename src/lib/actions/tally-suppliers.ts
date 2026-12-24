"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, erpSuppliers, tallyLedgers, tallySupplierLinks, vendorPayouts } from "@/db/schema";
import { canOpenModule } from "@/lib/access";
import { requireCapability } from "@/lib/access-control";
import { addDays, money, shortDateWithYear } from "@/lib/format";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { currentTallyCompany } from "@/lib/services/tally-read-service";
import { supplierSettlement, type SupplierSettlement } from "@/lib/services/tally-suppliers-service";

/* ACCOUNTS → TALLY → SUPPLIER PAYMENTS, WRITTEN. Marks payouts here paid from
   the payments Tally has. Nothing here writes to Tally. */

const NOT_YOURS = "Tally is not on your account.";
const NO_LINK = "Say which Tally ledger this supplier is first.";

function refresh() {
  try {
    revalidatePath("/accounts/tally");
    revalidatePath("/accounts/cash-flow");
  } catch {
    /* no request context */
  }
}

/** One supplier's bills and the payment behind each, for the Mark bills paid dialog. */
export async function openSupplier(supplierId: string): Promise<Result<SupplierSettlement>> {
  try {
    const ctx = await requireCapability("payment.record");
    if (!(await canOpenModule(ctx.user.id, "accounts.tally"))) return err(NOT_YOURS, "not_permitted");
    const main = await currentTallyCompany();
    const s = main && (await supplierSettlement(main.company, supplierId));
    return s ? ok(s) : err(NO_LINK, "rule_violation");
  } catch (e) {
    return fromThrown(e);
  }
}

/** Says which Tally ledger a supplier is. It stays linked. */
export async function linkTallySupplier(supplierId: string, ledgerName: string): Promise<Result> {
  try {
    const ctx = await requireCapability("payment.record");
    if (!(await canOpenModule(ctx.user.id, "accounts.tally"))) return err(NOT_YOURS, "not_permitted");
    const main = await currentTallyCompany();
    const [[supplier], [ledger], [was]] = await Promise.all([
      db.select({ name: erpSuppliers.name }).from(erpSuppliers).where(eq(erpSuppliers.id, supplierId)),
      db
        .select({ name: tallyLedgers.name })
        .from(tallyLedgers)
        .where(and(eq(tallyLedgers.company, main?.company ?? ""), eq(tallyLedgers.name, ledgerName), eq(tallyLedgers.primaryGroup, "Sundry Creditors"), isNull(tallyLedgers.removedAt))),
      db.select().from(tallySupplierLinks).where(eq(tallySupplierLinks.supplierId, supplierId)),
    ]);
    if (!supplier) return err("That supplier is not there.", "not_found");
    if (!ledger) return err("Choose the supplier's ledger in Tally.", "not_found");
    await db.transaction(async (tx) => {
      const set = { ledgerName, linkedById: ctx.user.id, linkedAt: new Date() };
      await tx.insert(tallySupplierLinks).values({ supplierId, ...set }).onConflictDoUpdate({ target: tallySupplierLinks.supplierId, set });
      await tx.insert(auditLog).values({ id: `aud_${randomUUID().slice(0, 12)}`, actorId: ctx.user.id, actorRole: ctx.authorisedBy, actorApp: ctx.authorisedIn, action: "tally.supplier.link", entityType: "erp_supplier", entityId: supplierId, beforeState: was ? { ledger: was.ledgerName } : null, afterState: { supplier: supplier.name, ledger: ledgerName } });
    });
    refresh();
    return ok(undefined, `${supplier.name} is ${ledgerName} in Tally`);
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * Marks the ticked bills paid with Tally's own payment of each, and — asked —
 * the ones from before Tally's books that it did not open owing. Everything is
 * worked out again inside the transaction: a payment settles one bill.
 */
export async function markSupplierBillsPaid(x: { supplierId: string; ids: string[]; old: boolean }): Promise<Result<{ bills: number; paise: number }>> {
  try {
    const ctx = await requireCapability("payment.confirm");
    if (!(await canOpenModule(ctx.user.id, "accounts.tally"))) return err(NOT_YOURS, "not_permitted");
    const main = await currentTallyCompany();
    if (!main) return err("Tally has not been read yet.");
    const done = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"supplier-paid|" + x.supplierId}))`);
      const s = await supplierSettlement(main.company, x.supplierId, tx);
      if (!s) return err(NO_LINK, "rule_violation");
      const asked = new Set(x.ids);
      const paid = s.rows.filter((r) => asked.has(r.id) && r.payment);
      if (paid.length !== asked.size) return err("Some of those bills have changed since you opened this. Close it and look again.", "conflict");
      const old = x.old && s.booksFrom ? s.rows.filter((r) => r.old) : [];
      const all = [...paid, ...old];
      if (!all.length) return err("Tick the bills Tally shows as paid.");
      const now = new Date();
      const moved = new Set<string>();
      const before = new Map((await tx.select().from(vendorPayouts).where(inArray(vendorPayouts.id, all.map((r) => r.id))).for("update")).map((r) => [r.id, r]));
      for (const r of all) {
        const was = before.get(r.id);
        if (!was || (was.status !== "open" && was.status !== "on_hold")) continue;
        const set = r.payment
          ? { paidOn: r.payment.date, paidAmountPaise: r.payment.amountPaise, paymentMode: r.payment.isCash ? "Cash" : "Bank transfer", paymentReference: r.payment.reference }
          : { paidOn: addDays(s.booksFrom!, -1), paidAmountPaise: r.amountPaise, paymentMode: "Bank transfer", paymentReference: `Paid before ${shortDateWithYear(s.booksFrom!, "")}: not in Tally's opening balance` };
        await tx.update(vendorPayouts).set({ status: "paid", holdReason: null, ...set, paidById: ctx.user.id, updatedAt: now, updatedById: ctx.user.id }).where(eq(vendorPayouts.id, r.id));
        await tx.insert(auditLog).values({
          id: `aud_${randomUUID().slice(0, 12)}`,
          actorId: ctx.user.id,
          actorRole: ctx.authorisedBy,
          actorApp: ctx.authorisedIn,
          action: "payout.paid",
          entityType: "vendor_payout",
          entityId: r.id,
          beforeState: { status: was.status },
          afterState: { payee: was.payeeName, bill: r.ref, amount: set.paidAmountPaise, paidOn: set.paidOn, mode: set.paymentMode, reference: set.paymentReference, from: "tally", ledger: s.party },
        });
        moved.add(r.id);
      }
      return ok({ bills: moved.size, paise: all.filter((r) => moved.has(r.id)).reduce((a, r) => a + r.amountPaise, 0) });
    });
    if (!done.ok) return done;
    refresh();
    return ok(done.data, `${done.data.bills} bill${done.data.bills === 1 ? "" : "s"} marked paid, ${money(done.data.paise)}`);
  } catch (e) {
    return fromThrown(e);
  }
}

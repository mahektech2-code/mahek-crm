"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, erpSuppliers, tallyLedgers, tallySupplierLinks } from "@/db/schema";
import { canOpenModule } from "@/lib/access";
import { requireCapability } from "@/lib/access-control";
import { money } from "@/lib/format";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { currentTallyCompany } from "@/lib/services/tally-read-service";
import { settleFromTally, supplierSettlement, type SupplierSettlement } from "@/lib/services/tally-suppliers-service";

/* ACCOUNTS → TALLY → SUPPLIER PAYMENTS, WRITTEN. Settles payouts here from
   Tally's books. Nothing here writes to Tally. */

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

/** One supplier's bills and the payment behind each, for the Bills and payments dialog. */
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

/** Puts one supplier's bills in line with Tally now. `leave` is every bill Tally is not to settle. */
export async function matchSupplierToTally(x: { supplierId: string; leave: string[] }): Promise<Result<{ bills: number; leftPaise: number }>> {
  try {
    const ctx = await requireCapability("payment.confirm");
    if (!(await canOpenModule(ctx.user.id, "accounts.tally"))) return err(NOT_YOURS, "not_permitted");
    const main = await currentTallyCompany();
    if (!main) return err("Tally has not been read yet.");
    const done = await settleFromTally(main.company, x.supplierId, { id: ctx.user.id, role: ctx.authorisedBy, app: ctx.authorisedIn }, new Set(x.leave));
    if (!done.ok) return done;
    refresh();
    return ok(done.data, done.data.bills ? `${done.data.bills} bill${done.data.bills === 1 ? "" : "s"} brought in line with Tally. ${money(done.data.leftPaise)} still to pay` : "Saved. Every bill already agrees with Tally");
  } catch (e) {
    return fromThrown(e);
  }
}

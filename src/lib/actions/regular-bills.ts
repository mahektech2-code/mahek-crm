"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, regularBills, tallyLedgers } from "@/db/schema";
import { requireCapability } from "@/lib/access-control";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { expenseDesk } from "@/lib/services/expense-entry-service";

/* ACCOUNTS → EXPENSES → REGULAR BILLS: what Accounts say about one. Nothing
   here pays anything or enters an expense. */

type Said = { name: string | null; usualPaise: number | null; byDay: number | null; followed: boolean };

async function say(company: string, ledgerGuid: string, set: Said, action: string): Promise<Result<{ ledger: string }>> {
  const ctx = await requireCapability("payment.record");
  if (!(await expenseDesk(ctx.user)).mayReturn) return err("Expenses are not on your account.", "not_permitted");
  const [ledger] = await db.select({ name: tallyLedgers.name }).from(tallyLedgers).where(and(eq(tallyLedgers.company, company), eq(tallyLedgers.guid, ledgerGuid), isNull(tallyLedgers.removedAt)));
  if (!ledger) return err("Choose the ledger it is paid from in Tally.", "not_found");
  await db.transaction(async (tx) => {
    const key = and(eq(regularBills.company, company), eq(regularBills.ledgerGuid, ledgerGuid));
    const [was] = await tx.select().from(regularBills).where(key);
    const row = { ...set, updatedById: ctx.user.id, updatedAt: new Date() };
    await tx.insert(regularBills).values({ company, ledgerGuid, ...row }).onConflictDoUpdate({ target: [regularBills.company, regularBills.ledgerGuid], set: row });
    await tx.insert(auditLog).values({ id: `aud_${randomUUID().slice(0, 12)}`, actorId: ctx.user.id, actorRole: ctx.authorisedBy, actorApp: ctx.authorisedIn, action, entityType: "regular_bill", entityId: ledgerGuid, beforeState: was ? { name: was.name, usualPaise: was.usualPaise, byDay: was.byDay, followed: was.followed } : null, afterState: { company, ledger: ledger.name, ...set } });
  });
  try {
    revalidatePath("/accounts/expenses");
  } catch {
    /* no request context */
  }
  return ok({ ledger: ledger.name });
}

export async function saveRegularBill(x: { company: string; ledgerGuid: string; name: string; usualPaise: number | null; byDay: number | null }): Promise<Result> {
  try {
    if (x.name.trim().length < 2) return err("Say what the bill is for.");
    if (x.usualPaise !== null && (!Number.isSafeInteger(x.usualPaise) || x.usualPaise <= 0)) return err("Enter the usual amount, or leave it blank.");
    if (x.byDay !== null && (!Number.isInteger(x.byDay) || x.byDay < 1 || x.byDay > 31)) return err("The day is from 1 to 31.");
    const r = await say(x.company, x.ledgerGuid, { name: x.name.trim().slice(0, 80), usualPaise: x.usualPaise, byDay: x.byDay, followed: true }, "regular_bill.save");
    return r.ok ? ok(undefined, `${x.name.trim()} saved`) : r;
  } catch (e) {
    return fromThrown(e);
  }
}

/** Not a bill that comes every month: it leaves the list and nobody is told about it. Adding it again brings it back. */
export async function dropRegularBill(company: string, ledgerGuid: string): Promise<Result> {
  try {
    const r = await say(company, ledgerGuid, { name: null, usualPaise: null, byDay: null, followed: false }, "regular_bill.drop");
    return r.ok ? ok(undefined, `${r.data.ledger} is no longer followed`) : r;
  } catch (e) {
    return fromThrown(e);
  }
}

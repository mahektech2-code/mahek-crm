"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, expenseSubcategories, tallyLedgerRoles, tallyLedgers } from "@/db/schema";
import { canOpenModule } from "@/lib/access";
import { requireCapability, requirePlatformAdminUser } from "@/lib/access-control";
import { ADMIN } from "@/lib/admin-routes";
import { runJob } from "@/lib/jobs";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { isLedgerKind } from "@/lib/tally/ledger-map";
import { SyncAlreadyRunningError } from "@/lib/services/sheet-sync-core";

/**
 * Admin Console → Tally → Read Tally now, for an administrator.
 */
export async function readTallyNow(): Promise<Result<{ detail: string }>> {
  try {
    return await readNow((await requirePlatformAdminUser()).id);
  } catch (e) {
    return fromThrown(e);
  }
}

/** Accounts → Tally → Sync now, for whoever records payments and has the Tally screen. */
export async function syncTallyFromAccounts(): Promise<Result<{ detail: string }>> {
  try {
    const { user } = await requireCapability("payment.record");
    if (!(await canOpenModule(user.id, "accounts.tally"))) return err("Tally is not on your account.", "not_permitted");
    return await readNow(user.id);
  } catch (e) {
    return fromThrown(e);
  }
}

/**
 * The same job the half-hourly cycle runs, started by hand and recorded
 * against whoever pressed it. Read-only against Tally; it writes only
 * MahekOne's copy of it.
 */
async function readNow(userId: string): Promise<Result<{ detail: string }>> {
  try {
    const [r] = await runJob("tally-sync", userId);
    try {
      revalidatePath(ADMIN.tally);
      revalidatePath("/accounts/tally");
    } catch {
      /* no request context */
    }
    return ok({ detail: r.detail }, r.detail);
  } catch (e) {
    if (e instanceof SyncAlreadyRunningError) return fromThrown(new Error("Tally is being read right now — wait a minute and look again."));
    return fromThrown(e);
  }
}

export type LedgerPurposeInput = { guid: string; kind: string; subcategory: string | null };

/**
 * Accounts → Tally → What ledgers are for. Says what one or many Tally ledgers
 * are for; every movement on them follows, past and future. It changes nothing
 * in Tally and no money here — only how a movement is described.
 */
export async function confirmTallyLedgers(company: string, rows: LedgerPurposeInput[]): Promise<Result> {
  try {
    const ctx = await requireCapability("payment.record");
    if (!(await canOpenModule(ctx.user.id, "accounts.tally"))) return err("Tally is not on your account.", "not_permitted");
    if (!rows.length || rows.length > 500) return err("Pick the ledgers to confirm.", "rule_violation");
    const subs = new Set((await db.select({ code: expenseSubcategories.code }).from(expenseSubcategories).where(eq(expenseSubcategories.active, true))).map((s) => s.code));
    for (const r of rows) {
      if (!isLedgerKind(r.kind) || r.kind === "unknown") return err("Choose what the ledger is for.", "rule_violation");
      if (r.kind === "expense" && !(r.subcategory && subs.has(r.subcategory))) return err("An expense needs its subcategory.", "rule_violation");
    }
    const guids = [...new Set(rows.map((r) => r.guid))];
    const ledgers = new Map(
      (await db.select({ guid: tallyLedgers.guid, name: tallyLedgers.name }).from(tallyLedgers).where(and(eq(tallyLedgers.company, company), inArray(tallyLedgers.guid, guids)))).map((l) => [l.guid, l.name]),
    );
    if (guids.length !== rows.length || ledgers.size !== guids.length) return err("One of those ledgers is not in Tally any more. Reload and look again.", "not_found");

    await db.transaction(async (tx) => {
      const before = new Map((await tx.select().from(tallyLedgerRoles).where(and(eq(tallyLedgerRoles.company, company), inArray(tallyLedgerRoles.ledgerGuid, guids)))).map((b) => [b.ledgerGuid, b]));
      for (const r of rows) {
        const set = { kind: r.kind, subcategoryCode: r.kind === "expense" ? r.subcategory : null, confirmedById: ctx.user.id, confirmedAt: new Date() };
        await tx.insert(tallyLedgerRoles).values({ company, ledgerGuid: r.guid, ...set }).onConflictDoUpdate({ target: [tallyLedgerRoles.company, tallyLedgerRoles.ledgerGuid], set });
        const b = before.get(r.guid);
        await tx.insert(auditLog).values({
          id: `aud_${randomUUID().slice(0, 12)}`,
          actorId: ctx.user.id,
          actorRole: ctx.authorisedBy,
          actorApp: ctx.authorisedIn,
          action: "tally.ledger.purpose",
          entityType: "tally_ledger",
          entityId: r.guid,
          beforeState: b ? { kind: b.kind, subcategory: b.subcategoryCode } : null,
          afterState: { company, ledger: ledgers.get(r.guid), kind: set.kind, subcategory: set.subcategoryCode },
        });
      }
    });
    try {
      revalidatePath("/accounts/tally");
    } catch {
      /* no request context */
    }
    return ok(undefined, rows.length === 1 ? `${ledgers.get(rows[0].guid)} saved` : `${rows.length} ledgers confirmed`);
  } catch (e) {
    return fromThrown(e);
  }
}

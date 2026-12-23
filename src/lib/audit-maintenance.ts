import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";

/* ---------------------------------------------------------------------------
 * `audit_log` IS APPEND-ONLY (migration 0446): the database refuses an UPDATE
 * or DELETE on it. That protects the trail from the application, from a stray
 * query and from an honest mistake — nothing in the product ever edits it.
 *
 * A few deliberate acts still must: the demo seed wipes a development
 * database, the Tally receipt revert removes the audit lines of receipts it
 * deletes, and a test cleans up after itself. Each does so INSIDE this, which
 * says so out loud for the one transaction and no longer — the setting is
 * transaction-local, so a connection kept in the pool is not left open.
 *
 * It is a flag in the database, not a wall: anybody who can run SQL as the
 * application's user can set it, exactly as they could drop the trigger. What
 * it stops is the audit log being altered by accident, or by code that was
 * never meant to touch it. Do not call it from request handlers.
 * ------------------------------------------------------------------------- */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function withAuditMaintenance<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('mahek.audit_log_maintenance', 'on', true)`);
    return fn(tx);
  });
}

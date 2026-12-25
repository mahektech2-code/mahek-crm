import "server-only";
import { inArray, or, eq } from "drizzle-orm";
import { db } from "@/db";
import { customers, users } from "@/db/schema";
import { canFor, isPlatformAdmin } from "@/lib/access-control";
import { managerOf, platformAdminIds } from "./notification-recipients";

/* ---------------------------------------------------------------------------
 * WHO APPROVES a deactivation, or a "do not call again": the REQUESTER'S OWN
 * MANAGER (Reports to, else the org chart) or a platform administrator. Never
 * the requester. It is not the customer's sales manager, which is a fact about
 * the account and is often nobody.
 * ------------------------------------------------------------------------- */

type Person = { id: string; role: string };

/** Why `user` may not decide what `requesterId` asked for, or null. */
export async function approvalRefusal(user: Person, requesterId: string | null): Promise<string | null> {
  if (await isPlatformAdmin(user)) return null;
  /* Requests raised before the asker was stored have nobody to route through. */
  if (!requesterId) return "Nobody is recorded as having asked for this, so only an admin can decide it.";
  if (requesterId === user.id) return "You asked for this yourself - your manager or an admin decides it.";
  const manager = await managerOf(requesterId);
  if (!manager.missing && manager.ids.includes(user.id)) return null;

  const [asker] = await db.select({ name: users.name }).from(users).where(eq(users.id, requesterId));
  const [boss] = manager.missing
    ? []
    : await db.select({ name: users.name }).from(users).where(inArray(users.id, manager.ids));
  return boss
    ? `${asker?.name ?? "The requester"} reports to ${boss.name} - only ${boss.name} or an admin can decide this.`
    : `${asker?.name ?? "The requester"} has no manager set, so only an admin can decide this.`;
}

/**
 * Who to tell. The requester's manager; platform admins too where that manager
 * cannot decide customers, or the request would reach nobody who can answer it.
 */
export async function approverIds(requesterId: string): Promise<string[]> {
  const manager = await managerOf(requesterId);
  if (manager.missing) return manager.ids.filter((id) => id !== requesterId);
  const [boss] = await db
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(inArray(users.id, manager.ids));
  if (boss && (await canFor(boss, "customer.deactivate"))) return manager.ids;
  return [...new Set([...manager.ids, ...(await platformAdminIds())])].filter((id) => id !== requesterId);
}

/** The pending requests this person may decide, for drawing the buttons. */
export async function decidableStatusRequests(
  user: Person,
): Promise<{ deactivate: Set<string>; doNotContact: Set<string> }> {
  const out = { deactivate: new Set<string>(), doNotContact: new Set<string>() };
  if (!(await canFor(user, "customer.deactivate"))) return out;
  const rows = await db
    .select({
      id: customers.id,
      deactivate: customers.deactivationRequested,
      deactivateBy: customers.deactivationRequestedById,
      dnc: customers.dncRequested,
      dncBy: customers.dncRequestedById,
    })
    .from(customers)
    .where(or(eq(customers.deactivationRequested, true), eq(customers.dncRequested, true)));
  const seen = new Map<string | null, boolean>();
  const may = async (by: string | null) => {
    if (!seen.has(by)) seen.set(by, (await approvalRefusal(user, by)) === null);
    return seen.get(by)!;
  };
  for (const r of rows) {
    if (r.deactivate && (await may(r.deactivateBy))) out.deactivate.add(r.id);
    if (r.dnc && (await may(r.dncBy))) out.doNotContact.add(r.id);
  }
  return out;
}

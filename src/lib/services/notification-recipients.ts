import "server-only";
import { inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { users } from "@/db/schema";
import { lineManagerFor } from "./lead-qualification-service";

/**
 * WHO IS TOLD BY DEFAULT about somebody else's work: the one person who has to
 * act. Never "every manager and admin" — `users.role` is the widest level held
 * in ANY app, so that list reached an HRMS or Accounts manager about salesmen
 * and customers that are nothing to do with them. Anybody extra is added on
 * Admin Console → Notifications → Who gets what.
 *
 * Where nobody can be named, platform admins are told and the message says so:
 * a request no one hears of is one that sits for ever.
 */

export const NO_MANAGER = "No manager set";

export async function platformAdminIds(): Promise<string[]> {
  const rows = (await db.execute<{ id: string }>(sql`
    select u.id from app_access aa join users u on u.id = aa.user_id
    where aa.app = 'admin' and aa.role = 'admin' and u.active`)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

/** Of these ids, the accounts that can still sign in. */
export async function activeIds(ids: readonly (string | null | undefined)[]): Promise<Set<string>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return new Set();
  const rows = await db
    .select({ id: users.id, active: users.active })
    .from(users)
    .where(inArray(users.id, wanted));
  return new Set(rows.filter((r) => r.active).map((r) => r.id));
}

export type ManagerOf = {
  /** The manager alone, or the platform admins standing in. */
  ids: string[];
  /** True where nobody could be named and `ids` are the platform admins. */
  missing: boolean;
};

/** Reports to first, then the org chart; active accounts only, never themselves. */
export async function managerOf(userId: string): Promise<ManagerOf> {
  const rows = (await db.execute<{ id: string }>(sql`
    select m.id from users u join users m on m.id = u.reports_to_id
    where u.id = ${userId} and m.active and m.id <> u.id`)) as unknown as { id: string }[];
  if (rows[0]) return { ids: [rows[0].id], missing: false };

  const charted = await lineManagerFor(userId).catch((err) => {
    console.error("[notification-recipients] org chart lookup failed", err);
    return null;
  });
  if (charted && charted !== userId && (await activeIds([charted])).size) {
    return { ids: [charted], missing: false };
  }
  return { ids: await platformAdminIds(), missing: true };
}

/**
 * Each customer's sales manager (the account's own seat), and the customers
 * that have none who can be told — no seat, a name with no account, or an
 * account that is switched off.
 */
export async function salesManagersOf(customerIds: readonly string[]): Promise<{
  byManager: Map<string, string[]>;
  unmanaged: string[];
}> {
  const byManager = new Map<string, string[]>();
  const unmanaged: string[] = [];
  if (!customerIds.length) return { byManager, unmanaged };
  const rows = (await db.execute<{ id: string; managerId: string | null }>(sql`
    select c.id, m.id as "managerId"
      from customers c
      left join users m on m.id = c.sales_manager_id and m.active
     where c.id in (${sql.join(
       customerIds.map((id) => sql`${id}`),
       sql`, `,
     )})`)) as unknown as { id: string; managerId: string | null }[];
  for (const r of rows) {
    if (!r.managerId) unmanaged.push(r.id);
    else byManager.set(r.managerId, [...(byManager.get(r.managerId) ?? []), r.id]);
  }
  return { byManager, unmanaged };
}

/**
 * One request over several customers, as one entry per person: each sales
 * manager counts their own, and platform admins count the ones with nobody.
 */
export async function customerRequestRecipients(
  customerIds: readonly string[],
  wording: (what: string) => { title: string; body: string; kind?: string; href: string },
): Promise<({ userId: string } & ReturnType<typeof wording>)[]> {
  const { byManager, unmanaged } = await salesManagersOf(customerIds);
  const admins = unmanaged.length ? await platformAdminIds() : [];
  const count = (n: number) => `${n} customer${n === 1 ? "" : "s"}`;
  return [...new Set([...byManager.keys(), ...admins])].map((userId) => {
    const own = byManager.get(userId)?.length ?? 0;
    const orphaned = admins.includes(userId) ? unmanaged.length : 0;
    const parts = [
      own ? `${count(own)} of yours` : "",
      orphaned ? `${count(orphaned)} with ${NO_MANAGER.toLowerCase()}` : "",
    ].filter(Boolean);
    return { userId, ...wording(parts.join(" and ")) };
  });
}

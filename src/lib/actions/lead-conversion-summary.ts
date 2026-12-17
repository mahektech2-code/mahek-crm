"use server";

import { and, asc, eq, isNotNull } from "drizzle-orm";
import { db } from "@/db";
import { customers, orders, users } from "@/db/schema";
import { requireUser } from "@/lib/auth";
import { stampDate } from "@/lib/format";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { assertLeadInScope } from "@/lib/services/lead-scope";
import { leadRow } from "@/lib/services/lead-service";

export type ConversionSummary = {
  name: string;
  code: string | null;
  firstOrder: string | null;
  convertedOn: string;
  source: string | null;
  owner: string | null;
  relationshipOwner: string | null;
};

/** What the lead became, for the card on its record. Null while it is still a lead. */
export async function conversionSummary(customerId: string): Promise<Result<ConversionSummary | null>> {
  try {
    await requireUser();
    const lead = await leadRow(customerId);
    if (!lead) return err("That lead is not on MahekOne.", "not_found");
    await assertLeadInScope(customerId, lead);
    const [c] = await db.select().from(customers).where(eq(customers.id, customerId)).limit(1);
    if (!c || c.kind !== "customer" || !c.leadConvertedAt) return ok(null);
    const [first] = await db
      .select({ orderNo: orders.orderNo, ref: orders.externalRef })
      .from(orders)
      .where(and(eq(orders.customerId, customerId), isNotNull(orders.approvedAt)))
      .orderBy(asc(orders.approvedAt))
      .limit(1);
    const nameOf = async (id: string | null) =>
      id ? ((await db.select({ name: users.name }).from(users).where(eq(users.id, id)).limit(1))[0]?.name ?? null) : null;
    return ok({
      name: c.name,
      code: c.customerCode,
      firstOrder: first?.orderNo ?? first?.ref ?? null,
      convertedOn: stampDate(c.leadConvertedAt),
      source: c.leadSource,
      owner: await nameOf(c.ownerId),
      relationshipOwner: (await nameOf(c.relationshipOwnerId)) ?? (await nameOf(c.salesAmId)),
    });
  } catch (e) {
    return fromThrown(e);
  }
}

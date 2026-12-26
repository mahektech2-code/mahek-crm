import "server-only";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { customers, erpOrderRatings } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { notifyEvent } from "@/lib/notify-event";
import { createComplaint } from "@/lib/services/complaint-create";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import type { ErpContext } from "./access";
import { cleanRating, complaintCategoryForRating, ratingReasonLabel, tellsAsLow } from "./engines/order-rating";
import { ratingTarget } from "./order-tracking";
import { erpAudit, erpId } from "./server";

/* ---------------------------------------------------------------------------
 * RATE OUR SERVICE, wired to data. Rules in engines/order-rating.ts.
 *
 * `submitRating` is reached from a public page with no sign-in: the token is
 * the only key, so it re-reads whether this link may rate this order at this
 * moment rather than trusting anything the page drew.
 * ------------------------------------------------------------------------- */

export async function submitRating(token: string, raw: unknown, now: Date = new Date()): Promise<Result<{ stars: number }>> {
  const target = await ratingTarget(token, now);
  if (!target) return err("This order cannot be rated.", "rule_violation");
  if (target.mode === "read") return err("This rating can no longer be changed.", "rule_violation");
  const cfg = await getConfig();
  const lowStars = cfg["erp.rating.lowStars"];
  const input = cleanRating(raw, lowStars);
  if ("error" in input) return err(input.error, "validation");

  const before = target.existing?.stars ?? null;
  const editFrom = new Date(now.getTime() - cfg["erp.rating.editHours"] * 3600_000);
  /* One row per order, and the edit window is in the statement, so two taps cannot write two or reopen a closed one. */
  const rows = await db
    .insert(erpOrderRatings)
    .values({ id: erpId("orat"), orderNo: target.orderNo, customerId: target.billingId, stars: input.stars, reasons: input.reasons, comment: input.comment, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: erpOrderRatings.orderNo,
      set: { stars: input.stars, reasons: input.reasons, comment: input.comment, updatedAt: now },
      setWhere: gt(erpOrderRatings.createdAt, editFrom),
    })
    .returning({ id: erpOrderRatings.id });
  if (!rows.length) return err("This rating can no longer be changed.", "rule_violation");

  if (tellsAsLow(input.stars, before, lowStars)) {
    await tellLowRating(target.orderNo, target.billingId, input).catch((e) => console.error("[order-rating] low rating not told", target.orderNo, e));
  }
  return ok({ stars: input.stars });
}

/** The ERP admins; where nobody holds that level, the Admin Console admins, so a low rating is never lost. */
async function lowRatingRecipients(): Promise<{ ids: string[]; fallback: boolean }> {
  const holders = async (app: "erp" | "admin") =>
    (
      (await db.execute(sql`
        select u.id from app_access aa join users u on u.id = aa.user_id
         where aa.app::text = ${app} and aa.role = 'admin' and u.active
      `)) as unknown as { id: string }[]
    ).map((r) => r.id);
  const erp = await holders("erp");
  return erp.length ? { ids: erp, fallback: false } : { ids: await holders("admin"), fallback: true };
}

async function tellLowRating(orderNo: number, customerId: string, r: { stars: number; reasons: string[]; comment: string | null }): Promise<void> {
  const [c] = await db.select({ name: customers.name }).from(customers).where(eq(customers.id, customerId));
  const { ids, fallback } = await lowRatingRecipients();
  if (!ids.length) return;
  const title = `Low rating · ${r.stars} of 5 · Order ${orderNo}`;
  const why = r.reasons.map(ratingReasonLabel).join(", ");
  const body = [`${c?.name ?? "The customer"}${why ? `: ${why}.` : " gave a low rating."}`, r.comment ? `“${r.comment}”` : null].filter(Boolean).join(" ");
  /* An Admin Console admin may not hold the ERP, whose bell and screen a link would need: theirs is general and carries the words. */
  const message = fallback ? ({ title, body, kind: "warn", general: true } as const) : ({ title, body, kind: "warn", href: "/erp/transport?view=ratings" } as const);
  await notifyEvent("erp.rating.low", { message, to: { admins: ids } });
}

/* ============================================================ staff */

export type RatingRow = {
  id: string;
  orderNo: number;
  customer: string;
  stars: number;
  reasons: string[];
  comment: string | null;
  at: string;
  low: boolean;
  /** The delivery was undone after the customer rated it. */
  reopened: boolean;
  complaintId: string | null;
};

/** The ratings, newest first: the whole list for Logistics, or one order's for its tracking tab. */
export async function listRatings(opts: { orderNo?: number; limit?: number } = {}): Promise<RatingRow[]> {
  const cfg = await getConfig();
  const rows = (await db.execute(sql`
    select r.id, r.order_no as "orderNo", c.name as customer, r.stars, r.reasons, r.comment, r.created_at as at, r.complaint_id as "complaintId",
           not exists (select 1 from erp_order_milestones m where m.order_no = r.order_no and m.step = 'delivered' and m.withdrawn_at is null) as reopened
      from erp_order_ratings r join customers c on c.id = r.customer_id
     ${opts.orderNo === undefined ? sql`` : sql`where r.order_no = ${opts.orderNo}`}
     order by r.created_at desc, r.id desc
     limit ${opts.limit ?? 500}
  `)) as unknown as (Omit<RatingRow, "at" | "low"> & { at: Date | string })[];
  return rows.map((r) => ({
    ...r,
    orderNo: Number(r.orderNo),
    stars: Number(r.stars),
    reasons: (r.reasons ?? []).map(ratingReasonLabel),
    at: new Date(r.at).toISOString(),
    low: Number(r.stars) <= cfg["erp.rating.lowStars"],
    reopened: !!r.reopened,
  }));
}

/** A person's decision, once per rating: the low rating becomes a complaint on the customer's record. */
export async function raiseRatingComplaint(ctx: ErpContext, ratingId: string): Promise<Result<{ complaintId: string }>> {
  const cfg = await getConfig();
  try {
    const res = await db.transaction(async (tx): Promise<Result<{ complaintId: string; orderNo: number }>> => {
      const [r] = await tx.select().from(erpOrderRatings).where(eq(erpOrderRatings.id, ratingId)).for("update");
      if (!r) return err("That rating is gone.", "not_found");
      if (r.stars > cfg["erp.rating.lowStars"]) return err("A complaint is raised from a low rating only.", "rule_violation");
      if (r.complaintId) return err("A complaint has already been raised for this rating.", "conflict");
      const why = r.reasons.map(ratingReasonLabel).join(", ");
      const complaintId = await createComplaint(
        {
          customerId: r.customerId,
          loggedById: ctx.user.id,
          loggedByName: ctx.user.name,
          category: complaintCategoryForRating(r.reasons),
          description: `Customer rated order ${r.orderNo} ${r.stars} of 5.${why ? ` ${why}.` : ""}${r.comment ? ` Their words: “${r.comment}”` : ""}`,
        },
        tx,
      );
      await tx.update(erpOrderRatings).set({ complaintId }).where(and(eq(erpOrderRatings.id, r.id), isNull(erpOrderRatings.complaintId)));
      return ok({ complaintId, orderNo: r.orderNo });
    });
    if (!res.ok) return res;
    await erpAudit(ctx, "erp.rating.complaint", "erp_order", String(res.data.orderNo), null, { rating: ratingId, complaint: res.data.complaintId });
    return ok({ complaintId: res.data.complaintId }, `Complaint raised for order ${res.data.orderNo} · on the customer's CRM record too`);
  } catch (e) {
    return fromThrown(e);
  }
}

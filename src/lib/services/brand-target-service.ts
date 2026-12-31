import "server-only";

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";

import { db } from "@/db";
import { matchKey } from "@/lib/catalogue";
import { addMonths } from "@/lib/business-date";
import { orderCountsSql } from "@/lib/order-status";
import { loadCatalogue, orderLinesOf } from "@/lib/services/performance-service";
import { upliftedMillilitres } from "@/lib/engines/brand-target";

/* ---------------------------------------------------------------------------
 * Litres by brand line, per customer per month.
 *
 * Achieved is read off the SAME bills the rupee target is measured by (bill
 * date, counting orders), and each bill's quantities off its order's lines. A
 * line the catalogue cannot match to a brand line adds no litres.
 *
 * These reads trust the ids they are given: callers narrow them by scope.
 * ------------------------------------------------------------------------- */

export type BrandLine = {
  brandId: string;
  brand: string;
  /** Asked this month, 0 where nothing is. */
  target: number;
  /** Billed this month. */
  achieved: number;
  /** Billed in each of the three months before, newest first. */
  trailing: number[];
  /** The pack this customer mostly buys the line in. */
  pack: number | null;
};

export async function brandCatalogue(): Promise<{ id: string; name: string }[]> {
  const rows = await db.execute<{ id: string; name: string }>(
    sql`select id, name from product_brands where active order by name`,
  );
  return rows.map((r) => ({ id: r.id, name: r.name }));
}

const inList = (ids: string[]) => sql`(${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`;

export async function brandLinesFor(
  customerIds: string[],
  period: string,
): Promise<Record<string, BrandLine[]>> {
  if (!customerIds.length) return {};
  const [year, month] = period.split("-").map(Number);
  const from = `${addMonths(period, -3)}-01`;
  const to = `${addMonths(period, 1)}-01`;

  const [catalogue, skuRows, brandRows, orderRows, targetRows] = await Promise.all([
    loadCatalogue(),
    db.execute<{ id: string; brand_id: string }>(sql`select id, brand_id from products where brand_id is not null`),
    db.execute<{ id: string; name: string }>(sql`select id, name from product_brands`),
    db.execute<{ customer_id: string; m: string; line_items: unknown; call_id: string | null }>(sql`
      select distinct b.customer_id, to_char(b.bill_date, 'YYYY-MM') as m, o.id, o.line_items, o.call_id
        from bills b join orders o on o.id = b.order_id
       where b.customer_id in ${inList(customerIds)}
         and b.bill_date >= ${from}::date and b.bill_date < ${to}::date
         and ${orderCountsSql("o")}
    `),
    db.execute<{ customer_id: string; brand_id: string; millilitres: string }>(sql`
      select customer_id, brand_id, millilitres::text as millilitres
        from customer_brand_targets
       where customer_id in ${inList(customerIds)} and year = ${year} and month = ${month}
    `),
  ]);

  const callIds = orderRows.filter((r) => r.call_id && !Array.isArray(r.line_items)).map((r) => r.call_id as string);
  const crmLines = callIds.length
    ? await db.execute<{ interaction_id: string; product_id: string; quantity: number }>(sql`
        select interaction_id, product_id, quantity from interaction_product_lines
         where interaction_id in ${inList(callIds)}
      `)
    : [];
  const crmByCall = new Map<string, { product_id: string; quantity: number }[]>();
  for (const l of crmLines) crmByCall.set(l.interaction_id, [...(crmByCall.get(l.interaction_id) ?? []), l]);

  const brandOfProduct = new Map(skuRows.map((r) => [r.id, r.brand_id]));
  const brandName = new Map(brandRows.map((r) => [r.id, r.name]));
  const by = new Map<string, Map<string, BrandLine & { packs: Map<number, number> }>>();
  const lineOf = (customerId: string, brandId: string) => {
    let lines = by.get(customerId);
    if (!lines) by.set(customerId, (lines = new Map()));
    let line = lines.get(brandId);
    if (!line) {
      line = { brandId, brand: brandName.get(brandId) ?? "Unknown", target: 0, achieved: 0, trailing: [0, 0, 0], pack: null, packs: new Map() };
      lines.set(brandId, line);
    }
    return line;
  };

  const months = [1, 2, 3].map((i) => addMonths(period, -i));
  for (const row of orderRows) {
    for (const l of orderLinesOf(row, crmByCall)) {
      const facts =
        (l.productId ? catalogue.byId.get(l.productId) : undefined) ??
        (l.product ? catalogue.byName.get(matchKey(l.product)) : undefined);
      const brandId = facts ? brandOfProduct.get(facts.productId) : undefined;
      if (!facts?.millilitresPerCan || !brandId) continue;
      const ml = Math.round(l.quantity * facts.millilitresPerCan);
      const line = lineOf(row.customer_id, brandId);
      if (row.m === period) line.achieved += ml;
      else line.trailing[months.indexOf(row.m)] += ml;
      line.packs.set(facts.millilitresPerCan, (line.packs.get(facts.millilitresPerCan) ?? 0) + ml);
    }
  }
  for (const t of targetRows) lineOf(t.customer_id, t.brand_id).target = Number(t.millilitres);

  const out: Record<string, BrandLine[]> = {};
  for (const [customerId, lines] of by) {
    out[customerId] = [...lines.values()]
      .map(({ packs, ...line }) => ({
        ...line,
        pack: [...packs.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
      }))
      .sort((a, b) => b.target - a.target || b.achieved - a.achieved || a.brand.localeCompare(b.brand));
  }
  return out;
}

/** The month's litre targets for one account, replaced as a whole. */
export async function replaceBrandTargets(
  customerId: string,
  period: string,
  lines: { brandId: string; millilitres: number }[],
  userId: string,
): Promise<void> {
  const [year, month] = period.split("-").map(Number);
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`delete from customer_brand_targets where customer_id = ${customerId} and year = ${year} and month = ${month}`,
    );
    for (const l of lines) {
      if (l.millilitres <= 0) continue;
      await tx.execute(sql`
        insert into customer_brand_targets (id, customer_id, year, month, brand_id, millilitres, set_by_id)
        values (${`cbt_${randomUUID().slice(0, 12)}`}, ${customerId}, ${year}, ${month}, ${l.brandId}, ${Math.round(l.millilitres)}, ${userId})
      `);
    }
  });
}

/**
 * The bulk update's litre half: an account with no litre target for the month
 * starts from its own recent average, lifted. One somebody typed is left alone.
 */
export async function fillBrandTargets(
  customerIds: string[],
  period: string,
  percent: number,
  userId: string,
): Promise<void> {
  const lines = await brandLinesFor(customerIds, period);
  for (const [customerId, own] of Object.entries(lines)) {
    if (own.some((l) => l.target > 0)) continue;
    const next = own
      .map((l) => ({ brandId: l.brandId, millilitres: upliftedMillilitres(l.trailing, percent, l.pack) }))
      .filter((l) => l.millilitres > 0);
    if (next.length) await replaceBrandTargets(customerId, period, next, userId);
  }
}

/** Brand lines added up over many accounts, for the tiles above the table. */
export async function brandSummaryFor(customerIds: string[], period: string) {
  const by = new Map<string, { brandId: string; brand: string; target: number; achieved: number; customers: number }>();
  for (const lines of Object.values(await brandLinesFor(customerIds, period))) {
    for (const l of lines) {
      if (!l.target && !l.achieved) continue;
      const row = by.get(l.brandId) ?? { brandId: l.brandId, brand: l.brand, target: 0, achieved: 0, customers: 0 };
      row.target += l.target;
      row.achieved += l.achieved;
      row.customers += 1;
      by.set(l.brandId, row);
    }
  }
  return [...by.values()].sort((a, b) => b.target - a.target || b.achieved - a.achieved);
}

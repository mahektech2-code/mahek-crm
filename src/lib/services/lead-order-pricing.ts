import "server-only";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { customerDistributors, customers, erpOrderDetails, erpProductPacking, finishedGoods, products } from "@/db/schema";
import { billFigures, orderType } from "@/lib/erp/engines/sales";
import { shopRates } from "@/lib/services/price-list-service";

/* ---------------------------------------------------------------------------
 * A lead's first order is priced by the BILLING shop's price list and by
 * nothing else: no typed value, no fallback rate. A line with no valid rate
 * says "Price not available" and the order cannot be confirmed.
 *
 * The money is the ERP's own bill arithmetic (`billFigures`), so this order is
 * worth here what the ERP will say it is worth: a drum by the LITRE, everything
 * else by the can, and GST at the ERP order line's own default.
 * ------------------------------------------------------------------------- */

/** What an ERP order line carries until billing says otherwise — read off the column, not typed again. */
const ERP_GST_BP = Number(erpOrderDetails.gstBp.default);

export type LeadOrderLineQuote = {
  productId: string;
  name: string;
  qtyCans: number;
  rateExGstPaise: number | null;
  /** A drum is priced by the litre, everything else by the can. */
  rateUnit: "can" | "litre";
  gstBp: number;
  /** Before GST. Null where there is no valid rate. */
  netPaise: number | null;
  /** GST included. Null where there is no valid rate. */
  amountPaise: number | null;
  problem: string | null;
};

export type LeadOrderQuote = {
  billingId: string | null;
  lines: LeadOrderLineQuote[];
  netPaise: number;
  totalPaise: number;
  /** Why it cannot be confirmed, or null. */
  refusal: string | null;
};

export async function quoteLeadOrder(
  customerId: string,
  asked: { productId: string; qtyCans: number }[],
  onDate: string,
): Promise<LeadOrderQuote> {
  const empty = (refusal: string): LeadOrderQuote => ({ billingId: null, lines: [], netPaise: 0, totalPaise: 0, refusal });
  if (!asked.length) return empty("Add at least one product.");
  if (new Set(asked.map((l) => l.productId)).size !== asked.length) return empty("A product is on the order twice. Put its cans on one line.");

  const [shop] = await db
    .select({ thirdParty: customers.thirdParty, salesType: customers.leadSalesType })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  if (!shop) return empty("That lead is not on MahekOne.");

  /* A shop we deliver to and do not bill is priced and billed by its distributor. */
  let billingId = customerId;
  if (shop.thirdParty || shop.salesType === "third_party") {
    const [d] = await db
      .select({ id: customerDistributors.distributorCustomerId })
      .from(customerDistributors)
      .where(eq(customerDistributors.customerId, customerId))
      .orderBy(desc(customerDistributors.isPrimary))
      .limit(1);
    if (!d) return empty("Name the distributor who bills this shop first.");
    billingId = d.id;
  }

  const ids = asked.map((l) => l.productId);
  const [found, priced] = await Promise.all([
    db
      .select({ id: products.id, name: products.name, ml: products.millilitresPerCan, fgMl: finishedGoods.millilitres, boxType: erpProductPacking.boxType })
      .from(products)
      .leftJoin(finishedGoods, eq(finishedGoods.id, products.finishedGoodId))
      .leftJoin(erpProductPacking, eq(erpProductPacking.productId, products.id))
      .where(and(inArray(products.id, ids), eq(products.active, true))),
    shopRates(billingId, ids, onDate, Object.fromEntries(asked.map((l) => [l.productId, l.qtyCans]))),
  ]);
  const skus = new Map(found.map((p) => [p.id, p]));

  const lines = asked.map((l): LeadOrderLineQuote => {
    const sku = skus.get(l.productId);
    const r = priced.rates[l.productId];
    const rate = sku && r?.offered && Number(r.rateExGstPaise) > 0 ? Number(r.rateExGstPaise) : null;
    const type = orderType(sku?.boxType ?? null);
    const litresPerCan = Number(sku?.ml ?? sku?.fgMl ?? 0) / 1000;
    const bill = billFigures({ type, qtyCans: l.qtyCans, litresPerCan, ratePaise: rate, discountBp: null, transportCostPaise: 0, gstBp: ERP_GST_BP });
    /* A drum with no size recorded would multiply to nothing: not a price. */
    const valued = rate != null && !!bill.finalPaise;
    return {
      productId: l.productId,
      name: sku?.name ?? "Product",
      qtyCans: l.qtyCans,
      rateExGstPaise: valued ? rate : null,
      rateUnit: type === "Drum" ? "litre" : "can",
      gstBp: ERP_GST_BP,
      netPaise: valued ? bill.amountPaise : null,
      amountPaise: valued ? bill.finalPaise : null,
      problem: !sku ? "Not in the active catalogue" : !valued ? "Price not available" : null,
    };
  });
  const bad = lines.find((l) => l.problem);
  return {
    billingId,
    lines,
    netPaise: lines.reduce((n, l) => n + (l.netPaise ?? 0), 0),
    totalPaise: lines.reduce((n, l) => n + (l.amountPaise ?? 0), 0),
    refusal: bad ? `${bad.name}: ${bad.problem}. Accounts need to add a valid rate or you need to pick another product.` : null,
  };
}

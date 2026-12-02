import "server-only";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { calls, interactionProductLines, products } from "@/db/schema";
import { orderProducts, type OrderItem, type OrderProducts } from "@/lib/order-lines";

/* ---------------------------------------------------------------------------
 * THE PRODUCTS ON AN ORDER — the one reading every CRM screen shares.
 *
 * An order's products live in one of three places, taken in this order:
 *
 *   1. the order's own lines (`orders.line_items`): the ERP, the order sheet,
 *      the field app, and a TeleCRM order once the Order Hub rewrites it;
 *   2. its temporary order's lines in the Order Hub (`erp_order_intake_lines`);
 *   3. the lines saved on the call that took it (`interaction_product_lines`).
 *
 * WHICH of them may be shown, and under what words, is `orderProducts` in
 * `lib/order-lines.ts` — this only fetches.
 *
 * Reads by ids the CALLER has already scoped: it narrows nothing itself.
 * ------------------------------------------------------------------------- */

const list = (xs: string[]) => sql.join(xs.map((x) => sql`${x}`), sql`, `);

type OrderFacts = {
  id: string;
  status: string;
  erpBook: boolean;
  hasIntake: boolean;
  own: OrderItem[] | null;
  to: OrderItem[] | null;
};

const intakeItems = (intake: string) => sql`
  (select json_agg(json_build_object('product', p.name, 'cans', l.qty_cans) order by l.position)
     from erp_order_intake_lines l join products p on p.id = l.sku_id
    where l.intake_id = ${sql.raw(intake)}.id)`;

async function readOrders(ids: string[]): Promise<OrderFacts[]> {
  if (!ids.length) return [];
  /* `own` is null where there is no list and `[]` where the list is empty —
     two different facts. `numeric`, because the sheet writes part cans. */
  return (await db.execute(sql`
    select o.id, o.status::text as status,
           (o.source::text = 'erp' or coalesce(o.external_ref, '') like 'ERP-%') as "erpBook",
           exists (select 1 from erp_order_intakes i where i.origin_order_id = o.id) as "hasIntake",
           case when jsonb_typeof(o.line_items) = 'array' then coalesce(
             (select json_agg(json_build_object('product', coalesce(l.value->>'product', ''), 'cans', (l.value->>'quantity')::numeric))
                from jsonb_array_elements(o.line_items) l), '[]'::json) end as own,
           (select ${intakeItems("i")} from erp_order_intakes i where i.origin_order_id = o.id) as "to"
      from orders o
     where o.id in (${list(ids)})`)) as unknown as OrderFacts[];
}

/**
 * `ids` are `orders` ids. A temporary order's id is accepted too, for the one
 * timeline entry that names the TO rather than the order (a declined TO). An id
 * that is neither is absent from the answer.
 */
export async function orderProductsFor(ids: string[]): Promise<Map<string, OrderProducts>> {
  const out = new Map<string, OrderProducts>();
  const wanted = [...new Set(ids)];
  if (!wanted.length) return out;

  const intakes = (await db.execute(sql`
    select i.id, i.status, i.origin_order_id as "originOrderId", ${intakeItems("i")} as items
      from erp_order_intakes i
     where i.id in (${list(wanted)})`)) as unknown as {
    id: string;
    status: string;
    originOrderId: string | null;
    items: OrderItem[] | null;
  }[];
  const orderIds = [...new Set([...wanted, ...intakes.flatMap((i) => i.originOrderId ?? [])])];
  const facts = await readOrders(orderIds);

  /* The call's lines, in ONE query for every order that may need them: nothing
     indexes `calls.order_id`, so asking once per order would read the calls
     table once per order. A cancelled order and an emptied ERP list never ask. */
  const needCall = facts
    .filter((o) => o.status !== "cancelled" && !(o.erpBook && o.own && !o.own.length) && !o.own?.length && !o.to?.length)
    .map((o) => o.id);
  const called = new Map<string, OrderItem[]>();
  if (needCall.length) {
    const rows = await db
      .select({ orderId: calls.orderId, product: products.name, cans: interactionProductLines.quantity })
      .from(calls)
      .innerJoin(interactionProductLines, eq(interactionProductLines.interactionId, calls.id))
      .innerJoin(products, eq(products.id, interactionProductLines.productId))
      .where(inArray(calls.orderId, needCall))
      .orderBy(products.name);
    for (const r of rows) called.set(r.orderId!, [...(called.get(r.orderId!) ?? []), { product: r.product, cans: r.cans }]);
  }
  for (const o of facts) out.set(o.id, orderProducts({ ...o, call: called.get(o.id) ?? null }));

  for (const i of intakes) {
    const order = i.originOrderId ? out.get(i.originOrderId) : undefined;
    out.set(
      i.id,
      order ??
        /* A temporary order with no order row behind it: still only a request. */
        orderProducts({
          status: i.status === "declined" || i.status === "cancelled" ? i.status : "pending_approval",
          erpBook: false,
          hasIntake: true,
          own: null,
          to: i.items,
          call: null,
        }),
    );
  }
  return out;
}

/** The order a timeline row is about: `<orderId>` or `<orderId>:edit:…`. */
export function orderIdOfEvent(sourceRecordId: string | null): string | null {
  return sourceRecordId ? sourceRecordId.split(":")[0] : null;
}

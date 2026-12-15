import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { matchKey } from "@/lib/catalogue";
import { matchSheetCosting, type CostLine, type SheetCostRow } from "./engines/sheet-costing";

/**
 * The order sheet's "Extra Expenses" onto the ERP lines nobody has entered
 * one on — `erp_order_details.extra_expenses_paise`. That column is how the
 * sheet recorded PAID freight, line by line; left unread, every one of those
 * lines sat in Logistics → Transport expenses → Bill to enter as freight
 * nobody had paid for.
 *
 * "Transportation Cost" is a different figure and is deliberately not read.
 *
 * The match is `matchSheetCosting`'s — order number, product and cans, and
 * only where the sheet names ONE amount — read from the staged copy of the
 * tab (`sheet_order_rows.raw`), never from Google.
 *
 * IT FILLS A BLANK AND NEVER CORRECTS ONE. A line that already carries an
 * extra expense was given it by a person in the ERP, and that stands; a
 * difference is counted and reported, not written.
 *
 * A LINE ALREADY ON A TRANSPORT BILL IS LEFT ALONE. Its freight is that bill's
 * share; adding the sheet's figure on top would put the same freight into its
 * costing twice. Those are counted and reported too.
 *
 * The bill's transport record carries the sum of its lines' extras, written
 * only where it is blank — the figure `setExtraExpenses` keeps there.
 */
export type SheetExtraReport = {
  dryRun: boolean;
  /** Dispatched lines with no extra expense yet. */
  candidates: number;
  matched: number;
  ambiguous: number;
  /** Matched, but the line is already on a transport bill (or the old Trips & freight tab). */
  onBill: number;
  /** Lines that already carry an extra expense different from the sheet's. */
  differs: number;
  written: number;
  writtenPaise: number;
  examples: string[];
};

const BATCH = 1000;

export async function backfillSheetExtraExpenses(opts: { dryRun?: boolean } = {}): Promise<SheetExtraReport> {
  const dryRun = !!opts.dryRun;
  const [lines, rows, names] = await Promise.all([
    db.execute<{ id: string; order_no: number; sku_id: string; qty_cans: number; stored: string | null; on_bill: boolean; bill_no: string | null }>(sql`
      select o.id, o.order_no, o.sku_id, o.qty_cans, d.extra_expenses_paise::text as stored,
             (exists (select 1 from erp_freight_bill_lines bl where bl.order_id = o.id and bl.live)
              or exists (select 1 from erp_transport_allocations a where a.transport_id = d.transport_id and not a.reversed)) as on_bill,
             coalesce(o.tally_bill_no, '') as bill_no
        from erp_orders o
        join erp_order_details d on d.order_id = o.id
       where d.dispatch_date is not null and o.status <> 'Cancel'`),
    db.execute<{ order_number: string | null; description: string | null; cans: number | null; extra: string | null }>(sql`
      select order_number, description, cans, raw->>'Extra Expenses' as extra
        from sheet_order_rows
       where status <> 'withdrawn' and coalesce(raw->>'Extra Expenses', '') <> ''`),
    db.execute<{ product_id: string; name: string; alias: boolean }>(sql`
      select id as product_id, name, false as alias from products
      union all
      select product_id, name, true as alias from product_aliases`),
  ]);

  /* A SKU's own name wins over an alias that happens to normalise the same. */
  const productOf = new Map<string, string>();
  for (const n of names) if (!n.alias) productOf.set(matchKey(n.name), n.product_id);
  for (const n of names) if (n.alias && !productOf.has(matchKey(n.name))) productOf.set(matchKey(n.name), n.product_id);

  const sheet: SheetCostRow[] = rows.map((r) => ({
    orderNo: /^\d+$/.test(String(r.order_number ?? "").trim()) ? Number(String(r.order_number).trim()) : null,
    productId: r.description ? (productOf.get(matchKey(r.description)) ?? null) : null,
    cans: r.cans == null ? null : Number(r.cans),
    cost: r.extra,
  }));
  const candidates: CostLine[] = lines.map((l) => ({ id: l.id, orderNo: Number(l.order_no), productId: l.sku_id, cans: Number(l.qty_cans) }));
  const m = matchSheetCosting(candidates, sheet);
  const lineById = new Map(lines.map((l) => [l.id, l]));

  const changes: { id: string; e: number }[] = [];
  let onBill = 0;
  let differs = 0;
  let writtenPaise = 0;
  const examples: string[] = [];
  const label = (id: string) => {
    const l = lineById.get(id)!;
    return `order ${l.order_no}${l.bill_no ? ` · ${l.bill_no}` : ""} · ${l.qty_cans} cans`;
  };
  for (const [id, paise] of m.costs) {
    const l = lineById.get(id)!;
    if (l.stored != null) {
      if (Number(l.stored) !== paise) {
        differs += 1;
        if (examples.length < 15) examples.push(`  kept ERP figure ₹${Number(l.stored) / 100} (sheet ₹${paise / 100}): ${label(id)}`);
      }
      continue;
    }
    if (l.on_bill) {
      onBill += 1;
      if (examples.length < 15) examples.push(`  on a transport bill already, sheet ₹${paise / 100} not added: ${label(id)}`);
      continue;
    }
    changes.push({ id, e: paise });
    writtenPaise += paise;
  }

  if (!dryRun) {
    for (let i = 0; i < changes.length; i += BATCH) {
      const chunk = changes.slice(i, i + BATCH);
      await db.transaction(async (tx) => {
        await tx.execute(sql`
          update erp_order_details d
             set extra_expenses_paise = v.e, updated_at = now()
            from jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) as v(id text, e bigint)
           where d.order_id = v.id and d.extra_expenses_paise is null`);
        await tx.execute(sql`
          update erp_transports t
             set extra_expense_paise = s.total
            from (select d.transport_id, sum(d.extra_expenses_paise)::bigint as total
                    from erp_order_details d
                   where d.transport_id in (select d2.transport_id from erp_order_details d2
                                             where d2.order_id in (select v.id from jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) as v(id text, e bigint)))
                   group by d.transport_id) s
           where t.id = s.transport_id and t.extra_expense_paise is null`);
      });
    }
  }

  return {
    dryRun,
    candidates: lines.filter((l) => l.stored == null).length,
    matched: m.costs.size,
    ambiguous: m.ambiguous.length,
    onBill,
    differs,
    written: changes.length,
    writtenPaise,
    examples: [...examples, ...m.ambiguous.slice(0, 5).map((id) => `  ambiguous in the sheet: ${label(id)}`)],
  };
}

/**
 * WHAT THE SHEET SAYS THESE LINES' PAID FREIGHT WAS, for the Enter-the-bill
 * dialog to offer as the amount. The same match the job makes — order number,
 * product and cans, and only where the sheet names ONE amount — but over just
 * these lines' orders, so opening a trip reads a handful of rows and not the
 * whole tab. A line the sheet does not name, or names twice, is simply absent:
 * the dialog leaves its amount for a person rather than guess.
 */
export async function sheetExtraForLines(lineIds: string[]): Promise<Map<string, number>> {
  const ids = [...new Set(lineIds)].filter(Boolean);
  if (!ids.length) return new Map();
  const orderNos = [
    ...new Set(
      (await db.execute<{ order_no: number }>(sql`select distinct order_no from erp_orders where id in ${ids}`)).map((r) => Number(r.order_no)),
    ),
  ];
  if (!orderNos.length) return new Map();
  const [lines, rows, names] = await Promise.all([
    /* Every dispatched line of those orders, as the job sees them: the match is unique among them or it is not made. */
    db.execute<{ id: string; order_no: number; sku_id: string; qty_cans: number }>(sql`
      select o.id, o.order_no, o.sku_id, o.qty_cans
        from erp_orders o
        join erp_order_details d on d.order_id = o.id
       where d.dispatch_date is not null and o.status <> 'Cancel' and o.order_no in ${orderNos}`),
    db.execute<{ order_number: string | null; description: string | null; cans: number | null; extra: string | null }>(sql`
      select order_number, description, cans, raw->>'Extra Expenses' as extra
        from sheet_order_rows
       where status <> 'withdrawn' and coalesce(raw->>'Extra Expenses', '') <> ''
         and trim(order_number) in ${orderNos.map(String)}`),
    db.execute<{ product_id: string; name: string; alias: boolean }>(sql`
      select id as product_id, name, false as alias from products
      union all
      select product_id, name, true as alias from product_aliases`),
  ]);
  const productOf = new Map<string, string>();
  for (const n of names) if (!n.alias) productOf.set(matchKey(n.name), n.product_id);
  for (const n of names) if (n.alias && !productOf.has(matchKey(n.name))) productOf.set(matchKey(n.name), n.product_id);
  const sheet: SheetCostRow[] = rows.map((r) => ({
    orderNo: /^\d+$/.test(String(r.order_number ?? "").trim()) ? Number(String(r.order_number).trim()) : null,
    productId: r.description ? (productOf.get(matchKey(r.description)) ?? null) : null,
    cans: r.cans == null ? null : Number(r.cans),
    cost: r.extra,
  }));
  const candidates: CostLine[] = lines.map((l) => ({ id: l.id, orderNo: Number(l.order_no), productId: l.sku_id, cans: Number(l.qty_cans) }));
  const wanted = new Set(ids);
  return new Map([...matchSheetCosting(candidates, sheet).costs].filter(([id]) => wanted.has(id)));
}

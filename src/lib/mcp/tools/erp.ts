import "server-only";
import { z } from "zod";
import { erpContextFor, type ErpContext } from "@/lib/erp/access";
import { withReadMemo } from "@/lib/erp/read-memo";
import { erpListLabel } from "@/lib/erp/registry";
import { screenModule } from "@/lib/erp/screens";
import type { ScreenLoad } from "@/lib/erp/server";
import type { CellValue, ColSpec, ListRow } from "@/lib/erp/ui";
import { scopeFor } from "@/lib/erp/window";
import { money } from "@/lib/format";
import { ToolError, capped, defineTool } from "../tool";
import type { ToolContext } from "../tool";

/* ---------------------------------------------------------------------------
 * The ERP, read the way Ask the ERP reads it (`lib/erp/ai-ask.ts`): every
 * answer comes from the SCREEN'S OWN LOADER, run as the person asking. So a
 * list they do not hold is refused, and the rows, the columns their powers
 * reveal (purchase money, cost) and any narrowing the screen applies are
 * exactly what their screen would show them — nothing is read around it.
 * ------------------------------------------------------------------------- */

/** The person's ERP — never a preview: an assistant has no "view as". */
async function erpFor(ctx: ToolContext): Promise<ErpContext> {
  const erp = await erpContextFor(ctx.user);
  if (!erp.level) throw new ToolError("The ERP is not on your account.");
  return erp;
}

const holds = (erp: ErpContext, key: string) => erp.screens.has(key) && !erp.withheld?.has(key);

/**
 * One list's rows as the person's screen would load them. A register is read
 * over the widest window that fits under its row cap, in the order given.
 */
async function load(erp: ErpContext, key: string, today: string, periods: string[]): Promise<ScreenLoad> {
  if (!holds(erp, key)) throw new ToolError(`${erpListLabel(key)} is not on your ERP account.`);
  const mod = screenModule(key);
  if (!mod) throw new ToolError(`${erpListLabel(key)} is not built yet.`);
  let read: ScreenLoad | null = null;
  for (const pd of periods) {
    read = await withReadMemo(() => mod.load(erp, scopeFor(mod.window, { pd, ids: null }, null, today)));
    if (!read.tooWide) return read;
  }
  throw new ToolError(`${erpListLabel(key)} holds too many rows to read at once. Ask about something narrower.`);
}

const REGISTER = ["fy", "90d", "30d", "7d"];

/* Never sent: flags are drawing hints; a map column is a location; phones and emails are contacts, not the answer. */
const SKIP = new Set<ColSpec["t"]>(["f", "map", "ph", "em"]);

function cell(c: ColSpec, v: CellValue | undefined): CellValue {
  if (v == null || v === "") return null;
  if (c.t === "m") {
    const n = Number(v);
    if (!Number.isFinite(n)) return v;
    return n < 0 ? `-${money(-n)}` : money(n);
  }
  return v;
}

/** A row as the assistant reads it: the visible columns by their screen labels. */
function view(spec: ScreenLoad["spec"], r: ListRow): Record<string, CellValue> {
  const out: Record<string, CellValue> = {};
  for (const c of spec.cols) {
    if (SKIP.has(c.t)) continue;
    const v = cell(c, r.v[c.k]);
    if (v != null) out[c.l] = v;
  }
  return out;
}

const has = (v: CellValue | undefined, q?: string | null) => !q || String(v ?? "").toLowerCase().includes(q.toLowerCase());
/** Matches any of the row's values, its title, or a row folded under it. */
const anyHas = (r: ListRow, q?: string | null): boolean =>
  !q || Object.values(r.v).some((v) => has(v, q)) || has(r.title, q) || (r.sub ?? []).some((x) => anyHas(x, q));

const words = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export const erpOrderStatus = defineTool({
  name: "erp_order_status",
  title: "ERP order status",
  description:
    "Find ERP order lines by order number or customer (billing or delivery party) words, this financial year: each line's product, quantity, order status, production, billing and dispatch state, bill number and transporter — the columns the person's ERP Orders screen shows them.",
  apps: ["erp"],
  modules: { erp: ["erp.orders"] },
  write: false,
  input: z.object({ query: z.string().trim().min(2).max(100).describe("An order number or customer name words.") }),
  async run({ query }, ctx) {
    const erp = await erpFor(ctx);
    const { spec, rows } = await load(erp, "orders", ctx.today, REGISTER);
    const hits = rows.filter((r) => anyHas(r, query));
    const out = capped(hits, ctx.maxRows);
    const orders = new Set(hits.map((r) => String(r.v.orderNo ?? r.title ?? r.id))).size;
    return {
      summary: hits.length ? `${words(hits.length, "line")} in ${words(orders, "order")} match "${query}".` : `No ERP order line matches "${query}" this financial year.`,
      data: { lines: out.rows.map((r) => ({ line_id: r.id, ...view(spec, r) })), total: out.total, truncated: out.truncated },
    };
  },
});

const STAGES = { fg: "fgStock", pack: "packStock", sfg: "sfgStock", rm: "rmStock" } as const;
const STAGE_WORDS = { fg: "Finished goods (loose cans)", pack: "Packed (boxes)", sfg: "Semi-finished", rm: "Raw material" } as const;

export const erpStock = defineTool({
  name: "erp_stock",
  title: "ERP stock on hand",
  description:
    "Stock on hand in the ERP for a product, SKU or material by name words, lot by lot and godown by godown, at one or more stages: fg (finished goods in loose cans), pack (boxed), sfg (semi-finished), rm (raw material). Default fg and pack. Only the stages on the person's ERP Stock screen.",
  apps: ["erp"],
  modules: { erp: ["erp.stock"] },
  write: false,
  input: z.object({
    item: z.string().trim().min(2).max(100).describe("Product, SKU or material words."),
    stages: z.array(z.enum(["fg", "pack", "sfg", "rm"])).min(1).max(4).optional(),
    godown: z.string().trim().max(80).optional(),
  }),
  async run({ item, stages, godown }, ctx) {
    const erp = await erpFor(ctx);
    const wanted = stages ?? ["fg", "pack"];
    const open = wanted.filter((s) => holds(erp, STAGES[s]));
    if (!open.length) throw new ToolError("None of those stock lists is on your ERP account.");
    const per = await Promise.all(
      open.map(async (s) => {
        const { spec, rows } = await load(erp, STAGES[s], ctx.today, ["all", "fy", "90d"]);
        const hits = rows.filter((r) => anyHas(r, item) && has(r.v.godown, godown));
        return { stage: STAGE_WORDS[s], spec, hits };
      }),
    );
    const flat = per.flatMap((p) => p.hits.map((r) => ({ stage: p.stage, ...view(p.spec, r) })));
    const out = capped(flat, ctx.maxRows);
    return {
      summary: flat.length ? `${words(flat.length, "stock line")} for "${item}"${godown ? ` at ${godown}` : ""}.` : `No stock matches "${item}"${godown ? ` at ${godown}` : ""}.`,
      data: {
        not_on_your_account: wanted.filter((s) => !open.includes(s)).map((s) => STAGE_WORDS[s]),
        stock: out.rows,
        total: out.total,
        truncated: out.truncated,
      },
    };
  },
});

export const erpDispatches = defineTool({
  name: "erp_dispatches",
  title: "ERP dispatches",
  description:
    "ERP dispatches: 'pending' (default) is every order still to go out, from the Dispatch register — who it is for, what is in it, boxes, weight, when it is due and who carries it; 'dispatched' is billing and dispatch lines over the last 30 days. Optionally narrowed by customer words.",
  apps: ["erp"],
  modules: { erp: ["erp.dispatchRegister", "erp.orders"] },
  write: false,
  input: z.object({
    which: z.enum(["pending", "dispatched"]).optional(),
    customer: z.string().trim().min(2).max(100).optional(),
  }),
  async run({ which, customer }, ctx) {
    const erp = await erpFor(ctx);
    const pending = (which ?? "pending") === "pending";
    const { spec, rows } = pending
      ? await load(erp, "dispatchRegister", ctx.today, ["all"])
      : await load(erp, "orderDetails", ctx.today, ["30d", "7d"]);
    const hits = rows.filter((r) => anyHas(r, customer));
    const out = capped(hits, ctx.maxRows);
    return {
      summary: `${words(hits.length, "line")} ${pending ? "still to go out" : "dispatched in the last 30 days"}${customer ? ` for "${customer}"` : ""}.`,
      data: { which: pending ? "pending" : "dispatched", lines: out.rows.map((r) => view(spec, r)), total: out.total, truncated: out.truncated },
    };
  },
});

const OPEN_PO: Record<string, string> = { toSend: "To send", waiting: "Waiting for goods", part: "Part received" };

export const erpPurchaseOrders = defineTool({
  name: "erp_purchase_orders",
  title: "Open purchase orders",
  description:
    "Open ERP purchase orders — to send, waiting for goods, or part received: supplier, items, where they are delivered, the expected delivery date, how much has arrived, and the PO value where the person may see purchase money. Optionally narrowed by supplier or item words.",
  apps: ["erp"],
  modules: { erp: ["erp.purchaseOrders"] },
  write: false,
  input: z.object({ match: z.string().trim().min(2).max(100).optional().describe("Supplier or item words.") }),
  async run({ match }, ctx) {
    const erp = await erpFor(ctx);
    const { spec, rows } = await load(erp, "purchaseOrders", ctx.today, ["all"]);
    const open = rows.filter((r) => String(r.v.bucket ?? "") in OPEN_PO && anyHas(r, match));
    const out = capped(open, ctx.maxRows);
    return {
      summary: `${words(open.length, "open purchase order")}${match ? ` for "${match}"` : ""}.`,
      data: {
        purchase_orders: out.rows.map((r) => ({ where: OPEN_PO[String(r.v.bucket)], status: r.v.status ?? null, ...view(spec, r) })),
        total: out.total,
        truncated: out.truncated,
      },
    };
  },
});

export const ERP_TOOLS = [erpOrderStatus, erpStock, erpDispatches, erpPurchaseOrders];

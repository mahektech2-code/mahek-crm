"use client";

import * as React from "react";
import { ProductCombobox } from "@/components/products/product-combobox";
import { quoteFirstOrder } from "@/lib/actions/leads";
import { cleanWhole, money } from "@/lib/format";
import type { LeadOrderQuote } from "@/lib/services/lead-order-pricing";

type Row = { key: number; productId: string | null; text: string; cans: string };

export type LeadOrderValue = { lines: { productId: string; qtyCans: number }[]; ready: boolean };

/** Product and cans lines for a lead's first order, priced by the server as they are typed. */
export function LeadOrderLines({ customerId, orderedOn, onChange }: { customerId: string; orderedOn: string; onChange: (v: LeadOrderValue) => void }) {
  const [rows, setRows] = React.useState<Row[]>([{ key: 0, productId: null, text: "", cans: "" }]);
  const [answer, setAnswer] = React.useState<{ for: string; quote: LeadOrderQuote } | null>(null);
  const next = React.useRef(1);

  const complete = rows.every((r) => r.productId && Number(r.cans) > 0);
  const lines = rows.filter((r) => r.productId && Number(r.cans) > 0).map((r) => ({ productId: r.productId!, qtyCans: Number(r.cans) }));
  const asked = JSON.stringify({ orderedOn, lines });
  const quote = answer?.for === asked ? answer.quote : null;
  const ready = complete && !!quote && !quote.refusal;

  const report = React.useEffectEvent(() => onChange({ lines, ready }));
  React.useEffect(() => report(), [asked, ready]);

  React.useEffect(() => {
    const q = JSON.parse(asked) as { orderedOn: string; lines: { productId: string; qtyCans: number }[] };
    if (!q.lines.length || !q.orderedOn) return;
    let live = true;
    const timer = setTimeout(() => {
      void quoteFirstOrder(customerId, q).then((r) => {
        if (live && r.ok) setAnswer({ for: asked, quote: r.data });
      });
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [asked, customerId]);

  const patch = (key: number, p: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r)));

  return (
    <div className="flex min-h-[340px] flex-col gap-2">
      <span className="text-[13px] font-medium text-ink">Products and cans · required</span>
      {rows.map((r) => {
        const priced = quote?.lines.find((l) => l.productId === r.productId);
        return (
          <div key={r.key}>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <ProductCombobox
                  text={r.text}
                  productId={r.productId}
                  placeholder="Search product and pack size"
                  onText={(text) => patch(r.key, { text, productId: null })}
                  onPick={(p) => patch(r.key, { productId: p?.productId ?? null, text: p?.name ?? "" })}
                />
              </div>
              <input
                aria-label="Cans"
                placeholder="Cans"
                inputMode="numeric"
                value={r.cans}
                onChange={(e) => patch(r.key, { cans: cleanWhole(e.target.value) })}
                className="h-9 w-20 rounded-[4px] border border-line bg-surface px-2.5 text-sm text-ink outline-none focus:border-brand"
              />
              <button type="button" aria-label="Remove line" disabled={rows.length === 1} onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))} className="cursor-pointer border-0 bg-transparent text-muted disabled:opacity-40">
                ×
              </button>
            </div>
            {priced ? (
              <div className={priced.problem ? "mt-0.5 text-[12px] text-danger" : "mt-0.5 text-[12px] text-muted"}>
                {priced.problem ?? `${money(priced.rateExGstPaise!)} a ${priced.rateUnit} before GST · ${money(priced.amountPaise!)} with GST ${priced.gstBp / 100}%`}
              </div>
            ) : null}
          </div>
        );
      })}
      <div className="flex items-center justify-between">
        <button type="button" onClick={() => setRows((rs) => [...rs, { key: next.current++, productId: null, text: "", cans: "" }])} className="cursor-pointer border-0 bg-transparent p-0 text-[13px] text-brand">
          + Add a product
        </button>
        <span className="text-sm">
          Total with GST <strong>{ready ? money(quote!.totalPaise) : "—"}</strong>
        </span>
      </div>
      {quote?.refusal ? <p className="m-0 text-[12.5px] text-danger">{quote.refusal}</p> : null}
    </div>
  );
}

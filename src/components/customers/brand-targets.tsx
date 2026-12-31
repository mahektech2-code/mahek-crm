"use client";

import * as React from "react";
import { Button, Card, Input, SectionLabel, Select, Td, Tr, cx } from "@/components/ui/primitives";
import { loadBrandTargets } from "@/lib/actions/crm";
import {
  brandTotals,
  cansOf,
  litresLabel,
  upliftedMillilitres,
  type BrandLitres,
} from "@/lib/engines/brand-target";
import { cleanDecimal } from "@/lib/format";
import type { BrandLine } from "@/lib/services/brand-target-service";

/* Litre targets by brand line, on the Monthly Targets screen. */

export type BrandSummary = { brandId: string; brand: string; target: number; achieved: number; customers: number };

export function LitresUnder({ millilitres }: { millilitres: number }) {
  return millilitres ? <div className="text-[12px] font-normal text-muted">{litresLabel(millilitres)}</div> : null;
}

/** The month's litres by brand line, over every customer the filters reach. */
export function BrandTiles({ brands }: { brands: BrandSummary[] }) {
  if (!brands.length) return null;
  return (
    <Card className="mb-4 px-4 py-3">
      <SectionLabel>By brand line</SectionLabel>
      <div className="mt-2 flex gap-2 overflow-x-auto pb-1">
        {brands.map((b) => (
          <div key={b.brandId} className="min-w-[190px] flex-none rounded-[4px] border border-line px-3 py-2">
            <div className="truncate text-[13px] font-medium text-ink" title={b.brand}>
              {b.brand}
            </div>
            <div className="text-[12px] text-body tabular-nums">
              {litresLabel(b.achieved)} billed
              <span className="text-muted">{b.target ? ` · ${litresLabel(b.target)} target` : " · no target"}</span>
            </div>
            <div className="text-[12px] text-muted">
              {b.customers.toLocaleString("en-IN")} customer{b.customers === 1 ? "" : "s"}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

/** The rows under an opened customer. Matches the table's column order. */
export function BrandTargetRows({ lines }: { lines: BrandLine[] }) {
  return (
    <>
      {lines.map((l) => {
        const cans = l.target ? cansOf(l.target, l.pack) : null;
        const gap = Math.max(0, l.target - l.achieved);
        return (
          <Tr key={l.brandId} className="bg-canvas">
            <Td>
              <span className="block truncate pl-6 text-[13px] text-body" title={l.brand}>
                {l.brand}
              </span>
            </Td>
            <Td />
            <Td align="right" className="tabular-nums">
              {l.target ? litresLabel(l.target) : <span className="text-muted">—</span>}
            </Td>
            <Td align="right" className="tabular-nums">
              {litresLabel(l.achieved)}
            </Td>
            <Td align="right" className="tabular-nums">
              {!l.target ? (
                <span className="text-muted">—</span>
              ) : gap ? (
                <span className="text-danger">{litresLabel(gap)}</span>
              ) : (
                <span className="text-success">Met</span>
              )}
            </Td>
            <Td />
            <Td>{l.pack ? litresLabel(l.pack) : <span className="text-muted">—</span>}</Td>
            <Td align="right" className="tabular-nums">
              {cans ?? <span className="text-muted">—</span>}
            </Td>
            <Td />
            <Td />
          </Tr>
        );
      })}
    </>
  );
}

const inLitres = (ml: number) => (ml ? String(ml / 1000) : "");

/**
 * Litres by brand line inside the target dialog. Keyed by customer, so it loads
 * once. Nothing is reported upwards until somebody changes a figure.
 */
export function BrandTargetEditor({
  customerId,
  period,
  onChange,
}: {
  customerId: string;
  period: string;
  onChange: (lines: BrandLitres[]) => void;
}) {
  const [lines, setLines] = React.useState<(BrandLine & { typed: string })[] | null>(null);
  const [brands, setBrands] = React.useState<{ id: string; name: string }[]>([]);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let live = true;
    loadBrandTargets({ customerId, period }).then((r) => {
      if (!live) return;
      if (!r.ok) return setError(r.error);
      setLines(r.data.lines.map((l) => ({ ...l, typed: inLitres(l.target) })));
      setBrands(r.data.brands);
    });
    return () => {
      live = false;
    };
  }, [customerId, period]);

  function apply(next: (BrandLine & { typed: string })[]) {
    setLines(next);
    onChange(next.map((l) => ({ brandId: l.brandId, millilitres: Math.round(Number(l.typed || 0) * 1000) || 0 })));
  }

  if (error) return <div className="text-[13px] text-danger">{error}</div>;
  if (!lines) return <div className="text-[13px] text-muted">Loading brand lines…</div>;

  const fills = [
    { label: "3-month average", from: (l: BrandLine) => upliftedMillilitres(l.trailing, 0, l.pack) },
    { label: "Average +10%", from: (l: BrandLine) => upliftedMillilitres(l.trailing, 10, l.pack) },
    { label: "Average +20%", from: (l: BrandLine) => upliftedMillilitres(l.trailing, 20, l.pack) },
    { label: "Best month", from: (l: BrandLine) => Math.max(0, ...l.trailing) },
  ];
  const totals = brandTotals(
    lines.map((l) => ({ target: Math.round(Number(l.typed || 0) * 1000) || 0, achieved: l.achieved, pack: l.pack })),
  );
  const others = brands.filter((b) => !lines.some((l) => l.brandId === b.id));

  return (
    <div>
      <div className="mb-1.5 text-xs font-medium tracking-[0.04em] text-muted uppercase">
        Litres by brand line
      </div>
      <div className="mb-2 flex flex-wrap gap-1.5">
        {fills.map((f) => (
          <Button
            key={f.label}
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => apply(lines.map((l) => ({ ...l, typed: inLitres(f.from(l)) || l.typed })))}
          >
            {f.label}
          </Button>
        ))}
      </div>
      {lines.map((l) => {
        const ml = Math.round(Number(l.typed || 0) * 1000) || 0;
        const cans = ml ? cansOf(ml, l.pack) : null;
        const avg = l.trailing.reduce((a, b) => a + b, 0) / l.trailing.length;
        const nudge = (by: number) =>
          apply(
            lines.map((x) =>
              x.brandId === l.brandId ? { ...x, typed: inLitres(Math.max(0, ml + by * (l.pack ?? 1000))) } : x,
            ),
          );
        return (
          <div key={l.brandId} className="flex items-center gap-2 border-t border-divider py-2">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium text-ink">{l.brand}</span>
              <span className="block text-[12px] text-muted">
                Average {litresLabel(Math.round(avg))} a month
                {l.pack ? ` · ${litresLabel(l.pack)} pack` : ""}
                {cans !== null ? ` · ${cans} cans` : ""}
              </span>
            </span>
            <Button type="button" variant="ghost" size="sm" onClick={() => nudge(-1)} title="One can less">
              −
            </Button>
            <Input
              inputMode="decimal"
              value={l.typed}
              onChange={(e) =>
                apply(lines.map((x) => (x.brandId === l.brandId ? { ...x, typed: cleanDecimal(e.target.value) } : x)))
              }
              aria-label={`Litres of ${l.brand}`}
              placeholder="Litres"
              className="w-[96px]"
            />
            <Button type="button" variant="ghost" size="sm" onClick={() => nudge(1)} title="One can more">
              +
            </Button>
          </div>
        );
      })}
      <div className={cx("flex items-center gap-3 border-t border-divider pt-2")}>
        <Select
          value=""
          aria-label="Add a brand line"
          onChange={(e) => {
            const b = brands.find((x) => x.id === e.target.value);
            if (!b) return;
            setLines([
              ...lines,
              { brandId: b.id, brand: b.name, target: 0, achieved: 0, trailing: [0, 0, 0], pack: null, typed: "" },
            ]);
          }}
          className="h-8 w-[220px]"
        >
          <option value="">Add a brand line…</option>
          {others.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </Select>
        <span className="ml-auto text-[13px] text-body tabular-nums">
          {totals.target ? `Total ${litresLabel(totals.target)}` : "No litre target"}
        </span>
      </div>
    </div>
  );
}

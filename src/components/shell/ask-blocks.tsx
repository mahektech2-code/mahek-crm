"use client";

import * as React from "react";
import Link from "next/link";
import { groupIndian, money, moneyShort, shortDateWithYear } from "@/lib/format";
import type { AskBlock, AskFormat } from "@/lib/team-ask/blocks";

/* ---------------------------------------------------------------------------
 * The tables, charts and figures an Ask AI answer can carry
 * (`team-ask/blocks.ts` builds them from a query's rows on the server).
 *
 * Values arrive raw — paise, ml, basis points — and are formatted here, so a
 * sort sorts on the figure and the CSV carries the figure, not "₹1.2L".
 * A table shows its first ten rows and opens to the rest; a row's first cell
 * links to the record when the app has a screen for it, and following a link
 * closes the drawer (`onOpen`), the way the ERP's record links always have.
 * ------------------------------------------------------------------------- */

const NUMERIC = new Set<AskFormat>(["number", "paise", "ml", "bp", "percent"]);
const PREVIEW_ROWS = 10;
const BAR_ROWS = 15;

function trimZeros(n: number, places: number): string {
  return n.toFixed(places).replace(/\.?0+$/, "");
}

/** A figure as the reader sees it. `short` is the compact form a bar or tile uses. */
export function formatCell(v: string | number | null, f: AskFormat, short = false, asOf = ""): string {
  if (v == null || v === "") return "—";
  if (typeof v === "number") {
    switch (f) {
      case "paise":
        return short ? moneyShort(v) : money(v);
      case "ml": {
        const l = v / 1000;
        return `${Math.abs(l) >= 1000 ? groupIndian(l) : trimZeros(l, 1)} L`;
      }
      case "bp":
        return `${trimZeros(v / 100, 1)}%`;
      case "percent":
        return `${trimZeros(v, 1)}%`;
      default:
        return Number.isInteger(v) ? groupIndian(v) : trimZeros(v, 2);
    }
  }
  // A date in the year it was read in needs no year; an older one does.
  if (f === "date" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return shortDateWithYear(v, asOf);
  return v;
}

function csvOf(block: AskBlock): string {
  const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const head = block.columns.map((c) => esc(c.format === "paise" ? `${c.label} (₹)` : c.format === "ml" ? `${c.label} (L)` : c.label));
  const body = block.rows.map((r) =>
    r
      .map((v, i) => {
        const f = block.columns[i]!.format;
        if (v == null) return "";
        if (typeof v === "number") {
          if (f === "paise") return String(v / 100);
          if (f === "ml") return String(v / 1000);
          if (f === "bp") return String(v / 100);
          return String(v);
        }
        return esc(v);
      })
      .join(","),
  );
  return [head.join(","), ...body].join("\n");
}

function download(block: AskBlock) {
  const blob = new Blob(["﻿" + csvOf(block)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${block.title.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "answer"}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AskBlockView({ block, onOpen }: { block: AskBlock; onOpen: () => void }) {
  return (
    <div className="mt-2.5 rounded-[6px] border border-line bg-surface">
      <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
        <span className="truncate text-[13px] font-semibold text-ink">{block.title}</span>
        {block.kind !== "figures" ? (
          <button
            type="button"
            onClick={() => download(block)}
            title="Download these rows as a spreadsheet (CSV)"
            className="flex-none cursor-pointer rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium text-muted hover:bg-canvas hover:text-body"
          >
            CSV
          </button>
        ) : null}
      </div>
      {block.kind === "figures" ? (
        <Figures block={block} />
      ) : block.kind === "bar" ? (
        <Bars block={block} onOpen={onOpen} />
      ) : block.kind === "line" ? (
        <Line block={block} />
      ) : (
        <Table block={block} onOpen={onOpen} />
      )}
    </div>
  );
}

function Figures({ block }: { block: AskBlock }) {
  const row = block.rows[0] ?? [];
  return (
    <div className="grid gap-px bg-line" style={{ gridTemplateColumns: `repeat(${block.columns.length}, minmax(0, 1fr))` }}>
      {block.columns.map((c, i) => (
        <div key={c.key} className="bg-surface px-3 py-2.5">
          <div className="truncate text-[11px] text-muted">{c.label}</div>
          <div className="mt-0.5 truncate text-[17px] font-semibold text-ink tabular-nums" title={formatCell(row[i] ?? null, c.format)}>
            {formatCell(row[i] ?? null, c.format, true)}
          </div>
        </div>
      ))}
    </div>
  );
}

function RowName({ text, href, onOpen }: { text: string; href: string | null | undefined; onOpen: () => void }) {
  return href ? (
    <Link href={href} onClick={onOpen} className="text-brand hover:underline">
      {text}
    </Link>
  ) : (
    <>{text}</>
  );
}

function Table({ block, onOpen }: { block: AskBlock; onOpen: () => void }) {
  const [sort, setSort] = React.useState<{ col: number; desc: boolean } | null>(null);
  const [all, setAll] = React.useState(false);

  const order = React.useMemo(() => {
    const idx = block.rows.map((_, i) => i);
    if (!sort) return idx;
    const numeric = NUMERIC.has(block.columns[sort.col]!.format);
    return idx.sort((a, b) => {
      const x = block.rows[a]![sort.col];
      const y = block.rows[b]![sort.col];
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      const d = numeric ? Number(x) - Number(y) : String(x).localeCompare(String(y), "en-IN", { numeric: true });
      return sort.desc ? -d : d;
    });
  }, [block, sort]);

  const shown = all ? order : order.slice(0, PREVIEW_ROWS);
  const more = block.rows.length - shown.length;

  return (
    <div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-[12.5px]">
          <thead>
            <tr>
              {block.columns.map((c, i) => {
                const numeric = NUMERIC.has(c.format);
                const on = sort?.col === i;
                return (
                  <th
                    key={c.key}
                    className={`border-b border-line px-3 py-1.5 font-medium whitespace-nowrap text-muted ${numeric ? "text-right" : "text-left"}`}
                  >
                    <button
                      type="button"
                      onClick={() => setSort(on ? { col: i, desc: !sort!.desc } : { col: i, desc: numeric })}
                      className="cursor-pointer hover:text-body"
                      title={`Sort by ${c.label}`}
                    >
                      {c.label}
                      {on ? (sort!.desc ? " ↓" : " ↑") : ""}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map((ri) => {
              const row = block.rows[ri]!;
              return (
                <tr key={ri} className="border-b border-line last:border-b-0">
                  {block.columns.map((c, i) => {
                    const numeric = NUMERIC.has(c.format);
                    const text = formatCell(row[i] ?? null, c.format, false, block.asOf);
                    return (
                      <td
                        key={c.key}
                        className={`px-3 py-1.5 align-top text-ink ${numeric ? "text-right whitespace-nowrap tabular-nums" : "text-left"}`}
                      >
                        {i === 0 ? <RowName text={text} href={block.links?.[ri]} onOpen={onOpen} /> : text}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {more > 0 || block.rowCount > block.rows.length ? (
        <div className="flex items-center justify-between border-t border-line px-3 py-1.5 text-[11px] text-muted">
          {more > 0 ? (
            <button type="button" onClick={() => setAll(true)} className="cursor-pointer font-medium text-brand hover:underline">
              Show all {block.rows.length}
            </button>
          ) : (
            <span />
          )}
          {block.rowCount > block.rows.length ? <span>First {block.rows.length} of {groupIndian(block.rowCount)}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

/** The first numeric column after the label is the bar; any others are shown beside it. */
function Bars({ block, onOpen }: { block: AskBlock; onOpen: () => void }) {
  const at = block.columns.findIndex((c, i) => i > 0 && NUMERIC.has(c.format));
  const col = block.columns[at]!;
  const rows = block.rows.slice(0, BAR_ROWS);
  const max = Math.max(1, ...rows.map((r) => Math.abs(Number(r[at] ?? 0))));
  return (
    <div className="space-y-1.5 px-3 py-2.5">
      {rows.map((r, i) => {
        const v = typeof r[at] === "number" ? (r[at] as number) : null;
        const w = v == null ? 0 : Math.max(1.5, (Math.abs(v) / max) * 100);
        return (
          <div key={i} className="grid grid-cols-[minmax(0,38%)_1fr_auto] items-center gap-2 text-[12.5px]">
            <span className="truncate text-ink" title={String(r[0] ?? "")}>
              <RowName text={formatCell(r[0] ?? null, block.columns[0]!.format, false, block.asOf)} href={block.links?.[i]} onOpen={onOpen} />
            </span>
            <span className="block min-w-0">
              <span className="block h-3.5 rounded-[2px] bg-brand/70" style={{ width: `${w}%` }} />
            </span>
            <span className="text-right text-muted tabular-nums" title={formatCell(v, col.format)}>
              {formatCell(v, col.format, true)}
            </span>
          </div>
        );
      })}
      {block.rows.length > BAR_ROWS ? (
        <div className="pt-1 text-[11px] text-muted">Top {BAR_ROWS} of {block.rows.length} — the CSV has them all.</div>
      ) : null}
    </div>
  );
}

function Line({ block }: { block: AskBlock }) {
  const at = block.columns.findIndex((c, i) => i > 0 && NUMERIC.has(c.format));
  const col = block.columns[at]!;
  const pts = block.rows.map((r) => ({ x: r[0], y: typeof r[at] === "number" ? (r[at] as number) : null }));
  const ys = pts.map((p) => p.y).filter((y): y is number => y != null);
  const min = Math.min(0, ...ys);
  const max = Math.max(...ys, min + 1);
  const W = 460;
  const H = 120;
  const pad = 6;
  const step = pts.length > 1 ? (W - pad * 2) / (pts.length - 1) : 0;
  const yAt = (y: number) => H - pad - ((y - min) / (max - min)) * (H - pad * 2);
  const path = pts
    .map((p, i) => (p.y == null ? null : `${i === 0 || pts[i - 1]?.y == null ? "M" : "L"}${(pad + i * step).toFixed(1)},${yAt(p.y).toFixed(1)}`))
    .filter(Boolean)
    .join(" ");
  const first = pts[0];
  const last = pts[pts.length - 1];
  return (
    <div className="px-3 py-2.5">
      <div className="mb-1 flex justify-between text-[11px] text-muted tabular-nums">
        <span>High {formatCell(max, col.format, true)}</span>
        <span>{col.label}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-[120px] w-full" preserveAspectRatio="none" role="img" aria-label={block.title}>
        <line x1={pad} x2={W - pad} y1={yAt(min)} y2={yAt(min)} className="stroke-line" strokeWidth={1} />
        <path d={path} fill="none" className="stroke-brand" strokeWidth={2} vectorEffect="non-scaling-stroke" />
        {pts.map((p, i) =>
          p.y == null ? null : (
            <circle key={i} cx={pad + i * step} cy={yAt(p.y)} r={2.5} className="fill-brand">
              <title>{`${formatCell(p.x ?? null, block.columns[0]!.format, false, block.asOf)}: ${formatCell(p.y, col.format)}`}</title>
            </circle>
          ),
        )}
      </svg>
      <div className="mt-1 flex justify-between text-[11px] text-muted">
        <span>{formatCell(first?.x ?? null, block.columns[0]!.format, false, block.asOf)}</span>
        <span className="tabular-nums">
          Latest {formatCell(last?.y ?? null, col.format, true)}
        </span>
        <span>{formatCell(last?.x ?? null, block.columns[0]!.format, false, block.asOf)}</span>
      </div>
    </div>
  );
}

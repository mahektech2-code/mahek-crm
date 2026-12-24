/* ---------------------------------------------------------------------------
 * ONE READING OF A LIST: filter, chips, search, sort, group, page.
 *
 * The generic list used to do all of this in the browser, over every row the
 * server sent — which was every row there is. With the ERP holding real
 * history (ten thousand SFG lines, nine thousand FG fills) that was megabytes
 * of rows serialised into every page, each carrying its record and its
 * actions, to draw twenty-five of them. Now the ERP's page runs this on the
 * server and sends one page; HRMS and the other small lists still run it in
 * the browser. It is the SAME function in both places, so a search or a sort
 * cannot answer differently depending on which side happened to run it.
 *
 * PURE and client-safe.
 * ------------------------------------------------------------------------- */

import { validPeriod } from "./period";
import { aggsOf, cellText, inr, type ColSpec, type ListRow, type ListSpec, type ListSubtab, type SelectSum, type StatSpec, type Tone } from "./ui";
import { clusterBySubGroup, subGroupsOf, type SubGroup } from "./sub-group";

export type ListSort = { k: string; d: 1 | -1 };

/*
 * WHEN A TYPED SEARCH GOES TO THE SERVER.
 *
 * Measured on prod (Caddy log, 17 Nov): somebody typing order 1957 into ERP
 * Orders sent "1", "19" and "1957" as three full server renders inside a
 * second — keystrokes 350 ms and 630 ms apart, so a 300 ms pause let each one
 * through. On a one-vCPU box each waited for the one before and the answer
 * they wanted came back after 5.4 s. "1" was also the dearest of the three: a
 * single character matches nearly the whole book, and is almost never what
 * anybody is looking for.
 */

/** How long typing must pause before the list asks the server. */
export const SEARCH_PAUSE_MS = 500;

/** Whether this typed text is worth a server search: cleared, or at least two characters. */
export function searchWorthAsking(typed: string): boolean {
  const n = typed.trim().length;
  return n === 0 || n >= 2;
}

/** Everything the list's toolbar and pager can say, as it travels in the URL. */
export type ListQuery = {
  q: string;
  chip: string;
  /** The godown filter. */
  gf: string;
  /** Grouping on (the default where the spec groups at all). */
  grp: boolean;
  sort: ListSort | null;
  page: number;
  size: number;
  /** A dashboard pre-filter: only these ids. */
  ids: string[] | null;
  /**
   * The period a windowed register is read through (`period.ts`): a preset,
   * `c:<from>:<to>`, `all`, or empty for the screen's own default. Lists that
   * are not windowed ignore it.
   */
  pd: string;
  /** A folding list (`ListSpec.fold`) read part by part — every lot its own row — instead of as totals. */
  parts: boolean;
  /** The column filters (`ListSpec.filters`): column key → the value it must show, as the list draws it. */
  fx: Record<string, string>;
  /**
   * The Excel-style column filters (`ListSpec.colFilters`): column key → the
   * values it may show (a tick list), or a number range on a number column.
   */
  cf: Record<string, ColFilter>;
  /** Only rows carrying this flag — a figure card such as "Late" or "Rate missing", tapped. */
  flag?: string;
  /** The sub-tab (`ListSpec.subtabs`) by id; empty is the screen's first sub-tab. */
  st?: string;
};

/**
 * One column's Excel-style filter. `in` is the ticked values, as the list
 * draws them ("—" is a blank cell); `min` / `max` bound a number column, either
 * end open. A filter that names nothing is no filter.
 */
export type ColFilter = { in?: string[]; min?: number | null; max?: number | null };

export const PAGE_SIZES = [25, 50, 100] as const;

/** The query keys a list owns in the URL, beside the page's own (`view`, `open`, `f`, `fl`, `new`). */
export const LIST_QUERY_KEYS = ["q", "chip", "gf", "grp", "sort", "page", "size", "pd", "parts", "fx", "cf", "flg", "st"] as const;

type Raw = Record<string, string | string[] | undefined>;
const one = (raw: Raw, k: string) => (typeof raw[k] === "string" ? (raw[k] as string) : "");

/** The column filters as they travel: a JSON object of strings. Anything else is no filter, never an error page. */
function parseFx(s: string): Record<string, string> {
  if (!s) return {};
  try {
    const o: unknown = JSON.parse(s);
    if (!o || typeof o !== "object" || Array.isArray(o)) return {};
    return Object.fromEntries(Object.entries(o).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
  } catch {
    return {};
  }
}

const finite = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** One column filter, cleaned: ticked strings, or finite bounds. Null where it says nothing. */
export function cleanColFilter(v: unknown): ColFilter | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (Array.isArray(o.in)) {
    const vals = [...new Set(o.in.filter((x): x is string => typeof x === "string"))];
    return { in: vals };
  }
  const min = finite(o.min);
  const max = finite(o.max);
  return min == null && max == null ? null : { min, max };
}

/** The Excel filters as they travel: a JSON object of column filters. Anything malformed is dropped, never an error page. */
function parseCf(s: string): Record<string, ColFilter> {
  if (!s) return {};
  try {
    const o: unknown = JSON.parse(s);
    if (!o || typeof o !== "object" || Array.isArray(o)) return {};
    const out: Record<string, ColFilter> = {};
    for (const [k, v] of Object.entries(o)) {
      const f = cleanColFilter(v);
      if (f) out[k] = f;
    }
    return out;
  } catch {
    return {};
  }
}

export function parseListQuery(raw: Raw): ListQuery {
  const s = /^(.+)\.(a|d)$/.exec(one(raw, "sort"));
  const size = Number(one(raw, "size"));
  const page = Number(one(raw, "page"));
  const f = one(raw, "f");
  return {
    q: one(raw, "q"),
    chip: one(raw, "chip"),
    gf: one(raw, "gf"),
    grp: one(raw, "grp") !== "0",
    sort: s ? { k: s[1], d: s[2] === "d" ? -1 : 1 } : null,
    page: Number.isInteger(page) && page > 0 ? page : 1,
    size: (PAGE_SIZES as readonly number[]).includes(size) ? size : 25,
    ids: f ? f.split(",") : null,
    pd: validPeriod(one(raw, "pd")) ? one(raw, "pd") : "",
    parts: one(raw, "parts") === "1",
    fx: parseFx(one(raw, "fx")),
    cf: parseCf(one(raw, "cf")),
    flag: /^[A-Za-z0-9_]{1,40}$/.test(one(raw, "flg")) ? one(raw, "flg") : "",
    st: /^[A-Za-z0-9_]{1,40}$/.test(one(raw, "st")) ? one(raw, "st") : "",
  };
}

/** The URL form of a query, leaving out every default so a plain list keeps a plain address. */
export function listQueryParams(q: ListQuery): Record<string, string> {
  const out: Record<string, string> = {};
  if (q.q) out.q = q.q;
  if (q.chip) out.chip = q.chip;
  if (q.gf) out.gf = q.gf;
  if (!q.grp) out.grp = "0";
  if (q.sort) out.sort = `${q.sort.k}.${q.sort.d < 0 ? "d" : "a"}`;
  if (q.page > 1) out.page = String(q.page);
  if (q.size !== 25) out.size = String(q.size);
  if (q.pd) out.pd = q.pd;
  if (q.parts) out.parts = "1";
  const fx = Object.keys(q.fx).sort().filter((k) => q.fx[k]);
  if (fx.length) out.fx = JSON.stringify(Object.fromEntries(fx.map((k) => [k, q.fx[k]])));
  const cf = Object.keys(q.cf ?? {}).sort();
  if (cf.length) out.cf = JSON.stringify(Object.fromEntries(cf.map((k) => [k, q.cf[k]])));
  if (q.flag) out.flg = q.flag;
  if (q.st) out.st = q.st;
  return out;
}

export type ListGroup = {
  /** Rows in the whole group, not just the part on this page. */
  n: number;
  /**
   * The spec's aggregates over the whole group, already summed or averaged,
   * in the spec's order; null where the list does not carry that column.
   * `missing` counts the rows with no value, for an aggregate that asks.
   */
  agg: ({ v: number; missing: number } | null)[];
  /** Every id in the group, for "Select all" on a group. */
  ids: string[];
  /** The group's first row's values, for the facts drawn in its header. */
  head: ListRow["v"];
  /** `groupPrint`'s link for the whole group, where the spec asks for one. */
  print?: string;
  /** `groupBulk`: the group's rows that can take the act — every page of it. Absent where none can. */
  bulkIds?: string[];
};

export type ListPage = {
  /** The rows on this page, in order, grouped rows contiguous. */
  rows: ListRow[];
  /** Rows the filters leave, across every page. */
  total: number;
  /** The page actually drawn — a page past the end is the last page. */
  page: number;
  /** Rows before the chip is applied: the "All" tab's count. */
  beforeChip: number;
  chips: { v: string; n: number }[];
  /** Each sub-tab's count (`ListSpec.subtabs`), over the rows every other filter leaves. */
  subtabs?: { id: string; n: number }[];
  /** Each column filter's choices, counted over the rows every OTHER filter leaves. */
  facets: Facet[];
  /**
   * The Excel filters' choices (`ListSpec.colFilters`), per column: its values
   * counted over the rows every OTHER column filter leaves, or a number
   * column's range. Absent where the list offers none.
   */
  colFacets?: Record<string, ColFacet>;
  sort: ListSort | null;
  /** The group label of each row on the page, by id. */
  groupOf: Record<string, string>;
  groups: Record<string, ListGroup>;
  /** `subGroup`, while grouped: each page row's sub-group, and the headings. */
  subOf?: Record<string, string>;
  subs?: Record<string, SubGroup>;
  /** The longest badge each status and flags column draws across ALL rows, so widths do not jump page to page. */
  badgeChars: Record<string, number>;
  /** Rows the screen holds before any filter — the difference between "nothing yet" and "nothing matches". */
  all: number;
  /**
   * The window a register was read through, where the screen has one. `tooWide`
   * is set when the period holds more rows than one page load may build: the
   * rows are then empty and the screen asks for a narrower period instead.
   */
  window?: { pd: string; label: string; dateLabel: string; tooWide: { n: number; cap: number } | null };
  /** The figure cards, over every row the filters reach (`statsOf`). */
  stats?: StatValue[];
  /** The Filters pop-up's sections (`panelSections`). */
  panel?: PanelSection[];
  /** Whether anything narrows the list — a search, a chip, a filter, a godown, a flag, a dashboard's ids. */
  filtered?: boolean;
};

/** What tapping a figure card filters to: a chip, one column value, or a flag. */
export type StatPick = { chip: string } | { k: string; v: string } | { flag: string };

/**
 * One figure card, worked out. `v` is over the rows the filters reach and
 * `base` over every row the list read, so a filtered card can say what it is
 * part of. `share` is a narrowed count over the rows shown (the bar of "Late").
 */
export type StatValue = {
  l: string;
  v: number;
  base: number;
  /** Money (paise), or a plain number. */
  fmt: "m" | "n";
  /** Money shown to the rupee — the column's `whole`. */
  whole?: boolean;
  u?: string;
  tone?: Tone;
  missing: number;
  missingLabel?: string;
  share: number | null;
  pick?: StatPick;
  on: boolean;
};

/**
 * One section of the Filters pop-up: a column's values counted over the rows
 * every OTHER filter leaves, or a number column's range. `money` ranges are
 * in paise like the column, and the pop-up types them in rupees.
 */
export type PanelSection =
  | { k: string; l: string; kind: "list"; opts: { v: string; n: number }[]; more: number }
  | { k: string; l: string; kind: "range"; lo: number | null; hi: number | null; money: boolean; whole?: boolean; u?: string };

export type Facet = { k: string; l: string; opts: { v: string; n: number }[] };

/** One column's Excel-filter choices: the values it draws, or — a number column — its range. `more` counts values past the cap. */
export type ColFacet = { kind: "list"; opts: { v: string; n: number }[]; more: number } | { kind: "range"; lo: number | null; hi: number | null };

/** The most values one column's tick list carries; past it the menu's search finds the rest. */
export const COL_FACET_CAP = 500;

/** Whether a column is filtered by a range rather than a tick list. */
export const isRangeCol = (c: Pick<ColSpec, "t">) => c.t === "n" || c.t === "m";

/** The columns an Excel filter may be put on: every drawn column but the flags. */
function excelCols(spec: Pick<ListSpec, "cols" | "colFilters">): ColSpec[] {
  return spec.colFilters ? spec.cols.filter((c) => c.t !== "f") : [];
}

/**
 * The columns a `cf` filter may narrow: every drawn column but the flags. The
 * Filters pop-up may name any of them, so a filter is honoured on whichever
 * column it names — a column withheld by a power is not among `cols` and so
 * cannot be filtered on.
 */
function cfCols(spec: Pick<ListSpec, "cols">): ColSpec[] {
  return spec.cols.filter((c) => c.t !== "f");
}

/** Whether a row passes one column's Excel filter. A blank number fails any bound. */
export function passColFilter(c: ColSpec, f: ColFilter, r: ListRow): boolean {
  if (f.in) return f.in.includes(cellText(c, r.v[c.k]));
  const raw = r.v[c.k];
  const n = raw == null || raw === "" ? NaN : Number(raw);
  if (f.min != null && !(n >= f.min)) return false;
  if (f.max != null && !(n <= f.max)) return false;
  return true;
}

function byColFilters(rows: ListRow[], cols: ColSpec[], cf: Record<string, ColFilter>, skip: string | null): ListRow[] {
  const on = cols.filter((c) => c.k !== skip && cf[c.k]);
  return on.length ? rows.filter((r) => on.every((c) => passColFilter(c, cf[c.k], r))) : rows;
}

/** Each column's Excel-filter choices, over the rows every other column filter leaves. A value still ticked is offered even at zero. */
export function colFacetsOf(spec: Pick<ListSpec, "cols" | "colFilters">, rows: ListRow[], cf: Record<string, ColFilter>): Record<string, ColFacet> {
  return facetsFor(excelCols(spec), cfCols(spec), rows, cf);
}

/** `cols`' choices over the rows every other `cf` filter (on any of `all`) leaves. */
function facetsFor(cols: ColSpec[], every: ColSpec[], rows: ListRow[], cf: Record<string, ColFilter>): Record<string, ColFacet> {
  const out: Record<string, ColFacet> = {};
  for (const c of cols) {
    const rs = byColFilters(rows, every, cf, c.k);
    if (isRangeCol(c)) {
      let lo: number | null = null;
      let hi: number | null = null;
      for (const r of rs) {
        const raw = r.v[c.k];
        if (raw == null || raw === "") continue;
        const n = Number(raw);
        if (!Number.isFinite(n)) continue;
        if (lo == null || n < lo) lo = n;
        if (hi == null || n > hi) hi = n;
      }
      out[c.k] = { kind: "range", lo, hi };
      continue;
    }
    const n = new Map<string, number>();
    for (const r of rs) {
      const v = cellText(c, r.v[c.k]);
      n.set(v, (n.get(v) ?? 0) + 1);
    }
    for (const v of cf[c.k]?.in ?? []) if (!n.has(v)) n.set(v, 0);
    const all = Array.from(n, ([v, x]) => ({ v, n: x })).sort((a, b) => (a.v === "—" ? 1 : b.v === "—" ? -1 : a.v.localeCompare(b.v, undefined, { numeric: true })));
    out[c.k] = { kind: "list", opts: all.slice(0, COL_FACET_CAP), more: Math.max(0, all.length - COL_FACET_CAP) };
  }
  return out;
}

export function colOf(cols: ColSpec[], k: string): ColSpec {
  return (
    cols.find((c) => c.k === k) ?? {
      k,
      l: k.replace(/Lbl$/, "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase()),
      t: "t",
    }
  );
}

/**
 * The rows a folding list is read as: its totals, or — `parts` — every folded
 * row in its total's place. A row with nothing folded is the same row either way.
 */
export function unfold(spec: Pick<ListSpec, "fold">, rows: ListRow[], query: Pick<ListQuery, "parts">): ListRow[] {
  if (!spec.fold || !query.parts) return rows;
  return rows.flatMap((r) => (r.sub?.length ? r.sub : [r]));
}

/** A row's searchable words: every column, as the list draws it. */
function rowWords(cols: ColSpec[], r: ListRow, flagWords: Record<string, [string, Tone]>): string {
  return cols
    .map((c) => (c.t === "f" ? r.flags.map((f) => flagWords[f]?.[0] ?? f).join(" ") : cellText(c, r.v[c.k])))
    .join(" ")
    .toLowerCase();
}

/** Whether a search finds this row — itself, or one of the rows folded under it (a can's total is found by one of its lot numbers). */
export function rowMatches(cols: ColSpec[], r: ListRow, ql: string, flagWords: Record<string, [string, Tone]>): boolean {
  return rowWords(cols, r, flagWords).includes(ql) || (r.sub ?? []).some((x) => rowWords(cols, x, flagWords).includes(ql));
}

/** The folded rows a search found, so the list opens their total onto them. */
export function subMatches(cols: ColSpec[], r: ListRow, q: string, flagWords: Record<string, [string, Tone]>): boolean {
  const ql = q.trim().toLowerCase();
  return !!ql && (r.sub ?? []).some((x) => rowWords(cols, x, flagWords).includes(ql));
}

/** The column filters a spec offers, among the columns it actually draws (a column withheld by a power is not filterable). */
function filterCols(spec: Pick<ListSpec, "cols" | "filters">): ColSpec[] {
  return (spec.filters ?? []).flatMap((k) => spec.cols.filter((c) => c.k === k));
}

/** Rows whose column `c` shows `v` — matched on the words the list draws, so the choice and the cell cannot disagree. */
function byFilter(rows: ListRow[], c: ColSpec, v: string): ListRow[] {
  return rows.filter((r) => cellText(c, r.v[c.k]) === v);
}

/** The rows the filters, chip and search leave, sorted and grouped — every page of them. */
export function queryRows(
  spec0: Pick<ListSpec, "cols" | "chips" | "godownKey" | "sortDefault" | "groups" | "groupOrder" | "fold" | "filters" | "colFilters" | "subtabs" | "subGroup">,
  rows: ListRow[],
  query: ListQuery,
  flagWords: Record<string, [string, Tone]>,
): { list: ListRow[]; beforeFx: ListRow[]; beforeCf: ListRow[]; beforeSubtab: ListRow[]; beforeChip: ListRow[]; sort: ListSort | null; gk: string[] | null; gOf: (r: ListRow) => string; by: Map<string, ListRow[]> | null } {
  const spec = specForSubtab(spec0, query);
  const cols = spec.cols;
  let all = unfold(spec, rows, query);
  if (query.ids) {
    const ids = new Set(query.ids);
    /* A total is kept when it, or a part folded under it, was named. */
    all = all.filter((r) => ids.has(r.id) || (r.sub ?? []).some((x) => ids.has(x.id)));
  }
  if (spec.godownKey && query.gf) all = all.filter((r) => String(r.v[spec.godownKey!] ?? "") === query.gf);
  const beforeFx = all;
  for (const c of filterCols(spec)) if (query.fx[c.k]) all = byFilter(all, c, query.fx[c.k]);
  const beforeCf = all;
  all = byColFilters(all, cfCols(spec), query.cf ?? {}, null);
  const flag = query.flag;
  if (flag) all = all.filter((r) => r.flags.includes(flag));
  const beforeSubtab = all;
  const st = subtabOf(spec, query);
  if (st) all = all.filter((r) => inSubtab(spec, st, r));
  const beforeChip = all;
  if (spec.chips && query.chip) all = all.filter((r) => String(r.v[spec.chips!] ?? "") === query.chip);
  const ql = query.q.trim().toLowerCase();
  if (ql) all = all.filter((r) => rowMatches(cols, r, ql, flagWords));
  /* A sub-tab may carry its own order — oldest first on a queue — over the list's. */
  const byDefault = st?.sort ?? spec.sortDefault;
  const sort = query.sort ?? (byDefault ? { k: byDefault[0], d: byDefault[1] } : null);
  if (sort) {
    const by = cols.find((c) => c.k === sort.k)?.sortKey ?? sort.k;
    all = all.slice().sort((a, b) => {
      const x = a.v[by];
      const y = b.v[by];
      const c = typeof x === "number" && typeof y === "number" ? x - y : String(x ?? "").localeCompare(String(y ?? ""));
      return c * sort.d;
    });
  }
  const gk = spec.groups?.length && query.grp ? spec.groups : null;
  const gOf = (r: ListRow) => (gk ?? []).map((k) => cellText(colOf(cols, k), r.v[k])).join(" · ");
  if (!gk) return { list: all, beforeFx, beforeCf, beforeSubtab, beforeChip, sort, gk, gOf, by: null };
  /* Each group contiguous, in the order its first row appears. Pushed onto
     its own array — spreading a fresh copy per row was quadratic, and on a
     group of eight thousand that is the whole page load. */
  const by = new Map<string, ListRow[]>();
  for (const r of all) {
    const g = gOf(r);
    const at = by.get(g);
    if (at) at.push(r);
    else by.set(g, [r]);
  }
  /* A second level (`subGroup`) keeps its rows together inside their group. */
  if (spec.subGroup) for (const [g, rs] of by) by.set(g, clusterBySubGroup(spec.subGroup, rs));
  const order = spec.groupOrder;
  const rank = (g: string) => (order?.includes(g) ? order.indexOf(g) : (order?.length ?? 0));
  const ordered = order ? new Map([...by].sort(([a], [b]) => rank(a) - rank(b))) : by;
  return { list: Array.from(ordered.values()).flat(), beforeFx, beforeCf, beforeSubtab, beforeChip, sort, gk, gOf, by: ordered };
}

/**
 * THE SUB-TAB a query reads: the one it names, else the screen's first. A
 * sub-tab is a named set of the chips column's values (or a flag), so "Needs
 * a PO" is three stages at once — the work waiting — and the list opens on it
 * rather than on everything ever raised. One with neither is "All".
 */
export function subtabOf(spec: Pick<ListSpec, "subtabs">, query: Pick<ListQuery, "st">): ListSubtab | null {
  const tabs = spec.subtabs ?? [];
  if (!tabs.length) return null;
  return tabs.find((t) => t.id === query.st) ?? tabs[0];
}

/**
 * The spec as the open sub-tab reads it: its `view` merged over the list's
 * own. Applied by the page, the export and the browser alike.
 */
export function specForSubtab<T extends Pick<ListSpec, "subtabs">>(spec: T, query: Pick<ListQuery, "st">): T {
  const t = subtabOf(spec, query);
  return t?.view ? { ...spec, ...t.view } : spec;
}

export function inSubtab(spec: Pick<ListSpec, "chips">, t: ListSubtab, r: ListRow): boolean {
  if (t.flag && !r.flags.includes(t.flag)) return false;
  const k = t.k ?? spec.chips;
  if (!k) return true;
  const v = String(r.v[k] ?? "");
  if (t.in && !t.in.includes(v)) return false;
  if (t.notIn && t.notIn.includes(v)) return false;
  return true;
}

/** Each sub-tab's count, over the rows every other filter leaves. */
export function subtabCounts(spec: Pick<ListSpec, "chips" | "subtabs">, rows: ListRow[]): { id: string; n: number }[] {
  return (spec.subtabs ?? []).map((t) => ({ id: t.id, n: rows.filter((r) => inSubtab(spec, t, r)).length }));
}

/** The status-value chips over the rows before a chip is picked. */
export function chipCounts(spec: Pick<ListSpec, "chips">, rows: ListRow[]): { v: string; n: number }[] {
  if (!spec.chips) return [];
  const n = new Map<string, number>();
  for (const r of rows) {
    const v = String(r.v[spec.chips] ?? "");
    if (v) n.set(v, (n.get(v) ?? 0) + 1);
  }
  return Array.from(n, ([v, c]) => ({ v, n: c }));
}

/**
 * Each column filter's choices. A filter's counts are taken over the rows the
 * OTHER filters leave, so picking a product narrows the QC choices to that
 * product's — and a choice still picked is offered even where nothing now has
 * it, or the select would silently show "All" while the list is filtered.
 */
export function facetCounts(spec: Pick<ListSpec, "cols" | "filters">, rows: ListRow[], fx: Record<string, string>): Facet[] {
  const cs = filterCols(spec);
  return cs.map((c) => {
    let rs = rows;
    for (const o of cs) if (o.k !== c.k && fx[o.k]) rs = byFilter(rs, o, fx[o.k]);
    const n = new Map<string, number>();
    for (const r of rs) {
      const v = cellText(c, r.v[c.k]);
      if (v && v !== "—") n.set(v, (n.get(v) ?? 0) + 1);
    }
    if (fx[c.k] && !n.has(fx[c.k])) n.set(fx[c.k], 0);
    const opts = Array.from(n, ([v, x]) => ({ v, n: x })).sort((a, b) => a.v.localeCompare(b.v, undefined, { numeric: true }));
    return { k: c.k, l: c.l, opts };
  });
}

export function badgeWidths(cols: ColSpec[], rows: ListRow[], flagWords: Record<string, [string, Tone]>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of cols) {
    if (c.t === "s") out[c.k] = rows.reduce((n, r) => Math.max(n, r.v[c.k] == null ? 0 : String(r.v[c.k]).length), 0);
    if (c.t === "f") out[c.k] = rows.reduce((n, r) => r.flags.reduce((m, f) => Math.max(m, (flagWords[f]?.[0] ?? f).length), n), 0);
  }
  return out;
}

/**
 * The facts a group's header draws: the first row's values, except that a
 * fact the rows DISAGREE on is every value they carry, in order — a goods
 * receipt across two POs heads "PO-15, PO-16", never only its first line's,
 * and a first line with no value does not hide a later line's.
 */
export function groupHeadValues(rs: ListRow[], keys: string[]): ListRow["v"] {
  const head: ListRow["v"] = { ...(rs[0]?.v ?? {}) };
  for (const k of keys) {
    const seen: string[] = [];
    for (const r of rs) {
      const v = r.v[k];
      if (typeof v === "string" && v !== "" && !seen.includes(v)) seen.push(v);
    }
    if (seen.length > 1 || (seen.length === 1 && head[k] !== seen[0])) head[k] = seen.join(", ");
  }
  return head;
}

/**
 * `groupBulk`'s rows for a group: those carrying the bulk act's row action
 * (its `fits`, else its id) with nothing in its `why` and not held back for a
 * tick. Nothing while the spec offers no such bulk act — a person without the
 * tick has had it taken out of `bulk` already (`applyTicks`).
 */
export function groupBulkIds(spec: Pick<ListSpec, "groupBulk" | "bulk">, rs: ListRow[]): string[] {
  const gb = spec.groupBulk;
  const b = gb ? spec.bulk?.find((x) => x.id === gb.id) : undefined;
  if (!b) return [];
  const key = b.fits || b.id;
  return rs.filter((r) => r.actions?.some((a) => a.id === key && !a.why && !a.tickHidden)).map((r) => r.id);
}

/** `groupPrint`'s link for a group: its href with the group's distinct values of the key, in the rows' order. */
export function groupPrintHref(spec: ListSpec, rs: ListRow[]): string | undefined {
  const gp = spec.groupPrint;
  if (!gp) return undefined;
  const vals: string[] = [];
  for (const r of rs) {
    const v = r.v[gp.k];
    const t = v == null ? "" : String(v).trim();
    if (t && !vals.includes(t)) vals.push(t);
  }
  return vals.length ? `${gp.href}${encodeURIComponent(vals.join(","))}` : undefined;
}

/* ---------------------------------------------------------------------------
 * THE FIGURE CARDS AND THE FILTERS POP-UP.
 *
 * A card is worked out over every row the filters reach — all pages, not the
 * twenty-five drawn — and beside it the same figure over every row the list
 * read, so a filtered card says what it is part of. The pop-up's sections are
 * the screen's own `filters` where it names them, and otherwise found from the
 * rows: a column with a handful of values worth picking from, never one that
 * is a name per row.
 * ------------------------------------------------------------------------- */

/** The column types a pop-up section offers as a list of values. */
const LIST_TYPES = new Set(["b", "t", "s", "mono"]);
/** The most sections the pop-up finds for itself; a screen naming its own is not capped. */
const AUTO_SECTIONS = 6;
/** A column with more distinct values than this is a name per row, not something to filter by. */
const AUTO_MAX_VALUES = 40;

/** A spec's cards, as declared or — where it declares none — a Total and one per group aggregate. */
export function statSpecsOf(spec: Pick<ListSpec, "stats" | "agg" | "cols">): StatSpec[] {
  if (spec.stats) return spec.stats;
  const cap = (s: string) => s.replace(/^./, (c) => c.toUpperCase());
  return [
    { l: "Total" },
    ...aggsOf(spec.agg)
      .filter((a) => a.t !== "avg")
      .map((a): StatSpec => ({ l: cap(a.l), kind: "sum", k: a.k, ...(a.missing ? { missing: a.missing } : {}) })),
  ];
}

/** The columns the Filters pop-up offers, in order. */
export function panelCols(spec: Pick<ListSpec, "cols" | "filters" | "colFilters" | "chips" | "godownKey" | "stats" | "agg">, rows: ListRow[]): ColSpec[] {
  const usable = spec.cols.filter((c) => c.t !== "f" && c.t !== "map" && c.k !== spec.godownKey);
  const named = spec.filters?.length ? spec.filters : spec.colFilters ? usable.map((c) => c.k) : null;
  let picked: ColSpec[];
  if (named) picked = named.flatMap((k) => usable.filter((c) => c.k === k));
  else {
    picked = [];
    for (const c of usable) {
      if (picked.length >= AUTO_SECTIONS) break;
      if (!LIST_TYPES.has(c.t) || c.k === spec.chips) continue;
      const vals = new Set<string>();
      for (const r of rows) {
        const v = cellText(c, r.v[c.k]);
        if (v && v !== "—") vals.add(v);
        if (vals.size > AUTO_MAX_VALUES) break;
      }
      if (vals.size >= 2 && vals.size <= AUTO_MAX_VALUES && vals.size <= Math.max(2, rows.length * 0.6)) picked.push(c);
    }
  }
  /* The figures a screen adds up are the ones worth a from–to. */
  const sums = new Set([...aggsOf(spec.agg).map((a) => a.k), ...statSpecsOf(spec).filter((x) => x.kind === "sum" || x.kind === "avg").map((x) => x.k ?? "")]);
  for (const c of usable) if (isRangeCol(c) && sums.has(c.k) && !picked.includes(c)) picked.push(c);
  return picked;
}

/** The pop-up's sections: each column's choices over the rows every other filter leaves. */
export function panelSections(spec: ListSpec, rows: ListRow[], beforeCf: ListRow[], cf: Record<string, ColFilter>): PanelSection[] {
  const cols = panelCols(spec, rows);
  const facets = facetsFor(cols, cfCols(spec), beforeCf, cf);
  return cols.flatMap((c): PanelSection[] => {
    const f = facets[c.k];
    if (!f) return [];
    if (f.kind === "range") return [{ k: c.k, l: c.l, kind: "range", lo: f.lo, hi: f.hi, money: c.t === "m", ...(c.whole ? { whole: true } : {}), ...(c.u ? { u: c.u } : {}) }];
    /* A blank is not a choice anybody looks for, unless it is already ticked. */
    const opts = f.opts.filter((o) => o.v !== "—" || cf[c.k]?.in?.includes("—"));
    return [{ k: c.k, l: c.l, kind: "list", opts, more: f.more }];
  });
}

const whereMatch = (spec: Pick<ListSpec, "cols">, w: NonNullable<StatSpec["where"]>) => {
  if ("flag" in w) return (r: ListRow) => r.flags.includes(w.flag);
  const c = colOf(spec.cols, w.k);
  return (r: ListRow) => w.in.includes(cellText(c, r.v[w.k]));
};

/** What one card figure is over some rows. */
function figure(s: StatSpec, rows: ListRow[]): { v: number; missing: number } {
  const kind = s.kind ?? "count";
  if (kind === "count" || !s.k) return { v: rows.length, missing: 0 };
  const blank = (r: ListRow) => r.v[s.k!] == null || r.v[s.k!] === "";
  const have = rows.filter((r) => !blank(r));
  const missing = rows.length - have.length;
  if (kind === "distinct") return { v: new Set(have.map((r) => String(r.v[s.k!]))).size, missing };
  const sum = have.reduce((t, r) => t + (Number(r.v[s.k!]) || 0), 0);
  return { v: kind === "avg" ? (have.length ? sum / have.length : 0) : sum, missing };
}

/**
 * The cards, worked out over `shown` (every row the filters reach) and `base`
 * (every row the list read). A card on a column the spec does not carry — one
 * a power withholds — is left out rather than drawn as zero.
 */
export function statsOf(spec: ListSpec, shown: ListRow[], base: ListRow[], query: Pick<ListQuery, "chip" | "cf" | "flag">): StatValue[] {
  const has = (k: string) => spec.cols.some((c) => c.k === k);
  return statSpecsOf(spec).flatMap((s): StatValue[] => {
    if (s.k && !has(s.k)) return [];
    if (s.where && !("flag" in s.where) && !has(s.where.k)) return [];
    const m = s.where ? whereMatch(spec, s.where) : null;
    const rs = m ? shown.filter(m) : shown;
    const bs = m ? base.filter(m) : base;
    const f = figure(s, rs);
    const col = s.k ? spec.cols.find((c) => c.k === s.k) : undefined;
    let pick: StatPick | undefined;
    let on = false;
    if (s.where && "flag" in s.where) {
      pick = { flag: s.where.flag };
      on = query.flag === s.where.flag;
    } else if (s.where && s.where.in.length === 1) {
      const v = s.where.in[0];
      if (s.where.k === spec.chips) {
        pick = { chip: v };
        on = query.chip === v;
      } else {
        pick = { k: s.where.k, v };
        const cur = query.cf?.[s.where.k]?.in;
        on = !!cur && cur.length === 1 && cur[0] === v;
      }
    }
    return [
      {
        l: s.l,
        v: f.v,
        base: figure(s, bs).v,
        fmt: col?.t === "m" ? "m" : "n",
        ...(col?.whole ? { whole: true } : {}),
        ...(s.u ?? col?.u ? { u: s.u ?? col?.u } : {}),
        ...(s.tone ? { tone: s.tone } : {}),
        missing: s.missing ? f.missing : 0,
        ...(s.missing ? { missingLabel: s.missing } : {}),
        share: m && (s.kind ?? "count") === "count" ? (shown.length ? rs.length / shown.length : 0) : null,
        ...(pick ? { pick } : {}),
        on,
      },
    ];
  });
}

/** Whether anything narrows a list beyond the period it was read through. */
export function isFiltered(q: ListQuery): boolean {
  return !!(q.q.trim() || q.chip || q.gf || q.flag || q.ids || Object.keys(q.fx).length || Object.keys(q.cf ?? {}).length);
}

/** One page of a list, with everything the toolbar, the group headers and the pager need about the rest. */
export function pageOf(spec0: ListSpec, rows: ListRow[], query: ListQuery, flagWords: Record<string, [string, Tone]>): ListPage {
  const spec = specForSubtab(spec0, query);
  const r = queryRows(spec, rows, query, flagWords);
  /* A sub-tab whose rows are a different thing (`view`) offers filters over its own rows only. */
  const st = subtabOf(spec, query);
  const ownRows = (xs: ListRow[]) => (st?.view ? xs.filter((x) => inSubtab(spec, st, x)) : xs);
  const total = r.list.length;
  const pages = Math.max(1, Math.ceil(total / query.size));
  const page = Math.min(query.page, pages);
  const slice = r.list.slice((page - 1) * query.size, page * query.size);
  const groupOf: Record<string, string> = {};
  const groups: Record<string, ListGroup> = {};
  if (r.by) {
    for (const row of slice) {
      const g = r.gOf(row);
      groupOf[row.id] = g;
      if (groups[g]) continue;
      const rs = r.by.get(g) ?? [];
      const agg = aggsOf(spec.agg).map((a) => {
        if (!spec.cols.some((c) => c.k === a.k)) return null;
        const s = rs.reduce((t, x) => t + (Number(x.v[a.k]) || 0), 0);
        const missing = a.missing ? rs.filter((x) => x.v[a.k] == null || x.v[a.k] === "").length : 0;
        return { v: a.t === "avg" ? s / (rs.length || 1) : s, missing };
      });
      const print = groupPrintHref(spec, rs);
      const bulkIds = groupBulkIds(spec, rs);
      groups[g] = { n: rs.length, agg, ids: rs.map((x) => x.id), head: groupHeadValues(rs, spec.groupHead ?? []), ...(print ? { print } : {}), ...(bulkIds.length ? { bulkIds } : {}) };
    }
  }
  return {
    rows: slice,
    total,
    page,
    beforeChip: r.beforeChip.length,
    chips: chipCounts(spec, r.beforeChip),
    ...(spec.subtabs?.length ? { subtabs: subtabCounts(spec, r.beforeSubtab) } : {}),
    facets: facetCounts(spec, ownRows(r.beforeFx), query.fx),
    ...(spec.colFilters ? { colFacets: colFacetsOf(spec, r.beforeCf, query.cf ?? {}) } : {}),
    sort: r.sort,
    groupOf,
    groups,
    ...(r.by && spec.subGroup ? subGroupsOf(spec.subGroup, spec.cols, slice, r.list, unfold(spec, rows, query)) : {}),
    badgeChars: badgeWidths(spec.cols, ownRows(unfold(spec, rows, query)), flagWords),
    all: rows.length,
    stats: statsOf(spec, r.list, ownRows(unfold(spec, rows, query)), query),
    panel: panelSections(spec, ownRows(rows), ownRows(r.beforeCf), query.cf ?? {}),
    filtered: isFiltered(query),
  };
}

/** The filtered list as CSV, every page of it, as the Export button gives it. */
export function listCsv(spec0: ListSpec, rows: ListRow[], query: ListQuery, flagWords: Record<string, [string, Tone]>): { csv: string; n: number } {
  const spec = specForSubtab(spec0, query);
  const { list } = queryRows(spec, rows, query, flagWords);
  const head = spec.cols.map((c) => c.l).join(",");
  const body = list
    .map((r) =>
      spec.cols
        .map((c) => `"${(c.t === "f" ? r.flags.map((f) => flagWords[f]?.[0] ?? f).join("; ") : cellText(c, r.v[c.k])).replace(/"/g, '""')}"`)
        .join(","),
    )
    .join("\n");
  return { csv: `${head}\n${body}`, n: list.length };
}

/** One figure of the selection bar, added up. `missing` counts the ticked rows with no value. */
export type SelectionTotal = {
  k: string;
  l: string;
  v: number;
  missing: number;
  missingLabel?: string;
  allMissing?: boolean;
  /** Summed off a money column, so `v` is PAISE and is said in rupees. */
  money?: boolean;
};

/** One total as the bar says it: "1,240 kg", "1 order", "(2 without a weight)". */
export function selectionTotalText(t: SelectionTotal): string {
  const n = (v: number) => new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(v);
  const label = t.missingLabel ?? "with no value";
  /* Not one ticked row carries the figure: "0 kg" would read as weightless goods. */
  if (t.allMissing) return `— ${t.l} (all ${n(t.missing)} ${label})`;
  /* A money column holds paise: printed as a bare number, ₹2,000 read "2,00,000". */
  return `${t.money ? inr(t.v) : n(t.v)} ${t.l}${t.missing ? ` (${n(t.missing)} ${label})` : ""}`;
}

/**
 * What the selection bar says about the ticked rows: each `selectSum` figure,
 * over the rows among `rows` (folded rows included) whose id is ticked. `counted`
 * is how many of the ticked ids were found — a paged register cannot add up a
 * row outside the period it read, and says so rather than pretending.
 */
export function selectionTotals(spec: Pick<ListSpec, "selectSum"> & Partial<Pick<ListSpec, "cols">>, rows: ListRow[], ids: string[]): { counted: number; totals: SelectionTotal[] } {
  const want = new Set(ids);
  const picked = rows.flatMap((r) => [r, ...(r.sub ?? [])]).filter((r) => want.has(r.id));
  const totals = (spec.selectSum ?? []).map((f: SelectSum): SelectionTotal => {
    const blank = (r: ListRow) => r.v[f.k] == null || r.v[f.k] === "";
    const missing = picked.filter(blank).length;
    const v =
      f.kind === "distinct"
        ? new Set(picked.filter((r) => !blank(r)).map((r) => String(r.v[f.k]))).size
        : picked.reduce((t, r) => t + (Number(r.v[f.k]) || 0), 0);
    return {
      k: f.k,
      l: v === 1 && f.one ? f.one : f.l,
      v,
      missing: f.missing ? missing : 0,
      ...(f.missing ? { missingLabel: f.missing } : {}),
      ...(f.missing && picked.length > 0 && missing === picked.length ? { allMissing: true } : {}),
      ...(f.kind !== "distinct" && spec.cols?.find((c) => c.k === f.k)?.t === "m" ? { money: true } : {}),
    };
  });
  return { counted: new Set(picked.map((r) => r.id)).size, totals };
}

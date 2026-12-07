/* ---------------------------------------------------------------------------
 * THE SECOND LEVEL OF A GROUPED LIST (`ListSpec.subGroup`) — Bills: Party →
 * PR → lots.
 *
 * A sub-group's heading states a fact ONCE only where every row of the
 * sub-group agrees on it. Where they differ, or where some carry it and some
 * do not, the heading says so and each row draws its own. A blank is never
 * covered by a neighbour's value: one billed lot beside four unbilled ones
 * must not read as a billed PR.
 *
 * Judged over every row of the sub-group the screen loaded, not only the ones
 * the filters or this page left, so narrowing a list cannot make a mixed PR
 * look uniform.
 *
 * PURE.
 * ------------------------------------------------------------------------- */
import { cellText, fdLong, type CellValue, type ColSpec, type ListRow, type SubGroupSpec } from "./ui";

/** How many differing values a heading lists before it says "+ n more". */
const LISTED = 3;

export type SubFact = {
  k: string;
  l: string;
  /** What the heading says. */
  text: string;
  /** `same`: every row agrees. `missing`: none carries it. `differs`: they disagree, or only some carry it. */
  state: "same" | "missing" | "differs";
  /** What a row with no value says, where rows draw their own. */
  blank: string;
};

export type SubGroup = {
  title: string;
  /** Rows of the sub-group the filters leave, across every page. */
  shown: number;
  /** Rows of the sub-group the screen loaded. */
  all: number;
  /** Its first row was on an earlier page. */
  continued: boolean;
  facts: SubFact[];
};

export function summariseFact(col: Pick<ColSpec, "k" | "l" | "t">, values: (CellValue | undefined)[], blank: string): SubFact {
  const say = (v: CellValue) => (col.t === "d" ? fdLong(v) : cellText(col as ColSpec, v));
  const present = values.filter((v): v is string | number => v != null && v !== "");
  const distinct = [...new Set(present.map(String))];
  const none = values.length - present.length;
  const base = { k: col.k, l: col.l, blank };
  if (!distinct.length) return { ...base, text: blank, state: "missing" };
  if (distinct.length === 1 && !none) return { ...base, text: say(distinct[0]), state: "same" };
  const listed = distinct.slice(0, LISTED).map(say).join(", ");
  const more = distinct.length > LISTED ? ` + ${distinct.length - LISTED} more` : "";
  const parts = [distinct.length > 1 ? `${distinct.length} different: ${listed}${more}` : `${listed} on ${present.length} of ${values.length}`];
  if (none) parts.push(`${blank} on ${none} of ${values.length}`);
  return { ...base, text: parts.join(" · "), state: "differs" };
}

const keyOf = (spec: SubGroupSpec, r: ListRow) => String(r.v[spec.k] ?? r.id);

/** Rows of one sub-group brought together, in the order each sub-group first appears; the order within it is kept. */
export function clusterBySubGroup(spec: SubGroupSpec, rows: ListRow[]): ListRow[] {
  const by = new Map<string, ListRow[]>();
  for (const r of rows) {
    const k = keyOf(spec, r);
    const at = by.get(k);
    if (at) at.push(r);
    else by.set(k, [r]);
  }
  return Array.from(by.values()).flat();
}

/** The headings one page needs: `page` is the rows drawn, `list` every row the filters leave in order, `every` every row loaded. */
export function subGroupsOf(
  spec: SubGroupSpec,
  cols: ColSpec[],
  page: ListRow[],
  list: ListRow[],
  every: ListRow[],
): { subOf: Record<string, string>; subs: Record<string, SubGroup> } {
  const subOf: Record<string, string> = {};
  for (const r of page) subOf[r.id] = keyOf(spec, r);
  const wanted = new Set(Object.values(subOf));
  const gather = (rows: ListRow[]) => {
    const by = new Map<string, ListRow[]>();
    for (const r of rows) {
      const k = keyOf(spec, r);
      if (!wanted.has(k)) continue;
      const at = by.get(k);
      if (at) at.push(r);
      else by.set(k, [r]);
    }
    return by;
  };
  const inList = gather(list);
  const inAll = gather(every);
  const onPage = new Set(page.map((r) => r.id));
  const subs: Record<string, SubGroup> = {};
  for (const k of wanted) {
    const shown = inList.get(k) ?? [];
    const all = inAll.get(k) ?? shown;
    subs[k] = {
      title: String(all[0]?.v[spec.title] ?? ""),
      shown: shown.length,
      all: all.length,
      continued: !!shown[0] && !onPage.has(shown[0].id),
      facts: spec.facts.flatMap((f) => {
        const col = cols.find((c) => c.k === f.k);
        return col ? [summariseFact(col, all.map((r) => r.v[f.k]), f.blank)] : [];
      }),
    };
  }
  return { subOf, subs };
}

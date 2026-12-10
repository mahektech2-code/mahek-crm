import { z } from "zod";

/* ---------------------------------------------------------------------------
 * WHAT AN ANSWER CAN SHOW besides its words: a table, a bar chart, a line
 * chart or a row of headline figures — and a record's name as a link to it.
 *
 * Plain text was the only thing the drawer could draw, so "which of my
 * customers owe the most" came back as twenty "- " lines the reader had to
 * scan, could not sort and could not click through. The model asks for a
 * block through the `show` tool (team-ask-service.ts) by giving it a QUERY,
 * not rows: the server runs that query under the same views, guard and
 * savepoint as `run_sql`, and the block is built here from what the database
 * returned. The model never types a figure into a table, so a table cannot
 * carry a number that is not in the book.
 *
 * Values travel raw (paise, ml, basis points) with a format beside them; the
 * drawer formats them (`ask-blocks.tsx`), so a sort sorts on the number and
 * the CSV export carries the figure rather than "₹1.2L".
 *
 * PURE: no I/O, no clock. Tested in team-ask.test.ts.
 * ------------------------------------------------------------------------- */

export const ASK_FORMATS = ["text", "number", "paise", "ml", "bp", "percent", "date", "datetime"] as const;
export type AskFormat = (typeof ASK_FORMATS)[number];

export const ASK_BLOCK_KINDS = ["table", "bar", "line", "figures"] as const;
export type AskBlockKind = (typeof ASK_BLOCK_KINDS)[number];

/** What a row's first column can link to. Each app says which it has. */
export const ASK_LINK_KINDS = ["customer", "person"] as const;
export type AskLinkKind = (typeof ASK_LINK_KINDS)[number];

export type AskBlockColumn = { key: string; label: string; format: AskFormat };

export type AskBlock = {
  kind: AskBlockKind;
  title: string;
  columns: AskBlockColumn[];
  /** Values in column order. Numbers are numbers; everything else is text. */
  rows: Array<Array<string | number | null>>;
  /** Per row, where its first column opens — null where it opens nothing. */
  links?: Array<string | null>;
  /** Rows the query returned, which may be more than `rows` carries. */
  rowCount: number;
  /** The business date it was read on — how a date in it is printed, and how old it is when reopened. */
  asOf: string;
};

/** The most rows a block carries to the drawer. */
export const BLOCK_MAX_ROWS = 200;
/** The most columns a table shows — wider than this is not readable in a drawer. */
export const BLOCK_MAX_COLUMNS = 8;
/** A figures block is a row of tiles. */
export const FIGURES_MAX = 4;

/** The `show` tool's input. Every field is required (nullable, not optional) so strict structured output accepts it. */
export const showInput = z.object({
  purpose: z.string().describe("Five to eight words saying what this shows, e.g. 'Customers owing the most'."),
  sql: z.string().describe("ONE read-only SELECT whose columns are exactly what the block shows, in order."),
  as: z
    .enum(ASK_BLOCK_KINDS)
    .describe(
      "table: a list of records. bar: a comparison — first column the label, second a number. line: a trend — first column a date or month, then a number. figures: one row of two to four headline numbers.",
    ),
  title: z.string().describe("A short heading for the block, e.g. 'Top 10 by outstanding'."),
  columns: z
    .array(
      z.object({
        key: z.string().describe("The column's name in the query result."),
        label: z.string().describe("The heading the reader sees, e.g. 'Owes'."),
        format: z
          .enum(ASK_FORMATS)
          .describe(
            "paise: money stored in paise (shown as rupees). ml: a volume in ml (shown as litres). bp: basis points (shown as percent). percent: already a percent. date / datetime / number / text as they say.",
          ),
      }),
    )
    .describe("The columns to show, in order. Leave out id columns."),
  link: z
    .object({
      column: z.string().describe("The result column holding the id, e.g. customer_id."),
      to: z.enum(ASK_LINK_KINDS),
    })
    .nullable()
    .describe("Make each row's first column open that record. Select the id column for it; it is not shown."),
});
export type ShowInput = z.infer<typeof showInput>;

const NUMERIC: ReadonlySet<AskFormat> = new Set(["number", "paise", "ml", "bp", "percent"]);
export const isNumericFormat = (f: AskFormat) => NUMERIC.has(f);

/** An id fit to go into a URL path. Anything else gets no link rather than an escaped one. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function asNumber(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function asText(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  return JSON.stringify(v);
}

export type BlockResult = { ok: true; block: AskBlock } | { ok: false; reason: string };

/**
 * Build the block a `show` call asked for from the rows its query returned.
 *
 * `rows` are already plain (dates as text in IST — `plain()` in the service).
 * `linkFor` is the app's answer to "where does this kind of record open", or
 * null when the app has no such screen; a link kind the app lacks is dropped,
 * not refused, because the table is still worth showing.
 *
 * A chart the rows cannot draw — no number to plot, one point on a line —
 * becomes a table rather than an error: the reader still gets the rows.
 */
export function buildBlock(
  input: Omit<ShowInput, "purpose" | "sql">,
  rows: Record<string, unknown>[],
  resultColumns: string[],
  linkFor: (kind: AskLinkKind, id: string) => string | null,
  /** Today's business date. */
  day: string,
): BlockResult {
  const present = new Set(resultColumns.length ? resultColumns : Object.keys(rows[0] ?? {}));
  const linkColumn = input.link?.column ?? null;

  let columns: AskBlockColumn[] = input.columns
    .filter((c) => present.has(c.key) && c.key !== linkColumn)
    .map((c) => ({ key: c.key, label: c.label.trim().slice(0, 40) || c.key, format: c.format }));
  const missing = input.columns.filter((c) => !present.has(c.key)).map((c) => c.key);
  if (missing.length && !columns.length) {
    return { ok: false, reason: `The query has no column named ${missing.join(", ")}. Name the columns exactly as the query returns them.` };
  }
  if (!columns.length) {
    // No columns named: show what the query returned, minus the link column.
    columns = [...present]
      .filter((k) => k !== linkColumn)
      .map((k) => ({ key: k, label: k.replace(/_/g, " "), format: "text" as const }));
  }
  if (!columns.length) return { ok: false, reason: "The query returned no columns to show." };

  let kind: AskBlockKind = input.as;
  if (kind === "figures") columns = columns.slice(0, FIGURES_MAX);
  columns = columns.slice(0, BLOCK_MAX_COLUMNS);

  const numericAt = columns.findIndex((c, i) => i > 0 && isNumericFormat(c.format));
  if ((kind === "bar" || kind === "line") && numericAt < 0) kind = "table";
  if (kind === "line" && rows.length < 2) kind = "table";
  if (kind === "figures" && !columns.some((c) => isNumericFormat(c.format))) kind = "table";

  const kept = (kind === "figures" ? rows.slice(0, 1) : rows.slice(0, BLOCK_MAX_ROWS));
  const out = kept.map((r) => columns.map((c) => (isNumericFormat(c.format) ? asNumber(r[c.key]) : asText(r[c.key]))));

  let links: Array<string | null> | undefined;
  if (input.link && present.has(input.link.column) && kind !== "figures") {
    const to = input.link.to;
    links = kept.map((r) => {
      const id = asText(r[input.link!.column]);
      return id && SAFE_ID.test(id) ? linkFor(to, id) : null;
    });
    if (!links.some(Boolean)) links = undefined;
  }

  return {
    ok: true,
    block: {
      kind,
      title: input.title.trim().slice(0, 80) || "Result",
      columns,
      rows: out,
      ...(links ? { links } : {}),
      rowCount: rows.length,
      asOf: day,
    },
  };
}

/**
 * What the model is told a block showed: enough rows to write its sentence
 * about, not the whole table (the reader already sees that).
 */
export function blockSummary(block: AskBlock, preview = 15) {
  return {
    shown: block.kind,
    rowCount: block.rowCount,
    columns: block.columns.map((c) => c.key),
    firstRows: block.rows.slice(0, preview),
    note: "The reader can already see this block. Do not repeat its rows; write one or two sentences that lead with the answer.",
  };
}

/** A block named in a conversation's history, so "and of those…" keeps its meaning. */
export function blockMention(block: AskBlock): string {
  return `[Showed ${block.kind === "table" ? "a table" : block.kind === "figures" ? "figures" : `a ${block.kind} chart`}: ${block.title}, ${block.rowCount} row${block.rowCount === 1 ? "" : "s"}]`;
}

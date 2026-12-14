import "server-only";
import { answerLanguageKey, answerLanguageNote, type AskVoice } from "@/lib/ask-voice";
import { createHash } from "node:crypto";
import { isStepCount, streamText, tool, type ModelMessage } from "ai";
import { z } from "zod";
import { sql as pg } from "@/db";
import type { ReservedSql } from "postgres";
import { requireCapability } from "@/lib/access-control";
import { listUserApps, listUserModules } from "@/lib/access";
import { APP_TIMEZONE, calendarDate } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import { today } from "@/lib/recompute";
import { aiAvailable, aiModels } from "@/lib/ai-model";
import { managerScope } from "@/lib/services/sales-service";
import { isPermanentRefusal } from "@/lib/voice-readiness";
import { mcpAccessVersion } from "@/lib/mcp/app-context";
import { TABLES, allowedTables, buildViews, connectorTables, type BuiltView, type TableSpec } from "@/lib/team-ask/catalog";
import { CRM_MODULE_LABEL, CRM_TABLES } from "@/lib/team-ask/crm-catalog";
import { resolveScope, scopedUserIds } from "@/lib/access-control";
import { guardSql } from "@/lib/team-ask/sql-guard";
import { accessRules, identityRules, type AskReach } from "@/lib/team-ask/boundary";
import { TtlCache, normaliseQuestion, normaliseSql } from "@/lib/team-ask/cache";
import { BLOCK_MAX_ROWS, blockSummary, buildBlock, showInput, type AskBlock, type AskLinkKind } from "@/lib/team-ask/blocks";

/* ---------------------------------------------------------------------------
 * "Ask about the team", answered from the database.
 *
 * IT USED TO BE HANDED A SUMMARY, and that is why it could not answer. The
 * first version gave the model one pre-written brief — this month's figures
 * and today's attendance — and forbade it anything else, so "when did Mahesh
 * take leave this year", "which shops did Priya visit on Tuesday" and "how
 * many salesmen do I have in Nagpur" all met "I don't have that". A manager
 * asks about the whole of the team's record, not about the one page somebody
 * guessed they would ask about.
 *
 * So the model writes its own reads now, through ONE tool, `run_sql`, as many
 * times as a question needs. What makes that safe is not the prompt:
 *
 *  1. EVERY QUESTION GETS ITS OWN TRANSACTION, holding temporary views named
 *     after the real tables and built by `team-ask/catalog.ts` for THIS person
 *     — only the tables their Sales Dashboard screens show (the Access screen's
 *     own answer), only the rows `managerScope()` lets them see, and never a
 *     credential or an identity number.
 *  2. `search_path` IS `pg_temp` ALONE, so those views are the only relations
 *     an unqualified name can reach, and `sql-guard.ts` refuses a qualified
 *     one, a `pg_*` function and anything that runs a query from a string.
 *  3. THE TRANSACTION IS READ ONLY and is ROLLED BACK at the end, so nothing
 *     can be written and the views vanish with it. Each query also runs inside
 *     a savepoint under a statement timeout, so a bad or slow query costs the
 *     model one retry rather than the whole answer.
 *
 * The session's zone is `APP_TIMEZONE`, so `current_date` and a timestamp
 * cast to a date mean the working day in India — the rule this codebase keeps
 * everywhere else, applied to SQL nobody here wrote.
 *
 * WHAT IT CANNOT DO is act. There is no write, no approval and no nudge.
 *
 * IT CAN SHOW AS WELL AS SAY. A second tool, `show`, takes a query and how to
 * draw it — a table, a bar or line chart, a row of figures, each row's name a
 * link to its record — and the server runs that query exactly as `run_sql`
 * would and builds the block from the rows (`team-ask/blocks.ts`). The model
 * names columns and formats; it never types a figure into the table.
 * ------------------------------------------------------------------------- */

export type AskTurn = { role: "user" | "assistant"; text: string };

export type AskEvent =
  | { type: "step"; text: string }
  | { type: "delta"; text: string }
  | { type: "block"; block: AskBlock }
  | { type: "done"; queries: number; dbQueries: number; cached: boolean; ms: number }
  | { type: "error"; message: string };

const MAX_ROWS = 200;
const MAX_RESULT_CHARS = 40_000;
/** Rows a `show` query keeps — a block carries at most BLOCK_MAX_ROWS of them. */
const BLOCK_ROWS_READ = BLOCK_MAX_ROWS;
/** Blocks in one answer: more than this is a report, not an answer. */
const MAX_BLOCKS = 3;

/* ------------------------------------------------------------ the schema */

type Shape = { columns: Map<string, string[]>; enums: Map<string, string[]>; at: number };
let shapeCache: Shape | null = null;

/**
 * The real columns of every table the catalog names, and the values of every
 * enum column, read once per process every ten minutes. The column list is
 * read from the database rather than typed beside the catalog so a column
 * added by a migration reaches the panel without anybody remembering it.
 */
async function shape(): Promise<Shape> {
  if (shapeCache && Date.now() - shapeCache.at < 600_000) return shapeCache;
  const names = [...new Set([...TABLES, ...CRM_TABLES].map((t) => t.table))];
  const rows = await pg<{ table_name: string; column_name: string; udt_name: string; data_type: string }[]>`
    select table_name, column_name, udt_name, data_type
      from information_schema.columns
     where table_schema = 'public' and table_name in ${pg(names)}
     order by table_name, ordinal_position
  `;
  const enumRows = await pg<{ typname: string; label: string }[]>`
    select t.typname, e.enumlabel as label
      from pg_type t join pg_enum e on e.enumtypid = t.oid
     order by t.typname, e.enumsortorder
  `;
  const byType = new Map<string, string[]>();
  for (const r of enumRows) byType.set(r.typname, [...(byType.get(r.typname) ?? []), r.label]);
  const columns = new Map<string, string[]>();
  const enums = new Map<string, string[]>();
  for (const r of rows) {
    columns.set(r.table_name, [...(columns.get(r.table_name) ?? []), r.column_name]);
    if (r.data_type === "USER-DEFINED" && byType.has(r.udt_name)) {
      enums.set(`${r.table_name}.${r.column_name}`, byType.get(r.udt_name)!);
    }
  }
  shapeCache = { columns, enums, at: Date.now() };
  return shapeCache;
}

function describe(views: BuiltView[], enums: Map<string, string[]>): string {
  return views
    .map((v) => {
      const cols = v.columns
        .map((c) => {
          const values = enums.get(`${v.table}.${c}`);
          return values ? `${c} [${values.join("|")}]` : c;
        })
        .join(", ");
      return `${v.table} — ${v.about}\n  columns: ${cols}`;
    })
    .join("\n");
}

/* ------------------------------------------------------------ the results */

/** A value as the model should read it: instants in IST, dates as dates. */
function plain(value: unknown, typeOid: number | undefined): unknown {
  if (value instanceof Date) {
    /* A DATE column: the driver parses it as UTC midnight, so read it back in UTC. */
    if (typeOid === 1082) return calendarDate(value, "UTC");
    return (
      new Intl.DateTimeFormat("en-CA", {
        timeZone: APP_TIMEZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
        .format(value)
        .replace(",", "") + " IST"
    );
  }
  return value;
}

function serialise(rows: Record<string, unknown>[] & { columns?: Array<{ name: string; type: number }> }) {
  const types = new Map((rows.columns ?? []).map((c) => [c.name, c.type]));
  const kept = rows.slice(0, MAX_ROWS).map((r) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) out[k] = plain(v, types.get(k));
    return out;
  });
  let json = JSON.stringify(kept);
  let truncated = rows.length > MAX_ROWS;
  if (json.length > MAX_RESULT_CHARS) {
    json = json.slice(0, MAX_RESULT_CHARS);
    truncated = true;
  }
  return { rowCount: rows.length, truncated, rows: json };
}

/* -------------------------------------------------------------- the prompt */

function systemPrompt(input: {
  name: string;
  userId: string;
  day: string;
  scopeLine: string;
  schema: string;
  missing: string[];
  /** How far this person's tables reach — what they may be told about. */
  reach: AskReach;
  /** Who is asking and about what — the Sales Dashboard's manager unless the CRM's prompt is asked for. */
  crm?: boolean;
  /** What a row can link to in this app, and the id column that names it. */
  linkKinds: Array<{ kind: AskLinkKind; idColumn: string }>;
}): string {
  const reader = input.crm ? "reader" : "manager";
  return [
    input.crm
      ? "You answer questions from a member of the telecalling team in Mahek Marketing India's CRM (thinner and paint products, sold to shops across India) about the customers in their book: who owes what, who is due to order, calls made and promised, reminders, complaints, orders, bills and payments."
      : "You answer a sales manager's questions about their field team at Mahek Marketing India (thinner and paint products, sold to shops across India).",
    "You have a read-only Postgres database through two tools: run_sql to read, and show to put a table or chart in front of the reader. Answer ONLY from what your queries return — never invent, estimate or guess a name, figure or date. If the data cannot answer, say so plainly.",
    "",
    "HOW TO WORK",
    "- Go straight to the query; do not ask the manager to clarify unless the question is truly ambiguous. Prefer one well-built query with joins and aggregates over many small ones; run more only when needed.",
    input.crm
      ? "- Find a customer by name with ILIKE on customers.name (and contact_person, phone). Find people by name with ILIKE on users.name. A lead is customers.kind = 'lead' and not customers.third_party and customers.lead_converted_at is null — a third-party shop is never a lead."
      : "- Find people by name with ILIKE on users.name (and employees.name). A field salesman is a user with an app_access row where app = 'field'.",
    "- The session time zone is Asia/Kolkata: current_date is today in India, and some_timestamp::date gives the Indian date. Timestamps in results are already shown in IST.",
    "- Money columns ending _paise, and orders.total_amount / bills.amount / payment_receipts.amount / customers.outstanding, are in PAISE: divide by 100 for rupees. Show rupees with Indian grouping, e.g. ₹1,25,000.",
    "- Volumes in ml: divide by 1000 for litres. *_bp columns are basis points: divide by 100 for percent.",
    "- Always aggregate in SQL (count, sum) rather than counting rows yourself, and LIMIT long lists. Never select every column of a big table.",
    "- Use only the tables and columns listed below; schema-qualified names, comments and pg_* functions are refused. The same rules hold for the SQL you give to show.",
    "",
    "HOW TO ANSWER",
    "- Lead with the answer. Be short: a sentence or two. Use names, not ids.",
    "- Plain text only: no markdown headings, bold, code or tables. A list of up to three items may be written, one per line starting with '- '.",
    `- Never show SQL, table names or ids to the ${reader}.`,
    "",
    "SHOWING RATHER THAN LISTING (the show tool)",
    "- When the answer is more than three records, a comparison, or a trend, call show with the query instead of writing the list out. The reader sees it as a sortable table or chart; it can be exported.",
    "- as='table' for records (customers, bills, calls); 'bar' to compare amounts across names, months or people (first column the label, second the number, at most about 15 rows, sorted); 'line' for a trend over time (first column the date or month in order, then the number); 'figures' for two to four headline totals in ONE row.",
    "- Select exactly the columns to show, in order, with readable aliases; ORDER BY what matters and LIMIT (a table at most 50 rows unless asked for all). Keep money in paise, volumes in ml and *_bp in basis points and give the format — the screen converts them.",
    ...(input.linkKinds.length
      ? [
          `- Make names clickable: ${input.linkKinds.map((l) => `link.to='${l.kind}' with the ${l.idColumn} column selected`).join("; ")}. Put the name first. The id column is hidden.`,
        ]
      : ["- link must be null here: this app has no record screen to open."]),
    "- After a show, write one or two sentences that lead with the answer (the total, the biggest, the count). Do not repeat the block's rows in words.",
    "- A short factual answer (one number, one name, yes or no) needs no block.",
    "- Answer in the language the question was asked in.",
    "- If something is not available because of this person's access (listed below), say which screen access they would need.",
    "",
    ...accessRules(input.reach, input.crm ? "crm" : "sales"),
    "",
    ...identityRules(),
    "",
    input.crm ? "TABLES YOU CAN READ (all already narrowed to this person's book)" : "TABLES YOU CAN READ (all already narrowed to what this manager may see)",
    input.schema,
    ...(input.missing.length
      ? ["", `NOT AVAILABLE to this ${input.crm ? "person" : "manager"} (their access does not include the screen):`, ...input.missing.map((m) => `- ${m}`)]
      : []),
    "",
    /* THE PARTS THAT CHANGE GO LAST. OpenAI caches a prompt by its prefix, so
       the rules and the schema — identical for everybody who sees the same
       rows, every question of the day — come first and are read from its
       cache; only the date and the name below are new each time. */
    input.scopeLine,
    `The ${input.crm ? "person" : "manager"} asking is ${input.name} (user id ${input.userId}). Today is ${input.day}.`,
  ].join("\n");
}

const MODULE_LABEL: Record<string, string> = {
  "sales.leave": "Leave",
  "sales.attendance": "Attendance",
  "sales.salary": "Salary",
  "sales.live": "Live map",
  "sales.journeys": "Journeys & visits",
  "sales.orders": "Orders",
  "sales.payments": "Payments",
  "sales.invoices": "Invoices",
  "sales.expenses": "Expenses",
  "sales.tasks": "Tasks",
  "sales.performance": "Performance",
  "sales.targets": "Sales Targets",
  "sales.field-reports": "Field reports",
  "sales.activity-history": "Activity history",
  "sales.approvals": "Approvals",
  "sales.samples": "Samples",
  "sales.leads": "Leads",
};


/* --------------------------------------------------------------- the memory */

/** Everything about one person that does not change from question to question. */
type AskContext = {
  userId: string;
  name: string;
  /** The views that express what they may read, in build order. */
  statements: string[];
  /** A hash of those statements: equal only for people who see the same rows. */
  visibility: string;
  /** The prompt, less the question. */
  system: string;
  /** Today's business date, as the prompt states it. */
  day: string;
  /** Where a row of each link kind opens: a path prefix the id is appended to. */
  links: Partial<Record<AskLinkKind, string>>;
  /** The same reading as the prompt states it, for the AI connector's `describe_*` tools. */
  brief: { scopeLine: string; schema: string; missing: string[]; reach: AskReach };
};

const contexts = new TtlCache<AskContext>(500);
const results = new TtlCache<ReturnType<typeof serialise>>(2_000);
/** A `show` query's plain rows, keyed like `results` — same visibility, same SQL. */
const rowsCache = new TtlCache<{ rows: Record<string, unknown>[]; columns: string[] }>(500);
const answers = new TtlCache<{ text: string; queries: number; blocks: AskBlock[] }>(1_000);

/**
 * What this person may read, resolved once and then remembered.
 *
 * Resolving it is the scope (territories, the people in them), the grants and
 * the module rows — several round trips that every question would otherwise
 * repeat. It is remembered for `salesAsk.contextCacheSeconds`, so a change on
 * the Access screen or the Territory screen reaches the panel within that
 * window rather than on the next keystroke; that is the price of not paying
 * those round trips on every question, and it is a setting.
 */
async function contextFor(
  user: { id: string; name: string },
  ttlSeconds: number,
  /** The AI connector's reading: `CONNECTOR_NEVER_TABLES` left out. */
  forConnector = false,
): Promise<AskContext> {
  /* The connector's views are keyed by the person's access version, so a
     changed grant is a cache miss on the very next question. */
  const cacheKey = forConnector ? `${user.id}:mcp:${mcpAccessVersion() ?? "x"}` : user.id;
  const tables = forConnector ? connectorTables(TABLES) : TABLES;
  const cached = contexts.get(cacheKey);
  if (cached) return cached;

  const [apps, scope, day, { columns, enums }] = await Promise.all([
    listUserApps(user.id),
    managerScope(),
    today(),
    shape(),
  ]);
  /* No module rows means every module — but only for somebody actually
     GRANTED the Sales Dashboard. `listUserModules` alone would answer with
     the whole app for somebody who holds none of it. */
  const modules = new Set(
    apps.includes("sales") ? (await listUserModules(user.id, "sales")).map((m) => m.key) : [],
  );

  const { statements, views } = buildViews({
    salesmanIds: scope.salesmanIds,
    selfId: user.id,
    own: Boolean(scope.own),
    modules,
    columns,
    tables,
  });

  const allowed = new Set(allowedTables(modules, tables).map((t) => t.table));
  const missing = tables.filter((t) => !allowed.has(t.table)).map(
    (t) => `${t.table} — needs ${t.modules.map((m) => MODULE_LABEL[m] ?? m).join(" or ")}`,
  );
  const scopeLine = scope.national
    ? "They see the whole company: every salesman and every customer."
    : scope.own
      ? "They see only their own book."
      : `They oversee ${scope.regions.length ? scope.regions.join(", ") : "a region"}: ${scope.salesmanIds?.length ?? 0} salesmen and the customers those salesmen hold. Nobody else is in the tables.`;

  const ctx: AskContext = {
    userId: user.id,
    name: user.name,
    statements,
    visibility: createHash("sha256").update(statements.join(";\n")).digest("hex"),
    system: systemPrompt({
      name: user.name,
      userId: user.id,
      day,
      scopeLine,
      schema: describe(views, enums),
      missing,
      reach: scope.national ? "national" : scope.own ? "own" : "team",
      linkKinds: [{ kind: "person", idColumn: "the salesman's user id (users.id)" }],
    }),
    day,
    links: { person: "/sales/people/" },
    brief: { scopeLine, schema: describe(views, enums), missing, reach: scope.national ? "national" : scope.own ? "own" : "team" },
  };
  contexts.set(cacheKey, ctx, ttlSeconds * 1000);
  return ctx;
}

/* -------------------------------------------------------------- the session */

/**
 * The database side of ONE question, opened only if a query actually misses
 * the cache.
 *
 * A question whose every query was asked a moment ago — the same chip pressed
 * by two managers, the same question asked twice — never takes a connection
 * at all. The first miss reserves one, opens the transaction and builds the
 * views; later misses in the same question reuse it; `close` rolls it all
 * back and hands the connection to the pool.
 */
class Session {
  private conn: ReservedSql | null = null;
  private opening: Promise<ReservedSql> | null = null;
  dbQueries = 0;

  constructor(
    private readonly ctx: AskContext,
    private readonly queryTimeoutSeconds: number,
  ) {}

  private async open(): Promise<ReservedSql> {
    const conn = await pg.reserve();
    this.conn = conn;
    await conn.unsafe("begin");
    for (const s of this.ctx.statements) await conn.unsafe(s);
    await conn.unsafe("set local search_path = pg_temp");
    await conn.unsafe(`set local timezone = '${APP_TIMEZONE}'`);
    await conn.unsafe(`set local statement_timeout = '${Math.max(1, Math.floor(this.queryTimeoutSeconds))}s'`);
    await conn.unsafe("set transaction read only");
    return conn;
  }

  async run(text: string): Promise<Record<string, unknown>[]> {
    this.opening ??= this.open();
    const conn = await this.opening;
    this.dbQueries += 1;
    await conn.unsafe("savepoint q");
    try {
      const rows = await conn.unsafe(text, [], { prepare: false });
      await conn.unsafe("release savepoint q");
      return rows as unknown as Record<string, unknown>[];
    } catch (e) {
      await conn.unsafe("rollback to savepoint q");
      throw e;
    }
  }

  async close(): Promise<void> {
    if (this.opening) await this.opening.catch(() => undefined);
    const conn = this.conn;
    this.conn = null;
    if (!conn) return;
    try {
      await conn.unsafe("rollback");
    } catch {
      /* nothing was written; the connection is released either way */
    } finally {
      conn.release();
    }
  }
}

/* ------------------------------------------------------------- the answer */

/**
 * Resolve and remember what this person may read, before they have typed.
 *
 * The drawer calls this as it opens, so the first question starts with its
 * context already built. Cheap to call twice: the second is a cache hit.
 */
export async function warmTeamAsk(): Promise<void> {
  try {
    const ctx = await requireCapability("team.report");
    const config = await getConfig();
    if (!config["salesAsk.enabled"]) return;
    await contextFor(ctx.user, config["salesAsk.contextCacheSeconds"]);
  } catch {
    /* warming is a courtesy; the question will say what went wrong */
  }
}

/** The limits one ask runs under — the salesAsk.* settings, with the model chosen per app. */
type AskLimits = {
  model: string;
  reasoningEffort: string;
  maxQueries: number;
  timeoutSeconds: number;
  queryTimeoutSeconds: number;
  resultCacheSeconds: number;
  answerCacheSeconds: number;
};

async function limitsFor(model: string): Promise<AskLimits> {
  const config = await getConfig();
  return {
    model,
    reasoningEffort: config["salesAsk.reasoningEffort"],
    maxQueries: config["salesAsk.maxQueries"],
    timeoutSeconds: config["salesAsk.timeoutSeconds"],
    queryTimeoutSeconds: config["salesAsk.queryTimeoutSeconds"],
    resultCacheSeconds: config["salesAsk.resultCacheSeconds"],
    answerCacheSeconds: config["salesAsk.answerCacheSeconds"],
  };
}

/**
 * The model, the one tool and the stream, for any app's context. Throws on a
 * failure; the caller turns it into a sentence.
 */
async function answerStream(
  ctx: AskContext,
  limits: AskLimits,
  question: string,
  history: AskTurn[],
  emit: (e: AskEvent) => void,
  started: number,
  voice: AskVoice | null = null,
): Promise<void> {
  /* A FRESH QUESTION ASKED A MOMENT AGO IS ANSWERED FROM MEMORY. Only a
     fresh one: "and last month?" means something different after every
     conversation, so a follow-up always goes to the model. */
  const answerKey = history.length ? null : `${ctx.visibility}|${normaliseQuestion(question)}${answerLanguageKey(voice)}`;
  const remembered = answerKey ? answers.get(answerKey) : undefined;
  if (remembered) {
    for (const block of remembered.blocks) emit({ type: "block", block });
    emit({ type: "delta", text: remembered.text });
    emit({ type: "done", queries: 0, dbQueries: 0, cached: true, ms: Date.now() - started });
    return;
  }

  const live = new Session(ctx, limits.queryTimeoutSeconds);
  try {
    const resultTtl = limits.resultCacheSeconds * 1000;
    let queries = 0;
    let text = "";
    const blocks: AskBlock[] = [];

    /** One read, through the guard and the cache — what both tools run. */
    const read = async (
      sqlText: string,
    ): Promise<{ ok: true; rows: Record<string, unknown>[]; columns: string[] } | { ok: false; error: string }> => {
      const guard = guardSql(sqlText);
      if (!guard.ok) return { ok: false, error: guard.reason };
      const cacheKey = `rows|${ctx.visibility}|${normaliseSql(guard.sql)}`;
      const hit = rowsCache.get(cacheKey);
      if (hit) return { ok: true, ...hit };
      try {
        const raw = (await live.run(guard.sql)) as Record<string, unknown>[] & { columns?: Array<{ name: string; type: number }> };
        const types = new Map((raw.columns ?? []).map((c) => [c.name, c.type]));
        const rows = raw.slice(0, BLOCK_ROWS_READ).map((r) => {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(r)) out[k] = plain(v, types.get(k));
          return out;
        });
        const value = { rows, columns: (raw.columns ?? []).map((c) => c.name) };
        rowsCache.set(cacheKey, value, resultTtl);
        return { ok: true, ...value };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    };

    const messages: ModelMessage[] = [
      ...history.slice(-8).map((t) => ({ role: t.role, content: t.text.slice(0, 4000) }) as ModelMessage),
      { role: "user", content: question + answerLanguageNote(voice) },
    ];

    /* Streamed, so the first model answers or nobody does. */
    const [chosen] = await aiModels(limits.model, { effort: limits.reasoningEffort as "minimal" | "low" | "medium" | "high" });
    if (!chosen) throw new Error(NO_KEY);
    const result = streamText({
      model: chosen.model,
      system: ctx.system,
      messages,
      tools: {
        show: tool({
          description:
            "Show the reader a table, a bar chart, a line chart or a row of headline figures, built from ONE read-only SELECT against the same tables as run_sql. The rows come straight from the query; you name the columns, their headings and formats. Returns a preview of what was shown.",
          inputSchema: showInput,
          execute: async ({ purpose, sql: sqlText, ...spec }) => {
            queries += 1;
            emit({ type: "step", text: purpose });
            const got = await read(sqlText);
            if (!got.ok) return { error: got.error };
            const built = buildBlock(spec, got.rows, got.columns, (kind, id) => {
              const base = ctx.links[kind];
              return base ? `${base}${encodeURIComponent(id)}` : null;
            }, ctx.day);
            if (!built.ok) return { error: built.reason };
            if (blocks.length >= MAX_BLOCKS) return { error: `At most ${MAX_BLOCKS} blocks in one answer. Write the rest in words.` };
            blocks.push(built.block);
            emit({ type: "block", block: built.block });
            return blockSummary(built.block);
          },
        }),
        run_sql: tool({
          description:
            "Run ONE read-only PostgreSQL SELECT (or WITH … SELECT) against the tables listed in the instructions, and get the rows back as JSON (at most 200 rows). Use unqualified table names.",
          inputSchema: z.object({
            purpose: z
              .string()
              .describe("Five to eight words saying what this query finds, e.g. 'Leave Mahesh took this year'."),
            sql: z.string().describe("The query."),
          }),
          execute: async ({ purpose, sql: text }) => {
            queries += 1;
            emit({ type: "step", text: purpose });
            const guard = guardSql(text);
            if (!guard.ok) return { error: guard.reason };
            /* THE SAME READ UNDER THE SAME VISIBILITY IS READ ONCE. The key
               carries the hash of the views, so it can only ever be served
               to somebody who would have got exactly these rows anyway. */
            const cacheKey = `mcp:${mcpAccessVersion() ?? "x"}|${ctx.visibility}|${normaliseSql(guard.sql)}`;
            const hit = results.get(cacheKey);
            if (hit) return hit;
            try {
              const out = serialise(await live.run(guard.sql));
              results.set(cacheKey, out, resultTtl);
              return out;
            } catch (e) {
              return { error: e instanceof Error ? e.message : String(e) };
            }
          },
        }),
      },
      stopWhen: isStepCount(Math.max(2, limits.maxQueries + 1)),
      maxRetries: 1,
      abortSignal: AbortSignal.timeout(Math.max(10, limits.timeoutSeconds) * 1000),
      providerOptions: {
        anthropic: { ...chosen.providerOptions.anthropic, disableParallelToolUse: true },
        openai: {
          ...chosen.providerOptions.openai,
          parallelToolCalls: false,
          // Everybody who sees the same rows shares one prompt prefix.
          promptCacheKey: `ask-${ctx.visibility.slice(0, 32)}`,
        },
      },
    });

    for await (const part of result.fullStream) {
      if (part.type === "text-delta" && part.text) {
        text += part.text;
        emit({ type: "delta", text: part.text });
      } else if (part.type === "error") {
        throw part.error;
      }
    }

    if (!text.trim()) {
      emit({ type: "delta", text: "I could not put an answer together from the data for that. Try asking it another way." });
    } else if (answerKey) {
      answers.set(answerKey, { text, queries, blocks }, limits.answerCacheSeconds * 1000);
    }
    emit({ type: "done", queries, dbQueries: live.dbQueries, cached: false, ms: Date.now() - started });
  } finally {
    await live.close();
  }
}

/** A failure, in words somebody can act on. */
function failure(e: unknown, accessLine: string): string {
  const detail = e instanceof Error ? e.message : String(e);
  return isPermanentRefusal(detail)
    ? "The AI provider refused the request — the connected account may be out of credit, the key may be invalid, or the model name in settings may be wrong. Check Admin Console → Integrations."
    : /timeout|aborted/i.test(detail)
      ? "That took too long to answer. Try a narrower question."
      : /capability|not allowed|forbidden|sign in/i.test(detail)
        ? accessLine
        : "Could not answer just now. Try again in a moment.";
}

const NO_KEY =
  "No AI account is connected yet. Add an Anthropic or OpenAI key in Admin Console → Integrations and this will start working.";

/**
 * Answer one question, sending progress and the answer's text as it arrives.
 *
 * `emit` is called with steps ("Leave Mahesh took this year"), text deltas,
 * and a final `done` or `error`. Never throws.
 */
export async function askTeamStream(
  question: string,
  history: AskTurn[],
  emit: (e: AskEvent) => void,
  /** Asked by voice: what was said, so the answer comes back in that language. */
  voice: AskVoice | null = null,
): Promise<void> {
  const started = Date.now();
  try {
    const scope = await requireCapability("team.report");
    const config = await getConfig();
    if (!config["salesAsk.enabled"]) {
      emit({ type: "error", message: "Ask about the team is switched off in Admin Console → Settings → Sales Dashboard." });
      return;
    }
    if (!(await aiAvailable())) {
      emit({ type: "error", message: NO_KEY });
      return;
    }
    const ctx = await contextFor(scope.user, config["salesAsk.contextCacheSeconds"]);
    await answerStream(ctx, await limitsFor(config["salesAsk.model"]), question, history, emit, started, voice);
  } catch (e) {
    console.error("Ask about the team failed:", e instanceof Error ? e.message : e);
    emit({ type: "error", message: failure(e, "Your access does not include asking about the team.") });
  }
}

/* ------------------------------------------------------------- the CRM's */

/**
 * What one CRM user may read: the CRM catalog, narrowed to the people
 * `resolveScope()` puts in their book and the CRM screens they hold.
 */
async function crmContextFor(user: { id: string; name: string }, ttlSeconds: number, forConnector = false): Promise<AskContext> {
  const cacheKey = forConnector ? `crm:${user.id}:mcp:${mcpAccessVersion() ?? "x"}` : `crm:${user.id}`;
  const cached = contexts.get(cacheKey);
  if (cached) return cached;

  const [apps, scope, day, { columns, enums }] = await Promise.all([
    listUserApps(user.id),
    resolveScope(),
    today(),
    shape(),
  ]);
  const modules = new Set(
    apps.includes("crm") ? (await listUserModules(user.id, "crm")).map((m) => m.key) : [],
  );
  const ids = scopedUserIds(scope.scope);
  const tables: TableSpec[] = forConnector ? connectorTables(CRM_TABLES) : CRM_TABLES;
  const { statements, views } = buildViews({
    salesmanIds: ids,
    selfId: user.id,
    own: scope.role === "associate",
    modules,
    columns,
    tables,
  });
  const allowed = new Set(allowedTables(modules, tables).map((t) => t.table));
  const missing = tables
    .filter((t) => !allowed.has(t.table))
    .map((t) => `${t.table} — needs ${t.modules.map((m) => CRM_MODULE_LABEL[m] ?? m).join(" or ")}`);
  const scopeLine =
    ids === null
      ? "They see the whole company's book: every customer."
      : ids.length <= 1
        ? "They see only their own book: the customers assigned to them."
        : `They see their team's book: the customers of ${ids.length} people. Nobody else's customers are in the tables.`;

  const ctx: AskContext = {
    userId: user.id,
    name: user.name,
    statements,
    visibility: createHash("sha256").update(statements.join(";\n")).digest("hex"),
    system: systemPrompt({
      name: user.name,
      userId: user.id,
      day,
      scopeLine,
      schema: describe(views, enums),
      missing,
      reach: ids === null ? "national" : ids.length <= 1 ? "own" : "team",
      crm: true,
      linkKinds: [{ kind: "customer", idColumn: "customers.id" }],
    }),
    day,
    links: { customer: "/crm/customers/" },
    brief: { scopeLine, schema: describe(views, enums), missing, reach: ids === null ? "national" : ids.length <= 1 ? "own" : "team" },
  };
  contexts.set(cacheKey, ctx, ttlSeconds * 1000);
  return ctx;
}

/** Build what this person may read before they type. A courtesy; never throws. */
export async function warmCrmAsk(): Promise<void> {
  try {
    const user = (await resolveScope()).user;
    const config = await getConfig();
    if (!config["crmAsk.enabled"]) return;
    await crmContextFor(user, config["salesAsk.contextCacheSeconds"]);
  } catch {
    /* the question will say what went wrong */
  }
}

/**
 * Ask the CRM: the same stream as "Ask about the team", over the CRM catalog
 * and the asker's own book. Never throws.
 */
export async function askCrmStream(
  question: string,
  history: AskTurn[],
  emit: (e: AskEvent) => void,
  /** Asked by voice: what was said, so the answer comes back in that language. */
  voice: AskVoice | null = null,
): Promise<void> {
  const started = Date.now();
  try {
    const { user } = await resolveScope();
    const config = await getConfig();
    if (!config["crmAsk.enabled"]) {
      emit({ type: "error", message: "Ask the CRM is switched off in Admin Console → Settings → AI assistants." });
      return;
    }
    if (!(await aiAvailable())) {
      emit({ type: "error", message: NO_KEY });
      return;
    }
    const ctx = await crmContextFor(user, config["salesAsk.contextCacheSeconds"]);
    await answerStream(ctx, await limitsFor(config["crmAsk.model"]), question, history, emit, started, voice);
  } catch (e) {
    console.error("Ask the CRM failed:", e instanceof Error ? e.message : e);
    emit({ type: "error", message: failure(e, "Your access does not include asking the CRM.") });
  }
}

/* ------------------------------------------------- the AI connector's door */

/**
 * The same tables, views and guard, for the AI connector's `query_crm` and
 * `query_team` tools — the person's own assistant writes the SQL, so no model
 * runs here. What they may read is built exactly as Ask AI builds it.
 */
async function connectorContext(kind: "crm" | "sales"): Promise<AskContext> {
  const config = await getConfig();
  if (kind === "sales") {
    const scope = await requireCapability("team.report");
    return contextFor(scope.user, config["salesAsk.contextCacheSeconds"], true);
  }
  const { user } = await resolveScope();
  return crmContextFor(user, config["salesAsk.contextCacheSeconds"], true);
}

export async function connectorSqlBrief(kind: "crm" | "sales"): Promise<{ scope: string; tables: string; notReadable: string[]; rules: string[] }> {
  const ctx = await connectorContext(kind);
  return {
    scope: ctx.brief.scopeLine,
    tables: ctx.brief.schema,
    notReadable: ctx.brief.missing,
    rules: [
      ...accessRules(ctx.brief.reach, kind),
      "One read-only SELECT (or WITH … SELECT) per call, unqualified table names. Aggregate in SQL and LIMIT long lists.",
      "Money columns are paise (divide by 100 for rupees), volumes are ml, *_bp are basis points. Times are IST.",
    ],
  };
}

export async function connectorRunSql(kind: "crm" | "sales", text: string): Promise<{ ok: true; rowCount: number; truncated: boolean; rows: string } | { ok: false; error: string }> {
  const guard = guardSql(text);
  if (!guard.ok) return { ok: false, error: guard.reason };
  const ctx = await connectorContext(kind);
  const config = await getConfig();
  const cacheKey = `mcp:${mcpAccessVersion() ?? "x"}|${ctx.visibility}|${normaliseSql(guard.sql)}`;
  const hit = results.get(cacheKey);
  if (hit) return { ok: true, ...hit };
  const live = new Session(ctx, config["salesAsk.queryTimeoutSeconds"]);
  try {
    const out = serialise(await live.run(guard.sql));
    results.set(cacheKey, out, config["salesAsk.resultCacheSeconds"] * 1000);
    return { ok: true, ...out };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    await live.close();
  }
}

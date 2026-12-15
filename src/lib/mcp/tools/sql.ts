import "server-only";
import { z } from "zod";
import { connectorRunSql, connectorSqlBrief } from "@/lib/services/team-ask-service";
import { ToolError, defineTool } from "../tool";

/* ---------------------------------------------------------------------------
 * Questions no typed tool answers, in SQL the assistant writes — over the
 * SAME temporary views Ask AI builds for this person: their tables, their
 * rows, inside a read-only transaction that is rolled back, behind the same
 * guard (`team-ask/sql-guard.ts`). Two catalogs: the CRM's (the person's
 * book) and the Sales Dashboard's (a manager's field team).
 * ------------------------------------------------------------------------- */

/* A question in SQL reaches the whole book at once, so it needs the screen that
   shows the whole book: somebody narrowed to Reminders keeps their reminders,
   not a query over every customer. */
const KINDS = {
  crm: { app: "crm", screens: ["crm.customers"], label: "CRM book", about: "customers, leads, calls, reminders, complaints, orders, bills and payments in the person's own book (their team's, for a manager)" },
  sales: { app: "sales", screens: ["sales.activity-history"], label: "field team", about: "a sales manager's field team: visits, journeys, attendance, leave, orders taken in the field, targets" },
} as const;

/* Ask AI's serialiser cuts a long answer mid-JSON; the text then goes as it is. */
function rowsOf(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function pair(kind: keyof typeof KINDS) {
  const k = KINDS[kind];
  const describe = defineTool({
    name: `describe_${kind === "crm" ? "crm" : "team"}_tables`,
    title: `What the ${k.label} tables hold`,
    description: `The tables and columns this person may query about ${k.about}, how far their access reaches, and the rules for answering. Call before query_${kind === "crm" ? "crm" : "team"}.`,
    apps: [k.app],
    modules: { [k.app]: k.screens },
    write: false,
    input: z.object({}),
    async run() {
      const brief = await connectorSqlBrief(kind);
      return { summary: brief.scope, data: brief };
    },
  });
  const query = defineTool({
    name: `query_${kind === "crm" ? "crm" : "team"}`,
    title: `Query the ${k.label}`,
    description: `Run ONE read-only PostgreSQL SELECT (or WITH … SELECT) over the tables describe_${kind === "crm" ? "crm" : "team"}_tables lists, already limited to what this person may see. At most 200 rows come back. For questions the other tools do not answer.`,
    apps: [k.app],
    modules: { [k.app]: k.screens },
    write: false,
    input: z.object({
      purpose: z.string().trim().min(3).max(120).describe("What this query finds, in a few words."),
      sql: z.string().trim().min(6).max(8000),
    }),
    async run({ sql }) {
      const out = await connectorRunSql(kind, sql);
      if (!out.ok) throw new ToolError(`The query was refused or failed: ${out.error}`);
      return {
        summary: `${out.rowCount} row${out.rowCount === 1 ? "" : "s"}${out.truncated ? " (cut short)" : ""}.`,
        data: { rowCount: out.rowCount, truncated: out.truncated, rows: rowsOf(out.rows) },
      };
    },
  });
  return [describe, query];
}

export const SQL_TOOLS = [...pair("crm"), ...pair("sales")];

import "server-only";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { mcpCalls, mcpDaily } from "@/db/schema";
import { today } from "@/lib/recompute";
import { accessSnapshot, mcpSettings } from "./access-snapshot";
import { connections, type ConnectionRow } from "./admin-service";
import { refusal, toolAccess, type Hidden } from "./policy";
import { TOOLS } from "./tools";

/* ---------------------------------------------------------------------------
 * WHAT ONE PERSON'S ASSISTANT CAN DO, RIGHT NOW — for the launcher card and
 * the /connector page. Answered by the very functions every tool call runs
 * (`refusal`, `toolAccess`) over the same fresh snapshot, so what the page
 * says and what the assistant gets cannot drift apart.
 * ------------------------------------------------------------------------- */

/** A question to try, per tool — shown only when that tool is available. */
const EXAMPLES: Record<string, string> = {
  outstanding: "Who in my book owes the most, and how overdue are they?",
  my_day: "Who should I call first today, and why?",
  reminders: "What reminders are due today?",
  find_customers: "Find Anand Traders and summarise their last three orders.",
  customer_statement: "Show me Sai Paint Depot's statement for this year.",
  activity: "How many calls did I connect this week, and how many orders came of them?",
  my_tasks: "What tasks are late?",
  query_crm: "Which customers ordered in September but not since?",
  query_team: "Which salesman met the most customers this month?",
  my_leave: "How much leave do I have left?",
  erp_stock: "How much Epoxy Thinner is in stock at each godown?",
  team_targets: "How is my team doing against this month's targets?",
  log_call: "Log that I called Om Sai Traders and they asked for a call back on Friday.",
  raise_order: "Raise an order for 10 cans of thinner for Anand Traders.",
};

export type ConnectorStatus = {
  /** Why they cannot use it, in words — or null. */
  refused: string | null;
  reads: { name: string; title: string }[];
  changes: { name: string; title: string }[];
  /** Tools not offered, grouped by why. */
  notOffered: { why: string; titles: string[] }[];
  examples: string[];
  connections: ConnectionRow[];
  usedToday: { calls: number; rows: number; writes: number; orders: number };
  limits: { rows: number; writes: number; orders: number };
  recent: { at: Date; tool: string; title: string; ok: boolean; error: string | null }[];
  writesEnabled: boolean;
};

function grouped(hidden: Hidden[]): { why: string; titles: string[] }[] {
  const by = new Map<string, string[]>();
  for (const h of hidden) by.set(h.why, [...(by.get(h.why) ?? []), h.tool.title]);
  return [...by.entries()].map(([why, titles]) => ({ why, titles }));
}

export async function connectorStatus(userId: string): Promise<ConnectorStatus> {
  const [snapshot, { settings, config }, mine, day] = await Promise.all([accessSnapshot(userId), mcpSettings(), connections(userId), today()]);
  const [[use], recentRows] = await Promise.all([
    db.select().from(mcpDaily).where(and(eq(mcpDaily.day, day), eq(mcpDaily.userId, userId))).limit(1),
    db.select({ at: mcpCalls.at, tool: mcpCalls.tool, ok: mcpCalls.ok, error: mcpCalls.error }).from(mcpCalls).where(eq(mcpCalls.userId, userId)).orderBy(desc(mcpCalls.at)).limit(30),
  ]);
  const refused = snapshot ? refusal(snapshot, settings) : "This account is not active.";
  /* As a connection that allowed changes would see it: the page says what is possible. */
  const access = snapshot && !refused ? toolAccess(TOOLS, snapshot, "read write", settings) : { visible: [], hidden: [] };
  const titleOf = new Map(TOOLS.map((t) => [t.name, t.title]));
  return {
    refused,
    reads: access.visible.filter((v) => !v.tool.write).map((v) => ({ name: v.tool.name, title: v.tool.title })),
    changes: access.visible.filter((v) => v.tool.write).map((v) => ({ name: v.tool.name, title: v.tool.title })),
    notOffered: grouped(access.hidden),
    examples: access.visible.map((v) => EXAMPLES[v.tool.name]).filter((x): x is string => !!x).slice(0, 6),
    connections: mine,
    usedToday: { calls: use?.calls ?? 0, rows: use?.rows ?? 0, writes: use?.writes ?? 0, orders: use?.orders ?? 0 },
    limits: { rows: config["mcp.dailyRowBudget"], writes: config["mcp.dailyWriteCap"], orders: config["mcp.dailyOrderCap"] },
    recent: recentRows.map((r) => ({ ...r, title: titleOf.get(r.tool) ?? r.tool })),
    writesEnabled: settings.writesEnabled,
  };
}

/** The launcher card's one line — cheap: no tool list. */
export async function connectorCard(userId: string): Promise<{ show: boolean; line: string }> {
  const [snapshot, { settings }, mine] = await Promise.all([accessSnapshot(userId), mcpSettings(), connections(userId)]);
  if (!snapshot || refusal(snapshot, settings)) return { show: false, line: "" };
  if (!mine.length) return { show: true, line: "Use MahekOne from Claude or ChatGPT" };
  const names = [...new Set(mine.map((c) => c.assistant))].join(" and ");
  return { show: true, line: `Connected to ${names}` };
}

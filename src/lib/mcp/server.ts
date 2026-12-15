import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { auditLog, mcpCalls, mcpDaily, mcpGrants, mcpPreviews } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { today } from "@/lib/recompute";
import { mcpAppContext } from "./app-context";
import { LIST_TOOL, askedFor, catalogue, gatewayTools, schemaOf, wrongDoor } from "./gateway";
import { json } from "./http";
import { wwwAuthenticate } from "./metadata";
import { mcpPathOf } from "./paths";
import { principalFor, type McpPrincipal } from "./oauth-service";
import { bearerToken } from "./paths";
import { ToolError, type Tool, type ToolContext } from "./tool";
import { TOOLS } from "./tools";
import { accessSnapshot, mcpSettings } from "./access-snapshot";
import { hasScope, hashToken, newToken } from "./oauth-rules";
import { countRows, maskLists, refusal, shouldMask, toolAccess, visibleTools, type AccessSnapshot, type McpSettings } from "./policy";

/* ---------------------------------------------------------------------------
 * THE MCP ENDPOINT: JSON-RPC over Streamable HTTP, stateless, JSON replies.
 *
 * Every POST carries one message and its bearer token; nothing is kept
 * between requests but the token. Stateless suits the droplet — no session
 * table, no stream held open — and it is what lets each request run exactly
 * one tool, so the per-request caches (`resolveScope`, `getCurrentUser`) can
 * never carry one tool's app into another's.
 *
 * The server only runs tools. No model runs here: the assistant is the
 * person's own, so a question costs Mahek a few queries and nothing else.
 * ------------------------------------------------------------------------- */

const SUPPORTED = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const SERVER_INFO = { name: "mahekone", title: "MahekOne", version: "1.0.0" };

const INSTRUCTIONS = [
  "MahekOne is Mahek Marketing India's workspace: customers, calls, dues, orders, stock, tasks. Every tool runs as the signed-in person and sees only what they can see in the app.",
  "Start with `whoami` if you need to know who they are and what they hold. Find a customer with `find_customers` before asking for their details; tools take the ids it returns.",
  "When somebody asks WHY — why a customer is or isn't on the call list, how dues or a score were worked out — use explain_call, explain_outstanding or explain_score and give the app's own reason. Do not work a rule out yourself from raw figures or SQL when one of these answers it.",
  "Your list of MahekOne's tools may be older than MahekOne. Before saying it cannot do something, call mahekone_tools for what it can do now, and run a tool you do not have through run_lookup or run_change.",
  "Never show an id to the person — use names. Ids are for passing between tools.",
  "Amounts are Indian rupees, already formatted unless a field ends in _paise (divide by 100). Dates are YYYY-MM-DD in India's day.",
  "If a read comes back narrowed to their own book or team, say so — never present it as the company's figure.",
  "Before any tool that changes something, tell the person exactly what will be saved and wait for them to agree.",
  "An order or a payment promise comes back first as NOT SAVED YET with a confirm_token: show the person the preview, and only once they agree send the identical request again with that token.",
  "Phone numbers and email addresses in long lists may come back partly hidden (98•••••363). That is deliberate: open the one customer to see their own details. Never try to work around it.",
  "If a tool answers 'Not available', this person's access changed or does not include it — tell them, and do not retry.",
].join("\n");

/* ------------------------------------------------------------ rate limit */

const recent = new Map<string, number[]>();
function overLimit(grantId: string, perMinute: number): boolean {
  const now = Date.now();
  const hits = (recent.get(grantId) ?? []).filter((t) => now - t < 60_000);
  if (hits.length >= perMinute) {
    recent.set(grantId, hits);
    return true;
  }
  hits.push(now);
  recent.set(grantId, hits);
  return false;
}

/* ------------------------------------------------------------- json-rpc */

type RpcId = string | number | null;
type RpcMessage = { jsonrpc?: string; id?: RpcId; method?: string; params?: Record<string, unknown> };

const rpcResult = (id: RpcId, result: unknown) => json({ jsonrpc: "2.0", id, result });
const rpcError = (id: RpcId, code: number, message: string, status = 200) => json({ jsonrpc: "2.0", id, error: { code, message } }, status);

function describeTool(tool: Tool) {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: schemaOf(tool),
    annotations: {
      title: tool.title,
      readOnlyHint: !tool.write,
      destructiveHint: tool.write && tool.destructive === true,
      idempotentHint: !tool.write,
      openWorldHint: false,
    },
  };
}

function hashArgs(tool: string, args: unknown): string {
  const stable = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(stable) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])])) : v;
  return createHash("sha256").update(tool + "\n" + JSON.stringify(stable(args))).digest("hex");
}

/** Errors in words. Internals never leave the server. */
function sentence(e: unknown): string {
  if (e instanceof ToolError) return e.message;
  const digest = (e as { digest?: string } | null)?.digest;
  if (typeof digest === "string" && digest.startsWith("NEXT_REDIRECT")) return "Your MahekOne session ended. Reconnect the assistant.";
  const name = (e as { name?: string } | null)?.name;
  const message = e instanceof Error ? e.message : "";
  if (name === "NotPermittedError" || /not permitted|not allowed|outside your|capability/i.test(message)) {
    return "That is outside what your MahekOne access lets you see or do.";
  }
  if (e instanceof z.ZodError) return e.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
  return "That did not work on MahekOne's side. Try again in a moment.";
}

function toolText(summary: string, data: unknown): string {
  return data === undefined ? summary : `${summary}\n\n${JSON.stringify(data)}`;
}

function toolReply(summary: string, data: unknown, isError = false) {
  const structured = data === undefined ? undefined : data && typeof data === "object" && !Array.isArray(data) ? data : { items: data };
  return {
    content: [{ type: "text", text: toolText(summary, data) }],
    ...(structured ? { structuredContent: structured } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

/* ---------------------------------------------------------------- call */

/** Everything one request knows about who is asking — read fresh, once. */
type Caller = {
  principal: McpPrincipal;
  snapshot: AccessSnapshot;
  settings: McpSettings;
  config: Awaited<ReturnType<typeof mcpSettings>>["config"];
  ip: string | null;
  /** The connector address used: `/mcp`, or the old `/api/mcp`. */
  via: string | null;
};

/* At most `mcp.maxConcurrentCalls` tools at once in this process, and one SQL
   question at a time per person: a burst of assistants waits its turn rather
   than taking the CRM's connections. */
let running = 0;
const sqlBusy = new Set<string>();

async function withSlot<T>(limit: number, fn: () => Promise<T>): Promise<T | null> {
  for (let waited = 0; running >= limit; waited += 100) {
    if (waited >= 5_000) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
  running++;
  try {
    return await fn();
  } finally {
    running--;
  }
}

async function dailyUse(userId: string, day: string) {
  const [row] = await db.select().from(mcpDaily).where(and(eq(mcpDaily.day, day), eq(mcpDaily.userId, userId))).limit(1);
  return row ?? { calls: 0, rows: 0, writes: 0, orders: 0, refused: 0 };
}

async function addUse(userId: string, day: string, add: { rows: number; write: boolean; order: boolean; refused: boolean }) {
  await db
    .insert(mcpDaily)
    .values({ day, userId, calls: 1, rows: add.rows, writes: add.write ? 1 : 0, orders: add.order ? 1 : 0, refused: add.refused ? 1 : 0 })
    .onConflictDoUpdate({
      target: [mcpDaily.day, mcpDaily.userId],
      set: {
        calls: sql`${mcpDaily.calls} + 1`,
        rows: sql`${mcpDaily.rows} + ${add.rows}`,
        writes: sql`${mcpDaily.writes} + ${add.write ? 1 : 0}`,
        orders: sql`${mcpDaily.orders} + ${add.order ? 1 : 0}`,
        refused: sql`${mcpDaily.refused} + ${add.refused ? 1 : 0}`,
      },
    })
    .catch((e) => console.error("mcp daily use failed:", e instanceof Error ? e.message : e));
}

const ORDER_TOOLS: ReadonlySet<string> = new Set(["raise_order"]);

async function callTool(caller: Caller, params: Record<string, unknown>) {
  const { principal, snapshot, settings, config } = caller;
  /* A call through one of the three permanent tools becomes a call to the tool
     it names, here, before anything is checked — see gateway.ts. */
  const asked = askedFor(params);
  const name = asked.kind === "list" ? LIST_TOOL : asked.name;
  const access = toolAccess(TOOLS, snapshot, principal.scopes, settings);
  const found = access.visible.find((v) => v.tool.name === name);
  const day = await today();

  const started = Date.now();
  const record = async (tool: string, write: boolean, ok: boolean, error: string | null, extra: { result?: unknown; rows?: number; refused?: boolean; argsHash?: string | null }) => {
    await db
      .insert(mcpCalls)
      .values({
        id: `mcpx_${randomUUID().replaceAll("-", "").slice(0, 20)}`,
        grantId: principal.grantId,
        userId: principal.userId,
        tool,
        write,
        ok,
        ms: Date.now() - started,
        error,
        argsHash: extra.argsHash ?? null,
        result: write && ok ? ((extra.result ?? null) as object | null) : null,
        rows: extra.rows ?? 0,
        ip: caller.ip,
        via: caller.via,
        refused: extra.refused ?? false,
      })
      .catch((e) => console.error("mcp call record failed:", e instanceof Error ? e.message : e));
    await addUse(principal.userId, day, { rows: extra.rows ?? 0, write: write && ok, order: ok && ORDER_TOOLS.has(tool), refused: extra.refused ?? false });
  };
  const refuse = async (tool: string, write: boolean, why: string) => {
    await record(tool, write, false, why, { refused: true });
    return toolReply(why, undefined, true);
  };

  const tooFast = () => overLimit(principal.grantId, config["mcp.rateLimitPerMinute"]);
  const slowDown = `Too many requests — MahekOne allows ${config["mcp.rateLimitPerMinute"]} a minute per connection. Wait a moment.`;

  if (asked.kind === "list") {
    if (tooFast()) return refuse(LIST_TOOL, false, slowDown);
    const out = catalogue(access.visible, asked.names);
    await record(LIST_TOOL, false, true, null, {});
    return toolReply(out.summary, out.data);
  }
  if (!found) {
    const hidden = access.hidden.find((h) => h.tool.name === name);
    if (!hidden) return toolReply(`There is no tool called ${name || "that"}. ${LIST_TOOL} lists what there is now.`, undefined, true);
    /* Said in words, so the assistant stops trying: access may have changed since it listed the tools. */
    return refuse(name, hidden.tool.write, `Not available: ${hidden.why}. MahekOne answers by this person's access as it is right now.`);
  }
  const { tool, app } = found;
  const wrong = wrongDoor(tool, asked.expects);
  if (wrong) return toolReply(wrong, undefined, true);
  if (tooFast()) return refuse(tool.name, tool.write, slowDown);

  /* The day's budgets. */
  const used = await dailyUse(principal.userId, day);
  if (!tool.write && used.rows >= config["mcp.dailyRowBudget"]) {
    return refuse(tool.name, false, `This person has read ${used.rows} rows through assistants today, which is MahekOne's daily limit. Reading starts again tomorrow; the app itself is unaffected.`);
  }
  if (tool.write && used.writes >= config["mcp.dailyWriteCap"]) {
    return refuse(tool.name, true, `This person has made ${used.writes} changes through assistants today, which is MahekOne's daily limit. Make further changes in the app.`);
  }
  if (ORDER_TOOLS.has(tool.name) && used.orders >= config["mcp.dailyOrderCap"]) {
    return refuse(tool.name, true, `This person has raised ${used.orders} orders through assistants today, which is MahekOne's daily limit. Raise further orders in the app.`);
  }

  const parsed = tool.input.safeParse(asked.args);
  /* With the fields it takes: the assistant may be working from an older copy of them. */
  if (!parsed.success) return toolReply(sentence(parsed.error), { arguments: schemaOf(tool) }, true);
  const args = parsed.data as Record<string, unknown>;
  const { confirm_token: confirmTokenArg, ...bound } = args;
  const argsHash = tool.write ? hashArgs(tool.name, bound) : null;

  /* A write sent twice inside the window is answered once. */
  const window = config["mcp.duplicateWriteSeconds"];
  if (tool.write && window > 0) {
    const [dup] = await db
      .select({ result: mcpCalls.result })
      .from(mcpCalls)
      .where(and(eq(mcpCalls.grantId, principal.grantId), eq(mcpCalls.argsHash, argsHash!), eq(mcpCalls.ok, true), gt(mcpCalls.at, new Date(Date.now() - window * 1000))))
      .orderBy(desc(mcpCalls.at))
      .limit(1);
    if (dup) {
      const r = dup.result as { summary?: string; data?: unknown } | null;
      return toolReply(`Already done a moment ago — not saved twice. ${r?.summary ?? ""}`.trim(), r?.data);
    }
  }

  const isSql = tool.name.startsWith("query_");
  if (isSql && sqlBusy.has(principal.userId)) {
    return refuse(tool.name, false, "Another question for this person is still running. Ask again when it has answered.");
  }

  const reply = await withSlot(config["mcp.maxConcurrentCalls"], async () => {
    if (isSql) sqlBusy.add(principal.userId);
    try {
      const user = await getCurrentUser();
      if (!user) throw new ToolError("Your MahekOne session ended. Reconnect the assistant.");
      if (tool.write) {
        const { serverLocked } = await import("@/lib/hrms/services/workday");
        if (await serverLocked(user)) {
          throw new ToolError("MahekOne is locked for this person — they need to punch in, or resume from their break, before anything can be saved.");
        }
      }
      const ctx: ToolContext = {
        user,
        userId: user.id,
        userName: user.name,
        app,
        held: snapshot.held,
        level: app ? snapshot.levels[app] : undefined,
        open: snapshot.open,
        grantId: principal.grantId,
        maxRows: config["mcp.maxRows"],
        today: day,
      };
      const store = { app: app ?? "connector", accessVersion: snapshot.accessVersion };

      /* A money-like change: shown first, saved only when it comes back unchanged with its token. */
      if (tool.preview) {
        const ok = typeof confirmTokenArg === "string" && (await claimPreview(confirmTokenArg, principal.grantId, tool.name, argsHash!));
        if (!ok) {
          const shown = await mcpAppContext.run(store, () => tool.preview!(parsed.data, ctx));
          const token = await issuePreview(principal.grantId, tool.name, argsHash!, config["mcp.confirmMinutes"]);
          await record(tool.name, false, true, null, { rows: 0 });
          const stale = typeof confirmTokenArg === "string" ? "That confirmation no longer matches (it expired, was used, or the details changed). " : "";
          return toolReply(
            `${stale}NOT SAVED YET. Show the person this and ask them to agree: ${shown.summary} Then send the same request again with confirm_token${asked.expects ? " inside arguments" : ""}.`,
            { preview: shown.data ?? null, confirm_token: token, expires_in_minutes: config["mcp.confirmMinutes"] },
          );
        }
      }

      const out = await mcpAppContext.run(store, () => tool.run(parsed.data, ctx));
      const data = shouldMask(ctx.level, config["mcp.maskContactsFor"]) ? maskLists(out.data, config["mcp.maskAboveRows"]) : out.data;
      const rows = countRows(data);
      await record(tool.name, tool.write, true, null, { result: { summary: out.summary, data }, rows, argsHash });
      if (tool.write) {
        await db.insert(auditLog).values({
          id: `aud_${randomUUID().slice(0, 12)}`,
          actorId: user.id,
          /* One code for every change, the tool named in the row: a code per
             tool would be a sentence per tool in audit-labels to keep. */
          action: "mcp.change",
          entityType: "mcp_grant",
          entityId: principal.grantId,
          actorApp: app ?? "connector",
          afterState: { client: principal.clientName, tool: tool.name, summary: out.summary },
        });
      }
      return toolReply(out.summary, data);
    } catch (e) {
      const message = sentence(e);
      if (!(e instanceof ToolError)) console.error(`mcp tool ${tool.name} failed:`, e instanceof Error ? e.message : e);
      await record(tool.name, tool.write, false, message, { argsHash });
      return toolReply(message, undefined, true);
    } finally {
      if (isSql) sqlBusy.delete(principal.userId);
    }
  });
  return reply ?? refuse(tool.name, tool.write, "MahekOne is busy with other assistants' requests. Try again in a few seconds.");
}

/* ------------------------------------------------------------- previews */

async function issuePreview(grantId: string, tool: string, argsHash: string, minutes: number): Promise<string> {
  const token = newToken("mcpp_");
  await db.insert(mcpPreviews).values({ tokenHash: hashToken(token), grantId, tool, argsHash, expiresAt: new Date(Date.now() + minutes * 60_000) });
  return token;
}

/** One use, same connection, same tool, the exact same arguments, in time. */
async function claimPreview(token: string, grantId: string, tool: string, argsHash: string): Promise<boolean> {
  const [row] = await db
    .update(mcpPreviews)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(mcpPreviews.tokenHash, hashToken(token)),
        eq(mcpPreviews.grantId, grantId),
        eq(mcpPreviews.tool, tool),
        eq(mcpPreviews.argsHash, argsHash),
        isNull(mcpPreviews.usedAt),
        gt(mcpPreviews.expiresAt, new Date()),
      ),
    )
    .returning({ tokenHash: mcpPreviews.tokenHash });
  return !!row;
}

/* --------------------------------------------------------------- request */

async function touch(grantId: string) {
  await db
    .update(mcpGrants)
    .set({ lastUsedAt: new Date() })
    .where(and(eq(mcpGrants.id, grantId), or(isNull(mcpGrants.lastUsedAt), lt(mcpGrants.lastUsedAt, new Date(Date.now() - 5 * 60_000)))))
    .catch(() => undefined);
}

export async function handleMcpPost(request: Request): Promise<Response> {
  const token = bearerToken(request.headers.get("authorization"));
  const principal = token ? await principalFor(token) : null;
  if (!principal) {
    return json(
      { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Sign in to MahekOne to use this connector." } },
      401,
      { "www-authenticate": await wwwAuthenticate(token ? "invalid_token" : undefined, mcpPathOf(new URL(request.url).pathname) ?? undefined) },
    );
  }

  let msg: RpcMessage;
  try {
    const body = (await request.json()) as unknown;
    if (Array.isArray(body)) return rpcError(null, -32600, "Send one message per request.", 400);
    msg = body as RpcMessage;
  } catch {
    return rpcError(null, -32700, "That was not JSON.", 400);
  }
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(msg?.id ?? null, -32600, "Not a JSON-RPC 2.0 message.", 400);

  /* A notification or a response to us: nothing to answer. */
  if (msg.id === undefined || msg.id === null) return new Response(null, { status: 202 });
  const id = msg.id;

  const [snapshot, { settings, config }] = await Promise.all([accessSnapshot(principal.userId), mcpSettings()]);
  const refused = snapshot ? refusal(snapshot, settings) : "This account is not active.";
  if (refused || !snapshot) return rpcError(id, -32002, refused ?? "This account is not active.", 403);
  const caller: Caller = {
    principal,
    snapshot,
    settings,
    config,
    ip: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? request.headers.get("x-real-ip") ?? null,
    via: mcpPathOf(new URL(request.url).pathname),
  };
  void touch(principal.grantId);

  switch (msg.method) {
    case "initialize": {
      const asked = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
      return rpcResult(id, {
        protocolVersion: (SUPPORTED as readonly string[]).includes(asked) ? asked : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: [...gatewayTools(hasScope(principal.scopes, "write")), ...visibleTools(TOOLS, snapshot, principal.scopes, settings).map((v) => describeTool(v.tool))],
      });
    case "tools/call":
      return rpcResult(id, await callTool(caller, msg.params ?? {}));
    case "resources/list":
      return rpcResult(id, { resources: [] });
    case "prompts/list":
      return rpcResult(id, { prompts: [] });
    default:
      return rpcError(id, -32601, `MahekOne does not answer ${msg.method}.`);
  }
}

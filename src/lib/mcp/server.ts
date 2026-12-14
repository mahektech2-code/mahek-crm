import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNull, lt, or } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { auditLog, mcpCalls, mcpGrants } from "@/db/schema";
import { listUserApps } from "@/lib/access";
import { getCurrentUser } from "@/lib/auth";
import { getConfig } from "@/lib/config/store";
import { today } from "@/lib/recompute";
import { mcpAppContext } from "./app-context";
import { json } from "./http";
import { wwwAuthenticate } from "./metadata";
import { principalFor, type McpPrincipal } from "./oauth-service";
import { bearerToken } from "./paths";
import { ToolError, type Tool, type ToolContext } from "./tool";
import { TOOLS } from "./tools";
import { visibleTools } from "./visibility";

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
  "Never show an id to the person — use names. Ids are for passing between tools.",
  "Amounts are Indian rupees, already formatted unless a field ends in _paise (divide by 100). Dates are YYYY-MM-DD in India's day.",
  "If a read comes back narrowed to their own book or team, say so — never present it as the company's figure.",
  "Before any tool that changes something, tell the person exactly what will be saved and wait for them to agree.",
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

function schemaOf(tool: Tool): Record<string, unknown> {
  const s = z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete s.$schema;
  return s.type === "object" ? s : { type: "object", properties: {} };
}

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

async function callTool(principal: McpPrincipal, params: Record<string, unknown>) {
  const config = await getConfig();
  const held = await listUserApps(principal.userId);
  const name = typeof params.name === "string" ? params.name : "";
  const found = visibleTools(TOOLS, held, principal.scopes, config["mcp.writesEnabled"]).find((v) => v.tool.name === name);
  if (!found) {
    const exists = TOOLS.find((t) => t.name === name);
    const why = !exists
      ? `There is no tool called ${name}.`
      : exists.write
        ? "Changes are not allowed on this connection — either they are switched off in MahekOne, or the person did not allow them when connecting."
        : "That tool needs an app this person does not hold.";
    return toolReply(why, undefined, true);
  }
  const { tool, app } = found;
  if (overLimit(principal.grantId, config["mcp.rateLimitPerMinute"])) {
    return toolReply(`Too many requests — MahekOne allows ${config["mcp.rateLimitPerMinute"]} a minute per connection. Wait a moment.`, undefined, true);
  }

  const parsed = tool.input.safeParse(params.arguments ?? {});
  if (!parsed.success) return toolReply(sentence(parsed.error), undefined, true);

  const started = Date.now();
  const argsHash = tool.write ? hashArgs(tool.name, parsed.data) : null;
  const record = async (ok: boolean, error: string | null, result: unknown) => {
    await db
      .insert(mcpCalls)
      .values({
        id: `mcpx_${randomUUID().replaceAll("-", "").slice(0, 20)}`,
        grantId: principal.grantId,
        userId: principal.userId,
        tool: tool.name,
        write: tool.write,
        ok,
        ms: Date.now() - started,
        error,
        argsHash,
        result: tool.write && ok ? (result as object) : null,
      })
      .catch((e) => console.error("mcp call record failed:", e instanceof Error ? e.message : e));
  };

  /* A write sent twice inside the window is answered once. */
  const window = config["mcp.duplicateWriteSeconds"];
  if (tool.write && window > 0) {
    const [dup] = await db
      .select({ result: mcpCalls.result })
      .from(mcpCalls)
      .where(
        and(
          eq(mcpCalls.grantId, principal.grantId),
          eq(mcpCalls.argsHash, argsHash!),
          eq(mcpCalls.ok, true),
          gt(mcpCalls.at, new Date(Date.now() - window * 1000)),
        ),
      )
      .orderBy(desc(mcpCalls.at))
      .limit(1);
    if (dup) {
      const r = dup.result as { summary?: string; data?: unknown } | null;
      return toolReply(`Already done a moment ago — not saved twice. ${r?.summary ?? ""}`.trim(), r?.data);
    }
  }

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
      held,
      maxRows: config["mcp.maxRows"],
      today: await today(),
    };
    const out = await mcpAppContext.run({ app: app ?? "connector" }, () => tool.run(parsed.data, ctx));
    await record(true, null, out);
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
    return toolReply(out.summary, out.data);
  } catch (e) {
    const message = sentence(e);
    if (!(e instanceof ToolError)) console.error(`mcp tool ${tool.name} failed:`, e instanceof Error ? e.message : e);
    await record(false, message, null);
    return toolReply(message, undefined, true);
  }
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
      { "www-authenticate": await wwwAuthenticate(token ? "invalid_token" : undefined) },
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

  const config = await getConfig();
  if (!config["mcp.enabled"]) {
    return rpcError(id, -32002, "The MahekOne AI connector is switched off. An administrator can turn it on in Admin Console → Settings → AI assistants.", 403);
  }
  const held = await listUserApps(principal.userId);
  if (!held.includes("connector")) {
    return rpcError(id, -32002, "The AI connector is no longer on this account. Ask an administrator to give it back on the Access screen.", 403);
  }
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
        tools: visibleTools(TOOLS, held, principal.scopes, config["mcp.writesEnabled"]).map((v) => describeTool(v.tool)),
      });
    case "tools/call":
      return rpcResult(id, await callTool(principal, msg.params ?? {}));
    case "resources/list":
      return rpcResult(id, { resources: [] });
    case "prompts/list":
      return rpcResult(id, { prompts: [] });
    default:
      return rpcError(id, -32601, `MahekOne does not answer ${msg.method}.`);
  }
}

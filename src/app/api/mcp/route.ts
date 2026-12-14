import { NextResponse } from "next/server";
import { CORS_HEADERS, preflight } from "@/lib/mcp/http";
import { handleMcpPost } from "@/lib/mcp/server";

/* ---------------------------------------------------------------------------
 * MahekOne's MCP endpoint — Claude, ChatGPT and Claude Code connect here.
 * Everything is in `lib/mcp/server.ts`; see docs/agents/mcp-connector.md.
 *
 * GET would open a server-to-client stream, which this stateless server does
 * not offer: 405, as the Streamable HTTP transport allows.
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export const POST = handleMcpPost;
export const OPTIONS = preflight;

function notOffered() {
  return new NextResponse(null, { status: 405, headers: { ...CORS_HEADERS, allow: "POST, OPTIONS" } });
}
export const GET = notOffered;
export const DELETE = notOffered;

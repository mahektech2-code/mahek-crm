import { mcpNotOffered, preflight } from "@/lib/mcp/http";
import { handleMcpPost } from "@/lib/mcp/server";

/* ---------------------------------------------------------------------------
 * MahekOne's MCP endpoint, https://<host>/mcp — Claude, ChatGPT and Claude
 * Code connect here. Everything is in `lib/mcp/server.ts`; see
 * docs/agents/mcp-connector.md. `/api/mcp` is the same endpoint under its
 * first address, kept for assistants connected before the move.
 *
 * The segment settings are written out here and there rather than re-exported:
 * Next reads them from the file itself.
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export const POST = handleMcpPost;
export const OPTIONS = preflight;
export const GET = mcpNotOffered;
export const DELETE = mcpNotOffered;

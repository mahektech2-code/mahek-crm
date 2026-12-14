import { mcpNotOffered, preflight } from "@/lib/mcp/http";
import { handleMcpPost } from "@/lib/mcp/server";

/* ---------------------------------------------------------------------------
 * The AI connector's FIRST address. The address people are given now is
 * `/mcp` (src/app/mcp/route.ts); this one answers exactly the same so an
 * assistant connected before the move keeps working. Remove it only once
 * `mcp_calls` shows nobody using it — every request here is the same server.
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export const POST = handleMcpPost;
export const OPTIONS = preflight;
export const GET = mcpNotOffered;
export const DELETE = mcpNotOffered;

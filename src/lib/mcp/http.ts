import { NextResponse } from "next/server";

/* ---------------------------------------------------------------------------
 * The connector's machine endpoints answer any origin: none of them reads a
 * cookie (the proxy drops cookies on /api/mcp, and the OAuth endpoints take
 * none), so a browser-based client such as the MCP Inspector can reach them
 * without that letting another site act as somebody signed in here.
 * ------------------------------------------------------------------------- */

export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "www-authenticate, mcp-session-id",
  "access-control-max-age": "86400",
};

export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...CORS_HEADERS, "cache-control": "no-store", ...headers } });
}

export function preflight() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

/** A token or registration body: form-encoded per the RFCs, JSON accepted too. */
export async function readBody(request: Request): Promise<Record<string, string>> {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) {
      const j = (await request.json()) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === "string")) as Record<string, string>;
    }
    const f = await request.formData();
    const out: Record<string, string> = {};
    f.forEach((v, k) => {
      if (typeof v === "string") out[k] = v;
    });
    return out;
  } catch {
    return {};
  }
}

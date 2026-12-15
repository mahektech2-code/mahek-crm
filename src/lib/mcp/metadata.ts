import "server-only";
import { appOrigin } from "@/lib/password-reset";
import { MCP_PATH } from "./paths";

/* `path` is the connector address the client used — `/mcp`, or the old
   `/api/mcp` for an assistant connected before the move (`resourcePathFor`). */

/* The two discovery documents an MCP client reads before anything else. */

/** RFC 9728: the resource, and who issues tokens for it. */
export async function protectedResourceMetadata(path: string = MCP_PATH) {
  const origin = await appOrigin();
  return {
    resource: origin + path,
    authorization_servers: [origin],
    scopes_supported: ["read", "write"],
    bearer_methods_supported: ["header"],
    resource_name: "MahekOne",
    resource_documentation: origin + "/docs",
  };
}

/** RFC 8414: where to register, authorize and fetch tokens. */
export async function authorizationServerMetadata() {
  const origin = await appOrigin();
  return {
    issuer: origin,
    authorization_endpoint: origin + "/oauth/authorize",
    token_endpoint: origin + "/api/oauth/token",
    registration_endpoint: origin + "/api/oauth/register",
    revocation_endpoint: origin + "/api/oauth/revoke",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["read", "write"],
  };
}

/** The 401 that starts a client's sign-in: it names where the metadata is. */
export async function wwwAuthenticate(error?: "invalid_token" | "insufficient_scope", path: string = MCP_PATH): Promise<string> {
  const origin = await appOrigin();
  const parts = [`resource_metadata="${origin}/.well-known/oauth-protected-resource${path}"`];
  if (error) parts.push(`error="${error}"`);
  return `Bearer ${parts.join(", ")}`;
}

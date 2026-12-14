import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { authorizeParams, checkAuthorize, issueCode, mayConnect, recordConsent } from "@/lib/mcp/oauth-service";
import { parseScopes } from "@/lib/mcp/oauth-rules";
import { appOrigin } from "@/lib/password-reset";

/* ---------------------------------------------------------------------------
 * The consent screen's answer. A plain form POST rather than a server action:
 * it must work in a tab opened before a deploy, and connecting an assistant
 * is not a save the workday lock is meant to stop.
 *
 * Only a same-host form may post here — the session cookie is `lax`, and the
 * Origin check refuses the rest — and every part of the request is checked
 * again, because the hidden fields came back from the browser.
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";

function back(uri: string, params: Record<string, string | null>) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  /* 303: the assistant's page is fetched with GET, not re-posted. */
  return NextResponse.redirect(u.toString(), 303);
}

export async function POST(request: Request) {
  const origin = await appOrigin();
  const sentFrom = request.headers.get("origin");
  if (!sentFrom || new URL(sentFrom).host !== new URL(origin).host) {
    return new NextResponse("This form can only be sent from MahekOne.", { status: 403 });
  }
  const user = await getCurrentUser();
  if (!user) return NextResponse.redirect(origin + "/login", 303);

  const form = await request.formData();
  const sp = new URLSearchParams();
  for (const k of ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "scope", "state"]) {
    const v = form.get(k);
    if (typeof v === "string") sp.set(k, v);
  }
  const p = authorizeParams(sp);
  const check = await checkAuthorize(p);
  if (!check.ok) {
    if (check.fatal) return NextResponse.redirect(`${origin}/oauth/consent?${sp.toString()}`, 303);
    return back(check.redirectUri, { error: check.error, error_description: check.description, state: p.state });
  }
  if (form.get("decision") !== "allow") {
    return back(check.redirectUri, { error: "access_denied", error_description: "The person declined.", state: p.state });
  }
  const refused = await mayConnect(user.id);
  if (refused) return back(check.redirectUri, { error: "access_denied", error_description: refused, state: p.state });

  await recordConsent(user.id);
  const code = await issueCode({
    clientId: check.client.id,
    userId: user.id,
    redirectUri: check.redirectUri,
    codeChallenge: p.code_challenge!,
    scopes: parseScopes(form.get("allow_changes") === "on" ? "read write" : "read"),
  });
  return back(check.redirectUri, { code, state: p.state });
}

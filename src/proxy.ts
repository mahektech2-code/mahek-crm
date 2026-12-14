import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { appFor } from "@/lib/app-routes";
import { publicRouting } from "@/lib/public-links";
import { bearerToken, looksLikeAccessToken, mcpPathOf } from "@/lib/mcp/paths";

/* ---------------------------------------------------------------------------
 * WHICH APP THIS REQUEST IS FOR, named once, at the edge of the request.
 *
 * `app_access.role` is the role a grant is held under — Vikram is a manager in
 * the CRM and a clerk in Accounts — and until now that decided CAPABILITIES
 * only. Scope read `users.role`, the DERIVED widest role somebody holds
 * anywhere, so granting one manager hat on one app widened what that person
 * could READ on every other app, the calling book included.
 *
 * Resolving it needs to know which app is being asked, and `resolveScope()` is
 * called from seventy-three places that have no idea. Threading an argument
 * through all of them would be seventy-three chances to pass the wrong one, and
 * the one that got it wrong would fail OPEN.
 *
 * So the app is derived from the URL exactly once, here, and travels on the
 * request as a header. Every server component, server action and route handler
 * in that request reads the same answer through `headers()`, and nothing has to
 * be passed anything.
 *
 * A server action POSTs to the URL it was rendered from, so it lands in the
 * same app as the screen that offered it — which is what makes this correct for
 * writes and not only for reads.
 *
 * A route under `/api/` is shared and its own path names no app, so there the
 * answer is the same-host page that made the call — see `appForApi`.
 * ------------------------------------------------------------------------- */

/** The header the app id travels on. Read by `requestAppId()`. */
export const APP_HEADER = "x-mahek-app";
/** The native Factory app's session, sent where a browser would send a cookie. */
export const FACTORY_SESSION_HEADER = "x-factory-session";
/**
 * Set on a browser's `/api/` request that names no app — no same-host
 * Referer. `hatInForce` then reads the NARROWEST level the person holds rather
 * than `users.role`, the widest: leaving the Referer off (`referrerPolicy:
 * "no-referrer"`) used to be a way back to the widening `appForApi` closes.
 * Only this function writes it.
 */
export const UNNAMED_API_HEADER = "x-mahek-unnamed-api";
/** The page path, for the workday lock in `requireUser`. Only this function writes it. */
export const PATH_HEADER = "x-mahek-path";
const SESSION_COOKIE_NAME = "mahekone_session";

/* Which app a path belongs to lives in `lib/app-routes.ts`, pure, because the
   notification bell asks the same question in the browser. */
export { appFor };


/**
 * WHICH WORKSPACE, where one app draws more than one scope.
 *
 * `/crm/leads/sales-manager` is the CRM's Sales Manager workspace: the same
 * lead pipeline the Sales Dashboard draws, read through a different scope (the
 * leads whose `sales_manager_id` is the signed-in person). Scope is resolved in
 * services that take no arguments, so — exactly as the app id does — it has to
 * travel on the request. A server action POSTs to the URL it was rendered from,
 * so a write lands in the same workspace as the screen that offered it, which
 * is what keeps a lead you can see a lead you can act on.
 */
export const WORKSPACE_HEADER = "x-mahek-workspace";
export const CRM_SALES_MANAGER_WORKSPACE = "crm-sales-manager";
const CRM_SALES_MANAGER_PREFIX = "/crm/leads/sales-manager";

export function workspaceFor(pathname: string): string | null {
  return pathname === CRM_SALES_MANAGER_PREFIX || pathname.startsWith(CRM_SALES_MANAGER_PREFIX + "/")
    ? CRM_SALES_MANAGER_WORKSPACE
    : null;
}

/**
 * THE APP AN API CALL IS MADE FROM, which its own URL cannot say.
 *
 * `/api/search`, `/api/customer-info`, `/api/payment-panel` and the rest are
 * shared by several apps, so their path names none — and with no header,
 * `resolveScope` fell back to `users.role`, the WIDEST level held anywhere. A
 * telecaller who was also made a manager of Reports searched the CRM's book as
 * a manager, from the CRM's own search box, which is precisely the widening
 * the per-app header exists to prevent; it simply had not reached the API.
 *
 * The screen that made the call is in the `Referer`, and the browser writes
 * it. Only a SAME-ORIGIN referrer is believed: a page on another site has no
 * business naming which of our apps a request is in, and a malformed or
 * missing one names nothing, which is the old fallback exactly.
 *
 * Why it is safe to take from the request at all, when this header is
 * otherwise stripped precisely because the internet sends it: naming an app
 * grants nothing. `requestHat` still requires a real grant in that app and
 * reads its level off `app_access`, so a forged referrer can only select
 * between hats the caller genuinely wears. The one place an app widens SEEING
 * — the ledger desk and the Founder Command Centre see every book — is a
 * place the caller could already read in full by opening that app.
 */
export function appForApi(
  pathname: string,
  referer: string | null,
  /** The host the request arrived for — the Host header, which Caddy passes through. */
  host: string | null,
): string | null {
  if (!pathname.startsWith("/api/")) return null;
  if (!referer || !host) return null;
  let from: URL;
  try {
    from = new URL(referer);
  } catch {
    return null;
  }
  /* HOST, not origin. Behind Caddy the app sees plain http while the browser's
     Referer says https, so comparing whole origins would refuse every real
     request in production and quietly fall back to the widest level. */
  if (from.host !== host) return null;
  return appFor(from.pathname);
}

export function proxy(request: NextRequest) {
  /* The customer-facing host serves the public links and nothing else; the staff host sends them there. */
  const route = publicRouting(request.headers.get("host") ?? request.nextUrl.host, request.nextUrl.pathname, process.env.PUBLIC_LINK_HOST ?? null);
  if (route.kind === "refuse") return new NextResponse("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex" } });
  if (route.kind === "redirect") return NextResponse.redirect(`${route.to}${request.nextUrl.pathname}${request.nextUrl.search}`, 308);
  const app =
    appFor(request.nextUrl.pathname) ??
    appForApi(
      request.nextUrl.pathname,
      request.headers.get("referer"),
      request.headers.get("host") ?? request.nextUrl.host,
    );

  const headers = new Headers(request.headers);
  /*
   * STRIPPED FIRST, ALWAYS.
   *
   * This header decides how far somebody can see, and it arrives from the
   * internet. A request carrying its own `x-mahek-app: admin` must not be
   * believed — deleting it before the route match means the only value any
   * handler can ever read is the one this function wrote.
   */
  headers.delete(APP_HEADER);
  if (app) headers.set(APP_HEADER, app);

  /* A signed-in BROWSER call to a shared API route that named no app. Only a
     cookie session counts: the handset and the scripts carry a bearer token
     and have always been read at the account's own level. */
  headers.delete(UNNAMED_API_HEADER);
  if (
    !app &&
    request.nextUrl.pathname.startsWith("/api/") &&
    !request.headers.get("authorization") &&
    (request.headers.get("cookie") ?? "").includes(SESSION_COOKIE_NAME + "=")
  ) {
    headers.set(UNNAMED_API_HEADER, "1");
  }

  /* Stripped for the same reason: it narrows scope, and it arrives from the
     internet. Only this function may write it. */
  headers.delete(WORKSPACE_HEADER);
  const workspace = workspaceFor(request.nextUrl.pathname);
  if (workspace) headers.set(WORKSPACE_HEADER, workspace);

  /* The path, so `requireUser` can send somebody who is locked out of their
     workday to the lock screen and back again. Stripped first, like the two
     above: only this function may write it. */
  headers.delete(PATH_HEADER);
  headers.set(PATH_HEADER, request.nextUrl.pathname + request.nextUrl.search);

  /*
   * THE FACTORY APP ON A PHONE HAS NO COOKIE JAR. The native app holds the
   * same session id a browser would, and sends it as `x-factory-session` on
   * its own API only; it becomes the session cookie here, so every action
   * behind /api/factory resolves the person exactly as it does for the web
   * page. It is a session id, not a grant — an id that names no live session
   * is nobody, the same as a stale cookie.
   */
  const native = request.nextUrl.pathname.startsWith("/api/factory/") ? request.headers.get(FACTORY_SESSION_HEADER) : null;
  if (native && /^[0-9a-f-]{36}$/i.test(native)) {
    const rest = (headers.get("cookie") ?? "").split(/;\s*/).filter((c) => c && !c.startsWith(SESSION_COOKIE_NAME + "="));
    headers.set("cookie", [SESSION_COOKIE_NAME + "=" + native, ...rest].join("; "));
  }

  /*
   * THE AI CONNECTOR CARRIES A BEARER TOKEN, NEVER A COOKIE. On `/mcp` (and the old `/api/mcp`)
   * any cookie is dropped — a browser that is signed in must not be able to
   * drive the connector from another site — and an access token we issued
   * becomes the session cookie, exactly as the factory header does above, so
   * every action behind it resolves the person the ordinary way.
   * `getCurrentUser` then refuses that session anywhere but those two.
   */
  if (mcpPathOf(request.nextUrl.pathname)) {
    headers.delete("cookie");
    const token = bearerToken(request.headers.get("authorization"));
    if (looksLikeAccessToken(token)) headers.set("cookie", SESSION_COOKIE_NAME + "=" + token);
  }

  return NextResponse.next({ request: { headers } });
}

export const config = {
  /*
   * Everything except the static tree. The header has to be present on API
   * routes and server-action POSTs too, not only on page renders, or a write
   * would resolve its scope differently from the screen that offered it.
   */
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.png|apple-icon.png).*)"],
};

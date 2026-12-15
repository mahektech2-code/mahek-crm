import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { authorizeParams, checkAuthorize } from "@/lib/mcp/oauth-service";
import { AFTER_SIGN_IN_COOKIE } from "@/lib/mcp/oauth-rules";
import { appOrigin } from "@/lib/password-reset";

/* ---------------------------------------------------------------------------
 * Where Claude or ChatGPT sends somebody to connect: the OAuth authorize step.
 *
 * Nothing is decided here. A request the client itself got wrong is answered
 * to the client; anything else goes to the consent screen — through sign-in
 * first if they are not signed in, which brings them back here afterwards
 * (`AFTER_SIGN_IN_COOKIE`, read by `completeSignIn`).
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const origin = await appOrigin();
  const check = await checkAuthorize(authorizeParams(url.searchParams));
  if (!check.ok && !check.fatal) {
    const back = new URL(check.redirectUri);
    back.searchParams.set("error", check.error);
    back.searchParams.set("error_description", check.description);
    const state = url.searchParams.get("state");
    if (state) back.searchParams.set("state", state);
    return NextResponse.redirect(back.toString(), 302);
  }
  /* A fatal problem is shown on the consent screen, which checks again. */
  const consent = `/oauth/consent?${url.searchParams.toString()}`;
  if (await getCurrentUser()) return NextResponse.redirect(origin + consent, 302);

  const res = NextResponse.redirect(origin + "/login", 302);
  res.cookies.set(AFTER_SIGN_IN_COOKIE, consent, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 15 * 60,
  });
  return res;
}

import { NextResponse } from "next/server";
import { authenticate } from "@/lib/services/mbos-service";
import { issueNonce, recordIntegrity } from "@/lib/services/play-integrity-service";

/**
 * PLAY INTEGRITY: GET a one-time nonce (or `ok: false` while the office has
 * the check off), POST the token Google gave the phone for it. The office
 * decodes it with Google and keeps the verdict — see
 * `play-integrity-service.ts`.
 */
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  }
  const issued = await issueNonce(auth.principal.deviceId);
  return NextResponse.json(issued ? { ok: true, ...issued } : { ok: false, code: "off" });
}

export async function POST(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  }
  let b: { nonce?: unknown; token?: unknown; error?: unknown };
  try {
    b = (await request.json()) as typeof b;
  } catch {
    return NextResponse.json({ ok: false, code: "validation", error: "That was not readable JSON." }, { status: 400 });
  }
  if (typeof b.nonce !== "string" || !b.nonce) {
    return NextResponse.json({ ok: false, code: "validation", error: "No nonce." }, { status: 400 });
  }
  const verdict = await recordIntegrity(auth.principal.deviceId, {
    nonce: b.nonce,
    token: typeof b.token === "string" && b.token.length < 20_000 ? b.token : null,
    error: typeof b.error === "string" ? b.error : null,
  });
  return NextResponse.json({ ok: true, verdict });
}

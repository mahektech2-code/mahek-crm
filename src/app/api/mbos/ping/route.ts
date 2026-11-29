import { NextResponse } from "next/server";
import { authenticate } from "@/lib/services/mbos-service";
import { changedAtFor } from "@/lib/mbos/nudge";

/**
 * "HAS THE OFFICE CHANGED ANYTHING OF MINE SINCE I LAST PULLED?" — one row read.
 *
 * A phone with the app open asks this every few seconds instead of pulling its
 * whole delta, and pulls only when the answer is newer than its last pull. The
 * mark is bumped by `nudgeHandsets` on every office write a phone holds. The
 * request is also a heartbeat, through `authenticate`, like every other.
 */
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  }
  return NextResponse.json({ ok: true, changedAt: await changedAtFor(auth.principal.user.id), serverTime: Date.now() });
}

import { NextResponse } from "next/server";
import { db } from "@/db";
import { mbosHomeEvents } from "@/db/schema";
import { authenticate } from "@/lib/services/mbos-service";

/**
 * THE OS's CROSSINGS OF THE HOME CIRCLE, from the handset's geofence.
 *
 * Evidence beside the trail, counted on the day by `recomputeHomeTime`. A
 * crossing's id is the crossing itself (`kind` and instant), so a redelivered
 * batch is one set of rows; every id the office has finished with is named in
 * `filed`, stored or unstoreable, and the handset forgets exactly those.
 * docs/agents/home-time-and-field-integrity.md.
 */
export const dynamic = "force-dynamic";

const KINDS = new Set(["enter", "exit", "dwell"]);
const MAX = 500;

export async function POST(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  }
  let body: { events?: unknown };
  try {
    body = (await request.json()) as { events?: unknown };
  } catch {
    return NextResponse.json({ ok: false, code: "validation", error: "That was not readable JSON." }, { status: 400 });
  }
  const raw = Array.isArray(body.events) ? body.events.slice(0, MAX) : [];
  const filed: string[] = [];
  const rows: (typeof mbosHomeEvents.$inferInsert)[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    const id = typeof r.id === "string" && r.id.length <= 120 ? r.id : null;
    if (!id) continue;
    filed.push(id);
    const at = Number(r.at);
    if (!KINDS.has(String(r.kind)) || !Number.isFinite(at)) continue;
    const lat = Number(r.lat);
    const lng = Number(r.lng);
    rows.push({
      id: `${auth.principal.user.id}:${id}`,
      userId: auth.principal.user.id,
      deviceId: auth.principal.deviceId,
      /* The phone's pin id is not trusted as a key: the office knows which
         pin was in effect, and a stale one would refuse the whole batch. */
      pinId: null,
      kind: String(r.kind),
      at: new Date(at),
      lat: Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : null,
      lng: Number.isFinite(lng) && Math.abs(lng) <= 180 ? lng : null,
      accuracyM: Number.isFinite(Number(r.accuracyM)) ? Math.round(Number(r.accuracyM)) : null,
    });
  }
  if (rows.length) await db.insert(mbosHomeEvents).values(rows).onConflictDoNothing();
  return NextResponse.json({ ok: true, stored: rows.length, filed });
}

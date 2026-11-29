import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { mbosDevices } from "@/db/schema";
import { authenticate } from "@/lib/services/mbos-service";

/**
 * WHAT THE PHONE SAYS ABOUT ITSELF, once a day — the answer to "can we
 * collect IMEI". IMEI and serial are unreadable to an ordinary app since
 * Android 10; these are what it can say instead. Every field is optional and
 * an absent one writes nothing, so an older build's partial report never wipes
 * a fuller one. docs/agents/home-time-and-field-integrity.md.
 */
export const dynamic = "force-dynamic";

const text = (v: unknown, max = 120) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);

export async function POST(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  }
  let b: Record<string, unknown>;
  try {
    b = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, code: "validation", error: "That was not readable JSON." }, { status: 400 });
  }
  const api = Number(b.apiLevel);
  const set = Object.fromEntries(
    Object.entries({
      androidId: text(b.androidId, 64),
      manufacturer: text(b.manufacturer),
      model: text(b.model),
      osVersion: text(b.osVersion, 40),
      apiLevel: Number.isInteger(api) && api > 0 && api < 1000 ? api : undefined,
      isEmulator: bool(b.isEmulator),
      devOptionsOn: bool(b.devOptionsOn),
      activityPermission: ["granted", "denied", "unknown"].includes(String(b.activityPermission)) ? String(b.activityPermission) : undefined,
      geofenceState: ["active", "no_pin", "no_permission", "error"].includes(String(b.geofenceState)) ? String(b.geofenceState) : undefined,
    }).filter(([, v]) => v !== undefined),
  );
  await db
    .update(mbosDevices)
    .set({ ...set, deviceFactsAt: new Date() })
    .where(eq(mbosDevices.deviceId, auth.principal.deviceId));
  return NextResponse.json({ ok: true });
}

import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { canOpenModule } from "@/lib/access";
import { getConfig } from "@/lib/config/store";
import { dropInaccurateFixes } from "@/lib/engines/trail-gaps";
import { splitTrailIntoTrips } from "@/lib/engines/trail-trips";
import { trackForDay } from "@/lib/services/sales-service";
import { roadRouteBetween } from "@/lib/services/ola-directions-service";

/* ---------------------------------------------------------------------------
 * OLA'S ROUTE FOR ONE TRIP — the dotted line the trip window draws beside his
 * own trail, so "12.8 km longer than Ola's route" can be SEEN rather than taken
 * on trust.
 *
 * The trip is found from the salesman's own trail, on the server, by its index
 * — never from coordinates the browser sends. A coordinate pair from the client
 * would make this an Ola proxy anybody with the Live map could spend the
 * month's quota through, and `trackForDay` is already scoped: a manager outside
 * this salesman's team gets an empty day and so no trip at all.
 *
 * `roadRouteBetween` caches by the rounded pair for ninety days, so opening the
 * same trip twice is one request, not two. Every failure is `path: null` and the
 * window draws his trail alone, saying Ola had no route.
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ path: null }, { status: 401, ...NO_STORE });
  if (!(await canOpenModule(user.id, "sales.live"))) {
    return NextResponse.json({ path: null }, { status: 403, ...NO_STORE });
  }

  const params = new URL(request.url).searchParams;
  const salesmanId = params.get("salesmanId");
  const day = params.get("day");
  const index = Number(params.get("trip"));
  if (!salesmanId || !day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isInteger(index) || index < 1) {
    return NextResponse.json({ path: null }, { status: 400, ...NO_STORE });
  }

  const config = await getConfig();
  const trail = dropInaccurateFixes(await trackForDay(salesmanId, day), config["mbos.location.gpsAccuracyThresholdM"]);
  const trip = splitTrailIntoTrips(trail, {
    gapMetres: config["mbos.location.trailGapMeters"],
    dwellRadiusMetres: config["mbos.location.dwellRadiusMeters"],
    tripBreakMinutes: config["mbos.location.tripBreakMinutes"],
  }).find((t) => t.index === index);
  if (!trip || trip.points.length < 2) return NextResponse.json({ path: null }, NO_STORE);

  const first = trip.points[0]!;
  const last = trip.points[trip.points.length - 1]!;
  try {
    const route = await roadRouteBetween({ lat: first.lat, lng: first.lng }, { lat: last.lat, lng: last.lng });
    return NextResponse.json(
      { path: route ? route.path.map((p) => [p.lat, p.lng]) : null, metres: route?.metres ?? null },
      NO_STORE,
    );
  } catch {
    return NextResponse.json({ path: null }, NO_STORE);
  }
}

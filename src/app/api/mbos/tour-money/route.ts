import { NextResponse } from "next/server";
import { z } from "zod";
import { authenticate } from "@/lib/services/mbos-service";
import { requestTourAdvance, setTourNight } from "@/lib/services/tour-claim-service";
import { myTourMoney } from "@/lib/services/tour-money-service";
import { tourRulesFrom } from "@/lib/services/tour-rules-service";

/* ---------------------------------------------------------------------------
 * A SALESMAN'S OUTSTATION TOUR MONEY on the handset: where he slept each night,
 * advances asked and paid, and what is due. It takes no salesman: the person is
 * whoever the device token belongs to, and the services refuse a tour that is
 * not theirs.
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  try {
    return NextResponse.json({ ok: true, data: await myTourMoney(auth.principal.user.id, await tourRulesFrom()) });
  } catch (e) {
    console.error("Tour money failed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ ok: false, error: "MahekOne could not read your tours just now. Try again in a moment." }, { status: 500 });
  }
}

const body = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("night"),
    tourId: z.string().min(1),
    night: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    type: z.enum(["hotel", "train", "bus", "other"]),
    hotelName: z.string().max(200).nullish(),
    city: z.string().max(120).nullish(),
  }),
  z.object({
    action: z.literal("advance"),
    /** Minted on the phone, so a resend is one request. */
    id: z.string().min(8).max(60),
    tourId: z.string().min(1),
    amountPaise: z.number().int().positive().max(100_000_000),
    reason: z.string().max(500).nullish(),
  }),
]);

export async function POST(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, error: "Check what you entered." }, { status: 422 });
  const userId = auth.principal.user.id;
  const p = parsed.data;
  const res =
    p.action === "night"
      ? await setTourNight(userId, p, false)
      : await requestTourAdvance(userId, { tourId: p.tourId, amountPaise: p.amountPaise, reason: p.reason, id: `mbos_adv_${p.id}` });
  if (!res.ok) return NextResponse.json({ ok: false, error: res.error }, { status: 422 });
  return NextResponse.json({ ok: true, message: res.message ?? "Saved" });
}

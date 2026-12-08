import { NextResponse } from "next/server";
import { z } from "zod";
import { authenticate } from "@/lib/services/mbos-service";
import { placeAtPin } from "@/lib/services/pin-place-service";

/* ---------------------------------------------------------------------------
 * WHICH TOWN AM I IN — asked by the lead and shop forms the moment they open,
 * so the place is read from where the salesman stands rather than typed.
 *
 * The answer is the place on OUR tree (`placeAtPin`: Ola's reverse geocode,
 * matched onto `places` with loose spelling, never adding a node), named the
 * way his area list names it, plus what Ola itself called the town for a
 * village the tree does not hold. The phone matches it against his own areas
 * and pre-selects one; he can still pick any other of his (owner's decision,
 * 8 Dec 2026).
 *
 * NOT QUEUED and never required: no signal, no key, Ola slow — the form simply
 * opens without a suggestion and he picks from his list, which the phone
 * already holds. The office still checks whatever is sent (`handleLead`).
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";

const Body = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export async function POST(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  }
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "That could not be read." }, { status: 400 });
  }
  try {
    const pin = await placeAtPin(parsed.data.lat, parsed.data.lng);
    if (!pin) return NextResponse.json({ ok: true, place: null });
    return NextResponse.json({
      ok: true,
      place: {
        state: pin.names.state,
        district: pin.names.district ?? (pin.said.district || null),
        /* Our spelling where the tree holds the town; Ola's for a village it does not. */
        town: pin.names.town ?? (pin.said.town || null),
        onTree: !!pin.ids.city,
      },
    });
  } catch (e) {
    console.error("mbos place-at", e);
    return NextResponse.json({ ok: true, place: null });
  }
}

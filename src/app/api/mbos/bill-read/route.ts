import { NextResponse } from "next/server";
import { generateText, Output } from "ai";
import { z } from "zod";
import { getConfig } from "@/lib/config/store";
import { sniffContentType } from "@/lib/file-types";
import { aiModels, firstAnswer } from "@/lib/ai-model";
import { authenticate } from "@/lib/services/mbos-service";

/* ---------------------------------------------------------------------------
 * A PHOTOGRAPH OF A BILL IN, WHAT IS PRINTED ON IT OUT — the handset's
 * "Claim a bill" (`mbos-app/app/claim.tsx`). PROTOCOL: not a queued record.
 *
 * Photo first, then the amount: he photographs the petrol pump's slip and the
 * claim form fills itself — the total, who it was paid to, the town, the day
 * and what kind of spend it looks like. Every value is a SUGGESTION he can see
 * beside the photo and correct; nothing here writes a claim. The claim itself
 * goes through the handset's own outbox (`claimExpense`), the same path the
 * Expenses screen uses, so it reaches HRMS exactly as every other claim does.
 *
 * A plain request for the lead scan's reason: the answer is worth something
 * only while he is holding the bill. Without signal it fails and he types the
 * amount — the screen works either way.
 *
 * NOTHING IS STORED HERE. The image is read from the request and dropped. The
 * bill photo that stays with the claim is the copy already in the handset's
 * media queue, bound to the claim when it is saved.
 *
 * The model is asked through `aiModels()` / `firstAnswer` — Claude or OpenAI,
 * in the order `ai.provider` gives — with native structured output. The OpenAI
 * model is `leadScan.model`, the setting that already names a model that
 * accepts images.
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";
/* One photograph up a weak link, then one vision call. */
export const maxDuration = 60;

/* The handset sends the copy it already compressed for the media queue
   (1600px JPEG, well under a megabyte). This is the ceiling for one that
   somehow was not. */
const MAX_BYTES = 8 * 1024 * 1024;

/* What the handset's chips are called. Mapped to the policy's kinds on the
   phone, where the chips live. */
const CATEGORIES = ["fuel", "travel", "hotel", "food", "local", "other"] as const;

const SYSTEM = `You read one photograph of a bill, receipt or ticket that a field salesman in India paid for himself and is now claiming back from his company.

Read only what is printed or written. Never guess, complete or invent a value: if a field is not visible, it is null.

- totalRupees: the FINAL amount paid — the grand total, "Total", "Net amount", "Amount paid", "Rs." beside the total — in rupees, with paise as decimals (1240 or 1240.50). Not a subtotal, a rate, a quantity, a litre count, a tax line or a phone number. If more than one total appears, the one actually paid.
- merchant: who was paid, in English letters — "HP petrol pump", "Hotel Sai Palace", "MSRTC". Transliterate a name printed in an Indian script.
- place: the town or city the bill was issued in, in its usual English spelling, if printed.
- date: the date of the bill as YYYY-MM-DD. Indian bills write day first: 05/12/26 is 5 December 2026. Null if no date is printed.
- billNumber: the bill, invoice, receipt or ticket number, if printed.
- category: what the spend was for — fuel (petrol, diesel, CNG), travel (a bus, train or flight ticket between towns), hotel (a room), food (a meal, a restaurant, a dhaba), local (an auto, taxi, cab or local fare within a town, parking, toll), other (anything else). Null if you cannot tell.`;

const readingSchema = z.object({
  totalRupees: z.number().nullable().describe("The final amount paid, in rupees, or null."),
  merchant: z.string().nullable(),
  place: z.string().nullable(),
  date: z.string().nullable().describe("YYYY-MM-DD, or null."),
  billNumber: z.string().nullable(),
  category: z.enum(CATEGORIES).nullable(),
});

type Reading = z.infer<typeof readingSchema>;

/** What the handset is sent. Money in paise, like everywhere else. */
type BillRead = {
  amountPaise: number | null;
  merchant: string | null;
  place: string | null;
  date: string | null;
  billNumber: string | null;
  category: (typeof CATEGORIES)[number] | null;
};

/* A bill a salesman pays himself is not ten lakh rupees. A reading above this
   is a phone number or a GSTIN read as money, and a wrong amount pre-filled
   is worse than none. */
const MAX_PAISE = 10_00_000 * 100;

function text(v: string | null, max: number): string | null {
  const t = (v ?? "").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
}

function clean(r: Reading): BillRead {
  const paise = r.totalRupees != null && Number.isFinite(r.totalRupees) ? Math.round(r.totalRupees * 100) : null;
  const date = r.date && /^\d{4}-\d{2}-\d{2}$/.test(r.date) && !Number.isNaN(Date.parse(`${r.date}T00:00:00Z`)) ? r.date : null;
  return {
    amountPaise: paise != null && paise > 0 && paise <= MAX_PAISE ? paise : null,
    merchant: text(r.merchant, 80),
    place: text(r.place, 60),
    date,
    billNumber: text(r.billNumber, 40),
    category: r.category ?? null,
  };
}

export async function POST(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  }

  /* React Native's `FormData` wins the global in a repository that compiles
     the Expo app too — named, as `api/mbos/lead-scan` does. */
  type MultipartForm = { get(name: string): unknown };
  const form = (await request.formData().catch(() => null)) as MultipartForm | null;
  const file = form?.get("image");
  if (!(file instanceof File) || file.size === 0) {
    return NextResponse.json({ ok: false, error: "No photo arrived." }, { status: 400 });
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json({ ok: false, error: "That photo is too large to send." }, { status: 413 });
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  /* SNIFFED, not believed — a file is validated on its bytes, never its name. */
  const mediaType = sniffContentType(bytes);
  if (mediaType !== "image/jpeg" && mediaType !== "image/png") {
    return NextResponse.json({ ok: false, error: "That file is not a photo." }, { status: 415 });
  }

  const config = await getConfig();
  const models = await aiModels(config["leadScan.model"], { effort: "low" });
  if (!models.length) {
    return NextResponse.json(
      { ok: false, error: "Reading bills is not set up yet. Type the amount." },
      { status: 422 },
    );
  }

  const answer = await firstAnswer("Bill read", models, async (m) => {
    const r = await generateText({
      model: m.model,
      system: SYSTEM,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Read this bill." },
            {
              type: "file",
              mediaType,
              data: bytes,
              /* High detail: a total in a thermal slip's small type does not
                 survive the 512px "auto" may choose. */
              providerOptions: { openai: { imageDetail: "high" } },
            },
          ],
        },
      ],
      output: Output.object({ schema: readingSchema }),
      providerOptions: m.providerOptions,
      /* He is standing at the pump; a refusal will not change on a retry. */
      maxRetries: 1,
      abortSignal: AbortSignal.timeout(40_000),
    });
    return r.output;
  });

  if (!answer) {
    return NextResponse.json(
      { ok: false, error: "The bill could not be read just now. Type the amount — the photo is kept." },
      { status: 422 },
    );
  }
  const read = clean(answer.value);
  if (read.amountPaise == null && !read.merchant && !read.date) {
    return NextResponse.json(
      { ok: false, error: "No amount could be read on this photo. Type it, or retake it flat and in good light." },
      { status: 422 },
    );
  }
  return NextResponse.json({ ok: true, ...read });
}

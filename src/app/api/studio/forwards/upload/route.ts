import { NextResponse } from "next/server";
import { canOpenModule } from "@/lib/access";
import { titleProblem } from "@/lib/studio/domain/forward";
import { shareProduct, storeForward } from "@/lib/studio/forward-create";
import { studioCaller } from "@/lib/studio/http";

/* Uploading a finished poster to forward. A route rather than a server action
   because a poster is often more than an action's one-megabyte body. The row
   and its audit entry are one transaction; the file goes only if there is no row.
   With `kind=product_share` it is a Product Sharing picture: it names a catalogue
   product and goes out as the approved template, which only the Inbox sends. */

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const caller = await studioCaller("studio.forward");
  if ("response" in caller) return caller.response;
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ ok: false, error: "The file did not arrive whole. Try choosing it again." }, { status: 400 });
  }
  const title = String(form.get("title") ?? "").trim().replace(/\s+/g, " ");
  const tp = titleProblem(title);
  if (tp) return NextResponse.json({ ok: false, error: `The poster ${tp}.` }, { status: 400 });
  const kind = String(form.get("kind") ?? "forward") === "product_share" ? "product_share" : "forward";
  let product: { id: string; name: string } | null = null;
  if (kind === "product_share") {
    if (!(await canOpenModule(caller.user.id, "studio.inbox"))) return NextResponse.json({ ok: false, error: "Product Sharing sends through the WhatsApp Inbox, which you do not have." }, { status: 403 });
    product = await shareProduct(String(form.get("productId") ?? ""));
    if (!product) return NextResponse.json({ ok: false, error: "Choose a product from the catalogue to share." }, { status: 400 });
  }
  const file = form.get("file");
  if (!(file instanceof File)) return NextResponse.json({ ok: false, error: "Choose an image to upload." }, { status: 400 });
  const stored = await storeForward({ userId: caller.user.id, title, bytes: Buffer.from(await file.arrayBuffer()), kind, product });
  if (!stored.ok) return NextResponse.json({ ok: false, error: stored.error }, { status: stored.status });
  return NextResponse.json({ ok: true, data: { id: stored.id } });
}

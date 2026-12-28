import { NextResponse } from "next/server";
import { canFor } from "@/lib/access-control";
import { getCurrentUser } from "@/lib/auth";
import { createAttachment } from "@/lib/services/attachment-service";

/** The replacement PDF for an invoice being corrected. Stored unparented; saving the correction binds it. */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  if (!(await canFor(user, "invoice.correct"))) return NextResponse.json({ error: "Only an administrator may correct an invoice." }, { status: 403 });
  const file = (await request.formData()).get("file");
  if (!(file instanceof File)) return NextResponse.json({ error: "No file was sent." }, { status: 400 });
  const res = await createAttachment({ filename: file.name, bytes: new Uint8Array(await file.arrayBuffer()), declaredType: file.type, accepted: ["image/jpeg", "image/png", "application/pdf"] });
  return res.ok ? NextResponse.json({ id: res.data.id }) : NextResponse.json({ error: res.error }, { status: 400 });
}

import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { canOpenModule } from "@/lib/access";
import { createAttachment } from "@/lib/services/attachment-service";

/**
 * The Tally invoice's PDF, uploaded on Accounts → Bills to make in Tally. The
 * ERP's own upload asks for the ERP, which the people confirming bills need
 * not hold. Stored unparented; Confirm bill binds it to the order, and only
 * for the person who uploaded it (`bindInvoiceFile`).
 */
export async function POST(request: Request) {
  const user = await requireUser();
  if (!(await canOpenModule(user.id, "accounts.tally-bills"))) return NextResponse.json({ error: "Bills to make in Tally is not on your account." }, { status: 403 });
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) return NextResponse.json({ error: "No file was sent." }, { status: 400 });
  const res = await createAttachment({
    filename: file.name,
    bytes: new Uint8Array(await file.arrayBuffer()),
    declaredType: file.type,
    accepted: ["application/pdf", "image/jpeg", "image/png"],
  });
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: 400 });
  return NextResponse.json({ id: res.data.id });
}

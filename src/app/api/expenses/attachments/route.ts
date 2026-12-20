import { NextResponse } from "next/server";
import { listUserApps } from "@/lib/access";
import { getCurrentUser } from "@/lib/auth";
import { createAttachment } from "@/lib/services/attachment-service";

/**
 * Upload one bill for the Add expense form: stored unparented, its id goes
 * back to the form, and the expense binds it when it saves. An abandoned
 * form's files are swept.
 */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user || !(await listUserApps(user.id)).length) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  const file = (await request.formData()).get("file");
  if (!(file instanceof File)) return NextResponse.json({ error: "No file was sent." }, { status: 400 });
  const res = await createAttachment({
    filename: file.name,
    bytes: new Uint8Array(await file.arrayBuffer()),
    declaredType: file.type,
    accepted: ["image/jpeg", "image/png", "application/pdf"],
  });
  return res.ok ? NextResponse.json({ id: res.data.id }) : NextResponse.json({ error: res.error }, { status: 400 });
}

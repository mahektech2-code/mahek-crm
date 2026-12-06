import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { listUserApps } from "@/lib/access";
import { meetingFileFor, viewerFor } from "@/lib/meetings/service";

/* A meeting's file: the stored original where there is one, else the text it was read as. */
export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ ok: false, error: "Sign in again." }, { status: 401 });
  const v = await viewerFor(user);
  /* The same door as the attachments and every Meetings action: the app, or a platform administrator. */
  if (!(await listUserApps(user.id)).includes("meetings") && !v.platformAdmin) return NextResponse.json({ ok: false, error: "Not found." }, { status: 404 });
  const { id } = await params;
  const f = await meetingFileFor(v, id);
  if (!f) return NextResponse.json({ ok: false, error: "Not found." }, { status: 404 });
  if (f.attachmentId) return NextResponse.redirect(new URL(`/api/attachments/${f.attachmentId}?download=1`, _request.url));
  const name = f.filename.replace(/[^\w.\- ]+/g, "_");
  return new NextResponse(f.text ?? "", {
    headers: {
      "content-type": `${f.contentType.startsWith("text/") ? f.contentType : "text/plain"}; charset=utf-8`,
      "content-disposition": `attachment; filename="${/\.\w+$/.test(name) ? name : `${name}.txt`}"`,
    },
  });
}

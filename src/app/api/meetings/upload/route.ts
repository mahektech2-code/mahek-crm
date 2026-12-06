import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { listUserApps } from "@/lib/access";
import { createAttachment } from "@/lib/services/attachment-service";
import { createMeeting, STORED_TYPES, wordsOf } from "@/lib/meetings/create";
import { db } from "@/db";
import { meetingFiles } from "@/db/schema";
import { meetingDetail, viewerFor } from "@/lib/meetings/service";
import { meetingAudit } from "@/lib/meetings/pipeline";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { attachments } from "@/db/schema";

/* ---------------------------------------------------------------------------
 * ONE FILE IN, ONE MEETING OUT — or, with `meetingId`, one more file on a
 * meeting that already exists (the record's Files tab).
 *
 * A route handler and not a server action, as every upload here is: an
 * action's body stops at a megabyte. Text, subtitles, Markdown and Word are
 * read here and kept as text; a PDF and a photo are also stored as the file,
 * so a scan can be transcribed and the original opened later.
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_MB = 25;

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ ok: false, error: "Sign in again — your session has ended." }, { status: 401 });
  if (!(await listUserApps(user.id)).includes("meetings")) return NextResponse.json({ ok: false, error: "You don't have the Meetings app." }, { status: 403 });

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ ok: false, error: "The file did not arrive whole. Try choosing it again." }, { status: 400 });
  }
  const file = form.get("file");
  if (!(file instanceof File)) return NextResponse.json({ ok: false, error: "No file arrived." }, { status: 400 });
  if (file.size > MAX_MB * 1024 * 1024) return NextResponse.json({ ok: false, error: `${file.name} is over ${MAX_MB} MB.` }, { status: 400 });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const words = await wordsOf(file.name || "file", file.type, bytes);
  if (!words.ok) return NextResponse.json({ ok: false, error: words.error }, { status: 400 });

  let attachmentId: string | null = null;
  if (words.needsStore) {
    const stored = await createAttachment({ filename: file.name, bytes, declaredType: file.type, accepted: STORED_TYPES, maxSizeMb: MAX_MB });
    if (!stored.ok) return NextResponse.json({ ok: false, error: stored.error }, { status: 400 });
    attachmentId = stored.data.id;
  }
  const meta = { filename: file.name, contentType: words.contentType, sizeBytes: bytes.byteLength, attachmentId, text: words.text };

  const meetingId = String(form.get("meetingId") ?? "");
  if (meetingId) {
    const d = await meetingDetail(await viewerFor(user), meetingId);
    if (!d) return NextResponse.json({ ok: false, error: "That meeting is not there any more." }, { status: 404 });
    if (!d.canEdit) return NextResponse.json({ ok: false, error: "Only whoever logged this meeting, or a Meetings admin, can add to it." }, { status: 403 });
    await db.insert(meetingFiles).values({ id: `mfl_${randomUUID().replace(/-/g, "").slice(0, 16)}`, meetingId, ...meta });
    if (attachmentId) await db.update(attachments).set({ parentType: "meeting", parentId: meetingId, updatedAt: new Date() }).where(eq(attachments.id, attachmentId));
    await meetingAudit(user.id, meetingId, "meeting.file_added", `${user.name.split(" ")[0]} added ${file.name}`);
    return NextResponse.json({ ok: true, data: { id: meetingId } });
  }

  const m = await createMeeting(user, {
    sourceKind: "upload",
    text: words.text ?? "",
    title: String(form.get("title") ?? "") || null,
    heldOn: String(form.get("heldOn") ?? "") || null,
    file: meta,
  });
  return NextResponse.json({ ok: true, data: m });
}

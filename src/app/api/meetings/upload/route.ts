import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { listUserApps } from "@/lib/access";
import { createAttachment } from "@/lib/services/attachment-service";
import { createMeeting, STORED_TYPES, wordsOf } from "@/lib/meetings/create";
import { db } from "@/db";
import { meetingFiles, meetings } from "@/db/schema";
import { meetingDetail, viewerFor } from "@/lib/meetings/service";
import { meetingAudit } from "@/lib/meetings/pipeline";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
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
  /* The same door as every Meetings action: the app, or a platform administrator. */
  const v = await viewerFor(user);
  if (!(await listUserApps(user.id)).includes("meetings") && !v.platformAdmin) return NextResponse.json({ ok: false, error: "You don't have the Meetings app." }, { status: 403 });
  /* Refused before the body is read, so an oversized upload is never held in memory. */
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > (MAX_MB + 1) * 1024 * 1024) return NextResponse.json({ ok: false, error: `That file is over ${MAX_MB} MB.` }, { status: 413 });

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
    const d = await meetingDetail(v, meetingId);
    if (!d) return NextResponse.json({ ok: false, error: "That meeting is not there any more." }, { status: 404 });
    if (!d.canEdit) return NextResponse.json({ ok: false, error: "Only whoever logged this meeting, or a Meetings admin, can add to it." }, { status: 403 });
    await db.insert(meetingFiles).values({ id: `mfl_${randomUUID().replace(/-/g, "").slice(0, 16)}`, meetingId, ...meta });
    if (attachmentId) await db.update(attachments).set({ parentType: "meeting", parentId: meetingId, updatedAt: new Date() }).where(eq(attachments.id, attachmentId));
    /* Its words join the meeting's text, so Read again reads them too. A scan
       has no words until it is transcribed, which only happens to a meeting's
       first file, so the answer says so rather than implying it was read. */
    if (words.text?.trim()) {
      const more = "\n\n--- " + file.name + " ---\n" + words.text.trim();
      await db
        .update(meetings)
        .set({ rawText: sql`${meetings.rawText} || ${more}`, updatedAt: new Date() })
        .where(eq(meetings.id, meetingId));
    }
    await meetingAudit(user.id, meetingId, "meeting.file_added", `${user.name.split(" ")[0]} added ${file.name}`);
    return NextResponse.json({ ok: true, data: { id: meetingId, read: !!words.text?.trim() } });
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

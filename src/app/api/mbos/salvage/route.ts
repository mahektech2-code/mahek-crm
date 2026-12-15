import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { db } from "@/db";
import { auditLog } from "@/db/schema";
import { fileStorage } from "@/lib/storage";
import { authenticate, reportedVersion } from "@/lib/services/mbos-service";

/**
 * POST /api/mbos/salvage — a phone's damaged database, sent for recovery.
 *
 * When start-up finds `mbos.db` unreadable, the handset moves it aside and
 * starts fresh (mbos-app/src/db/quarantine.ts). Whatever it had not yet sent —
 * queued visits, orders, collections — is still inside the moved file, so the
 * phone uploads it here once it is signed in again, and deletes its copy only
 * when this answers 2xx.
 *
 * The body is the raw file (application/octet-stream), never multipart:
 * Expo 57's fetch breaks FormData file parts, and `uploadAsync` sends the file
 * straight from disk without loading it into JavaScript. A route handler, not a
 * Server Action, because those stop at 1 MB with no error.
 *
 * The bytes go to the attachment store under `mbos-salvage/`, and an
 * `audit_log` row (`mbos.salvage.received`) names the stored ref, the person,
 * the device and the build — which is how somebody finds it to recover from.
 * Nothing reads the file automatically; recovery is a person's job, because
 * the file is by definition one SQLite could not read.
 */

/** Matches the phone's own ceiling (`SALVAGE_MAX_BYTES`). */
const MAX_BYTES = 60 * 1024 * 1024;

/** A large file over 2G is not a twenty-second request. */
export const maxDuration = 300;

const NAME = /^mbos-\d{10,16}\.db(-wal)?$/;

export async function POST(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  }

  const name = request.headers.get("x-mbos-salvage-name") ?? "";
  if (!NAME.test(name)) {
    return NextResponse.json({ ok: false, code: "validation", error: "That is not a salvage file name." }, { status: 400 });
  }

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BYTES) {
    return NextResponse.json({ ok: false, code: "too_large", error: "That file is too large to recover here." }, { status: 413 });
  }

  const body = new Uint8Array(await request.arrayBuffer());
  if (!body.length) {
    return NextResponse.json({ ok: false, code: "validation", error: "The file was empty." }, { status: 400 });
  }
  if (body.length > MAX_BYTES) {
    return NextResponse.json({ ok: false, code: "too_large", error: "That file is too large to recover here." }, { status: 413 });
  }

  const { principal } = auth;
  const id = randomUUID();
  const stored = await fileStorage.upload({
    key: `mbos-salvage/${principal.user.id}/${id}-${name}`,
    body,
    contentType: "application/vnd.sqlite3",
  });

  await db.insert(auditLog).values({
    id: `aud_${id}`,
    actorId: principal.user.id,
    action: "mbos.salvage.received",
    entityType: "mbos_device",
    entityId: principal.deviceId,
    afterState: {
      ref: stored.ref,
      sizeBytes: stored.sizeBytes,
      name,
      appVersion: reportedVersion(request),
    } as never,
  });

  return NextResponse.json({ ok: true, sizeBytes: stored.sizeBytes });
}

import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { attachments } from "@/db/schema";
import { has, hrmsContext } from "@/lib/hrms/access";
import { hrmsAudit } from "@/lib/hrms/server";
import { documentFor } from "@/lib/hrms/services/employee-record-ops";
import { fileStorage } from "@/lib/storage";

/**
 * One joining document's file — an Aadhaar scan, a bank proof. The HR team
 * only: these files are filed under `hrms_employee_document`, which the
 * general `/api/attachments` door refuses, so this is the one way to them.
 * Somebody who may not see it and a file that does not exist answer alike.
 */
export const runtime = "nodejs";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string; kind: string }> }) {
  const { id, kind } = await params;
  const notFound = () => new NextResponse("Not found", { status: 404 });
  const ctx = await hrmsContext();
  if (!ctx.level || !has(ctx, "hr")) return notFound();
  const doc = await documentFor(id, kind);
  if (!doc?.attachmentId) return notFound();
  const [row] = await db.select().from(attachments).where(eq(attachments.id, doc.attachmentId));
  if (!row || row.parentType !== "hrms_employee_document" || row.parentId !== doc.id) return notFound();
  if (row.status === "removed") return new NextResponse("This file has been deleted", { status: 410 });
  /* An identity document is opened by a named person for a stated record, and that is written down — before the bytes leave (HRMS PRD acceptance 12). */
  await hrmsAudit(ctx, "hrms.document.open", "employees", id, null, { kind, attachmentId: row.id });
  try {
    const bytes = await fileStorage.read(row.storedRef);
    return new NextResponse(bytes, {
      headers: {
        "Content-Type": row.contentType,
        "Content-Length": String(row.sizeBytes),
        "Content-Disposition": `inline; filename="${encodeURIComponent(row.filename)}"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch {
    return new NextResponse("The file could not be read", { status: 502 });
  }
}

import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { attachments } from "@/db/schema";
import { factoryContext } from "@/lib/factory/server";
import { mayViewLotPhoto } from "@/lib/factory/lot-test";
import { fileStorage } from "@/lib/storage";

/**
 * A photo on the factory phone: the person's own upload, or the evidence on a
 * lot test while Lot testing is theirs (`mayViewLotPhoto`). The suite's
 * `/api/attachments/<id>` is not open to a PIN session, which reaches only
 * `/factory` and `/api/factory/` — so the floor reads its photos here, under
 * the same rule as everything else on the phone. A file somebody may not see
 * and one that does not exist answer the same way.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const fc = await factoryContext();
  if (!fc) return new NextResponse("Not signed in", { status: 401 });
  if (!(await mayViewLotPhoto(fc, id))) return new NextResponse("Not found", { status: 404 });
  const [row] = await db.select().from(attachments).where(eq(attachments.id, id));
  if (!row || !row.contentType.startsWith("image/")) return new NextResponse("Not found", { status: 404 });
  if (row.status === "removed") return new NextResponse("This file has been deleted", { status: 410 });
  try {
    const bytes = await fileStorage.read(row.storedRef);
    return new NextResponse(bytes, {
      headers: {
        "Content-Type": row.contentType,
        "Content-Length": String(row.sizeBytes),
        "Content-Disposition": `inline; filename="${encodeURIComponent(row.filename)}"`,
        "Cache-Control": "private, max-age=300, no-store",
      },
    });
  } catch {
    return new NextResponse("Photo could not be read", { status: 502 });
  }
}

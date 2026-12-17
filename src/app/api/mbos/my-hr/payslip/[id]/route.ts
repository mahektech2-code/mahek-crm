import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { hrmsSalaries } from "@/db/schema";
import { authenticate } from "@/lib/services/mbos-service";
import { renderPayslipPdf } from "@/lib/hrms/services/payslip-pdf";

/* ---------------------------------------------------------------------------
 * THE HANDSET'S PAYSLIP PDF (Dec 2026): "Save as PDF" on the payslip screen.
 * Only the device token's own employee, and only a salary that is PAID —
 * the web's rule for an employee. Anything else answers 404, so the id cannot
 * be used to learn who was paid what.
 * ------------------------------------------------------------------------- */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticate(request);
  if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  const employeeId = auth.principal.user.employeeId;
  const { id } = await params;
  const notFound = () => NextResponse.json({ ok: false, error: "That payslip is not yours to open." }, { status: 404 });
  if (!employeeId) return notFound();
  const [s] = await db
    .select()
    .from(hrmsSalaries)
    .where(and(eq(hrmsSalaries.id, id), eq(hrmsSalaries.employeeId, employeeId), eq(hrmsSalaries.status, "Paid")));
  if (!s) return notFound();
  const { bytes, file } = await renderPayslipPdf(s);
  return new NextResponse(Buffer.from(bytes), {
    headers: { "content-type": "application/pdf", "content-disposition": `attachment; filename="${file}"`, "cache-control": "private, no-store" },
  });
}

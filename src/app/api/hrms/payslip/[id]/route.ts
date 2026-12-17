import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { hrmsSalaries } from "@/db/schema";
import { hrmsContext } from "@/lib/hrms/access";
import { mayOpenPayslip } from "@/lib/hrms/screens/pay";
import { renderPayslipPdf } from "@/lib/hrms/services/payslip-pdf";

/**
 * A salary's payslip (spec §18.2), drawn on request from the salary's FROZEN
 * figures — never from today's attendance — so the paper always says what was
 * approved and paid. Nothing is stored: "New payslip code" changes only the
 * code printed on it.
 *
 * The employee opens their own once it is Paid; whoever runs or pays payroll
 * opens any. Anything else — including a salary that does not exist — answers
 * 404, so this URL cannot be used to learn who was paid what.
 */
export const runtime = "nodejs";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await hrmsContext();
  const notFound = () => new NextResponse("Not found", { status: 404 });
  if (!ctx.level) return notFound();

  const [s] = await db.select().from(hrmsSalaries).where(eq(hrmsSalaries.id, id));
  if (!s || !mayOpenPayslip(ctx, s)) return notFound();
  const { bytes, file } = await renderPayslipPdf(s);
  const download = new URL(request.url).searchParams.get("download") === "1";
  return new NextResponse(Buffer.from(bytes), {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `${download ? "attachment" : "inline"}; filename="${file}"`,
      "cache-control": "private, no-store",
    },
  });
}

import { NextResponse } from "next/server";
import { has, hrmsContext } from "@/lib/hrms/access";
import { hrmsAudit } from "@/lib/hrms/server";
import { runFile, type RunFile } from "@/lib/hrms/services/payroll-runs";

/**
 * A payroll run's files (Dec 2026 canvas, "After approval"): the bank
 * transfer file (an approved run only), the statutory register and the
 * journal for Tally, as CSV. Whoever runs or pays payroll downloads them;
 * anybody else — and any run that does not exist — gets 404, so the URL
 * cannot be used to learn who is paid what. The bank file carries whole
 * account numbers, so each download of it is written to the audit log.
 */
export const runtime = "nodejs";

const FILES: RunFile[] = ["bank", "register", "journal"];

export async function GET(_request: Request, { params }: { params: Promise<{ runId: string; file: string }> }) {
  const { runId, file } = await params;
  const ctx = await hrmsContext();
  const notFound = () => new NextResponse("Not found", { status: 404 });
  if (!ctx.level || !(has(ctx, "payroll") || has(ctx, "pay"))) return notFound();
  if (!FILES.includes(file as RunFile)) return notFound();
  const out = await runFile(runId, file as RunFile);
  if (!out.ok) return new NextResponse(out.message, { status: out.status });
  if (file === "bank") await hrmsAudit(ctx, "hrms.payrollRun.bankFile", "hrms_payroll_runs", runId, null, { file: out.name });
  return new NextResponse(out.body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${out.name}"`,
      "cache-control": "private, no-store",
    },
  });
}

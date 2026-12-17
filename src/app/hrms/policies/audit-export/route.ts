import { listUserApps } from "@/lib/access";
import { hrmsContext } from "@/lib/hrms/access";
import { auditTrail, readsHrmsAudit } from "@/lib/hrms/services/policies-control";

export const dynamic = "force-dynamic";

const cell = (v: string | null) => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * The HRMS audit trail as a CSV, with the screen's own filter — up to 5,000
 * lines. The HR team's only (`readsHrmsAudit`), asked here because a route
 * has no layout above it to have asked for the app.
 */
export async function GET(req: Request) {
  const ctx = await hrmsContext();
  if (!(await listUserApps(ctx.user.id)).includes("hrms") || !ctx.level || !readsHrmsAudit(ctx)) return new Response("Not permitted", { status: 403 });
  const u = new URL(req.url).searchParams;
  const lines = await auditTrail({ who: u.get("who") || undefined, q: u.get("q") || undefined, from: u.get("from") || undefined, to: u.get("to") || undefined, all: u.get("all") === "1" }, 5000);
  const rows = [["When", "Who", "What", "Old → new", "Reason", "Action"], ...lines.map((l) => [l.at, l.who, l.what, l.change, l.reason, l.action])];
  const body = "\uFEFF" + rows.map((r) => r.map(cell).join(",")).join("\r\n");
  return new Response(body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="hrms-audit.csv"`,
      "cache-control": "no-store",
    },
  });
}

import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { canOpenModule, requireModule } from "@/lib/access";
import { today } from "@/lib/recompute";
import { pipelineLead } from "@/lib/sales-lead-pipeline/sales-manager-pipeline-service";

/**
 * The route guard for one lead. Two modules open it: Leads, and the Sales
 * Manager workspace whose own record address redirects here. Somebody holding
 * only the second keeps that workspace's scope, so a lead outside it is a 404.
 */
export default async function ModuleLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) {
  const user = await requireUser();
  if (await canOpenModule(user.id, "sales.leads")) return children;
  if (await canOpenModule(user.id, "sales.lead-pipeline")) {
    const { id } = await params;
    if (!(await pipelineLead(id, await today(), { before: null }))) notFound();
    return children;
  }
  await requireModule(user.id, "sales.leads");
  return children;
}

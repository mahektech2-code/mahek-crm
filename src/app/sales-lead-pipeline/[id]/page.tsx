import { notFound, redirect } from "next/navigation";
import { today } from "@/lib/recompute";
import { pipelineLead } from "@/lib/sales-lead-pipeline/sales-manager-pipeline-service";

/*
 * THERE IS ONE LEAD RECORD, at `/sales/leads/[id]`. This address stays for old
 * links: the scope read runs first, so an out-of-scope lead is still a 404.
 */
export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  /* Null covers both "no such lead" and "not in this manager's territory", and
     the two are deliberately the same answer. */
  const found = await pipelineLead(id, await today(), { before: null });
  if (!found) notFound();
  redirect(`/sales/leads/${encodeURIComponent(id)}`);
}

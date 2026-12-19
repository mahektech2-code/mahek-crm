import type { LeadSalesType } from "@/lib/lead-labels";
import { isShortFunnel } from "@/lib/engines/lead-gates";
import { notFound, redirect } from "next/navigation";
import { leadHref, type LeadWorkspace } from "@/lib/lead-workspace";
import { requireUser } from "@/lib/auth";
import { loadQualificationReview } from "@/lib/services/lead-qualification-review-service";
import { QualificationReviewScreen } from "@/components/leads/review/qualification-review-screen";

/**
 * The unified Qualification Review, mounted by both Lead Management workspaces
 * from one file. A lead the viewer may not see and one that does not exist are
 * one answer — a 404 that told them apart would make the URL a way to find out
 * whose book an id belongs to.
 */
export async function Body({
  workspace,
  params,
  closeBase,
}: {
  workspace: LeadWorkspace;
  params: Promise<{ id: string }>;
  /** Where the Sales Manager's own record lives, when this is mounted in their workspace. */
  closeBase?: string;
}) {
  const { id } = await params;
  const user = await requireUser();
  const model = await loadQualificationReview(id, user);
  if (!model) notFound();
  /* A shop lead has no review screen: the verification call is the whole check.
     Every old link here lands on the call, or on the lead once it is past it. */
  if (isShortFunnel(model.salesType as LeadSalesType | null)) {
    redirect(leadHref(workspace, model.stage === "prospect" ? `leads/${id}/verify` : `leads/${id}`));
  }
  /* Keyed on the lead, so moving between two remounts with fresh draft state. */
  return (
    <QualificationReviewScreen
      key={model.customerId}
      workspace={workspace}
      model={model}
      closeHref={closeBase ? `${closeBase}/${model.customerId}` : undefined}
    />
  );
}

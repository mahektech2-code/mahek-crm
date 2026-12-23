import { type LeadWorkspace } from "@/lib/lead-workspace";
import { requireUser } from "@/lib/auth";
import { canLead } from "@/lib/services/lead-console-service";
import {
  duplicateCandidates,
  duplicateNameThreshold,
} from "@/lib/services/lead-intake-service";
import { LeadTabs } from "@/components/leads/lead-tabs";
import { DuplicatesScreen } from "@/components/leads/intake/duplicates/duplicates-screen";


/**
 * Screen 7 — finds the pairs; an Admin merges them.
 *
 * Two leads for one shop is the ordinary failure of a book fed by a website
 * form, a handset and a spreadsheet at once. This screen finds them. A merge is
 * an Admin-only decision made on `/crm/customers/merge` (see
 * `customer-merge-service.ts`): the screen only links a pair there.
 *
 * Both sides of every pair are narrowed by `managerScope` inside the service,
 * so a regional manager is not shown another region's telephone numbers by way
 * of a pair. A merged record is hidden here like any trashed one.
 */
export async function Body({
  workspace,
}: {
  workspace: LeadWorkspace;
}) {
  const user = await requireUser();

  const [report, canWork] = await Promise.all([
    duplicateCandidates({ limit: 100 }),
    canLead(user, "lead.work"),
  ]);

  return (
    <div className="p-6">
      <LeadTabs workspace={workspace} />
      <DuplicatesScreen workspace={workspace}
        pairs={report.pairs}
        total={report.total}
        dismissed={report.dismissed}
        nameThreshold={await duplicateNameThreshold()}
        canWork={canWork}
        isAdmin={user.role === "admin"}
      />
    </div>
  );
}

import { type LeadWorkspace } from "@/lib/lead-workspace";
import { requireUser } from "@/lib/auth";
import { canFor } from "@/lib/access-control";
import { getConfig } from "@/lib/config/store";
import { canLead } from "@/lib/services/lead-console-service";
import { nextActionOwners } from "@/lib/services/lead-intake-service";
import { distributorOptions } from "@/lib/services/distributor-service";
import { canOpenModule } from "@/lib/access";
import { sourcesFor } from "@/lib/lead-source-scope";
import { isSalesManagerSeat } from "@/lib/services/lead-source-access";
import { assignableAccounts, DESK_MODULE } from "@/lib/services/lead-desk-assignment-service";
import { LeadTabs } from "@/components/leads/lead-tabs";
import { IntakeForm } from "@/components/leads/intake/intake-form";


/**
 * Screen 5 — the office's own lead-raising form.
 *
 * Every other way a lead reaches MahekOne has somebody standing in a shop or a
 * spreadsheet behind it. This is the telephone call: a shop rings, or a website
 * form arrives in somebody's inbox, and until this existed the only places to
 * put it were a notebook and a colleague's memory.
 *
 * **The module is guarded by the folder's layout**, which is the pattern
 * everywhere under `leads/` except the book itself — nine separately
 * grantable modules live under one path, so a guard on the parent would refuse
 * somebody holding Intake on the strength of a module they were deliberately
 * not given.
 *
 * What is read is a real answer rather than a list typed into a screen: who a
 * lead's Owner may be, and — for the third-party ladder only — the direct
 * customers `crm/distributor-picker.tsx` already offers as who may bill a
 * shop, which is what "Under" asks for at capture.
 */
export async function Body({
  workspace,
  initial,
}: {
  workspace: LeadWorkspace;
  /** `?type=third_party&parent=<id>` — opened from Customers › Third Parties. */
  initial?: { type?: string; parent?: string };
}) {
  const user = await requireUser();

  const [allOwners, assignable, config, canWork, canPrioritise, distributors, canClassify] = await Promise.all([
    nextActionOwners(),
    assignableAccounts(),
    getConfig(),
    canLead(user, "lead.work"),
    /* Priority is the manager's judgement — `setLeadPriority` asks for
       `lead.verify`, and so does the capture action. */
    canLead(user, "lead.verify"),
    /*
     * §23's "Under" picker — the same eligibility rule `convertToThirdParty`
     * enforces, read whole rather than capped. See `distributorOptions`.
     */
    distributorOptions(),
    canFor(user, "customer.classify"),
  ]);

  /* Only people who can open a lead may own one; the action checks the same. */
  const canOwn = new Set(assignable.map((a) => a.id));
  const owners = allOwners.filter((o) => canOwn.has(o.id));

  /* The creator is the initial owner where they work leads — the same rule the
     server applies when the box is left alone, drawn here so what the form
     shows is what will be saved. */
  const creatorWorksLeads =
    (await canOpenModule(user.id, DESK_MODULE)) && !canPrioritise && owners.some((o) => o.id === user.id);

  /* Sales-Manager-only sources are drawn for whoever holds the Sales Manager
     seat, in either workspace: that seat lives in the CRM app, so its holder
     reaches this form as `/crm/...` as often as `/sales/...`. The action
     re-checks the grant, so this is presentation only. */
  const isSalesManager = await isSalesManagerSeat(user.id);

  return (
    <div className="p-6">
      <LeadTabs workspace={workspace} />
      <IntakeForm workspace={workspace}
        defaultOwnerId={creatorWorksLeads ? user.id : ""}
        sourceOptions={sourcesFor(config["leads.sources"], isSalesManager)}
        owners={owners}
        canWork={canWork}
        canPrioritise={canPrioritise}
        distributors={distributors}
        productSearchEnabled={config["products.searchOnOrderForms"]}
        initialType={initial?.type === "third_party" ? "third_party" : null}
        initialParentId={
          initial?.type === "third_party" && initial.parent && distributors.some((d) => d.id === initial.parent)
            ? initial.parent
            : ""
        }
        canClassify={canClassify}
      />
    </div>
  );
}

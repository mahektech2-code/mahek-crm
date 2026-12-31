import { ListTabs, type ListTab } from "@/app/erp/_ui/list-screen";
import { atScreen, hrmsContext } from "@/lib/hrms/access";
import { policyDetail, policyOffices, policyRegister } from "@/lib/hrms/services/policies-register";
import { accessCards, approvalMatrix, auditActors, auditTrail, readsApprovalMatrix, readsHrmsAudit } from "@/lib/hrms/services/policies-control";
import { AccessAndAudit, MatrixView, PoliciesView } from "../_ui/policies-view";

export const dynamic = "force-dynamic";
export const metadata = { title: "Policies — HRMS — MahekOne" };

type Sp = { tab?: string; p?: string; new?: string; edit?: string; who?: string; q?: string; from?: string; to?: string; all?: string };

/**
 * The canvas's Policies screen, as three tabs: the policy register (everybody
 * reads the policies meant for them, HR keeps it), the approval matrix (who
 * decides — anybody who decides something), and access & audit (the HR team).
 * The HRMS layout has refused anybody without the app; the screen is always
 * open to an HRMS holder, and each tab asks its own question here.
 */
export default async function Page({ searchParams }: { searchParams: Promise<Sp> }) {
  const [sp, plain] = await Promise.all([searchParams, hrmsContext()]);
  const ctx = atScreen(plain, "policies");
  const matrixOpen = readsApprovalMatrix(ctx);
  const auditOpen = readsHrmsAudit(ctx);
  const tab = sp.tab === "matrix" && matrixOpen ? "matrix" : sp.tab === "audit" && auditOpen ? "audit" : "policies";
  const tabs: ListTab[] = [
    { key: "policies", label: "Policies", href: "/hrms/policies", active: tab === "policies", count: 0 },
    ...(matrixOpen ? [{ key: "matrix", label: "Approval matrix", href: "/hrms/policies?tab=matrix", active: tab === "matrix", count: 0 }] : []),
    ...(auditOpen ? [{ key: "audit", label: "Access & audit", href: "/hrms/policies?tab=audit", active: tab === "audit", count: 0 }] : []),
  ];
  const strip = tabs.length > 1 ? <ListTabs label="Policies" tabs={tabs} /> : null;

  if (tab === "matrix") return <MatrixView tabs={strip} rows={await approvalMatrix()} admin={ctx.platformAdmin} />;
  if (tab === "audit") {
    const q = { who: sp.who || undefined, q: sp.q || undefined, from: sp.from || undefined, to: sp.to || undefined, all: sp.all === "1" };
    const [cards, lines, actors] = await Promise.all([accessCards(), auditTrail(q), auditActors()]);
    return <AccessAndAudit tabs={strip} cards={cards} lines={lines} actors={actors} query={q} />;
  }
  const [reg, offices] = await Promise.all([policyRegister(ctx), policyOffices()]);
  const detail = sp.p ? await policyDetail(ctx, sp.p) : null;
  return <PoliciesView tabs={strip} reg={reg} detail={detail} offices={offices} adding={sp.new === "1"} editing={sp.edit === "1"} />;
}

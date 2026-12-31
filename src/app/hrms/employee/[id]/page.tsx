import { notFound, redirect } from "next/navigation";
import { PageHeader } from "@/components/ui/primitives";
import { atScreen, hrmsContext } from "@/lib/hrms/access";
import { employeeRecord, recordAccess } from "@/lib/hrms/services/employee-record";
import { EmployeeRecordView, RECORD_TABS, type RecordTab } from "../../_ui/employee-record";

export const dynamic = "force-dynamic";
export const metadata = { title: "Employee record — HRMS — MahekOne" };

/**
 * One employee's record (the canvas's "Employee"). The HRMS layout above has
 * already refused anybody without the app; this decides how much of the
 * record they see (`recordAccess`): the HR team all of it, a manager their
 * team's without ID numbers or pay, and an associate — whose own record is
 * My HR — is sent there.
 */
export default async function EmployeeRecordPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const [{ id }, { tab }] = await Promise.all([params, searchParams]);
  const ctx = atScreen(await hrmsContext(), "employees");
  const access = recordAccess(ctx, id);
  if (!access) {
    if (ctx.level === "associate" || ctx.employee?.id === id) redirect("/hrms");
    return (
      <div className="px-6 pt-6 pb-10">
        <PageHeader title="Employee record" subtitleShown subtitle="This record is not in your team. HR can open any employee’s record; a manager opens their own team’s." />
      </div>
    );
  }
  const rec = await employeeRecord(ctx, id, access);
  if (!rec) notFound();
  const shown = RECORD_TABS.find((t) => t.key === tab && (access === "hr" || !("hr" in t && t.hr)));
  return <EmployeeRecordView rec={rec} tab={(shown?.key ?? "profile") as RecordTab} />;
}

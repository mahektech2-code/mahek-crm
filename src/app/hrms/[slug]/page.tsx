import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/ui/primitives";
import { ListTabs, type ListTab } from "@/app/erp/_ui/list-screen";
import { atScreen, holdsScreen, hrmsContext } from "@/lib/hrms/access";
import { hrmsNavCounts } from "@/lib/hrms/counts";
import { hrmsScreenBySlug } from "@/lib/hrms/registry";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { offices } from "@/lib/hrms/services/people";
import { hrmsModuleTitle } from "./title";
import { HrmsList } from "../_ui/hrms-list";
import { RolesView, SettingsView } from "../_ui/settings-view";
import { MyAttendanceView } from "../_ui/my-attendance";
import { TeamTodayView } from "../_ui/team-today";
import { AttendanceRulesView, OfficeTimingsView } from "../_ui/attendance-settings";
import { AttendanceRegisterView } from "../_ui/attendance-register";
import { PayrollRunTab } from "../_ui/payroll-run";
import { AdvancesDeskView } from "../_ui/advances-desk";
import { ExitDeskView } from "../_ui/exit-desk";
import type { HrmsContext } from "@/lib/hrms/access";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<{ view?: string }> }) {
  return { title: hrmsModuleTitle((await params).slug, (await searchParams).view) };
}

/** The tabs that are not lists, and what draws them. */
const CUSTOM_TABS: Record<string, (ctx: HrmsContext, sp: Record<string, string | undefined>) => Promise<React.ReactNode>> = {
  settings: async () => <SettingsView />,
  roles: async () => <RolesView />,
  myAttendance: async (ctx, sp) => <MyAttendanceView ctx={ctx} sp={sp} />,
  teamToday: async (ctx, sp) => <TeamTodayView ctx={ctx} sp={sp} />,
  register: async (ctx, sp) => <AttendanceRegisterView ctx={ctx} sp={sp} />,
  attendanceRules: async (ctx) => <AttendanceRulesView ctx={ctx} />,
  officeTimings: async (ctx, sp) => <OfficeTimingsView ctx={ctx} sp={sp} />,
  payrollRuns: async (ctx, sp) => <PayrollRunTab ctx={ctx} sp={sp} />,
  advanceDesk: async (ctx, sp) => <AdvancesDeskView ctx={ctx} sp={sp} />,
  exits: async (ctx, sp) => <ExitDeskView ctx={ctx} sp={sp} />,
};

/**
 * Every HRMS screen. The screen's module on the server decides the rows, the
 * columns a person's powers reveal, the scope and the actions each record
 * offers; this page only checks the person holds the screen and draws it.
 *
 * A screen with tabs draws the one `?view=` names, or its first. Each tab is
 * its own server module, so its rows and actions are exactly what they were
 * when it was a screen of its own; holding the screen is what opens every tab.
 */
export default async function HrmsScreenPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const screen = hrmsScreenBySlug(slug);
  if (!screen || screen.view === "custom") notFound();
  const ctx = atScreen(await hrmsContext(), screen.key);
  /* Not this person's: said in words rather than bounced, because a
     bookmarked HR screen that silently lands on Home reads as a broken link. */
  if (!holdsScreen(ctx, screen))
    return (
      <div className="px-6 pt-6 pb-10">
        <PageHeader title={screen.label} subtitleShown subtitle="This screen is not part of your HRMS role. HR can tell you who looks after it." />
        <Link href="/hrms" className="text-[13px] font-semibold text-brand">
          Back to Home
        </Link>
      </div>
    );

  const views = (screen.views ?? []).filter((v) => ctx.screens.has(v.key));
  const current = views.find((v) => v.key === sp.view) ?? views[0] ?? null;
  const key = current?.key ?? screen.key;
  const sub = current?.sub ?? screen.sub;

  const counts = await hrmsNavCounts(ctx);
  const base = `/hrms/${screen.slug}`;
  const tabs: ListTab[] = views.map((v, i) => ({
    key: v.key,
    label: v.label,
    href: i === 0 ? base : `${base}?view=${v.key}`,
    active: v.key === key,
    count: counts[v.key] ?? 0,
  }));

  if (current?.view === "custom") {
    const draw = CUSTOM_TABS[current.key];
    if (!draw) notFound();
    return (
      <div className="px-6 pt-6 pb-10">
        <PageHeader title={screen.label} subtitle={sub} />
        {tabs.length > 1 ? <ListTabs label={screen.label} tabs={tabs} /> : null}
        {await draw(ctx, sp)}
      </div>
    );
  }

  const mod = hrmsScreenModule(key);
  if (!mod) notFound();
  const [{ spec, rows }, officeList] = await Promise.all([mod.load(ctx, sp), offices()]);
  const filter = sp.f ? { label: sp.fl ?? "Filtered", ids: sp.f.split(",") } : null;

  return (
    <HrmsList
      key={`${key}|${sp.open ?? ""}|${sp.f ?? ""}|${sp.scope ?? ""}|${sp.date ?? ""}|${sp.month ?? ""}|${sp.from ?? ""}|${sp.to ?? ""}|${sp.who ?? ""}|${sp.q ?? ""}|${sp.page ?? ""}|${sp.emp ?? ""}`}
      spec={spec}
      rows={rows}
      label={screen.label}
      sub={sub}
      tabs={tabs}
      initialOpen={sp.open ?? null}
      /* `?new=1` opens the screen's New form on arrival — the My HR home's
         "Ask for leave", "Ask for an advance" and "Claim a bill" rely on it. */
      initialNew={sp.new ? {} : null}
      filter={filter}
      godowns={officeList.map((o) => ({ v: o.name, l: o.name }))}
    />
  );
}

import { listUserApps } from "@/lib/access";
import { getConfig } from "@/lib/config/store";
import { webApps } from "@/lib/apps";
import { initialsOf } from "@/lib/format";
import { hatForHeader } from "@/lib/hat-for-header";
import { listNotifications } from "@/lib/queries";
import { holdsScreen, requireHrmsApp } from "@/lib/hrms/access";
import { EMPLOYEE_GROUP_LABELS, HRMS_GROUPS, hrmsHref, hrmsKeysOf } from "@/lib/hrms/registry";
import { hrmsNavCounts } from "@/lib/hrms/counts";
import { inboxFor } from "@/lib/hrms/services/inbox";
import { HrmsShell, type NavGroup } from "./_ui/hrms-shell";
import "@/styles/v4-theme.css";

/**
 * The HRMS's shell.
 *
 * The grant is checked here as well as on the launcher — a bookmarked /hrms
 * must not open for somebody never given it; salaries and home addresses are
 * in here — and the sidebar draws only the screens this person holds. Each
 * screen's page checks its own module again, because a link that is not drawn
 * is a statement to the browser, not a permission.
 */
export default async function HrmsLayout({ children }: { children: React.ReactNode }) {
  const ctx = await requireHrmsApp();
  const [apps, hat, navCounts, notifications, inbox, config] = await Promise.all([
    listUserApps(ctx.user.id),
    hatForHeader(ctx.user, "hrms"),
    hrmsNavCounts(ctx),
    listNotifications(ctx.user.id),
    /* The inbox's badge is its own rows, counted — never a second rule. */
    ctx.screens.has("inbox") ? inboxFor(ctx) : Promise.resolve([]),
    getConfig(),
  ]);
  const counts: Record<string, number> = { ...navCounts, inbox: inbox.length };

  /* Somebody who sees only their own record reads the menu as theirs. */
  const own = ctx.level === "associate" && !ctx.administrator;
  const nav: NavGroup[] = HRMS_GROUPS.map((g) => ({
    id: g.id,
    label: own ? (EMPLOYEE_GROUP_LABELS[g.id] ?? g.label) : g.label,
    icon: g.icon,
    screens: g.screens
      .filter((s) => holdsScreen(ctx, s))
      .map((s) => ({
        key: s.key,
        label: own && s.key === "home" ? "My HR" : s.label,
        nav: own && s.key === "home" ? "My HR" : s.nav,
        short: s.short,
        icon: s.icon,
        href: hrmsHref(s),
        /* A screen's badge is what is waiting on all of its tabs. */
        count: hrmsKeysOf(s).reduce((n, k) => n + (ctx.screens.has(k) ? (counts[k] ?? 0) : 0), 0),
        bottom: s.bottom,
      })),
  })).filter((g) => g.screens.length > 0);

  return (
    <>
    <HrmsShell
      nav={nav}
      user={{ name: ctx.user.name, email: ctx.user.email, phone: ctx.user.phone, initials: initialsOf(ctx.user.name), role: ctx.user.role }}
      hat={hat}
      notifications={notifications}
      apps={webApps(apps)}
      voice={config["voice.enabled"]}
    >
      {children}
    </HrmsShell>
    </>
  );
}

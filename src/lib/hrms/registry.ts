/* ---------------------------------------------------------------------------
 * The HRMS's screens, grouped the way its sidebar draws them. ONE LIST for
 * three readers: the sidebar, the module guard (via `lib/modules.ts`) and the
 * Access screen. Module key = `hrms.<key>`.
 *
 * A SCREEN IS A JOB, AND ITS LISTS ARE TABS. The first build copied Mahek EMP
 * 2.0 one AppSheet view at a time, so one table drawn three ways — leave
 * requests, the approvals queue and the leave calendar — was three sidebar
 * entries, three modules and three grants, with the same five actions on each.
 * It had 41 screens. A tab is that list again, reached from its screen rather
 * than the sidebar: it keeps its own server module (its rows, its actions,
 * its forms) under its own key, and it is opened by holding the SCREEN. It is
 * never a module of its own, so it can never be granted apart from it — the
 * same rule the ERP's tabs follow (`lib/erp/registry.ts`).
 *
 * The keys did not change. Every tab is drawn by the module that drew the old
 * screen, so every action, notification link and stored landing that names
 * `approvals` or `pendingOut` still resolves — `hrmsPlace` turns a key into
 * the screen and tab it now lives on. `feature-ledger.ts` records where every
 * one of the old screens' actions went, and its test fails the build if one
 * goes missing.
 *
 * Every function has ONE screen (PRD §3.2): what a person sees on it is their
 * scope, never a second copy of the screen.
 *
 * PURE and client-safe.
 * ------------------------------------------------------------------------- */

import type { HrmsPower } from "./powers";

export type HrmsIcon =
  | "clock" | "check" | "cal" | "file" | "wallet" | "receipt" | "list" | "chart"
  | "phone" | "people" | "building" | "box" | "help" | "doc" | "bell" | "gear";

/** How a list is drawn: the generic list, or one of the design's other views above it. */
export type HrmsView = "list" | "home" | "calendar" | "chart" | "perf" | "custom";

/**
 * WHO A SCREEN OR TAB IS FOR. HRMS gives a person one of three roles — the
 * level on their HRMS grant: an ASSOCIATE sees their own days, leave, pay and
 * score; a MANAGER sees their team (the org chart) and decides its leave; the
 * HR TEAM (the admin level) sees everybody and runs pay and settings. A gate
 * opens at its `min` level or above, or for somebody GRANTED one of its
 * `powers` on the Access screen — an associate given the HR power is HR's
 * hands whatever their level.
 */
export type HrmsGate = { min?: "manager" | "admin"; powers?: HrmsPower[] };

export type HrmsTab = HrmsGate & {
  /** The server module key that draws this tab. Never renamed — links and stored landings name it. */
  key: string;
  label: string;
  /** The sentence under the title while this tab is open. */
  sub: string;
  view: HrmsView;
  /** A tab behind a setting that is off in the source (Overtime). */
  flag?: "ot";
};

export type HrmsScreen = HrmsGate & {
  /** Stable key; the module key is `hrms.<key>`. Never renamed — it is a grant. */
  key: string;
  /** URL segment under /hrms. Home is the app root. */
  slug: string;
  label: string;
  icon: HrmsIcon;
  /** The sentence under the title, for a screen with no tabs. */
  sub: string;
  view: HrmsView;
  /** Drawn on phones in the bottom bar. */
  bottom?: boolean;
  /** The sidebar's word, where the title does not fit beside a badge. */
  nav?: string;
  /** The bottom bar's word: a phone gives each item a fifth of its width. */
  short?: string;
  /** Tabs, the first being what the screen opens on. Absent: the screen is one list, its own key. */
  views?: HrmsTab[];
};

export type HrmsGroup = { id: string; label: string; icon: HrmsIcon; screens: HrmsScreen[] };

const s = (key: string, slug: string, label: string, icon: HrmsIcon, sub: string, extra: Partial<HrmsScreen> = {}): HrmsScreen => ({
  key,
  slug,
  label,
  icon,
  sub,
  view: "list",
  ...extra,
});

const t = (key: string, label: string, sub: string, view: HrmsView = "list", extra: Partial<HrmsTab> = {}): HrmsTab => ({ key, label, sub, view, ...extra });

const MANAGER = { min: "manager" } as const;
const hr = (...powers: HrmsPower[]): HrmsGate => ({ min: "admin", powers });

/*
 * THE SIMPLIFIED HRMS (Nov 2026). Checking in left for the MahekOne launcher,
 * and Tasks, My tasks, the Sales desk and the daily sales entries were taken
 * out at the client's request. Their server modules are still in
 * `screens/` — the data behind them is kept — but no screen draws them and
 * `hrmsContext` opens none of their keys, so nothing can act on them either.
 */
/*
 * THE CANVAS'S MENU (Dec 2026). The HRMS redesign groups the screens as HR
 * thinks of them — the desk and its inbox on top, then People, Time, Money,
 * Growth, Records and Control. An employee sees the same groups worded as
 * theirs (`EMPLOYEE_GROUP_LABELS`). Screen keys never move: they are grants.
 */
export const HRMS_GROUPS: HrmsGroup[] = [
  {
    id: "home",
    label: "Home",
    icon: "chart",
    screens: [
      s("home", "", "HR desk", "chart", "", { view: "home", bottom: true, nav: "Home", short: "Home" }),
      /* Everything waiting on this person's decision, from every screen, in
       one list — for a manager, the HR team and the HRMS administrator. */
      s("inbox", "inbox", "Approvals inbox", "check", "Everything waiting for your decision, from every screen, oldest first.", { view: "custom", ...MANAGER }),
    ],
  },
  {
    id: "people",
    label: "People",
    icon: "people",
    screens: [
      s("employees", "people", "People", "people", "", {
        views: [
          t("employees", "Directory", "Everyone, by status. Your own record is your profile."),
          t("idCards", "ID cards", "Every person’s ID card.", "list", hr("hr")),
          t("timings", "Working hours", "Each person’s start and finish time for every day of the week.", "list", hr("hr", "timings")),
          /* Drawn as the canvas's exit screen (`_ui/exit-desk.tsx`); its server module still holds every write. */
          t("exits", "Exits & full and final", "One checklist per exit. Statutory deadlines override the default pay date.", "custom", hr("hr", "pay", "payroll")),
          /* What the employee does about leaving, and HR's answers (`screens/resignations.ts`, `services/my-exit.ts`). */
          t("resignations", "Resignations", "Resignations people have given. Accepting one opens their exit.", "list", hr("hr")),
          t("exitQuestions", "Exit questions", "Questions leavers asked about their full and final statement.", "list", hr("hr")),
        ],
      }),
      /* The canvas's onboarding board, READ from Hire: Hire runs onboarding
         (offer, documents, verification, letters, provisioning, assets,
         training) and this draws its people on eight stages, every card
         linking back into Hire for the act. Its own route. */
      s("onboarding", "onboarding", "Onboarding", "people", "From “selected” to first day on the floor. Candidates arrive here from Hire.", { view: "custom", ...hr("hr") }),
      /* Its own screen, not a tab of People: moving a reporting line moves
         who the CRM names as an account's sales manager. */
      s("org", "org", "Org chart", "people", "Who reports to whom.", { view: "custom" }),
    ],
  },
  {
    id: "time",
    label: "Time",
    icon: "clock",
    screens: [
      s("attendance", "attendance", "Attendance", "check", "", {
        views: [
          t("attendance", "Days", "Every check-in and check-out, newest first."),
          /* The canvas's register: HR's month, people × days, the exceptions to
             settle and the monthly lock. Second, because a screen opens on the
             tab carrying its own key (registry.test.ts). */
          t("register", "Register", "The month, person by person and day by day, what is left to settle, and the lock.", "custom", { ...MANAGER, powers: ["hr", "editAtt", "payroll"] }),
          t("myAttendance", "My attendance", "Your month: every day, what it counted as, and why.", "custom"),
          t("teamToday", "Team today", "Who is working, on a break or not in, right now, and what is waiting for you to decide.", "custom", MANAGER),
          t("workdayClaims", "Corrections", "Automatic breaks somebody says were work. Their manager decides."),
          t("pendingOut", "Not checked out", "Days with a check-in and no check-out. An open day holds up that month’s salary."),
          t("absentees", "Absent", "People with no attendance on the day who are not on leave or a holiday.", "list", MANAGER),
          t("attChart", "Chart", "People present each day, with the trend.", "chart", MANAGER),
          t("monthly", "Monthly summary", "Per person per month. Days nobody can account for are cleared before salaries.", "list", hr("hr", "payroll", "editAtt")),
          t("overtime", "Overtime", "Time worked beyond the shortest overtime.", "list", { flag: "ot", ...MANAGER }),
        ],
      }),
      s("leave", "leave", "Leave & holidays", "cal", "", {
        bottom: true,
        nav: "Leave",
        short: "Leave",
        views: [
          t("leave", "Requests", "Leave and half-day requests."),
          t("approvals", "To decide", "Requests waiting for a decision. Approving sets how many of the days are paid.", "list", { ...MANAGER, powers: ["approveLeave"] }),
          t("leaveCal", "Calendar", "Approved in green, waiting in amber, with the month’s holidays.", "calendar"),
          t("holidays", "Holidays", "Festivals, national days and closures, and who each applies to."),
          t("leaveSetup", "Balances", "Paid leave credited to each person each month — on the 1st, or by hand.", "list", hr("hr", "entitle")),
        ],
      }),
      /* A salesman's outstation tours, scheduled by HR and sent to the handset. Its own route. */
      s("tours", "tours", "Tours", "cal", "Outstation tours for salesmen. The salesman is told in the Salesman App.", { view: "custom", ...hr("hr") }),
    ],
  },
  {
    id: "money",
    label: "Money",
    icon: "wallet",
    screens: [
      s("payroll", "pay", "Pay", "wallet", "", {
        views: [
          t("payroll", "Salaries", "Salaries by month. Everyone sees their own payslips once paid."),
          /* The canvas's payroll run: each cycle calculated, checked and approved on its own (`screens/payroll-runs.ts`). */
          t("payrollRuns", "Payroll", "Two cycles, one engine. Each is calculated, checked and approved on its own.", "custom", hr("payroll", "pay")),
          /* PF, ESIC, PT and the February divisor: Admin drafts, HR reviews, the Owner approves, from the first of a month (`screens/statutory.ts`). */
          t("statutory", "Statutory rates", "PF, ESIC, professional tax and the February divisor. An Admin drafts a change, HR reviews it, the Owner approves it.", "list", hr("hr", "payApprove")),
          /* The admin decides each person's Basic and whether PF and ESIC apply, from a month (`screens/salary-structure.ts`). */
          t("salaryStructure", "Salary structure", "Each person's Basic, and whether PF and ESIC apply — set by the Admin from the first of a month.", "list", hr("admin")),
          /* The company's discretionary Diwali bonus: HR builds, management selects, the Owner approves, accounts pays (`screens/bonus.ts`). */
          t("bonusCycles", "Diwali bonus", "The discretionary scheme, one cycle a year: build the list, select who gets it, approve, pay.", "list", hr("hr", "payApprove", "pay")),
          t("bonusAwards", "Bonus list", "Who is on a Diwali bonus list, what the formula gives each and who management selected.", "list", hr("hr", "payApprove", "pay")),
          t("expenses", "Expenses", "Claims and payments, with the month’s balance."),
          /* The canvas's advances desk: the requests queue, the cap calculator,
             each person's ledger and EMI. The three desks' own, never an employee's. */
          t("advanceDesk", "Salary advances", "Interest-free. The cap is on everything owed at once, not on each advance.", "custom", hr("hr", "payroll", "pay", "advance")),
          t("advances", "Advances", "Salary advances, and how much is still to be recovered."),
          t("advanceRequests", "Advance requests", "Ask for a salary advance, and follow it: HR verifies, management approves, accounts pays."),
        ],
      }),
      /* Spending for the company, any department's: its own table and page
         (docs/agents/expenses.md). Pay › Expenses stays what payroll pays back. */
      s("myExpenses", "my-expenses", "My expenses", "wallet", "What you spent for the company.", { view: "custom" }),
      /* The HR team keeps the expense policy here — the same policies, editor
         and "who is on which" as the Admin Console, writing through the same
         actions (`lib/expense-policy-access.ts`). Never a manager's: the person
         chasing a target must not write what the chase may cost. Its own route
         (`app/hrms/expense-policy`), as the Org chart is. */
      s("expensePolicy", "expense-policy", "Expense policy", "receipt", "What the field is paid back for travel, meals, hotels and bills, and who is on which policy.", {
        view: "custom",
        ...hr("hr", "payroll"),
      }),
    ],
  },
  {
    id: "growth",
    label: "Growth",
    icon: "chart",
    screens: [
      /* The screen key is still `kpi`, because it is a grant: the daily sales
         entries it opened on are gone, and the screen opens on the month. */
      s("kpi", "performance", "Performance", "chart", "", {
        views: [
          t("staffPerf", "Monthly score", "Each month’s working hours and punctuality."),
          /* The Salesman App's own final score and kilometres, imported and never recomputed (`services/sales-import.ts`). */
          t("salesImports", "Sales from the field app", "Each salesman's final score and kilometres as the Salesman App worked them out. HR imports and verifies; nothing is recalculated here.", "list", hr("hr", "perfAdmin")),
          /* The PRD's scorecards, one per person per month, with their evidence and an appeal (`services/scorecard.ts`). */
          t("scorecards", "Scorecards", "Each person's month on the PRD's weights: attendance, tasks and the results somebody verified. A part nothing can score is left out and its weight shared.", "list", hr("hr", "perfAdmin")),
          t("scorecardAppeals", "Scorecard appeals", "What people questioned on their published scorecard, and HR's answers.", "list", hr("hr")),
          t("eom", "Employee of the month", "Everyone at the Employee of the Month mark or above."),
          t("points", "Period review", "Points for any period, with the review questions and a PDF report.", "list", hr("perfAdmin")),
        ],
      }),
    ],
  },
  {
    id: "records",
    label: "Records",
    icon: "doc",
    screens: [
      s("documents", "documents", "Documents", "doc", "Policies, forms and videos meant for you."),
      s("assetStock", "assets", "Assets", "box", "", {
        views: [
          /* Stock is HR's; everybody else opens on what is with people. */
          t("assetStock", "Stock", "What the company owns, and how much of each is still in stock.", "list", hr("hr")),
          t("assignments", "With people", "Who holds what, and what has come back."),
        ],
      }),
      s("notifications", "announcements", "Announcements", "bell", "Messages to one person or to everyone. Each also arrives in the bell.", { bottom: true, short: "Notices" }),
      s("help", "requests", "Help & grievances", "help", "", {
        views: [
          t("help", "Help requests", "Attendance corrections and other help."),
          t("grievances", "Grievances", "Raised to the CEO, HR, the company or a named person, and closed with an answer."),
        ],
      }),
      s("feedback", "feedback", "Feedback", "help", "What you sent in with the Feedback button, and the replies.", { view: "custom" }),
    ],
  },
  {
    id: "control",
    label: "Control",
    icon: "gear",
    screens: [
      /* Policies with their versions and who acknowledged them; the approval
         matrix and the audit trail are its other two tabs, drawn by its own
         route and opened by role there. Everybody reads the policies meant
         for them, so it is always open; HR manages. */
      s("policies", "policies", "Policies", "doc", "Every rule HRMS applies, with its version, where it applies and who signed it off.", { view: "custom" }),
      /* The employee's own side of leaving: resign, and read and question the full and final statement (`services/my-exit.ts`). Always open: it is about their own record. */
      s("leaving", "leaving", "Leaving", "file", "Give your resignation, and read your full and final statement when it is ready.", { view: "custom" }),
      /* The employee's own published scorecards, and an appeal against a part of one (`services/scorecard.ts`). Always open: it is about their own record. */
      s("scorecard", "scorecard", "My scorecard", "chart", "Each month HR has published, what every part is made of, and an appeal.", { view: "custom" }),
      s("settings", "settings", "Settings", "gear", "", {
        ...hr("admin"),
        views: [
          t("settings", "Rules", "The rules HRMS runs on, and who changes them.", "custom"),
          t("attendanceRules", "Attendance", "The lock, idleness, break reasons, and what counts as present.", "custom"),
          t("officeTimings", "Office timings", "Each office's working week, the late grace, and who has timings of their own.", "custom"),
          t("roles", "Roles", "What each of the three HRMS roles sees and decides.", "custom"),
          t("refLists", "Pick lists", "The values every form picks from."),
        ],
      }),
      s("offices", "offices", "Offices", "building", "Where people check in: the map pin, how close they must be, and the opening hours.", hr("hr")),
    ],
  },
];

/** The same groups, as an employee reads them about themselves. */
export const EMPLOYEE_GROUP_LABELS: Record<string, string> = { home: "Home", people: "Me", time: "My time", money: "My money", growth: "My growth", records: "Company", control: "Control" };

/**
 * THE THREE ROLES, as people read them. The role is the level on the HRMS
 * grant, given on Admin Console → Access; nothing here grants anything.
 */
export const HRMS_ROLES: { level: "associate" | "manager" | "admin"; name: string; sees: string; decides: string }[] = [
  { level: "associate", name: "Associate", sees: "Their own days, leave, pay, score, assets and requests", decides: "Nothing; asks for leave, help and corrections" },
  { level: "manager", name: "Manager", sees: "Their team, from the org chart, as well as their own", decides: "Their team's leave, help requests and expense claims; marks and checks out their team" },
  { level: "admin", name: "HR team", sees: "Everybody", decides: "Everything: leave, salaries, expense policies, people, offices, assets, settings" },
];

/** Is a gate open for this level and these GRANTED powers. */
export function gateOpen(g: HrmsGate, level: "associate" | "manager" | "admin" | null, granted: ReadonlySet<string>): boolean {
  if (!g.min) return true;
  const rank = { associate: 0, manager: 1, admin: 2 } as const;
  if (level && rank[level] >= rank[g.min]) return true;
  return (g.powers ?? []).some((p) => granted.has(p));
}

/** The lists a screen draws: its tabs' keys, or its own key when it has none. */
export function hrmsListKeys(screen: HrmsScreen): string[] {
  return screen.views ? screen.views.map((v) => v.key) : [screen.key];
}

export const HRMS_SCREENS: HrmsScreen[] = HRMS_GROUPS.flatMap((g) => g.screens);

/** Every list a module draws: each screen's tabs, or the screen itself. */
export const HRMS_TABS: { screen: HrmsScreen; tab: HrmsTab }[] = HRMS_SCREENS.flatMap((sc) =>
  sc.views ? sc.views.map((tab) => ({ screen: sc, tab })) : [{ screen: sc, tab: { key: sc.key, label: sc.label, sub: sc.sub, view: sc.view } }],
);

/**
 * Where a module key is drawn: the screen it is on, and the tab (null when it
 * is the screen's first tab or the screen has none). Every link goes through
 * this, so a notification sent last month naming `approvals` lands on Leave &
 * holidays · To decide rather than on a page that no longer exists.
 */
export function hrmsPlace(key: string): { screen: HrmsScreen; tab: HrmsTab; view: string | null } | undefined {
  const hit = HRMS_TABS.find((x) => x.tab.key === key);
  if (!hit) return undefined;
  const first = hit.screen.views?.[0]?.key;
  return { screen: hit.screen, tab: hit.tab, view: first && first !== key ? key : null };
}

/** The screen a key is drawn on — its own, or the one it is a tab of. */
export function hrmsScreen(key: string): HrmsScreen | undefined {
  return hrmsPlace(key)?.screen;
}

export function hrmsScreenBySlug(slug: string): HrmsScreen | undefined {
  return HRMS_SCREENS.find((x) => x.slug === slug);
}

export function hrmsHref(screen: HrmsScreen | string): string {
  if (typeof screen === "string") return hrmsLink(screen);
  return screen.slug ? `/hrms/${screen.slug}` : "/hrms";
}

/** A link to a list by its key, opening a record or pre-filtering. */
export function hrmsLink(key: string, query: Record<string, string | null | undefined> = {}): string {
  const place = hrmsPlace(key);
  if (!place) return "/hrms";
  const base = place.screen.slug ? `/hrms/${place.screen.slug}` : "/hrms";
  const q = new URLSearchParams();
  if (place.view) q.set("view", place.view);
  for (const [k, v] of Object.entries(query)) if (v) q.set(k, v);
  const qs = q.toString();
  return qs ? `${base}?${qs}` : base;
}

/** What a list is called wherever it is named on its own: "Leave & holidays · To decide". */
export function hrmsListLabel(key: string): string {
  const place = hrmsPlace(key);
  if (!place) return key;
  return place.screen.views ? `${place.screen.label} · ${place.tab.label}` : place.screen.label;
}

/** Every module key a screen's holder may use: its own and its tabs'. */
export function hrmsKeysOf(screen: HrmsScreen): string[] {
  return [...new Set([screen.key, ...(screen.views ?? []).map((x) => x.key)])];
}

/**
 * Screens every HRMS user reaches whatever they were narrowed to: Home, and
 * the replies to what they sent in. Policies too: an employee must be able to
 * read and acknowledge what applies to them, whatever else they were given.
 */
export const HRMS_ALWAYS_OPEN = new Set(["home", "feedback", "inbox", "policies", "myExpenses", "leaving", "scorecard"]);

/**
 * The first build's URLs, and the list each now lives on. `next.config.ts`
 * redirects through it: a slug lives in bookmarks and in notifications long
 * after it has changed in the code.
 */
export const HRMS_RETIRED_SLUGS: Record<string, string> = {
  "pending-check-outs": "pendingOut",
  absentees: "absentees",
  "attendance-chart": "attChart",
  "leave-approvals": "approvals",
  "leave-calendar": "leaveCal",
  "leave-setup": "leaveSetup",
  holidays: "holidays",
  overtime: "overtime",
  "monthly-reports": "monthly",
  payroll: "payroll",
  advances: "advances",
  expenses: "expenses",
  checklists: "home",
  "to-dos": "home",
  "buddy-tasks": "home",
  "task-templates": "home",
  kpi: "staffPerf",
  "sales-performance": "home",
  "staff-performance": "staffPerf",
  "employee-of-the-month": "eom",
  "performance-points": "points",
  customers: "home",
  calling: "home",
  "sales-activity": "home",
  "journey-planner": "home",
  employees: "employees",
  "id-cards": "idCards",
  "staff-timings": "timings",
  "asset-stock": "assetStock",
  "asset-assignments": "assignments",
  "help-requests": "help",
  grievances: "grievances",
  notifications: "notifications",
  "reference-lists": "refLists",
  /* Removed in the simplification: they land on Home rather than a 404. */
  tasks: "home",
  "my-tasks": "home",
  "sales-desk": "home",
};

/* ---------------------------------------------------------------------------
 * The MahekOne app registry.
 *
 * One sign-in covers all of these. What a person can open is data — a row per
 * user per app — not something hard-coded against their role, because access
 * and job title drift apart the moment somebody covers for a colleague.
 * ------------------------------------------------------------------------- */

export const APP_IDS = [
  "crm",
  "field",
  "sales",
  "accounts",
  "people",
  "reports",
  "hrms",
  "admin",
  "founder",
  "enquiries",
  "erp",
  "website",
  "hire",
  "docs",
  "factory",
  "tasks",
  "studio",
  "locker",
  "meetings",
  "connector",
] as const;

export type AppId = (typeof APP_IDS)[number];

export type AppDefinition = {
  id: AppId;
  name: string;
  initials: string;
  description: string;
  href: string;
  /** The CRM carries the brand chip; everything else is neutral. */
  tone: "primary" | "neutral";
  /** False until the app itself exists — the launcher says so plainly. */
  built: boolean;
  /**
   * True for exactly one entry: `field`, MBOS's own handset. Granting it
   * gives somebody a sign-in to the mobile app and nothing else — there is
   * no web screen behind it and there is never going to be one, which is a
   * different fact from `built: false`. Every list that draws a person's WEB
   * navigation — the launcher, the switcher, the locked-apps strip — has to
   * leave this app out, or granting mobile access puts a dead "coming soon"
   * tile in front of a browser. It stays a real, grantable entry in `APPS`
   * for everything that is NOT web navigation: the access screen still needs
   * to offer it, and `app_access` still needs the id.
   */
  mobileOnly?: boolean;
  /**
   * The AI connector: granting it lets somebody connect Claude or ChatGPT to
   * their own account over MCP. Like `mobileOnly` there is no web screen
   * behind it, so every web list leaves it out — see `hasWebScreen`.
   */
  assistantOnly?: boolean;
  /**
   * An app whose work another app now does. Its id stays, so a grant made
   * before the retirement still resolves, but nothing draws it — two tiles
   * for one job is how people end up keeping two records of it.
   */
  retiredInto?: AppId;
};

export const APPS: AppDefinition[] = [
  {
    id: "crm",
    name: "Telecaller CRM",
    initials: "TC",
    description:
      "Call queue, payment follow-up, reminders and the EOD report.",
    href: "/crm/dashboard",
    tone: "primary",
    built: true,
  },
  {
    id: "field",
    name: "Salesman App",
    initials: "SA",
    // MBOS itself, not a screen on this site — see `mobileOnly` on the type.
    // Granting this app is granting a sign-in to the phone app, full stop.
    description:
      "The mobile app a field salesman signs into. Granting it gives mobile access only — there is no web screen for it.",
    href: "/field",
    tone: "neutral",
    // The mobile app is real and shipped; `built` here is about the web,
    // which this app deliberately has none of.
    built: true,
    mobileOnly: true,
  },
  {
    id: "sales",
    /*
     * The office end of MBOS, and deliberately a different app from `field`.
     *
     * `field` is the handset — MBOS sign-in refuses without that grant — and an
     * app grant with no module rows means every module of it, so a salesman
     * granted `field` from a terminal would open the approvals queue and the
     * whole team's figures beside his own day. Two audiences, two grants, and
     * a manager who genuinely walks a beat can hold both.
     */
    name: "Sales Dashboard",
    initials: "SD",
    description:
      "The field team's day, the journeys they walk, and every decision waiting on you.",
    href: "/sales",
    tone: "neutral",
    built: true,
  },
  {
    id: "accounts",
    // It was `orders`, named for what it first held. It now holds approvals,
    // receipts, the bill ledger, credit notes, on-account balances, the sheet
    // import and the audit log, and "orders" described one screen of seven.
    //
    // The slug moved with the name. `app_access` rows came with it — the
    // migration RENAMEs the enum value in place rather than adding a second
    // one, so nobody lost the app for an instant — and the old /orders URLs
    // redirect, so every bookmark still opens it.
    name: "Accounts",
    initials: "AC",
    description:
      "Order approvals, money coming in, the bill ledger and the credit notes behind it.",
    href: "/accounts",
    tone: "neutral",
    built: true,
  },
  {
    id: "people",
    name: "Attendance & People",
    initials: "AP",
    description: "Hours, leave and the team roster — now HRMS.",
    href: "/hrms",
    tone: "neutral",
    built: false,
    retiredInto: "hrms",
  },
  {
    id: "reports",
    // Retired. Its screens are gone; the owner's figures it drew are read by
    // the Founder Command Centre from the same service. The id stays so a
    // grant made before the retirement still resolves to something.
    name: "Reports",
    initials: "RP",
    description: "Retired — the owner's figures are in HQ.",
    href: "/hq",
    tone: "neutral",
    built: false,
    retiredInto: "founder",
  },
  {
    id: "hrms",
    name: "HRMS",
    initials: "HR",
    description:
      "Attendance, leave, pay, performance, people, assets and HR requests.",
    href: "/hrms",
    tone: "neutral",
    built: true,
  },
  {
    id: "admin",
    name: "Admin Console",
    initials: "AC",
    description: "Accounts, roles and app access for the whole team.",
    href: "/admin",
    tone: "neutral",
    built: true,
  },
  {
    id: "founder",
    /*
     * Performance across every app, on one screen — a pure composition layer
     * over what the owner's KPIs, the Sales Dashboard, Accounts and HRMS
     * already compute. No new derived numbers live here; this reads and
     * rolls up. It is also where the retired Reports app's figures now live.
     */
    name: "HQ",
    initials: "HQ",
    description:
      "Every record and every decision in the company, in one place — and what needs you today.",
    href: "/hq",
    tone: "neutral",
    built: true,
  },
  {
    id: "enquiries",
    /*
     * Its own app, not a screen inside the CRM, Accounts or HRMS — Sales,
     * Accounts and HR each work enquiries that belong to their own team, and
     * one shared workspace granted separately is what lets a person hold it
     * without also holding whichever of those three apps happens to be
     * nearby. `enquiries.workspace` on the database row points back at this
     * same app id, so a grant here and a row there mean the same thing.
     */
    name: "Website Enquiries",
    initials: "WE",
    description:
      "Enquiries from the website and beyond, from first contact through to delivery.",
    href: "/enquiries",
    tone: "neutral",
    built: true,
  },
  {
    id: "erp",
    /*
     * The factory and the godowns: purchase, testing, stock, batching,
     * filling, packing, transfers, orders, dispatch and transport — the
     * client's AppSheet "Mahek Plus", rebuilt (docs/erp/). One app narrowed by
     * module rather than five: "where is this lot" is one question whoever
     * asks it, and each screen is its own module because the source granted
     * screens one at a time.
     */
    name: "ERP",
    initials: "ERP",
    description:
      "Purchase, quality tests, stock, production, orders, dispatch and transport — from the godown to the lorry.",
    href: "/erp",
    tone: "neutral",
    built: true,
  },
  {
    id: "website",
    /*
     * The CMS for mahek-website — its own app for the same reason Website
     * Enquiries is one: it is work nobody already granted Sales, Accounts or
     * HRMS does, so a separate grant is what lets somebody hold it without
     * also holding whichever of those happens to be nearby. This PR wires up
     * the app, its access and its 12 module screens over mock data only;
     * reading and writing the live site is a later PR.
     */
    name: "Website",
    initials: "WA",
    description:
      "Products, pages, gallery, careers and the rest of what the public site shows — content, not the calling book.",
    href: "/website",
    tone: "neutral",
    built: true,
  },
  {
    id: "hire",
    /*
     * Hiring and onboarding. It ends where the other apps begin: the last act
     * of the pipeline is provisioning the new employee's MahekOne account with
     * the apps their role blueprint names, which is also what makes a
     * candidate `hired` (Hire PRD §1.1, P8). What somebody may do inside it is
     * their Hire ROLE — recruiter, interviewer, hiring manager, onboarding,
     * HR head, admin — set on the Access screen beside the grant (`lib/hire/roles.ts`).
     */
    name: "Hire",
    initials: "HI",
    description:
      "Role blueprints, the hiring pipeline, AI-assisted interviews with evidence, decisions, offers and onboarding — ending in a working account.",
    href: "/hire",
    tone: "neutral",
    built: true,
  },
  {
    id: "docs",
    /*
     * Documentation for every app in MahekOne, read in MahekOne. Each page has
     * three tabs for three readers — the person doing the work, the owner who
     * wants the rule behind it, and the developer changing it — and every
     * figure on a page that comes from configuration is read live from the
     * database this deployment is connected to, so the docs on prod quote
     * prod's settings rather than a copy typed into the page.
     */
    name: "Documentation",
    initials: "DO",
    description:
      "How every MahekOne app works — step-by-step guides, the rules behind each screen, and the developer reference.",
    href: "/docs",
    tone: "neutral",
    built: true,
  },
  {
    id: "factory",
    /*
     * The factory floor's phone app — scan a label, see the picture, enter
     * the count, send. A web app sized for a phone, also shipped as a thin
     * Android wrapper (factory-android/) so it has a home-screen icon; every
     * screen still comes from the server. Every stock movement it makes is an
     * ERP document, posted through the ERP's own handlers (`lib/factory/post.ts`).
     *
     * Associate is a worker on the floor; manager supervises a department, or
     * the whole floor as the Production Head (`lib/factory/departments.ts`).
     */
    name: "Factory",
    initials: "FA",
    description:
      "The floor's phone app: mixing, filling, packing and dispatch, by scanning — with the Production Head's live view.",
    href: "/factory",
    tone: "neutral",
    built: true,
  },
  {
    id: "tasks",
    /*
     * Every task a person has, from every app, in one place. A task names the
     * app its work happens in, so the same row is also on that app's own
     * "My tasks" screen (TeleCRM's first). Closing one is confirmed with a
     * remark and, where its creator asked, a screenshot; handing one to a
     * colleague waits for them to accept, and a manager over both moves it.
     * Rules in lib/tasks/rules.ts; reads and writes in lib/tasks/service.ts.
     */
    name: "Tasks",
    initials: "TA",
    description:
      "Every task you have, from every app — what is late, what is due today, and what your team owes. Close with proof, hand over with consent.",
    href: "/tasks",
    tone: "neutral",
    built: true,
  },
  {
    id: "studio",
    /*
     * Personalised festival and promotional posters for a lead or a customer,
     * from approved designs — one at a time or up to fifty at once. Ported
     * from the standalone mahek-promotional-studio so it reads the book
     * directly, through scope, instead of through a feed. Rules and renderer
     * in lib/studio; reads and writes in lib/studio/service.ts.
     */
    name: "Studio",
    initials: "ST",
    description:
      "Festival and promotional posters for your leads and customers — their name, their company, an approved greeting, ready to download or send on WhatsApp.",
    href: "/studio",
    tone: "neutral",
    built: true,
  },
  {
    id: "locker",
    /*
     * The company's licences, policies, contracts, subscriptions and company
     * records — each with an end date, an owner and a reminder schedule — and
     * the vault of passwords and keys that run them. Rules in
     * lib/locker/engine.ts; reads in lib/locker/service.ts; writes in
     * lib/actions/locker.ts.
     */
    name: "Locker",
    initials: "LK",
    description:
      "Every licence, policy, contract and subscription with its end date and owner, and the vault of company passwords and keys.",
    href: "/locker",
    tone: "neutral",
    built: true,
  },
  {
    id: "meetings",
    /*
     * Meeting notes, transcripts and files — pasted, uploaded or linked — read
     * by AI (Anthropic or OpenAI, Admin Console → Integrations) into the title,
     * the time, who was there, a summary, the decisions and the action items.
     * What somebody was asked to do becomes a SUGGESTED task, never a task: it
     * waits in Tasks › Suggested until an admin adds, edits or dismisses it,
     * and the task keeps the meeting and the line it came from.
     * Rules in lib/meetings/rules.ts; reads in lib/meetings/service.ts.
     */
    name: "Meetings",
    initials: "MT",
    description:
      "Paste or upload any meeting's notes — AI writes the summary, the decisions and the action items, and suggests the tasks for an admin to add.",
    href: "/meetings",
    tone: "neutral",
    built: true,
  },
  {
    id: "connector",
    /*
     * MahekOne inside Claude or ChatGPT. The assistant connects to /api/mcp,
     * the person signs in and agrees on /oauth/consent, and from then on every
     * tool runs as them — their grants, their book, their level per app. The
     * grant is the owner's decision per person; `mcp.enabled` and
     * `mcp.writesEnabled` switch it for everybody. src/lib/mcp/.
     */
    name: "AI connector",
    initials: "AI",
    description:
      "Connect Claude or ChatGPT to this account, to ask about and update MahekOne from the assistant. There is no web screen for it.",
    href: "/connector",
    tone: "neutral",
    built: true,
    assistantOnly: true,
  },
];

/** False for an app with no browser screen — the handset's `field` and the AI connector. */
export function hasWebScreen(a: Pick<AppDefinition, "mobileOnly" | "assistantOnly">): boolean {
  return !a.mobileOnly && !a.assistantOnly;
}

export function getApp(id: string): AppDefinition | undefined {
  return APPS.find((a) => a.id === id);
}

/**
 * The held apps that belong in a WEB list — the launcher grid, the header
 * switcher, the "not on your account" strip. One function rather than each
 * of those filtering `APPS` by hand, because that is exactly how a mobile-only
 * app like `field` ends up drawn as a browser tile in one of them and not the
 * others: the exclusion has to live in one place to be certain it is everywhere.
 */
export function webApps(ids: readonly AppId[]): AppDefinition[] {
  return APPS.filter((a) => ids.includes(a.id) && hasWebScreen(a) && !a.retiredInto);
}

/** "MAHEK CRM" for the CRM, "MAHEK OM" and so on for the rest. */
export function wordmark(app: AppDefinition): string {
  return `MAHEK ${app.id === "crm" ? "CRM" : app.initials}`;
}

/**
 * Apps a hire is NEVER given by Hire's provisioning, whatever a blueprint
 * says: the platform's own console, the owner's desk and Hire itself. They
 * are a platform administrator's to grant, on the Admin Console. The
 * blueprint editor hides them and `provision` refuses them on the server —
 * a blueprint is data, and a hidden checkbox is not a rule.
 */
export const NEVER_PROVISIONED: readonly AppId[] = ["admin", "founder", "hire"];

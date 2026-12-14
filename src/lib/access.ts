import "server-only";
import { cache } from "react";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  appAccess,
  appModuleAccess,
  attendance,
  erpDesignations,
  erpUserDesignations,
  hireUserRoles,
  type User,
} from "@/db/schema";
import { levelLabel } from "./hat-labels";
import { ROLE_LABEL, type HireRole } from "./hire/roles";
import { APPS, hasWebScreen, webApps, type AppDefinition, type AppId } from "./apps";
import {
  WHATSAPP_MODULES,
  getModule,
  moduleAllowed,
  modulesForApp,
  writeModuleOf,
  type AppModule,
} from "./modules";
// The business day, not the calendar day — a 4am sign-in belongs to the shift
// that started yesterday, and the boundary is configurable.
import { today } from "./recompute";
import { pendingOrderCount } from "./services/order-approval-service";
import { crmBadgeCounts } from "./queries";
import { pendingReceiptCount } from "./services/receipt-service";
import { pendingCreditNoteCount } from "./services/credit-note-service";
import { activeEmployeeCount } from "./services/employee-service";
import { pendingApprovalCount, unplannedCount } from "./services/sales-service";
import { unassignedEnquiryCount } from "./services/enquiry-counts";
import { addDays } from "./business-date";

/* ---------------------------------------------------------------------------
 * Who can open what, and what is waiting for them inside it.
 * ------------------------------------------------------------------------- */

export const listUserApps = cache(async function listUserApps(
  userId: string,
): Promise<AppId[]> {
  const rows = await db
    .select({ app: appAccess.app })
    .from(appAccess)
    .where(eq(appAccess.userId, userId));

  const granted = new Set(rows.map((r) => r.app));
  // Keep the registry's order so the launcher grid is stable between users.
  return APPS.filter((a) => granted.has(a.id)).map((a) => a.id);
});

/**
 * The modules of one app this person may open, in the app's own order.
 *
 * No module rows means every module — the rule is stated once, in
 * `moduleAllowed`, and read here so a grant made from a terminal or from the
 * provisioning endpoint, neither of which knows modules exist, opens the app
 * whole rather than opening it empty.
 *
 * Cached per request: the layout asks for the sidebar, the guard asks again
 * for the route, and both are one round trip to a database in another
 * continent.
 */
export const listUserModules = cache(async function listUserModules(
  userId: string,
  app: AppId,
): Promise<AppModule[]> {
  const rows = await db
    .select({ module: appModuleAccess.module })
    .from(appModuleAccess)
    .where(and(eq(appModuleAccess.userId, userId), eq(appModuleAccess.app, app)));

  const granted = rows.map((r) => r.module);

  /* The level held IN THIS APP, and nothing else — admin of an app is let past
     THAT app's off-by-default screens, ticked or not (never an explicit-only
     seat; see `moduleAllowed`). A grant with no level is an associate's, the same rule
     `levelInApp` reads; no grant means no level at all. */
  const [hat] = await db
    .select({ grant: appAccess.role })
    .from(appAccess)
    .where(and(eq(appAccess.userId, userId), eq(appAccess.app, app)))
    .limit(1);
  const administrator = hat !== undefined && hat.grant === "admin";

  return modulesForApp(app).filter((m) => moduleAllowed(m.key, granted, app, administrator));
});

/**
 * The guard every app screen runs.
 *
 * It answers with a redirect rather than a message: somebody who was never
 * given Monthly Targets has no use for a page explaining that, and a bookmark
 * or a stale link is the ordinary way to arrive here. They land on the first
 * module they DO hold — or on the launcher, which says plainly when they hold
 * nothing.
 *
 * Checked on the server, on the route, not by hiding the sidebar link. A link
 * that is not drawn is a statement to the browser, and the browser is not where
 * authority lives.
 */
export async function requireModule(userId: string, key: string): Promise<void> {
  const mod = getModule(key);
  if (!mod) throw new Error(`Not a module: ${key}`);

  const allowed = await listUserModules(userId, mod.app);
  if (allowed.some((m) => m.key === key)) return;

  // Imported lazily, the same way `requireUser` does it: next/navigation pulls
  // in the client React runtime, which the integration tests cannot load
  // outside a request.
  const { redirect } = await import("next/navigation");
  // A write companion (a right such as publishing) is not a destination: sending
  // somebody to it would send them to the screen it narrows, which they may not
  // hold either — a redirect loop for an account holding only the companion.
  redirect(allowed.find((m) => !m.writeOf)?.href ?? "/apps");
}

/**
 * MAY THIS PERSON OPEN THIS MODULE — GRANT INCLUDED. For routes, which have no
 * layout above them to have asked the first half.
 *
 * `listUserModules` answers about MODULES and deliberately knows nothing about
 * whether the app was granted at all: "no module rows means every module" is
 * what makes a grant from a terminal open an app whole rather than open it
 * empty, and it means that function answers with the full module list for
 * somebody who holds none of the app. That is correct where it is called — a
 * layout has already run `listUserApps` and redirected — and it is a LEAK
 * anywhere else.
 *
 * Anywhere else was three API routes under `/api/sales`, each of which checked
 * the modules, each of whose own comments said the grant was asked first, and
 * none of which asked it. A telecaller holding only the CRM could read the
 * shops around the team and any salesman's full trail by URL, because
 * `managerScope` behind them is vacuous for anybody with no `region` row and
 * answers "national". It failed OPEN, which is this codebase's named dangerous
 * direction, and it failed open silently: every screen worked.
 *
 * So the two halves are asked together, in one function, once — the same
 * reasoning `feedback-access.ts` gives for its own pair. A route that wants a
 * module asks this; nothing else has to remember the order.
 */
export async function canOpenModule(userId: string, key: string): Promise<boolean> {
  const mod = getModule(key);
  if (!mod) return false;
  /* THE GRANT FIRST. A module is a narrowing of an app, and a narrowing of an
     app nobody holds is not a permission. */
  if (!(await canOpen(userId, mod.app))) return false;
  return (await listUserModules(userId, mod.app)).some((m) => m.key === key);
}

/**
 * HOW FAR INTO WHATSAPP THIS PERSON MAY GO, across every app that draws it.
 *
 * `read` opens the chats and nothing else; `write` adds replying, sending,
 * runs, templates and groups. It is the UNION over apps, like every other
 * thing somebody may DO — read-only in Accounts beside the whole of it in the
 * CRM is somebody who can reply, from either screen, because a server action
 * does not know which screen it was pressed on any better than that.
 *
 * `none` is somebody who holds the screen nowhere. That is NOT the same as
 * read-only and the actions treat it differently: the payment panel and the
 * command centre send reminders without the WhatsApp screen and always have,
 * so only somebody NARROWED to read is refused there — never somebody who was
 * simply never given the chats.
 */
export async function whatsappLevel(userId: string): Promise<"none" | "read" | "write"> {
  let read = false;
  for (const key of WHATSAPP_MODULES) {
    if (!(await canOpenModule(userId, key))) continue;
    read = true;
    const write = writeModuleOf(key);
    if (write && (await canOpenModule(userId, write.key))) return "write";
  }
  return read ? "read" : "none";
}

/**
 * THE APP'S OWN GATE, ASKED AGAIN BY A PAGE — before the page asks anything
 * that throws.
 *
 * Next renders a page beside its layouts, not after them, so the layout's
 * redirect for somebody without the app does not stop the page underneath
 * running. A page whose first act is a capability or service check that THROWS
 * then printed a stack trace for every refused visit, while the visitor was
 * correctly sent to the launcher by the layout anyway — hundreds of them, in
 * front of the errors that mean something. Asking the grant here, with the
 * layout's own answer (`/apps`), ends the render the same way the layout does.
 * It only ever refuses more: everything the page checks after it still runs.
 */
export async function requireAppForPage(userId: string, app: AppId): Promise<void> {
  if ((await listUserApps(userId)).includes(app)) return;
  const { redirect } = await import("next/navigation");
  redirect("/apps");
}

export async function canOpen(userId: string, app: AppId): Promise<boolean> {
  const rows = await db
    .select({ id: appAccess.id })
    .from(appAccess)
    .where(and(eq(appAccess.userId, userId), eq(appAccess.app, app)))
    .limit(1);
  return rows.length > 0;
}

export type LauncherApp = AppDefinition & {
  /** How many things are waiting — drives the red pill on the card. */
  count: number;
  /** One sentence about the state of that app for this person. */
  status: string;
};

/**
 * The counts on the launcher cards are the same numbers the apps themselves
 * show, so opening an app never contradicts the tile you clicked.
 */
export async function launcherApps(user: User): Promise<LauncherApp[]> {
  const ids = await listUserApps(user.id);

  const out: LauncherApp[] = [];

  for (const app of webApps(ids)) {
    /*
     * Accounts hold three queues, not one. The tile counted orders alone,
     * which was honest about its own sentence and silently wrong about the
     * app: money nobody has confirmed and credit notes nobody has decided
     * both leave somebody waiting, and neither reached the launcher.
     *
     * The badge is the total, and the sentence names what that total is made
     * of — so the number and the words still describe the same thing, which is
     * the rule the single-queue version was keeping.
     */
    if (app.id === "accounts") {
      const [orders, payments, credits] = await Promise.all([
        pendingOrderCount(),
        pendingReceiptCount(),
        pendingCreditNoteCount(),
      ]);
      const waiting = orders + payments + credits;

      const parts: string[] = [];
      if (orders) parts.push(`${orders} order${orders === 1 ? "" : "s"} to approve`);
      if (payments) {
        parts.push(`${payments} payment${payments === 1 ? "" : "s"} to confirm`);
      }
      if (credits) {
        parts.push(`${credits} credit note${credits === 1 ? "" : "s"}`);
      }

      out.push({
        ...app,
        count: waiting,
        status: parts.length ? parts.join(" · ") : "Nothing waiting",
      });
      continue;
    }

    /*
     * The Sales Dashboard holds two kinds of waiting and they are not the same
     * urgency, so the badge counts only one of them.
     *
     * An approval is somebody standing in a shop unable to move; a day nobody
     * has planned is a route that will simply be improvised. Both are said in
     * the sentence, and only the first drives the red pill — a badge that
     * counted unplanned days would sit permanently at the size of the team,
     * which is how a badge stops meaning anything.
     */
    if (app.id === "sales") {
      const day = await today();
      const [approvals, unplanned] = await Promise.all([
        pendingApprovalCount(),
        unplannedCount(addDays(day, 1)),
      ]);

      const parts: string[] = [];
      if (approvals) {
        parts.push(`${approvals} approval${approvals === 1 ? "" : "s"} waiting`);
      }
      if (unplanned) {
        parts.push(
          `${unplanned} ${unplanned === 1 ? "salesman has" : "salesmen have"} no route tomorrow`,
        );
      }

      out.push({
        ...app,
        count: approvals,
        status: parts.length ? parts.join(" · ") : "Nothing waiting",
      });
      continue;
    }

    // HRMS is a worklist now as well as the employee master: the badge counts
    // what this person has to act on — the same counts its own sidebar draws —
    // and the headcount stays in the sentence, where it is not read as a task.
    if (app.id === "hrms") {
      const [{ hrmsContext }, { hrmsNavCounts }] = await Promise.all([import("./hrms/access"), import("./hrms/counts")]);
      const [headcount, counts] = await Promise.all([activeEmployeeCount(), hrmsContext().then(hrmsNavCounts)]);
      const parts = [
        counts.pendingOut ? `${counts.pendingOut} check-out${counts.pendingOut === 1 ? "" : "s"} to close` : "",
        counts.approvals ? `${counts.approvals} leave request${counts.approvals === 1 ? "" : "s"}` : "",
        counts.help ? `${counts.help} help request${counts.help === 1 ? "" : "s"}` : "",
        counts.grievances ? `${counts.grievances} grievance${counts.grievances === 1 ? "" : "s"}` : "",
      ].filter(Boolean);
      out.push({
        ...app,
        count: (counts.pendingOut ?? 0) + (counts.approvals ?? 0) + (counts.help ?? 0) + (counts.grievances ?? 0),
        status: parts.length
          ? parts.join(" · ")
          : headcount
            ? `${headcount} active employee${headcount === 1 ? "" : "s"}`
            : "No employees imported yet",
      });
      continue;
    }

    // A pure rollup, like HRMS — nothing is decided here, so the
    // badge stays at zero and the sentence says what the screen is rather
    // than pretending to a queue.
    if (app.id === "founder") {
      out.push({ ...app, count: 0, status: "Company performance, one screen" });
      continue;
    }

    // Meetings: the badge counts the suggested tasks waiting for THIS person
    // to decide — the same number its sidebar puts on "Suggested tasks".
    if (app.id === "meetings") {
      const { suggestionCounts, viewerFor } = await import("./meetings/service");
      const { pending } = await suggestionCounts(await viewerFor(user));
      out.push({
        ...app,
        count: pending,
        status: pending ? `${pending} suggested task${pending === 1 ? "" : "s"} to review` : "Paste or upload a meeting; AI suggests the tasks",
      });
      continue;
    }

    // A worklist like the CRM's, so the badge counts the same thing the
    // app's own Overview page leads with: enquiries nobody has picked up yet.
    if (app.id === "enquiries") {
      const unassigned = await unassignedEnquiryCount(app.id);
      out.push({
        ...app,
        count: unassigned,
        status: unassigned
          ? `${unassigned} enquir${unassigned === 1 ? "y" : "ies"} unassigned`
          : "Nothing waiting",
      });
      continue;
    }

    /*
     * The Website tile counts what is waiting on THIS person, which is two
     * different things for two different people: a reviewer has requests to
     * decide, and an employee has approved changes to publish and requests that
     * came back to them. Somebody who is both sees both. The badge is the sum of
     * exactly the parts the sentence names — never a number the words do not
     * describe — and says "Nothing waiting" when the sum is nothing.
     *
     * Imported on demand: the workflow's queries import this file for the module
     * rules, so a static import here would be a cycle.
     */
    if (app.id === "website") {
      const [{ launcherCounts }, { holdsReview }] = await Promise.all([import("./website-cms/review-queries"), import("./website-cms/access")]);
      const counts = await launcherCounts(user.id, await holdsReview(user.id));
      const parts: string[] = [];
      if (counts.waiting) parts.push(`${counts.waiting} change${counts.waiting === 1 ? "" : "s"} to review`);
      if (counts.toPublish) parts.push(`${counts.toPublish} approved — ready to publish`);
      if (counts.returned) parts.push(`${counts.returned} sent back to you`);
      out.push({
        ...app,
        count: counts.waiting + counts.toPublish + counts.returned,
        status: parts.length ? parts.join(" · ") : "Nothing waiting",
      });
      continue;
    }

    /* Tasks: what is due now and what colleagues are offering. The badge is the
       sum of exactly the parts the sentence names. */
    if (app.id === "tasks") {
      const [{ taskCounts }, { today }] = await Promise.all([import("./tasks/service"), import("./recompute")]);
      const c = await taskCounts(user.id, await today());
      const parts: string[] = [];
      if (c.late) parts.push(`${c.late} late`);
      if (c.dueNow - c.late) parts.push(`${c.dueNow - c.late} due today`);
      if (c.offered) parts.push(`${c.offered} offered to you`);
      out.push({ ...app, count: c.dueNow + c.offered, status: parts.length ? parts.join(" · ") : "Nothing due today" });
      continue;
    }

    /* Studio: what is coming up that is worth a poster. The badge counts the
       unread reminders, which are exactly the things the sentence names. */
    if (app.id === "studio") {
      try {
        const [{ dueFor }, { istDateKey }] = await Promise.all([import("./studio/service"), import("./studio/date")]);
        const due = await dueFor(user.id, istDateKey(new Date()));
        const unread = due.filter((r) => r.unread).length;
        const next = due.find((r) => r.kind === "festival" && r.hasDesign);
        const when = next ? (next.daysUntil === 0 ? "today" : next.daysUntil === 1 ? "tomorrow" : `in ${next.daysUntil} days`) : null;
        out.push({ ...app, count: unread, status: next ? `${next.title} ${when}` : due.length ? `${due.length} coming up` : "Nothing coming up this week" });
      } catch {
        out.push({ ...app, count: 0, status: "Posters for your leads and customers" });
      }
      continue;
    }

    if (app.id !== "crm") {
      out.push({
        ...app,
        count: 0,
        status: app.built ? "Nothing waiting" : "Not built yet",
      });
      continue;
    }

    // The queue is computed on request, so the launcher counts the durable
    // things waiting rather than rebuilding a whole queue for a tile.
    //
    // From `crmBadgeCounts`, which is also what the CRM's own sidebar reads.
    // These were two separate pairs of queries, and they disagreed: this one
    // widened to the team for any manager, while the sidebar honoured the
    // My book / Team switch. A manager on My book therefore saw one number on
    // the tile and a smaller one inside the app it opened.
    const { dueReminders, openComplaints } = await crmBadgeCounts();

    // The badge counts the same thing the sentence describes.
    const [count, status] = dueReminders
      ? ([
          dueReminders,
          `${dueReminders} reminder${dueReminders === 1 ? "" : "s"} due`,
        ] as const)
      : openComplaints
        ? ([
            openComplaints,
            `${openComplaints} complaint${openComplaints === 1 ? "" : "s"} open`,
          ] as const)
        : ([0, "Nothing waiting"] as const);

    out.push({ ...app, count, status });
  }

  return out;
}

/**
 * WHAT EACH APP CALLS THIS PERSON, for the launcher's role badges.
 *
 * The level on the grant (Associate, Manager, Admin), except where an app
 * names the job itself: Hire's role row and the ERP's designation. Those are
 * set beside the grant on the Access screen and are the words the person sees
 * inside that app, so the launcher says the same thing.
 */
export async function launcherRoles(userId: string): Promise<Partial<Record<AppId, string>>> {
  const [grants, hire, erp] = await Promise.all([
    db.select({ app: appAccess.app, role: appAccess.role }).from(appAccess).where(eq(appAccess.userId, userId)),
    db.select({ role: hireUserRoles.role }).from(hireUserRoles).where(eq(hireUserRoles.userId, userId)).limit(1),
    db
      .select({ name: erpDesignations.name })
      .from(erpUserDesignations)
      .innerJoin(erpDesignations, eq(erpDesignations.id, erpUserDesignations.designationId))
      .where(eq(erpUserDesignations.userId, userId))
      .limit(1),
  ]);
  const out: Partial<Record<AppId, string>> = {};
  for (const g of grants) out[g.app as AppId] = levelLabel(g.role ?? "associate");
  if (out.hire && hire[0]) out.hire = ROLE_LABEL[hire[0].role as HireRole] ?? out.hire;
  if (out.erp && erp[0]) out.erp = erp[0].name;
  return out;
}

export function lockedApps(ids: AppId[]): AppDefinition[] {
  return APPS.filter((a) => !ids.includes(a.id) && hasWebScreen(a) && !a.retiredInto);
}

/* ------------------------------------------------------- the sign-in log */

/**
 * When somebody opened MahekOne, and when they last closed it. Despite the
 * table's name this is NOT attendance, and no screen may present it as such.
 *
 * A sign-in says a person opened the app, not that they were at work — from
 * home, on a phone, at 2am, or not at all if they left a session open from
 * yesterday. Sign-out is worse: most people close the tab, so `signedOutAt`
 * stays null and the day never closes. Hours cannot be derived from either.
 *
 * Attendance is a check-in system with its own screens, and it is not built
 * yet. This log is a useful signal for it — and for "has this account ever
 * been used" in the console — but it is not the record.
 *
 * A second sign-in on the same day reopens the same row rather than starting
 * a new one, so a lunch break does not read as two sessions.
 */
export async function recordSignIn(userId: string, id: string) {
  await db
    .insert(attendance)
    .values({ id, userId, day: await today(), signedInAt: new Date() })
    .onConflictDoUpdate({
      target: [attendance.userId, attendance.day],
      set: { signedOutAt: null },
    });
}

export async function recordSignOut(userId: string) {
  await db
    .update(attendance)
    .set({ signedOutAt: new Date() })
    .where(and(eq(attendance.userId, userId), eq(attendance.day, await today())));
}

export async function todaysAttendance(userId: string) {
  const rows = await db
    .select()
    .from(attendance)
    .where(and(eq(attendance.userId, userId), eq(attendance.day, await today())))
    .limit(1);
  return rows[0] ?? null;
}

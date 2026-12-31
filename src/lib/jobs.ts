import "server-only";
import { geocodeCustomers } from "./services/geocode-job-service";
import { randomUUID } from "node:crypto";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { mbosHourly, mbosNightly } from "@/lib/mbos-jobs";
import {
  calls,
  complaints,
  jobRuns,
  queueSnapshots,
  reminders,
  users,
} from "@/db/schema";
import { CRM_EVENT, callTimelineSummary, writeTimelineEvents } from "./timeline";
import { getConfig } from "./config/store";
import { money } from "./format";
import {
  copyForwardSalesTargets,
  recomputeAllBuyingCycles,
  recomputeAllFollowUpStates,
  recomputeAllOutstanding,
  recomputeBillStatuses,
  recomputeInactivity,
  recomputeSalesManagers,
  recomputeSlowPayers,
  seedMonthlyTargets,
  today,
} from "./recompute";
import { backfillReplyMedia, sweepUnconfirmed } from "./services/whatsapp-service";
import { sweepOrphans } from "./services/attachment-service";
import { autoGenerateEodReports } from "./services/eod-service";
import {
  addDays,
  addMonths,
  isWorkingDay,
  nextWorkingDay,
  type BusinessDate,
} from "./business-date";
import { recomputeSalesPerformance } from "./services/performance-service";
import { snapshotCustomerHealth } from "./services/owner-dashboard-service";
import { buildQueue } from "./engines/queue";
import { queueCandidatesFor } from "./services/queue-service";
import {
  orderSheetId,
  orderTabTitle,
  paymentTabTitle,
  syncOrderSheet,
  syncPaymentSheet,
  type SyncMode,
} from "./services/sheet-sync-service";
import { syncPartySheet } from "./services/party-sync-service";
import { syncTakenOrderSheet } from "./services/taken-order-sync-service";
import { projectSheet, revertSheetSettledBills } from "./services/sheet-projection-service";
import { trashLeadTwins, type LeadTwin } from "./services/lead-twin-service";
import { projectParties } from "./services/party-projection-service";
import { retiredReason, sheetSwitches } from "./engines/sheet-retirement";
import { provisionBackOffice } from "./services/team-service";
import {
  employeeSheetId,
  syncEmployeeSheet,
} from "./services/employee-sync-service";
import {
  fieldActivitySheetId,
  FIELD_ACTIVITY_TAB,
  rematchFieldActivityCustomers,
  rematchFieldActivitySalesmen,
  reparseFieldActivityDates,
  syncFieldActivitySheet,
} from "./services/field-activity-sync-service";
import { projectFieldActivityTimeline } from "./services/field-activity-projection-service";

import {
  lookupPlaces,
  proposePlaces,
  resolvePlaces,
} from "./services/place-service";
import {
  ensureTerritoryPlaces,
  importPlaceTree,
  refreshPlaceCounts,
  resolveTypedPlaces,
} from "./services/place-tree-service";
import { syncCustomerMasterSheet } from "./services/customer-master-sync-service";
import { projectCustomerMaster } from "./services/customer-master-projection-service";
import { notifyEvent } from "./notify-event";
import { NO_MANAGER, platformAdminIds, salesManagersOf } from "./services/notification-recipients";
import { markMissedRoutineTasks, writeRoutineTasks } from "./tasks/routine-service";
import { syncAutomations } from "./tasks/automation-service";
import { syncCovers } from "./tasks/cover-service";
/* ---------------------------------------------------------------------------
 * §7 Scheduled work.
 *
 * Every task is idempotent and safe to re-run, logs start, end and records
 * affected, and can be triggered by hand — all three are needed during
 * rollout and migration tuning.
 * ------------------------------------------------------------------------- */

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

export type JobName =
  | "nightly"
  /** TallyPrime's ledgers and vouchers, read-only, over Tailscale — every half hour from the cycle. */
  | "tally-sync"
  | "hourly"
  | "task-routines"
  | "task-covers"
  | "task-automations"
  | "day-boundary"
  | "recompute-cycles"
  | "recompute-sales-managers"
  | "align-person-names"
  | "ensure-employee-accounts"
  | "self-raised-verifier-seats"
  | "recompute-inactivity"
  | "recompute-followups"
  | "recompute-slow-payers"
  | "snapshot-queue"
  | "build-queues"
  | "link-delivery-parties"
  /** This month's expense figures, frozen for the owner's trend. */
  | "expense-month-snapshot"
  | "seed-targets"
  | "copy-forward-sales-targets"
  | "recompute-performance"
  | "snapshot-customer-health"
  | "sweep-unconfirmed"
  | "whatsapp-automation"
  | "whatsapp-receipts"
  | "escalate-complaint-sla"
  | "auto-eod"
  /** Tell anybody still punched in at the end of the day. Half-hourly. */
  | "punch-out-reminders"
  /** The monthly Top customers report — the 1st at 10:00 IST, and caught up hourly. */
  | "top-customers-report"
  | "roll-reminders"
  | "sweep-orphan-attachments"
  | "sheet-append"
  | "sheet-reconcile"
  | "sheet-reparse"
  | "hrms-sync"
  | "hrms-reparse"
  | "field-activity-append"
  | "field-activity-sync"
  | "field-activity-project"
  | "field-activity-rematch"
  | "field-activity-reparse"
  | "field-activity-shops"
  | "customer-master-sync"
  | "customer-master-project"
  /** Address to a coordinate, for the shops nobody has stood in. */
  | "geocode-customers"
  /** A coordinate to the tree it sits in — spends the API, stores the answer. */
  | "resolve-places-lookup"
  /** Build the master and point every shop at its leaf, from what is stored. */
  | "resolve-places"
  /** The team's reviewed state › district › city › area file, onto every customer. */
  | "place-tree-import"
  /** Shops the review never saw, placed from their sheet text — runs nightly. */
  | "resolve-typed-places"
  /** Every allocated town and district given its node in the tree, then the typed pass. `--dry-run` first; idempotent. */
  | "territory-places-backfill"
  | "sheet-payments"
  | "taken-order-sync"
  | "taken-order-reparse"
  /** The ERP customer profile from the Sales Party sheet — fills blanks only. */
  | "erp-seed-profiles"
  /** SFG lots left under `erp.production.sfgResidueLitres` written off to Item Lost Record — what fillings left before a filling did it itself. `--dry-run` first; idempotent, audited. */
  | "sfg-residue-writeoff"
  /** Our own company ("Mahek Marketing India") cleared from parties' company names, where the seed copied it from the Sales Party sheet. `--dry-run` first; idempotent, audited. */
  | "erp-own-company-names"
  /** The Mahek Plus "My Products" tab's Can Use and boxes onto ERP packing. `--dry-run` to look first. */
  | "erp-packing-import"
  | "erp-alerts"
  /** Website review: approvals whose seven days have passed become `expired`, freeing their items. Idempotent. */
  | "website-review-expiry"
  /** Expense approvals still waiting past `expenses.approvalReminderHours`: whoever can approve is reminded, again each interval. Hourly. */
  | "expense-approval-reminders"
  /** AI reads the Tally payments nothing explains yet, and conflicts that waited too long go to the founders. Hourly, and after each read of Tally. */
  | "expense-ai"
  /** Accounts told once a month about each regular bill that is late or higher than usual. Hourly. */
  | "regular-bills"
  /** Phones still holding unsent records: a silent push to wake the quiet ones, and the salesman and his manager told past the alert hours. Half-hourly, from the cycle. */
  | "mbos-outbox-watch"
  | "accounts-sla"
  /** Feedback sent to GitHub: the pull request that fixed it, and whether it is in the serving build. Closes what is live. Hourly. */
  | "feedback-fixes"
  /** Recorded errors: GitHub checked for every open fix, and every problem still moving advanced. Hourly. */
  | "error-fixes"
  /** A price list whose successor has taken over, filed as superseded. Hourly and nightly. */
  | "price-lists-supersede"
  /** The Locker's renewal reminders: today's ladder rungs and card-expiry alerts, one digest per person. Nightly. */
  | "locker-reminders"
  /** Bank statement PDFs past `bankStatements.pdfRetentionDays` are deleted; the lines read from them stay. */
  | "bank-statement-pdfs"
  | "ai-assistant-watch"
  | "price-list-stale-reads"
  /** Price Desk · Today: the morning check over every live book, written for today. Nightly; idempotent. */
  | "price-books-morning"
  /** Special prices (overrides) applied to each shop's agreed list on the days they start and end, and reminders before they end. Hourly and nightly. */
  | "price-overrides-sync"
  /** HRMS: this month's paid-leave credit for every active employee — idempotent. */
  | "hrms-leave-credit"
  | "erp-digest"
  /** The stock-read cache's stamp table, kept short: ticks older than two days go. */
  | "erp-ledger-ticks"
  /** Server errors past `errors.retentionDays`, removed — Admin Console → Server errors keeps the rest. */
  | "server-errors-prune"
  | "erp-inbox"
  /** Dispatch-verified lines on no consignment, handed to Logistics — idempotent, runs hourly. */
  | "erp-dispatch-transports"
  /** Customer order tracking caught up with every order being worked — links and steps; hourly, the net under the writes. */
  | "order-tracking-sync"
  /** Deploy day: a link and steps for every confirmed ERP order already in flight, quietly — nobody is messaged. */
  | "order-tracking-backfill"
  /** Inventory Accuracy Control: today's cycle counts, by ABC class — idempotent, runs hourly. */
  | "erp-cycle-counts"
  /** Who the Call Log holds back for an open order — the sheet's Taken Order tab, or the ERP's lines once it takes the orders. Hourly. */
  | "recompute-order-holds"
  /** Raw-material re-order levels planned from history (1.5 weeks of stock), with the AI review. Once a day; `--dry-run` to look first. */
  | "erp-levels-plan"
  /**
   * The ERP's orders into MahekOne's order book, all of them, and the Call
   * Log's hold rebuilt from the ERP's open lines. The step to run the day
   * `erp.orders.live` is turned on; it writes nothing while it is off.
   */
  | "erp-book-sync"
  | "party-sync"
  | "project-sheet"
  | "revert-sheet-paid"
  /** The old order sheet's "Lotcode Costing" onto ERP lines that left before lots were allocated. `--dry-run` first; idempotent. */
  | "sheet-lot-costing"
  /** The order sheet's "Extra Expenses" (paid freight) onto ERP lines that have none, so they leave Bill to enter. `--dry-run` first; fills blanks only. */
  | "sheet-extra-expenses"
  /** Leads sharing a live customer's name, to the Lead Trash. `--dry-run` first. */
  | "trash-lead-twins"
  /** One shop, one identity: finishes half-saved conversions, lists what a person must decide. Nightly; `--dry-run` writes nothing. */
  | "identity-check"
  /** Person ids (0353) filled from the names stored beside them, through the person directory. `--dry-run` first; never guesses, idempotent. */
  /** Seals Aadhaar, PAN and account numbers already stored in plain text (columns and the sheet `raw`). `--dry-run` first; idempotent. */
  | "hrms-seal-ids"
  | "person-ids-backfill"
  /** Files stored in the database, copied to the attachments bucket and read back; with `clear`, the database copies proven to be there are deleted. */
  | "attachments-to-bucket"
  /** Every active, linked account that lacks HRMS gets it as an associate, with an audit row each. `--dry-run` first; idempotent. */
  | "hrms-for-everyone"
  /** Every grant as position and screen ticks (the screen model). Refuses any grant that would lose a power. `--dry-run` first; idempotent. */
  | "access-screens-backfill"
  | "provision-team"
  | "backfill-timeline"
  /** Find the photographs and PDFs customers sent before the webhook kept them. */
  | "wa-reply-media"
  | "mbos-nightly"
  | "mbos-hourly"
  /** Handset records the server itself failed to save, tried again — hourly. */
  | "mbos-held-retry"
  /** Relearn the office's shorthand from logged calls, for the call assistant. */
  | "call-intel-train"
  /** Run the call assistant over logged calls and report how often it agrees. */
  | "call-intel-eval";

export type JobResult = { job: JobName; recordsAffected: number; detail: string };

/** See `account-identity-service.ts`. The count is what was written. */
async function identityCheckStep(dryRun?: boolean) {
  const { checkAccountIdentity, identityReportText } = await import("./services/account-identity-service");
  const r = await checkAccountIdentity({ dryRun });
  return { recordsAffected: r.repaired, detail: identityReportText(r) };
}

async function errorFixesStep() {
  const { syncErrorFixes } = await import("./services/error-autofix-service");
  const r = await syncErrorFixes();
  return {
    recordsAffected: r.advanced + r.live,
    detail: `${r.checked} with GitHub checked, ${r.prsOpened} new fixes in review, ${r.live} went live, ${r.advanced} moved on${r.errors ? `, ${r.errors} GitHub errors` : ""}`,
  };
}

async function feedbackFixesStep() {
  const { syncFeedbackFixes } = await import("./services/feedback-fix-service");
  const r = await syncFeedbackFixes();
  return {
    recordsAffected: r.closed,
    detail: `${r.asked ? `${r.asked} sent to Claude, ` : ""}${r.checked} with GitHub checked, ${r.merged} merged, ${r.closed} closed as live${r.errors ? `, ${r.errors} GitHub errors` : ""}`,
  };
}

async function run(
  job: JobName,
  fn: () => Promise<{ recordsAffected: number; detail: string }>,
  triggeredById?: string,
): Promise<JobResult> {
  const runId = id("job");
  await db.insert(jobRuns).values({
    id: runId,
    job,
    startedAt: new Date(),
    triggeredById: triggeredById ?? null,
  });

  try {
    const { recordsAffected, detail } = await fn();
    await db
      .update(jobRuns)
      .set({ finishedAt: new Date(), recordsAffected, ok: true, detail })
      .where(eq(jobRuns.id, runId));
    return { job, recordsAffected, detail };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    await db
      .update(jobRuns)
      .set({ finishedAt: new Date(), ok: false, detail })
      .where(eq(jobRuns.id, runId));
    throw error;
  }
}

/**
 * Routine tasks past their due time closed as missed, then today's task from
 * every routine that falls due today. Idempotent — each task
 * names its routine and its day, and the pair is unique — so it rides both the
 * hourly and the nightly, and the Tasks app asks again for whoever opens it.
 */
async function taskRoutinesStep(): Promise<{ recordsAffected: number; detail: string }> {
  const missed = await markMissedRoutineTasks();
  const n = await writeRoutineTasks(await today());
  return { recordsAffected: n + missed, detail: `${n} routine tasks written, ${missed} missed` };
}

/**
 * Covers started and ended by their dates, leave-linked ones kept in step with
 * their leave, and the manager told once when a covered task goes late. Runs
 * BEFORE the routines, so a covered day's routine task is written straight to
 * whoever covers it.
 */
async function taskCoversStep(): Promise<{ recordsAffected: number; detail: string }> {
  const r = await syncCovers(await today());
  return { recordsAffected: r.started + r.ended + r.followed, detail: `${r.started} started, ${r.ended} ended, ${r.followed} followed their leave, ${r.lateTold} late told` };
}

/** Automatic tasks: raised from each app's records, closed when the record is done with. */
async function taskAutomationsStep(): Promise<{ recordsAffected: number; detail: string }> {
  const r = await syncAutomations();
  const n = r.reduce((a, x) => a + x.raised + x.closed, 0);
  const failed = r.filter((x) => x.error).map((x) => x.rule);
  return { recordsAffected: n, detail: `${r.reduce((a, x) => a + x.raised, 0)} raised, ${r.reduce((a, x) => a + x.closed, 0)} closed${failed.length ? `; failed: ${failed.join(", ")}` : ""}` };
}

/** Locker renewal reminders — see lib/locker/reminders.ts. */
async function lockerRemindersStep(): Promise<{ recordsAffected: number; detail: string }> {
  const { runLockerReminders } = await import("./locker/reminders");
  const r = await runLockerReminders();
  return { recordsAffected: r.sent, detail: `${r.rungs} reminder rungs and ${r.cardAlerts} card alerts to ${r.people} people` };
}

/* ---------------------------------------------------------------- nightly */

export async function runNightly(triggeredById?: string): Promise<JobResult[]> {
  const day = await today();
  const results: JobResult[] = [];

  /* The field app's nightly tidy-up rides the same schedule as the CRM's.
     One cron, one place to look when something did not run. */
  results.push(await run("mbos-nightly", mbosNightly, triggeredById));
  /* Routine tasks first, so they are there for the first shift — and guarded,
     because `run` rethrows and a step put first must never stop the rest. */
  try {
    results.push(await run("task-covers", taskCoversStep, triggeredById));
  } catch (e) {
    console.error("Covers failed:", e instanceof Error ? e.message : e);
  }
  try {
    results.push(await run("task-routines", taskRoutinesStep, triggeredById));
  } catch (e) {
    console.error("Routine tasks failed:", e instanceof Error ? e.message : e);
  }
  try {
    results.push(await run("task-automations", taskAutomationsStep, triggeredById));
  } catch (e) {
    console.error("Automatic tasks failed:", e instanceof Error ? e.message : e);
  }

  /* One shop, one identity — after the field app's tidy-up, which can convert
     and archive leads. Guarded: a report must never stop the rest. */
  try {
    results.push(await run("identity-check", () => identityCheckStep(false), triggeredById));
  } catch (e) {
    console.error("Identity check failed:", e instanceof Error ? e.message : e);
  }

  /* Old price lists whose successor has taken over — the hourly does this
     too; the nightly is the net on a deployment whose hourly is not called. */
  results.push(await run("price-lists-supersede", priceListsSupersedeStep, triggeredById));
  results.push(await run("price-overrides-sync", priceOverridesSyncStep, triggeredById));

  /* The Locker's reminders: a step that fails must not cost the nightly the
     steps after it, and a missed night is caught by the "+1 daily" rungs. */
  try {
    results.push(await run("locker-reminders", lockerRemindersStep, triggeredById));
  } catch (e) {
    console.error("Nightly: Locker reminders failed:", e instanceof Error ? e.message : e);
  }

  /* The Price Desk's morning check — after the supersede, so it reads the
     revisions in force. A finding is a courtesy: it must never cost the
     nightly the steps after it. */
  try {
    results.push(await run("price-books-morning", priceBooksMorningStep, triggeredById));
  } catch (e) {
    console.error("Nightly: price books morning check failed:", e instanceof Error ? e.message : e);
  }

  /* HRMS's monthly paid-leave credit. Nightly rather than on the 1st: the
     partial unique index makes every run after the first a no-op, and a
     night the cron missed is caught the next night. */
  results.push(
    await run("hrms-leave-credit", async () => {
      const { runMonthlyLeaveCredit } = await import("./hrms/jobs");
      const r = await runMonthlyLeaveCredit();
      return { recordsAffected: r.created, detail: `${r.created} credit${r.created === 1 ? "" : "s"} written` };
    }, triggeredById),
  );

  /* The stock-read cache's stamp is a count over this table, so it is kept
     to the last two days. Pruning moves the stamp, which costs every kept
     stock read one re-read and is never wrong (`lib/erp/ledger-cache.ts`). */
  results.push(
    await run("erp-ledger-ticks", async () => {
      const gone = (await db.execute(sql`delete from erp_ledger_ticks where at < now() - interval '2 days' returning id`)) as unknown as unknown[];
      return { recordsAffected: gone.length, detail: `${gone.length} old ticks removed` };
    }, triggeredById),
  );

  /* Server errors kept for their codes to be looked up, for as long as the setting says. */
  results.push(
    await run("server-errors-prune", async () => {
      const days = (await getConfig())["errors.retentionDays"];
      const gone = (await db.execute(
        sql`delete from server_errors where occurred_at < now() - make_interval(days => ${days}) returning id`,
      )) as unknown as unknown[];
      return { recordsAffected: gone.length, detail: `${gone.length} older than ${days} days removed` };
    }, triggeredById),
  );

  /* What the Sales Party sheet says about a party, onto its record wherever the record is still blank. */
  results.push(
    await run("erp-seed-profiles", async () => {
      const { seedErpCustomerProfiles } = await import("./erp/profile-seed");
      const r = await seedErpCustomerProfiles();
      return { recordsAffected: r.created + r.filled + r.customersFilled, detail: `${r.matched} matched · ${r.created} profiles created · ${r.filled} filled · ${r.customersFilled} customers filled` };
    }, triggeredById),
  );

  /* Paid freight the order sheet recorded in its Extra Expenses column, onto the ERP lines that carry
     none — which is what takes a line off Logistics → Transport expenses → Bill to enter. It was a
     command-line job, and a deploy with no shell never ran it. It FILLS A BLANK AND NEVER CORRECTS ONE
     and skips a line already on a transport bill, so a night after the first writes nothing; the Jobs
     page shows each night's count. Guarded: a failure here must never cost the nightly the steps after. */
  try {
    results.push(await runSheetExtraExpenses(triggeredById));
  } catch (e) {
    console.error("Nightly: paid freight from the sheet failed:", e instanceof Error ? e.message : e);
  }

  /* Re-order levels first, so tonight's alert pass reads tonight's levels. */
  results.push(await run("erp-levels-plan", () => erpLevelsPlanStep({}), triggeredById));

  /* The ERP's alert pass, and the owner's paragraph built from it (AI-4). */
  results.push(await run("erp-alerts", erpAlertsStep, triggeredById));
  results.push(
    await run("erp-digest", async () => {
      const { writeErpDigest } = await import("./erp/digest");
      const r = await writeErpDigest();
      return { recordsAffected: 1, detail: `${r.day} · written by ${r.servedBy}` };
    }, triggeredById),
  );

  /* This month's expense figures, frozen.
     Requirement 72's trend reads the snapshot rather than the ledger, so that
     a closed month reads the same on every load and correcting an old claim
     does not silently redraw a chart somebody made a decision from. Only the
     CURRENT month is written: a past month stops being overwritten the day it
     closes, which is what makes it correct without any job firing on exactly
     the right date. */
  results.push(
    await run("expense-month-snapshot", async () => {
      const { snapshotExpenseMonth } = await import(
        "@/lib/services/expense-roi-service"
      );
      const rows = await snapshotExpenseMonth(day.slice(0, 7));
      return {
        recordsAffected: rows,
        detail: `${day.slice(0, 7)}: ${rows} rows, one per salesman plus the company total`,
      };
    }, triggeredById),
  );

  /* Where the goods went, from the tab that has always known and never said.
     Before the caches, because nothing downstream reads it yet — and after the
     reconcile that lands the rows it reads. */
  results.push(
    await run("link-delivery-parties", async () => {
      const { linkDeliveryParties } = await import(
        "@/lib/services/delivery-party-service"
      );
      const r = await linkDeliveryParties();
      return {
        recordsAffected: r.linked + r.cleared,
        detail: `${r.linked} linked, ${r.cleared} cleared, ${r.unresolved} unmatched names`,
      };
    }, triggeredById),
  );

  /* Which shop each old-app row is, re-judged against today's book and the
     names people have decided — so a shop added since is linked, and nothing
     is ever linked on a close name. Cheap: an exact name is a map lookup. */
  results.push(
    await run("field-activity-shops", async () => {
      const c = await rematchFieldActivityCustomers();
      const p = await projectFieldActivityTimeline();
      return {
        recordsAffected: c.moved,
        detail: `${c.moved} rows changed · ${c.timelineRemoved} timeline entries removed · ${p.written} written`,
      };
    }, triggeredById),
  );

  results.push(
    await run("recompute-cycles", async () => {
      const n = await recomputeAllBuyingCycles();
      // Customers whose cycle MOVED. The whole book is read every pass and
      // almost none of it changes between two passes an hour apart, so a
      // figure near zero here is the pass working rather than the pass idling.
      return { recordsAffected: n, detail: `${n} customers changed` };
    }, triggeredById),
  );

  /*
   * The sales manager seat, kept in step with the org chart — for every
   * customer nobody has ever decided this on. A person's own pick, made
   * through `assignSalesManager`, is off limits here exactly the way a
   * reassignment is off limits to `recomputeSalesPeople` above it.
   */
  /*
   * ONE NAME: every account linked to an HRMS record carries that record's
   * name. A rename made anywhere HRMS reads from reaches the account, the
   * customers' seat names and the spellings the sheets are resolved against.
   * Before the seat pass below, so it reads today's names.
   */
  results.push(
    await run("align-person-names", async () => {
      const { alignAccountNames, autoLinkAccounts, ensureEmployeeAccounts, placeByTitles } = await import("./services/person-identity-service");
      /* Proven account ↔ HRMS links first, then the chart links the sheet's
         titles prove, then the names — so a newly linked account takes its
         HRMS name the same night. */
      const linked = await autoLinkAccounts();
      const chart = await placeByTitles();
      const n = await alignAccountNames();
      /* And everybody in HRMS without an account gets one — the id the rest
         of the night's passes hang their records off. */
      const accts = await ensureEmployeeAccounts();
      const toPlace = chart.ambiguous.length + chart.unknown.length;
      return {
        recordsAffected: linked + chart.placed + n + accts.created.length,
        detail:
          `${linked} accounts linked to HRMS, ${chart.placed} placed on the org chart from their title, ${n} accounts renamed to match HRMS, ${accts.created.length} accounts made for employees who had none` +
          (accts.waitingForLink.length ? `; ${accts.waitingForLink.length} wait for their existing account to be linked (${accts.waitingForLink.join(", ")})` : "") +
          (toPlace ? `; ${toPlace} still to place on the org chart by hand` : ""),
      };
    }, triggeredById).catch((e) => ({ job: "align-person-names" as const, recordsAffected: 0, detail: String(e) })),
  );

  results.push(
    await run("recompute-sales-managers", async () => {
      const n = await recomputeSalesManagers();
      return { recordsAffected: n, detail: `${n} customers updated` };
    }, triggeredById),
  );

  /*
   * The person Mahek designates to approve a lead its Sales Manager raised
   * herself, seated on each one so they can see it. After the pass above, which
   * may have just seated the Sales Manager. Does nothing until somebody is
   * designated on the Settings screen.
   */
  results.push(
    await run("self-raised-verifier-seats", async () => {
      const { ensureSelfRaisedVerifierSeats } = await import("./services/self-raised-verifier-service");
      const n = await ensureSelfRaisedVerifierSeats();
      return { recordsAffected: n, detail: `${n} leads seated` };
    }, triggeredById),
  );

  /*
   * Where each shop is, for every account the location review never saw —
   * matched from the sheet's own text against the reviewed tree, so a shop
   * created today can be filtered by state, district, city and area tomorrow.
   * A reviewed or hand-picked place is never touched.
   */
  results.push(
    await run("resolve-typed-places", async () => {
      const out = await resolveTypedPlaces();
      await refreshPlaceCounts();
      return { recordsAffected: out.considered, detail: out.detail };
    }, triggeredById),
  );

  results.push(
    await run("recompute-inactivity", async () => {
      const n = await recomputeInactivity();
      return { recordsAffected: n, detail: `${n} on the watch` };
    }, triggeredById),
  );

  results.push(
    await run("recompute-followups", async () => {
      await recomputeBillStatuses();
      await recomputeAllOutstanding();
      const n = await recomputeAllFollowUpStates();
      return { recordsAffected: n, detail: `${n} customers evaluated` };
    }, triggeredById),
  );

  // §4.2 — an abandoned form leaves files belonging to nothing. Nothing else
  // will ever reclaim them, so the sweep is part of the subsystem rather than
  // a tidy-up somebody remembers to run.
  results.push(
    await run("sweep-orphan-attachments", async () => {
      const { swept } = await sweepOrphans();
      return { recordsAffected: swept, detail: `${swept} unbound files removed` };
    }, triggeredById),
  );

  results.push(
    await run("recompute-slow-payers", async () => {
      const n = await recomputeSlowPayers();
      return { recordsAffected: n, detail: `${n} customers evaluated` };
    }, triggeredById),
  );

  // After the recomputes, never before: the snapshot has to record the list as
  // it will actually be read today, and the recomputes are what decide who is
  // on it.
  results.push(
    await run("snapshot-queue", async () => {
      const n = await snapshotQueue(day);
      return { recordsAffected: n, detail: `${n} rows recorded for ${day}` };
    }, triggeredById),
  );

  /*
   * Where every customer stands, written over this month's row.
   *
   * AFTER the cycle and outstanding recomputes, because the band is measured
   * against the customer's own cycle and reading it first would snapshot last
   * night's rhythm. It is the only thing in this job that is not a cache: a
   * past month's row is never rewritten, because it is the only surviving
   * record of where somebody stood then, and "how many customers came back"
   * has no answer without it.
   */
  results.push(
    await run("snapshot-customer-health", async () => {
      const { customers, period } = await snapshotCustomerHealth(day);
      return { recordsAffected: customers, detail: `${customers} banded for ${period}` };
    }, triggeredById),
  );

  // On the first, last month's published targets are carried into the new
  // month BEFORE it is scored — the other way round, the cache spent the
  // first hours of every month saying nobody had a target. Same idempotence
  // as ever: only a person with no target at all for the new period gets one.
  // One person who cannot be copied is named in the detail, never thrown:
  // `run` re-throws, and a throw here would stop every job after it.
  if (day.endsWith("-01")) {
    results.push(
      await run("copy-forward-sales-targets", async () => {
        const { created, failed } = await copyForwardSalesTargets();
        return {
          recordsAffected: created,
          detail: failed.length
            ? `${created} sales targets carried forward; ${failed.length} failed (${failed.join(", ")})`
            : `${created} sales targets carried forward`,
        };
      }, triggeredById),
    );
  }

  /*
   * The salesman score, AFTER the money recomputes above.
   *
   * Order matters: collection reads confirmed receipts and outstanding has
   * just been rebuilt, so scoring first would grade everybody against
   * yesterday's ledger. Both the current month and the previous one are
   * rebuilt — a receipt confirmed on the 2nd of September is usually August's
   * collection, and a month that stopped being recomputed the moment it ended
   * would freeze half-finished.
   */
  results.push(
    await run("recompute-performance", async () => {
      const period = day.slice(0, 7);
      const previous = addMonths(period, -1);
      const now = await recomputeSalesPerformance(period, day);
      const then = await recomputeSalesPerformance(previous, day);
      return {
        recordsAffected: now.people + then.people,
        detail: `${now.people} scored for ${period}, ${then.people} for ${previous}`,
      };
    }, triggeredById),
  );

  // Only on the first of the month, but harmless to call any day: it seeds
  // only customers without a target.
  if (day.endsWith("-01")) {
    results.push(
      await run("seed-targets", async () => {
        const n = await seedMonthlyTargets();
        return { recordsAffected: n, detail: `${n} default targets seeded` };
      }, triggeredById),
    );
  }

  /*
   * The day that just ended, archived — LAST, deliberately. Every step above
   * this one feeds the Call Log, targets or the collections worklist, and
   * `run` re-throws on failure: a broken step stops everything after it in
   * this same list. Archiving a report must never be the thing that costs a
   * telecaller tomorrow's queue.
   *
   * `submitEod` already writes a real, finalised report the moment a
   * telecaller presses Submit; this is the safety net for whoever did not —
   * a zero-activity day must still produce a report, never silence. `day` is
   * the day about to start (`today()` has already stepped past the boundary
   * by the time this runs), so the day being archived is the one before it.
   *
   * `runDayBoundary` carries the same call for anybody who wants to trigger
   * it by hand at a different hour; `autoGenerateEodReports` never
   * overwrites a report that already exists, submitted or auto-generated by
   * an earlier pass, so the two cannot double-write.
   */
  results.push(
    await run("auto-eod", async () => {
      const yesterday = addDays(day, -1);
      const n = await autoGenerateEodReports(yesterday);
      return { recordsAffected: n, detail: `${n} reports generated for ${yesterday}` };
    }, triggeredById),
  );

  /* The call assistant's classifier, relearned from today's logged calls.
     Last, and allowed to fail on its own: a vote the assistant can do without
     for a day must never cost the caches above it. */
  try {
    results.push(await runCallIntelTraining(triggeredById));
  } catch (e) {
    console.error("Nightly: call assistant training failed:", e instanceof Error ? e.message : e);
  }

  return results;
}

async function runCallIntelTraining(triggeredById?: string): Promise<JobResult> {
  return run(
    "call-intel-train",
    async () => {
      const { trainCallClassifier } = await import("@/lib/services/call-intel-service");
      const r = await trainCallClassifier();
      if (!r.evaluation) {
        return {
          recordsAffected: 0,
          detail: `Only ${r.trainedOn} logged calls with notes — not enough to learn from yet.`,
        };
      }
      const pct = (n: number) => `${Math.round(n * 100)}%`;
      return {
        recordsAffected: r.trainedOn,
        detail:
          `Learned from ${r.trainedOn} calls (${r.vocabulary} words and pairs). ` +
          `Cross-validated: ${pct(r.evaluation.accuracy)} right overall; ` +
          `${pct(r.evaluation.confidentAccuracy)} right on the ${pct(r.evaluation.coverage)} it was sure of.`,
      };
    },
    triggeredById,
  );
}

/* -------------------------------------------------------- queue snapshot */

/**
 * Builds each telecaller's call list for the day.
 *
 * This USED to be a record of who was in each queue, kept only so the screen
 * could say how many rows carried over — nothing read a queue from it. Now it
 * writes the list itself, and the Call Log reads it.
 *
 * NOTHING DEPENDS ON THIS JOB RUNNING. The first person to open the Call Log
 * on a given business day builds their own list on the spot. This is a warmer:
 * run it before the shift and the screen is instant and identical for
 * everybody; skip it and the only difference is who pays the half-second.
 *
 * That is deliberate on a deployment whose scheduler belongs to somebody else.
 * A daily list that only exists if a cron fired is a daily list that silently
 * does not exist the morning the cron does not fire.
 *
 * Idempotent, and it never overwrites a list already in use: a day already
 * settled is left exactly as it is, so a hand-triggered re-run at noon cannot
 * reshuffle a telecaller's afternoon.
 */
export async function snapshotQueue(day: BusinessDate): Promise<number> {
  const config = await getConfig();
  const telecallers = await db.select().from(users).where(eq(users.active, true));

  let written = 0;
  for (const user of telecallers) {
    const already = await db
      .select({ customerId: queueSnapshots.customerId })
      .from(queueSnapshots)
      .where(and(eq(queueSnapshots.day, day), eq(queueSnapshots.userId, user.id)))
      .limit(1);
    if (already.length) continue;

    written += await writeDayList(user.id, day, config);
  }
  return written;
}

/**
 * Build one person's list and store it. Shared by the warmer above and the
 * rebuild below, because "what goes on a list" answered in two places is the
 * bug where a hand-rebuilt list differs from the one the morning would have
 * produced — and nobody could tell which was right.
 */
async function writeDayList(
  userId: string,
  day: BusinessDate,
  config: Awaited<ReturnType<typeof getConfig>>,
): Promise<number> {
  const candidates = await queueCandidatesFor(userId, day);
  const { entries } = buildQueue(candidates, day, config);
  if (!entries.length) return 0;
  await db
    .insert(queueSnapshots)
    .values(
      entries.map((e, i) => ({
        day,
        userId,
        customerId: e.customerId,
        score: e.score,
        reasons: e.reasons,
        rank: i,
      })),
    )
    .onConflictDoNothing();
  return entries.length;
}

/**
 * Throw today's list away and build it again, from the rules as they stand now.
 *
 * The list is settled once a day ON PURPOSE — it must not reshuffle under
 * somebody working it. But that makes a deploy invisible until tomorrow: the
 * day the Inactive Watch was folded into the Call Log, the change went live at
 * lunchtime and every telecaller carried on reading a list photographed that
 * morning, with nothing on the screen saying why. Waiting a day is usually
 * right and occasionally is not, and the difference is a judgement somebody
 * makes rather than a rule code can hold.
 *
 * So it is deliberate, attributed and narrow: an admin names who, and the
 * audit row says which lists were thrown away and by whom. `snapshotQueue`
 * keeps refusing to touch a settled day, because a warmer that could reshuffle
 * an afternoon is a warmer nobody can safely schedule.
 */
export async function resettleQueues(
  day: BusinessDate,
  userIds: string[] | null,
): Promise<{ users: number; cleared: number; written: number }> {
  const config = await getConfig();
  const telecallers = await db.select().from(users).where(eq(users.active, true));
  const wanted = userIds?.length
    ? telecallers.filter((u) => userIds.includes(u.id))
    : telecallers;

  let cleared = 0;
  let written = 0;
  for (const user of wanted) {
    // Counted before it goes, so the toast can say what was actually thrown
    // away rather than what was asked for.
    const [{ n }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(queueSnapshots)
      .where(and(eq(queueSnapshots.day, day), eq(queueSnapshots.userId, user.id)));
    cleared += n;

    await db
      .delete(queueSnapshots)
      .where(and(eq(queueSnapshots.day, day), eq(queueSnapshots.userId, user.id)));

    written += await writeDayList(user.id, day, config);
  }
  return { users: wanted.length, cleared, written };
}

/* ----------------------------------------------------------------- hourly */

/** AI-4: the ERP's unusual-activity checks. Raises what is new, resolves what has cleared. */
/**
 * An approval to publish website changes lasts seven days. Whoever tries to use
 * a lapsed one is refused and the sweep runs then, but an approval nobody tries
 * to use would sit "approved" for ever — holding its items so nobody else can
 * submit them, and never telling the employee. Hourly, so the message arrives
 * within the hour of the deadline rather than whenever somebody next looks.
 */
/**
 * A version published to start on a later day leaves the old list in force
 * until then (`services/price-supersede.ts`); once the old list's last day has
 * passed it is filed as superseded here. Idempotent, and the resolver already
 * stops pricing from it on the day it ends, so a late run is never a wrong price.
 */
async function priceListsSupersedeStep() {
  const { supersedeEndedPriceLists } = await import("./services/price-supersede");
  const n = await supersedeEndedPriceLists();
  return { recordsAffected: n, detail: n ? `${n} list${n === 1 ? "" : "s"} superseded` : "no list had ended" };
}

/** The accounts deadline: what went past it, what was decided, and who to tell. */
async function accountsSlaStep() {
  const { sweepAccountsSla } = await import("./services/accounts-sla-service");
  const r = await sweepAccountsSla();
  return {
    recordsAffected: r.opened + r.resolved + r.escalated,
    detail: `${r.opened} newly past the deadline · ${r.resolved} decided · ${r.notified} first notices · ${r.escalated} further notices`,
  };
}

async function expenseApprovalRemindersStep() {
  const { remindExpenseApprovals } = await import("./services/expense-approval-reminders");
  const n = await remindExpenseApprovals(new Date());
  return { recordsAffected: n, detail: n ? `${n} waiting approval${n === 1 ? "" : "s"} reminded` : "nothing due a reminder" };
}

async function expenseAiStep() {
  const { readPayments } = await import("./services/expense-ai-service");
  const { escalateConflicts } = await import("./services/expense-conflict-notify");
  const escalated = await escalateConflicts(new Date());
  const r = await readPayments();
  return {
    recordsAffected: r.read + escalated,
    detail: `${r.looked} payments unexplained · ${r.read} read again (${r.byModel} by AI) · ${r.matches} matches suggested · ${r.drafts} drafts${escalated ? ` · ${escalated} conflict${escalated === 1 ? "" : "s"} to the founders` : ""}`,
  };
}

async function regularBillsStep() {
  const { istNow } = await import("./whatsapp-rules");
  /* Tally has the day's payments by the morning, and nobody is told at midnight. */
  if (istNow(new Date()).hour < 10) return { recordsAffected: 0, detail: "waits until 10 in the morning" };
  const { tellRegularBills } = await import("./services/regular-bills-service");
  const n = await tellRegularBills();
  return { recordsAffected: n, detail: n ? `Accounts told about ${n} regular bill${n === 1 ? "" : "s"}` : "no regular bill to tell about" };
}

async function websiteReviewExpiryStep() {
  const { sweepExpiredApprovals } = await import("./website-cms/review-service");
  const expired = await sweepExpiredApprovals();
  return { recordsAffected: expired, detail: expired ? `${expired} lapsed approval${expired === 1 ? "" : "s"} expired` : "no approval had lapsed" };
}

async function erpAlertsStep() {
  const { runErpAlerts } = await import("./erp/alerts");
  const r = await runErpAlerts();
  return { recordsAffected: r.raised + r.resolved, detail: r.skipped ? `skipped: ${r.skipped}` : `${r.raised} raised · ${r.resolved} resolved · ${r.open} open` };
}

/**
 * Inventory Accuracy Control: opens today's cycle counts. Hourly rather than
 * nightly so a new day has its counts by the first shift whenever the night
 * pass runs; a day's allowance is opened once, however often this fires.
 */
async function erpCycleCountStep() {
  const { planCycleCounts } = await import("./erp/stock-check");
  const r = await planCycleCounts(null);
  return { recordsAffected: r.opened, detail: r.skipped ? `skipped: ${r.skipped}` : `${r.opened} cycle count${r.opened === 1 ? "" : "s"} opened` };
}

/**
 * Raw-material re-order levels, planned from each item's own use and purchase
 * history so a godown always holds `erp.levels.coverDays` of stock. Once a day
 * however often it is asked (nightly and every deploy) unless forced.
 */
async function erpLevelsPlanStep(o: { dryRun?: boolean; force?: boolean; userId?: string | null }) {
  const { runLevelPlanner, plannerLine } = await import("./erp/level-planner");
  const r = await runLevelPlanner(o);
  return { recordsAffected: r.created + r.updated, detail: plannerLine(r) };
}

/** The net under dispatch → Logistics: every recently verified line on no consignment is given one. */
async function erpDispatchTransportsStep() {
  const { syncDispatchedTransports } = await import("./erp/screens/sales");
  const n = await syncDispatchedTransports(null, (await getConfig())["erp.logistics.syncDays"]);
  return { recordsAffected: n, detail: n ? `${n} dispatched line${n === 1 ? "" : "s"} handed to Logistics` : "every dispatched line is on a consignment" };
}

/** Customer order tracking: every order still being worked brought up to date — the net under the Orders and Logistics writes. */
async function orderTrackingSyncStep() {
  const { syncOpenOrderTracking } = await import("./erp/order-tracking");
  const r = await syncOpenOrderTracking();
  return { recordsAffected: r.steps + r.links, detail: `${r.orders} order${r.orders === 1 ? "" : "s"} checked · ${r.links} new link${r.links === 1 ? "" : "s"} · ${r.steps} step${r.steps === 1 ? "" : "s"} recorded` };
}

/** Deploy day: every confirmed order already under way gets its link and its steps, quietly. */
async function orderTrackingBackfillStep() {
  const { backfillOrderTracking } = await import("./erp/order-tracking");
  const r = await backfillOrderTracking();
  return { recordsAffected: r.steps + r.links, detail: `${r.orders} order${r.orders === 1 ? "" : "s"} · ${r.links} link${r.links === 1 ? "" : "s"} made · ${r.steps} step${r.steps === 1 ? "" : "s"} recorded · nobody messaged` };
}

/** AI-2: new WhatsApp replies screened into the ERP's order inbox, as drafts nobody has accepted. */
async function erpInboxStep() {
  const { screenWhatsApp } = await import("./erp/ai-orders");
  const r = await screenWhatsApp(null);
  return { recordsAffected: r.drafted, detail: r.skipped ? `skipped: ${r.skipped}` : `${r.screened} screened · ${r.drafted} drafted` };
}

async function topCustomersReportStep() {
  const { ensureCurrentTopCustomerReports } = await import("./services/top-customers-service");
  const { generated } = await ensureCurrentTopCustomerReports();
  return {
    recordsAffected: generated.length,
    detail: generated.length
      ? `generated the ${generated.join(", ")}-month reports`
      : "this month's reports already exist",
  };
}

async function bankPdfStep() {
  const { sweepStatementPdfs } = await import("./services/bank-statement-service");
  const r = await sweepStatementPdfs();
  return { recordsAffected: r.deleted, detail: `${r.deleted} statement PDF${r.deleted === 1 ? "" : "s"} deleted` };
}

/** The Price Desk's morning check, for today's business date (`services/price-today-service.ts`). */
async function priceBooksMorningStep() {
  const { runMorningCheck } = await import("./services/price-today-service");
  const r = await runMorningCheck(await today());
  return { recordsAffected: r.written, detail: r.detail };
}

/**
 * Overrides start and end on dates, and the agreed list that prices them only
 * moves when something publishes a revision — this. Idempotent per shop, so
 * every run after the first on a day writes nothing; the reminder is once per
 * override (`reminded_at`).
 */
async function priceOverridesSyncStep() {
  const { syncAllOverrides, remindEndingOverrides } = await import("./services/price-override-service");
  const day = await today();
  const r = await syncAllOverrides(day);
  const reminded = await remindEndingOverrides(day);
  const bits = [`${r.shops} shop${r.shops === 1 ? "" : "s"} checked`, `${r.changed} updated`, `${reminded} reminder${reminded === 1 ? "" : "s"}`];
  if (r.skipped.length) bits.push(`${r.skipped.length} waiting: ${r.skipped.slice(0, 3).join(" ")}`);
  if (r.failed.length) bits.push(`${r.failed.length} failed: ${r.failed.slice(0, 3).join("; ")}`);
  return { recordsAffected: r.changed + reminded, detail: bits.join(", ") };
}

/** The AI connector: the request log swept, and unusual use told to the platform admins. */
async function connectorWatchStep() {
  const { watchConnector } = await import("./mcp/watch");
  const r = await watchConnector();
  return {
    recordsAffected: r.swept.calls + r.flagged,
    detail: `${r.swept.calls} old request${r.swept.calls === 1 ? "" : "s"} cleared, ${r.flagged} unusual use${r.flagged === 1 ? "" : "s"} told`,
  };
}

/** Price-list reads that died part-way become failed, so "Read again" is offered. */
async function staleReadsStep() {
  const { failStaleReads } = await import("./services/price-list-parse-service");
  const n = await failStaleReads();
  return { recordsAffected: n, detail: `${n} stalled price-list read${n === 1 ? "" : "s"} marked failed` };
}

/**
 * WHO THE CALL LOG HOLDS BACK, rebuilt on the hour.
 *
 * `active_in_order_system` had exactly one scheduled writer: the Taken Order
 * sync, which rebuilt it after reading the tab. That was enough while the tab
 * was where orders landed. It is not enough once the ERP takes them — the tab
 * is no longer read, `syncBookOrders` writes the book without touching the
 * hold, and the nightly never called it either (the order-book docs said it
 * did). So the hold would freeze on the day of the cut-over: a customer whose
 * order shipped stays muted for good, and nobody placing an ERP order is ever
 * muted at all.
 *
 * `recomputeOrderSystemHolds` already decides WHICH source it reads — the
 * staged Taken Order rows while the sheet takes the orders, the ERP's open
 * lines once `erp.orders.live` is on — so this asks it and nothing else. Both
 * are a full reconcile that writes only the rows that change, so running it
 * beside the Taken Order sync while the sheet is still live costs one pass and
 * moves nothing.
 */
async function orderHoldsStep() {
  const { recomputeOrderSystemHolds } = await import("./recompute");
  const h = await recomputeOrderSystemHolds();
  return { recordsAffected: h.newlyHeld + h.released, detail: `${h.held} held · ${h.newlyHeld} newly held · ${h.released} released` };
}

/** Handset records the server itself failed to save, tried again — see `retryServerHeld`. */
async function heldRetryStep() {
  const { retryServerHeld } = await import("./services/mbos-held-service");
  const r = await retryServerHeld();
  return {
    recordsAffected: r.landed + r.applied,
    detail: `${r.applied} saved · ${r.landed} had already arrived · ${r.stillHeld} still held`,
  };
}

export async function runHourly(triggeredById?: string): Promise<JobResult[]> {
  const results: JobResult[] = [];

  /* Routine tasks first, so they are there for the first shift — and guarded,
     because `run` rethrows and a step put first must never stop the rest. */
  try {
    results.push(await run("task-covers", taskCoversStep, triggeredById));
  } catch (e) {
    console.error("Covers failed:", e instanceof Error ? e.message : e);
  }
  try {
    results.push(await run("task-routines", taskRoutinesStep, triggeredById));
  } catch (e) {
    console.error("Routine tasks failed:", e instanceof Error ? e.message : e);
  }
  try {
    results.push(await run("task-automations", taskAutomationsStep, triggeredById));
  } catch (e) {
    console.error("Automatic tasks failed:", e instanceof Error ? e.message : e);
  }
  results.push(await run("erp-alerts", erpAlertsStep, triggeredById));
  results.push(await run("erp-inbox", erpInboxStep, triggeredById));
  results.push(await run("erp-cycle-counts", erpCycleCountStep, triggeredById));
  results.push(await run("erp-dispatch-transports", erpDispatchTransportsStep, triggeredById));
  results.push(await run("order-tracking-sync", orderTrackingSyncStep, triggeredById));

  results.push(await run("mbos-hourly", mbosHourly, triggeredById));
  /* Guarded: a phone record that still will not save must never cost the hourly the steps after it. */
  try {
    results.push(await run("mbos-held-retry", heldRetryStep, triggeredById));
  } catch (e) {
    console.error("Hourly: retrying held handset records failed:", e instanceof Error ? e.message : e);
  }

  // Feedback whose fix is merged and now in the serving build closes itself.
  results.push(await run("feedback-fixes", feedbackFixesStep, triggeredById));
  // Recorded errors: a fix that went live, one that held, one that did not.
  // Guarded: following errors must never cost the hourly the steps after it.
  try {
    results.push(await run("error-fixes", errorFixesStep, triggeredById));
  } catch (e) {
    console.error("Hourly: error fixes failed:", e instanceof Error ? e.message : e);
  }

  // Website review: approvals past their seven days.
  results.push(await run("website-review-expiry", websiteReviewExpiryStep, triggeredById));
  results.push(await run("expense-approval-reminders", expenseApprovalRemindersStep, triggeredById));
  /* Guarded: reading Tally's copy must never cost the hourly the steps after it. */
  try {
    results.push(await run("regular-bills", regularBillsStep, triggeredById));
  } catch (e) {
    console.error("Hourly: regular bills failed:", e instanceof Error ? e.message : e);
  }
  try {
    results.push(await run("expense-ai", expenseAiStep, triggeredById));
  } catch (e) {
    console.error("Hourly: expense AI failed:", e instanceof Error ? e.message : e);
  }
  results.push(await run("accounts-sla", accountsSlaStep, triggeredById));
  results.push(await run("price-lists-supersede", priceListsSupersedeStep, triggeredById));

  // Bank statement PDFs past their days are deleted; the lines stay.
  results.push(await run("bank-statement-pdfs", bankPdfStep, triggeredById));
  results.push(await run("price-list-stale-reads", staleReadsStep, triggeredById));
  results.push(await run("price-overrides-sync", priceOverridesSyncStep, triggeredById));
  // The AI connector: its request log kept to its days, and unusual use told.
  results.push(await run("ai-assistant-watch", connectorWatchStep, triggeredById));

  // The Top customers report has its own 10:00 IST cron line on the 1st. This
  // is the net under it: a droplet whose crontab predates that line still
  // gets the month's report within the hour, and on every other hour it is
  // one indexed lookup that finds the report already there.
  results.push(await run("top-customers-report", topCustomersReportStep, triggeredById));

  // The founder's WhatsApp rules. The pass checks the sending window itself
  // (10 am–1 pm IST unless the founder changed it) and returns at once
  // outside it, so running every hour costs nothing between checks.
  results.push(
    await run("whatsapp-automation", async () => {
      const { runAutomation } = await import("./services/whatsapp-automation-service");
      const r = await runAutomation({ source: "schedule" });
      return {
        recordsAffected: r.sent,
        detail: `${r.sent} sent, ${r.wouldSend} would send — ${r.note}`,
      };
    }, triggeredById),
  );

  results.push(
    await run("sweep-unconfirmed", async () => {
      const { swept, autoConfirmed } = await sweepUnconfirmed();
      return {
        recordsAffected: swept,
        detail: `${swept} unconfirmed copies, ${autoConfirmed} auto-confirmed`,
      };
    }, triggeredById),
  );

  // Delivered and read, read back from Wati's history for the last week —
  // the webhook has not been bringing them (see lib/wati-receipts.ts).
  results.push(
    await run("whatsapp-receipts", async () => {
      // Off unless an admin turns it on: read hourly, it spent the month's
      // Wati API quota in a week and starved real sends. Ticks belong to the
      // webhook; see "whatsapp.receiptsPollHourly".
      const config = await getConfig();
      if (!config["whatsapp.receiptsPollHourly"]) {
        return { recordsAffected: 0, detail: "Off — ticks come from Wati's webhook (Settings › WhatsApp to turn it back on)." };
      }
      const { refreshReceipts } = await import("./services/whatsapp-receipts-service");
      const r = await refreshReceipts({ days: 7, safetyNetAfterHours: config["whatsapp.receiptsCheckAfterHours"] });
      return {
        recordsAffected: r.updated,
        detail: `${r.updated} ticks found across ${r.numbers} numbers still at one tick${r.stopped ? ` — stopped: ${r.stopped}` : r.errors ? `, ${r.errors} numbers Wati did not answer for` : ""}`,
      };
    }, triggeredById),
  );

  // A file a customer sent that arrived without its path — found in Wati's
  // history, so the chat can show it. Two days back; by hand reads everything.
  results.push(await runReplyMedia(triggeredById, 2));

  results.push(
    await run("escalate-complaint-sla", async () => {
      const breached = await db
        .select({ id: complaints.id, customerId: complaints.customerId })
        .from(complaints)
        .where(
          and(
            lt(complaints.slaDueAt, new Date()),
            isNull(complaints.resolvedAt),
            isNull(complaints.slaEscalatedAt),
          ),
        );

      if (breached.length) {
        const admins = await platformAdminIds();

        for (const c of breached) {
          await db
            .update(complaints)
            .set({ slaEscalatedAt: new Date() })
            .where(eq(complaints.id, c.id));
          const { byManager } = await salesManagersOf([c.customerId]);
          const message = {
            title: "Complaint past its SLA",
            body: "A complaint has passed its resolution deadline and needs attention.",
            kind: "danger" as const,
            href: "/crm/complaints",
          };
          await notifyEvent("customers.complaint.overdue", {
            message,
            to: {
              managers: byManager.size
                ? [...byManager.keys()]
                : admins.map((userId) => ({ userId, ...message, body: `${message.body} ${NO_MANAGER}.` })),
            },
          });
        }
      }
      return {
        recordsAffected: breached.length,
        detail: `${breached.length} complaints escalated`,
      };
    }, triggeredById),
  );

  /*
   * THE SALESMAN SCORE, THIS MONTH ONLY — and it was missing entirely.
   *
   * The handset reads the cache rather than deriving anything, so until this
   * ran the only thing that moved a figure on a salesman's phone was the
   * NIGHTLY pass: a target published at ten in the morning, or three orders
   * taken before lunch, reached him the next day.
   *
   * THIS MONTH AND NOT THE PREVIOUS ONE. The nightly rebuilds both, because a
   * receipt confirmed on the 2nd of September is usually August's collection
   * and a closed month must not freeze half-finished. Inside a working day
   * that correction can wait, and doing it twenty-four times over is a pass of
   * the whole company's order book to move a figure nobody is being judged on
   * any more.
   *
   * It needs nothing recomputed before it, unlike in the nightly: every figure
   * it reads — orders, receipts, bills, tasks — comes off the ledger itself
   * rather than off a derived cache, so there is no ordering to get wrong.
   */
  results.push(
    await run("recompute-performance", async () => {
      const day = await today();
      const period = day.slice(0, 7);
      const { people } = await recomputeSalesPerformance(period, day);
      return { recordsAffected: people, detail: `${people} scored for ${period}` };
    }, triggeredById),
  );

  // Last, because `run` rethrows: a step added after the others must not be
  // able to stop the ones that were already running every hour.
  results.push(await run("recompute-order-holds", orderHoldsStep, triggeredById));

  return results;
}

/* ----------------------------------------------------------- day boundary */

export async function runDayBoundary(triggeredById?: string): Promise<JobResult[]> {
  const config = await getConfig();
  const day = await today();
  const workingDay = {
    timezone: config["workingDay.timezone"],
    dayBoundaryHour: config["workingDay.dayBoundaryHour"],
    workingDays: config["workingDay.workingDays"],
  };

  const results: JobResult[] = [];

  results.push(
    await run("auto-eod", async () => {
      // A zero-activity day still produces a report; the absence of one must
      // never be ambiguous.
      const n = await autoGenerateEodReports(day);
      return { recordsAffected: n, detail: `${n} reports generated` };
    }, triggeredById),
  );

  results.push(
    await run("roll-reminders", async () => {
      if (!config["reminders.rollForwardOnNonWorkingDays"]) {
        return { recordsAffected: 0, detail: "roll-forward disabled" };
      }
      const stranded = await db
        .select({ id: reminders.id, dueDate: reminders.dueDate })
        .from(reminders)
        .where(eq(reminders.status, "pending"));

      let moved = 0;
      for (const r of stranded) {
        if (!isWorkingDay(r.dueDate, workingDay)) {
          await db
            .update(reminders)
            .set({ dueDate: nextWorkingDay(r.dueDate, workingDay), updatedAt: new Date() })
            .where(eq(reminders.id, r.id));
          moved++;
        }
      }
      return { recordsAffected: moved, detail: `${moved} reminders rolled forward` };
    }, triggeredById),
  );

  return results;
}

/* ---------------------------------------------------------- manual trigger */

/**
 * Options a job may be given.
 *
 * Most jobs need none — a nightly recompute has nothing to decide. The
 * projections do: who imported customers answer to, and whether parties that
 * have never ordered become leads. Both are business decisions, so they are
 * passed in at the call rather than buried in a default nobody sees.
 */
export type JobOptions = {
  /** `attachments-to-bucket`: delete the database copies the bucket is proven to hold. */
  clear?: boolean;
  /** `attachments-to-bucket`: carry on from the name the last run stopped at. */
  after?: string;
  /** Email of the user imported customers are assigned to. */
  owner?: string;
  /** Create the never-ordered parties as leads. */
  leads?: boolean;
  /** Write bills and payments from the Payment Status tab. */
  bills?: boolean;
  /** Move customers that already exist to `owner`, not just new ones. */
  reassign?: boolean;
  /** Password for accounts the team provisioning creates. Never for existing ones. */
  password?: string;
  /**
   * Report what would change and write nothing. Offered by the jobs that
   * delete — a count read before the fact is the only review a destructive
   * run gets.
   */
  dryRun?: boolean;
  /** How many rows a sampling job reads — `call-intel-eval`. */
  limit?: string;
};

export async function runJob(
  job: JobName,
  triggeredById?: string,
  options: JobOptions = {},
): Promise<JobResult[]> {
  /*
   * A RETIRED TAB IS NOT READ, whoever asks. The cron calls these modes every
   * half hour, the console and Accounts have buttons for them, and a terminal
   * can name them — so the answer lives here, at the one door all three come
   * through, rather than in three places that would disagree inside a release.
   * It still writes a job row saying why, so a cron log full of quiet 200s and
   * a console asking "did it run" both have an answer.
   */
  const retired = retiredReason(job, sheetSwitches(await getConfig()));
  if (retired) return [await run(job, async () => ({ recordsAffected: 0, detail: retired }), triggeredById)];

  switch (job) {
    case "nightly":
      return runNightly(triggeredById);
    case "hourly":
      return runHourly(triggeredById);
    case "day-boundary":
      return runDayBoundary(triggeredById);
    case "task-routines":
      return [await run("task-routines", taskRoutinesStep, triggeredById)];
    case "task-covers":
      return [await run("task-covers", taskCoversStep, triggeredById)];
    case "task-automations":
      return [await run("task-automations", taskAutomationsStep, triggeredById)];
    case "top-customers-report":
      return [await run("top-customers-report", topCustomersReportStep, triggeredById)];
    case "mbos-outbox-watch":
      return [
        await run(
          "mbos-outbox-watch",
          async () => (await import("./services/mbos-outbox-watch-service")).watchOutboxes(),
          triggeredById,
        ),
      ];
    case "punch-out-reminders":
      /* Its own mode rather than a step of `hourly`: that one runs at :52 IST
         on the droplet's clock, which would land a six o'clock reminder at
         ten to seven. The half-hourly cycle runs at :07 and :37. */
      return [
        await run(
          "punch-out-reminders",
          async () => {
            const { sendPunchOutReminders } = await import("./services/punch-out-reminder-service");
            /* Home time rides the same half hour: the office's "home, still
               punched in" and the close-at-home for a phone that never says so
               are then never more than thirty minutes stale. Before the
               reminder, so a day the trail has just closed is not reminded. */
            const { measureHomeTime } = await import("./mbos-jobs");
            const { recomputeAttendanceVerdicts } = await import("./services/attendance-verdict-service");
            const home = await measureHomeTime(1);
            const day = await today();
            await recomputeAttendanceVerdicts({ from: day, to: day });
            const sent = await sendPunchOutReminders();
            return { recordsAffected: home.recordsAffected + sent.recordsAffected, detail: `${home.detail} · ${sent.detail}` };
          },
          triggeredById,
        ),
      ];
    case "build-queues":
      /*
       * Build every telecaller's list for today, before the shift.
       *
       * Optional by design: the first read of the day builds one anyway. This
       * only decides who pays the half-second, which matters because a daily
       * list that exists only if a cron fired is a daily list that silently
       * does not exist the morning it does not.
       */
      return [
        await run(
          "build-queues",
          async () => {
            const day = await today();
            const written = await snapshotQueue(day);
            return {
              recordsAffected: written,
              detail: written
                ? `Built ${written} rows for ${day}`
                : `Nothing to build for ${day} — every list was already settled`,
            };
          },
          triggeredById,
        ),
      ];
    case "link-delivery-parties":
      /*
       * Where the goods went, rebuilt from the sheet.
       *
       * A recompute rather than an import — it derives one column from data
       * already stored, creates nothing, and running it twice changes nothing
       * the second time. It belongs in the nightly for the same reason the
       * other recomputes do: the Taken Order tab gains rows all day.
       */
      return [
        await run(
          "link-delivery-parties",
          async () => {
            const { linkDeliveryParties } = await import(
              "@/lib/services/delivery-party-service"
            );
            const r = await linkDeliveryParties();
            return {
              recordsAffected: r.linked + r.cleared,
              detail:
                `${r.linked} orders linked to a delivery party, ${r.cleared} cleared` +
                `; ${r.unresolved} names match no record, ${r.ambiguous} match more than one`,
            };
          },
          triggeredById,
        ),
      ];
    case "geocode-customers":
      /*
       * Hand-triggerable and NOT in the nightly, deliberately. It spends
       * somebody else's rate limit, and a job that quietly makes external
       * requests every night is one nobody remembers is running when the bill
       * or the 429 arrives. It is bounded per run and a shop is tried once, so
       * running it repeatedly is safe — it simply finds nothing left to do.
       */
      return [
        await run(
          "geocode-customers",
          async () => {
            const out = await geocodeCustomers();
            return { recordsAffected: out.located, detail: out.detail };
          },
          triggeredById,
        ),
      ];
    case "resolve-places-lookup":
      /*
       * THE ONLY PASS THAT SPENDS ANYTHING, and the only one that is not
       * undone by running it again. Hand-triggerable and NOT in the nightly,
       * the same reasoning `geocode-customers` beside it already gets: a job
       * that quietly makes external requests every night is one nobody
       * remembers is running when the bill or the 429 arrives. Bounded per
       * run, a shop asked once, so repeating it is safe — it finds less to do
       * each time and eventually nothing.
       */
      return [
        await run(
          "resolve-places-lookup",
          async () => {
            const out = await lookupPlaces();
            return { recordsAffected: out.answered, detail: out.detail };
          },
          triggeredById,
        ),
      ];
    case "resolve-places":
      /*
       * READS WHAT IS STORED and asks nothing of anybody. `--dry-run` builds
       * the tree it would write and writes nothing, which is how somebody
       * reads a place master BEFORE every territory and every journey starts
       * being picked from it. Without the flag it is the reparse as well as
       * the build: a change to `parsePlace` lands by running this, never by
       * re-spending the requests.
       */
      return [
        await run(
          "resolve-places",
          async () => {
            if (options.dryRun) {
              const p = await proposePlaces();
              return { recordsAffected: 0, detail: `DRY RUN — ${p.detail}` };
            }
            const out = await resolvePlaces();
            return { recordsAffected: out.resolved, detail: out.detail };
          },
          triggeredById,
        ),
      ];
    case "place-tree-import":
      /*
       * `data/places/customer-places.csv`, the reviewed tree. Idempotent and
       * re-runnable; `--dry-run` reports what it would create and writes
       * nothing. Each row it writes is marked decided, so no unattended pass
       * moves a shop a person checked.
       */
      return [
        await run(
          "place-tree-import",
          async () => {
            const out = await importPlaceTree({ dryRun: options.dryRun });
            return { recordsAffected: out.customersSet, detail: out.detail };
          },
          triggeredById,
        ),
      ];
    case "territory-places-backfill":
      /*
       * Towns picked from the national list before "Where they work" made
       * their tree nodes — see `ensureTerritoryPlaces`. Then the typed pass,
       * so shops already typed in those towns are placed and reach the books
       * now rather than tonight.
       */
      return [
        await run(
          "territory-places-backfill",
          async () => {
            const rows = (await db.execute<{ kind: string; region: string; parent: string | null }>(sql`
              select kind, region, parent from mbos_user_territories where kind in ('town', 'district')
            `)) as unknown as Array<{ kind: string; region: string; parent: string | null }>;
            const out = await ensureTerritoryPlaces(
              rows.map((r) => ({ kind: r.kind, value: r.region, parent: r.parent })),
              { dryRun: options.dryRun },
            );
            if (options.dryRun) return { recordsAffected: out.placesCreated, detail: out.detail };
            const typed = await resolveTypedPlaces();
            await refreshPlaceCounts();
            return { recordsAffected: out.placesCreated, detail: `${out.detail}; then ${typed.detail}` };
          },
          triggeredById,
        ),
      ];
    case "resolve-typed-places":
      return [
        await run(
          "resolve-typed-places",
          async () => {
            const out = await resolveTypedPlaces();
            await refreshPlaceCounts();
            return { recordsAffected: out.considered, detail: out.detail };
          },
          triggeredById,
        ),
      ];
    case "self-raised-verifier-seats":
      return [
        await run(
          "self-raised-verifier-seats",
          async () => {
            const { ensureSelfRaisedVerifierSeats } = await import("./services/self-raised-verifier-service");
            const n = await ensureSelfRaisedVerifierSeats();
            return { recordsAffected: n, detail: `${n} leads seated` };
          },
          triggeredById,
        ),
      ];
    case "ensure-employee-accounts":
      /* EVERY EMPLOYEE HAS AN ACCOUNT. `--dry-run` lists who would get one
         and who waits for a link, writing nothing. Also part of nightly. */
      return [
        await run(
          "ensure-employee-accounts",
          async () => {
            const { ensureEmployeeAccounts } = await import("./services/person-identity-service");
            const r = await ensureEmployeeAccounts({ dryRun: options.dryRun });
            for (const n of r.created) console.log(`${options.dryRun ? "would create" : "created"}: ${n}`);
            for (const n of r.waitingForLink) console.log(`waits for a link: ${n}`);
            return {
              recordsAffected: options.dryRun ? 0 : r.created.length,
              detail: `${options.dryRun ? "dry run: " : ""}${r.created.length} accounts ${options.dryRun ? "would be " : ""}made, ${r.waitingForLink.length} wait for a link`,
            };
          },
          triggeredById,
        ),
      ];
    case "align-person-names":
      /*
       * ONE NAME, by hand — and with `--dry-run`, the list of every linked
       * account whose login name would change to its HRMS name, and every
       * account the data proves is somebody, WITHOUT writing anything. Run that
       * against prod before the first nightly pass does it for real.
       */
      return [
        await run(
          "align-person-names",
          async () => {
            const svc = await import("./services/person-identity-service");
            if (options.dryRun) {
              const drift = await svc.accountNameDrift();
              const dir = await svc.loadPersonDirectory();
              const open = await db
                .select({ id: users.id, name: users.name })
                .from(users)
                .where(sql`${users.employeeId} is null and ${users.notEmployee} = false`);
              const linkable = open.filter((u) => ["email", "mobile"].includes(dir.howLinked(u.id) ?? ""));
              const lines = [
                ...drift.map((d) => `rename: ${d.accountName} -> ${d.employeeName}`),
                ...linkable.map((u) => `link: ${u.name} -> ${dir.employeeName(dir.employeeOfAccount(u.id)!)} (${dir.howLinked(u.id)})`),
              ];
              for (const l of lines) console.log(l);
              return { recordsAffected: 0, detail: `dry run: ${drift.length} renames, ${linkable.length} links — nothing written` };
            }
            const linked = await svc.autoLinkAccounts();
            const chart = await svc.placeByTitles();
            const n = await svc.alignAccountNames(triggeredById ?? null);
            return { recordsAffected: linked + chart.placed + n, detail: `${linked} linked, ${chart.placed} placed on the org chart, ${n} renamed` };
          },
          triggeredById,
        ),
      ];

    case "recompute-sales-managers":
      /*
       * Hand-triggerable on its own, not only bundled in the nightly — the
       * same reasoning `hrms-reparse` and `field-activity-sync` already get:
       * a manager added to the org chart today should not have to wait for
       * tonight's pass before the accounts under them pick it up.
       */
      return [
        await run(
          "recompute-sales-managers",
          async () => {
            const n = await recomputeSalesManagers();
            return { recordsAffected: n, detail: `${n} customers updated` };
          },
          triggeredById,
        ),
      ];
    case "mbos-nightly":
      return [await run("mbos-nightly", mbosNightly, triggeredById)];
    case "mbos-held-retry":
      return [await run("mbos-held-retry", heldRetryStep, triggeredById)];
    case "mbos-hourly":
      return [await run("mbos-hourly", mbosHourly, triggeredById)];
    case "sheet-append":
    case "sheet-reconcile":
    case "sheet-reparse":
      return [await runSheetSync(job, triggeredById)];
    case "sheet-payments":
      return [await runPaymentSync(triggeredById)];
    case "taken-order-sync":
    case "taken-order-reparse":
      return [await runTakenOrderSync(job, triggeredById)];
    case "party-sync":
      return [await runPartySync(triggeredById)];
    case "tally-sync":
      return [
        await run(
          "tally-sync",
          // Somebody pressed Read Tally now: not held to the office-hours window.
          async () => {
            const r = await (await import("./services/tally-sync-service")).syncTally({ manual: !!triggeredById });
            /* What came in is read straight after, without holding this job open for a model. */
            void import("./services/expense-ai-service").then((m) => m.readPayments()).catch((e) => console.error("Expense AI: read after Tally failed:", e instanceof Error ? e.message : e));
            return r;
          },
          triggeredById,
        ),
      ];
    case "erp-alerts":
      return [await run("erp-alerts", erpAlertsStep, triggeredById)];
    case "website-review-expiry":
      return [await run("website-review-expiry", websiteReviewExpiryStep, triggeredById)];
    case "regular-bills":
      return [await run("regular-bills", regularBillsStep, triggeredById)];
    case "expense-approval-reminders":
      return [await run("expense-approval-reminders", expenseApprovalRemindersStep, triggeredById)];
    case "expense-ai":
      return [await run("expense-ai", expenseAiStep, triggeredById)];
    case "accounts-sla":
      return [await run("accounts-sla", accountsSlaStep, triggeredById)];
    case "feedback-fixes":
      return [await run("feedback-fixes", feedbackFixesStep, triggeredById)];
    case "error-fixes":
      return [await run("error-fixes", errorFixesStep, triggeredById)];
    case "price-lists-supersede":
      return [await run("price-lists-supersede", priceListsSupersedeStep, triggeredById)];
    case "locker-reminders":
      return [await run("locker-reminders", lockerRemindersStep, triggeredById)];
    case "price-books-morning":
      return [await run("price-books-morning", priceBooksMorningStep, triggeredById)];
    case "price-overrides-sync":
      return [await run("price-overrides-sync", priceOverridesSyncStep, triggeredById)];
    case "bank-statement-pdfs":
      return [await run("bank-statement-pdfs", bankPdfStep, triggeredById)];
    case "ai-assistant-watch":
      return [await run("ai-assistant-watch", connectorWatchStep, triggeredById)];
    case "hrms-leave-credit":
      return [
        await run("hrms-leave-credit", async () => {
          const { runMonthlyLeaveCredit } = await import("./hrms/jobs");
          const r = await runMonthlyLeaveCredit();
          return { recordsAffected: r.created, detail: `${r.created} credits written` };
        }, triggeredById),
      ];
    case "erp-inbox":
      return [await run("erp-inbox", erpInboxStep, triggeredById)];
    case "erp-cycle-counts":
      return [await run("erp-cycle-counts", erpCycleCountStep, triggeredById)];
    case "erp-levels-plan":
      /* By hand it always runs: somebody asked. */
      return [await run("erp-levels-plan", () => erpLevelsPlanStep({ dryRun: options.dryRun, force: true, userId: triggeredById ?? null }), triggeredById)];
    case "erp-dispatch-transports":
      return [await run("erp-dispatch-transports", erpDispatchTransportsStep, triggeredById)];
    case "order-tracking-sync":
      return [await run("order-tracking-sync", orderTrackingSyncStep, triggeredById)];
    case "order-tracking-backfill":
      return [await run("order-tracking-backfill", orderTrackingBackfillStep, triggeredById)];
    case "recompute-order-holds":
      return [await run("recompute-order-holds", orderHoldsStep, triggeredById)];
    case "erp-book-sync":
      return [
        await run(
          "erp-book-sync",
          async () => {
            const { erpOrdersLive, syncAllBookOrders } = await import("./erp/book");
            if (!(await erpOrdersLive())) return { recordsAffected: 0, detail: "the ERP does not take the orders yet (erp.orders.live is off) — nothing written" };
            const n = await syncAllBookOrders();
            const holds = await (await import("./recompute")).recomputeOrderSystemHolds();
            return { recordsAffected: n, detail: `${n} ERP orders in the book · ${holds.held} customers held off the Call Log` };
          },
          triggeredById,
        ),
      ];
    case "erp-digest":
      return [
        await run(
          "erp-digest",
          async () => {
            const { writeErpDigest } = await import("./erp/digest");
            const r = await writeErpDigest();
            return { recordsAffected: 1, detail: `${r.day} · written by ${r.servedBy}` };
          },
          triggeredById,
        ),
      ];
    case "sfg-residue-writeoff":
      return [
        await run(
          "sfg-residue-writeoff",
          async () => {
            const { writeOffSfgResidue } = await import("./erp/sfg-residue");
            const r = await writeOffSfgResidue({ dryRun: options.dryRun, byId: triggeredById ?? null });
            for (const l of r.lots) console.log(`${options.dryRun ? "would write off" : "wrote off"}: ${l.lot} ${l.product} at ${l.godown}, ${l.litres} L`);
            for (const f of r.failed) console.log(`refused: ${f.lot} — ${f.why}`);
            const litres = Math.round(r.lots.reduce((t, l) => t + l.litres, 0) * 1000) / 1000;
            return {
              recordsAffected: options.dryRun ? 0 : r.lots.length,
              detail: `${options.dryRun ? "dry run: " : ""}${r.lots.length} SFG lots under ${r.residue} L ${options.dryRun ? "would be" : ""} written off, ${litres} L in all${r.failed.length ? ` · ${r.failed.length} refused` : ""}`.replace("  ", " "),
            };
          },
          triggeredById,
        ),
      ];
    case "erp-own-company-names":
      return [
        await run(
          "erp-own-company-names",
          async () => {
            const { clearOwnCompanyNames } = await import("./erp/profile-seed");
            const r = await clearOwnCompanyNames({ dryRun: options.dryRun });
            for (const c of r.cleared) console.log(`${options.dryRun ? "would clear" : "cleared"}: ${c.name}${c.city ? `, ${c.city}` : ""} (was "${c.was}")`);
            for (const c of r.leftAlone) console.log(`left for a person: ${c.name} (company name "${c.was}", not from the sheet)`);
            return {
              recordsAffected: options.dryRun ? 0 : r.cleared.length,
              detail: `${options.dryRun ? "dry run: " : ""}${r.cleared.length} customers ${options.dryRun ? "would have" : "had"} our own company cleared from their company name · ${r.leftAlone.length} left for a person`,
            };
          },
          triggeredById,
        ),
      ];
    case "erp-seed-profiles":
      return [
        await run(
          "erp-seed-profiles",
          async () => {
            const { seedErpCustomerProfiles } = await import("./erp/profile-seed");
            const r = await seedErpCustomerProfiles();
            return {
              recordsAffected: r.created + r.filled,
              detail: `${r.matched} sheet parties matched · ${r.created} profiles created · ${r.filled} filled · ${r.customersFilled} customers given an email or company name · ${r.refAdded} reference values added`,
            };
          },
          triggeredById,
        ),
      ];
    case "erp-packing-import":
      return [
        await run(
          "erp-packing-import",
          async () => {
            const { importPackingFromMahekPlus, packingImportSummary } = await import("./erp/packing-import");
            const r = await importPackingFromMahekPlus({ dryRun: !!options.dryRun, userId: triggeredById });
            const lines = [
              packingImportSummary(r),
              ...r.noSku.map((x) => `  no SKU: Product ID ${x.productIdOnSheet} (${x.name}) — row ${x.row}`),
              ...r.unknownCan.map((x) => `  unknown Can Use: "${x.canUse}" on ${x.sku} — row ${x.row}`),
              ...r.unknownBoxType.map((x) => `  unknown Box Type: "${x.boxType}" on ${x.sku} — row ${x.row}`),
              ...r.conflicting.map((x) => `  disagrees: Product ID ${x.productIdOnSheet} on ${x.sku}, Product ID ${x.keptFrom} used — row ${x.row}`),
            ];
            return { recordsAffected: r.applied ? r.materialsCreated.length + r.packingSet.length : 0, detail: lines.join("\n") };
          },
          triggeredById,
        ),
      ];
    case "project-sheet":
      return [await runProjection(triggeredById, options)];
    case "revert-sheet-paid":
      return [await runRevertSheetPaid(triggeredById, options)];
    case "sheet-lot-costing":
      return [await runSheetLotCosting(triggeredById, options)];
    case "sheet-extra-expenses":
      return [await runSheetExtraExpenses(triggeredById, options)];
    case "hrms-seal-ids":
      return [
        await run(
          "hrms-seal-ids",
          async () => {
            const { sealStoredIds, sealReportLine } = await import("./hrms/services/seal-ids-backfill");
            const r = await sealStoredIds({ dryRun: options.dryRun });
            return { recordsAffected: r.dryRun ? 0 : r.employees, detail: sealReportLine(r) };
          },
          triggeredById,
        ),
      ];
    case "person-ids-backfill":
      return [
        await run(
          "person-ids-backfill",
          async () => {
            const { backfillPersonIds, backfillReport } = await import("./services/person-ids-backfill");
            const counts = await backfillPersonIds({ dryRun: options.dryRun });
            const filled = counts.reduce((n, c) => n + c.filled, 0);
            return { recordsAffected: options.dryRun ? 0 : filled, detail: backfillReport(counts, !!options.dryRun) };
          },
          triggeredById,
        ),
      ];
    case "attachments-to-bucket":
      return [
        await run(
          "attachments-to-bucket",
          async () => {
            const { moveAttachments, attachmentMoveReport } = await import("./services/attachment-move");
            const r = await moveAttachments({ clear: options.clear, after: options.after });
            return { recordsAffected: options.clear ? r.cleared : r.copied, detail: attachmentMoveReport(r, !!options.clear) };
          },
          triggeredById,
        ),
      ];
    case "hrms-for-everyone":
      /* EVERYBODY HOLDS HRMS (the Access dialog's starting draft). Accounts made before that
         rule get it here, at associate level; unlinked and inactive ones are counted, not guessed. */
      return [
        await run(
          "hrms-for-everyone",
          async () => {
            const { hrmsForEveryone, hrmsForEveryoneReport } = await import("./services/hrms-for-everyone");
            const r = await hrmsForEveryone({ dryRun: options.dryRun });
            for (const p of r.granted) console.log(`${options.dryRun ? "would grant" : "granted"}: ${p.name}`);
            for (const n of r.skipped.unlinked) console.log(`not linked to an HRMS record: ${n}`);
            for (const n of r.skipped.inactiveRecord) console.log(`HRMS record not active: ${n}`);
            return { recordsAffected: options.dryRun ? 0 : r.granted.length, detail: hrmsForEveryoneReport(r, !!options.dryRun) };
          },
          triggeredById,
        ),
      ];
    case "access-screens-backfill":
      /* THE SCREEN MODEL OF ACCESS, written beside today's grants; a written grant is answered from its
         ticks. A grant that would lose anything on a screen still held is refused and listed, never written. */
      return [
        await run(
          "access-screens-backfill",
          async () => {
            const { accessScreensBackfill, accessScreensBackfillReport } = await import("./services/access-screens-backfill");
            const r = await accessScreensBackfill({ dryRun: options.dryRun });
            for (const x of r.refused) console.log(`REFUSED ${x.name} · ${x.app}: would lose ${x.diff.lost.join(", ")}`);
            for (const x of r.noted) {
              const d = x.diff;
              const parts = [
                d.gained.length ? `gains ${d.gained.join(", ")}` : "",
                d.screensAdded.length ? `opens ${d.screensAdded.join(", ")}` : "",
                d.lostWithScreen.length ? `goes with a screen left out: ${d.lostWithScreen.join(", ")}` : "",
              ].filter(Boolean);
              console.log(`${x.name} · ${x.app}: ${parts.join(" · ")}`);
            }
            return { recordsAffected: options.dryRun ? 0 : r.converted, detail: accessScreensBackfillReport(r, !!options.dryRun) };
          },
          triggeredById,
        ),
      ];
    case "trash-lead-twins":
      return [await runTrashLeadTwins(triggeredById, options)];
    case "identity-check":
      return [await run("identity-check", () => identityCheckStep(options.dryRun), triggeredById)];
    case "provision-team":
      return [await runTeamProvision(triggeredById, options)];
    case "backfill-timeline":
      return [await runBackfillTimeline(triggeredById)];
    case "wa-reply-media":
      return [await runReplyMedia(triggeredById)];
    case "hrms-sync":
    case "hrms-reparse":
      return [await runEmployeeSync(job, triggeredById)];
    case "field-activity-append":
      return [await runFieldActivitySync(triggeredById, "append")];
    case "field-activity-sync":
      return [await runFieldActivitySync(triggeredById, "reconcile")];
    case "field-activity-project":
      return [await runFieldActivityProjection(triggeredById)];
    case "field-activity-rematch":
      return [await runFieldActivityRematch(triggeredById)];
    case "field-activity-reparse":
      return [await runFieldActivityReparse(triggeredById)];
    case "customer-master-sync":
      return [await runCustomerMasterSync(triggeredById)];
    case "customer-master-project":
      return [await runCustomerMasterProjection(options)];
    case "call-intel-train":
      return [await runCallIntelTraining(triggeredById)];
    case "call-intel-eval":
      return [
        await run(
          "call-intel-eval",
          async () => {
            const { evaluateCallAssistant } = await import("@/lib/services/call-intel-service");
            const limit = Math.min(500, Math.max(1, Number(options.limit ?? 80) || 80));
            const r = await evaluateCallAssistant({ limit });
            const pct = (n: number) => `${Math.round(n * 100)}%`;
            const lines = [
              `${r.calls} logged calls read; the model answered on ${r.readByModel}.`,
              `Suggested outcome matched what was logged: ${pct(r.outcomeAgreement)}.`,
              `Filled with confidence on ${r.confident} — right on ${pct(r.confidentAgreement)} of those. Asked the telecaller on ${r.asked}.`,
              `Sure of the outcome on ${r.outcomeSure} — right on ${r.outcomeSure ? pct(r.outcomeSureRight / r.outcomeSure) : "-"}. Asked which outcome on ${r.askedWhich}.`,
              `The logged outcome was the suggestion or one of the offered choices on ${pct(r.calls ? r.inChoices / r.calls : 0)}.`,
              ...Object.entries(r.byOutcome).map(([o, v]) => `  ${o}: ${v.agreed}/${v.calls}`),
              ...r.misses.slice(0, 15).map((m) => `  miss — logged ${m.logged}, suggested ${m.suggested ?? "nothing"} (${m.state ?? "-"}): ${m.note}`),
            ];
            return { recordsAffected: r.calls, detail: lines.join("\n") };
          },
          triggeredById,
        ),
      ];
    default:
      throw new Error(`Unknown job "${job}".`);
  }
}

export async function recentJobRuns(limit = 30) {
  return db
    .select()
    .from(jobRuns)
    .orderBy(sql`${jobRuns.startedAt} desc`)
    .limit(limit);
}

/* ------------------------------------------------------- the order sheet */

/**
 * Three schedules over one sheet, because a spreadsheet offers no way to ask
 * what changed:
 *
 *   sheet-append     every few minutes — reads only past the highest row seen
 *   sheet-reconcile  nightly — the whole tab, hash-compared, catches edits
 *                    and rows that have gone
 *   sheet-reparse    by hand — re-reads nothing, re-parses what is stored
 *
 * Append cannot see an edit to an existing row and reconcile can, which is why
 * both exist rather than one compromise between them. Running append alone
 * would mean a corrected figure never arrives; running reconcile at append's
 * frequency would read two million cells every few minutes to find nothing.
 */
async function runSheetSync(
  job: "sheet-append" | "sheet-reconcile" | "sheet-reparse",
  triggeredById?: string,
): Promise<JobResult> {
  const mode = job.replace("sheet-", "") as SyncMode;
  return run(
    job,
    async () => {
      const outcome = await syncOrderSheet({
        source: "order_details",
        spreadsheetId: orderSheetId(),
        tabTitle: orderTabTitle(),
        mode,
        triggeredById,
      });

      return {
        recordsAffected: outcome.rowsCreated + outcome.rowsUpdated,
        detail: outcome.detail,
      };
    },
    triggeredById,
  );
}

/**
 * The Payment Status tab. Always a full reconcile: unlike orders, a payment
 * row's whole purpose is to CHANGE after it is written — Pending becomes
 * Received weeks later, in place, on a row that was created long ago. An
 * append run reads only new rows and would never see it.
 */
async function runPaymentSync(triggeredById?: string): Promise<JobResult> {
  return run(
    "sheet-payments",
    async () => {
      const outcome = await syncPaymentSheet({
        source: "payment_status",
        spreadsheetId: orderSheetId(),
        tabTitle: paymentTabTitle(),
        mode: "reconcile",
        triggeredById,
      });
      return {
        recordsAffected: outcome.rowsCreated + outcome.rowsUpdated,
        detail: outcome.detail,
      };
    },
    triggeredById,
  );
}

/* -------------------------------------------------- the employee sheet */

/**
 * The employee master, kept level with the Employee Details tab.
 *
 * One job and not three. The order sheet needs a cheap append and an expensive
 * reconcile because it is heading for thirty thousand rows; this tab is a
 * company's payroll, so a full compare is a single API call and the hashes
 * make an unchanged sheet cost no writes at all. That makes reconcile
 * affordable at the frequency append would have run at — and it is the only
 * mode that sees a salary corrected, a leaver marked Inactive, or a row
 * deleted. Watching for new rows alone would miss all three.
 *
 * `hrms-reparse` touches Google not at all and re-reads what is stored. It is
 * the one to run after a date-reading rule is corrected.
 */
async function runEmployeeSync(
  job: "hrms-sync" | "hrms-reparse",
  triggeredById?: string,
): Promise<JobResult> {
  return run(
    job,
    async () => {
      const outcome = await syncEmployeeSheet({
        spreadsheetId: employeeSheetId(),
        mode: job === "hrms-reparse" ? "reparse" : "reconcile",
        triggeredById,
      });

      return {
        recordsAffected: outcome.rowsCreated + outcome.rowsUpdated,
        detail: outcome.detail,
      };
    },
    triggeredById,
  );
}

/* ------------------------------------------------- field salesman activity
 * The Activity tab of a defunct prior system ("Mahek EMP 2.0") — reachable
 * live once the service account was confirmed to hold Viewer on it, so this
 * is a cadence now, on the same append/reconcile split the order sheet uses:
 * `field-activity-append` every few minutes, cheap, watermark-only;
 * `field-activity-sync` (reconcile) once a day, a full hash-compare that
 * catches an edited or withdrawn row — a 33,000-row tab read on every tick
 * would cost API quota for nothing an append run would ever see change. The
 * one-time backfill (`scripts/import-field-activity-csv.ts`) that seeded this
 * table before live access existed shares the same staging/matching code
 * through the sync service's own `reader` seam.
 *
 * `field-activity-project` is separate from the sync on purpose: a batch is
 * visible in the staging table before it is believed onto a customer's
 * shared timeline, the same discipline `sheetSyncRuns.feedsCrm` states for
 * the order sheet — here decided per row (a real matched customer) rather
 * than per batch.
 */
async function runFieldActivitySync(
  triggeredById: string | undefined,
  mode: SyncMode,
): Promise<JobResult> {
  return run(
    mode === "append" ? "field-activity-append" : "field-activity-sync",
    async () => {
      const outcome = await syncFieldActivitySheet({
        spreadsheetId: fieldActivitySheetId(),
        tabTitle: FIELD_ACTIVITY_TAB,
        mode,
        triggeredById,
      });
      /* The daily full read also re-reads every stored DATE, because the hash
         compare above rewrites only rows whose cells changed and a row read
         the wrong way round is otherwise wrong for ever. Cheap: no Google,
         and it writes only rows whose answer moved. */
      const dates = mode === "reconcile" ? await reparseFieldActivityDates() : null;
      return {
        recordsAffected: outcome.rowsCreated + outcome.rowsUpdated + (dates?.moved ?? 0),
        detail: outcome.detail + (dates?.moved ? `; ${dates.moved} stored dates re-read` : ""),
      };
    },
    triggeredById,
  );
}

/**
 * Re-read every stored activity date in the order its own read was written —
 * see `reparseFieldActivityDates`. The one to run when the READING of a date
 * changed rather than the sheet.
 */
async function runFieldActivityReparse(triggeredById?: string): Promise<JobResult> {
  return run(
    "field-activity-reparse",
    async () => {
      const r = await reparseFieldActivityDates();
      return {
        recordsAffected: r.moved,
        detail:
          `${r.scanned} rows re-read (${r.orders.dmy} day-first, ${r.orders.mdy} month-first) · ` +
          `${r.moved} dates corrected · ${r.nowUnreadable} unreadable · ${r.timelineMoved} timeline entries moved`,
      };
    },
    triggeredById,
  );
}

async function runCustomerMasterSync(triggeredById?: string): Promise<JobResult> {
  return run(
    "customer-master-sync",
    async () => {
      const outcome = await syncCustomerMasterSheet({ triggeredById });
      return {
        recordsAffected: outcome.rowsCreated + outcome.rowsUpdated,
        detail: outcome.detail,
      };
    },
    triggeredById,
  );
}

/**
 * Publishing the shop master into `customers`.
 *
 * `--dry-run` is offered for the same reason the sheet-paid revert offers it:
 * a count read before the fact is the only review a run of this size gets, and
 * this one creates thousands of rows rather than deleting them.
 */
async function runCustomerMasterProjection(options: JobOptions): Promise<JobResult> {
  return run(
    "customer-master-project",
    async () => {
      const result = await projectCustomerMaster({ dryRun: options.dryRun });
      return {
        recordsAffected: result.created + result.updated,
        detail: result.detail,
      };
    },
    undefined,
  );
}

/**
 * Ask again who these rows belong to. Google is not touched — see
 * `rematchFieldActivitySalesmen`, and `taken-order-reparse` beside it for the
 * rule this follows: a hash-driven sync never re-reads an unchanged row, so a
 * changed READING only lands when something goes and asks.
 */
async function runFieldActivityRematch(triggeredById?: string): Promise<JobResult> {
  return run(
    "field-activity-rematch",
    async () => {
      const r = await rematchFieldActivitySalesmen();
      const c = await rematchFieldActivityCustomers();
      const p = await projectFieldActivityTimeline();
      return {
        recordsAffected: r.matched + c.moved,
        detail:
          `${r.scanned} rows re-read · ${r.matched} matched to a salesman · ${r.ambiguous} ambiguous · ${r.stillUnmatched} belong to nobody with an account · ` +
          `shops: ${c.matched} linked, ${c.ambiguous} need review, ${c.unmatched} not on MahekOne, ${c.moved} changed, ${c.timelineRemoved} wrong timeline entries removed, ${p.written} written`,
      };
    },
    triggeredById,
  );
}

async function runFieldActivityProjection(triggeredById?: string): Promise<JobResult> {
  return run(
    "field-activity-project",
    async () => {
      const result = await projectFieldActivityTimeline();
      return {
        recordsAffected: result.written,
        detail:
          `${result.written} timeline entries written from ${result.scanned} matched rows` +
          (result.skipped ? `, ${result.skipped} already had one` : ""),
      };
    },
    triggeredById,
  );
}

/**
 * The Taken Order tab: orders as the team types them, before dispatch.
 *
 * Reconcile only, for the payment tab's reason rather than the party tab's. A
 * row here exists in order to change after it is written — `Hold From Office`
 * becomes `Ready` days later, in place — and an append run, which reads only
 * past the highest row it has seen, would never witness a single release.
 *
 * It ends by rebuilding `customers.activeInOrderSystem`, which is what the
 * calling queue suppresses on. That is the point of the job; landing the rows
 * is how it gets there.
 *
 * `taken-order-reparse` touches Google not at all and re-reads what is stored.
 * It is the one to run after the meaning of a status changes — the hashes make
 * an unchanged sheet free, which is exactly wrong when it is the rule that
 * moved rather than the rows.
 */
async function runTakenOrderSync(
  job: "taken-order-sync" | "taken-order-reparse",
  triggeredById?: string,
): Promise<JobResult> {
  return run(
    job,
    async () => {
      const outcome = await syncTakenOrderSheet({
        mode: job === "taken-order-reparse" ? "reparse" : "reconcile",
        triggeredById,
      });
      return {
        recordsAffected: outcome.rowsCreated + outcome.rowsUpdated,
        detail: outcome.detail,
      };
    },
    triggeredById,
  );
}

/**
 * The customer master. Reconcile only — the list changes in place, and an
 * append run would never see a number corrected or a party marked Deactive.
 */
async function runPartySync(triggeredById?: string): Promise<JobResult> {
  return run(
    "party-sync",
    async () => {
      const outcome = await syncPartySheet({ triggeredById });
      return {
        recordsAffected: outcome.rowsCreated + outcome.rowsUpdated,
        detail: outcome.detail,
      };
    },
    triggeredById,
  );
}

/**
 * Landing the sheets is not the same as believing them, and this is the second
 * act: imported rows become customers, orders, and — only if asked — bills.
 *
 * It is a job rather than a script because production has no shell, and the
 * whole point of the last few changes is that a deployed machine can do what a
 * laptop could. It is not on any schedule: a projection assigns accounts to
 * people and can create leads, and neither should happen because a clock went
 * round.
 *
 * Order matters. Orders first, because they create the customer rows the party
 * master then fills in — running the master first would find nobody to give a
 * phone number to.
 */
async function runProjection(
  triggeredById?: string,
  options: JobOptions = {},
): Promise<JobResult> {
  return run(
    "project-sheet",
    async () => {
      let ownerId: string | null = null;
      if (options.owner) {
        const owner = await db.query.users.findFirst({
          where: eq(users.email, options.owner),
        });
        if (!owner) {
          return {
            recordsAffected: 0,
            detail: `No user with the email ${options.owner}, so nothing was assigned.`,
          };
        }
        ownerId = owner.id;
      }

      const orders = await projectSheet({
        assignToUserId: ownerId,
        includeBills: options.bills ?? false,
        reassign: options.reassign ?? false,
      });
      /* A retired Sales Party tab publishes nothing either: its staged rows are
         the last thing it said, and restating them every half hour would undo
         every seat and deactivation the office has since made in MahekOne. */
      const parties = sheetSwitches(await getConfig()).partySheetLive
        ? await projectParties({ createLeads: options.leads ?? false, leadOwnerId: ownerId })
        : { matched: 0, phonesFilled: 0, leadsCreated: 0, leadsAvailable: 0 };

      const detail =
        `customers ${orders.customers.created} new / ${orders.customers.updated} updated` +
        (orders.customers.adoptedLeads
          ? ` / ${orders.customers.adoptedLeads} leads converted rather than duplicated`
          : "") + ", " +
        `orders ${orders.orders.created} new (${orders.orders.lines} lines), ` +
        `bills ${orders.bills.skipped ? "skipped" : orders.bills.created}` +
        (orders.bills.clashed ? ` (${orders.bills.clashed} bill numbers already taken)` : "") +
        (orders.bills.unstated
          ? ` (${orders.bills.unstated} awaiting somebody to say whether they are paid)`
          : "") + ", " +
        `master matched ${parties.matched}, phones ${parties.phonesFilled}, ` +
        `leads ${parties.leadsCreated}/${parties.leadsAvailable}` +
        (options.reassign ? ", reassigned to the given owner" : "") +
        (orders.customers.unassigned
          ? `, ${orders.customers.unassigned} customers in nobody's book`
          : "");

      return {
        recordsAffected:
          orders.customers.created + orders.orders.created + parties.matched,
        detail,
      };
    },
    triggeredById,
  );
}

/**
 * Give back the outstanding that a default-settled projection wrote over.
 *
 * BY HAND, NEVER SCHEDULED. It deletes receipts, and a delete on a schedule is
 * a delete nobody reads the output of. Run `--dry-run` first: it reports the
 * count, the money and how many customers are affected while writing nothing,
 * which is the only review this gets before rows go.
 *
 * It is also not a job that should ever need running twice. The importer no
 * longer settles a bill the Payment Status tab calls unpaid, so this cleans up
 * what the old behaviour left behind rather than holding a line against it.
 */
/**
 * Leads that share a live customer's name, moved to the Lead Trash.
 *
 * BY HAND, NEVER SCHEDULED, like the revert above it: it takes leads off every
 * list, and the dry run — which names every pair — is the only review it gets.
 * Restorable from Admin Console → Trash. See `lead-twin-service.ts`.
 */
async function runTrashLeadTwins(
  triggeredById?: string,
  options: JobOptions = {},
): Promise<JobResult> {
  return run(
    "trash-lead-twins",
    async () => {
      const report = await trashLeadTwins({ dryRun: options.dryRun });
      const line = (t: LeadTwin) =>
        `  ${t.leadName} (${t.leadCity || "no town"}) → ${t.customerName} (${t.customerCity || "no town"})` +
        (t.leadOrders ? ` — lead has ${t.leadOrders} orders, LEFT` : "");
      const movable = report.twins.length - report.keptWithOrders.length;
      const head = report.dryRun
        ? `dry run — ${report.twins.length} leads share a customer's name; ${movable} would go to the trash, ` +
          `${report.keptWithOrders.length} carry orders of their own and would be left.`
        : `${report.trashed} leads moved to the trash as twins of a customer; ` +
          `${report.keptWithOrders.length} carrying orders of their own were left.`;
      const detail = [head, ...report.twins.map(line)].join("\n");
      return { recordsAffected: report.dryRun ? 0 : report.trashed, detail };
    },
    triggeredById,
  );
}

/**
 * The old order sheet's cost onto the ERP lines nobody allocated a lot to, so
 * their margin stops reading as unknown. Reads only what is stored; a dry run
 * says what it would write and writes nothing.
 */
async function runSheetLotCosting(triggeredById?: string, options: JobOptions = {}): Promise<JobResult> {
  return run(
    "sheet-lot-costing",
    async () => {
      const { backfillSheetCosting } = await import("./erp/sheet-costing");
      const r = await backfillSheetCosting({ dryRun: options.dryRun });
      const months = Object.entries(r.byMonth).sort(([a], [b]) => a.localeCompare(b)).map(([m, n]) => `${m} ${n}`).join(", ");
      const head = r.dryRun
        ? `dry run — ${r.matched} of ${r.candidates} lines without a lot match the order sheet; ${r.written} would be written.`
        : `${r.matched} of ${r.candidates} lines without a lot match the order sheet; ${r.written} written.`;
      const detail = [
        head,
        `${money(r.matchedCostPaise)} of sheet costing. ${r.ambiguous} ambiguous, ${r.unmatched} unmatched — both left without a cost.`,
        months ? `By dispatch month: ${months}` : "",
        ...r.examples,
      ].filter(Boolean).join("\n");
      return { recordsAffected: r.dryRun ? 0 : r.written, detail };
    },
    triggeredById,
  );
}

/**
 * The order sheet's "Extra Expenses" — how it recorded paid freight — onto the
 * ERP lines that carry none. Fills blanks only; a dry run writes nothing.
 */
async function runSheetExtraExpenses(triggeredById?: string, options: JobOptions = {}): Promise<JobResult> {
  return run(
    "sheet-extra-expenses",
    async () => {
      const { backfillSheetExtraExpenses } = await import("./erp/sheet-extra-expenses");
      const r = await backfillSheetExtraExpenses({ dryRun: options.dryRun });
      const head = r.dryRun
        ? `dry run — ${r.written} lines would get the sheet's extra expense (${money(r.writtenPaise)}).`
        : `${r.written} lines given the sheet's extra expense (${money(r.writtenPaise)}).`;
      const detail = [
        head,
        `${r.matched} matched the sheet of ${r.candidates} lines with none yet. ${r.onBill} already on a transport bill, ` +
          `${r.differs} carry a different ERP figure, ${r.ambiguous} ambiguous — all left as they are.`,
        ...r.examples,
      ].join("\n");
      return { recordsAffected: r.dryRun ? 0 : r.written, detail };
    },
    triggeredById,
  );
}

async function runRevertSheetPaid(
  triggeredById?: string,
  options: JobOptions = {},
): Promise<JobResult> {
  return run(
    "revert-sheet-paid",
    async () => {
      const report = await revertSheetSettledBills({ dryRun: options.dryRun });
      const restored = money(report.restoredPaise);
      const detail = report.dryRun
        ? `dry run — ${report.deleted} receipts would go, giving ${restored} of outstanding ` +
          `back to ${report.customers} customers. ${report.kept} sheet receipts would be kept.`
        : `${report.deleted} receipts deleted, ${restored} of outstanding restored to ` +
          `${report.customers} customers. ${report.kept} sheet receipts kept.`;

      // A dry run affects nothing, and saying otherwise would put a number in
      // the job log for work that never happened.
      return { recordsAffected: report.dryRun ? 0 : report.deleted, detail };
    },
    triggeredById,
  );
}

/**
 * Give the back office team logins, and hand each of them the accounts the
 * customer master says they work.
 *
 * Not scheduled, and never will be: it creates people and moves books.
 */
async function runTeamProvision(
  triggeredById?: string,
  options: JobOptions = {},
): Promise<JobResult> {
  return run(
    "provision-team",
    async () => {
      if (!options.password) {
        return {
          recordsAffected: 0,
          detail: "Give a password for the accounts this creates (&password=).",
        };
      }
      const report = await provisionBackOffice({ password: options.password });
      const made = report.people.filter((p) => p.created);
      const detail =
        `${report.people.length} named on the master` +
        (made.length ? `, ${made.length} accounts created (${made.map((m) => m.email).join(", ")})` : ", no new accounts") +
        `, ${report.assigned} records handed over (${report.assignedLeads} of them leads)` +
        `, ${report.untagged} parties tagged to nobody`;
      return { recordsAffected: report.assigned, detail };
    },
    triggeredById,
  );
}

/* ------------------------------------------------------ the shared timeline */

/**
 * Five years of telecaller calls, projected into the stream both apps read.
 *
 * The CRM writes `timeline_events` as it goes now, but everything logged
 * before it did is invisible to a salesman standing in a shop — and the whole
 * point of the stream is that he can see the telecaller rang. This is the one
 * pass that fixes the history.
 *
 * IDEMPOTENT by the natural key: one event per call row, per app, per kind, so
 * a second run inserts nothing rather than telling every shop it was rung
 * twice. That matters more here than anywhere, because a backfill is exactly
 * the sort of job somebody runs again when they are not sure the first one
 * finished.
 *
 * By hand, not scheduled. Once it has run there is nothing left for it to do,
 * and the going-forward writes are in the transactions that log the calls.
 */
/**
 * Files customers sent on WhatsApp that MahekOne holds no path to, found in
 * Wati's history. By hand it reads every such row; the hourly pass reads the
 * last two days, for a file the webhook ever delivers without its path.
 */
async function runReplyMedia(triggeredById?: string, sinceDays?: number): Promise<JobResult> {
  return run(
    "wa-reply-media",
    async () => {
      const r = await backfillReplyMedia(sinceDays);
      return {
        recordsAffected: r.found,
        detail: `${r.found} of ${r.looked} files found again, across ${r.numbers} ${r.numbers === 1 ? "number" : "numbers"}.`,
      };
    },
    triggeredById,
  );
}

async function runBackfillTimeline(triggeredById?: string): Promise<JobResult> {
  return run(
    "backfill-timeline",
    async () => {
      const BATCH = 500;
      let scanned = 0;
      let written = 0;
      let cursor: string | null = null;

      /* Keyset paging on the id, not offset: the table grows underneath a long
         run, and an offset silently skips rows when it does. */
      for (;;) {
        const rows: Array<{
          id: string;
          customerId: string;
          userId: string;
          interactionType: string;
          outcome: string | null;
          notes: string | null;
          startedAt: Date;
        }> = await db
          .select({
            id: calls.id,
            customerId: calls.customerId,
            userId: calls.userId,
            interactionType: calls.interactionType,
            outcome: calls.outcome,
            notes: calls.notes,
            startedAt: calls.startedAt,
          })
          .from(calls)
          .where(cursor ? gt(calls.id, cursor) : undefined)
          .orderBy(calls.id)
          .limit(BATCH);

        if (!rows.length) break;
        scanned += rows.length;
        cursor = rows[rows.length - 1].id;

        written += await writeTimelineEvents(
          db,
          rows.map((row) => ({
            customerId: row.customerId,
            eventType: CRM_EVENT.call,
            sourceApp: "crm" as const,
            sourceRecordId: row.id,
            // When the call HAPPENED. `started_at` is the timestamp, carrying
            // its own zone — nothing here truncates it to a date.
            occurredAt: row.startedAt,
            actorUserId: row.userId,
            summary: callTimelineSummary(row),
          })),
        );

        if (rows.length < BATCH) break;
      }

      const skipped = scanned - written;
      return {
        recordsAffected: written,
        detail:
          `${scanned} calls read, ${written} projected into the timeline` +
          (skipped > 0 ? `, ${skipped} already there` : ""),
      };
    },
    triggeredById,
  );
}

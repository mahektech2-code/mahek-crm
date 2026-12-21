import { NextResponse } from "next/server";
import { bearerMatches } from "@/lib/bearer";
import { runJob, type JobName } from "@/lib/jobs";
import { SyncAlreadyRunningError } from "@/lib/services/sheet-sync-core";

/* ---------------------------------------------------------------------------
 * The order sheet's only trigger on a deployed machine.
 *
 * The three sync jobs were CLI-only, which is fine on a laptop and useless on
 * Vercel — there is no shell there, so nothing has ever imported an order into
 * production. This is what makes the schedule reachable.
 *
 * Which job runs is a query parameter rather than three routes, because they
 * are one job with three appetites and a caller reads better naming the mode
 * than the path:
 *
 *   ?mode=append      only past the highest row seen. Cheap, every few minutes.
 *   ?mode=reconcile   the whole tab, hash-compared. Catches edits and deletions.
 *   ?mode=payments    the Payment Status tab, always a full compare — a payment
 *                     row's whole purpose is to change in place long after it
 *                     was written, which an append run would never see.
 *   ?mode=taken       the Taken Order tab — orders as the team types them,
 *                     before dispatch. Always a full compare, for the payments
 *                     reason: a row's status changes in place long after it is
 *                     written, and that change is the whole signal. It ends by
 *                     rebuilding which customers are held from order calls.
 *   ?mode=parties     the customer master. Where the phone numbers come from.
 *   ?mode=project     turn what has landed into customers, orders and — only
 *                     when asked — bills. Takes &owner=, &leads=1, &bills=1,
 *                     and &reassign=1 to move customers that already exist.
 *   ?mode=hourly      the hourly cycle: the salesman score for this month,
 *                     the MBOS sweeps and escalations, the complaint SLA.
 *                     Read by the handset rather than derived there, so an
 *                     hour is the most a phone is ever behind the ledger.
 *   ?mode=top-customers
 *                     the monthly Top customers report, from its own cron line
 *                     at 10:00 IST on the 1st. Idempotent — a month already
 *                     generated is left alone.
 *   ?mode=punch-out-reminders
 *                     a notification to anybody still punched in from
 *                     `mbos.attendance.punchOutPromptHour`, and a second
 *                     later. Half-hourly, from the cycle.
 *   ?mode=mbos-outbox-watch
 *                     phones whose last report said records were waiting: a
 *                     silent push to the quiet ones, and the salesman and his
 *                     manager told once the oldest has waited too long.
 *                     Half-hourly, from the cycle.
 *   ?mode=nightly     rebuilds every derived value. Nothing else does: buying
 *                     cycles, the inactive watch, follow-up stages and slow
 *                     payers are caches, and on a deployment with no cron they
 *                     stay at whatever the last import left them — an empty
 *                     Inactive Watch reads as "nobody has gone quiet" when it
 *                     means "nothing has looked".
 *   ?mode=team        gives the back office team logins and hands each of them
 *                     the accounts the master says they work. Takes &password=
 *                     for the accounts it creates — never for existing ones.
 *   ?mode=field-activity            the Activity tab of the OTHER workbook
 *                     ("Mahek EMP 2.0"), watermark-only. Cheap, every few
 *                     minutes, same reasoning as ?mode=append.
 *   ?mode=field-activity-reconcile  the whole Activity tab, hash-compared —
 *                     tens of thousands of rows, so once a day rather than
 *                     every tick, the same trade the order sheet makes.
 *   ?mode=field-activity-project    matched rows onto the shared timeline.
 *
 * `reparse` is deliberately NOT reachable here. It re-reads stored rows after
 * somebody corrects a parsing rule, which is a decision a person makes with a
 * deploy, not something a schedule should do on its own.
 *
 * NOTHING SCHEDULES THIS. Vercel Cron is a paid feature and this account is on
 * the free plan, so there are no cron entries — the route exists and has to be
 * called: by hand, by a GitHub Action, or by any external scheduler holding the
 * secret. Left uncalled the sheet is read only when somebody asks, which is a
 * choice worth knowing about rather than a gap to discover from stale figures.
 *
 * It is not open. A caller sends `Authorization: Bearer $CRON_SECRET`, and
 * without a secret configured the route refuses rather than running — an
 * endpoint that pulls a company's order book into the database on request is
 * not a default anybody should get by forgetting a variable.
 * ------------------------------------------------------------------------- */

// A sheet read and a batch of writes: never cached, never prerendered.
export const dynamic = "force-dynamic";

/** A long reconcile is minutes of work, not the default ten seconds. */
export const maxDuration = 300;

const JOBS: Record<string, JobName> = {
  append: "sheet-append",
  reconcile: "sheet-reconcile",
  payments: "sheet-payments",
  taken: "taken-order-sync",
  parties: "party-sync",
  project: "project-sheet",
  team: "provision-team",
  "field-activity": "field-activity-append",
  "field-activity-reconcile": "field-activity-sync",
  "field-activity-project": "field-activity-project",
  /* Re-read who the stored rows belong to, without touching Google. The
     counterpart of `sheet-reparse`: a hash-driven sync never revisits an
     unchanged row, so a salesman who got a MahekOne account after the import
     never gets matched to the rows that are plainly his. */
  "field-activity-rematch": "field-activity-rematch",
  /* Re-read every stored activity DATE in its own read's order — a row read
     month-first from a day-first workbook is otherwise wrong for ever. */
  "field-activity-reparse": "field-activity-reparse",
  // The derived values: buying cycles, the inactive watch, follow-up stages,
  // slow payers, bill statuses, today's queue snapshot.
  nightly: "nightly",
  /*
   * THE HOURLY CYCLE, WHICH HAD NO DOOR AND THEREFORE NEVER RAN.
   *
   * `runHourly` has existed since the MBOS module shipped and nothing could
   * reach it: not this map, not `sheet-sync.sh`, not the crontab. Everything
   * inside it was documented as hourly and was in fact running never — the
   * attendance selfie sweep that makes `selfieRetentionHours` mean anything,
   * the MBOS escalations, the unconfirmed-WhatsApp sweep, the complaint SLA,
   * and the salesman score the handset reads instead of deriving.
   *
   * Nothing looked broken, which is why it lasted: every one of those also has
   * a nightly path or no visible failure mode, so the only symptom was a phone
   * showing yesterday's figures and a retention window that was a day and a
   * half rather than three days.
   */
  hourly: "hourly",
  /* Every half hour from the cycle, so a reminder due at six is sent by seven
     minutes past rather than at ten to seven. Cheap outside the evening: it
     answers from the clock before it reads a row. */
  "punch-out-reminders": "punch-out-reminders",
  "top-customers": "top-customers-report",
  /* TallyPrime, read-only, over Tailscale. Rides the half-hourly cycle; outside
     office hours it finds the PCs off and records that in a second. */
  "tally-sync": "tally-sync",
  /* Phones still holding unsent records: wake the quiet ones, tell people
     past the alert hours. Rides the half-hourly cycle. */
  "mbos-outbox-watch": "mbos-outbox-watch",
  /* By hand, once, after a bucket is configured: the files already in the
     database, copied across and read back. &after= carries on from where the
     last call stopped. Only &clear=1 deletes, and only what the bucket is
     proven to hold. */
  "attachments-to-bucket": "attachments-to-bucket",
};

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return NextResponse.json(
      { ok: false, error: "CRON_SECRET is not set, so this endpoint is closed." },
      { status: 503 },
    );
  }
  if (!bearerMatches(request.headers.get("authorization"), secret)) {
    return NextResponse.json({ ok: false, error: "Not authorised." }, { status: 401 });
  }

  const mode = new URL(request.url).searchParams.get("mode") ?? "append";
  const job = JOBS[mode];
  if (!job) {
    return NextResponse.json(
      { ok: false, error: `Unknown mode "${mode}". Use one of: ${Object.keys(JOBS).join(", ")}.` },
      { status: 400 },
    );
  }

  // Only the projection reads these, and only because both are decisions
  // somebody has to make rather than defaults worth inheriting: who the
  // imported customers answer to, and whether parties that have never ordered
  // become somebody's calling list.
  const params = new URL(request.url).searchParams;
  const options = {
    owner: params.get("owner") ?? undefined,
    leads: params.get("leads") === "1",
    bills: params.get("bills") === "1",
    reassign: params.get("reassign") === "1",
    password: params.get("password") ?? undefined,
    clear: params.get("clear") === "1",
    after: params.get("after") ?? undefined,
  };

  try {
    const [result] = await runJob(job, undefined, options);
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    /*
     * Already running is not a failure, and a scheduler must not read it as
     * one. Two overlapping calls are the ordinary result of a slow run and a
     * fixed interval; the right response is to leave the first one alone.
     * 409 rather than 500 so a workflow can pass on it deliberately instead
     * of alerting somebody at two in the morning about a sync that was
     * working perfectly.
     */
    if (e instanceof SyncAlreadyRunningError) {
      return NextResponse.json(
        { ok: false, skipped: "already_running", since: e.since, error: e.message },
        { status: 409 },
      );
    }
    // The job row already carries the failure; this is what the cron log sees.
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}

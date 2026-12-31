import { isShortFunnel } from "@/lib/engines/lead-gates";
import "server-only";
import { tourMealsFrom, tripDates } from "@/lib/services/tour-trip-service";
import { refreshTripDays } from "@/lib/services/expense-submit-service";
import { reconcileContacts } from "@/lib/services/customer-contact-service";
import { followAliases } from "@/lib/services/customer-alias-service";
import { saveFailureCause, saveFailureMessage } from "@/lib/mbos/hold-rules";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { holidayAppliesSql } from "@/lib/holiday-sql";
import { z } from "zod";
import { db } from "@/db";
import {
  appAccess,
  thirdPartyActivities,
  attachmentParentEnum,
  attachments,
  auditLog,
  bills,
  callAiDrafts,
  complaints,
  customerAmChanges,
  customerDistributors,
  distributorProfiles,
  customers,
  syncConflicts,
  mbosApprovals,
  mbosAttendanceDays,
  mbosHomePins,
  mbosConflicts,
  mbosDevices,
  mbosExpenseDays,
  mbosExpenses,
  mbosTravelLegs,
  mbosTravelModes,
  mbosActivityLocations,
  mbosJourneyPlans,
  mbosDeletions,
  mbosJourneyStops,
  mbosCompetitorRecords,
  mbosDocuments,
  mbosInternalNotes,
  leadVerificationCorrections,
  leadStageTransitions,
  mbosLeadValidations,
  mbosLeaveRequests,
  mbosTours,
  mbosTerritoryRequests,
  mbosSamples,
  sampleFeedback,
  mbosSyncReceipts,
  mbosTaskCampaigns,
  mbosTasks,
  mbosTodos,
  mbosVisits,
  notifications,
  orders,
  orderChangeRequests,
  paymentReceipts,
  payments,
  products,
  users,
  type OrderLine,
} from "@/db/schema";
import { MBOS_EVENT, writeTimelineEvent, type TimelineWriter } from "../timeline";
import { APP_TIMEZONE, calendarDate } from "../business-date";
import { DEAD_NO_NEW_ORDERS } from "../customer-status";
import { activityById, isThirdPartyShop, mayTakeReceipt, recordThirdPartyActivity } from "../services/third-party-activity";
import { qualifyLead } from "../services/lead-qualification-service";
import { canVerifyLeadById, orgDesignatedGate, qualificationCollectorRefusal } from "../services/lead-verifier";
import { requestOf } from "../services/lead-prospect-request-service";
import { QUALIFICATION_ANSWER_KEYS, qualificationAnswerFault } from "../engines/lead-gates";
import {
  openQualificationAfterVerification,
  recordReviewVoid,
  sampleEligibility,
  settleQualificationState,
} from "../services/lead-qualification-flow-service";
import { latestReopen } from "../services/lead-reopen-service";
import { gstinChangeClear, materialOf, reviewVoidPatch } from "../lead-review-void";
import { convertLeadOnInvoicedOrder } from "../services/lead-conversion-service";
import { moveLeadForSample } from "../services/sample-stage";
import { markProspectReturned, submitProspect } from "../services/lead-submit-service";
import { canDecideProspect, prospectVerificationRefusal, verificationStageRefusal } from "../services/prospect-verifier";
import { closeSampleTasks, openSampleReviewTaskIds } from "../mbos-jobs";
import { orderCountsSql } from "../order-status";
import { ratesForCustomer } from "../services/price-list-service";
import { judgeFieldOrderPrices, pricedFromList, type OfficeRate } from "../engines/order-price-authority";
import { canAny, grantingHat, hatsFor } from "../access-control";
import { handsetSampleRefusal } from "../sales-gate";
import { deadFactsFor } from "../services/lead-dead-service";
import { DEAD_REFUSAL } from "../lead-dead";
import {
  applyLeadStageMove,
  evaluateLeadStageMove,
  leadGateInput,
  leadRow,
  StageAlreadyMoved,
} from "../services/lead-service";
import {
  COMMUNICATION_ACTIONS,
  isVerificationFinding,
  VERIFICATION_FAILED_CODE,
} from "../lead-labels";
import {
  foldStage,
  isUndecidedSuspect,
  ladderFor,
  nextStage,
  plantableStage,
} from "../engines/lead-ladder";
import type { LeadSalesType, LeadStage } from "../lead-labels";
import { getConfig } from "../config/store";
import { financialYearOf } from "../financial-year";
import { metresBetween } from "../geo";
import { today, recomputeOutstanding, recomputeLastContact, salesManagerForOwner } from "../recompute";
import { ALLOCATION_KEYS, allocate, type AllocatableBill } from "../engines/allocation";
import { planFieldCollection } from "../engines/field-collection";
import { overdueBlockingBill } from "../engines/field-order-gates";
import { listBills } from "../services/payment-service";
import { computeHealth, type HealthFacts } from "../engines/health";
import { fileStorage } from "../storage";
import { classOfCity } from "../services/expense-policy-service";
import { ensureDay } from "../services/expense-service";
import { refreshDayMoney } from "../services/expense-submit-service";
import { transcribeSpeech } from "../dictation";
import { sniffContentType, ACCEPTED_AUDIO_TYPES } from "../file-types";
import { issueToken, verifyToken, signingKeyPresent } from "../mbos/token";
import { taskUpdateVerdict } from "../mbos/task-update-rules";
import {
  checkDeviceBinding,
  loadPrincipal,
  recordHeartbeat,
  runLoginChecks,
  buildBootstrap,
  principalBookClause,
  territoryExempt,
  type MbosPrincipal,
} from "../services/mbos-service";
import { territoriesFor } from "../services/territory-service";
import { placeIndexFor, placeShopsNow } from "../services/place-tree-service";
import { pinTrusted, placeLeadAtPin, placeNewLead } from "../territory-rules";
import { placeAtPin } from "../services/pin-place-service";
import { newNoteText, survivesConversion } from "../mbos/converted-lead-note";
import { TERRITORY_REGION_SQL } from "../territory-sql";
import {
  LEAVE_TYPES,
  type LeaveType,
  type RejectionCode,
  type SyncEntityType,
  type SyncItem,
  type SyncResult,
} from "../mbos/types";
import {
  leaveWorkingDays,
  MAX_LEAVE_SPAN_DAYS,
  type LeaveCalendar,
} from "../engines/leave";
import type { EventKey, SlotOf } from "../notification-events";
import { notifyEvent } from "../notify-event";
import { declineTour } from "@/lib/hrms/services/tour-scheduler";
import { canFor } from "@/lib/access-control";
import { managerOf, NO_MANAGER } from "@/lib/services/notification-recipients";
import {
  cleanTaskAnswers,
  expandTaskForm,
  formHasLinks,
  parseTaskForm,
  taskAnswerPhotoIds,
  taskAnswersNote,
} from "../task-form";
import { applyLinkedAnswers, linkContexts, settleLinkedTasks } from "../services/task-link-service";
import { kmSchema, litresSchema } from "../decimal-schemas";
import { stopSkipVerdict, workPredatesMove } from "../engines/field-day-rules";

/* ---------------------------------------------------------------------------
 * MBOS — every write the handset makes.
 *
 * Three rules run through the whole file.
 *
 * **A replay writes nothing.** Every item carries an `idempotencyKey`, it is
 * looked up in `mbos_sync_receipts` BEFORE anything happens, and the stored
 * response is returned verbatim — including the number the record was given.
 * On 2G in a market, "send it again because we never saw the answer" is most
 * requests, and a second receipt for one transfer is not a retry, it is money
 * the business thinks arrived twice.
 *
 * **The server re-validates what the client validated against a stale cache.**
 * The handset checked the credit limit against a book that may be hours old,
 * and against a customer accounts blocked this morning. That check is redone
 * here, and a refusal is a REJECTION with a code and a sentence — never a
 * silent drop and never a 500.
 *
 * **The numbers are allocated here, in a transaction.** Two salesmen offline
 * must never produce the same order number, which is exactly why the number is
 * not the identity: the id came from the handset, the number comes from the
 * series, and they are different things.
 * ------------------------------------------------------------------------- */

const gen = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

const rupees = (paise: number) =>
  `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;

/* ═════════════════════════════════════════════════════════════════ sign-in */

export type LoginOutcome =
  | {
      ok: true;
      accessToken: string;
      accessExpiresAt: number;
      refreshToken: string;
      refreshExpiresAt: number;
      bootstrap: Awaited<ReturnType<typeof buildBootstrap>>;
    }
  | { ok: false; status: number; step: string; error: string };

export async function mbosLogin(input: {
  mobile: string;
  password?: string;
  otp?: string;
  deviceId: string;
  deviceLabel?: string;
  platform?: string;
  appVersion?: string;
  /** The account whose unsent work is still on this handset. */
  handoverFrom?: string;
}): Promise<LoginOutcome> {
  if (!signingKeyPresent()) {
    return {
      ok: false,
      status: 503,
      step: "not_configured",
      /* The variable's name is for whoever reads the server log, not for a
         salesman standing in a shop. */
      error:
        "Mahek MBOS sign-in is not switched on yet. Tell your manager — the office has to finish setting it up.",
    };
  }

  if (!input.deviceId) {
    return {
      ok: false,
      status: 400,
      step: "validation",
      error: "This handset did not send its device id, so the sign-in cannot be bound to it.",
    };
  }

  /* Checks 1, 2, 3 and 4, in that order, each with its own sentence. */
  const checks = await runLoginChecks({ mobile: input.mobile, password: input.password, otp: input.otp });
  if (!checks.ok) {
    const status =
      checks.step === "unknown_user" || checks.step === "bad_password" || checks.step === "bad_otp" ? 401 : 403;
    return { ok: false, status, step: checks.step, error: checks.error };
  }
  const user = checks.user;

  /*
   * SOMEBODY ELSE'S WORK IS STILL ON THIS PHONE.
   *
   * The handset sends this when the number typed differs from the last
   * person's — which is often the SAME person on another of their numbers, so
   * it cannot refuse on its own. Settled here, after the credential and before
   * the binding: binding first would tie the phone to the new person and lock
   * the last one out of sending what they left behind.
   */
  if (input.handoverFrom && input.handoverFrom !== user.id) {
    return {
      ok: false,
      status: 409,
      step: "handover_pending",
      error:
        "This phone still has work from the last person who signed in that has not reached the office. They must sign in here once, with signal, before anyone else can use this phone.",
    };
  }

  /* Device binding — one active handset per person. */
  const device = await checkDeviceBinding(user.id, input.deviceId);
  if (!device.ok) {
    return { ok: false, status: 409, step: "device_bound", error: device.error };
  }

  const now = new Date();
  await db
    .insert(mbosDevices)
    .values({
      id: gen("mbos_device"),
      userId: user.id,
      deviceId: input.deviceId,
      model: input.deviceLabel ?? null,
      platform: input.platform ?? null,
      appVersion: input.appVersion ?? null,
      boundAt: now,
      lastSeenAt: now,
      active: true,
      createdById: user.id,
      updatedById: user.id,
    })
    .onConflictDoUpdate({
      target: mbosDevices.deviceId,
      set: {
        userId: user.id,
        /* A DIFFERENT PERSON ON THIS PHONE starts with no token. The last one
           may have signed out with no signal, so the clear never arrived; their
           handset registers its own token again moments after sign-in. */
        pushToken: sql`case when ${mbosDevices.userId} = ${user.id} then ${mbosDevices.pushToken} else null end`,
        model: input.deviceLabel ?? null,
        platform: input.platform ?? null,
        /* Not `appVersion`: the heartbeat below writes it, so a sign-in on a
           new build stamps `app_version_changed_at` exactly as a sync would. */
        lastSeenAt: now,
        active: true,
        releasedAt: null,
        releaseReason: null,
        updatedAt: now,
        updatedById: user.id,
      },
    });
  await recordHeartbeat(input.deviceId, input.appVersion?.trim() || null);

  /* Check 5 — the bootstrap actually loads. A sign-in that succeeds and then
   * opens an empty app is a sign-in that failed somewhere nobody was told
   * about, so it is part of the login rather than the screen after it. */
  const principal = await loadPrincipal(user.id, input.deviceId);
  if (!principal.ok) {
    return {
      ok: false,
      status: principal.status,
      step: principal.code,
      error: principal.error,
    };
  }

  let bootstrap: Awaited<ReturnType<typeof buildBootstrap>>;
  try {
    bootstrap = await buildBootstrap(principal.principal);
  } catch (e) {
    /* The cause goes to the log. It used to be put into the sentence the
       salesman reads, which on a query that threw was "Failed query: select
       …" — a page of SQL on a phone, and the schema with it. */
    console.error("[mbos] bootstrap failed at sign-in", e);
    return {
      ok: false,
      status: 503,
      step: "bootstrap_failed",
      error: "Signed in, but your book could not be loaded. Try again in a moment. If it keeps happening, tell your manager.",
    };
  }

  // `users.lastLoginAt` is written on sign-in. Nothing used to write it, and
  // every screen asking when somebody last signed in answered "never".
  await db
    .update(users)
    .set({ lastLoginAt: now, updatedAt: now })
    .where(eq(users.id, user.id));

  const tokens = await issueTokenPair(user.id, input.deviceId);
  return { ok: true, ...tokens, bootstrap };
}

async function issueTokenPair(userId: string, deviceId: string) {
  const config = await getConfig();
  const access = issueToken({
    userId,
    deviceId,
    type: "access",
    ttlSeconds: config["mbos.sync.accessTokenMinutes"] * 60,
  });
  const refresh = issueToken({
    userId,
    deviceId,
    type: "refresh",
    // The same window a handset may stay signed in without ever reaching the
    // server — one number, so a device cannot be offline-valid for longer than
    // its refresh token lives.
    ttlSeconds: config["mbos.sync.offlineLoginValidityDays"] * 86_400,
  });
  return {
    accessToken: access.token,
    accessExpiresAt: access.expiresAt,
    refreshToken: refresh.token,
    refreshExpiresAt: refresh.expiresAt,
  };
}

export type RefreshOutcome =
  | {
      ok: true;
      accessToken: string;
      accessExpiresAt: number;
      refreshToken: string;
      refreshExpiresAt: number;
      user: { id: string; name: string; email: string | null; phone: string | null; role: string; initials: string };
    }
  | { ok: false; status: number; code: string; error: string };

/**
 * Both tokens rotate. Handing back the same refresh token would make it a
 * long-lived password: one capture of a single request would be an open door
 * for its whole validity, and nothing would ever invalidate it.
 *
 * Everything is re-checked from the database — account open, app still
 * granted, handset still bound — because the refresh is the one moment a
 * long-running install comes back and asks whether it is still allowed.
 */
export async function mbosRefresh(refreshToken: string): Promise<RefreshOutcome> {
  const verified = verifyToken(refreshToken, "refresh");
  if (!verified.ok) {
    return {
      ok: false,
      status: 401,
      code: verified.reason,
      error:
        verified.reason === "expired"
          ? "This handset has been signed out for too long. Sign in again."
          : "That sign-in is not valid. Sign in again.",
    };
  }

  const principal = await loadPrincipal(verified.claims.sub, verified.claims.did);
  if (!principal.ok) {
    return {
      ok: false,
      status: principal.status,
      code: principal.code,
      error: principal.error,
    };
  }

  await db
    .update(mbosDevices)
    .set({ lastSeenAt: new Date() })
    .where(eq(mbosDevices.deviceId, verified.claims.did));

  /* The person as the office has them NOW, with every refresh. The handset
     wrote its session once at sign-in and never again, and a session never
     expires — so a new area or a new manager reached the phone only if he
     signed out. An older handset ignores the field. */
  const u = principal.principal.user;
  return {
    ok: true,
    ...(await issueTokenPair(verified.claims.sub, verified.claims.did)),
    user: { id: u.id, name: u.name, email: u.email, phone: u.phone, role: principal.principal.role, initials: u.initials },
  };
}

/* ══════════════════════════════════════════════════════════════ the ingest */

type Rejection = { code: RejectionCode; message: string };

const reject = (code: RejectionCode, message: string): Rejection => ({ code, message });

type Accepted = { serverId: string; serverNumber?: string };

/** What a handler may answer. `retry` is a dependency that has not landed yet. */
type Handled =
  | { kind: "accepted"; value: Accepted }
  | { kind: "rejected"; value: Rejection }
  | { kind: "retry"; message: string }
  | { kind: "conflict"; serverVersion: Record<string, unknown>; resolution: "server_wins" | "client_wins" };

/**
 * The batch, in the order the client sent it.
 *
 * The client has already dependency-sorted, and this trusts the ORDER but not
 * the CLAIM: `dependsOn` is verified against what exists, because an item
 * whose parent was rejected on a previous pass would otherwise land looking
 * like a payment against nothing.
 */
export async function ingestSyncBatch(
  principal: MbosPrincipal,
  items: SyncItem[],
  /** `holding`: a refusal here is going to the office's held list rather than
      back to the phone (`ingestHoldingRefusals`), so the salesman is not told
      to ring back about an order the office is about to correct. */
  opts: { holding?: boolean } = {},
): Promise<SyncResult[]> {
  const results: SyncResult[] = [];
  /** Client ids accepted in THIS batch — a dependency may be one of them. */
  const acceptedHere = new Set<string>();
  /** Client ids refused in this batch, so their dependents can be blocked. */
  const refusedHere = new Set<string>();
  const touchedCustomers = new Set<string>();
  /* Days whose money moved — see step 6. */
  const moneyDays = new Set<string>();

  for (const item of items) {
    const receivedAt = Date.now();

    /* 1 — the idempotency ledger, before anything else happens. */
    const replay = await db
      .select({ resultJson: mbosSyncReceipts.resultJson })
      .from(mbosSyncReceipts)
      .where(eq(mbosSyncReceipts.idempotencyKey, item.idempotencyKey))
      .limit(1);

    /*
     * A stored REJECTION is not replayed; it is judged again.
     *
     * Replaying it verbatim made a refusal permanent under whatever rule was in
     * force the day it was given — so when a rule was relaxed, the handset's
     * own Retry button could never succeed, and neither could the visit queued
     * behind the refused record. An old APK cannot be changed to send anything
     * different, so the server re-reading the same payload is the only way it
     * ever gets through. Accepted and conflicted receipts are still replayed
     * exactly, because those are the ones a retry must not write twice.
     */
    if (replay.length && (replay[0].resultJson as SyncResult).status !== "rejected") {
      const stored = replay[0].resultJson as SyncResult;
      // The queueId is the client's handle on this attempt and may differ
      // between the first send and the retry; everything else is verbatim.
      results.push({ ...stored, queueId: item.queueId } as SyncResult);
      if (stored.status === "accepted") acceptedHere.add(item.entityId);
      if (stored.status === "rejected") refusedHere.add(item.entityId);
      continue;
    }

    /* A phone synced before a customer merge still names the losing id. The
       handlers see the survivor; the receipt and the queue keep what was sent. */
    const live = await followExpenseDay(principal.user.id, await followAliases(item));

    /* 2 — dependencies. Named but absent is `retry`, not `accepted`. */
    const missing = await missingDependencies(live, acceptedHere, refusedHere);
    if (missing.blocked) {
      const refusal: SyncResult = {
        queueId: item.queueId,
        status: "rejected",
        code: "validation",
        message: missing.message,
        blocks: dependentsOf(item.entityId, items),
      };
      results.push(refusal);
      refusedHere.add(item.entityId);
      // A rejection is stored like any other, so a replay of the same key
      // comes back as the same refusal rather than being worked out again.
      await storeReceipt(principal, item, refusal);
      continue;
    }
    if (missing.retry) {
      results.push({
        queueId: item.queueId,
        status: "retry",
        code: "dependency_missing",
        message: missing.message,
      });
      continue;
    }

    /* 3 — the write itself. */
    let handled: Handled;
    try {
      handled = await handleItem(principal, live);
    } catch (e) {
      // An unexpected failure is a RETRY, not a rejection. A rejection tells
      // the salesman their order was refused; a database that hiccuped has not
      // refused anything, and saying so would send them back to a shop for no
      // reason.
      console.error(`MBOS sync: ${item.entityType} ${item.entityId} (${item.op}) could not be saved:`, saveFailureCause(e));
      results.push({
        queueId: item.queueId,
        status: "retry",
        code: "server_error",
        message: saveFailureMessage(e),
      });
      continue;
    }

    const result = toResult(item, handled, receivedAt, items);
    results.push(result);

    if (result.status === "accepted") {
      acceptedHere.add(item.entityId);
      const customerId = customerIdOf(live);
      if (customerId) touchedCustomers.add(customerId);
      const moneyDay = moneyDayOf(item);
      if (moneyDay) moneyDays.add(moneyDay);
    }
    if (result.status === "rejected") {
      refusedHere.add(item.entityId);
      // A rejected ORDER also raises a task. The salesman stood in the shop
      // and said the order was placed; a notification can be missed, a task on
      // the list cannot.
      if (!opts.holding) {
        await raiseRejectionTask(principal, item, {
          code: result.code,
          message: result.message,
        });
      }
    }

    /* 4 — the receipt. Stored for accepted, rejected and conflicted alike.
     * A rejection is stored so the record of it exists, but it is judged
     * again rather than replayed when the same key comes back (see step 1).
     * A `retry` is deliberately NOT stored — it is the one answer that must
     * not stick. */
    if (result.status !== "retry") await storeReceipt(principal, item, result);
  }

  /* 5 — the server-owned figures, once, after the batch. PROTOCOL §8: never
   * trusted from the client, and recomputed rather than incremented. */
  for (const customerId of touchedCustomers) {
    await recomputeOutstanding(customerId).catch(() => {});
    await recomputeLastContact(customerId).catch(() => {});
    await recomputeHealthScore(customerId).catch(() => {});
  }

  /* 6 — the day's allowances, worked out the moment its records arrive.
   * There is no closing a day: a punch, a trip or a logged expense is enough
   * for the meal and kilometre allowances to be written and for what the
   * policy allows on each expense to be shown to his manager. Once per day per
   * batch, after every record of the batch has landed. A failure here costs
   * the refresh and never the records — the nightly pass runs it again. */
  for (const day of moneyDays) {
    await refreshDayMoney(principal.user.id, day).catch(() => {});
  }

  return results;
}

/**
 * The day an accepted record moves the money of, or null.
 *
 * Read off the payload's own date, because that is the day the handset filed
 * it under — a punch-out after midnight still belongs to the day it closes.
 */
function moneyDayOf(item: SyncItem): string | null {
  const p = item.payload as Record<string, unknown>;
  const day =
    item.entityType === "expense"
      ? p.expenseDate
      : item.entityType === "expense_day" ||
          item.entityType === "travel_leg" ||
          item.entityType === "attendance" ||
          item.entityType === "expense_day_submit"
        ? p.day
        : null;
  return typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

/**
 * THE PIN'S PLACE, for a lead whose typed town placed nothing of his — or null
 * where the pin is missing, too wide or too old to say (`pinTrusted`), Ola
 * cannot answer, or the place it gives is not his either. Never throws: a
 * lead is refused for its town at worst, never lost to a map service.
 */
async function leadPlaceFromPin(
  lat: number | null | undefined,
  lng: number | null | undefined,
  reading: SyncItem["location"],
  territories: Awaited<ReturnType<typeof territoriesFor>>,
) {
  try {
    const config = await getConfig();
    const trusted = pinTrusted({ lat, lng }, reading, {
      maxAccuracyM: config["mbos.leads.pinPlaceMaxAccuracyM"],
      maxAgeMinutes: config["mbos.leads.pinPlaceMaxAgeMinutes"],
    });
    if (!trusted) return null;
    const pin = await placeAtPin(lat as number, lng as number);
    return pin ? placeLeadAtPin(territories, pin) : null;
  } catch (e) {
    console.error("leadPlaceFromPin", e);
    return null;
  }
}

/**
 * A field shop the typed town left at its state (or nowhere), filed from its
 * pin instead. `place_source = 'field'` keeps the nightly typed pass off it and
 * nothing decided by a person is ever touched. Best effort, like every place
 * write: a shop is never lost to its town not being found.
 */
async function fileShopFromPin(
  customerId: string,
  lat: number | null | undefined,
  lng: number | null | undefined,
  reading: SyncItem["location"],
): Promise<void> {
  try {
    const config = await getConfig();
    const trusted = pinTrusted({ lat, lng }, reading, {
      maxAccuracyM: config["mbos.leads.pinPlaceMaxAccuracyM"],
      maxAgeMinutes: config["mbos.leads.pinPlaceMaxAgeMinutes"],
    });
    if (!trusted) return;
    const [row] = await db.execute<{ placed: boolean }>(sql`
      select resolved_city_id is not null or place_decided_at is not null as placed
        from customers where id = ${customerId}`);
    if (!row || row.placed) return;
    const pin = await placeAtPin(lat as number, lng as number);
    if (!pin?.ids.district) return;
    await db.execute(sql`
      update customers
         set resolved_state_id = ${pin.ids.state ?? null},
             resolved_district_id = ${pin.ids.district ?? null},
             resolved_city_id = ${pin.ids.city ?? null},
             resolved_area_id = ${pin.ids.area ?? null},
             place_source = 'field',
             place_resolved_at = now()
       where id = ${customerId}
         and place_decided_at is null
    `);
  } catch (e) {
    console.error("fileShopFromPin", e);
  }
}

/**
 * The idempotency ledger. `resultJson` holds the WHOLE response rather than a
 * status, because the second caller has to receive exactly what the first one
 * did — including the number the record was given, which is the one thing they
 * cannot work out for themselves.
 *
 * `onConflictDoNothing` rather than an update: if two copies of one request
 * raced, the first answer is the one that was true and the second must not
 * overwrite it.
 */
async function storeReceipt(
  principal: MbosPrincipal,
  item: SyncItem,
  result: SyncResult,
): Promise<void> {
  await db
    .insert(mbosSyncReceipts)
    .values({
      id: gen("mbos_receipt"),
      idempotencyKey: item.idempotencyKey,
      deviceId: principal.deviceId,
      userId: principal.user.id,
      entityType: item.entityType,
      entityId: item.entityId,
      resultJson: result,
    })
    /* A rejection is the one answer a later pass may overwrite — see the
       replay above. The first accepted answer still stands for ever. */
    .onConflictDoUpdate({
      target: mbosSyncReceipts.idempotencyKey,
      set: { resultJson: result, createdAt: new Date() },
      setWhere: sql`${mbosSyncReceipts.resultJson}->>'status' = 'rejected'`,
    });
}

function toResult(
  item: SyncItem,
  handled: Handled,
  receivedAt: number,
  batch: SyncItem[],
): SyncResult {
  switch (handled.kind) {
    case "accepted":
      return {
        queueId: item.queueId,
        status: "accepted",
        serverId: handled.value.serverId,
        ...(handled.value.serverNumber
          ? { serverNumber: handled.value.serverNumber }
          : {}),
        serverReceivedAt: receivedAt,
      };
    case "rejected":
      return {
        queueId: item.queueId,
        status: "rejected",
        code: handled.value.code,
        message: handled.value.message,
        blocks: dependentsOf(item.entityId, batch),
      };
    case "conflict":
      return {
        queueId: item.queueId,
        status: "conflict",
        serverVersion: handled.serverVersion,
        resolution: handled.resolution,
      };
    case "retry":
      return {
        queueId: item.queueId,
        status: "retry",
        code: "dependency_missing",
        message: handled.message,
      };
  }
}

/** Which items in this batch named the given id as a dependency. */
function dependentsOf(entityId: string, batch: SyncItem[]): string[] {
  return batch
    .filter((i) => (i.dependsOn ?? []).includes(entityId))
    .map((i) => i.entityId);
}

function customerIdOf(item: SyncItem): string | null {
  const value = item.payload?.customerId;
  return typeof value === "string" ? value : null;
}

/* ------------------------------------------------------------ dependencies */

/**
 * A client id says which table it lives in: `mbos_order_<uuid>`. That is the
 * whole reason the prefix is in the id rather than only in a column — a
 * dependency arrives as a bare string and has to be looked up somewhere.
 */
const DEPENDENCY_TABLES: Record<string, string> = {
  visit: "mbos_visits",
  order: "orders",
  payment: "payment_receipts",
  complaint: "complaints",
  sample: "mbos_samples",
  /* ONE LEAD, so a lead dependency is looked up in `customers` like the
   * customer one below it. Leaving this pointing at `mbos_leads` would make
   * every visit or order queued against a lead wait for a row that is never
   * written again — a retry loop with nothing at either end to explain it. */
  lead: "customers",
  lead_validation: "mbos_lead_validations",
  internal_note: "mbos_internal_notes",
  task: "mbos_tasks",
  todo: "mbos_todos",
  expense: "mbos_expenses",
  /* THE KEY IS THE PREFIX THE HANDSET MINTS, never the entity type. An
   * attendance day is `mbos_att_<uuid>` — `stamp('att')` in
   * `data/attendance.ts` — so this entry was `attendance` for as long as the
   * map existed and matched nothing: `entityOfClientId` reads the id, and no
   * id has ever spelled the word out. It cost nothing until an approval was
   * raised against a day, which names the day as its subject. */
  att: "mbos_attendance_days",
  customer: "customers",
  leave: "mbos_leave_requests",
  approval: "mbos_approvals",
  plan: "mbos_journey_plans",
  tour: "mbos_tours",
  /* A request for different cities, which its approval waits on —
   * `stamp('territory')` in `data/territory.ts`. */
  territory: "mbos_territory_requests",
  /*
   * THE TRAVEL MODULE SHIPPED WITHOUT ITS TWO PREFIXES, and the failure was a
   * permanent rejection of real work. A travel leg opened from a visit
   * depends on its expense day (`mbos_expday_`), an expense filed against a
   * day depends on the same, and the day's submission depends on every leg
   * (`mbos_leg_`). None of the three was here, and a dependency with no entry
   * is answered `blocked` — "not a kind of record MahekOne holds" — which the
   * handset files under rejections and never retries. The first leg of the
   * first field day on the new build was refused three minutes after the day
   * it depended on had been ACCEPTED, its mileage and both odometer
   * photographs with it.
   *
   * It hid because a day and its first leg usually sync in one batch, where
   * `acceptedHere` answers before this map is asked. Only a check-in that
   * synced its day ahead of the journey reached the lookup — which is the
   * ordinary order of a morning in the field, not the exception.
   * `sync-dependencies.test.ts` reads every prefix the handset mints against
   * this map so a fourth cannot go missing the same way.
   */
  expday: "mbos_expense_days",
  leg: "mbos_travel_legs",
};

function entityOfClientId(id: string): string | null {
  const match = /^mbos_([a-z_]+)_/.exec(id);
  return match ? match[1] : null;
}

/**
 * THE PHONE'S ID FOR A DAY, READ AS THE ONE THE OFFICE KEPT.
 *
 * `handleExpenseDay` is idempotent on (person, day), so a day the office
 * already has is accepted under the OFFICE's id and the phone's own id is in
 * no table. Everything the phone then files under that day still names its
 * own id: an expense waited for a parent that would never come, and a journey
 * broke the foreign key. The accepted receipt is where the two ids meet.
 */
async function followExpenseDay(userId: string, item: SyncItem): Promise<SyncItem> {
  const named = (item.payload as Record<string, unknown> | null)?.expenseDayId;
  const ids = [
    ...new Set([...(item.dependsOn ?? []), ...(typeof named === "string" ? [named] : [])].filter((d) => d.startsWith("mbos_expday_"))),
  ];
  if (!ids.length) return item;
  const moved = new Map<string, string>();
  for (const id of ids) {
    const [row] = await db.execute<{ kept: string }>(sql`
      select d.id as kept
        from mbos_sync_receipts r
        join mbos_expense_days d on d.id = r.result_json->>'serverId' and d.user_id = r.user_id
       where r.entity_id = ${id} and r.entity_type = 'expense_day' and r.user_id = ${userId}
         and r.result_json->>'status' = 'accepted'
         and not exists (select 1 from mbos_expense_days o where o.id = ${id})
       limit 1
    `);
    if (row) moved.set(id, row.kept);
  }
  if (!moved.size) return item;
  return {
    ...item,
    dependsOn: item.dependsOn?.map((d) => moved.get(d) ?? d),
    payload:
      typeof named === "string" && moved.has(named) ? { ...item.payload, expenseDayId: moved.get(named) } : item.payload,
  };
}

async function missingDependencies(
  item: SyncItem,
  acceptedHere: Set<string>,
  refusedHere: Set<string>,
): Promise<{ retry: boolean; blocked: boolean; message: string }> {
  const deps = item.dependsOn ?? [];
  for (const dep of deps) {
    if (acceptedHere.has(dep)) continue;

    /* A dependency refused EARLIER IN THIS BATCH is not something to wait for.
     * Answering `retry` would send the handset round the backoff schedule for
     * a parent that is never going to arrive — the case PROTOCOL §5 exists
     * for: a payment against an order the server refused must not land looking
     * like a payment against nothing. */
    if (refusedHere.has(dep)) {
      return {
        retry: false,
        blocked: true,
        message: `The record this depends on was refused in the same batch, so it was not saved either. Correct that one first — both are on the rejections screen.`,
      };
    }

    const entity = entityOfClientId(dep);

    /*
     * A SHOP THE OFFICE MADE HAS NO HANDSET PREFIX, and 1.31.0 names the shop
     * on every visit, order and payment (`dependsOn: [customerId]`), so a
     * phone-made shop is waited for. An office shop is `cus_…`: no prefix, no
     * entry in the map, and every visit to a shop on the book was refused as
     * "not a kind of record MahekOne holds" — the visit gone, only its
     * follow-up task reaching the dashboard. An id the server minted is here
     * already or not at all, so it is looked up in the one table the handset
     * ever names one from, and never waited for.
     */
    if (!entity) {
      const shop = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from customers where id = ${dep}`,
      );
      if (Number(shop[0]?.n ?? 0) > 0) continue;
    }

    const table = entity ? DEPENDENCY_TABLES[entity] : null;
    if (!table) {
      return {
        retry: false,
        blocked: true,
        message: `This record depends on ${dep}, which is not a kind of record MahekOne holds. It cannot be saved as it stands.`,
      };
    }

    const rows = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from ${sql.raw(table)} where id = ${dep}`,
    );
    /* A third-party shop's order or payment is kept as activity, not as a row
       of `orders` or `payment_receipts` - what waits on it must still go. */
    if (Number(rows[0]?.n ?? 0) === 0 && !((entity === "order" || entity === "payment") && (await activityById(dep)))) {
      return {
        retry: true,
        blocked: false,
        message: `Waiting for ${dep}, which the server has not received yet.`,
      };
    }
  }
  return { retry: false, blocked: false, message: "" };
}

/* ---------------------------------------------------------------- handlers */

/**
 * One item, and where it was done.
 *
 * The location is recorded HERE rather than in each handler, and that is the
 * whole design: twelve handlers each remembering to write a coordinate is
 * eleven handlers remembering and one forgetting, which is precisely the state
 * this replaced — four tables out of twenty-seven carried one. A thirteenth
 * entity type gets it by existing.
 *
 * It is written only for an ACCEPTED item. A refused order did not happen, and
 * a position for it would be a record of somewhere the salesman stood while
 * something failed — noise on every screen that reads this, and one more row
 * to hold about a person for no reason. A retry writes the same row rather
 * than a second one, on the unique index.
 *
 * **It never affects the outcome.** The record is already written by the time
 * this runs, so a failure here leaves the activity intact with no location —
 * the same rule attachments follow, and for the same reason: a save must not
 * be lost to a thing that decorates it.
 */
async function handleItem(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  /* THE SECOND NET FOR A DEAD LEAD, before any handler runs. Every id this item
     names as its customer is asked about, because the handlers that do not go
     through `scopedCustomer` would otherwise reach the database and be refused
     there with an error the handset reads as "try again". */
  const named = [
    item.payload?.customerId,
    item.payload?.leadId,
    item.entityType === "lead" || item.entityType === "customer" ? item.entityId : null,
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
  if (named.length) {
    const dead = await deadFactsFor(named);
    const hit = named.find((id) => dead.get(id)?.deadAt);
    if (hit) {
      return { kind: "rejected", value: reject("not_permitted", DEAD_REFUSAL) };
    }
  }

  const handled = await dispatchAndRecord(principal, item);
  if (handled.kind === "accepted") {
    await recordActivityLocation(principal, item).catch(() => {});
  }
  return handled;
}

async function recordActivityLocation(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<void> {
  const where = item.location;
  if (!where) return;
  /* His own reminders record nowhere he stood. */
  if (item.entityType === "todo") return;

  /* Checked on the server as well as on the handset. A setting that is only
     honoured by the phone is not a setting — an older build carries on doing
     whatever it was built to do, and the office turning this off has to mean
     nothing is stored. */
  const config = await getConfig();
  if (!config["mbos.location.logActivityLocation"]) return;

  const hasFix = typeof where.lat === "number" && typeof where.lng === "number";
  const inRange =
    hasFix &&
    (where.lat as number) >= -90 &&
    (where.lat as number) <= 90 &&
    (where.lng as number) >= -180 &&
    (where.lng as number) <= 180;

  await db
    .insert(mbosActivityLocations)
    .values({
      id: gen("aloc"),
      entityType: item.entityType,
      entityId: item.entityId,
      userId: principal.user.id,
      lat: inRange ? (where.lat as number) : null,
      lng: inRange ? (where.lng as number) : null,
      accuracyM: numberOrNull(where.accuracyM),
      capturedAt: where.capturedAt ? new Date(where.capturedAt) : null,
      ageSeconds: numberOrNull(where.ageSeconds),
      source: inRange ? (where.source ?? null) : null,
      /* No coordinates means the reason has to carry the answer, and an
         out-of-range pair is as good as none — `unavailable` rather than a
         silent null, so a screen can still tell asked-and-failed from
         never-asked. */
      reason: inRange ? null : (where.reason ?? "unavailable"),
      deviceId: principal.deviceId,
    })
    .onConflictDoNothing();
}

function numberOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null;
}

async function dispatchAndRecord(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const handled = await dispatchItem(principal, item);
  /* Work let in on a shop that has since moved away is said only once it has
     LANDED — a visit refused for another reason must not tell a new owner
     about work that is not there. See `recordWorkAfterMove`. */
  if (handled.kind === "accepted") await recordWorkAfterMove(principal, item);
  else workAfterMove.delete(item);
  return handled;
}

async function dispatchItem(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const type: SyncEntityType = item.entityType;
  switch (type) {
    case "visit":
      return handleVisit(principal, item);
    case "order":
      return handleOrder(principal, item);
    case "order_change_request":
      return handleOrderChangeRequest(principal, item);
    case "payment":
      return handlePayment(principal, item);
    case "complaint":
      return handleComplaint(principal, item);
    case "sample":
      return handleSample(principal, item);
    case "lead":
      return handleLead(principal, item);
    case "task":
      return handleTask(principal, item);
    case "todo":
      return handleTodo(principal, item);
    case "expense":
      return handleExpense(principal, item);
    case "attendance":
      return handleAttendance(principal, item);
    case "home_pin":
      return handleHomePin(principal, item);
    case "customer":
      return handleCustomerEdit(principal, item);
    case "leave":
      return handleLeave(principal, item);
    case "tour":
      return handleTour(principal, item);
    case "territory_request":
      return handleTerritoryRequest(principal, item);
    case "competitor":
      return handleCompetitor(principal, item);
    case "lead_validation":
      return handleLeadValidation(principal, item);
    case "internal_note":
      return handleInternalNote(principal, item);
    case "lead_communication":
      return handleLeadCommunication(principal, item);
    case "lead_negotiation":
    case "lead_fast_order":
    case "lead_submit":
      return handleShortFunnel(principal, item);
    case "sample_not_requested":
      return handleSampleNotRequested(principal, item);
    case "approval":
      return handleApproval(principal, item);
    case "plan_day":
      return handlePlanDay(principal, item);
    case "plan_stops":
      return handlePlanStops(principal, item);
    case "stop_skip":
      return handleStopSkip(principal, item);
    case "expense_day":
      return handleExpenseDay(principal, item);
    case "travel_leg":
      return handleTravelLeg(principal, item);
    case "expense_day_submit":
      return handleExpenseDaySubmit(principal, item);
    case "notification_read":
      return handleNotificationRead(principal, item);
    default:
      return {
        kind: "rejected",
        value: reject(
          "validation",
          `MahekOne does not know how to save a "${String(type)}". Nothing was written — this is a bug to report rather than something to retry.`,
        ),
      };
  }
}

/**
 * A notification he read on the phone. Only ever his own — the user id is in
 * the WHERE — and accepted whether or not the row still exists: a notification
 * the office has since cleared was read all the same, and refusing it would
 * park a tap in his outbox.
 */
async function handleNotificationRead(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  await db
    .update(notifications)
    .set({ read: true })
    .where(and(eq(notifications.id, item.entityId), eq(notifications.userId, principal.user.id)));
  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* -------------------------------------------------- the customer, in scope */

type ScopedCustomer = {
  id: string;
  name: string;
  /**
   * WHAT THE ROW IS — `lead` or `customer`. The ONLY reliable answer to "is
   * this still a lead": a converted account keeps `lead_stage = 'won'` for
   * ever as the record of how it was won, so a non-null stage says nothing.
   */
  kind: "lead" | "customer";
  /**
   * Where the lead stands on its ladder. NOT a lead/customer test: a converted
   * account keeps the stage it was won on. Read `kind` for that.
   */
  leadStage: string | null;
  /**
   * WHICH LADDER, carried because the visit's own suspect decision has to land
   * on a rung this lead's ladder actually has. "Yes, a prospect" is `contacted`
   * on the legacy ladder and `prospect` on all three funnel ones, and writing
   * the first onto the second puts a lead on a rung its own ladder does not
   * carry — where `rungOf` answers -1 and every screen that draws progress from
   * it stops being able to say where the shop is.
   */
  leadSalesType: LeadSalesType | null;
  /**
   * A shop a distributor bills. It is part of the salesman's customer book, not
   * a prospect. He goes there to take orders for the distributor, so it is
   * never asked the Suspect question, whatever stage a lead record left on it.
   */
  thirdParty: boolean;
  /** The customer status: a Dead customer takes no new order (13.5). */
  status: string;
  ownerId: string | null;
  salesAmId: string | null;
  creditBlocked: boolean;
  creditBlockReason: string | null;
  creditLimitPaise: number | null;
  outstanding: number;
  gpsLat: number | null;
  gpsLng: number | null;
  updatedAt: Date;
};

/**
 * A customer this principal may write against, or a rejection saying which of
 * the two things went wrong. "Not in your territory" and "does not exist" are
 * different sentences, but they are the same ANSWER — neither confirms to a
 * handset that a customer it cannot see is real.
 */
export async function scopedCustomer(
  principal: MbosPrincipal,
  customerId: unknown,
  /**
   * WHEN THE WORK WAS DONE, for the three records that are work done at a
   * shop — a visit, an order, a receipt. Given, a shop that has left his book
   * since may still take it: see `formerHolding`. Absent, this is exactly the
   * "whose book is it now" question it always was.
   */
  work?: { at: number | null | undefined },
): Promise<
  | { ok: true; customer: ScopedCustomer; formerly?: FormerHolding }
  | { ok: false; value: Rejection }
> {
  if (typeof customerId !== "string" || !customerId) {
    return {
      ok: false,
      value: reject("validation", "This record does not name a customer, so it cannot be saved."),
    };
  }

  const ids = principal.scope.kind === "all" ? null : principal.scope.userIds;
  const rows = await db
    .select({
      id: customers.id,
      name: customers.name,
      kind: customers.kind,
      leadStage: customers.leadStage,
      leadSalesType: customers.leadSalesType,
      thirdParty: customers.thirdParty,
      status: customers.status,
      /* Whose book it is, carried so a conversion can move the sales seat
         through `assignedUserId` rather than re-deriving a fallback. */
      ownerId: customers.ownerId,
      salesAmId: customers.salesAmId,
      creditBlocked: customers.creditBlocked,
      creditBlockReason: customers.creditBlockReason,
      creditLimitPaise: customers.creditLimitPaise,
      outstanding: customers.outstanding,
      gpsLat: customers.gpsLat,
      gpsLng: customers.gpsLng,
      updatedAt: customers.updatedAt,
      deletedAt: customers.deletedAt,
      deadAt: customers.leadDeadAt,
    })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);

  const customer = rows[0];
  /* A lead in the office's trash takes nothing from a handset still holding
     it — said in words, so the salesman knows it was deleted rather than
     reading a refusal as a broken sync. */
  if (customer?.deletedAt) {
    return {
      ok: false,
      value: reject(
        "validation",
        `${customer.name} was deleted in the office and is in the trash. Ask your manager — an administrator can restore it.`,
      ),
    };
  }
  if (!customer) {
    return {
      ok: false,
      value: reject(
        "validation",
        "That shop is not on MahekOne. Raise it as a lead and take the order on the lead — its first order makes it a customer. Nothing here needs converting by hand.",
      ),
    };
  }

  /* A PERMANENTLY DEAD LEAD TAKES NO NEW WORK FROM A HANDSET — no visit, order,
     payment, sample, complaint, task or edit. This is the one door sixteen
     handlers walk through, so it is refused here once; `handleItem` asks the
     same question for the item types that never come this way, and the
     database refuses the rest. A refusal and not a retry: nothing about it
     will change by sending it again. */
  if (customer.deadAt) {
    return {
      ok: false,
      value: reject("not_permitted", `${customer.name} — ${DEAD_REFUSAL}`),
    };
  }

  if (ids) {
    const [assigned] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(customers)
      .where(
        and(
          eq(customers.id, customerId),
          // The ONE definition of whose book a customer is in — and the SAME
          // one the pull sends from, `salesSeatOf` included. `scopedToUsers`
          // alone refused every shop the customer master names this salesman
          // on, which are shops his own phone shows him.
          principalBookClause(principal),
        ),
      );
    if (Number(assigned?.n ?? 0) === 0) {
      /* Work done while it WAS his — see `formerHolding`. Only for the work
         records that pass `work`, and only on a recorded move away from him;
         a shop that was never his falls straight through to the refusal. */
      if (work) {
        const formerly = await formerHolding(principal.user.id, customer.id);
        const grace = (await getConfig())["mbos.sync.reassignedWorkGraceHours"];
        if (formerly && workPredatesMove(work.at, formerly.movedAt.getTime(), grace)) {
          return { ok: true, customer: customer as ScopedCustomer, formerly };
        }
      }
      return {
        ok: false,
        value: reject(
          "not_permitted",
          `${customer.name} is not in your territory, so this cannot be saved against them. Ask your manager to reassign the account if it should be.`,
        ),
      };
    }
  }

  return { ok: true, customer: customer as ScopedCustomer };
}

/* ------------------------------------ work done before the shop moved away */

/**
 * The record that a shop WAS his and when it stopped being.
 *
 * `scopedCustomer` asks whose book a shop is in NOW, and it was asked of work
 * done hours earlier: a shop reassigned at 2 pm and visited by him at 11 am
 * reached the office at 6 pm and was refused for ever — the visit, the order
 * taken in it and the receipt for cash already in his pocket, all in Not
 * accepted over a decision made at a desk after the work was done. The phone
 * cannot have known; the pull that would have told it had not run.
 *
 * Two records say a shop moved AWAY from somebody, and both name him: a seat
 * change in `customer_am_changes` with him as `from_user_id` (any seat — the
 * sales seat is the book, and the others are what `principalBookClause` also
 * reads), and a tombstone in `mbos_deletions` written to HIS handset for the
 * shop. The latest of them is when it left. Nothing else counts — not a name
 * on a sheet, not a timeline line — because this is the security boundary of
 * the sync endpoint and a stranger's shop must stay refused.
 *
 * Who holds it now is the seat change's `to_user_id` where there is one, and
 * the shop's own seats otherwise; that is who is told.
 */
type FormerHolding = { movedAt: Date; toUserId: string | null };

async function formerHolding(userId: string, customerId: string): Promise<FormerHolding | null> {
  const [seat] = await db
    .select({ at: customerAmChanges.changedAt, toUserId: customerAmChanges.toUserId })
    .from(customerAmChanges)
    .where(and(eq(customerAmChanges.customerId, customerId), eq(customerAmChanges.fromUserId, userId)))
    .orderBy(sql`${customerAmChanges.changedAt} desc`)
    .limit(1);
  const [stone] = await db
    .select({ at: mbosDeletions.at })
    .from(mbosDeletions)
    .where(
      and(
        eq(mbosDeletions.entityId, customerId),
        eq(mbosDeletions.userId, userId),
        inArray(mbosDeletions.entity, ["customers", "leads"]),
      ),
    )
    .orderBy(sql`${mbosDeletions.at} desc`)
    .limit(1);
  if (!seat && !stone) return null;

  const movedAt = seat && stone ? (seat.at > stone.at ? seat.at : stone.at) : (seat?.at ?? stone!.at);
  let toUserId = seat?.toUserId ?? null;
  if (!toUserId) {
    const [now] = await db
      .select({ salesAmId: customers.salesAmId, ownerId: customers.ownerId })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    toUserId = now?.salesAmId ?? now?.ownerId ?? null;
  }
  return { movedAt, toUserId: toUserId === userId ? null : toUserId };
}

/**
 * The work that came in on a shop he no longer holds, held until the handler
 * has said whether it landed. Keyed by the item object, which lives exactly as
 * long as the request, so nothing here outlives it.
 */
const workAfterMove = new WeakMap<
  SyncItem,
  { customerId: string; customerName: string; what: string; formerly: FormerHolding }
>();

/**
 * The door for the three work records: `scopedCustomer` with the work's own
 * instant, and — where it let the work in on a former holding — a note of it
 * kept for `recordWorkAfterMove` once the handler has accepted.
 */
async function scopedForWork(
  principal: MbosPrincipal,
  item: SyncItem,
  customerId: unknown,
  at: number | null | undefined,
  what: "visit" | "order" | "payment",
) {
  const found = await scopedCustomer(principal, customerId, { at });
  if (found.ok && found.formerly) {
    workAfterMove.set(item, {
      customerId: found.customer.id,
      customerName: found.customer.name,
      what,
      formerly: found.formerly,
    });
  }
  return found;
}

/**
 * ACCEPTED, AND SAID. Work landing on somebody else's shop without a word is
 * how a new owner finds an order on an account he was given this morning and
 * has no idea who took it — so he is told, his manager is told, and it is
 * written to the audit log with the instant the shop moved and the instant the
 * work was done, which is the whole of the case for accepting it.
 *
 * Once per record: a resend of an accepted item must not ring the bell twice,
 * so the audit row is the memory.
 */
async function recordWorkAfterMove(principal: MbosPrincipal, item: SyncItem): Promise<void> {
  const note = workAfterMove.get(item);
  if (!note) return;
  workAfterMove.delete(item);

  const [seen] = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(eq(auditLog.action, "mbos.work_after_reassignment"), eq(auditLog.entityId, item.entityId)))
    .limit(1);
  if (seen) return;

  await db
    .insert(auditLog)
    .values({
      id: gen("aud"),
      actorId: principal.user.id,
      action: "mbos.work_after_reassignment",
      entityType: item.entityType,
      entityId: item.entityId,
      afterState: {
        customerId: note.customerId,
        movedAt: note.formerly.movedAt.toISOString(),
        sentAt: new Date(item.clientCreatedAt).toISOString(),
        newHolderId: note.formerly.toUserId,
      } as never,
    })
    .catch(() => undefined);

  const Word = note.what[0].toUpperCase() + note.what.slice(1);
  const body = `${principal.user.name} sent a ${note.what} for ${note.customerName}, made before the shop moved out of his book. It is saved against the shop. Check it.`;
  const managers = await managerOf(principal.user.id).catch(() => ({ ids: [] as string[], missing: false }));
  await notifyEvent("field.work.after_reassignment", {
    message: { title: `${Word} after a reassignment`, body, kind: "info", href: `/crm/customers/${note.customerId}`, mbosHref: "/notifications" },
    to: {
      newHolder: note.formerly.toUserId && {
        userId: note.formerly.toUserId,
        title: `${Word} on an account you were given`,
        body,
        kind: "info",
        href: `/crm/customers/${note.customerId}`,
        mbosHref: "/notifications",
      },
      manager: managers.ids.map((userId) => ({
        userId,
        title: `${Word} after a reassignment`,
        body: managers.missing ? `${body} ${NO_MANAGER}.` : body,
        kind: "info",
        href: "/sales",
        mbosHref: "/notifications",
      })),
    },
    actorId: principal.user.id,
  }).catch(() => {});
}


/**
 * WHETHER THIS PRINCIPAL MAY WORK THIS LEAD — asked before a handset writes
 * anything onto a lead row by its id.
 *
 * The lead handlers load the row by `item.entityId` and wrote straight onto it,
 * so any signed-in handset could rewrite any `customers` row it could name:
 * another salesman's lead, or a billed customer's name, phone and GSTIN. The
 * answer is the same book every other handler asks through `scopedCustomer`,
 * plus the seats a lead carries that `scopedToUsers` does not read — the Sales
 * Manager seat above all, because she verifies and reviews a lead nobody has
 * put in her book.
 *
 * A row that is not a lead is refused outright: a converted account is a
 * customer, and a lead update writes lead-only columns (the rung, the
 * qualification, the hold) that mean nothing on it. A refusal, never a retry —
 * nothing about the row will change by waiting.
 */
async function leadWriteRefusal(
  principal: MbosPrincipal,
  lead: {
    id: string;
    name: string;
    kind: "lead" | "customer";
    ownerId: string | null;
    leadManagerId: string | null;
    salesManagerId: string | null;
    salesAmId: string | null;
    backOfficeAmId: string | null;
  },
  /* True for the one write a converted lead still takes — a note or a next
     action, kept on the customer's timeline (`noteOnConvertedLead`). The
     seats are asked exactly as for a lead. */
  opts: { asCustomer?: boolean } = {},
): Promise<Rejection | null> {
  if (lead.kind !== "lead" && !opts.asCustomer) {
    return reject(
      "validation",
      `${lead.name} is a customer now, not a lead, so this lead change was not applied. Open it from Customers.`,
    );
  }
  const me = principal.user.id;
  const seats = [lead.ownerId, lead.leadManagerId, lead.salesManagerId, lead.salesAmId, lead.backOfficeAmId];
  if (seats.includes(me)) return null;
  /* A manager whose team holds the Sales Manager seat works it too — the one
     seat `principalBookClause` does not read. */
  if (
    principal.scope.kind === "all" ||
    (lead.salesManagerId != null && principal.scope.userIds.includes(lead.salesManagerId))
  ) {
    return null;
  }
  const scoped = await scopedCustomer(principal, lead.id);
  if (scoped.ok) return null;
  return scoped.value.code === "not_permitted"
    ? reject(
        "not_permitted",
        `${lead.name} is not one of your leads, so this change was not applied. Ask your manager to reassign it if it should be yours.`,
      )
    : scoped.value;
}

/* ------------------------------------------------------- what a phone can say */

/**
 * A boolean as a HANDSET can express one.
 *
 * SQLite has no boolean type, so every flag on the phone is an `INTEGER NOT
 * NULL DEFAULT 0`. `insertAndQueue` enqueues the row object the caller
 * authored rather than the columns SQLite stored, so a caller that passes a
 * real `boolean` is converted for the database and sends `true` on the wire —
 * and a caller that hand-converts to `1` itself sends the number. Both write
 * the same row; only one of them validates. `z.boolean()` then refused the
 * whole payload with "expected boolean, received number", and because an
 * expense day is the DEPENDENCY of every travel leg, the leg was refused
 * behind it and the visit that needed the leg was never reachable at all.
 *
 * The handset callers are corrected alongside this, but correcting them is not
 * enough and never can be: an APK cannot be recalled, so phones already in the
 * field go on sending `0` and `1` for as long as they are in somebody's
 * pocket. The server is the half that can move, which is the same trade
 * `upsert` makes in the other direction when it drops a column a build does
 * not know about — tolerate what the far end can say, rather than refuse the
 * record.
 *
 * It is deliberately NOT `z.coerce.boolean()`, which is JavaScript
 * truthiness: that would read `"false"`, `"0"` and `{}` as true and silently
 * record the opposite of what a salesman answered. Only the two numbers
 * SQLite can actually hold are accepted; anything else is still a rejection
 * somebody can read.
 */
const wireBoolean = z
  .union([z.boolean(), z.literal(0), z.literal(1)])
  .transform((v) => v === true || v === 1);

/* ------------------------------------------------------------------ visits */

const visitSchema = z.object({
  customerId: z.string(),
  checkInAt: z.number().nullish(),
  /**
   * "I DIDN'T LEAVE" — his answer to the phone saying he walked out without
   * checking out. The trail can be wrong (a jump in a fix, a godown that
   * bounces the signal across the road), and the visit is then closed at the
   * wrong time unless he can say so. Optional, and `.catch(null)` rather than
   * a refusal: a shape this handler cannot read costs the dispute, never the
   * visit. Recorded in `audit_log` and to his manager — see `handleVisit`.
   */
  leftShopDispute: z
    .object({
      reason: z.string().max(1000),
      seenAt: z.number(),
      metres: z.number().nullish(),
    })
    .nullish()
    .catch(null),
  checkOutAt: z.number().nullish(),
  checkInLat: z.number().nullish(),
  checkInLng: z.number().nullish(),
  checkInAccuracyM: z.number().int().nullish(),
  checkOutLat: z.number().nullish(),
  checkOutLng: z.number().nullish(),
  checkOutAccuracyM: z.number().int().nullish(),
  durationSeconds: z.number().int().nullish(),
  outcome: z
    .enum(["visited", "order", "payment", "complaint", "sample", "not_available", "closed"])
    .default("visited"),
  notes: z.string().max(4000).nullish(),
  transcript: z.string().max(20000).nullish(),
  transcriptIsAi: wireBoolean.nullish(),
  shopPhotoId: z.string().nullish(),
  custPhotoId: z.string().nullish(),
  voiceNoteId: z.string().nullish(),
  journeyPlanStopId: z.string().nullish(),
  wasPlanned: wireBoolean.nullish(),
  deviationReason: z.string().max(500).nullish(),
  nextFollowUpDate: z.string().nullish(),
  /*
   * PAST THE CHECK-IN GATE, and why he says he is allowed to be.
   *
   * The handset refuses a check-in measurably outside
   * `mbos.location.visitMismatchM` and offers one way past it: a typed
   * sentence. Its presence is what tells this handler that the salesman was
   * asked and answered, rather than that an old build simply never asked.
   *
   * `pinCorrectionRequested` is the second half of the same moment — he is in
   * the shop and the book has it somewhere else, so he asks for the pin to be
   * moved to where he stood. It is a REQUEST: a manager decides, on the visit
   * row, from the check-in fix already stored on it.
   */
  checkInOverrideReason: z.string().max(500).nullish(),
  pinCorrectionRequested: wireBoolean.nullish(),
  /*
   * "SAVE AS NOT CHECKED", and the sentence he typed to do it.
   *
   * The handset runs its own checks at the save — the dwell, the note, the
   * fix — and where one fails it offers to save the visit unverified with a
   * reason "your manager sees". That reason never left the phone: it was in
   * the local row and on no payload, and this handler then wrote its OWN
   * reason, which for a visit past the radius said "no reason was given" —
   * the opposite of what had happened.
   */
  fieldUnverifiedReason: z.string().max(500).nullish(),
  /*
   * THE SUSPECT DECISION, answered on the visit that demanded it.
   *
   * `suspectDecision` is what the salesman chose — moving the lead on, or
   * keeping it a Suspect — and `suspectReason` is why, which is mandatory for
   * the second. They ride on the visit rather than on a separate lead update
   * because the answer and the visit that prompted it are one act: sending
   * them apart is how a visit lands with the decision lost to a failed second
   * request.
   */
  suspectDecision: z
    .enum(["contacted", "qualified", "on_hold", "lost", "still_suspect"])
    .nullish(),
  suspectReason: z.string().max(500).nullish(),
  /* Sent only by a phone with the Submit for Verification button. */
  holdForSubmit: wireBoolean.nullish(),
  /*
   * §G — what the requirement visit is FOR.
   *
   * The same three facts the lead form asks for, asked again by somebody
   * standing in the shop with the price list in his hand. They overwrite the
   * lead's own columns deliberately, unlike the validation call's `confirmed*`
   * answers: this is the same person asking the same question better informed,
   * not a second party's account of it.
   */
  requirement: z.string().max(1000).nullish(),
  monthlyVolumeLitres: litresSchema.nullish(),
  quantityCans: z.number().int().nonnegative().nullish(),
  /*
   * THE VISIT ASSISTANT'S READING this visit was filled from, if any. The
   * handler writes what the visit was SAVED as onto that draft, so the gap
   * between what was proposed and what was kept can be measured.
   */
  aiDraftId: z.string().max(64).nullish(),
});

/**
 * WHERE THE SUSPECT DECISION ACTUALLY PUTS THE LEAD.
 *
 * The five answers are the legacy ladder's own words, because that is the
 * ladder that existed when the question was written — and they were being
 * written onto the stage column verbatim. That was harmless while the cap only
 * ever fired on `new` and `contacted`; the moment it fires on `suspect` as well
 * it would put `contacted` onto a lead climbing the direct ladder, which does
 * not carry that rung at all. `rungOf` answers -1 there, and every screen that
 * draws progress from the ladder stops being able to say where the shop is.
 *
 * So the answer is mapped onto the lead's OWN ladder, and it is derived rather
 * than tabulated: a word the ladder carries is that ladder's rung already, and
 * a word it does not carry means the one rung up. On the legacy ladder that is
 * `contacted` and `qualified` exactly as before; on all three funnel ladders
 * both answers land on `prospect`.
 *
 * BOTH OF THEM, and that is the part worth arguing. "Qualified" on a funnel
 * lead would be `qualification`, two rungs up and behind §28's gate — twelve
 * answers, a GSTIN and a verification call that a visit form does not carry and
 * that `handleLead`'s own move path would refuse. Writing it from here would be
 * the gate bypassed by the one door that does not ask, which is a bug this same
 * pass exists to close. What the salesman's answer does instead is move the
 * lead up the one rung it has earned and start the workflow that unlocks the
 * next — `qualifyLead` runs on that answer regardless, fills the Lead Manager
 * seat and raises the validation call, which is exactly what the qualification
 * gate is waiting for.
 */
function suspectDecisionRung(
  decision: "contacted" | "qualified" | "on_hold" | "lost" | "still_suspect",
  customer: Pick<ScopedCustomer, "leadStage" | "leadSalesType">,
): LeadStage {
  const ladder = ladderFor(customer.leadSalesType);
  const current = (customer.leadStage ?? ladder[0]) as LeadStage;
  /* Never reached — the caller writes no stage at all where the lead stays a
     Suspect — and answered anyway, because a function that moves a lead on a
     word meaning "it did not move" is one bad refactor away from doing it. */
  if (decision === "still_suspect") return current;
  /* Both terminals mean the same thing on every ladder. */
  if (decision === "on_hold" || decision === "lost") return decision;
  /* "Keep trying" decides nothing: the lead stays where it is. */
  if (decision === "contacted") return foldStage(current);
  if ((ladder as readonly string[]).includes(decision)) return decision;
  return nextStage(current, customer.leadSalesType) ?? current;
}

/**
 * The visit's Suspect answer, moved through the SAME gate and the same
 * transition row every other door uses.
 *
 * After the visit has committed, deliberately: `applyLeadStageMove` is its own
 * transaction, and a refused move must never cost the visit. Re-reads the lead
 * and asks again that it is still a lead, unmarked and an undecided Suspect,
 * and moves it only if it is still on the rung it was read on
 * (`expectFrom`) — so a decision that drained late cannot overwrite a sale, a
 * loss or a lead somebody has since moved on. Returns why it did not move,
 * in a sentence a manager can act on, or null `why` when it moved.
 */
async function applyVisitSuspectDecision(
  principal: MbosPrincipal,
  customerId: string,
  to: LeadStage,
  sentence: string | null,
  holdForSubmit: boolean,
): Promise<{ moved: boolean; why: string | null }> {
  const [lead, gate] = await Promise.all([leadRow(customerId), leadGateInput(customerId)]);
  if (!lead || !gate) return { moved: false, why: "the lead could not be read." };
  if (lead.kind !== "lead" || lead.thirdParty || !isUndecidedSuspect(lead.leadStage)) {
    return { moved: false, why: "it is no longer an undecided Suspect, so the answer was left alone." };
  }
  const hats = await hatsFor(principal.user);
  if (!canAny(hats, "lead.work")) {
    return { moved: false, why: "his account is not set up to work leads." };
  }

  const reason = sentence?.trim() || null;
  /* A loss demands a CODE; the visit form sends the salesman's sentence. Used
     as the code where it is one, and otherwise the sentence is the reason, as a
     visit has always recorded it. */
  const lostCodes = (await getConfig())["leads.lostReasons"].map((r) => r.code);
  const reasonCode = to === "lost" && reason && lostCodes.includes(reason) ? reason : null;

  let decision = await evaluateLeadStageMove({
    lead,
    gate,
    to,
    reasonCode,
    override: null,
    canOverride: false,
  });
  if (!decision.ok && to === "lost" && decision.code === "lost_reason" && reason) {
    decision = { ok: true, kind: "passed", overriddenConditions: [] };
  }
  if (!decision.ok) {
    const missing = decision.missing.map((c) => c.says).join("; ");
    return { moved: false, why: missing ? `${decision.message} Still to do: ${missing}.` : decision.message };
  }

  const day = await today();
  try {
    await applyLeadStageMove(
      { userId: principal.user.id, hat: grantingHat(hats, "lead.work"), sourceApp: "mbos" },
      lead,
      to,
      {
        decision,
        reasonCode,
        note: reason,
        nextAction: null,
        day,
        holdForSubmit,
        expectFrom: lead.leadStage as LeadStage,
      },
    );
  } catch (e) {
    if (e instanceof StageAlreadyMoved) {
      return { moved: false, why: "it had already been moved by somebody else." };
    }
    throw e;
  }
  /* The sentence, where no code carried it: why it was lost, or why it is held. */
  if (reason && (to === "lost" ? !reasonCode : to === "on_hold")) {
    await db
      .update(customers)
      .set(to === "lost" ? { leadLostReason: reason } : { leadHoldReason: reason })
      .where(eq(customers.id, customerId));
  }
  return { moved: true, why: null };
}

/**
 * The journey stop a visit may be linked to, or null.
 *
 * A stop is deleted when it is taken off a day, and recreated under a new id
 * when the day's shops are saved again from the phone. A visit already on the
 * handset still names the old one, and `journey_plan_stop_id` is a foreign key:
 * stored as sent, the insert failed and the visit could never be saved.
 *
 * The id the phone sent is used where it is still this salesman's stop for this
 * shop. Otherwise it is his stop for the SAME shop on the day he checked in, and
 * failing that there is none — never another shop's or another salesman's, and
 * no stop is created. A visit that named no stop is left without one.
 *
 * The row is locked, so an office save cannot delete it before the visit lands.
 */
async function visitStopFor(
  tx: Pick<typeof db, "execute">,
  visit: { claimed: string | null; salesmanId: string; customerId: string; day: string },
): Promise<string | null> {
  if (!visit.claimed) return null;

  const [same] = await tx.execute<{ id: string }>(sql`
    select s.id from mbos_journey_stops s
      join mbos_journey_plans p on p.id = s.plan_id
     where s.id = ${visit.claimed}
       and s.customer_id = ${visit.customerId}
       and p.user_id = ${visit.salesmanId}
       for update of s
  `);
  if (same) return same.id;

  const [replacement] = await tx.execute<{ id: string }>(sql`
    select s.id from mbos_journey_stops s
      join mbos_journey_plans p on p.id = s.plan_id
     where p.user_id = ${visit.salesmanId}
       and p.plan_date = ${visit.day}::date
       and s.customer_id = ${visit.customerId}
     order by (s.status = 'visited'), s.sequence
     limit 1
       for update of s
  `);
  return replacement?.id ?? null;
}

async function handleVisit(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = visitSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  /* The visit's own check-in instant, which is when he was in the shop — a
     visit saved at the end of the day was still made at 11. */
  const found = await scopedForWork(principal, item, p.customerId, p.checkInAt ?? item.clientCreatedAt, "visit");
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;

  const config = await getConfig();

  /*
   * A SUSPECT CANNOT BE VISITED FOR EVER, and the cap is a QUESTION rather
   * than a refusal.
   *
   * §B asks for a maximum of three visits "enforced". Enforced as a block is
   * the one shape this app must not use: `engines/geo.ts` states the principle
   * the whole field product rests on — a reading is evidence, never a gate —
   * because a salesman whose visit is refused stops recording visits, and the
   * company loses the GPS, the competitor note and the reason in order to stop
   * a number reaching four. The business outcome §B actually wants is that
   * nobody keeps visiting a shop nobody has decided about, and that is bought
   * by demanding an ANSWER, not by refusing the work.
   *
   * So: the visit is always saved. What is required at the cap is that the
   * salesman says which way it goes — and if the answer is "still a Suspect",
   * that he says why. Beyond the cap the lead escalates to the manager, which
   * is where an undecidable lead belongs anyway.
   *
   * Only leads, and only leads still at the top of the ladder. A qualified
   * prospect being visited a fourth time is a negotiation, not a stall.
   *
   * WHICH RUNGS THOSE ARE IS NOT TYPED HERE ANY MORE. It was — `["new",
   * "contacted"]`, the legacy ladder's foot — and the handset enforced the same
   * rule from a second hand-typed list in a third vocabulary. A lead the funnel
   * raises is planted at `suspect`, which was in neither, so the rule §B cares
   * about most fired on nothing the new funnel produced: no counter, no
   * warning, no decision demanded, and no refusal here at the third visit. The
   * office's own `mustDecideSuspect` reads `suspect` and caught it, which is
   * how two vocabularies for one rule read from the outside — the rule works,
   * on the one screen nobody is standing at.
   *
   * `isUndecidedSuspect` is the one list, in the ladder engine, which the
   * handset compiles byte for byte and a test pins. The comparison is one line
   * at each end deliberately: a rule small enough to be obvious cannot drift
   * the way a re-derived one does.
   */
  /* The working day in Asia/Kolkata, for the lead's own staleness clock — a
     visit is activity, so it has to move that date whichever way the decision
     went. Read once here rather than inside the transaction. */
  const day = await today();
  let suspectAnswerMissing: string | null = null;
  /* Whether this visit's Suspect answer may move the lead at all: a lead row,
     not a shop a distributor bills, and still an undecided Suspect. */
  const visitDecidable =
    customer.kind === "lead" && !customer.thirdParty && isUndecidedSuspect(customer.leadStage);
  let visitMove: LeadStage | null = null;
  if (!customer.thirdParty && isUndecidedSuspect(customer.leadStage)) {
    const [seen] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(mbosVisits)
      .where(eq(mbosVisits.customerId, customer.id));
    /* The visit being saved is not in the table yet, so it is the next one. */
    const thisVisit = Number(seen?.n ?? 0) + 1;
    const decideAt = config["mbos.leads.maxSuspectVisits"];

    /*
     * THE CAP ASKS; IT DOES NOT REFUSE — and this end used to refuse.
     *
     * The handset asks for the decision only when IT can see the cap reached:
     * its own count, a lead row it holds and has not archived. The office
     * counts every visit anybody made. Where those disagree — another
     * salesman's visit not yet pulled, a stale or archived lead on the phone —
     * the phone never asked, this refused, and the whole visit went to Not
     * accepted with "Send again" unable to add the answer. The order and the
     * payment taken in that shop then waited behind it for ever.
     *
     * AGENTS.md is explicit that a salesman whose visit is refused stops
     * recording visits. So the visit lands, and the missing answer becomes
     * the manager's to chase — the same person §B already sends past the cap.
     */
    if (thisVisit >= decideAt && !p.suspectDecision) {
      suspectAnswerMissing = `${principal.user.name} visited ${customer.name} (visit ${thisVisit}) and it is still a Suspect, but no decision came with the visit — the handset did not ask. Decide it on the lead, or ask him to.`;
    } else if (p.suspectDecision === "still_suspect" && !p.suspectReason?.trim()) {
      suspectAnswerMissing = `${principal.user.name} kept ${customer.name} a Suspect after ${thisVisit} visits without saying why.`;
    }
  }

  /*
   * THE GATE IS ON THE HANDSET; THIS RECOMPUTES THE VERDICT AND NEVER REFUSES.
   *
   * A check-in measurably outside the radius is refused where the salesman is
   * standing, which is the only moment refusing is any use — he can walk to
   * the shop and press it again. By the time a visit reaches this handler it
   * is a record of a day's work that has already happened, and rejecting it
   * would put it in the outbox's `/rejections` list for ever: the office would
   * lose the GPS, the note, the order and the photograph in order to punish a
   * distance. So what is enforced here is that the ROW TELLS THE TRUTH.
   *
   * That is also what makes an un-updated handset safe. An APK cannot be
   * recalled, phones in the field go on sending check-ins the old build never
   * refused, and every one of those visits is real work. They land unverified
   * with the distance said plainly, which is exactly what they landed as
   * before the gate existed.
   */
  let verified = false;
  let locationMismatch = false;
  let unverifiedReason: string | null = null;
  /* Kept whatever the outcome — a manager screen used to have nowhere to
   * read this number, only the sentence it got folded into for a mismatch,
   * and never at all for a visit that verified cleanly. */
  let distanceFromShopM: number | null = null;
  /*
   * The fix becomes the shop's pin where the shop has none.
   *
   * Guarded by `gps_lat is null` in the UPDATE itself and not only by this
   * flag — the same guard `field_customer_pins` writes under, and for the same
   * reason: two visits to one unpinned shop can be in flight at once, and the
   * second must not move a pin the first has just set.
   */
  let pinFromThisCheckIn: { lat: number; lng: number; accuracyM: number | null } | null = null;

  const radiusM = config["mbos.location.visitMismatchM"];
  const accuracyThresholdM = config["mbos.location.gpsAccuracyThresholdM"];
  const accuracy = p.checkInAccuracyM ?? null;
  const override = p.checkInOverrideReason?.trim() || null;
  const fieldReason = p.fieldUnverifiedReason?.trim() || null;

  if (p.checkInLat == null || p.checkInLng == null) {
    unverifiedReason = "No location was captured with this check-in.";
  } else if (accuracy != null && accuracy > accuracyThresholdM) {
    unverifiedReason = `The handset rated its own fix at ${accuracy} m, which is worse than the ${accuracyThresholdM} m needed to prove where anybody was standing.`;
  } else if (customer.gpsLat == null || customer.gpsLng == null) {
    /*
     * NOT A FAILURE, AND IT FIXES ITSELF. Roughly half the book has never been
     * pinned, and this check-in is the best evidence anybody has ever had of
     * where the shop is — so it becomes the pin. The visit is still not
     * VERIFIED, because nothing was checked against anything; what changes is
     * that the next visit here can be.
     */
    pinFromThisCheckIn = {
      lat: p.checkInLat,
      lng: p.checkInLng,
      accuracyM: accuracy,
    };
    unverifiedReason = `${customer.name} had no shop pin on MahekOne, so there was nothing to check this check-in against — it has been pinned here.`;
  } else {
    const distance = metresBetween(
      p.checkInLat,
      p.checkInLng,
      customer.gpsLat,
      customer.gpsLng,
    );
    distanceFromShopM = Math.round(distance);
    if (distance > radiusM) {
      locationMismatch = true;
      unverifiedReason = override
        ? `The check-in was ${Math.round(distance)} m from ${customer.name}'s own pin. ${principal.user.name} said: ${override}`
        : fieldReason
          ? `The check-in was ${Math.round(distance)} m from ${customer.name}'s own pin. ${principal.user.name} said: ${fieldReason}`
          : /* No reason of either kind, and past the radius. Either an
               un-updated handset or a payload that did not come from one — the
               sentence says what is known and accuses nobody of the difference. */
            `The check-in was ${Math.round(distance)} m from ${customer.name}'s own pin, and no reason was given for it.`;
    } else if (override) {
      /* Refused, overridden, and then inside the radius after all — the fix
         moved between the gate and the save. It is still not a clean visit:
         he was asked and he answered, and losing that answer here would make
         the record read as though the question was never put. */
      unverifiedReason = `The check-in was allowed past the ${radiusM} m radius. ${principal.user.name} said: ${override}`;
    } else {
      verified = true;
    }
  }

  /*
   * The handset's own checks failed and he saved it unverified on purpose.
   * The server's GPS verdict cannot see a dwell or a note, so a visit it would
   * have passed is still marked as he marked it — and whichever reason the
   * server wrote, his sentence is kept beside it rather than lost.
   */
  if (fieldReason) {
    if (verified) {
      verified = false;
      unverifiedReason = `Saved as not checked on the handset. ${principal.user.name} said: ${fieldReason}`;
    } else if (unverifiedReason && !unverifiedReason.includes(fieldReason)) {
      unverifiedReason = `${unverifiedReason} ${principal.user.name} said: ${fieldReason}`;
    }
  }

  /*
   * A pin correction is only a question where there is a pin to question.
   * Asked about a shop that has just been pinned FROM this check-in, it would
   * be a manager asked to approve moving a pin onto the spot it already sits.
   */
  const pinCorrection =
    p.pinCorrectionRequested && customer.gpsLat != null && customer.gpsLng != null
      ? ("requested" as const)
      : null;

  const checkInAt = p.checkInAt ? new Date(p.checkInAt) : new Date(item.clientCreatedAt);
  /*
   * A PARAMETER IS A STRING, NOT A DATE — the same rule as the order handler
   * below, and the visit is where it costs most. The two raw statements that
   * bind this are the derived `last_visit_date` and the journey stop, so every
   * visit came back as a RETRY: the outbox resends for ever, and because a
   * visit is the DEPENDENCY of the order and the payment taken on it, the
   * whole of a salesman's day stayed on the handset behind it.
   */
  const checkInAtIso = checkInAt.toISOString();
  const checkOutAt = p.checkOutAt ? new Date(p.checkOutAt) : null;

  await db.transaction(async (tx) => {
    const stopId = await visitStopFor(tx, {
      claimed: p.journeyPlanStopId ?? null,
      salesmanId: principal.user.id,
      customerId: customer.id,
      day: calendarDate(checkInAt),
    });

    /*
     * What the assistant's proposal became, in the visit's own transaction —
     * a visit that landed with its draft unmarked would read as a suggestion
     * nobody took. Narrowed to HIS draft on the visit channel, so a payload
     * naming somebody else's draft id updates nothing.
     */
    if (p.aiDraftId) {
      await tx
        .update(callAiDrafts)
        .set({
          savedOutcome: p.outcome,
          savedAt: new Date(),
          visitId: item.entityId,
          savedDetail: {
            nextFollowUpDate: p.nextFollowUpDate ?? null,
            suspectDecision: p.suspectDecision ?? null,
          },
        })
        .where(
          and(
            eq(callAiDrafts.id, p.aiDraftId),
            eq(callAiDrafts.userId, principal.user.id),
            eq(callAiDrafts.channel, "visit"),
          ),
        );
    }
    const inserted = await tx
      .insert(mbosVisits)
      .values({
        id: item.entityId,
        customerId: customer.id,
        salesmanId: principal.user.id,
        checkInLat: p.checkInLat ?? null,
        checkInLng: p.checkInLng ?? null,
        checkInAccuracyM: p.checkInAccuracyM ?? null,
        checkInAt,
        checkOutLat: p.checkOutLat ?? null,
        checkOutLng: p.checkOutLng ?? null,
        checkOutAccuracyM: p.checkOutAccuracyM ?? null,
        checkOutAt,
        durationSeconds:
          p.durationSeconds ??
          (checkOutAt ? Math.round((checkOutAt.getTime() - checkInAt.getTime()) / 1000) : null),
        shopPhotoId: p.shopPhotoId ?? null,
        custPhotoId: p.custPhotoId ?? null,
        voiceNoteId: p.voiceNoteId ?? null,
        transcript: p.transcript ?? null,
        transcriptIsAi: p.transcriptIsAi ?? false,
        outcome: p.outcome,
        notes: p.notes ?? null,
        nextFollowUpDate: p.nextFollowUpDate ?? null,
        journeyPlanStopId: stopId,
        wasPlanned: p.wasPlanned ?? false,
        deviationReason: p.deviationReason ?? null,
        locationMismatch,
        verified,
        unverifiedReason,
        distanceFromShopM,
        checkInOverrideReason: override,
        pinCorrection,
        clientCreatedAt: new Date(item.clientCreatedAt),
        createdById: principal.user.id,
        updatedById: principal.user.id,
        deviceId: principal.deviceId,
      })
      .onConflictDoNothing({ target: mbosVisits.id })
      .returning({ id: mbosVisits.id });

    /*
     * THE ORDER AND THE RECEIPT OFTEN GOT HERE FIRST.
     *
     * The handset mints this visit's id at the shop door and stamps it on
     * whatever is taken inside, and those records leave the outbox as soon as
     * they are saved — usually before the visit, which is only saved on the way
     * out. `handleOrder` and `handlePayment` fill `linked_*` when the visit is
     * already here; this fills them when it was not. The earliest of each wins,
     * the same rule as that side's `is null`, so a retry or a second order
     * cannot move a link once it is made — and every later order still names
     * this visit in its own `visit_id`. Matched on the SALESMAN, not the
     * customer: an order taken at a third-party shop is billed to its
     * distributor, so its customer is not the shop he was standing in.
     */
    await tx.execute(sql`
      update mbos_visits v
         set linked_order_id = coalesce(v.linked_order_id, (
               select o.id from orders o
                where o.visit_id = v.id and o.user_id = v.salesman_id
                order by o.created_at asc, o.id asc
                limit 1
             )),
             linked_payment_id = coalesce(v.linked_payment_id, (
               select r.id from payment_receipts r
                where r.visit_id = v.id and r.reported_by_id = v.salesman_id
                order by r.created_at asc, r.id asc
                limit 1
             ))
       where v.id = ${item.entityId}
         and (v.linked_order_id is null or v.linked_payment_id is null)
    `);

    await writeTimeline(tx, {
      customerId: customer.id,
      eventType: MBOS_EVENT.visit,
      sourceRecordId: item.entityId,
      occurredAt: checkInAt,
      actorUserId: principal.user.id,
      summary: `Visited ${customer.name}${p.notes ? ` — ${p.notes.slice(0, 160)}` : ""}`,
    });

    // A derived cache, rebuilt from the visits rather than typed: the latest
    // check-in wins, and an out-of-order sync cannot move it backwards.
    await tx.execute(sql`
      update customers
         set last_visit_date = greatest(
               coalesce(last_visit_date, date '1900-01-01'),
               (${checkInAtIso}::timestamptz at time zone 'Asia/Kolkata')::date
             ),
             updated_at = now()
       where id = ${customer.id}
    `);

    /*
     * A SHOP NOBODY HAD PINNED IS PINNED BY BEING VISITED.
     *
     * 487 of the 1,076 shops on a real handset have no coordinate, and nothing
     * in MahekOne was ever going to fill that in from a desk. A salesman who
     * has just pressed "I have arrived" is standing at the door, which is the
     * best evidence of where a shop is that this company will ever collect.
     *
     * `gps_lat is null` is in the statement rather than only in the branch
     * above it — the same guard `field_customer_pins` applies for the same
     * reason. Two visits to one unpinned shop can be in flight at once, and
     * the second must not move a pin the first has just set. It is also why
     * this cannot overwrite a real pin under any ordering of syncs.
     *
     * NOT the geocoded columns: those are a guess, deliberately kept out of
     * visit verification, and writing a measurement into them would lose the
     * distinction the pair exists to keep.
     */
    if (pinFromThisCheckIn) {
      await tx.execute(sql`
        update customers
           set gps_lat = ${pinFromThisCheckIn.lat},
               gps_lng = ${pinFromThisCheckIn.lng},
               gps_accuracy_m = ${pinFromThisCheckIn.accuracyM},
               gps_captured_at = now(),
               updated_at = now()
         where id = ${customer.id}
           and gps_lat is null
      `);
    }

    /* The stop the phone named is marked as before. One found for it in its
       place is marked only by the delivery that actually saved the visit, and
       never over a stop that already records one. */
    const asClaimed = stopId !== null && stopId === p.journeyPlanStopId;
    if (stopId && (asClaimed || inserted.length)) {
      await tx.execute(sql`
        update mbos_journey_stops
           set status = 'visited', actual_visit_at = ${checkInAtIso}, updated_at = now()
         where id = ${stopId}
           ${asClaimed ? sql`` : sql`and status <> 'visited'`}
      `);
    } else if (inserted.length || !p.journeyPlanStopId) {
      /* Not for a re-delivery of a visit that named a stop: that visit is
         already saved, and matching again would move it onto a newer stop. */
      /*
       * A VISIT THAT NAMES NO STOP CAN STILL BE ONE, and it used to count as a
       * miss.
       *
       * The handset names a stop only where it holds the stop row, and stop
       * rows are minted HERE, from the picks, and reach the phone on the next
       * pull. So a salesman who picked his shops in a doorway with no signal
       * and walked straight into the first of them sent a visit with no stop
       * id — and the office marked the shop he planned and visited as planned
       * and NOT visited, which is the one figure the journey screen is read
       * for. The same is true of a phone whose pull is a few minutes behind
       * an office edit to the day.
       *
       * So the stop is found by what it IS: his plan, on the day the visit
       * happened in Asia/Kolkata (named — a bare cast answers in the session
       * zone and moves a 1 am visit onto yesterday's plan), for this shop,
       * still planned. One stop at most, the earliest in the walking order:
       * the same shop picked twice in one day is one visit, not two. A stop
       * already visited or skipped is left exactly as it is — the visit that
       * named it, or the answer he gave, is the record.
       *
       * The visit is then bound to the stop it turned out to be, exactly as if
       * the phone had named it, so "planned" on the visit and "visited" on the
       * stop cannot disagree about one shop.
       */
      await tx.execute(sql`
        with matched as (
          update mbos_journey_stops
             set status = 'visited', actual_visit_at = ${checkInAtIso}, updated_at = now(),
                 updated_by_id = ${principal.user.id}
           where id = (
             select s.id
               from mbos_journey_stops s
               join mbos_journey_plans j on j.id = s.plan_id
              where j.user_id = ${principal.user.id}
                and j.plan_date = (${checkInAtIso}::timestamptz at time zone ${APP_TIMEZONE})::date
                and s.customer_id = ${customer.id}
                and s.status = 'planned'
              order by s.sequence asc, s.id asc
              limit 1
           )
          returning id
        )
        update mbos_visits v
           set journey_plan_stop_id = matched.id, was_planned = true
          from matched
         where v.id = ${item.entityId}
           and v.journey_plan_stop_id is null
      `);
    }

    /* The phone's own stop id is kept where it could not be used: the visit row
       can only name a stop that exists. */
    if (inserted.length && p.journeyPlanStopId && !asClaimed) {
      await tx.insert(auditLog).values({
        id: `aud_${randomUUID()}`,
        actorId: principal.user.id,
        action: "mbos.visit.stop_relinked",
        entityType: "mbos_visit",
        entityId: item.entityId,
        beforeState: { journeyPlanStopId: p.journeyPlanStopId },
        afterState: { journeyPlanStopId: stopId, customerId: customer.id, day: calendarDate(checkInAt) },
      });
    }

    /*
     * THE DECISION'S REASON IS PART OF THE VISIT, so it is written in the
     * visit's own transaction; the MOVE it asks for is the gate's, and is made
     * once the visit has committed (see `applyVisitSuspectDecision` below).
     * Where the gate refuses, a manager is told — the answer is never lost
     * silently, and the visit is never lost to it.
     */
    /* §G. Written in the visit's own transaction for the same reason the
       decision below is: a visit that saved and a requirement that did not
       would send the salesman back for something he had already asked. */
    if (
      p.requirement != null ||
      p.monthlyVolumeLitres != null ||
      p.quantityCans != null
    ) {
      await tx
        .update(customers)
        .set({
          ...(p.requirement != null ? { leadRequirement: p.requirement } : {}),
          ...(p.monthlyVolumeLitres != null
            ? { leadMonthlyVolumeLitres: p.monthlyVolumeLitres }
            : {}),
          leadLastActivityDate: day,
          updatedAt: new Date(),
        })
        .where(eq(customers.id, customer.id));

      /* §R. Keyed on the VISIT, so a requirement asked again on a later visit
         is a second entry rather than one that overwrites the first — what they
         said in March and what they say in September is a change worth seeing. */
      await writeTimeline(tx, {
        customerId: customer.id,
        eventType: MBOS_EVENT.requirement,
        sourceRecordId: item.entityId,
        occurredAt: checkInAt,
        actorUserId: principal.user.id,
        summary: [
          p.requirement?.trim(),
          p.monthlyVolumeLitres ? `${p.monthlyVolumeLitres} litres a month` : null,
          p.quantityCans ? `${p.quantityCans} cans to start` : null,
        ]
          .filter(Boolean)
          .join(" · "),
      });
    }

    /* The same rule as `handleLeadUpdate`: a "not a prospect" decided at the
       visit before the office reopened the lead does not close it again. The
       VISIT itself is real work and lands regardless — only the loss is skipped. */
    const staleLoss =
      p.suspectDecision === "lost" &&
      customer.leadStage !== "lost" &&
      Boolean(
        await latestReopen(customer.id, tx).then((r) => r && r.at.getTime() > item.clientCreatedAt),
      );

    /*
     * ONLY AN UNDECIDED SUSPECT IS DECIDED BY A VISIT, and the rung is NOT
     * written here.
     *
     * This wrote `lead_stage` straight onto the row: no gate, no transition
     * row, and no check that the shop was still a lead, still unmarked and
     * still a Suspect — so a decision queued on Monday and drained on
     * Thursday could put a lead the office had moved to Negotiation back to
     * Prospect, or write `lost` over a sale. What lands IN the visit's
     * transaction now is what cannot be refused: the activity, and the reason
     * a lead stays a Suspect. The move itself goes through the gate after the
     * visit has committed (`applyVisitSuspectDecision`), with a transition row
     * — and where it is refused the visit still stands and a manager is told.
     */
    if (p.suspectDecision && !staleLoss && visitDecidable) {
      const target = suspectDecisionRung(p.suspectDecision, customer);
      const current = foldStage((customer.leadStage ?? "suspect") as LeadStage);
      const moves = p.suspectDecision !== "still_suspect" && foldStage(target) !== current;
      if (moves) visitMove = target;
      await tx
        .update(customers)
        .set({
          ...(!moves && p.suspectReason?.trim() ? { leadHoldReason: p.suspectReason.trim() } : {}),
          leadLastActivityDate: day,
          updatedAt: new Date(),
        })
        .where(eq(customers.id, customer.id));
    }
  });

  /*
   * THE DISPUTE IS WRITTEN DOWN WHERE A MANAGER READS IT, and it needs no
   * column: the visit's own check-out instant is what he is disputing, and the
   * audit row beside it says when the phone thought he left, how far it
   * thought he was, and what he said. Once per visit — a resend of the same
   * visit is the same dispute. Never allowed to cost the visit, which has
   * already landed.
   */
  if (p.leftShopDispute?.reason?.trim()) {
    const dispute = p.leftShopDispute;
    const [seen] = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.action, "mbos.visit.left_shop_disputed"), eq(auditLog.entityId, item.entityId)))
      .limit(1);
    if (!seen) {
      await db
        .insert(auditLog)
        .values({
          id: gen("aud"),
          actorId: principal.user.id,
          action: "mbos.visit.left_shop_disputed",
          entityType: "mbos_visit",
          entityId: item.entityId,
          afterState: {
            customerId: customer.id,
            reason: dispute.reason.trim(),
            seenAt: new Date(dispute.seenAt).toISOString(),
            metres: dispute.metres ?? null,
          } as never,
        })
        .catch(() => undefined);
      await notifyManagers(
        "field.visit.departure_disputed",
        "manager",
        principal.user.id,
        `${principal.user.name} says he did not leave ${customer.name}`,
        `His phone said he walked away${dispute.metres != null ? ` (about ${Math.round(dispute.metres)} m)` : ""} without checking out. He said: ${dispute.reason.trim()}`,
        "/sales/visits",
      ).catch(() => undefined);
    }
  }

  let visitMoved = false;
  if (visitMove && p.suspectDecision) {
    const outcome = await applyVisitSuspectDecision(
      principal,
      customer.id,
      visitMove,
      p.suspectReason ?? null,
      p.holdForSubmit === true,
    );
    visitMoved = outcome.moved;
    if (outcome.why) {
      await notifyManagers(
        "field.visit.suspect_not_applied",
        "manager",
        principal.user.id,
        "A Suspect decision was not applied",
        `${principal.user.name} visited ${customer.name} and answered the Suspect question, but ${customer.name} was not moved: ${outcome.why} The visit itself is saved.`,
      ).catch(() => {});
    }
  }

  /*
   * PAST THE CAP, THE MANAGER IS TOLD.
   *
   * This is the half of §B that a refusal was standing in for. A lead being
   * visited a fourth time while still a Suspect is not a salesman to be
   * blocked, it is a judgement somebody senior should look at — the shop may
   * be worth the persistence, or the salesman may be walking a comfortable
   * beat. Either way it is a conversation, and a conversation needs somebody
   * to have been told.
   *
   * Outside the transaction and unable to fail the visit: a notification is a
   * courtesy on top of a completed write, never a reason to lose one.
   */
  /* The same hook, from the other door. A lead qualified by answering the
   * visit's own decision must start §D and §E exactly as one qualified from the
   * lead screen does — a workflow that fires on one of two paths is a workflow
   * salesmen learn not to rely on. */
  /* Only where the answer actually moved the lead: a qualification started for
     a lead the gate kept a Suspect would raise a call about a move that did
     not happen. */
  if (p.suspectDecision === "qualified" && visitMoved) {
    await qualifyLead(customer.id, principal.user.id, customer.name).catch(() => {});
  }

  /* The photographs and the voice note went up naming `pending` — the camera
     closed before the visit existed. Without this nobody, the salesman
     included, could ever open them: `canRead` looked for a visit called
     `pending`. Bound on a resend too, because a resend is how a file that
     arrived late gets filed. */
  for (const media of [p.shopPhotoId, p.custPhotoId, p.voiceNoteId]) {
    await bindMbosMedia(media, "mbos_visit", item.entityId, principal.user.id);
  }

  if (suspectAnswerMissing) {
    await notifyManagers(
      "field.visit.suspect_missing",
      "manager",
      principal.user.id,
      "A Suspect decision is missing",
      suspectAnswerMissing,
    ).catch(() => {});
  }

  if (!customer.thirdParty && isUndecidedSuspect(customer.leadStage)) {
    const decideAt = config["mbos.leads.maxSuspectVisits"];
    const [after] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(mbosVisits)
      .where(eq(mbosVisits.customerId, customer.id));
    if (Number(after?.n ?? 0) > decideAt) {
      await notifyManagers(
        "field.visit.suspect_revisited",
        "manager",
        principal.user.id,
        "A Suspect is still being visited",
        `${principal.user.name} has now visited ${customer.name} ${after.n} times and it is still a Suspect. Worth a look — either the shop is worth the persistence or the beat is.`,
      ).catch(() => {});
    }
  }

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* ------------------------------------------------------------------ orders */

/**
 * §M and §N — an order after somebody has agreed to it.
 *
 * Three parties again, and none of their words is another's: `status` is OURS
 * (accounts accepted it, the godown sent it, the lorry has it),
 * `customerConfirmedAt` is the SHOP agreeing to what was written down, and
 * `deliveryConfirmedAt` is the shop saying the goods came. They are routinely
 * days apart and either confirmation can precede the other.
 */
/* ------------------------------------------- changing an order once taken */

const orderLinesSchema = z
  .array(
    z.object({
      productId: z.string(),
      quantityCans: z.number().int().positive(),
      ratePaise: z.number().int().nonnegative().nullish(),
    }),
  )
  .min(1);

const orderEditSchema = z.object({
  lines: orderLinesSchema,
  totalAmountPaise: z.number().int().nonnegative(),
});

/** The order as the rest of MahekOne reads its lines. */
function orderLineItems(
  lines: z.infer<typeof orderLinesSchema>,
  byId: Map<string, { name: string }>,
): Array<OrderLine & { productId: string }> {
  return lines.map((l) => ({
    product: byId.get(l.productId)?.name ?? l.productId,
    productId: l.productId,
    quantity: l.quantityCans,
    unitPrice: l.ratePaise ?? 0,
    amount: (l.ratePaise ?? 0) * l.quantityCans,
  }));
}

/** The order a salesman is changing, and whether it is his to change. */
async function authoredOrder(principal: MbosPrincipal, orderId: string) {
  const [order] = await db
    .select({
      id: orders.id,
      customerId: orders.customerId,
      userId: orders.userId,
      status: orders.status,
      orderNo: orders.orderNo,
      approvedAt: orders.approvedAt,
      totalAmount: orders.totalAmount,
      lineItems: orders.lineItems,
      orderedAt: orders.orderedAt,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  return order ?? null;
}

const STATUS_WORDS: Record<string, string> = {
  confirmed: "approved by accounts",
  declined: "declined by accounts",
  cancelled: "cancelled",
  dispatched: "dispatched",
  in_transit: "on its way",
  delivered: "delivered",
};

/**
 * AN ORDER IS EDITED BY ITS AUTHOR UNTIL ACCOUNTS DECIDE IT, and not after.
 *
 * Before the decision nothing has been promised against it — no stock allotted,
 * no credit signed off — so the salesman who took it corrects it directly, the
 * way he would have if the shop had rung him back before he pressed Submit.
 * After it, the order is the office's commitment and changing it is a REQUEST
 * (`handleOrderChangeRequest`). The lines clear the same bar as a new order's,
 * and the credit limit is asked again: creating a small order and editing it
 * large would otherwise be a way round the limit the create path enforces.
 */
/**
 * HE CANCELS HIS OWN TO, while it is a TO waiting for Accounts or sent back by
 * them - the same rule TeleCRM's My orders keeps. Once Accounts approve it
 * (that makes its order number), or hold or decline it, it is the office's.
 */
/** A TO cancelled from the handset: `cancelTo` routes it here from `handleOrder`. */
const toCancelSchema = z.object({ cancelTo: z.literal(true), cancelReason: z.string().trim().min(1, "Say why it is cancelled.").max(2000) });

async function handleToCancel(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = toCancelSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const order = await authoredOrder(principal, item.entityId);
  if (!order) return { kind: "retry", message: "That order has not reached the office yet. The cancel will be sent once it has." };
  const found = await scopedCustomer(principal, order.customerId);
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;
  if (order.userId !== principal.user.id) {
    return { kind: "rejected", value: reject("not_permitted", `Only the person who took ${order.orderNo ?? "this order"} for ${customer.name} can cancel it.`) };
  }
  if (order.status === "cancelled") return { kind: "accepted", value: { serverId: item.entityId } };
  const { cancelIntake, intakeByOriginOrder } = await import("../erp/order-hub");
  const asTo = await intakeByOriginOrder(order.id);
  if (!asTo || (asTo.status !== "open" && asTo.status !== "correction")) {
    return {
      kind: "rejected",
      value: reject(
        "not_permitted",
        !asTo
          ? `${order.orderNo ?? "This order"} for ${customer.name} is with accounts. Ask the office to cancel it.`
          : asTo.status === "verified"
            ? `Accounts approved TO-${asTo.toNo} for ${customer.name} as order ${asTo.orderNo}, so it was not cancelled. Ask the office to change it.`
            : asTo.status === "cancelled"
              ? `TO-${asTo.toNo} for ${customer.name} is already cancelled.`
              : asTo.status === "declined"
                ? `Accounts declined TO-${asTo.toNo} for ${customer.name}, so there is nothing to cancel.`
                : `TO-${asTo.toNo} for ${customer.name} is on hold with Accounts. It was not cancelled; ring them.`,
      ),
    };
  }
  const res = await cancelIntake(principal.user.id, asTo.id, parsed.data.cancelReason);
  if (!res.ok) return { kind: "rejected", value: reject("validation", res.error) };
  return { kind: "accepted", value: { serverId: item.entityId, serverNumber: order.orderNo ?? undefined } };
}

async function handleOrderEdit(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = orderEditSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const order = await authoredOrder(principal, item.entityId);
  if (!order) {
    return {
      kind: "retry",
      message: "That order has not reached the office yet. The change will be sent once it has.",
    };
  }
  const found = await scopedCustomer(principal, order.customerId);
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;

  if (order.userId !== principal.user.id) {
    return {
      kind: "rejected",
      value: reject("not_permitted", `Only the person who took order ${order.orderNo ?? ""} for ${customer.name} can edit it.`),
    };
  }
  if (order.status !== "pending_approval" && order.status !== "captured") {
    const live = (await getConfig())["erp.orders.live"] === true;
    return {
      kind: "rejected",
      value: reject(
        "not_permitted",
        `Order ${order.orderNo ?? ""} for ${customer.name} was ${STATUS_WORDS[order.status] ?? order.status} before this edit arrived, so it was not changed. ${live ? "An order with its order number cannot be changed; ask the office to cancel it and take a new one." : "Send it as a change request instead."}`,
      ),
    };
  }
  /* THE ORDER HUB: an order is edited only while it is a TO waiting for
     Accounts, or sent back by them. Once Accounts approve it (that makes its
     order number) it is not changed — whatever the handset thinks. */
  const { intakeByOriginOrder } = await import("../erp/order-hub");
  const asTo = await intakeByOriginOrder(order.id);
  if (asTo && asTo.status !== "open" && asTo.status !== "correction") {
    return {
      kind: "rejected",
      value: reject(
        "not_permitted",
        asTo.status === "verified"
          ? `Accounts approved TO-${asTo.toNo} for ${customer.name} as order ${asTo.orderNo}, so it can no longer be changed. Ask the office to change it.`
          : asTo.status === "hold"
            ? `TO-${asTo.toNo} for ${customer.name} is on hold with Accounts. The edit was not made; ring them.`
            : asTo.status === "declined"
              ? `Accounts declined TO-${asTo.toNo} for ${customer.name}, so it was not changed.`
              : `TO-${asTo.toNo} for ${customer.name} is cancelled.`,
      ),
    };
  }

  const config = await getConfig();
  const checked = await checkOrderLines(p.lines, customer.name, config);
  if (!checked.ok) return { kind: "rejected", value: checked.value };
  /* The same prices a new order is held to, on the day the order is FOR. */
  const priced = await checkFieldOrderPrices(customer, p.lines, checked.byId, calendarDate(new Date(order.orderedAt)), {
    totalAmountPaise: p.totalAmountPaise,
    valueUnavailable: p.totalAmountPaise === 0,
  });
  if (!priced.ok) return { kind: "rejected", value: priced.value };

  if (
    config["mbos.credit.blockOnLimitExceeded"] &&
    customer.creditLimitPaise != null &&
    p.totalAmountPaise > Number(order.totalAmount) &&
    customer.outstanding + p.totalAmountPaise > customer.creditLimitPaise
  ) {
    return {
      kind: "rejected",
      value: reject(
        "credit_exceeded",
        `${customer.name} owes ${rupees(customer.outstanding)}, and the edited order of ${rupees(p.totalAmountPaise)} would take them past their ${rupees(customer.creditLimitPaise)} limit. The order was left as it was.`,
      ),
    };
  }

  const lines = orderLineItems(p.lines, checked.byId);
  let decidedMeanwhile = false;
  await db.transaction(async (tx) => {
    /* Guarded on the status in the statement itself, so an approval landing
       between the read above and this write cannot be edited past. */
    const changed = await tx
      .update(orders)
      .set({
        lineItems: lines,
        totalAmount: p.totalAmountPaise,
        priceListId: priced.priceListId,
        updatedAt: new Date(),
        updatedById: principal.user.id,
      })
      .where(and(eq(orders.id, order.id), inArray(orders.status, ["pending_approval", "captured"])))
      .returning({ id: orders.id });
    if (!changed.length) {
      decidedMeanwhile = true;
      return;
    }
    if (asTo) {
      const { editIntake } = await import("../erp/order-hub");
      const edited = await editIntake(
        principal.user.id,
        asTo.id,
        {},
        p.lines.map((l) => ({ skuId: l.productId, qtyCans: l.quantityCans, ratePaise: l.ratePaise ?? null, discountBp: null })),
        { syncOrigin: false },
      );
      if (!edited.ok) {
        decidedMeanwhile = true;
        tx.rollback();
      }
    }

    await writeTimeline(tx, {
      customerId: customer.id,
      eventType: MBOS_EVENT.order,
      /* One order, several events: the stage goes in the source id. */
      sourceRecordId: `${order.id}:edit:${item.idempotencyKey}`,
      occurredAt: new Date(item.clientCreatedAt),
      actorUserId: principal.user.id,
      summary: `Order ${order.orderNo ?? ""} edited before approval — ${lines.length} line${lines.length === 1 ? "" : "s"}, ${rupees(p.totalAmountPaise)}`,
    });
  });

  if (decidedMeanwhile) {
    return {
      kind: "rejected",
      value: reject(
        "not_permitted",
        `Accounts decided order ${order.orderNo ?? ""} for ${customer.name} while the edit was on its way, so it was not changed. Send a change request instead.`,
      ),
    };
  }
  return { kind: "accepted", value: { serverId: order.id } };
}

const orderChangeSchema = z.object({
  orderId: z.string(),
  lines: orderLinesSchema,
  totalAmountPaise: z.number().int().nonnegative(),
  note: z.string().trim().min(3).max(1000),
});

/**
 * A CHANGE TO AN APPROVED ORDER, sent to accounts rather than made.
 *
 * Only on an order accounts approved and the godown has not yet sent: before
 * approval the salesman edits it himself, and once it is on a lorry a request
 * cannot un-send it — that is a phone call, and the refusal says so. One
 * request at a time per order; a second while the first waits would leave
 * accounts deciding between two versions of one change.
 */
async function handleOrderChangeRequest(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = orderChangeSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;
  const activity = await activityById(p.orderId);
  if (activity) {
    return handleActivityOrderUpdate(principal, { ...item, payload: { lines: p.lines, totalAmountPaise: p.totalAmountPaise } }, activity);
  }
  /* THE ORDER HUB: an order with its order number is not changed, so there is
     nothing to request. An older handset still sends these; it is told why. */
  if ((await getConfig())["erp.orders.live"] === true) {
    return {
      kind: "rejected",
      value: reject("not_permitted", "An order with its order number can no longer be changed. Ask the office to cancel it, and take a new order."),
    };
  }

  const order = await authoredOrder(principal, p.orderId);
  if (!order) {
    return {
      kind: "retry",
      message: "That order has not reached the office yet. The change request will be sent once it has.",
    };
  }
  const found = await scopedCustomer(principal, order.customerId);
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;
  const label = `order ${order.orderNo ?? ""} for ${customer.name}`;

  if (order.userId !== principal.user.id) {
    return {
      kind: "rejected",
      value: reject("not_permitted", `Only the person who took ${label} can ask for it to be changed.`),
    };
  }
  if (order.status === "pending_approval" || order.status === "captured") {
    return {
      kind: "rejected",
      value: reject("validation", `Accounts have not decided ${label} yet, so it can still be edited directly — open it and change it.`),
    };
  }
  if (order.status !== "confirmed") {
    return {
      kind: "rejected",
      value: reject(
        "not_permitted",
        `${label[0].toUpperCase() + label.slice(1)} was ${STATUS_WORDS[order.status] ?? order.status}, so a change cannot be requested. Ring accounts if something still needs to happen.`,
      ),
    };
  }

  const config = await getConfig();
  const checked = await checkOrderLines(p.lines, customer.name, config);
  if (!checked.ok) return { kind: "rejected", value: checked.value };
  /* The same prices a new order is held to, on the day the order is FOR. */
  const priced = await checkFieldOrderPrices(customer, p.lines, checked.byId, calendarDate(new Date(order.orderedAt)), {
    totalAmountPaise: p.totalAmountPaise,
    valueUnavailable: p.totalAmountPaise === 0,
  });
  if (!priced.ok) return { kind: "rejected", value: priced.value };

  const [waiting] = await db
    .select({ id: orderChangeRequests.id })
    .from(orderChangeRequests)
    .where(and(eq(orderChangeRequests.orderId, order.id), eq(orderChangeRequests.status, "pending")))
    .limit(1);
  if (waiting && waiting.id !== item.entityId) {
    return {
      kind: "rejected",
      value: reject("duplicate", `A change to ${label} is already waiting for accounts. Wait for their answer before asking for another.`),
    };
  }

  const lines = orderLineItems(p.lines, checked.byId);
  await db.transaction(async (tx) => {
    await tx
      .insert(orderChangeRequests)
      .values({
        id: item.entityId,
        orderId: order.id,
        customerId: customer.id,
        requestedById: principal.user.id,
        lineItems: lines,
        totalAmountPaise: p.totalAmountPaise,
        previousLineItems: order.lineItems ?? null,
        previousTotalPaise: Number(order.totalAmount),
        note: p.note,
      })
      .onConflictDoNothing();

    await writeTimeline(tx, {
      customerId: customer.id,
      eventType: MBOS_EVENT.order,
      sourceRecordId: `${order.id}:change:${item.entityId}`,
      occurredAt: new Date(item.clientCreatedAt),
      actorUserId: principal.user.id,
      summary: `Change requested on approved order ${order.orderNo ?? ""} — ${p.note}`,
    });
  });

  /* Whoever can decide it is told — the Accounts desk's managers who hold Order
     changes, the same narrowing order approvals use (an Accounts admin always,
     a manager with no module rows, or one ticked for the screen). A request
     nobody hears about is one the salesman ends up ringing about anyway. */
  const deciders = (await db.execute(sql`
    select distinct u.id from users u join app_access a on a.user_id = u.id and a.app = 'accounts'
     where u.active and a.role in ('manager', 'admin')
       and (a.role = 'admin'
            or not exists (select 1 from app_module_access m where m.user_id = u.id and m.app = 'accounts')
            or exists (select 1 from app_module_access m where m.user_id = u.id and m.app = 'accounts' and m.module = 'accounts.order-changes'))
  `)) as unknown as { id: string }[];
  await notifyEvent("orders.change.requested", {
    message: {
      title: `Change requested on ${order.orderNo ?? "an approved order"}`,
      body: `${principal.user.name} asks to change ${label}: ${p.note}`,
      href: "/accounts/order-changes",
    },
    to: { deciders: deciders.map((d) => d.id) },
    actorId: principal.user.id,
  }).catch(() => {});

  return { kind: "accepted", value: { serverId: item.entityId } };
}

const orderProgressSchema = z.object({
  /** Ours. `captured`/`pending_approval` are not settable from a handset. */
  status: z.enum(["dispatched", "in_transit", "delivered"]).nullish(),
  customerConfirmedAt: z.number().nullish(),
  customerConfirmedNote: z.string().max(500).nullish(),
  deliveryConfirmedAt: z.number().nullish(),
  /** What actually turned up, where it was not what was sent. */
  deliveryDiscrepancy: z.string().max(1000).nullish(),
});

async function handleOrderProgress(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = orderProgressSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const [existing] = await db
    .select({
      id: orders.id,
      customerId: orders.customerId,
      status: orders.status,
      approvedAt: orders.approvedAt,
    })
    .from(orders)
    .where(eq(orders.id, item.entityId))
    .limit(1);

  if (!existing) {
    return {
      kind: "retry",
      message:
        "That order has not reached the office yet, so there is nothing to move along. It will be tried again once it has.",
    };
  }

  const found = await scopedCustomer(principal, existing.customerId);
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;

  /*
   * A DECLINED OR CANCELLED ORDER IS NOT DISPATCHED, whatever a handset that
   * has not caught up believes.
   *
   * The salesman's phone may still be showing an order accounts turned down
   * ten minutes ago — the rejection reaches it on the next pull — and marking
   * it delivered would resurrect a sale the business refused into every figure
   * `PURCHASE_STATUSES` feeds. The mark is the office's decision, so the
   * office's decision wins.
   */
  if (p.status && (existing.status === "declined" || existing.status === "cancelled")) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `That order for ${customer.name} was ${existing.status === "declined" ? "declined by accounts" : "cancelled"}, so it cannot be marked ${p.status.replace("_", " ")}. Ring them before anything is delivered.`,
      ),
    };
  }

  const changed: Partial<typeof orders.$inferInsert> = { updatedAt: new Date() };
  if (p.status != null) changed.status = p.status;
  if (p.customerConfirmedAt != null) {
    changed.customerConfirmedAt = new Date(p.customerConfirmedAt);
  }
  if (p.customerConfirmedNote != null) {
    changed.customerConfirmedNote = p.customerConfirmedNote;
  }
  if (p.deliveryDiscrepancy != null) {
    changed.deliveryDiscrepancy = p.deliveryDiscrepancy;
  }
  /* Who reported the arrival, stored with the fact — a confirmation with
     nobody behind it is the same shape as a payment nobody vouched for. */
  if (p.deliveryConfirmedAt != null) {
    changed.deliveryConfirmedAt = new Date(p.deliveryConfirmedAt);
    changed.deliveryConfirmedById = principal.user.id;
  }

  await db.update(orders).set(changed).where(eq(orders.id, item.entityId));

  /* §R — the delivery, which B3-09 also named as unbuildable and which Phase 5
     gave a record to project from. Written on the SHOP's confirmation rather
     than on our own status, because that is the assertion worth a line in a
     history somebody reads before ringing them. */
  if (p.deliveryConfirmedAt != null) {
    await writeTimeline(db, {
      customerId: customer.id,
      eventType: MBOS_EVENT.delivery,
      sourceRecordId: item.entityId,
      occurredAt: new Date(p.deliveryConfirmedAt),
      actorUserId: principal.user.id,
      summary: p.deliveryDiscrepancy?.trim()
        ? `Delivery confirmed, with a problem: ${p.deliveryDiscrepancy.trim()}`
        : "Delivery confirmed by the customer",
    }).catch(() => {});
  }

  /*
   * A short or damaged delivery is told to the people who can do something
   * about it, rather than sitting in a column somebody reads next month. It is
   * NOT auto-raised as a complaint: a complaint is the customer's, with a
   * category and photographs, and inventing one on their behalf from a note
   * would put words in their mouth on a record they can dispute.
   */
  if (p.deliveryDiscrepancy?.trim()) {
    await notifyManagers(
      "field.delivery.mismatch",
      "manager",
      principal.user.id,
      "A delivery did not match the order",
      `${customer.name}: ${p.deliveryDiscrepancy.trim()}`,
    ).catch(() => {});
  }

  return { kind: "accepted", value: { serverId: item.entityId } };
}


/**
 * WHAT THE OFFICE SAYS EACH LINE COSTS THIS CUSTOMER, on the order's date.
 *
 * The list Accounts resolve for the BILLING party first — `ratesForCustomer`,
 * the same function the CRM's order form prices with — at the rate the shop
 * pays (GST included), which is what a handset line is in. Then, only for a
 * product that list does not carry, the handset's own `mbos_price_list` row
 * for the customer's STORED price tag. The tag is read off the customer row,
 * never off the payload.
 */
async function officeRatesFor(
  customerId: string,
  productIds: string[],
  onDate: string,
): Promise<Map<string, OfficeRate & { listId: string | null }>> {
  const out = new Map<string, OfficeRate & { listId: string | null }>();
  if (!productIds.length) return out;
  const listed = await ratesForCustomer(customerId, productIds, onDate);
  for (const [productId, r] of Object.entries(listed)) {
    out.set(productId, { ratePaise: r.rateInclGstPaise, source: "list", basis: r.listName, offered: r.offered, listId: r.listId });
  }
  const missing = productIds.filter((pid) => !out.has(pid));
  if (!missing.length) return out;
  const [row] = await db.execute<{ priceTag: string | null }>(sql`
    select price_tag as "priceTag" from customers where id = ${customerId}
  `);
  const tag = row?.priceTag?.trim() ? row.priceTag : null;
  if (!tag) return out;
  const tagged = await db.execute<{ productId: string; ratePaise: string }>(sql`
    select distinct on (product_id)
           product_id as "productId", rate_paise as "ratePaise"
      from mbos_price_list
     where customer_price_tag = ${tag}
       and product_id in ${sql`(${sql.join(missing.map((i) => sql`${i}`), sql`, `)})`}
       and (valid_from is null or valid_from <= ${onDate}::date)
       and (valid_to is null or valid_to >= ${onDate}::date)
     order by product_id, valid_from desc nulls last
  `);
  for (const r of tagged) {
    out.set(r.productId, { ratePaise: Number(r.ratePaise), source: "tag", basis: tag, offered: true, listId: null });
  }
  return out;
}

/**
 * Every line of a field order against the office's rates — on a new order, an
 * edit and a change request alike, because each puts lines on the same order.
 * The rule is `judgeFieldOrderPrices`; this words its refusals.
 */
async function checkFieldOrderPrices(
  customer: { id: string; name: string },
  lines: { productId: string; quantityCans: number; ratePaise?: number | null }[],
  byId: Map<string, { name: string }>,
  onDate: string,
  order: { totalAmountPaise: number; valueUnavailable: boolean },
): Promise<{ ok: true; priceListId: string | null } | { ok: false; value: Rejection }> {
  const office = await officeRatesFor(customer.id, [...new Set(lines.map((l) => l.productId))], onDate);
  const verdict = judgeFieldOrderPrices(lines, office, order);
  if (verdict.ok) return { ok: true, priceListId: pricedFromList(lines, office) };
  const name = (verdict.productId && byId.get(verdict.productId)?.name) || "A product";
  const message =
    verdict.code === "not_offered"
      ? `${name} is not for sale to ${customer.name} on ${verdict.basis}. Take it off the order, or ask accounts.`
      : verdict.code === "price_changed"
        ? `${name} is ${rupees(verdict.officePaise ?? 0)} a can for ${customer.name} on ${verdict.basis}, not the ${rupees(verdict.quotedPaise ?? 0)} quoted. Sync, confirm the rate with the shop and take the order again.`
        : `The order for ${customer.name} says ${rupees(verdict.quotedPaise ?? 0)}, more than its lines add up to (${rupees(verdict.officePaise ?? 0)}). Sync and take the order again.`;
  return { ok: false, value: reject(verdict.code === "total_mismatch" ? "validation" : "price_changed", message) };
}

/**
 * THE BAR EVERY LINE ON AN ORDER HAS TO CLEAR, whichever door it came in by —
 * a new order, an edit before approval, or a change request after it. A
 * discontinued SKU cannot go on an order, and no line may be below the
 * configured minimum. Returned rather than thrown, so each caller words its
 * own refusal around the same answer.
 */
async function checkOrderLines(
  lines: { productId: string; quantityCans: number }[],
  customerName: string,
  config: Awaited<ReturnType<typeof getConfig>>,
): Promise<
  | { ok: true; byId: Map<string, { id: string; name: string; active: boolean; status: string }>; productIds: string[] }
  | { ok: false; value: Rejection }
> {
  const productIds = [...new Set(lines.map((l) => l.productId))];
  const productRows = await db
    .select({
      id: products.id,
      name: products.name,
      active: products.active,
      status: products.status,
    })
    .from(products)
    .where(inArray(products.id, productIds));

  const byId = new Map(productRows.map((r) => [r.id, r]));
  for (const id of productIds) {
    const product = byId.get(id);
    if (!product) {
      return {
        ok: false,
        value: reject(
          "product_inactive",
          `A product on this order for ${customerName} is no longer in the catalogue. Ring the shop and take the order again with what we stock.`,
        ),
      };
    }
    if (!product.active || product.status !== "ok") {
      return {
        ok: false,
        value: reject(
          "product_inactive",
          `${product.name} has been discontinued, so the order for ${customerName} was not accepted. Ring the shop and offer a replacement.`,
        ),
      };
    }
  }

  const minimum = config["mbos.orders.minimumQuantityCans"];
  if (minimum > 0) {
    const short = lines.find((l) => l.quantityCans < minimum);
    if (short) {
      return {
        ok: false,
        value: reject(
          "validation",
          `${byId.get(short.productId)?.name ?? "A line"} on ${customerName}'s order is ${short.quantityCans} cans, below the ${minimum}-can minimum. Take the order again at or above it.`,
        ),
      };
    }
  }
  return { ok: true, byId, productIds };
}

const orderSchema = z.object({
  customerId: z.string(),
  orderedAt: z.number().nullish(),
  lines: z
    .array(
      z.object({
        productId: z.string(),
        /** CANS, like every other quantity in MahekOne. */
        quantityCans: z.number().int().positive(),
        ratePaise: z.number().int().nonnegative().nullish(),
      }),
    )
    .min(1),
  totalAmountPaise: z.number().int().nonnegative(),
  creditDays: z.number().int().nullish(),
  expectedDispatch: z.string().nullish(),
  /** What the handset believed the customer owed when it took the order. */
  outstandingAsOfPaise: z.number().int().nullish(),
  outstandingAsOf: z.number().nullish(),
  /**
   * The price tag the handset says it priced against. Accepted from every
   * build and NEVER READ: the price basis is the customer row and the office's
   * resolved list (`checkFieldOrderPrices`), whatever a payload claims.
   */
  priceTag: z.string().nullish(),
  visitId: z.string().nullish(),
  /**
   * Where the goods go, when that is not where the bill goes.
   *
   * `customerId` above is who we INVOICE and stays the account every figure is
   * read from — credit, term, outstanding, the queue. This is the shop the
   * lorry stops at, and on a third-party account the two differ.
   *
   * Nullish, so every handset built before this sends nothing and means what
   * it has always meant: the billing party received them.
   */
  deliveryCustomerId: z.string().nullish(),
  /**
   * What he answered the duplicate warning, when the phone could ask it
   * (online, `/api/mbos/order-duplicate`): "Different order - create it", with
   * the TO it looked like and his reason, which the TO carries for Accounts.
   * Absent from an offline order and from every older build: then the office
   * checks at sync and marks the TO a POSSIBLE duplicate - never refused, so
   * an order taken with no signal is never lost to the check.
   */
  duplicate: z
    .object({ decision: z.literal("different"), ofId: z.string().min(1), reason: z.string().trim().min(1).max(300) })
    .nullish(),
  /**
   * The handset could not put a value on this order — no rate for some line,
   * because `products.priceSource` is not one the phone can price from. Then
   * `totalAmountPaise` is 0 by construction and is NOT a figure: it must not
   * overwrite the customer's `last_order_value` or be written into a timeline
   * line as "₹0", both of which read as a real order worth nothing.
   */
  valueUnavailable: wireBoolean.nullish(),
});

/** The words a handset puts where an order or receipt number would go. */
const ACTIVITY_NUMBER = "Activity only";

/**
 * AN EDIT, A CANCEL OR A PROGRESS MARK ON A THIRD-PARTY ACTIVITY ORDER.
 * There is no order to move, so the activity is kept in step and the handset
 * is told it is done - never a retry, which would wait for ever for a row that
 * is not coming.
 */
async function handleActivityOrderUpdate(
  principal: MbosPrincipal,
  item: SyncItem,
  activity: NonNullable<Awaited<ReturnType<typeof activityById>>>,
): Promise<Handled> {
  if (activity.userId !== principal.user.id) {
    return { kind: "rejected", value: reject("not_permitted", "Only the person who recorded this can change it.") };
  }
  const payload = (item.payload ?? {}) as { cancelTo?: unknown; lines?: Array<{ productId?: string; quantityCans?: number; ratePaise?: number | null }>; totalAmountPaise?: number };
  const changed: Partial<typeof thirdPartyActivities.$inferInsert> = { updatedAt: new Date() };
  if (payload.cancelTo === true) changed.cancelledAt = new Date();
  else if (Array.isArray(payload.lines)) {
    changed.lineItems = payload.lines;
    changed.amountPaise = payload.totalAmountPaise ?? activity.amountPaise;
  }
  await db.update(thirdPartyActivities).set(changed).where(eq(thirdPartyActivities.id, activity.id));
  return { kind: "accepted", value: { serverId: item.entityId, serverNumber: ACTIVITY_NUMBER } };
}

async function handleOrder(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  if (item.op === "update") {
    const activity = await activityById(item.entityId);
    if (activity) return handleActivityOrderUpdate(principal, item, activity);
  }
  /* An update carrying LINES is an edit; anything else is the order moving
     along — dispatched, delivered, confirmed by the shop. */
  if (item.op === "update") {
    const payload = item.payload as { lines?: unknown; cancelTo?: unknown } | null;
    if (payload?.cancelTo === true) return handleToCancel(principal, item);
    return Array.isArray(payload?.lines) ? handleOrderEdit(principal, item) : handleOrderProgress(principal, item);
  }

  const parsed = orderSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  /*
   * The BILLING party, and it is scope-checked. Whose credit limit, term and
   * outstanding this order is judged against is this account, so a salesman
   * may only bill somebody in his own book.
   *
   * …or one that WAS in it when he took the order — see `formerHolding`.
   */
  const found = await scopedForWork(
    principal,
    item,
    p.customerId,
    p.orderedAt ?? item.clientCreatedAt,
    "order",
  );
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;
  const config = await getConfig();

  /*
   * AN ORDER ON A LEAD CONVERTS IT. It does not refuse it.
   *
   * This gate used to reject an order against a lead below `negotiation`,
   * reading §G's "no price negotiation at the requirement stage" as "no order
   * until the ladder says so". Mahek's answer is the opposite and it is theirs
   * to give: a shop that is ready to buy is a customer, whatever rung somebody
   * had filed it under, and a salesman standing in front of one with an order
   * in his hand must not be told to come back later.
   *
   * The stage machinery is not wasted by that. §L still opens negotiation off
   * an approved sample, the tasks still fire, and `lead_stage` still records
   * how the account was won — what has gone is only the refusal.
   *
   * The conversion itself is `lead-conversion-service`, the SAME function the
   * CRM's interaction save uses. Two copies of "what happens when a lead
   * orders" would drift within a release, and the half that drifts is the one
   * nobody is watching — which here is the handset.
   */

  /*
   * The delivery party, which is NOT scope-checked and must not be.
   *
   * It is an address on somebody else's order — the shop a distributor's goods
   * go to — and it routinely sits in another salesman's book or in nobody's.
   * Refusing it on scope would make the ordinary third-party case
   * unrecordable, which is the state this field exists to end. Nothing about
   * it moves money and no figure on this order is read from it.
   *
   * Naming the biller here is folded to null rather than refused: two
   * spellings of "they received it themselves" must not both reach the column.
   */
  let deliveryCustomerId: string | null = null;
  if (p.deliveryCustomerId && p.deliveryCustomerId !== customer.id) {
    const [shop] = await db
      .select({ id: customers.id })
      .from(customers)
      .where(eq(customers.id, p.deliveryCustomerId));
    if (!shop) {
      return {
        kind: "rejected",
        value: reject(
          "delivery_party_unknown",
          "The shop this was to be delivered to is not on MahekOne any more. Sync and take the order again.",
        ),
      };
    }
    deliveryCustomerId = shop.id;
  }

  /* The same id arriving under a different idempotency key is a create the
   * handset changed and resent, not a retry. Accepting it would put a second
   * order in the book under one id. */
  const existing = await db
    .select({ id: orders.id, orderNo: orders.orderNo, userId: orders.userId })
    .from(orders)
    .where(eq(orders.id, item.entityId))
    .limit(1);
  if (existing.length) {
    /*
     * THE SAME ORDER FROM THE SAME SALESMAN IS A RESEND, NOT A DUPLICATE.
     *
     * The id is minted on his handset, so a row carrying it that he took is
     * this order's own first attempt — written, with the answer lost on the
     * way back. A batch slower than the handset's patience is the ordinary way
     * that happens, and refusing the resend put an order that is sitting in
     * accounts' approval queue on his Not accepted list, with a bell and a
     * "ring the customer back" task to match.
     */
    if (existing[0].userId === principal.user.id) {
      return {
        kind: "accepted",
        value: { serverId: item.entityId, serverNumber: existing[0].orderNo ?? undefined },
      };
    }
    return {
      kind: "rejected",
      value: reject(
        "duplicate",
        `This order has already been recorded for ${customer.name}${
          existing[0].orderNo ? ` as ${existing[0].orderNo}` : ""
        }. Nothing was written twice.`,
      ),
    };
  }

  /*
   * A THIRD-PARTY SHOP BILLED TO ITSELF IS ACTIVITY ONLY: no order, bill, TO or
   * conversion. Converted rather than refused - an APK in the field cannot
   * know, and his work must be kept. Billing its distributor with this shop as
   * the delivery party is an ordinary order and never reaches here.
   * No credit, overdue, price or minimum check: they judge a Mahek sale.
   */
  /*
   * A DEAD CUSTOMER TAKES NO NEW ORDER (13.5), said in words and not as a
   * generic failure. Payments and visits are not refused anywhere. Placed
   * AFTER the idempotent-resend check above, so an order accepted before the
   * closure that is sent again is still answered as accepted.
   */
  if (customer.status === "dead") {
    return { kind: "rejected", value: reject("not_permitted", `${customer.name} ${DEAD_NO_NEW_ORDERS}`) };
  }

  const priorActivity = await activityById(item.entityId);
  if (priorActivity || isThirdPartyShop(customer)) {
    if (priorActivity && priorActivity.userId !== principal.user.id) {
      return { kind: "rejected", value: reject("duplicate", `This has already been recorded for ${customer.name}. Nothing was written twice.`) };
    }
    const names = await db
      .select({ id: products.id, name: products.name })
      .from(products)
      .where(inArray(products.id, p.lines.map((l) => l.productId)));
    const nameOf = new Map(names.map((n) => [n.id, n.name]));
    await db.transaction(async (tx) => {
      await recordThirdPartyActivity(tx, {
        id: item.entityId,
        customerId: customer.id,
        kind: "order",
        source: "mbos",
        userId: principal.user.id,
        occurredAt: p.orderedAt ? new Date(p.orderedAt) : new Date(item.clientCreatedAt),
        amountPaise: p.valueUnavailable ? null : p.totalAmountPaise || null,
        lineItems: p.lines.map((l) => ({
          productId: l.productId,
          product: nameOf.get(l.productId) ?? l.productId,
          quantity: l.quantityCans,
          unitPrice: l.ratePaise ?? 0,
        })),
        visitId: p.visitId ?? null,
      });
    });
    return { kind: "accepted", value: { serverId: item.entityId, serverNumber: ACTIVITY_NUMBER } };
  }

  /* --- credit block. A DECISION accounts made, not a derivation. --- */
  if (customer.creditBlocked) {
    return {
      kind: "rejected",
      value: reject(
        "credit_blocked",
        `${customer.name} is credit-blocked${
          customer.creditBlockReason ? `: ${customer.creditBlockReason}` : ""
        }. The order was not accepted — ring accounts before promising anything.`,
      ),
    };
  }

  /* --- the overdue block, `mbos.credit.overdueDaysBlockOrders`. A debt
     policy rather than a credit one, and 0 is off. The handset asks the same
     question of its own open bills before the order is taken
     (`engines/order-gates.ts`), so this is the office confirming what the
     phone already said rather than a surprise. A new order only: an edit is
     the same order, already taken. --- */
  const blockDays = config["mbos.credit.overdueDaysBlockOrders"];
  if (blockDays > 0) {
    const open = await listBills({ customerId: customer.id, openOnly: true }, principal);
    const worst = overdueBlockingBill(open, blockDays);
    if (worst) {
      return {
        kind: "rejected",
        value: reject(
          "overdue_blocked",
          `${customer.name} has bill ${worst.billNo ?? ""} ${worst.overdueDays} days past its due date, and new orders stop at ${blockDays} days. The order was not accepted — collect it or ring accounts.`,
        ),
      };
    }
  }

  /* --- the products and the minimum. Shared with an edit and a change
     request, which put lines on the same order and must pass the same bar. --- */
  const checked = await checkOrderLines(p.lines, customer.name, config);
  if (!checked.ok) return { kind: "rejected", value: checked.value };
  const byId = checked.byId;

  /* --- the price of every line, decided by the OFFICE on the order's date.
   *
   * It used to run only where the payload carried a `priceTag`, and to read
   * that tag rather than the customer's — so a payload that left it out stored
   * any rate and any total. The basis is the customer's ROW now: the price list
   * Accounts resolve for them (`ratesForCustomer`), and the handset's tag table
   * only for a product no list carries. What the handset says it priced from is
   * not read. --- */
  const orderDay = calendarDate(p.orderedAt ? new Date(p.orderedAt) : new Date(item.clientCreatedAt));
  const priced = await checkFieldOrderPrices(customer, p.lines, byId, orderDay, {
    totalAmountPaise: p.totalAmountPaise,
    valueUnavailable: Boolean(p.valueUnavailable) || p.totalAmountPaise === 0,
  });
  if (!priced.ok) return { kind: "rejected", value: priced.value };

  /* --- the credit limit, against what they owe NOW rather than what the
   * handset last saw. This is the whole reason the check is repeated here. --- */
  if (config["mbos.credit.blockOnLimitExceeded"] && customer.creditLimitPaise != null) {
    const projected = customer.outstanding + p.totalAmountPaise;
    if (projected > customer.creditLimitPaise) {
      /* If the handset priced its own decision on an outstanding figure that
       * has since moved, say THAT — "the limit moved under you" and "you went
       * over the limit" send the salesman to two different people. */
      const staleHours = config["mbos.credit.outstandingStaleHours"];
      const snapshotAgeHours =
        p.outstandingAsOf != null
          ? (Date.now() - p.outstandingAsOf) / 3_600_000
          : null;
      const clientBelieved = p.outstandingAsOfPaise;

      if (
        clientBelieved != null &&
        clientBelieved !== customer.outstanding &&
        (snapshotAgeHours == null || snapshotAgeHours > staleHours)
      ) {
        return {
          kind: "rejected",
          value: reject(
            "outstanding_stale",
            `${customer.name} owed ${rupees(clientBelieved)} on your handset but owes ${rupees(customer.outstanding)} today, which puts this order over their ${rupees(customer.creditLimitPaise)} limit. Sync and check the balance with them before taking it again.`,
          ),
        };
      }

      return {
        kind: "rejected",
        value: reject(
          "credit_exceeded",
          `${customer.name} owes ${rupees(customer.outstanding)} and this order of ${rupees(p.totalAmountPaise)} would take them past their ${rupees(customer.creditLimitPaise)} limit. Collect against the old bills or ask accounts to raise the limit.`,
        ),
      };
    }
  }

  /* --- accepted. The number comes from the series, in the transaction. --- */
  const orderedAt = p.orderedAt ? new Date(p.orderedAt) : new Date(item.clientCreatedAt);
  /*
   * A PARAMETER IS A STRING, NOT A DATE.
   *
   * `postgres` serialises a JS Date by asking Node to measure it as text, and
   * on Node 25 that throws — inside the driver, where no type check sees it.
   * The two `update customers` statements below both bind this, so every field
   * order failed with `Failed query: update customers set last_order_date …`
   * and came back as a RETRY: the outbox would resend it for ever and the
   * salesman's order would never land, with nothing on either end naming the
   * cause. It is the same bug the pull delta had, and the rule outlives both.
   *
   * An ISO instant carries its own zone, so this is not the bare-cast rule in
   * different clothes — the SQL still names Asia/Kolkata for the DATE it
   * truncates to.
   */
  const orderedAtIso = orderedAt.toISOString();
  /* The series is the financial year the order is FOR, not the day it
     reached us: an order taken on 31 March and synced on 1 April belongs to
     the year it was taken in. */
  const fy = financialYearOf(String(orderDay));
  const prefix = seriesPrefix(config["mbos.orders.numberSeriesPrefix"], "MBOS");

  /* `OrderLine` is the shape the rest of MahekOne reads, with `productId`
   * carried alongside it: external order lines match back to the catalogue by
   * NAME, and a field order that knows the id should not throw it away. Where
   * the handset quoted no rate the line is worth nothing on its own and the
   * order's total — what the salesman typed — is what stands, because
   * `products.priceSource` is still `unset` and nothing here may invent a
   * price to make the arithmetic look tidy. */
  const lines: Array<OrderLine & { productId: string }> = p.lines.map((l) => ({
    product: byId.get(l.productId)?.name ?? l.productId,
    productId: l.productId,
    quantity: l.quantityCans,
    unitPrice: l.ratePaise ?? 0,
    amount: (l.ratePaise ?? 0) * l.quantityCans,
  }));

  const unvalued = Boolean(p.valueUnavailable) || p.totalAmountPaise === 0;

  let serverNumber = "";
  let toNumber: number | null = null;
  await db.transaction(async (tx) => {
    serverNumber = await allocateNumber(tx, prefix, fy, "orders");

    await tx.insert(orders).values({
      id: item.entityId,
      customerId: customer.id,
      // Null where the billing party received them, which is every field order
      // taken before the handset learned to ask.
      deliveryCustomerId,
      userId: principal.user.id,
      // A field order is its own source. `external` means the external ORDER
      // SYSTEM the office types into and `crm` means a telecaller took it;
      // reading either of those off a report would be reading a lie.
      source: "mbos",
      orderNo: serverNumber,
      // `external_ref` carries the same string because two existing readers
      // want it there: the bill detail screen resolves an order number from
      // it, and the accounts payment-capture search matches customers on it.
      externalRef: serverNumber,
      // An order taken in a shop is the customer saying yes, not the business.
      // Accounts check who they are and what they already owe.
      status: "pending_approval",
      orderedAt,
      totalAmount: p.totalAmountPaise,
      /* The list the office priced it from, where one did — see `pricedFromList`. */
      priceListId: priced.priceListId,
      creditDays: p.creditDays ?? null,
      expectedDispatch: p.expectedDispatch ?? null,
      lineItems: lines,
      visitId: p.visitId ?? null,
      createdById: principal.user.id,
      updatedById: principal.user.id,
    });

    /* THE ORDER HUB: with the ERP taking the orders, a field order is a TO in
       the hub until the back office and the Production Head have checked it;
       its order number then adopts this row (`order-hub.ts`). */
    if (config["erp.orders.live"] === true) {
      const { createIntake } = await import("../erp/order-hub");
      const made = await createIntake(
        principal.user.id,
        {
          origin: "mbos",
          originOrderId: item.entityId,
          orderSource: "Salesman App",
          orderDate: orderDay,
          godownId: null,
          billingId: customer.id,
          deliveryId: deliveryCustomerId ?? customer.id,
          takenById: principal.user.id,
          lines: p.lines.map((l) => ({ skuId: l.productId, qtyCans: l.quantityCans, ratePaise: l.ratePaise ?? null, discountBp: null })),
        },
        tx as never,
        /* Inside the sync's transaction a duplicate never refuses the order. */
        { duplicate: p.duplicate ?? null, onDuplicate: "flag" },
      );
      toNumber = made.toNo;
      /* What he sees until the order number exists is the TO number. */
      serverNumber = `TO-${made.toNo}`;
      /* `external_ref` moves WITH it. The MBOS number above is read from the
         highest `order_no`, and once every field order is renamed to a TO
         nothing holds one any more — so each order was handed the same MBOS
         number, and leaving it in `external_ref` made the second field order
         taken before the first was approved break `orders_external_ref_key`.
         The handset resent it for ever and nothing reached the ERP. Approval
         moves this on to ERP-<n> (`order-hub.ts`). */
      await tx.update(orders).set({ orderNo: serverNumber, externalRef: serverNumber }).where(eq(orders.id, item.entityId));
    }

    /*
     * AND IF THIS WAS A LEAD, IT IS A CUSTOMER NOW.
     *
     * Inside the order's own transaction, deliberately: an order that landed
     * against a record still reading `kind = 'lead'` is an invoice on an
     * account with no buying cycle, no outstanding and no target — five
     * subsystems reading a column that has stopped meaning what it says. The
     * two either both happen or neither does.
     *
     * ONLY ON AN INVOICED ORDER. A field order is not invoiced when it is taken,
     * so this asks `meetsConversionRule` — the one count every door shares
     * (`lib/services/invoiced-orders.ts`) — and converts a lead that already has
     * the invoices the rule wants (an older sheet order, say). The lead
     * otherwise converts when its first bill lands: the sheet projection, the ERP
     * book and Accounts all ask the same function.
     *
     * `customerSince` is the day the order is FOR rather than today, because a
     * salesman may state a past date and the account began when it began.
     */
    const convertedOn = (
      await tx.execute<{ d: string }>(sql`
        select ((${orderedAtIso}::timestamptz at time zone ${APP_TIMEZONE})::date)::text as d
      `)
    )[0]?.d;
    /* `kind`, never `leadStage`: a converted account keeps `lead_stage =
       'won'`, and reading the stage re-ran the conversion on every repeat
       field order — the sales seat rewritten from `owner_id` past a decided
       reassignment, `customer_since` moved, a second audit row and tombstone. */
    if (customer.kind === "lead" && convertedOn) {
      await convertLeadOnInvoicedOrder(
        tx,
        {
          id: customer.id,
          kind: customer.kind,
          ownerId: customer.ownerId ?? null,
          salesAmId: customer.salesAmId ?? null,
          leadSource: null,
        },
        convertedOn,
        principal.user.id,
        `ordered in the field (${serverNumber})`,
      );
    }

    // `lastOrderDate` moves on CAPTURE, not on approval: it is the signal that
    // stops the queue chasing somebody who ordered this morning, and a
    // telecaller must not ring them because approval is slow.
    /* `last_order_value` only where the order HAS one. An unvalued order's
       zero is the absence of a figure, and writing it here replaced the
       customer's real last order value with nothing on every field order. */
    await tx.execute(sql`
      update customers
         set last_order_date = greatest(
               coalesce(last_order_date, date '1900-01-01'),
               (${orderedAtIso}::timestamptz at time zone 'Asia/Kolkata')::date
             ),
             last_order_value = case when ${unvalued}::boolean then last_order_value else ${p.totalAmountPaise}::bigint end,
             updated_at = now()
       where id = ${customer.id}
    `);

    /*
     * The shop it was DELIVERED to stops being chased as well.
     *
     * Being served is being served, whoever was invoiced — ringing a shop to
     * ask for an order the day after a lorry unloaded there is the call this
     * prevents. Only the DATE moves: `last_order_value` stays with the biller,
     * and so do the cycle, the targets, the outstanding and the product
     * history, all of which read `orders.customer_id`. The shop's own buying
     * cycle is still built from what the shop itself bought.
     */
    if (deliveryCustomerId) {
      await tx.execute(sql`
        update customers
           set last_order_date = greatest(
                 coalesce(last_order_date, date '1900-01-01'),
                 (${orderedAtIso}::timestamptz at time zone 'Asia/Kolkata')::date
               ),
               updated_at = now()
         where id = ${deliveryCustomerId}
      `);
    }

    await writeTimeline(tx, {
      customerId: customer.id,
      eventType: MBOS_EVENT.order,
      sourceRecordId: item.entityId,
      occurredAt: orderedAt,
      actorUserId: principal.user.id,
      summary: `Order ${serverNumber} taken in the field — ${
        unvalued ? "value not known yet" : rupees(p.totalAmountPaise)
      }, awaiting approval`,
    });

    if (p.visitId) {
      await tx.execute(sql`
        update mbos_visits set linked_order_id = ${item.entityId}, updated_at = now()
         where id = ${p.visitId} and linked_order_id is null
      `);
    }
  });

  if (toNumber != null) {
    const { tellNewIntake } = await import("../erp/order-hub");
    await tellNewIntake(toNumber).catch(() => undefined);
  }
  return { kind: "accepted", value: { serverId: item.entityId, serverNumber } };
}

/* ---------------------------------------------------------------- payments */

const paymentSchema = z.object({
  customerId: z.string(),
  amountPaise: z.number().int().positive(),
  receivedAt: z.string().nullish(),
  mode: z.string().max(60).nullish(),
  reference: z.string().max(120).nullish(),
  note: z.string().max(2000).nullish(),
  /** Named bills, or nothing — in which case the money goes oldest first. */
  billIds: z.array(z.string()).nullish(),
  /** Which of the five options he chose. Absent from older builds. */
  allocation: z.enum(ALLOCATION_KEYS).nullish(),
  /** `custom`: his own split, paise by bill id. */
  billAmounts: z.record(z.string(), z.number().int().nonnegative()).nullish(),
  visitId: z.string().nullish(),
  /**
   * The date written ON a cheque, `YYYY-MM-DD`. It went into `note` as prose
   * ("dated 2026-10-20"), so `instrument_date` stayed null and the post-dated
   * cheque quiet window AGENTS.md describes never applied to anything a
   * salesman collected — the customer was chased for a cheque sitting in our
   * own drawer.
   */
  instrumentDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullish(),
  /** The cheque photographed at the counter. Bound to the receipt below — see
      `bindMbosMedia`. Absent from builds that do not send it. */
  chequePhotoId: z.string().nullish(),
});

const paymentUpdateSchema = z.object({
  /** Cash paid into the bank, with the slip photographed. */
  deposited: wireBoolean.nullish(),
  depositedAt: z.number().nullish(),
  depositProofId: z.string().nullish(),
  /** The cheque came back. */
  bounced: wireBoolean.nullish(),
  bouncedAt: z.number().nullish(),
});

/**
 * The two things that happen to money after it is collected.
 *
 * Neither of them moves a figure, and that is the point of them being here
 * rather than anywhere near `applyToLedger`. A deposit is the salesman saying
 * he banked the cash; the money still counts for nothing until accounts find
 * it on the statement and confirm it, which is the second half of the answer
 * and the office's to give.
 *
 * A bounce is the same shape in reverse. On a receipt still `reported` there
 * is nothing to unwind — it never counted — so what the handset is doing is
 * TELLING somebody, and the note plus the notification is the whole of it. On
 * one accounts had already confirmed, reversing is their decision and their
 * capability: taking money off an account is the same kind of act as putting
 * it on, and a handset does not get to do it from a market.
 */
async function handlePaymentUpdate(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = paymentUpdateSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const [receipt] = await db
    .select({
      id: paymentReceipts.id,
      status: paymentReceipts.status,
      amount: paymentReceipts.amount,
      note: paymentReceipts.note,
      customerId: paymentReceipts.customerId,
      reportedById: paymentReceipts.reportedById,
    })
    .from(paymentReceipts)
    .where(eq(paymentReceipts.id, item.entityId))
    .limit(1);

  if (!receipt) {
    /* A third-party shop's payment is activity: what became of the cash is
       noted on it, and no money figure moves. */
    const activity = await activityById(item.entityId);
    if (activity) {
      if (activity.userId !== principal.user.id) {
        const found = await scopedCustomer(principal, activity.customerId);
        if (!found.ok) return { kind: "rejected", value: found.value };
      }
      const said = [p.deposited ? `Deposited ${await today()}` : null, p.bounced ? `Cheque returned unpaid ${await today()}` : null]
        .filter((x): x is string => !!x && !activity.note?.includes(x));
      await db
        .update(thirdPartyActivities)
        .set({ note: [activity.note, ...said].filter(Boolean).join("\n") || null, updatedAt: new Date() })
        .where(eq(thirdPartyActivities.id, activity.id));
      return { kind: "accepted", value: { serverId: item.entityId } };
    }
    return {
      kind: "retry",
      message:
        "That collection has not reached the office yet, so there is nothing to change. It will be tried again once it has.",
    };
  }

  /* A RECEIPT ID IS NOT PERMISSION. The collector may always say what became of
     the money he took, whoever holds the shop now; anybody else has to be
     handling that customer today, asked the way every other handler asks. */
  if (receipt.reportedById !== principal.user.id) {
    const found = await scopedCustomer(principal, receipt.customerId);
    if (!found.ok) return { kind: "rejected", value: found.value };
  }

  const changed: Partial<typeof paymentReceipts.$inferInsert> = {
    updatedAt: new Date(),
    updatedById: principal.user.id,
  };

  if (p.deposited) {
    changed.depositedAt = new Date(p.depositedAt ?? Date.now());
    changed.depositedById = principal.user.id;
    if (p.depositProofId) changed.depositProofId = p.depositProofId;
  }

  if (p.bounced) {
    const said = `Cheque returned unpaid, reported from the field on ${
      await today()
    }.`;
    changed.note = receipt.note ? `${receipt.note}\n${said}` : said;

    const [customer] = await db
      .select({ name: customers.name })
      .from(customers)
      .where(eq(customers.id, receipt.customerId))
      .limit(1);

    await notifyManagers(
      "field.cheque.bounced",
      "manager",
      principal.user.id,
      "A cheque has bounced",
      `${customer?.name ?? "A customer"}'s cheque for ${rupees(receipt.amount)} came back unpaid.${
        receipt.status === "confirmed"
          ? " This receipt was already confirmed, so accounts have to reverse it — it is still counting against their balance until they do."
          : " It had not been confirmed, so nothing was counting; no reversal is needed."
      }`,
    );
  }

  await db
    .update(paymentReceipts)
    .set(changed)
    .where(eq(paymentReceipts.id, item.entityId));

  return { kind: "accepted", value: { serverId: item.entityId } };
}

async function handlePayment(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  if (item.op === "update") return handlePaymentUpdate(principal, item);

  const parsed = paymentSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  /* The press of the button, not `receivedAt`, which is a day rather than an
     instant — and the cash has been in his hand since that press, whoever the
     shop belongs to now. See `formerHolding`. */
  const found = await scopedForWork(principal, item, p.customerId, item.clientCreatedAt, "payment");
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;

  const already = await db
    .select({
      id: paymentReceipts.id,
      receiptNo: paymentReceipts.receiptNo,
      reportedById: paymentReceipts.reportedById,
    })
    .from(paymentReceipts)
    .where(eq(paymentReceipts.id, item.entityId))
    .limit(1);
  if (already.length) {
    /*
     * THE SAME RECEIPT FROM THE SAME PERSON IS A RESEND, NOT A DUPLICATE.
     *
     * The id is minted on the handset that collected the money, so a row
     * carrying it that this person reported is the first attempt of THIS
     * collection — which landed, while the answer did not. That is the
     * ordinary shape of a slow batch: the handset gives up waiting, sends
     * again, and the second pass finds the first already written before its
     * sync receipt was stored. Refusing it as a duplicate put a payment that
     * is sitting safely in the ledger on Not accepted, and raised a bell
     * saying it had been refused.
     */
    if (already[0].reportedById === principal.user.id) {
      await bindMbosMedia(p.chequePhotoId, "payment_receipt", item.entityId, principal.user.id);
      return {
        kind: "accepted",
        value: { serverId: item.entityId, serverNumber: already[0].receiptNo ?? undefined },
      };
    }
    return {
      kind: "rejected",
      value: reject(
        "duplicate",
        `This receipt from ${customer.name} has already been recorded. Nothing was written twice — check the customer's statement rather than collecting again.`,
      ),
    };
  }

  /*
   * MONEY FROM A THIRD-PARTY SHOP IS A RECEIPT ONLY AGAINST SOMETHING MAHEK
   * BILLED IT. With no open bill and none named, it is the distributor's money
   * and is kept as activity. The handset is never refused: the cash is in his
   * hand either way.
   */
  const priorActivity = await activityById(item.entityId);
  if (priorActivity || (isThirdPartyShop(customer) && !(await mayTakeReceipt(customer.id, p.billIds ?? [])))) {
    if (priorActivity && priorActivity.userId !== principal.user.id) {
      return { kind: "rejected", value: reject("duplicate", `This has already been recorded for ${customer.name}. Nothing was written twice.`) };
    }
    await db.transaction(async (tx) => {
      await recordThirdPartyActivity(tx, {
        id: item.entityId,
        customerId: customer.id,
        kind: "payment",
        source: "mbos",
        userId: principal.user.id,
        occurredAt: new Date(item.clientCreatedAt),
        amountPaise: p.amountPaise,
        mode: p.mode ?? "Cash",
        reference: p.reference ?? null,
        note: p.note ?? null,
        visitId: p.visitId ?? null,
      });
    });
    await bindMbosMedia(p.chequePhotoId, "payment_receipt", item.entityId, principal.user.id);
    return { kind: "accepted", value: { serverId: item.entityId, serverNumber: ACTIVITY_NUMBER } };
  }

  const openBills = await db
    .select({
      id: bills.id,
      billNo: bills.billNo,
      billDate: bills.billDate,
      amount: bills.amount,
      paid: bills.paidAmount,
    })
    .from(bills)
    .where(eq(bills.customerId, customer.id));

  const allocatable: AllocatableBill[] = openBills.map((b) => ({
    id: b.id,
    billNo: b.billNo,
    billDate: b.billDate,
    amount: Number(b.amount),
    paid: Number(b.paid),
  }));

  /*
   * A BILL THE HANDSET NAMED THAT HAS SINCE BEEN SETTLED IS ACCEPTED, NOT
   * REFUSED (Nov 2026 — a reversal). It used to be `bill_settled`: the money
   * is real, but where it was going no longer exists. Refusing it left cash a
   * salesman was physically holding on Not accepted, and the only way out was
   * a second receipt for one handful of notes. The receipt is `reported`
   * whatever happens here, so nothing counts until accounts confirm it — and
   * confirming can re-point it. So the named bills still open are filled
   * first, the rest go oldest first and then on account, and the receipt
   * carries a sentence saying so (`planFieldCollection`).
   */
  const plan = planFieldCollection(allocatable, { amountPaise: p.amountPaise, billIds: p.billIds, allocation: p.allocation, billAmounts: p.billAmounts });
  const allocation = allocate(allocatable, plan.request);
  const note = [p.note ?? null, plan.flag].filter((x): x is string => !!x).join(" · ") || null;

  const day = await today();
  const receivedAt = p.receivedAt ?? day;
  const config = await getConfig();
  const fy = financialYearOf(day);
  const prefix = seriesPrefix(config["mbos.payments.receiptSeriesPrefix"], "MRCP");

  let serverNumber = "";
  await db.transaction(async (tx) => {
    serverNumber = await allocateNumber(tx, prefix, fy, "payments");

    await tx.insert(paymentReceipts).values({
      id: item.entityId,
      customerId: customer.id,
      amount: p.amountPaise,
      receivedAt,
      mode: p.mode ?? "Cash",
      reference: p.reference ?? null,
      instrumentDate: p.instrumentDate ?? null,
      visitId: p.visitId ?? null,
      receiptNo: serverNumber,
      // The note is the salesman's own sentence, plus — where a bill he named
      // was settled meanwhile — the office's sentence saying where the money
      // went instead, for accounts to read before confirming it.
      note,
      // Money the customer says has arrived is not money the business has
      // seen. It sits at `reported` and moves nothing in the ledger until
      // accounts find it in the bank.
      status: "reported",
      source: "mbos",
      reportedById: principal.user.id,
      idempotencyKey: item.idempotencyKey,
      createdById: principal.user.id,
      updatedById: principal.user.id,
    });

    for (const line of allocation.lines) {
      await tx.insert(payments).values({
        id: gen("pay"),
        receiptId: item.entityId,
        billId: line.billId,
        customerId: customer.id,
        amount: line.amount,
        paidAt: receivedAt,
        mode: p.mode ?? "Cash",
        reference: p.reference ?? null,
        externalRef: serverNumber,
        recordedById: principal.user.id,
        createdById: principal.user.id,
      });
    }

    // A remainder becomes money on account rather than being refused at the
    // door: refusing it is how a receipt gets recorded for the wrong amount to
    // make the screen accept it. allocate() already puts that remainder in
    // allocation.lines as a billId-null line, so the loop above has written
    // it. A second insert here used to record it twice.

    await writeTimeline(tx, {
      customerId: customer.id,
      eventType: MBOS_EVENT.payment,
      sourceRecordId: item.entityId,
      occurredAt: new Date(item.clientCreatedAt),
      actorUserId: principal.user.id,
      summary: `${rupees(p.amountPaise)} collected in the field, receipt ${serverNumber} — reported, awaiting confirmation by accounts${plan.flag ? `. ${plan.flag}` : ""}`,
    });

    if (p.visitId) {
      await tx.execute(sql`
        update mbos_visits set linked_payment_id = ${item.entityId}, updated_at = now()
         where id = ${p.visitId} and linked_payment_id is null
      `);
    }
  });

  /* After the receipt exists — the cheque photograph went up naming
     `pending`, because the camera closed before the receipt was written. */
  await bindMbosMedia(p.chequePhotoId, "payment_receipt", item.entityId, principal.user.id);

  // A large collection is something a manager is told about rather than
  // something they have to go looking for.
  if (p.amountPaise >= config["mbos.payments.managerNotifyThresholdPaise"]) {
    await notifyManagers(
      "field.collection.large",
      "manager",
      principal.user.id,
      "Field collection",
      `${principal.user.name} recorded ${rupees(p.amountPaise)} from ${customer.name} (receipt ${serverNumber}). It is reported, not confirmed.`,
    );
  }

  return { kind: "accepted", value: { serverId: item.entityId, serverNumber } };
}

/* -------------------------------------------------------------- complaints */

const complaintSchema = z.object({
  customerId: z.string(),
  category: z.enum([
    "product_quality",
    "packaging_damage",
    "dispatch_delay",
    "billing_issue",
    "delivery",
    "pricing",
    "service",
    "shortage",
    "wrong_product",
    "other",
  ]),
  description: z.string().min(1).max(4000),
  severity: z.enum(["low", "medium", "high", "critical"]).nullish(),
  mobileNumber: z.string().max(20).nullish(),
  requestCn: wireBoolean.nullish(),
  visitId: z.string().nullish(),
});

async function handleComplaint(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = complaintSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const found = await scopedCustomer(principal, p.customerId);
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;

  const config = await getConfig();
  const severity = p.severity ?? config["complaints.defaultSeverity"];
  const slaHours = config["complaints.slaHours"][severity];
  const occurredAt = new Date(item.clientCreatedAt);

  await db.transaction(async (tx) => {
    await tx
      .insert(complaints)
      .values({
        id: item.entityId,
        customerId: customer.id,
        loggedByUserId: principal.user.id,
        category: p.category,
        description: p.description,
        severity,
        // A credit-note amount without a request reads as an approved figure
        // to whoever opens it next, so the field app answers the yes/no and
        // nothing more. Which bill and how much is accounts' work.
        requestCn: p.requestCn ?? false,
        cnStatus: p.requestCn ? "requested" : null,
        mobileNumber: p.mobileNumber ?? null,
        slaDueAt: new Date(occurredAt.getTime() + slaHours * 3_600_000),
        createdById: principal.user.id,
        updatedById: principal.user.id,
      })
      .onConflictDoNothing({ target: complaints.id });

    await writeTimeline(tx, {
      customerId: customer.id,
      eventType: MBOS_EVENT.complaint,
      sourceRecordId: item.entityId,
      occurredAt,
      actorUserId: principal.user.id,
      summary: `Complaint raised in the field — ${p.description.slice(0, 160)}`,
    });

    if (p.visitId) {
      await tx.execute(sql`
        update mbos_visits set linked_complaint_id = ${item.entityId}, updated_at = now()
         where id = ${p.visitId}
      `);
    }
  });

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* ----------------------------------------------------------------- samples */

/*
 * A MARK ON AN EXISTING SAMPLE IS NOT A HANDOVER, and parsing both with this
 * schema rejected every one of them.
 *
 * `handleSample` ran the full non-partial schema over every `sample` item, so a
 * courier docket — which carries a sample id and a docket and nothing else —
 * failed on a missing `customerId` and came back to the salesman as though the
 * docket itself were invalid. Sending the customer id along to get past it was
 * the workaround the handset reached for, and it made the real bug worse: the
 * insert is `onConflictDoNothing`, so each mark wrote another "Sample handed to
 * X" line onto the customer's timeline.
 *
 * `sampleUpdateSchema` is the update branch, and `handleSample` routes on
 * `item.op` the way `handleLead` already does.
 */
const sampleUpdateSchema = z.object({
  state: z
    .enum([
      "requested",
      "approved",
      "rejected",
      "dispatched",
      "received",
      "trial_done",
      "reviewed",
      "cancelled",
    ])
    .nullish(),
  reasonCode: z.string().max(80).nullish(),
  application: z.string().max(500).nullish(),
  /*
   * WE SENT IT, THE CARRIER CARRIED IT, THEY CONFIRMED IT — three assertions by
   * three parties, and the columns keep them apart the way `payment_receipts`
   * keeps a reported payment apart from a confirmed one. `dispatchedAt` is our
   * own claim, `deliveredAt` is what the carrier says, and `receivedAt` is the
   * shop's word. §J turns entirely on the third: a single delivery date could
   * never tell a sample in transit from one nobody had picked up.
   *
   * `courierDocket` and `trackingNumber` are BOTH here rather than one folded
   * into the other. They reached the office from two different builds and the
   * columns are two — collapsing them would make every docket already stored
   * unreadable by whichever name lost.
   */
  dispatchedAt: z.number().nullish(),
  courierName: z.string().max(200).nullish(),
  courierDocket: z.string().max(120).nullish(),
  trackingNumber: z.string().max(120).nullish(),
  expectedDeliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  receivedConfirmedAt: z.number().nullish(),
  /** The CUSTOMER's word that it arrived — see the column comment. */
  receivedAt: z.number().nullish(),
  trialStartedAt: z.number().nullish(),
  trialCompletedAt: z.number().nullish(),
  /*
   * §16 — THE DAY THE REVIEW WAS TAKEN, and without it a review taken in the
   * field was UNDATABLE.
   *
   * `recordFeedback` has sent `{ state: 'reviewed', reviewedAt, trialOutcome,
   * feedback }` since the seven questions reached the handset. This schema did
   * not name the field, so zod dropped it, and `handleSampleUpdate` stamped
   * nothing — `mbos_samples.reviewed_at` was only ever written by the office's
   * own `recordSampleFeedback`. So a trial reviewed standing in the shop
   * reached the desk as reviewed, with a verdict and seven answers on it, and
   * nothing anywhere saying WHEN: `mbos-jobs.ts` groups reviews by that day,
   * `lead-record-service` prints it, and `lead-board-service` puts it on the
   * lead's timeline, so the review was simply absent from all three.
   *
   * It is the same shape as `cancelledAt` one field along, and it is stamped
   * the same way — on the TRANSITION only, so an outbox retrying over a bad
   * connection cannot move the day of a review to whenever the sync finally
   * got through.
   */
  reviewedAt: z.number().nullish(),
  /*
   * WHY A TRIAL WAS CALLED OFF, and the rule here is the opposite of the
   * office's on purpose.
   *
   * `cancelSample` demands one of the configured eight and demands a sentence
   * after `other`, because it is a form somebody is standing in front of. This
   * is a sync endpoint, and AN APK CANNOT BE RECALLED: handsets in the field
   * go on sending `state: "cancelled"` with no code — the handset's own
   * `cancelSample` sends a free sentence and always has — and every one of
   * those is a real trial a real salesman really called off, standing in the
   * shop that told him. Refusing them would put the
   * cancellation in `/rejections` for ever — the sample stays open, §16 goes
   * on chasing a review nobody will ever give, and the approvals queue keeps a
   * decision about stock nobody is sending. The server can move first and the
   * phone cannot, so the server accepts what the phone can say.
   *
   * WHAT IS NOT DONE is guessing. A cancellation with no code is stored with
   * no code, and every screen that counts these draws it as "no reason
   * recorded" rather than filing it under whichever of the eight sounds
   * closest — reading a sentence into one of eight is the same invention the
   * migration refused to do as a backfill. The code is NOT checked against the
   * configured list either: an older build's spelling is still what somebody
   * chose, and refusing it here would lose the cancellation to win an argument
   * about a word.
   *
   * `cancelReason` is NEW HERE and fixes a silent loss the other way round:
   * the handset has sent that sentence with every cancellation since the
   * module shipped and this schema did not name the field, so Zod dropped it
   * and the office stored a cancelled sample with the reason column empty. The
   * salesman typed the answer, the app told him it was saved, and it went
   * nowhere.
   */
  cancelReasonCode: z.string().max(80).nullish(),
  cancelReason: z.string().max(500).nullish(),
  deliveredAt: z.number().nullish(),
  deliveryPhotoId: z.string().nullish(),
  followUpDate: z.string().nullish(),
  feedbackNotes: z.string().max(2000).nullish(),
  /** How the shop found it, in their own words rather than a score. */
  satisfaction: z.string().max(200).nullish(),
  /** What else they asked for while we had their attention. */
  additionalRequirement: z.string().max(1000).nullish(),
  /* §K — demanded on a rejection by the rule in `handleSampleUpdate`, never by
     the schema: the column is null on every sample nobody has decided yet. */
  rejectionReason: z.string().max(500).nullish(),
  trialOutcome: z.enum(["pending", "approved", "rejected", "more_testing"]).nullish(),
  /* §16 — the seven, where the review was taken on the phone. */
  feedback: z
    .object({
      quality: z.string().max(1000).nullish(),
      performance: z.string().max(1000).nullish(),
      application: z.string().max(1000).nullish(),
      drying: z.string().max(1000).nullish(),
      competitorComparison: z.string().max(1000).nullish(),
      priceFeedback: z.string().max(1000).nullish(),
      otherComments: z.string().max(1000).nullish(),
    })
    .nullish(),
});

const sampleSchema = z.object({
  customerId: z.string(),
  productId: z.string().nullish(),
  quantityCans: z.number().int().positive().nullish(),
  requestedDate: z.string().nullish(),
  deliveredAt: z.number().nullish(),
  deliveryPhotoId: z.string().nullish(),
  followUpDate: z.string().nullish(),
  feedbackNotes: z.string().max(2000).nullish(),
  visitId: z.string().nullish(),
  /*
   * §10 — THE TWO ANSWERS THE HANDSET REFUSES TO SAVE WITHOUT, AND THIS SCHEMA
   * THREW BOTH ON THE FLOOR.
   *
   * `requestLeadSample` will not write a sample until the salesman has said
   * why the shop wants a trial — a code from `leads.sampleReasons` — and what
   * they are going to put it on. Those are the two questions §10 exists to
   * ask, and the phone asks them properly: "Say why they want a trial." and
   * "What will they use it on? A trial nobody can judge is a can given away."
   * Both then went into the payload, and a plain `z.object` strips what it
   * does not declare — so the salesman answered, the app said saved, the
   * insert succeeded, and `reason_code` and `application` were null on every
   * sample any handset has ever raised. The desk's own `requestSample` demands
   * the same two and writes them, and `sampleUpdateSchema` above accepts them
   * on a later mark, so the CREATE branch was dropping exactly what both of
   * its neighbours keep.
   *
   * The code is checked for LENGTH and never against the configured list, the
   * same trade `cancelReasonCode` argues for two hundred lines above. The desk
   * refuses an unknown code because somebody is standing in front of the form
   * with the current list on screen; this is a sync endpoint, and AN APK
   * CANNOT BE RECALLED — a handset built before a reason was reworded goes on
   * sending the old spelling, and one built before this landed sends no code
   * at all. Refusing either would put a real request from a real shop into
   * `/rejections` and lose the product, the quantity and the conversation with
   * it, to win an argument about a word. MARKING BEATS REFUSING: whatever
   * arrives is stored verbatim, `labelOf` draws a code it does not recognise
   * as itself rather than filing it under whichever of the offered reasons
   * sounds closest, and a request that carried none reads "no reason code
   * recorded" on the sample record — which is the true thing, and is what
   * tells somebody the build in that pocket is old.
   */
  reasonCode: z.string().trim().min(1).max(60).nullish(),
  application: z.string().trim().max(500).nullish(),
  /*
   * SAMPLE / TRIAL STEP 1: the day it is PLANNED to go, and how. Neither is an
   * event, and neither marks the sample approved, sent or received. A build that
   * predates the questions sends neither, and both stay null: the server never
   * invents an answer nobody gave. Anything that is not one of the two modes is
   * dropped rather than refused, the same trade the reason code makes above: an
   * APK cannot be recalled and a request from a real shop must not be lost to a
   * spelling.
   */
  plannedSendDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  sendingMode: z.string().max(30).nullish(),
});

/**
 * A mark on a sample that already exists — a docket, a delivery, a review.
 *
 * §I, §J and §K, and the reason it is a schema of its own: the two carry
 * different payloads and were being parsed by one. A docket arrives with a
 * sample id and a courier and no `customerId`, which the non-partial
 * `sampleSchema` refused — and the salesman was told his docket was invalid.
 * Working around it by sending the customer id along made it worse rather than
 * better: the handover path's insert is `onConflictDoNothing`, so it did not
 * fail, it quietly wrote another "Sample handed to X" line onto the customer's
 * timeline for every mark.
 *
 * Partial like every other update. What is NOT partial is the rule below it: a
 * rejection has to say why, because a sample rejected with nothing written down
 * teaches nobody anything and the next one goes out exactly the same.
 *
 * The state machine itself is `lib/actions/lead-samples.ts` and is not
 * duplicated here. This writes the columns the salesman established in the
 * field and lets the office's own transitions own the approvals.
 */
async function handleSampleUpdate(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = sampleUpdateSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const [existing] = await db
    .select({
      id: mbosSamples.id,
      customerId: mbosSamples.customerId,
      salesmanId: mbosSamples.salesmanId,
      /* Both read for one reason: a cancellation is dated on the transition
         and never again. See the stamp below. */
      state: mbosSamples.state,
      cancelledAt: mbosSamples.cancelledAt,
      /* Read for the same reason `cancelledAt` is: a review is dated once, on
         the transition, and a re-sent item must not move the day. */
      reviewedAt: mbosSamples.reviewedAt,
      dispatchedAt: mbosSamples.dispatchedAt,
      receivedAt: mbosSamples.receivedAt,
      trialOutcome: mbosSamples.trialOutcome,
      rejectionReason: mbosSamples.rejectionReason,
    })
    .from(mbosSamples)
    .where(eq(mbosSamples.id, item.entityId))
    .limit(1);

  /* A retry rather than a rejection: the handover is a separate outbox item and
     may simply not have drained yet. The same answer `handleLeadUpdate` gives
     for a lead that has not reached the office. */
  if (!existing) {
    return {
      kind: "retry",
      message:
        "That sample has not reached the office yet, so there is nothing to move along. It will be tried again once it has.",
    };
  }

  const found = await scopedCustomer(principal, existing.customerId);
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;

  /*
   * A HANDSET MAY WALK THE SAMPLE ALONG; IT MAY NOT APPROVE IT.
   *
   * `state` was written straight from the payload, so a salesman could send
   * `approved` on the trial he had just asked for — the stock went out on his
   * own say-so, past the desk and past `sample.approve` — or skip from
   * `requested` to `dispatched` with nobody having said yes at all. The moves
   * that are his (handed over, received, tried, reviewed, called off) go
   * through exactly as before; the two that are a decision need the
   * capability, which a field manager holds and a salesman does not. The rule
   * is `handsetSampleRefusal`, pure and tested beside the office's own copy
   * of the machine.
   */
  const moveRefused = handsetSampleRefusal({
    from: existing.state,
    to: p.state,
    canApprove: canAny(await hatsFor(principal.user), "sample.approve"),
  });
  if (moveRefused) {
    return { kind: "rejected", value: reject("not_permitted", moveRefused) };
  }

  /*
   * §K — A REJECTION HAS TO SAY WHY.
   *
   * The same rule as a lost lead and an On Hold, and for the same reason: a
   * sample turned down with nothing written down teaches nobody anything, and
   * the next one goes out exactly the same. It reads what is already stored as
   * well as what arrived, so a verdict recorded a second time does not demand
   * the reason again. `more_testing` is deliberately outside it — "try it on a
   * different substrate" is an opinion rather than a refusal, and demanding a
   * rejection reason for one would be asking why about something nobody
   * rejected.
   */
  /*
   * THE HANDSET SAYS WHY IN ITS FEEDBACK, NOT IN THIS FIELD — and every
   * rejection it sent was refused for it.
   *
   * The phone demands one of three boxes before it will save a "No" — what
   * else they said, what they said about the price, how it compared — and
   * sends them as `feedback`. It has never sent `rejectionReason`, so this
   * check read nothing, refused every field rejection as "no reason", and the
   * trial stayed pending in the office while the salesman's screen said
   * Saved. Those three boxes ARE the reason; it is derived from them here, in
   * that order, and stored, so the office's own column reads what he said.
   */
  const derivedRejectionReason =
    p.trialOutcome === "rejected" && !p.rejectionReason?.trim() && p.feedback
      ? [p.feedback.otherComments, p.feedback.priceFeedback, p.feedback.competitorComparison]
          .map((x) => x?.trim())
          .filter(Boolean)
          .join(" · ")
          .slice(0, 500) || null
      : null;
  if (derivedRejectionReason) p.rejectionReason = derivedRejectionReason;

  if (
    p.trialOutcome === "rejected" &&
    !(p.rejectionReason ?? existing.rejectionReason)?.trim()
  ) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `The sample to ${customer.name} was marked rejected with no reason. Say what was wrong with it — the next one goes out the same otherwise.`,
      ),
    };
  }

  const changed: Partial<typeof mbosSamples.$inferInsert> = { updatedAt: new Date() };
  if (p.state != null) changed.state = p.state;
  if (p.reasonCode != null) changed.reasonCode = p.reasonCode;
  if (p.cancelReasonCode != null) changed.cancelReasonCode = p.cancelReasonCode;
  if (p.cancelReason != null) changed.cancelReason = p.cancelReason;
  /*
   * A CANCELLED SAMPLE WITH NO `cancelled_at` IS ONE NO SCREEN CAN DATE, and
   * that is what this path wrote: the handset moves `state` and the office's
   * own `cancelSample` is what stamps the day. So a trial called off from a
   * phone read as cancelled on the desk, with nothing anywhere saying when,
   * and every report that groups cancellations by month simply had no row for
   * it. Stamped only on the TRANSITION, so a re-sent item — an outbox retrying
   * over a bad connection is the ordinary case — cannot move the day of a
   * cancellation to whenever the sync finally got through.
   */
  if (p.state === "cancelled" && existing.state !== "cancelled" && !existing.cancelledAt) {
    changed.cancelledAt = new Date();
  }
  /*
   * AND A REVIEWED SAMPLE WITH NO `reviewed_at` IS THE SAME BUG, one state
   * along — see the schema for what it cost the three readers of that column.
   *
   * THE PHONE'S OWN CLOCK IS PREFERRED HERE, unlike the activity figures a
   * salesman is measured on, which read `server_created_at` because a handset's
   * owner can set its clock. Nothing is paid on this date: it is the day
   * somebody heard what the shop thought, the review is routinely taken in a
   * market with no signal and synced that evening or the next morning, and the
   * server's clock would then report the sync rather than the conversation.
   * Where an older build sends the state and no date — or where the field is
   * dropped for any other reason — the arrival is a worse answer than the
   * truth and a far better one than null, which is what this wrote before.
   *
   * Stamped ONLY on the transition, so a retrying outbox cannot move the day,
   * and `reviewedById` goes on beside it: a verdict with nobody behind it is
   * the same shape as a payment nobody vouched for.
   */
  const reviewing =
    (p.state === "reviewed" || (p.trialOutcome != null && p.trialOutcome !== "pending")) &&
    existing.state !== "reviewed" &&
    !existing.reviewedAt;
  if (reviewing) {
    changed.reviewedAt = p.reviewedAt != null ? new Date(p.reviewedAt) : new Date();
    changed.reviewedById = principal.user.id;
  }
  if (p.application != null) changed.application = p.application;
  if (p.courierName != null) changed.courierName = p.courierName;
  if (p.expectedDeliveryDate != null) changed.expectedDeliveryDate = p.expectedDeliveryDate;
  if (p.trialCompletedAt != null) changed.trialCompletedAt = new Date(p.trialCompletedAt);
  if (p.deliveredAt != null) changed.deliveredAt = new Date(p.deliveredAt);
  if (p.deliveryPhotoId != null) changed.deliveryPhotoId = p.deliveryPhotoId;
  if (p.followUpDate != null) changed.followUpDate = p.followUpDate;
  if (p.feedbackNotes != null) changed.feedbackNotes = p.feedbackNotes;
  if (p.trialOutcome != null) changed.trialOutcome = p.trialOutcome;
  if (p.dispatchedAt != null) changed.dispatchedAt = new Date(p.dispatchedAt);
  /*
   * TWO NAMES, ONE COLUMN — see the schema, which says the same thing from the
   * other end. Two teams built §15 at once and each named the docket and the
   * customer's confirmation for itself; the columns were merged, and the WIRE
   * cannot be, because an APK in somebody's pocket goes on sending whichever
   * word its build was written with. Whichever arrives is written to the one
   * column, and `??` rather than an if-chain so a payload carrying both cannot
   * land two different answers about one fact.
   */
  const docket = p.trackingNumber ?? p.courierDocket;
  if (docket != null) changed.trackingNumber = docket;
  const confirmed = p.receivedConfirmedAt ?? p.receivedAt;
  if (p.trialStartedAt != null) changed.trialStartedAt = new Date(p.trialStartedAt);
  if (p.satisfaction != null) changed.satisfaction = p.satisfaction;
  if (p.additionalRequirement != null) {
    changed.additionalRequirement = p.additionalRequirement;
  }
  if (p.rejectionReason != null) changed.rejectionReason = p.rejectionReason;
  /* Who said it arrived, recorded with the fact. A confirmation with nobody
     behind it is the same shape as a payment nobody vouched for. */
  if (confirmed != null) {
    changed.receivedAt = new Date(confirmed);
    changed.receivedReportedById = principal.user.id;
  }

  await db.update(mbosSamples).set(changed).where(eq(mbosSamples.id, item.entityId));
  await bindMbosMedia(p.deliveryPhotoId, "mbos_sample", item.entityId, principal.user.id);

  /* §16 — one review per sample. A second opinion is a second sample, which is
     what the unique index says, so a re-sent item updates rather than duplicates. */
  if (p.feedback) {
    const f = Object.fromEntries(
      Object.entries(p.feedback).filter(([, v]) => v != null),
    );
    if (Object.keys(f).length) {
      await db
        .insert(sampleFeedback)
        .values({
          id: `sfb_${randomUUID().slice(0, 12)}`,
          sampleId: item.entityId,
          customerId: existing.customerId,
          ...f,
          recordedById: principal.user.id,
        })
        .onConflictDoUpdate({
          target: sampleFeedback.sampleId,
          set: { ...f, recordedAt: new Date(), recordedById: principal.user.id },
        });
    }
  }


  /*
   * §R — B3-09 named these as unbuildable because there was no record to
   * project from. There is now: Phase 4 gave a sample a dispatch and a
   * confirmed receipt, so the two entries the brief asks for have sources.
   *
   * `sourceRecordId` carries the STAGE as well as the id, because the natural
   * key is (app, kind, source row) and three events about one sample would
   * otherwise collapse onto one row — the first written would win and the
   * receipt would never appear.
   */
  if (p.dispatchedAt != null) {
    await writeTimeline(db, {
      customerId: customer.id,
      eventType: MBOS_EVENT.sampleDispatched,
      sourceRecordId: `${item.entityId}:dispatched`,
      occurredAt: new Date(p.dispatchedAt),
      actorUserId: principal.user.id,
      summary: `Sample sent${p.courierName ? ` by ${p.courierName}` : ""}${docket ? ` (${docket})` : ""}`,
    }).catch(() => {});
  }
  if (confirmed != null && !existing.receivedAt) {
    await writeTimeline(db, {
      customerId: customer.id,
      eventType: MBOS_EVENT.sampleReceived,
      sourceRecordId: `${item.entityId}:received`,
      occurredAt: new Date(confirmed),
      actorUserId: principal.user.id,
      summary: "Customer confirmed the sample arrived",
    }).catch(() => {});
  }
  if (p.trialOutcome && p.trialOutcome !== "pending") {
    await writeTimeline(db, {
      customerId: customer.id,
      eventType: MBOS_EVENT.sampleReview,
      sourceRecordId: `${item.entityId}:review`,
      /* The day the shop gave its verdict, not the day the outbox drained —
         the same date the row is now stamped with, so the customer's history
         and `mbos_samples.reviewed_at` cannot say two different things about
         one trial. */
      occurredAt: p.reviewedAt != null ? new Date(p.reviewedAt) : new Date(),
      actorUserId: principal.user.id,
      /* Three verdicts, not two. `more_testing` is the answer the two-value
         version could not give — a trial that happened and produced an opinion
         — and folding it into the `else` would have printed "Sample rejected"
         on a customer who asked to try it again. */
      summary:
        p.trialOutcome === "approved"
          ? `Sample approved${p.satisfaction ? ` — ${p.satisfaction}` : ""}`
          : p.trialOutcome === "more_testing"
            ? `More testing wanted${p.satisfaction ? ` — ${p.satisfaction}` : ""}`
            : `Sample rejected: ${p.rejectionReason ?? existing.rejectionReason ?? "no reason recorded"}`,
    }).catch(() => {});
  }

  /* §J — dispatched and not yet confirmed. Raised on the TRANSITION, so a
     re-sent dispatch date does not stack a second chase on somebody's list. */
  if (p.dispatchedAt != null && !existing.dispatchedAt) {
    await afterSampleDispatched(
      principal,
      existing.id,
      customer.id,
      customer.name,
      new Date(p.dispatchedAt),
      p.courierName ?? null,
      docket ?? null,
    ).catch(() => {});
  }

  /* Confirmed received starts the review clock — §K's "review call every 2–3
     days". Raised once, on the transition, so a re-sent confirmation does not
     stack a second task on somebody's list. */
  if (confirmed != null && !existing.receivedAt) {
    /*
     * AND IT ANSWERS THE CHASE. The question "where did this parcel get to"
     * has just been answered by the shop, so leaving its task open puts work
     * on somebody's list that is already done — which is how a task list stops
     * being read. Closed before the review is raised, so the two never sit
     * there together saying opposite things about the same sample.
     */
    await closeTransitChase(existing.id, principal.user.id).catch(() => {});
    await moveLeadForSample(customer.id, "sample_review", { userId: principal.user.id, hat: null, sourceApp: "mbos" });
    await afterSampleReceived(principal, existing.id, customer.id, customer.name).catch(
      () => {},
    );
  }

  /* A verdict, and both people who care are told. */
  if (p.trialOutcome && p.trialOutcome !== "pending" && existing.trialOutcome === "pending") {
    await afterSampleVerdict(
      existing.id,
      customer.id,
      customer.name,
      existing.salesmanId,
      p.trialOutcome,
      p.rejectionReason ?? null,
    ).catch(() => {});
  }

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/**
 * §J — WHERE DID THE PARCEL GET TO, and who is asked.
 *
 * THE SEAT §J NAMES IS "LOGISTICS", AND MAHEKONE ALREADY HAS IT — it is just
 * not called that. `back_office_am_id` is dispatch, billing and paperwork; the
 * back office team are the people who put things on lorries and chase them.
 * Reading the brief's word as a role to be invented is what kept this item
 * unbuilt: a fifth `users.role` value would have been a new way to see the
 * whole company's book (see the note on `customer.handOver`), to model a seat
 * that has existed since the second account manager column shipped.
 *
 * WHERE NOBODY HOLDS THAT SEAT the task still has to land somewhere, and it
 * goes to the Lead Manager — but the description SAYS it came here because no
 * back office person is named. That distinction is the whole objection this
 * item was parked on: quietly moving a job the brief puts elsewhere is
 * dishonest, and naming why it moved is not. It also turns the gap into
 * something somebody can fix, which a silent fallback never does.
 *
 * `back_office_am_id` and not `back_office_name`: a task needs somebody who can
 * sign in and close it, and that column is a name the customer master states
 * for a person who may have no login at all.
 */
async function afterSampleDispatched(
  principal: MbosPrincipal,
  sampleId: string,
  customerId: string,
  customerName: string,
  dispatchedAt: Date,
  courierName: string | null,
  trackingNumber: string | null,
): Promise<void> {
  const config = await getConfig();
  const [seats] = await db
    .select({
      backOfficeAmId: customers.backOfficeAmId,
      backOfficeName: customers.backOfficeName,
      leadManagerId: customers.leadManagerId,
      ownerId: customers.ownerId,
    })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);

  const logistics = seats?.backOfficeAmId ?? null;
  const assignee = logistics ?? seats?.leadManagerId ?? seats?.ownerId;
  if (!assignee) return;

  const days = config["mbos.samples.transitChaseAfterDays"];
  /* `calendarDate`, not `toISOString().slice(0, 10)` — that spelling answers in
     UTC, so a chase scheduled at 2am IST lands on the previous day, wrong on
     every machine equally. The §11 grep test guards it. Dated from DISPATCH
     rather than from now, because a dispatch is routinely recorded a day late
     from a phone that was offline, and the parcel does not wait for the sync. */
  const due = calendarDate(new Date(dispatchedAt.getTime() + days * 86_400_000));

  const carrier = [courierName, trackingNumber].filter(Boolean).join(" · ");
  const standingIn = logistics
    ? ""
    : " This is on your list because no back office person is named on this account — naming one sends the next chase to them.";

  await db
    .insert(mbosTasks)
    .values({
      id: gen("mbos_task"),
      title: `Where is the sample — ${customerName}`,
      description:
        `Sent${carrier ? ` by ${carrier}` : ""}, and the shop has not confirmed it arrived. Find out where it is, and either get it moving or send another. Mark the sample received once they say they have it.${standingIn}`,
      assignedToUserId: assignee,
      priority: "medium",
      dueDate: due,
      customerId,
      status: "open",
      /* The natural key with `sourceId` below: one chase per sample, so a
         re-sent dispatch cannot stack a second. */
      sourceType: "sample_in_transit",
      sourceId: sampleId,
      createdById: principal.user.id,
      updatedById: principal.user.id,
    })
    .onConflictDoNothing();

  await notifyEvent("leads.sample.in_transit", {
    message: {
      title: "A sample is on its way",
      body: `${customerName} is expecting a sample${carrier ? ` (${carrier})` : ""}. If they have not confirmed it by ${due}, chase it.`,
      kind: "info",
      mbosHref: "/samples",
    },
    to: { chaser: assignee },
    actorId: principal.user.id,
  }).catch(() => {});
}

/**
 * The chase, answered.
 *
 * `done` rather than deleted, and the row keeps its `sourceId`, because "we
 * asked where this parcel was and then it arrived" is the record of a sample
 * that went slowly — which is the only way anybody ever finds out a courier is
 * the problem. A deleted task leaves a lead that converted late and nothing
 * saying why.
 */
async function closeTransitChase(sampleId: string, actorId: string): Promise<void> {
  await db
    .update(mbosTasks)
    .set({ status: "done", completedAt: new Date(), updatedById: actorId, updatedAt: new Date() })
    .where(
      and(
        eq(mbosTasks.sourceType, "sample_in_transit"),
        eq(mbosTasks.sourceId, sampleId),
        eq(mbosTasks.status, "open"),
      ),
    );
}

/**
 * §K — the review call, once the shop actually has the sample.
 *
 * Dated from CONFIRMED RECEIPT and not from dispatch, which is the whole reason
 * `received_at` exists: a review call timed from the day we posted it rings a
 * customer who is still waiting for the parcel, and that call teaches them we
 * do not know where our own stock is.
 *
 * It goes to the Lead Manager, who runs the conversion — §K says so — falling
 * back to the salesman where a lead has no manager yet.
 */
async function afterSampleReceived(
  principal: MbosPrincipal,
  sampleId: string,
  customerId: string,
  customerName: string,
): Promise<void> {
  const config = await getConfig();
  const [lead] = await db
    .select({ leadManagerId: customers.leadManagerId, ownerId: customers.ownerId })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);

  const assignee = lead?.leadManagerId ?? lead?.ownerId;
  if (!assignee) return;

  const days = config["mbos.samples.reviewAfterDays"];
  /*
   * `calendarDate`, not `toISOString().slice(0, 10)`.
   *
   * That spelling answers in UTC, so a review scheduled at 2am IST lands on the
   * previous day — and unlike the SQL version of this mistake it is wrong on
   * every machine equally, so it never looks like a timezone bug. The §11 grep
   * test caught this one.
   */
  const due = calendarDate(new Date(Date.now() + days * 86_400_000));

  if ((await openSampleReviewTaskIds(db, sampleId)).length) return;

  await db
    .insert(mbosTasks)
    .values({
      id: gen("mbos_task"),
      title: `Sample review — ${customerName}`,
      description:
        "Have they started the trial? How did it perform, and what did they make of the quality? Anything wrong with it, and is there anything else they need. Then say approved or rejected — a rejection has to say why.",
      assignedToUserId: assignee,
      priority: "medium",
      dueDate: due,
      customerId,
      status: "open",
      sourceType: "sample_review",
      sourceId: sampleId,
      createdById: principal.user.id,
      updatedById: principal.user.id,
    })
    .onConflictDoNothing();

  await notifyEvent("leads.sample.received", {
    message: {
      title: "A sample reached the customer",
      body: `${customerName} has the sample. A review call is due on ${due}.`,
      kind: "info",
      mbosHref: "/samples",
    },
    to: {
      reviewer: {
        userId: assignee,
        title: "A sample reached the customer",
        body: `${customerName} has the sample. A review call is on your list for ${due}.`,
        kind: "info",
        mbosHref: "/samples",
      },
    },
    actorId: principal.user.id,
  }).catch(() => {});
}

/**
 * §K — the verdict, and the two people it changes work for.
 *
 * The Lead Manager decided it and the salesman has to act on it: approved sends
 * him back to negotiate, rejected tells him why before he hears it from the
 * shop. Notifying only one of them is how a salesman turns up to a shop that
 * turned us down last week.
 */
async function afterSampleVerdict(
  sampleId: string,
  customerId: string,
  customerName: string,
  salesmanId: string,
  outcome: string,
  reason: string | null,
): Promise<void> {
  const [lead] = await db
    .select({ leadManagerId: customers.leadManagerId })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);

  const approved = outcome === "approved";

  /*
   * The verdict is the end of the asking, whichever app the tasks came from. It
   * does NOT move the lead to Negotiation: that is optional and a person's call,
   * and the website never did it.
   */
  await closeSampleTasks(db, sampleId, "The customer has given their verdict.").catch(() => {});

  /*
   * THREE VERDICTS, because §15 gave the outcome a third value.
   *
   * "The customer wants to try it again on a different substrate" is neither an
   * approval nor a rejection, and a two-branch ternary would have notified the
   * salesman that his sample was REJECTED by a shop that had asked for another
   * one. It does not open negotiation either — the trial has not finished
   * saying anything yet.
   */
  const moreTesting = outcome === "more_testing";
  const title = approved
    ? "A sample was approved"
    : moreTesting
      ? "A sample needs more testing"
      : "A sample was rejected";
  const body = approved
    ? `${customerName} is happy with the trial. Talk price, or take the order.`
    : moreTesting
      ? `${customerName} tried it and wants to test it again${reason ? `: ${reason}` : ""}. The sample is not settled either way yet.`
      : `${customerName} turned the sample down: ${reason ?? "no reason recorded"}.`;

  await notifyEvent("leads.sample.reviewed", {
    message: { title, body, kind: "info", mbosHref: "/samples" },
    to: { salesman: salesmanId, leadManager: lead?.leadManagerId },
  }).catch(() => {});

}

async function handleSample(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  if (item.op === "update") return handleSampleUpdate(principal, item);

  const parsed = sampleSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const found = await scopedCustomer(principal, p.customerId);
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;

  /* THE HANDOVER OBEYS THE SAME GATE AS THE REQUEST. A phone that could record a
     sample handed to a funnel lead ahead of Qualification and the Sales
     Manager's review would be the way round `requestSample`'s check — same
     stock, no approval, and no gate. The refusal is a REJECTION, not a retry:
     the gate will not open by resending. Legacy leads are unaffected. */
  const eligible = await sampleEligibility(customer.id);
  if (eligible.applies && !eligible.eligible) {
    return { kind: "rejected", value: reject("validation", eligible.message) };
  }

  if (p.productId) {
    const [product] = await db
      .select({ name: products.name, active: products.active, status: products.status })
      .from(products)
      .where(eq(products.id, p.productId))
      .limit(1);
    if (!product || !product.active || product.status !== "ok") {
      return {
        kind: "rejected",
        value: reject(
          "product_inactive",
          `The product sampled to ${customer.name} is no longer in the catalogue, so the handover was not recorded. Log it against a product we still stock.`,
        ),
      };
    }
  }

  await db.transaction(async (tx) => {
    await tx
      .insert(mbosSamples)
      .values({
        id: item.entityId,
        customerId: customer.id,
        salesmanId: principal.user.id,
        productId: p.productId ?? null,
        quantityCans: p.quantityCans ?? null,
        requestedDate: p.requestedDate ?? null,
        /*
         * ANSWER 05 — MARK IT, NEVER REFUSE IT.
         *
         * Mahek's rule is that a sample normally wants the lead at Prospect or
         * beyond, and the desk's own form says so before the button is pressed.
         * This path cannot: an APK cannot be recalled, so handsets in the field
         * go on sending sample requests a build that never heard of the rule
         * raised — and every one of those is a salesman standing in a shop
         * doing real work. Refusing would put the request in `/rejections` and
         * lose the product, the quantity and the conversation behind it, which
         * is the same trade `handleVisit` makes about the check-in radius and
         * for the same reason: the server recomputes and never refuses.
         *
         * So the RUNG is recorded and the manager is the one who decides.
         * `leadStageAtRequest` is the column the console has always written
         * here and this path never did, so a handset sample reached the desk
         * with nothing on it saying what the lead was — and `qualifiedForSample`
         * reads a null as qualified, deliberately, because a sample against a
         * real customer carries no stage either. The result was that the mark
         * could only ever appear on samples raised at a desk, which is the half
         * of the book it matters least for.
         */
        leadStageAtRequest:
          (customer.leadStage as typeof mbosSamples.$inferInsert.leadStageAtRequest) ?? null,
        deliveredAt: p.deliveredAt ? new Date(p.deliveredAt) : null,
        deliveryPhotoId: p.deliveryPhotoId ?? null,
        followUpDate: p.followUpDate ?? null,
        /*
         * §10's two answers, written where the desk writes them. See the
         * schema above for why an unrecognised code is stored rather than
         * refused.
         *
         * `feedbackNotes` CARRIES THE APPLICATION AS WELL, and that duplicate
         * is deliberate rather than overlooked. The handset sends the
         * application in both fields because `feedback_notes` is the only one
         * of the two the PULL carries back down — `samples.reason` on the
         * phone is filled from it, and nothing on the wire sends `application`
         * yet. Dropping it here would blank the "what it is for" line on the
         * salesman's own screen on the next pull, to tidy up an office screen
         * that has drawn it for months. The duplicate goes when the wire
         * carries `application` down and `pull.ts` reads it; until then both
         * columns hold one sentence and neither is derived from the other.
         */
        reasonCode: p.reasonCode ?? null,
        application: p.application ?? null,
        plannedSendDate: p.plannedSendDate ?? null,
        sendingMode: p.sendingMode === "courier" || p.sendingMode === "hand_delivery" ? p.sendingMode : null,
        feedbackNotes: p.feedbackNotes ?? null,
        clientCreatedAt: new Date(item.clientCreatedAt),
        createdById: principal.user.id,
        updatedById: principal.user.id,
        deviceId: principal.deviceId,
      })
      .onConflictDoNothing({ target: mbosSamples.id });

    await writeTimeline(tx, {
      customerId: customer.id,
      eventType: MBOS_EVENT.sample,
      sourceRecordId: item.entityId,
      occurredAt: new Date(item.clientCreatedAt),
      actorUserId: principal.user.id,
      summary: `Sample requested for ${customer.name}${p.quantityCans ? ` — ${p.quantityCans} cans` : ""}`,
    });

    if (p.visitId) {
      await tx.execute(sql`
        update mbos_visits set linked_sample_id = ${item.entityId}, updated_at = now()
         where id = ${p.visitId}
      `);
    }
  });

  /* The delivery proof went up naming `pending` when the camera closed before
     the sample existed — filed here, or nobody could open it. */
  await bindMbosMedia(p.deliveryPhotoId, "mbos_sample", item.entityId, principal.user.id);

  /* The same move the sample desk makes. A refusal leaves the sample recorded. */
  await moveLeadForSample(customer.id, "sample_trial", { userId: principal.user.id, hat: null, sourceApp: "mbos" });

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* ------------------------------------------------------------------- leads */

/**
 * THE FOUR CODES THE OLD BUILDS WROTE, kept resolving rather than orphaned.
 *
 * `leads.sources` has never contained any of them, and there are leads on the
 * book carrying each. They are ACCEPTED here — a stored value that stops
 * resolving is the mistake `product_aliases` exists to prevent — and they are
 * never OFFERED, because the picker on both ends reads the configured list.
 * They are also never rewritten into one of the ten: `manual` meant both a
 * market enquiry and a lead the office handed over, and no migration can
 * recover which, so promoting it would be a guess dressed up as a correction.
 *
 * Retiring one is a merge on the sources report, which is a person's decision
 * and already has a screen; it is not something this file may take.
 */
const RETAINED_LEAD_SOURCES = ["manual", "referral", "cold_call", "campaign"] as const;

const leadSchema = z.object({
  /* Sent with a move to Prospect by a phone that has Submit for Verification. */
  holdForSubmit: wireBoolean.nullish(),
  name: z.string().min(1).max(200),
  companyName: z.string().max(200).nullish(),
  mobile: z.string().min(6).max(20),
  city: z.string().max(120).nullish(),
  area: z.string().max(120).nullish(),
  /*
   * The state the shop is in, picked with the town on builds that ask. Older
   * builds send none and `placeNewLead` resolves one — see it for the order.
   */
  state: z.string().max(80).nullish(),
  /*
   * The DISTRICT the area was picked under, on builds that offer a district
   * chip with the town typed beside it. Read only at create, by
   * `placeNewLead`, to file a lead whose typed town the tree does not know.
   */
  district: z.string().max(120).nullish(),
  /*
   * A STRING, AND THE LIST IS `leads.sources`.
   *
   * It was a seven-value enum typed out here, and `leads.sources` is ten codes
   * Mahek gave us — the two shared three. A hard-coded enum beside a configured
   * list is two definitions waiting to disagree, and this is what that looks
   * like once they have: every lead a field salesman raised arrived under
   * `cold_call`, `manual` or `referral`, none of which the authoritative list
   * contains, and the report that answers "where does our business come from"
   * counted each of them as a channel of its own.
   *
   * So zod checks the SHAPE and `handleLead` checks the membership, against the
   * stored list, the way `evaluateLeadStageMove` checks a reason code against
   * `leads.prospectReasons`. A manager who adds an eleventh channel on the
   * Settings screen is then not waiting on a deploy — which on a handset is an
   * APK nobody can recall.
   */
  source: z.string().trim().min(1).max(64).nullish(),
  /*
   * WHAT "OTHER" HAS TO SAY, and it is the one source that asks a second
   * question. `customers.lead_source_detail` already carries it for the web
   * form; declared here because `safeParse` strips what it does not name,
   * without a word — which is how the salesType answer was lost between the two
   * ends, one field up.
   */
  sourceDetail: z.string().max(500).nullish(),
  estimatedPotentialPaise: z.number().int().nonnegative().nullish(),
  /*
   * THE FUNNEL'S RUNGS, and the original six are still first.
   *
   * An APK cannot be recalled, so the wire has to keep meaning what it meant:
   * a handset that has never heard of the funnel goes on sending `new` and
   * `contacted` against a lead carrying no sales type, and that lead goes on
   * climbing `LEGACY_LADDER` exactly as it did. What is added is the
   * seventeen new values, which only a build that knows about them can send.
   */
  stage: z
    .enum([
      "new",
      "contacted",
      "qualified",
      "negotiation",
      /*
       * `on_hold` is on the WIRE and not on any ladder, which is why it sits
       * here and not in `LeadStage`. It is a legacy-ladder answer — a lead
       * somebody has parked with a reason — and the funnel has no rung for it;
       * the branch below stands it aside from the gate, because asking a
       * ladder about a stage that is not on it can only ever refuse.
       */
      "on_hold",
      "won",
      "lost",
      "suspect",
      "prospect",
      "qualification",
      "sample_trial",
      "sample_received",
      "sample_review",
      "first_order",
      "delivery",
      "payment",
      "second_order",
      "customer",
      "management_review",
      "commercial_discussion",
      "distributor_approval",
      "distributor_agreement",
      "initial_stock_order",
      "active_distributor",
    ])
    .nullish(),
  /* §2 — which of the three ways we are selling, and therefore which ladder. */
  salesType: z.enum(["direct", "distributor", "third_party"]).nullish(),
  /*
   * §26 §5 §28 — the CODE behind a move, from the matching configured list.
   *
   * Distinct from `lostReason` below, which is the free text this schema has
   * always carried and which older builds still send. Both are read: a code is
   * countable and a sentence is not, but refusing a loss because the handset in
   * somebody's pocket predates the list would lose the loss.
   */
  reasonCode: z.string().max(80).nullish(),
  /* §6 — the eight answers a Suspect owes before it may be a Prospect. */
  customerType: z
    .enum(["dealer", "manufacturer", "distributor", "retailer", "private_limited_user"])
    .nullish(),
  monthlyLitres: litresSchema.nullish(),
  competitor: z.string().max(200).nullish(),
  requiredProductId: z.string().nullish(),
  contactPerson: z.string().max(200).nullish(),
  decisionMaker: z.string().max(200).nullish(),
  creditDaysWanted: z.number().int().min(0).max(365).nullish(),
  application: z.string().max(500).nullish(),
  gstin: z.string().max(20).nullish(),
  /* §9 §11 — the checklist, keyed by condition id. Merged, never replaced. */
  qualification: z.record(z.string(), z.union([z.boolean(), z.string()])).nullish(),
  /*
   * §11 — the thirty a distributor answers, as the handset holds them.
   *
   * A field the handset SENDS and the schema does not name is stripped by
   * `safeParse` without a word, which is the quietest failure on this wire: the
   * salesman fills four screens standing in a godown, the sync says `accepted`,
   * and the office has nothing. Named here so it lands, and merged into
   * `distributor_profiles` rather than written over it — the office fills the
   * commercial half of that row and must not lose it to a phone that has never
   * seen those columns.
   */
  distributorProfile: z.record(z.string(), z.unknown()).nullish(),
  /*
   * §23 — the chain, named on the lead rather than reconstructed at conversion.
   *
   * `thirdParty` is the mark; the other two are who invoices the shop and which
   * of their own people covers it. AGENTS.md is explicit that no IMPORT may set
   * the mark — this is not an import, it is a salesman standing in the shop
   * saying who delivers to it, which is the one place the answer is actually
   * known.
   */
  thirdParty: wireBoolean.nullish(),
  distributorCustomerId: z.string().nullish(),
  distributorSalesmanId: z.string().nullish(),
  /*
   * §18 — what the customer said when asked for the first order.
   *
   * LOAD-BEARING, and the reason this omission mattered more than the other
   * three: `gateTo(..., "first_order")` refuses without an expected date. With
   * the field stripped on the way in, a salesman could pass that rung on his own
   * phone — his copy of the engine had the date — and be refused at the office,
   * with the two halves of one engine disagreeing about one lead. An offline
   * gate is only worth having if the same answer survives the wire.
   */
  expectedOrderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  expectedOrderValuePaise: z.number().int().nonnegative().nullish(),
  /*
   * §5.5 — THE OTHER TWO THIRDS OF A COMMITMENT, and until they were declared
   * here the handset could not send them at all.
   *
   * Mahek's answer is that a commitment is a date AND a quantity, with what is
   * in the way beside it. `recordExpectedOrder` had nowhere to put either: a
   * field this schema does not name is stripped by `safeParse` IN SILENCE —
   * no refusal, no log, no rejection row — so the salesman would have typed
   * the size in, seen "saved", and the column would have stayed null for ever.
   * `mbos-payload-contract.test.ts` refuses a field on a payload that no
   * schema accepts for exactly that reason, and it held the handset back to
   * `kv` until this landed. A field the app sends is a field the office has
   * promised to hold.
   *
   * POSITIVE rather than non-negative, unlike the value beside it. Zero cans
   * is not a small promise, it is a promise of nothing — and the handset
   * refuses it at the sheet in those words. A value of zero is different: the
   * price has not been agreed, which is a real state and one of the blockers.
   */
  expectedOrderQuantityCans: z.number().int().positive().nullish(),
  /*
   * A CODE, checked against the STORED list rather than against an enum typed
   * out here — the way `evaluateLeadStageMove` checks a prospect reason
   * against `leads.prospectReasons`. A hard-coded list beside a configured one
   * is two definitions waiting to disagree, and the disagreement arrives the
   * day a manager rewords a blocker on the Settings screen: every commitment
   * taken on an older APK would then be refused, or worse, stored under a code
   * nothing resolves. zod checks the SHAPE; `handleLeadUpdate` checks the
   * membership.
   */
  expectedOrderBlockerCode: z.string().trim().min(1).max(64).nullish(),
  /* §24 — what happens next, on what day, and who is doing it. */
  nextAction: z
    .object({
      action: z.string().min(1).max(300),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      ownerId: z.string().min(1),
      outcome: z.string().max(500).nullish(),
    })
    .nullish(),
  /*
   * §4 — that the Suspect question has been answered.
   *
   * Epoch milliseconds, like every other instant on this wire. It is sent
   * rather than derived because the salesman answers it standing in the shop
   * and the answer is his, not the server's guess from a stage that may have
   * arrived hours later.
   */
  suspectDecidedAt: z.number().nullish(),
  nextFollowUpDate: z.string().nullish(),
  notes: z.string().max(4000).nullish(),
  gpsLat: z.number().nullish(),
  gpsLng: z.number().nullish(),
  /* Where the shop is, in words. `city`/`area` are the filters; this is what
     somebody reads to find the door. */
  address: z.string().max(500).nullish(),
  requirement: z.string().max(1000).nullish(),
  /*
   * THE SAME ANSWER UNDER TWO NAMES, and both are accepted rather than one
   * chosen.
   *
   * `monthlyLitres` above is what the funnel build sends and what `openLeads`
   * sends back down; `monthlyVolumeLitres` is what the build already in
   * somebody's pocket sends up. An APK cannot be recalled, so dropping either
   * name would silently strip the answer off half the handsets in the field —
   * the quietest failure on this wire, since `safeParse` removes an unnamed
   * field without a word. One column, `lead_monthly_volume_litres`, written
   * from whichever arrived.
   */
  monthlyVolumeLitres: litresSchema.nullish(),
  /* An `attachments` id the media queue will fill in later — see
     `bindMbosMedia`. It routinely names a file whose bytes are still on the
     phone, which is why nothing here checks that it exists. */
  shopPhotoId: z.string().max(80).nullish(),
  /* The one competitor question worth asking cold. The full record — price,
     credit days, strengths — is `mbos_competitor_records`, asked on a visit. */
  competitorName: z.string().max(200).nullish(),
  /* §L — what was agreed once negotiation opened. On the customer rather than
     the order: terms are the standing arrangement, and the first order is
     priced under them rather than carrying them. */
  deliveryTerms: z.string().max(1000).nullish(),
  agreedTerms: z.string().max(2000).nullish(),
  lostReason: z.string().max(500).nullish(),
  /* Why a held or stuck lead is not moving. Demanded for `on_hold`, and for a
     lead the salesman is keeping as a Suspect past the decision visit. */
  holdReason: z.string().max(500).nullish(),
  /*
   * §— THE DAY A PARK ENDS, which is the difference between a pause and a
   * quiet death.
   *
   * `lead_hold_resume_date` has existed since `0151` and the web has demanded
   * one on every park since; the handset could not park a lead at all, so this
   * schema never had to name it — and the moment the phone could, a park would
   * have arrived with the reason accepted and the date SILENTLY STRIPPED,
   * which is the failure `mbos-payload-contract.test.ts` exists for. A parked
   * lead with no resume date is on nobody's worklist at either end.
   *
   * Nullish because an APK cannot be recalled and the builds already in
   * pockets send none. The CODE beside it is `reasonCode` above, which the
   * wire has always carried for a stage move and which the hold branch below
   * now writes to `lead_hold_reason_code` — one field for "why did this move",
   * rather than a second spelling of it that could disagree.
   */
  holdResumeDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  /** Out of the way, not gone — a filter on every read, never a delete. */
  archived: wireBoolean.nullish(),
  /** The shop this lead became, so the two records stay joined up. */
  convertedCustomerId: z.string().nullish(),
  /*
   * §9 — CONFIRM · CORRECT · UNABLE TO VERIFY, made in the shop rather than
   * on a call.
   *
   * The same three-answer row the manager's validation call produces, arriving
   * through the other door: the salesman's own second visit, where nobody rang
   * anybody. That is what `validation_id` being NULL means on the row this
   * writes, and it is the only thing separating the two doors — a second
   * column saying which would be a column that can contradict the first.
   *
   * ALL THREE VERDICTS TRAVEL, not only the corrections. A confirmation is the
   * evidence that somebody asked again and got the same answer, which is the
   * whole of what the second visit buys; keeping only disagreements would
   * leave a record in which nothing was ever checked and found right.
   *
   * `nullish` because an APK cannot be recalled and every build already in a
   * pocket sends none — and CAPPED, because this is a list a device somebody
   * owns can make as long as it likes. Forty is far above the nine findings
   * a screen can actually answer, so the cap refuses only a payload nothing
   * legitimate produces.
   */
  fieldChecks: z
    .array(
      z.object({
        field: z.string().min(1).max(80),
        verdict: z.enum(["confirmed", "corrected", "unverified"]),
        original: z.string().max(2000).nullish(),
        corrected: z.string().max(2000).nullish(),
        reason: z.string().max(2000).nullish(),
        /* Epoch milliseconds, like every other instant on this wire. It is the
           moment he answered, standing in the shop, and not the moment the
           outbox drained — which on a beat with no signal is days later. */
        at: z.number().nullish(),
      }),
    )
    .max(40)
    .nullish(),
});

/**
 * Moving a lead along: a stage, a note, a follow-up date, an archive.
 *
 * Partial like every other update — see `handleTaskUpdate`. The name and the
 * mobile are required to CREATE a lead and are not resent to change its stage,
 * so the create schema refused all five of the handset's edits.
 */
/**
 * What a salesman said about a lead that was a customer by the time it arrived:
 * the new note and the next action, as dated lines on the customer's timeline.
 * Nothing on the customer row is touched — the lead columns mean nothing on
 * it — and the natural key is the outbox item's own, so a resend writes no
 * second line.
 */
async function noteOnConvertedLead(
  principal: MbosPrincipal,
  existing: NonNullable<Awaited<ReturnType<typeof leadRow>>>,
  item: SyncItem,
  p: { notes?: string | null; nextAction?: { action: string; date: string } | null },
): Promise<Handled> {
  const refused = await leadWriteRefusal(principal, existing, { asCustomer: true });
  if (refused) return { kind: "rejected", value: refused };

  const [stored] = await db
    .select({ notes: customers.leadNotes })
    .from(customers)
    .where(eq(customers.id, existing.id))
    .limit(1);
  const said = newNoteText(stored?.notes ?? null, p.notes ?? null);
  const at = new Date(item.clientCreatedAt || Date.now());
  const lines: { key: string; summary: string }[] = [];
  if (said) lines.push({ key: "note", summary: `Note: ${said}`.slice(0, 500) });
  if (p.nextAction?.action?.trim()) {
    lines.push({ key: "next", summary: `Next: ${p.nextAction.action.trim()} (${p.nextAction.date})`.slice(0, 500) });
  }
  for (const line of lines) {
    await writeTimeline(db, {
      customerId: existing.id,
      eventType: MBOS_EVENT.fieldNote,
      sourceRecordId: `${item.idempotencyKey}:${line.key}`,
      occurredAt: at,
      actorUserId: principal.user.id,
      summary: line.summary,
    });
  }
  return { kind: "accepted", value: { serverId: existing.id } };
}

/**
 * A handset may CREATE a third-party shop, but changing an EXISTING shop's
 * Direct/Third-party mark or its distributor is Accounts' and Admin's
 * (`customer.classify`). Refusing would throw away the rest of what the
 * salesman typed and park the item in his rejections; so the item is accepted,
 * the classification is simply not applied, and the request is recorded —
 * `sync_conflicts` (what he asked, what was kept, who) plus a bell for the
 * Accounts managers — so no work is lost and nobody has to guess why the phone
 * and the office disagree. Builds in the field resend the mark on every edit,
 * so a request that changes nothing records nothing.
 */
async function withholdClassification<
  T extends { thirdParty?: boolean | null; distributorCustomerId?: string | null; distributorSalesmanId?: string | null },
>(
  principal: MbosPrincipal,
  existing: { id: string; name: string; thirdParty?: boolean | null },
  p: T,
): Promise<T> {
  const wantsMark = p.thirdParty != null && p.thirdParty !== Boolean(existing.thirdParty);
  let wantsDistributor = false;
  let current: { id: string | null; name: string | null } = { id: null, name: null };
  if (p.distributorCustomerId) {
    const [link] = await db
      .select({ id: customerDistributors.distributorCustomerId, name: customers.name })
      .from(customerDistributors)
      .innerJoin(customers, eq(customers.id, customerDistributors.distributorCustomerId))
      .where(eq(customerDistributors.customerId, existing.id))
      .limit(1);
    current = { id: link?.id ?? null, name: link?.name ?? null };
    wantsDistributor = p.distributorCustomerId !== current.id;
  }
  if (!wantsMark && !wantsDistributor) return p;
  if (await canFor(principal.user, "customer.classify")) return p;

  const now = new Date();
  const asks: { field: string; asked: string; kept: string }[] = [];
  if (wantsMark) {
    asks.push({
      field: "third_party",
      asked: p.thirdParty ? "third-party customer" : "direct customer",
      kept: existing.thirdParty ? "third-party customer" : "direct customer",
    });
  }
  if (wantsDistributor) {
    const [asked] = await db.select({ name: customers.name }).from(customers).where(eq(customers.id, p.distributorCustomerId!)).limit(1);
    asks.push({
      field: "distributor",
      asked: `${asked?.name ?? "Unknown"} (${p.distributorCustomerId})`,
      kept: current.id ? `${current.name} (${current.id})` : "none - Distributor Pending",
    });
  }
  for (const a of asks) {
    await db
      .insert(syncConflicts)
      .values({
        id: `cfl_${randomUUID().slice(0, 12)}`,
        entityType: "customers",
        entityId: existing.id,
        field: a.field,
        sheetValue: a.asked,
        appValue: a.kept,
        decidedById: principal.user.id,
        decidedAt: now,
        resolution: "Asked from a handset; not applied - only Accounts and Admin change this.",
      })
      .onConflictDoNothing();
  }
  await db.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId: principal.user.id,
    action: "customer.classificationRequested",
    entityType: "customer",
    entityId: existing.id,
    beforeState: Object.fromEntries(asks.map((a) => [a.field, a.kept])) as never,
    afterState: Object.fromEntries(asks.map((a) => [a.field, a.asked])) as never,
  });
  const accounts = await db
    .select({ id: users.id })
    .from(users)
    .innerJoin(appAccess, eq(appAccess.userId, users.id))
    .where(and(eq(appAccess.app, "accounts"), eq(appAccess.role, "manager"), eq(users.active, true)));
  await notifyEvent("customers.classification.requested", {
    message: {
      title: `Change requested for ${existing.name}`,
      body: `${principal.user.name} asked from the field app: ${asks.map((a) => `${a.field === "distributor" ? "distributor" : "type"} ${a.asked}`).join("; ")}. Not applied - it is yours to decide.`,
      kind: "warn",
      href: `/accounts/customers/${existing.id}`,
    },
    to: { accounts: accounts.map((u) => u.id) },
    actorId: principal.user.id,
  }).catch(() => {});

  return { ...p, thirdParty: undefined, distributorCustomerId: undefined, distributorSalesmanId: undefined };
}

async function handleLeadUpdate(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = leadSchema.partial().safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  /* An older handset's "Convert to customer" sends `won` beside
     `convertedCustomerId`. Conversion is no longer a thing a button does (see
     below), so that `won` is dropped with it rather than parking a lead that
     never ordered on a rung that says it did. */
  let p =
    parsed.data.convertedCustomerId != null && parsed.data.stage === "won"
      ? { ...parsed.data, stage: undefined }
      : parsed.data;

  const existing = await leadRow(item.entityId);
  /*
   * The hold reason is fetched BESIDE the lead rather than added to
   * `LEAD_COLUMNS`.
   *
   * That row is what every gate in `lead-gates.ts` reads, and `on_hold` is not
   * on any ladder — widening the shape every rung in the funnel is evaluated
   * against, to carry a legacy-ladder answer none of them consults, would put a
   * column in front of thirty callers to serve one. What it is for is the rule
   * below, which reads what is already stored so a lead held last week is not
   * asked for its reason again.
   */
  const [held] = existing
    ? await db
        .select({ holdReason: customers.leadHoldReason })
        .from(customers)
        .where(eq(customers.id, item.entityId))
        .limit(1)
    : [];

  if (!existing) {
    return {
      kind: "retry",
      message:
        "That lead has not reached the office yet, so there is nothing to change. It will be tried again once it has.",
    };
  }

  /* A NOTE OR A NEXT ACTION ON A LEAD THAT HAS SINCE BECOME A CUSTOMER is
     kept on the customer's timeline rather than refused — see
     `lib/mbos/converted-lead-note.ts`. Anything else still meets the refusal
     below. */
  if (existing.kind !== "lead" && survivesConversion(item.payload)) {
    return noteOnConvertedLead(principal, existing, item, p);
  }

  /* WHOSE LEAD IT IS, before a single column is written — see
     `leadWriteRefusal`. This row is loaded by the id the PAYLOAD names. */
  const refused = await leadWriteRefusal(principal, existing);
  if (refused) return { kind: "rejected", value: refused };

  /* DIRECT / THIRD-PARTY AND THE DISTRIBUTOR ARE ACCOUNTS' (Dec 2026): a change
     to an existing shop is accepted, not applied, and recorded for Accounts. */
  p = await withholdClassification(principal, existing, p);

  /*
   * THE SALES MANAGER A LEAD IS UNDER DOES NOT FILL IN ITS QUALIFICATION.
   *
   * The Salesman who owns it collects the answers and she reviews them. The web
   * actions refuse her for the same reason; this is the handset's door to the
   * same rule, for a Sales Manager who happens to be signed in on a phone. A
   * refusal, not a retry: nothing about the lead will change by waiting.
   */
  if (
    p.qualification != null ||
    p.gstin != null ||
    p.application != null ||
    p.creditDaysWanted != null
  ) {
    const barred = await qualificationCollectorRefusal(principal.user, existing);
    if (barred) return { kind: "rejected", value: reject("not_permitted", barred) };
  }

  /*
   * §23 — WHO BILLS THIS SHOP IS CHECKED BEFORE ANYTHING IS WRITTEN.
   *
   * A distributor is an account we invoice: a real customer, not a lead and
   * not itself a third-party shop. The handset's picker offered the whole
   * book, and a bad pick used to be DROPPED here while `thirdParty: true` was
   * written anyway — a shop marked "billed by somebody else" with nobody
   * billing it, which is the one state AGENTS.md says must not exist. Refused
   * in words instead, before the mark lands, so the salesman picks again.
   *
   * And the mark alone, with no distributor named now or before, is refused
   * for the same reason.
   */
  let billerToLink: { id: string; name: string } | null = null;
  if (p.distributorCustomerId) {
    const [biller] = await db
      .select({ id: customers.id, name: customers.name, kind: customers.kind, thirdParty: customers.thirdParty })
      .from(customers)
      .where(and(eq(customers.id, p.distributorCustomerId), isNull(customers.deletedAt)))
      .limit(1);
    if (!biller || biller.kind !== "customer" || biller.thirdParty) {
      return {
        kind: "rejected",
        value: reject(
          "validation",
          `${biller?.name ?? "That account"} cannot bill ${existing.name}: only an account we invoice ourselves can be a distributor, not a lead or another third-party shop. Pick again under "Who bills this shop".`,
        ),
      };
    }
    billerToLink = { id: biller.id, name: biller.name };
  }
  /* A shop marked third-party with NO distributor named is saved as Distributor
     Pending (Dec 2026) — it used to be refused here, which lost the salesman's
     whole update. Accounts name the distributor later. */

  /*
   * A LOSS DECIDED BEFORE THE OFFICE REOPENED THE LEAD IS NOT A LOSS OF THE LEAD
   * AS IT NOW STANDS.
   *
   * The outbox drains hours later against a book that has moved. A salesman who
   * marked a lead Lost with no signal, and an office user who then reversed it,
   * have made two decisions in an order the phone could not see — and without
   * this the late arrival of the first quietly undid the second, because the
   * move below is judged against the lead's CURRENT rung (`qualification`),
   * from which `lost` is always allowed.
   *
   * `clientCreatedAt` is the moment the salesman pressed the button (the
   * queue's `createdAt`), not the moment the outbox drained, which is exactly
   * the comparison wanted: was this decided before or after the reopen. It is
   * REFUSED in words rather than dropped, so it lands in his rejections with its
   * payload intact and he can close the lead again if it is still the answer —
   * the phone then holds the reopened lead, which the same pull delivers. A
   * loss decided AFTER the reopen is untouched, and so is a lead that is already
   * Lost (nothing to undo).
   */
  if (p.stage === "lost" && existing.leadStage !== "lost") {
    const reopen = await latestReopen(item.entityId);
    if (reopen && reopen.at.getTime() > item.clientCreatedAt) {
      return {
        kind: "rejected",
        value: reject(
          "validation",
          `${existing.name} was marked lost on this phone before the office reopened it, so the loss was not applied. The lead is open again — if it is still lost, close it again from the lead.`,
        ),
      };
    }
  }

  if (p.stage === "lost" && !p.lostReason && !p.reasonCode) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `${existing.name} was marked lost with no reason. A loss nobody explained teaches nothing — reopen it and say what happened.`,
      ),
    };
  }

  /* ONE LADDER (Nov 2026): every lead goes through the gates, whatever its
     sales type. An older handset still sends the retired words (`contacted`,
     `qualified`, `won`); they are read as the rung that means the same thing
     on the ladder before anything is compared or asked. */
  const onTheFunnel = true;
  const wantedStage = p.stage != null ? foldStage(p.stage as LeadStage) : null;
  /* `on_hold` goes through the same move as every other stage.
     `evaluateLeadStageMove` answers a park before it asks the ladder anything
     (it is on no ladder), refusing only a lead that has ENDED — so the park
     is written by `applyLeadStageMove`, with its transition row, rather than
     being dropped as it was once every lead went through the gates. */
  /*
   * A PHONE THAT CHANGES THE KIND OF SALE SENDS THE LEAD BACK TO SUSPECT in the
   * same item (every build up to now does). The office does not put a lead down
   * that way, and refusing it would land after the sales type was written. So
   * the stage half is dropped: the lead keeps its rung, the rest is applied.
   */
  const resetByTypeChange =
    p.salesType != null && p.salesType !== existing.leadSalesType && wantedStage === "suspect";
  const movingStage =
    wantedStage != null &&
    !resetByTypeChange &&
    wantedStage !== foldStage((existing.leadStage ?? "suspect") as LeadStage);
  const parking = movingStage && wantedStage === "on_hold";

  /*
   * ON HOLD IS AN ANSWER, so it has to say something.
   *
   * Held and lost are different and that is the whole reason the status exists
   * — but they are alike in this: both are somebody deciding a lead is not
   * progressing, and a decision with no reason on it teaches the next person
   * nothing. Unlike lost, this one is reversible, which is exactly why the
   * reason matters: "back after Diwali" is what tells somebody when to look
   * again.
   *
   * A CODE IS A REASON, which is why it counts here. This read the sentence
   * alone, and a handset that picks from `leads.holdReasons` — which is the
   * whole point of coding the six — sends a code and a sentence only where the
   * salesman had one to add. Refusing that park would refuse the BETTER answer
   * of the two: the code is countable and the sentence is not. It is the same
   * pair `lost` is judged on thirty lines up, in the same order, and the codes
   * are deliberately not checked against the configured list for the reason
   * `sampleSchema` gives at length — an APK cannot be recalled, a build made
   * before a reason was reworded goes on sending the old spelling, and a real
   * plant shutdown must not be lost to an argument about a word.
   */
  if (
    p.stage === "on_hold" &&
    !(p.holdReason ?? held?.holdReason)?.trim() &&
    !p.reasonCode?.trim()
  ) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `${existing.name} was put on hold with no reason. Say what you are waiting for — that is what tells anybody when to pick it up again.`,
      ),
    };
  }

  /*
   * §9 — A CORRECTION STILL HAS TO CARRY BOTH, and that is checked here as
   * well as on the screen.
   *
   * `engines/field-check.ts` refuses the save on the handset before the button
   * is pressed, which is where the refusal is worth making: being told
   * afterwards loses whatever the salesman had in mind, and on that form it
   * would lose the other eight answers with it. This is the other half — a
   * sync endpoint accepts a payload from a device somebody owns, a form is not
   * a rule, and a build made before the refusal existed sends whatever it
   * likes.
   *
   * It is the same guarantee `lead_verification_corrections_corrected_says_why`
   * keeps in the database, said in words a salesman can act on rather than as
   * a constraint violation. Without it the item would be refused anyway, by
   * Postgres, with a message nobody can read and AFTER the lead's own answers
   * had landed.
   *
   * Refused BEFORE the write, beside the other three, because this is a
   * payload the app cannot produce: unlike the eight prospect answers, there
   * is nothing here worth keeping out of a request that is malformed.
   */
  for (const c of p.fieldChecks ?? []) {
    if (c.verdict !== "corrected") continue;
    if (!c.corrected?.trim() || !c.reason?.trim()) {
      return {
        kind: "rejected",
        value: reject(
          "validation",
          `A correction on ${existing.name} arrived with no ${c.corrected?.trim() ? "reason" : "new value"}. A correction nobody explained is one person's word against another's with nothing to settle it — say what it actually is and why it changed.`,
        ),
      };
    }
  }

  /*
   * QUALIFYING A LEAD ASKS FOR THE GST NUMBER, and it is asked HERE.
   *
   * §C of the brief makes GST mandatory at the Prospect transition, and the
   * form on the handset asks for it. A form is not a rule: this is a sync
   * endpoint, it accepts a payload from a device somebody owns, and an older
   * build that never learned to ask would otherwise qualify leads without one.
   *
   * Mandatory at the STAGE CHANGE and never on the column. 5,292 shops came in
   * from the EMP 2.0 master with no GSTIN between them, so a NOT NULL would
   * refuse the entire imported book — the constraint belongs on the moment
   * somebody asserts this is a real commercial prospect, not on the record.
   *
   * It reads what is already stored as well as what arrived, so a lead that was
   * given its number last week qualifies today without retyping it.
   */
  if (p.stage === "qualified") {
    const gstin = (p.gstin ?? existing.gstin ?? "").trim();
    if (!gstin) {
      return {
        kind: "rejected",
        value: reject(
          "validation",
          `${existing.name} cannot be qualified without a GST number. That is what makes them a business we can invoice — add it and try again.`,
        ),
      };
    }
  }

  const changed: Partial<typeof customers.$inferInsert> = {
    /* Any edit is contact, and staleness is measured from the last thing that
     * happened — so working a lead moves the clock whatever else it changed. */
    leadLastActivityDate: await today(),
    updatedAt: new Date(),
  };
  if (p.name != null) changed.name = p.name;
  if (p.companyName != null) changed.companyName = p.companyName;
  if (p.mobile != null) changed.phone = p.mobile;
  if (p.city != null) changed.city = p.city;
  if (p.area != null) changed.area = p.area;
  /* A stage on a funnel lead is NOT written here — it is written by
     `applyLeadStageMove` below, after the gate has been asked, and only if it
     said yes. Writing it here as well would move the rung whatever the gate
     answered, which is §28 defeated by an assignment. */
  if (p.nextFollowUpDate != null) changed.leadNextFollowUpDate = p.nextFollowUpDate;
  if (p.notes != null) changed.leadNotes = p.notes;
  if (p.estimatedPotentialPaise != null) {
    changed.leadEstimatedPotentialPaise = p.estimatedPotentialPaise;
  }
  if (p.lostReason != null) changed.leadLostReason = p.lostReason;
  if (p.archived != null) changed.leadArchived = p.archived;

  /*
   * THE ANSWERS LAND WHETHER OR NOT THE MOVE DOES, and that is deliberate.
   *
   * A salesman standing in a shop fills in the eight prospect answers and taps
   * the rung in one gesture; if the gate then refuses because one of them is
   * still blank, throwing away the seven he typed would be the worst possible
   * response — he is outside the shop by the time the outbox drains, and he
   * would have to go back. The answers are facts he established, the move is a
   * request, and only the request is refused.
   */
  /* A distributor converts by different rules, so a lead already past Suspect
     is not moved into or out of that kind from a handset. Ignored rather than
     refused: the rest of what was typed still lands. */
  if (
    p.salesType != null &&
    (isShortFunnel(p.salesType) === isShortFunnel(existing.leadSalesType) ||
      foldStage((existing.leadStage ?? "suspect") as LeadStage) === "suspect")
  ) {
    changed.leadSalesType = p.salesType;
  }
  if (p.customerType != null) changed.customerType = p.customerType;
  if (p.monthlyLitres != null) changed.leadMonthlyVolumeLitres = p.monthlyLitres;
  if (p.competitor != null) changed.leadCompetitor = p.competitor;
  if (p.requiredProductId != null) changed.leadRequiredProductId = p.requiredProductId;
  if (p.contactPerson != null) changed.contactPerson = p.contactPerson;
  if (p.decisionMaker != null) changed.leadDecisionMaker = p.decisionMaker;
  if (p.creditDaysWanted != null) changed.leadCreditDaysWanted = p.creditDaysWanted;
  if (p.application != null) changed.leadApplication = p.application;
  if (p.gstin != null) changed.gstin = p.gstin;
  /* Merged, not replaced: twelve questions are not answered in one sitting, and
     a handset posting only what was on screen would erase the four somebody
     established last week. */
  if (p.qualification != null) {
    /* The eight questions' own answers are checked here as the web action checks
       them, and a value the gate could not read is dropped rather than stored:
       one stale answer must not cost the rest of what the Salesman wrote. */
    const answerKeys = new Set<string>(QUALIFICATION_ANSWER_KEYS);
    const incoming: Record<string, boolean | string> = {};
    for (const [key, value] of Object.entries(p.qualification)) {
      if (!answerKeys.has(key)) {
        incoming[key] = value;
        continue;
      }
      if (typeof value !== "string" || qualificationAnswerFault(key, value)) continue;
      incoming[key] = value.trim();
    }
    changed.leadQualification = { ...(existing.leadQualification ?? {}), ...incoming };
  }
  if (p.nextAction != null) {
    changed.leadNextAction = p.nextAction.action;
    changed.leadNextActionDate = p.nextAction.date;
    changed.leadNextActionOwnerId = p.nextAction.ownerId;
    changed.leadNextActionOutcome = p.nextAction.outcome ?? null;
  }
  if (p.suspectDecidedAt != null) {
    changed.leadSuspectDecidedAt = new Date(p.suspectDecidedAt);
  }
  /* §18 — and this one is why the omission mattered. The gate in front of
     `first_order` reads it, so with the field stripped the salesman's own copy
     of the engine said yes and the office said no about the same lead. */
  if (p.expectedOrderDate != null) changed.leadExpectedOrderDate = p.expectedOrderDate;
  if (p.expectedOrderValuePaise != null) {
    changed.leadExpectedOrderValuePaise = p.expectedOrderValuePaise;
  }
  /* §5.5 — the size of the promise. A date alone is a forecast nobody can hold
     an order against, which is Mahek's own answer and the reason the column
     exists. */
  if (p.expectedOrderQuantityCans != null) {
    changed.leadExpectedOrderCans = p.expectedOrderQuantityCans;
  }
  /*
   * §5.5 — WHAT IS IN THE WAY, checked against the STORED list.
   *
   * The same rule `evaluateLeadStageMove` applies to a prospect reason: the
   * membership is asked of `leads.orderBlockers` as the office currently holds
   * it, never of a list retyped beside this line. A manager rewording the list
   * on the Settings screen is then not waiting on a deploy — which on a
   * handset is an APK nobody can recall.
   *
   * A code this office does not recognise is DROPPED rather than refusing the
   * item, which is the same judgement the field checks below make: the codes
   * exist to be COUNTED, a row nobody can count is worse than an absent one,
   * and refusing would take the DATE and the SIZE down with it — the two halves
   * of the commitment that are not in dispute. The salesman is long gone from
   * the shop by the time the outbox drains, so there is nobody to ask.
   */
  if (p.expectedOrderBlockerCode != null) {
    const blockers = (await getConfig())["leads.orderBlockers"].map((o) => o.code);
    if (blockers.includes(p.expectedOrderBlockerCode)) {
      changed.leadExpectedOrderBlockerCode = p.expectedOrderBlockerCode;
    }
  }
  /* §23 — the mark, from the one place the answer is actually known. The
     no-import rule is about a spreadsheet, not about a salesman standing in the
     shop; the distributor behind it is written below, after the row lands. */
  if (p.thirdParty != null) changed.thirdParty = p.thirdParty;
  if (p.distributorSalesmanId != null) {
    changed.leadDistributorSalesmanId = p.distributorSalesmanId;
  }
  if (p.address != null) changed.address = p.address;
  if (p.requirement != null) changed.leadRequirement = p.requirement;
  /* The other spelling of the same answer — see the schema. Whichever name the
     build in somebody's pocket uses, one column is written. */
  if (p.monthlyVolumeLitres != null) {
    changed.leadMonthlyVolumeLitres = p.monthlyVolumeLitres;
  }
  /* On a PARK the hold's own columns wait for the move — written below only
     once the gate has said yes, so a refused park leaves nothing describing a
     pause that never happened. Re-sent to a lead already on hold, they land. */
  if (p.holdReason != null && !parking) changed.leadHoldReason = p.holdReason;
  /*
   * THE PARK'S OWN TWO COLUMNS, and both only on the move that parks it.
   *
   * `leadHoldReasonCode` is read off `reasonCode` rather than out of a field
   * of its own, so the code on the customer row and the code on the transition
   * this same sync writes are ONE value read once — the split `lead-service`
   * argues for on the desk's own path, arriving here for the first time. It is
   * guarded on the stage because `reasonCode` is the code behind ANY move: a
   * lost lead and a promoted suspect both carry one, and writing it here
   * unguarded would leave "lost on credit terms" sitting in the column that
   * answers why this lead is PARKED.
   *
   * The resume date is what makes a park a pause. Until this landed the
   * handset could not park a lead at all, so the column was the desk's alone
   * and every park made in a shop was a park the office's resume worklist
   * never saw.
   */
  const holdPatch: Partial<typeof customers.$inferInsert> = {};
  if (p.stage === "on_hold") {
    if (p.holdReason != null) holdPatch.leadHoldReason = p.holdReason;
    if (p.reasonCode != null) holdPatch.leadHoldReasonCode = p.reasonCode;
    if (p.holdResumeDate != null) holdPatch.leadHoldResumeDate = p.holdResumeDate;
    if (!parking) Object.assign(changed, holdPatch);
  }
  if (p.deliveryTerms != null) changed.leadDeliveryTerms = p.deliveryTerms;
  if (p.agreedTerms != null) changed.leadAgreedTerms = p.agreedTerms;
  /*
   * A lead that starts moving again is no longer explaining itself. Clearing
   * the reason on the way out of a hold is what stops "waiting for their
   * budget quarter" sitting on a lead that has since ordered.
   *
   * THE CODE AND THE DATE GO WITH IT, and the date is the one that bites. Both
   * answered "why is this stopped and when does it start again" about a lead
   * that is no longer stopped — and a resume date left behind keeps the lead on
   * the office's resume worklist for ever, which is how that list becomes one
   * nobody opens. This mirrors `moveLeadStage` in `lead-service.ts`, which has
   * cleared all three on the desk's own path since the columns existed; the
   * sync path cleared one of them, because it was written when a handset could
   * only ever send the sentence.
   *
   * ONLY ONCE THE MOVE IS MADE. This cleared them here, before the gate below
   * was asked, so a refused move off a hold left the lead on hold with its
   * reason, its code and its resume date wiped. The clearing is now after
   * `moveLeadFromHandset` says yes — see the end of this handler.
   */
  if (p.gpsLat != null && p.gpsLng != null) {
    changed.gpsLat = p.gpsLat;
    changed.gpsLng = p.gpsLng;
    changed.gpsCapturedAt = new Date();
  }
  /*
   * `convertedCustomerId` no longer CONVERTS. This set `kind`, `won` and the converted mark on
   * the say-so of a button that asked no gate; a lead now becomes a customer on
   * its first INVOICED order and nowhere else (`meetsConversionRule`). An older handset
   * still sends the field — it is read as nothing, and the rest of the update
   * (a note, a stage, a fix) lands as it would have.
   */

  /* §R — an internal note is a fact about the account and belongs in its
     history. The BODY is not repeated here: `mbos_internal_notes` carries a
     role list deciding who may read it, and the timeline has no such gate, so
     copying the words in would route a restricted note around its own
     restriction. The entry says one was written and where to find it. */

  /*
   * A WRITE FROM A PHONE IS A WRITE TO THE QUALIFICATION, and the two rules that
   * protect it on the console protect it here. A changed GSTIN is not the number
   * anybody validated, and a material change made by somebody who is not the
   * reviewer takes a manager's `verified` away. Both are computed from the
   * columns about to be written, so a payload that re-sends a value already
   * stored changes nothing. The verification columns are cleared through the
   * helper's return value rather than named here: the handset must never assert
   * a verdict of its own, and `mbos-wire.test.ts` pins that this file does not.
   */
  const gstClear = changed.gstin !== undefined ? gstinChangeClear(existing, changed.gstin) : null;
  if (gstClear) Object.assign(changed, gstClear);
  const voided = reviewVoidPatch(existing, materialOf(changed), {
    reviewer: canAny(await hatsFor(principal.user), "lead.verify"),
  });
  if (voided) Object.assign(changed, voided.set);

  await db.transaction(async (tx) => {
    await tx.update(customers).set(changed).where(eq(customers.id, item.entityId));
    if (voided) {
      await recordReviewVoid(tx, { lead: existing, voided, actorId: principal.user.id });
    }
  });
  await settleQualificationState(item.entityId, principal.user.id, { voided: Boolean(voided) });

  /*
   * §9 — WHAT THE FIELD ITSELF CHECKED, as rows rather than as a note.
   *
   * `validationId: null` is the whole of what says this was made standing in
   * the shop rather than on the manager's call, and it is the reason `0155`
   * relaxed three NOT NULLs: the table was written for the call, where the only
   * thing worth a row was a figure the shop contradicted. One table and not
   * two, because the question people ask is "when did this figure change, and
   * why" about one shop, and two tables is two answers that can disagree.
   *
   * NOTHING HERE TOUCHES A `customers` COLUMN, which is the rule the table
   * exists to keep. What the salesman reported and what he found when he asked
   * again are two readings of one shop, and the two disagreeing is the only
   * thing this visit produces that nothing else could — writing the corrected
   * value onto the lead would destroy exactly that.
   *
   * APPEND-ONLY, AND DEDUPED ON (LEAD, FIELD, MOMENT) — and the second half of
   * that sentence is a reversal.
   *
   * It was append-only and nothing else, on the reasoning that a natural key
   * over a free-text field and a millisecond would fold two genuine checks of
   * one figure onto one row — and a lead is routinely checked twice, with the
   * first usually the one that matters. That reasoning was about two checks
   * made at two MOMENTS, and the moment is now on the payload: `c.at` is when
   * he answered standing in the shop, so two real checks of one figure differ
   * in it and a REDELIVERED one does not. What changed underneath is that the
   * handset drains a backlog of these — the same shape as the position batch,
   * which Android hands over again whenever the task did not complete — so a
   * retry is the ordinary case rather than the rare one, and each retry gave
   * one shop a second account of one afternoon with nothing on the record
   * saying which was the copy.
   *
   * Only where the moment is STATED. A check with no `at` falls back to the
   * column's own default and two of those are two different instants, so there
   * is nothing to deduplicate against and the old behaviour stands — which is
   * every build already in a pocket that never learned to send one.
   *
   * A read before the write rather than a unique index: `changed_at` defaults
   * to `now()`, so an index over it would be unique by accident on exactly the
   * rows this cannot deduplicate, and would refuse a retry with a constraint
   * violation — which fails the whole item and takes the lead's own answers
   * down with it. Two devices racing one check would still write two rows;
   * this is one handset draining one outbox in order, which is the case that
   * actually happens.
   *
   * The AUTHOR is the principal and never the id the payload carries, and that
   * is a STATED decision rather than an oversight: the handset sends
   * `changedById` and `changedByName` on every one of these rows and
   * `leadSchema` declares neither, so zod strips both. It is harmless because
   * the server knows which device is asking and therefore who is asking — a
   * better answer than the phone's, since a device somebody owns may name
   * anybody, and this row is read back months later as "who corrected it". The
   * name is stored beside the id for the reason `customer_am_changes` stores
   * one, so the history stays readable after the account is gone.
   *
   * A field this office does not recognise is DROPPED rather than refusing the
   * item: the code is meant to be counted, a row nobody can count is worse than
   * an absent one, and the salesman is long gone from the shop by the time the
   * outbox drains.
   */
  for (const c of p.fieldChecks ?? []) {
    if (!isVerificationFinding(c.field)) continue;
    const at = c.at && Number.isFinite(c.at) ? new Date(c.at) : null;
    if (at) {
      const already = await db
        .select({ id: leadVerificationCorrections.id })
        .from(leadVerificationCorrections)
        .where(
          and(
            eq(leadVerificationCorrections.customerId, item.entityId),
            eq(leadVerificationCorrections.field, c.field),
            eq(leadVerificationCorrections.changedAt, at),
          ),
        )
        .limit(1);
      if (already.length) continue;
    }
    await db.insert(leadVerificationCorrections).values({
      id: `lvc_${randomUUID().slice(0, 12)}`,
      customerId: item.entityId,
      validationId: null,
      field: c.field,
      verdict: c.verdict,
      original: c.original?.trim() || null,
      corrected: c.verdict === "corrected" ? (c.corrected?.trim() ?? null) : null,
      reason: c.reason?.trim() || null,
      changedById: principal.user.id,
      changedByName: principal.user.name,
      /* The moment he answered, not the moment the outbox drained — on a beat
         with no signal those are days apart, and the second would date every
         check on the phone to whenever it next found a bar. Nonsense falls
         back to the column's own default rather than storing a date nobody
         could have been standing in a shop on — and that fallback is exactly
         the case the deduplication above cannot cover. */
      ...(at ? { changedAt: at } : {}),
    });
  }

  /*
   * §11 — the thirty answers MERGE into the profile rather than replace it.
   *
   * The office fills the commercial half of that row — the discount, the credit
   * limit, the exclusivity — and a handset that has never seen those columns
   * would null every one of them by sending the twenty-six it does know. That
   * is `upsertTasks` in different clothes: a typed column list wrote `undefined`
   * over a completed task's note because the field was read and never sent.
   * Only the keys actually present are written.
   */
  if (p.distributorProfile && Object.keys(p.distributorProfile).length) {
    const patch = Object.fromEntries(
      Object.entries(p.distributorProfile).filter(([, v]) => v !== undefined),
    );
    await db
      .insert(distributorProfiles)
      .values({
        id: `dp_${randomUUID().slice(0, 12)}`,
        customerId: item.entityId,
        ...patch,
        createdById: principal.user.id,
        updatedById: principal.user.id,
      })
      .onConflictDoUpdate({
        target: distributorProfiles.customerId,
        set: { ...patch, updatedAt: new Date(), updatedById: principal.user.id },
      });
  }

  /*
   * §23 — who invoices this shop, recorded from the first visit. Checked above,
   * before the mark was written.
   *
   * A CHANGE of distributor is a change, not a no-op. The insert used to
   * `onConflictDoNothing` against the one-primary index, so naming a second
   * distributor silently kept the first as primary and the new one nowhere.
   * The named one is the one that serves it usually now; the old link is kept
   * and demoted, because who used to bill a shop is a fact about it.
   */
  if (billerToLink) {
    const biller = billerToLink;
    await db.transaction(async (tx) => {
      /* ONE DISTRIBUTOR PER SHOP (Dec 2026): naming a different one CHANGES the
         single arrangement rather than adding a second. */
      const [already] = await tx
        .select({ id: customerDistributors.id, distributorId: customerDistributors.distributorCustomerId })
        .from(customerDistributors)
        .where(eq(customerDistributors.customerId, item.entityId))
        .limit(1);
      if (already) {
        await tx
          .update(customerDistributors)
          .set({
            distributorCustomerId: biller.id,
            isPrimary: true,
            ...(p.distributorSalesmanId != null ? { distributorSalesmanId: p.distributorSalesmanId } : {}),
            updatedAt: new Date(),
            updatedById: principal.user.id,
          })
          .where(eq(customerDistributors.id, already.id));
        if (already.distributorId !== biller.id) {
          await tx.insert(auditLog).values({
            id: `aud_${randomUUID().slice(0, 12)}`,
            actorId: principal.user.id,
            action: "customer.updateDistributor",
            entityType: "customer",
            entityId: item.entityId,
            beforeState: { distributorId: already.distributorId },
            afterState: { distributorId: biller.id, via: "handset" },
          });
        }
      } else {
        await tx.insert(customerDistributors).values({
          id: `cd_${randomUUID().slice(0, 12)}`,
          customerId: item.entityId,
          distributorCustomerId: biller.id,
          distributorSalesmanId: p.distributorSalesmanId ?? null,
          isPrimary: true,
          note: "Named on the lead in the field",
          createdById: principal.user.id,
          updatedById: principal.user.id,
        });
      }
    });
  }

  /*
   * §28 — THE PHONE IS NOT TRUSTED, IT IS MERELY INFORMED.
   *
   * The handset compiles `lead-gates.ts` and draws the rung disabled with the
   * missing list underneath it, which is what lets a salesman with no signal
   * know why he cannot move a lead. That is a courtesy to him and not a
   * permission: an outbox drains hours later against a book that has moved, and
   * a handset one build behind knows a shorter list of conditions than the
   * server does. So the same function is asked again here, over the row as it
   * now stands, and a refusal is a REJECTION rather than a retry — the gate
   * will not open by itself, so resending for ever is the one answer that
   * cannot help.
   */
  if (onTheFunnel && movingStage) {
    const moved = await moveLeadFromHandset(principal, item, wantedStage as LeadStage);
    if (moved) return moved;
    /* The move was made. A park writes its own reason, code and resume date
       now; any other move leaves the hold behind and stops explaining one
       (`applyLeadStageMove` already clears them coming off `on_hold`; this
       covers the "why is this still a Suspect" sentence on a lead that has
       since moved). */
    const after: Partial<typeof customers.$inferInsert> = parking
      ? holdPatch
      : { leadHoldReason: null, leadHoldReasonCode: null, leadHoldResumeDate: null };
    if (Object.keys(after).length) {
      await db
        .update(customers)
        .set({ ...after, updatedAt: new Date() })
        .where(eq(customers.id, item.entityId));
    }
  }

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/**
 * A stage move arriving from a salesman's outbox.
 *
 * Returns a refusal, or null where the move was made — the caller has already
 * accepted the answers that came with it, and a move it does not refuse is one
 * that has been written.
 */
async function moveLeadFromHandset(
  principal: MbosPrincipal,
  item: SyncItem,
  to: LeadStage,
): Promise<Handled | null> {
  /*
   * The capability is checked HERE and not by the handset drawing a button.
   * `lead.work` is held by every associate who works a book — in the CRM or
   * on a handset — so this
   * refuses almost nobody — which is exactly why it has to be written down: a
   * check that never fires is one somebody deletes as dead code, and the day an
   * accounts clerk is given a handset it is the only thing standing between
   * them and the funnel.
   */
  const hats = await hatsFor(principal.user);
  if (!canAny(hats, "lead.work")) {
    return {
      kind: "rejected",
      value: reject(
        "not_permitted",
        "Your MahekOne account is not set up to work leads, so the stage was not changed. Ask your manager.",
      ),
    };
  }

  /* Re-read, because the answers that arrived with this item have just landed
     and the gate has to see the row as it now stands rather than as it was when
     the handset queued this. */
  const [lead, gate] = await Promise.all([
    leadRow(item.entityId),
    leadGateInput(item.entityId),
  ]);
  if (!lead || !gate) {
    return {
      kind: "retry",
      message: "That lead has not reached the office yet. It will be tried again once it has.",
    };
  }
  /* Asked again here, not only by the caller: this is the door that writes the
     rung, and a stage move on somebody else's lead is the write that matters. */
  const notHis = await leadWriteRefusal(principal, lead);
  if (notHis) return { kind: "rejected", value: notHis };
  /* Already there: a re-send or the other door got in first. Nothing to write. */
  if (foldStage((lead.leadStage ?? "suspect") as LeadStage) === to) return null;

  const payload = (item.payload ?? {}) as Record<string, unknown>;
  const reasonCode =
    typeof payload.reasonCode === "string" && payload.reasonCode
      ? payload.reasonCode
      : typeof payload.lostReason === "string" && payload.lostReason
        ? payload.lostReason
        : null;

  const decision = await evaluateLeadStageMove({
    lead,
    gate,
    to,
    reasonCode,
    /*
     * A handset never overrides. §28's escape hatch is a manager's, it demands
     * a reason from a configured list, and it stores what was still missing —
     * none of which is a thing to do standing in a shop with the customer
     * waiting. A manager passes the gate from the console, and the move then
     * reaches the phone on the next pull.
     */
    override: null,
    canOverride: false,
  });

  if (!decision.ok) {
    /* The missing conditions are NAMED, because a refusal that does not say
       what is missing teaches a salesman to press the button again rather than
       to do the work — which is the whole reason the gate returns a list. */
    const missing = decision.missing.map((c) => c.says).join("; ");
    return {
      kind: "rejected",
      value: reject(
        decision.code === "revert_not_permitted" ||
          decision.code === "override_not_permitted"
          ? "not_permitted"
          : "validation",
        missing
          ? `${decision.message} Still to do: ${missing}.`
          : decision.message,
      ),
    };
  }

  try {
    await applyLeadStageMove(
      {
        userId: principal.user.id,
        /* The narrowest hat that carries it, exactly as `requireCapability`
           resolves it on the console side — so `audit_log.actor_role` reads the
           same whichever door the move came through. */
        hat: grantingHat(hats, "lead.work"),
        sourceApp: "mbos",
      },
      lead,
      to,
      {
        decision,
        reasonCode,
        note: typeof payload.notes === "string" ? payload.notes : null,
        nextAction: null,
        /* Sent only by a phone that has the Submit button. */
        holdForSubmit: payload.holdForSubmit === true,
        day: await today(),
        /* One transition row however many times the move arrives at once. */
        expectFrom: lead.leadStage as LeadStage | null,
      },
    );
  } catch (e) {
    if (!(e instanceof StageAlreadyMoved)) throw e;
    /* Judged again against the row as it now stands. Never a rejection. */
    return { kind: "retry", message: "That lead moved while this was arriving. It will be tried again." };
  }

  return null;
}

async function handleLead(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  if (item.op === "update") return handleLeadUpdate(principal, item);

  const parsed = leadSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  if (p.stage === "lost" && !p.lostReason) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `${p.name} was marked lost with no reason. A loss nobody explained teaches nothing — reopen it and say what happened.`,
      ),
    };
  }

  /* The duplicate check runs on the mobile, which is what a business card
   * carries. A second row for one shop is two salesmen working it.
   *
   * On the LAST TEN DIGITS, as the shop-create path and the handset's own
   * check already compare. An exact string match let "+91 98220 11001" on the
   * book and "9822011001" from the phone through as two different numbers —
   * the exact duplicate this exists to stop. `[^0-9]` rather than `\D`: see
   * the note in `handleCustomerCreate`. And the sentence names what the clash
   * IS, because "already on MahekOne as the lead" about a billed customer
   * sends him looking for a lead that does not exist. */
  if (item.op === "create") {
    const digits = p.mobile.replace(/\D/g, "").slice(-10);
    const clash =
      digits.length === 10
        ? await db
            .select({ id: customers.id, name: customers.name, kind: customers.kind, thirdParty: customers.thirdParty })
            .from(customers)
            .where(
              and(
                sql`right(regexp_replace(${customers.phone}, '[^0-9]', '', 'g'), 10) = ${digits}`,
                eq(customers.leadArchived, false),
                isNull(customers.deletedAt),
              ),
            )
            .limit(1)
        : [];
    if (clash.length && clash[0].id !== item.entityId) {
      return {
        kind: "rejected",
        value: reject(
          "duplicate",
          /* The mark first: a third-party shop is a `lead` only underneath,
             and its phone shows it in his customers, not his leads. */
          clash[0].thirdParty
            ? `${p.mobile} is already on MahekOne as the third-party customer "${clash[0].name}". Open it from Customers rather than raising a lead — ask your manager if it is somebody else's.`
            : clash[0].kind === "lead"
            ? `${p.mobile} is already on MahekOne as the lead "${clash[0].name}". Work that one rather than raising a second — ask your manager if it is somebody else's.`
            : `${p.mobile} is already on MahekOne as the customer "${clash[0].name}". Open it from Customers rather than raising a lead — ask your manager if it is somebody else's.`,
        ),
      };
    }
  }

  /*
   * A LEAD IS RAISED INSIDE THE SALESMAN'S OWN AREA, and it is filed under a
   * state so that it lands there.
   *
   * Mahek's rule. It is a refusal, unlike the source or the rung above, and
   * the difference is what an acceptance would cost: a lead outside the area
   * is one its author can never open — the book narrows by territory, the
   * Customers tab reads the book, and the lead sits in the office on nobody's
   * phone. That is how the rule surfaced. Current builds pick the area from a
   * list, so this refusal is what an OLDER build meets, and it says which
   * areas are his.
   *
   * Only a create is asked. An update to a lead that already exists has
   * already been placed, and refusing an edit would strand the record.
   */
  let leadState: string | null = null;
  let filedUnder: { stateId: string; districtId: string; cityId?: string; areaId?: string } | null = null;
  if (item.op === "create") {
    const [book] = await db.execute<{ state: string | null }>(sql`
      select ${sql.raw(TERRITORY_REGION_SQL)} as state
        from customers
       where lower(trim(customers.city)) = ${(p.city ?? "").trim().toLowerCase()}
         and ${sql.raw(TERRITORY_REGION_SQL)} is not null
       group by 1
       order by count(*) desc
       limit 1`);
    const territories = await territoriesFor(principal.user.id);
    let placement = placeNewLead(
      territories,
      { city: p.city, area: p.area, state: p.state, bookState: book?.state ?? null, district: p.district },
      territoryExempt(principal),
      await placeIndexFor(territories),
    );
    /* A TYPED TOWN THAT PLACES NOTHING OF HIS GETS A SECOND CHANCE FROM THE
       PIN — see `placeLeadAtPin`. Only on the way to a refusal: a town he
       picked that is his stands whatever the pin says. */
    if (!placement.ok && placement.reason === "outside") {
      const atPin = await leadPlaceFromPin(p.gpsLat, p.gpsLng, item.location, territories);
      if (atPin) placement = atPin;
    }
    if (!placement.ok) {
      return {
        kind: "rejected",
        value: reject(
          "not_permitted",
          placement.reason === "no_area"
            ? `${p.name} was not saved: no area has been allocated to you yet, and a lead can only be raised inside your own area. Ask the office to set one.`
            : `${p.name} was not saved: ${p.city?.trim() || "that place"} is outside your area (${placement.areas.join(", ")}). A lead can only be raised where you work — ask the office if this shop should be yours.`,
        ),
      };
    }
    leadState = placement.state;
    filedUnder = placement.filedUnder ?? null;
  }

  const day = await today();
  /*
   * `customers.city` is NOT NULL and the handset's lead form does not require
   * a town, so one is fallen back to rather than refusing a lead a salesman
   * has already captured standing in the shop. The convert flow still insists
   * on a real town before the account is opened — that is where it matters.
   */
  const city = p.city ?? p.area ?? "Unknown";

  /*
   * THE SOURCE IS ONE OF THE CONFIGURED TEN, OR ONE OF THE FOUR WE STILL OWE A
   * LABEL TO, OR IT IS NOTHING — and this last part is where the wire parts
   * company with the web form deliberately.
   *
   * `captureLead` REFUSES an unrecognised source, and it is right to: a server
   * action is a URL, the person is at a screen, and telling them to pick again
   * costs a click. Here the payload came off a phone that may have been
   * compiled a year ago and is standing in a market with one bar, and refusing
   * it loses the lead, the shop photograph and the pin with it. So an
   * unrecognised source is DROPPED and the lead is kept, which is the trade
   * `wireSource` already names at the other end.
   *
   * `RETAINED_LEAD_SOURCES` are the four the old builds wrote. They are
   * accepted and never rewritten into one of the ten: `manual` was both a
   * market enquiry and a lead the office handed over, and no migration can
   * recover which — guessing would put a fact on the record that nobody
   * established, and would split one lead's history across two bars of the
   * sources report.
   */
  const config = await getConfig();
  const sourceCodes = new Set<string>([
    ...config["leads.sources"].map((o) => o.code),
    ...RETAINED_LEAD_SOURCES,
  ]);
  const leadSource = p.source && sourceCodes.has(p.source) ? p.source : null;
  /*
   * Written only when the payload carries one, so a build that does not ask the
   * question cannot erase an answer — and so the detail SURVIVES the source
   * being changed away from `other`, which is what the column's own note asks
   * for: it is a record of what somebody believed on the day they raised the
   * lead, not a field that describes whatever the source happens to say now.
   */
  const sourceDetailPatch =
    p.sourceDetail != null ? { leadSourceDetail: p.sourceDetail.trim() || null } : {};

  /*
   * WHERE A NEW LEAD STARTS DEPENDS ON WHETHER IT NAMES A SALES TYPE.
   *
   * A build that asks the §2 question raises a lead at `suspect`, the foot of
   * all three real ladders. A build that does not goes on raising it at `new`,
   * the foot of `LEGACY_LADDER`, exactly as it always has — an APK cannot be
   * recalled, so the server moves first and the phone catches up.
   */
  /*
   * AND A CREATE MAY NOT PLANT A LEAD ANYWHERE ELSE.
   *
   * §28 is asked on the UPDATE path and only there — `onTheFunnel &&
   * movingStage` — so a create naming `negotiation`, or `customer`, landed
   * exactly where it asked with no checklist, no verification, no next action
   * and no transition row behind it. That is every gate in the funnel bypassed
   * at the one door that does not ask, on an endpoint authenticating a device
   * somebody owns rather than a browser session.
   *
   * REFUSING IT IS THE WRONG ANSWER, for the reason the check-in gate spells
   * out one module over: by the time a create reaches here there is a shop, a
   * photograph, a pin, a competitor and thirty answers behind it, all of them
   * typed standing in front of a shopkeeper, and a rejection puts the lot in
   * `/rejections` for ever to punish one field. An APK cannot be recalled
   * either, so anything refused here is refused for the life of every handset
   * in the field.
   *
   * ACCEPTING IT SILENTLY IS THE OTHER WRONG ANSWER, because then nothing
   * anywhere records what was claimed. So the lead is planted at the foot of
   * its own ladder — where the deployed handset already plants it, so no honest
   * payload is touched — and the rung it asked for is said in words on its own
   * timeline. `lost` is the one other rung a create may name: it is not a climb,
   * it is a closure, and the reason for it has already been demanded above.
   *
   * The conflict branch leaves the stage where it stands rather than restating
   * this one. A create is an ARRIVAL and a move is a move: a create re-sent for
   * a lead the office has since worked would otherwise knock it back down the
   * ladder, which is the same bypass wearing the opposite sign.
   *
   * The foot itself is no longer worked out here. It was — `p.salesType ?
   * "suspect" : "new"` — which is a second statement of the first rung of every
   * ladder, and `ladderFor` has been the first statement of it all along.
   */
  const plantedStage = plantableStage(p.stage ?? null, p.salesType ?? null);

  /* §6 and §9's answers, sent with the lead where the form asked them. */
  const funnelFields = {
    leadSalesType: p.salesType ?? null,
    customerType: p.customerType ?? null,
    /* Both spellings of the one answer — see the schema. `??` rather than two
       assignments, so a payload carrying both cannot write two answers about
       one fact and let the later line win. */
    leadMonthlyVolumeLitres: p.monthlyLitres ?? p.monthlyVolumeLitres ?? null,
    leadCompetitor: p.competitor ?? null,
    leadRequiredProductId: p.requiredProductId ?? null,
    contactPerson: p.contactPerson ?? null,
    leadDecisionMaker: p.decisionMaker ?? null,
    leadCreditDaysWanted: p.creditDaysWanted ?? null,
    leadApplication: p.application ?? null,
    gstin: p.gstin ?? null,
    leadQualification: p.qualification ?? {},
    leadNextAction: p.nextAction?.action ?? null,
    leadNextActionDate: p.nextAction?.date ?? null,
    leadNextActionOwnerId: p.nextAction?.ownerId ?? null,
    leadNextActionOutcome: p.nextAction?.outcome ?? null,
    leadSuspectDecidedAt: p.suspectDecidedAt ? new Date(p.suspectDecidedAt) : null,
  } as const;

  /* A CREATE NAMING A ROW THAT ALREADY EXISTS is an upsert below, and the
     upsert rewrites the name, the phone, the address and the funnel answers.
     A resend of his own lead passes; a create naming somebody else's lead, or
     a billed customer, is refused before anything is written. */
  const already = await leadRow(item.entityId);
  if (already) {
    const notHis = await leadWriteRefusal(principal, already);
    if (notHis) return { kind: "rejected", value: notHis };
  }

  /* The Sales Manager this lead is under, from the org chart, AT CREATION — the same
     relationship the nightly pass applies, so verification does not wait a night.
     A fill, not a decision: `sales_manager_decided_at` stays null. */
  const smSeat = await salesManagerForOwner(principal.user.id);

  const sent = <K extends string, V>(key: K, value: V | null | undefined) =>
    (value == null ? {} : { [key]: value }) as { [P in K]?: V };
  const carried: Partial<typeof customers.$inferInsert> = {
    ...sent("companyName", p.companyName),
    ...sent("city", p.city ?? p.area),
    ...sent("area", p.area),
    ...sent("leadNextFollowUpDate", p.nextFollowUpDate),
    ...sent("leadNotes", p.notes),
    ...sent("address", p.address),
    ...sent("leadRequirement", p.requirement),
    ...sent("leadLostReason", p.lostReason),
    /* The kind of sale already on the record stands: changing it is its own act. */
    ...(already?.leadSalesType ? {} : sent("leadSalesType", p.salesType)),
    ...sent("customerType", p.customerType),
    ...sent("leadMonthlyVolumeLitres", p.monthlyLitres ?? p.monthlyVolumeLitres),
    ...sent("leadCompetitor", p.competitor),
    ...sent("leadRequiredProductId", p.requiredProductId),
    ...sent("contactPerson", p.contactPerson),
    ...sent("leadDecisionMaker", p.decisionMaker),
    ...sent("leadCreditDaysWanted", p.creditDaysWanted),
    ...sent("leadApplication", p.application),
    ...sent("gstin", p.gstin),
    ...sent(
      "leadQualification",
      p.qualification == null ? null : { ...(already?.leadQualification ?? {}), ...p.qualification },
    ),
    ...sent("leadNextAction", p.nextAction?.action),
    ...sent("leadNextActionDate", p.nextAction?.date),
    ...sent("leadNextActionOwnerId", p.nextAction?.ownerId),
    ...sent("leadNextActionOutcome", p.nextAction?.outcome),
    ...sent("leadSuspectDecidedAt", p.suspectDecidedAt ? new Date(p.suspectDecidedAt) : null),
  };
  /* The two rules an update obeys, on this door too: a changed GSTIN is not the
     one anybody checked, and a material change takes a `verified` review away. */
  let voided: ReturnType<typeof reviewVoidPatch> = null;
  if (already) {
    if (carried.gstin !== undefined) Object.assign(carried, gstinChangeClear(already, carried.gstin) ?? {});
    voided = reviewVoidPatch(already, materialOf(carried), {
      reviewer: canAny(await hatsFor(principal.user), "lead.verify"),
    });
    if (voided) Object.assign(carried, voided.set);
  }

  await db
    .insert(customers)
    .values({
      id: item.entityId,
      name: p.name,
      companyName: p.companyName ?? null,
      phone: p.mobile,
      city,
      area: p.area ?? null,
      /* What puts it in a territory at all — see the gate above. */
      territoryRegion: leadState,
      kind: "lead",
      /* NOT `?? "manual"`, which is how a lead nobody could attribute came to
         assert a channel. Null says the true thing — nobody recorded one — and
         the sources report already counts and prints that separately. */
      leadSource,
      ...sourceDetailPatch,
      /* The salesman who raised it OWNS it, and that is what puts it on his
       * handset AND in the scoped lists the office reads — `ASSIGNED_TO_SQL`
       * resolves a lead through `owner_id`. One column, three screens. */
      ownerId: principal.user.id,
      ...(smSeat ? { salesManagerId: smSeat.id, salesManagerPersonName: smSeat.personName } : {}),
      leadStage: plantedStage,
      /* The rung it is standing on, dated — the console ages every list by this
         and a null would read as a lead that has been there since the epoch. */
      leadStageSince: day,
      leadEstimatedPotentialPaise: p.estimatedPotentialPaise ?? null,
      leadNextFollowUpDate: p.nextFollowUpDate ?? null,
      leadNotes: p.notes ?? null,
      gpsLat: p.gpsLat ?? null,
      gpsLng: p.gpsLng ?? null,
      /* Captured standing in the shop. `gpsCapturedAt` is what tells a later
         reader whether the pin is the salesman's own or something an import
         guessed, so it is written with the fix rather than left null. */
      gpsCapturedAt: p.gpsLat != null && p.gpsLng != null ? new Date() : null,
      address: p.address ?? null,
      leadRequirement: p.requirement ?? null,
      leadLostReason: p.lostReason ?? null,
      leadLastActivityDate: day,
      /*
       * `customerType`, `gstin`, `leadDecisionMaker` and the litres are NOT
       * repeated above this spread. They were, and the spread came second, so
       * every one of them was written and then overwritten with the funnel's
       * own reading of the same payload — which is null on a build that sends
       * the other spelling. A lead raised on the deployed APK arrived with its
       * four answers and stored none of them, and nothing failed.
       */
      ...funnelFields,
    })
    .onConflictDoUpdate({
      target: customers.id,
      /* A RE-SENT CREATE WRITES ONLY WHAT IT CARRIES. What is stored may have
         been answered since, so an absent field is left alone, never nulled. */
      set: {
        name: p.name,
        phone: p.mobile,
        ...carried,
        /* Written out with the table named rather than through Drizzle's own
           column reference, which renders a bare `"lead_stage"`: inside an ON
           CONFLICT SET there are two rows in scope and a reader should not have
           to know which way Postgres resolves a bare one. This is the row that
           is already there. */
        leadStage: sql`coalesce(customers.lead_stage, ${plantedStage})`,
        ...sourceDetailPatch,
        leadLastActivityDate: day,
        updatedAt: new Date(),
      },
    });
  if (voided) {
    await recordReviewVoid(db, { lead: already!, voided, actorId: principal.user.id });
  }

  /*
   * The shop front, now that there is a record to hang it on.
   *
   * The photograph was taken before this row existed — the salesman shoots the
   * shop while he is standing in front of it and types the rest afterwards —
   * so the handset queued it under the literal parent `pending`. Binding it
   * here is what makes it readable and what keeps the nightly orphan sweep off
   * it. After the record, deliberately: a lead is never lost to a photograph.
   */
  await bindMbosMedia(p.shopPhotoId, "mbos_lead", item.entityId, principal.user.id);

  /* Placed on the location tree now rather than by the nightly pass. A
     district or town allocation reaches a shop through its place on the tree,
     so an unplaced lead would leave its own salesman's handset on the very
     next pull — the gate above let it in on the strength of that same match.
     Never fails the write: a lead is not lost to its town not being found. */
  if (item.op === "create") await placeShopsNow([item.entityId]);

  /* AND FILED UNDER HIS DISTRICT where the tree does not know the town — or
     on the town itself where he spelled one of his towns another way — see
     `placeNewLead`. The typed pass above leaves such a row at its state, and a
     district allocation reaches a shop only through `resolved_district_id`,
     so without this the lead the gate just let in would leave his handset on
     the next pull. `place_source = 'field'` keeps the nightly typed pass off
     it (that pass re-reads only `sheet` rows) while a geocode of its pin may
     still refine it; nobody DECIDED it, so `place_decided_at` stays null. The
     town he typed stays in `city` as text. */
  if (filedUnder) {
    await db.execute(sql`
      update customers
         set resolved_state_id = ${filedUnder.stateId},
             resolved_district_id = ${filedUnder.districtId},
             resolved_city_id = ${filedUnder.cityId ?? null},
             resolved_area_id = ${filedUnder.areaId ?? null},
             place_source = 'field',
             place_resolved_at = now()
       where id = ${item.entityId}
         and place_decided_at is null
    `);
  }

  /*
   * §R — where the account began. Outside the insert's own transaction and
   * unable to fail it: a lead is never lost to its own timeline entry, and the
   * natural key makes a retry write nothing rather than a second row.
   */
  /* The level this handset held on the day, beside the creation event, so a
     Salesman's lead and a manager's can be told apart for good whatever either
     holds later. Best effort like the event: a lead is never lost to its own
     history, and a lead with no level recorded is read as "creator unknown" and
     never guessed from today's role. Written once — the `lead_created` natural key
     decides whether this is the first time. */
  try {
    const [had] = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityType, "customer"),
          eq(auditLog.entityId, item.entityId),
          eq(auditLog.action, "lead.captured"),
        ),
      )
      .limit(1);
    if (!had) {
      await db.insert(auditLog).values({
        id: gen("aud"),
        actorId: principal.user.id,
        action: "lead.captured",
        entityType: "customer",
        entityId: item.entityId,
        actorRole: principal.role,
        actorApp: "field",
        beforeState: null,
        afterState: { channel: "handset", stage: plantedStage },
      });
    }
  } catch {
    /* a lead is never lost to its own history */
  }

  await writeTimeline(db, {
    customerId: item.entityId,
    eventType: MBOS_EVENT.leadCreated,
    sourceRecordId: item.entityId,
    occurredAt: new Date(item.clientCreatedAt),
    actorUserId: principal.user.id,
    /* The corrected rung is NAMED where it was corrected, because a silent
       correction destroys the record of what was claimed just as surely as a
       refusal destroys the work. On every honest payload the clause is absent
       and this reads exactly as it always has. */
    summary: `Lead raised in the field${p.city ? ` — ${p.city}` : ""}${p.source ? ` (${p.source.replace("_", " ")})` : ""}${
      p.stage && p.stage !== plantedStage
        ? `. Raised at ${plantedStage} — the handset asked for ${p.stage}, which a lead has to be walked up to rather than started on.`
        : ""
    }`,
  }).catch(() => {});

  /*
   * And the pin, which is its own event because it is its own fact: somebody
   * stood in this shop and recorded where it is. Written only where there IS a
   * fix — "no GPS" is not an event, it is the absence of one, and a row saying
   * so would be a timeline entry about nothing having happened.
   */
  if (p.gpsLat != null && p.gpsLng != null) {
    await writeTimeline(db, {
      customerId: item.entityId,
      eventType: MBOS_EVENT.gps,
      sourceRecordId: `${item.entityId}:gps`,
      occurredAt: new Date(item.clientCreatedAt),
      actorUserId: principal.user.id,
      summary: "Shop location captured on the spot",
    }).catch(() => {});
  }

  /*
   * And the competitor, if he got one.
   *
   * It goes in `mbos_competitor_records` rather than a column on the lead,
   * because that is where every other competitor sighting in this product
   * lives and a second home for the same fact is how the two disagree. `visitId`
   * is null: there is no visit behind a lead being raised, which is precisely
   * why that column is nullable.
   */
  if (p.competitorName?.trim()) {
    await db
      .insert(mbosCompetitorRecords)
      .values({
        id: gen("mbos_comp"),
        customerId: item.entityId,
        visitId: null,
        competitorName: p.competitorName.trim(),
        recordedOn: day,
        createdById: principal.user.id,
        updatedById: principal.user.id,
      })
      .onConflictDoNothing();

    await writeTimeline(db, {
      customerId: item.entityId,
      eventType: MBOS_EVENT.competitor,
      sourceRecordId: item.entityId,
      occurredAt: new Date(item.clientCreatedAt),
      actorUserId: principal.user.id,
      summary: `Buying from ${p.competitorName.trim()} at the moment`,
    }).catch(() => {});
  }

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* ------------------------------------------------------- internal notes */

const internalNoteSchema = z.object({
  customerId: z.string(),
  body: z.string().min(1).max(4000),
  /**
   * Who may read it. Empty means everybody who can see the customer — which is
   * what a note with no list has always meant on the read side.
   */
  visibleToRoles: z.array(z.string().max(40)).max(8).nullish(),
});

/**
 * §R — a note about a customer that the customer must never see, and that a
 * field salesman is never sent either.
 *
 * The table, the role list and the bootstrap's narrowing have existed since the
 * module shipped. What did not exist was any way to WRITE one, so the feature
 * was a read path over an empty table — the same shape `mbos_competitor_records`
 * was in before it got a write path.
 *
 * The timeline entry deliberately does NOT carry the body. `visibleToRoles`
 * decides who may read a note and the timeline has no such gate, so copying the
 * words into it would route a restricted note straight around its own
 * restriction. The entry records that one was written; the note itself stays
 * where the rule about reading it lives.
 */
async function handleInternalNote(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = internalNoteSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const found = await scopedCustomer(principal, p.customerId);
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;

  await db
    .insert(mbosInternalNotes)
    .values({
      id: item.entityId,
      customerId: customer.id,
      authorId: principal.user.id,
      body: p.body,
      visibleToRoles: p.visibleToRoles ?? [],
      createdById: principal.user.id,
      updatedById: principal.user.id,
      deviceId: principal.deviceId,
      clientCreatedAt: new Date(item.clientCreatedAt),
    })
    .onConflictDoNothing({ target: mbosInternalNotes.id });

  await writeTimeline(db, {
    customerId: customer.id,
    eventType: MBOS_EVENT.internalNote,
    sourceRecordId: item.entityId,
    occurredAt: new Date(item.clientCreatedAt),
    actorUserId: principal.user.id,
    summary: "An internal note was added",
  }).catch(() => {});

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* --------------------------------------------- §10.4 reaching out, from the field */

const sampleNotRequestedSchema = z.object({
  customerId: z.string(),
});

/**
 * "SAMPLE REQUESTED?" WAS NO, said standing in the shop.
 *
 * It creates no sample and no approval. What it writes is the same dated,
 * attributed line the desk's `declineSampleRequest` writes, so the office reads
 * one history whichever end the answer was given at. THE HANDSET'S ID IS THE
 * SOURCE ROW: the timeline's natural key is (app, kind, source row), so the same
 * answer arriving twice off a 2G connection writes one line, and an outbox retry
 * can never double it. It is a record of a decision, so it is accepted for any
 * lead in the sender's scope and never refused for the lead's rung.
 */
async function handleSampleNotRequested(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = sampleNotRequestedSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);

  const found = await scopedCustomer(principal, parsed.data.customerId);
  if (!found.ok) return { kind: "rejected", value: found.value };

  await writeTimeline(db, {
    customerId: found.customer.id,
    eventType: MBOS_EVENT.sampleNotRequested,
    sourceRecordId: item.entityId,
    occurredAt: new Date(item.clientCreatedAt),
    actorUserId: principal.user.id,
    summary: "Sample requested? No: no sample is being asked for",
  });
  return { kind: "accepted", value: { serverId: item.entityId } };
}

const leadCommunicationSchema = z.object({
  customerId: z.string(),
  actionCode: z.string().trim().min(1).max(80),
  documentId: z.string().min(1).nullish(),
  note: z.string().trim().max(2000).nullish(),
});

/**
 * One of the eleven, recorded against a lead from the handset.
 *
 * `recordCommunication` in `lib/actions/leads.ts` is the same act from a
 * browser, and the two are deliberately the same three rules in the same
 * words: an unknown code is refused, a `send` naming no document is refused
 * because the record could not say which one went a month from now, and a
 * document that has left the library is refused rather than recorded as sent.
 * They cannot be one function — that one establishes who is asking through a
 * browser session and `requireCapability`, and this one through a device token
 * and a scope — but the rules and the sentences are copied from it rather than
 * invented here, and the shape of the row written is identical.
 *
 * **THE CODE RIDES IN THE SOURCE ID**, exactly as it does there, so "how many
 * brochures went out this month" is a question the log can answer about its own
 * contents. `timeline_events.summary` says in its own schema comment that it is
 * never parsed.
 *
 * **THE ID IS THE HANDSET'S**, which is what makes a retry safe and what lets
 * the phone count the outbox without double counting. The timeline's natural
 * key is (app, kind, source row), so the same communication arriving twice off
 * a 2G connection writes one row — and the phone, which minted that id, can
 * recognise its own item coming back down the timeline channel.
 */
async function handleLeadCommunication(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = leadCommunicationSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const found = await scopedCustomer(principal, p.customerId);
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;

  const action = COMMUNICATION_ACTIONS.find((a) => a.code === p.actionCode);
  if (!action) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        "MahekOne does not know that way of reaching out, so nothing was recorded. This is a bug to report rather than something to retry.",
      ),
    };
  }

  let documentTitle: string | null = null;
  if (p.documentId) {
    const [doc] = await db
      .select({ title: mbosDocuments.title, active: mbosDocuments.active })
      .from(mbosDocuments)
      .where(eq(mbosDocuments.id, p.documentId))
      .limit(1);
    if (!doc || !doc.active) {
      return {
        kind: "rejected",
        value: reject(
          "not_found",
          "That document has been withdrawn from the library, so it cannot be recorded as sent.",
        ),
      };
    }
    documentTitle = doc.title;
  } else if (action.kind === "send") {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `"${action.label}" has to name the document that went, or the record cannot say which one a month from now.`,
      ),
    };
  }

  await writeTimeline(db, {
    customerId: customer.id,
    eventType: MBOS_EVENT.leadCommunication,
    sourceRecordId: `${item.entityId}:${action.code}`,
    occurredAt: new Date(item.clientCreatedAt),
    actorUserId: principal.user.id,
    summary: [
      action.label,
      documentTitle ? `— ${documentTitle}` : null,
      p.note ? `: ${p.note}` : null,
    ]
      .filter(Boolean)
      .join(" "),
  });

  /* Reaching out IS work on the lead, and staleness is measured from the last
     thing that happened — so this moves the clock exactly as an edit does.
     Without it a salesman who rings a shop every week watches it age towards
     the sweep that archives leads nobody is working. */
  await db
    .update(customers)
    .set({ leadLastActivityDate: await today(), updatedAt: new Date() })
    .where(eq(customers.id, customer.id));

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* ----------------------------- a negotiation, or a fast-order request */

async function handleShortFunnel(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const { markFastOrder, negotiationFields, saveNegotiation } = await import("@/lib/services/lead-short-funnel-service");
  const who = z.object({ customerId: z.string().min(1) }).safeParse(item.payload);
  if (!who.success) return validationRejection(who.error);
  const found = await scopedCustomer(principal, who.data.customerId);
  if (!found.ok) return { kind: "rejected", value: found.value };
  const by = { userId: principal.user.id, sourceApp: "mbos" as const };

  if (item.entityType === "lead_submit") {
    const hats = await hatsFor(principal.user);
    if (!canAny(hats, "lead.work")) {
      return { kind: "rejected", value: reject("not_permitted", "Your account is not set up to work leads.") };
    }
    const done = await submitProspect(found.customer.id, {
      userId: principal.user.id,
      name: principal.user.name,
      hat: grantingHat(hats, "lead.work"),
      sourceApp: "mbos",
    });
    return done.ok
      ? { kind: "accepted", value: { serverId: item.entityId } }
      : { kind: "rejected", value: reject("validation", done.message) };
  }

  if (item.entityType === "lead_fast_order") {
    const done = await markFastOrder(found.customer.id, by);
    return done.ok
      ? { kind: "accepted", value: { serverId: item.entityId } }
      : { kind: "rejected", value: reject("validation", done.message) };
  }

  const parsed = negotiationFields.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const done = await saveNegotiation(item.entityId, found.customer.id, parsed.data, by);
  return done.ok
    ? { kind: "accepted", value: { serverId: item.entityId } }
    : { kind: "rejected", value: reject("validation", done.message) };
}

/* -------------------------------------------------- lead validation call */

const leadValidationSchema = z.object({
  customerId: z.string(),
  calledAt: z.number().nullish(),
  /** A call nobody answered is still a call that was made. */
  reached: wireBoolean.nullish(),
  productFeedback: z.string().max(2000).nullish(),
  qualityFeedback: z.string().max(2000).nullish(),
  dispatchFeedback: z.string().max(2000).nullish(),
  salesmanFeedback: z.string().max(2000).nullish(),
  confirmedRequirement: z.string().max(1000).nullish(),
  confirmedMonthlyVolumeLitres: litresSchema.nullish(),
  confirmedCompetitor: z.string().max(200).nullish(),
  confirmedPotentialPaise: z.number().int().nonnegative().nullish(),

  /* ---- §8's other twelve, which this wire declared for nobody ------------
   *
   * `mbos_lead_validations` has a column for every one of §8's seventeen
   * questions and this schema declared five of them. The other twelve were
   * stripped by zod IN SILENCE — a handset sending them got an accepted item
   * back and twelve null columns, which is the worst shape a loss can take:
   * the caller believes the answer was written down and nobody finds out until
   * somebody goes looking for it months later. `app/validate.tsx` was built
   * honestly around that gap — it filters its own form down to what the wire
   * can carry — so the phone drew five boxes and the Readiness section, the
   * answer §5.4 decides a sample on, was not drawn at all.
   *
   * TEXT rather than boolean, for the schema's own stated reason: "he came but
   * only for five minutes" and "ready once the season turns" are the answers
   * that matter and a tick cannot hold either. NULL is nobody asked and a
   * filled box is asked — including when the answer was no — so nothing here
   * may default one into the other.
   */
  salesmanVisited: z.string().max(2000).nullish(),
  mahekExplained: z.string().max(2000).nullish(),
  productUnderstood: z.string().max(2000).nullish(),
  currentProduct: z.string().max(2000).nullish(),
  growthPotential: z.string().max(2000).nullish(),
  priceConcern: z.string().max(2000).nullish(),
  genuineInterest: z.string().max(2000).nullish(),
  creditConcern: z.string().max(2000).nullish(),
  competitorConcern: z.string().max(2000).nullish(),
  readyForTrial: z.string().max(2000).nullish(),
  readyForCommercial: z.string().max(2000).nullish(),
  readyForOrder: z.string().max(2000).nullish(),
  /** §F — the Lead Manager's decision, or `pending` where they left it open. */
  verdict: z.enum(["pending", "confirmed", "not_qualified", "on_hold"]).nullish(),
  verdictReason: z.string().max(500).nullish(),
  notes: z.string().max(4000).nullish(),
  /** The task this answered, so it can be closed in the same pass. */
  taskId: z.string().nullish(),
  /** Sent back to the lead's owner to correct; travels with verdict `pending`. */
  returnForCorrection: wireBoolean.nullish(),
});

/**
 * §E and §F — the validation call, and what it sets in motion.
 *
 * The answers are stored on their OWN row and never written over the lead's
 * columns. That is the whole design: `lead_requirement` is what the salesman
 * was told standing in the shop, `confirmed_requirement` is what the office was
 * told on the phone, and the two disagreeing is the single most useful thing
 * this call produces. Collapsing them would overwrite the first reading with
 * the second and destroy the comparison the call exists to make.
 */
async function handleLeadValidation(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = leadValidationSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  /*
   * A VERIFICATION IS THE SALES MANAGER'S, ON A PHONE AS AT A DESK.
   *
   * `recordLeadValidationCall` asks for `lead.verify` before it writes a word;
   * this door authenticated a DEVICE and asked only whether the customer was
   * in the caller's scope — which for a field user is his own book. So anybody
   * holding the field app could send a `confirmed` for a lead in it, stamp
   * `lead_verified_at` and unlock Qualification for himself: the exact bypass
   * the Prospect verification exists to prevent, on the one door nobody was
   * watching. Every verdict on this wire is a verification call, so the check
   * is for the item, not for the verdict. A manager's handset holds the hat
   * (the field app's manager level carries `lead.verify`), so this refuses
   * almost nobody — which is why it has to be written down.
   */
  /* THE SAME PEOPLE THE WEB LETS VERIFY (`lead-verifier`): the capability, or
     this lead's own Sales Manager seat or designated approver. */
  const seated = await canVerifyLeadById(principal.user, p.customerId, { designated: true });
  if (!seated && !canAny(await hatsFor(principal.user), "lead.verify")) {
    return {
      kind: "rejected",
      value: reject(
        "not_permitted",
        "Verifying a Prospect is the Sales Manager's. Your MahekOne account is not set up to record a verification call, so this was not saved.",
      ),
    };
  }

  const found = await scopedCustomer(principal, p.customerId);
  let customer: { id: string; name: string };
  if (found.ok) {
    customer = found.customer;
  } else {
    /* A seat holder's lead need not be in his handset's book. Only the book
       refusal is set aside: a deleted or dead lead is still refused. */
    const [seatLead] = seated
      ? await db
          .select({ id: customers.id, name: customers.name })
          .from(customers)
          .where(and(eq(customers.id, p.customerId), isNull(customers.deletedAt), isNull(customers.leadDeadAt)))
          .limit(1)
      : [];
    if (!seatLead) return { kind: "rejected", value: found.value };
    customer = seatLead;
  }

  /* WHEN A SALESMAN'S LEADS ARE VERIFIED THROUGH THE ORG CHART, only the manager
     the chart designates records the verdict - on a phone as at a desk. Holding
     `lead.verify` above is necessary and no longer enough; where the chart names
     nobody, nobody does. Off, this is a no-op. */
  {
    const [lead] = await db
      .select({ ownerId: customers.ownerId })
      .from(customers)
      .where(eq(customers.id, customer.id))
      .limit(1);
    const gate = await orgDesignatedGate(customer.id, lead?.ownerId ?? null, principal.user.id);
    if (!gate.ok) {
      return { kind: "rejected", value: reject("not_permitted", gate.message) };
    }
  }

  /* §F: a rejection has to say why. The same rule as a lost lead and for the
     same reason — a Prospect turned down with no reason teaches the salesman
     who raised it nothing, and he will raise the next one exactly like it. */
  if (
    (p.verdict === "not_qualified" || p.verdict === "on_hold") &&
    !p.verdictReason?.trim()
  ) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `${customer.name} was turned down with no reason given. Say what was wrong — the salesman who raised it will raise the next one just like it otherwise.`,
      ),
    };
  }

  /* THE GST CHECK IS COMPULSORY ON THIS DOOR TOO. A shop lead with a number
     nobody has checked is not verified from a phone either. The check itself is
     made in the CRM: a handset never writes the GST verdict. */
  if (p.returnForCorrection && !p.verdictReason?.trim()) {
    return { kind: "rejected", value: reject("validation", "Say what has to be corrected.") };
  }
  if (p.verdict === "confirmed") {
    const [gst] = await db
      .select({ salesType: customers.leadSalesType, gstin: customers.gstin, verified: customers.gstVerified })
      .from(customers)
      .where(eq(customers.id, customer.id))
      .limit(1);
    const shop = isShortFunnel(gst?.salesType);
    if (shop && gst?.gstin?.trim() && gst.verified !== true) {
      return {
        kind: "rejected",
        value: reject("validation", `${customer.name}'s GST number has not been checked yet. Check it in the CRM first, then approve this lead.`),
      };
    }
  }

  /* THE SAME CHECKS THE WEBSITE MAKES before it confirms anybody: the person the
     lead is waiting on, and its Prospect answers. "What are they using now?" is not asked here: the phone's approval
     form has no box for it, and refusing would refuse every phone approval. */
  if (p.verdict === "confirmed") {
    if (!(await canDecideProspect(principal.user, customer.id))) {
      return {
        kind: "rejected",
        value: reject("not_permitted", `${customer.name} is waiting on somebody else to verify it, so your approval was not saved.`),
      };
    }
    const refusal =
      (await verificationStageRefusal(customer.id, { settlesRequest: true })) ??
      (await prospectVerificationRefusal(customer.id));
    if (refusal) return { kind: "rejected", value: reject("validation", refusal) };
  }

  const calledAt = p.calledAt ? new Date(p.calledAt) : new Date(item.clientCreatedAt);
  const day = await today();

  if (p.returnForCorrection) {
    const [owned] = await db
      .select({ ownerId: customers.ownerId, salesAmId: customers.salesAmId })
      .from(customers)
      .where(eq(customers.id, customer.id))
      .limit(1);
    const assignee = owned?.ownerId ?? owned?.salesAmId;
    if (assignee) {
      await db
        .insert(mbosTasks)
        .values({
          id: `mbos_task_ret_${item.entityId}`,
          title: `Correct and resend: ${customer.name}`,
          description: p.verdictReason ?? null,
          assignedToUserId: assignee,
          assignedByUserId: principal.user.id,
          priority: "high",
          dueDate: day,
          customerId: customer.id,
          sourceType: "lead_verification",
          sourceId: item.entityId,
          createdById: principal.user.id,
          updatedById: principal.user.id,
        })
        .onConflictDoNothing();
    }
  }

  await db
    .insert(mbosLeadValidations)
    .values({
      id: item.entityId,
      customerId: customer.id,
      calledByUserId: principal.user.id,
      calledAt,
      reached: p.reached ?? true,
      productFeedback: p.productFeedback ?? null,
      qualityFeedback: p.qualityFeedback ?? null,
      dispatchFeedback: p.dispatchFeedback ?? null,
      salesmanFeedback: p.salesmanFeedback ?? null,
      confirmedRequirement: p.confirmedRequirement ?? null,
      confirmedMonthlyVolumeLitres: p.confirmedMonthlyVolumeLitres ?? null,
      confirmedCompetitor: p.confirmedCompetitor ?? null,
      confirmedPotentialPaise: p.confirmedPotentialPaise ?? null,
      /* DECLARED IS NOT WRITTEN. The five columns above this line reached the
         schema and this list in two separate changes once already, and the
         half that arrives second is the one that matters — a field zod accepts
         and no insert names is a field the handset sends, the sync accepts,
         and nothing stores. Every one of §8's seventeen is on both lists. */
      salesmanVisited: p.salesmanVisited ?? null,
      mahekExplained: p.mahekExplained ?? null,
      productUnderstood: p.productUnderstood ?? null,
      currentProduct: p.currentProduct ?? null,
      growthPotential: p.growthPotential ?? null,
      priceConcern: p.priceConcern ?? null,
      genuineInterest: p.genuineInterest ?? null,
      creditConcern: p.creditConcern ?? null,
      competitorConcern: p.competitorConcern ?? null,
      readyForTrial: p.readyForTrial ?? null,
      readyForCommercial: p.readyForCommercial ?? null,
      readyForOrder: p.readyForOrder ?? null,
      verdict: p.verdict ?? "pending",
      verdictReason: p.verdictReason ?? null,
      notes: p.notes ?? null,
      createdById: principal.user.id,
      updatedById: principal.user.id,
    })
    .onConflictDoNothing({ target: mbosLeadValidations.id });

  /* A call is activity on the lead whatever it concluded. */
  await db
    .update(customers)
    .set({ leadLastActivityDate: day, updatedAt: new Date() })
    .where(eq(customers.id, customer.id));

  /* The task that asked for this call is answered. Closed here rather than by
     the handset sending a second item: two writes for one act is how the call
     lands and the task stays open on somebody's list for ever. */
  if (p.taskId) {
    await db
      .update(mbosTasks)
      .set({
        status: "done",
        completedAt: new Date(),
        completionNote: p.verdictReason ?? p.notes ?? null,
        updatedAt: new Date(),
      })
      .where(eq(mbosTasks.id, p.taskId));
  }

  /* §R — the office's own reading of the shop, beside the salesman's. */
  await writeTimeline(db, {
    customerId: customer.id,
    eventType: MBOS_EVENT.validation,
    sourceRecordId: item.entityId,
    occurredAt: calledAt,
    actorUserId: principal.user.id,
    summary: p.reached
      ? `Validation call — ${p.verdict === "confirmed" ? "confirmed as a prospect" : p.verdict === "not_qualified" ? "not qualified" : p.verdict === "on_hold" ? "put on hold" : "no verdict yet"}${p.verdictReason ? `: ${p.verdictReason}` : ""}`
      : "Validation call — no answer",
  }).catch(() => {});

  if (p.returnForCorrection) await markProspectReturned(customer.id, p.verdictReason?.trim() || null);

  await afterValidationVerdict(principal, customer.id, customer.name, p.verdict ?? "pending", p.verdictReason ?? null);

  /* A call that could not confirm, on a calling desk request, puts the request
     on hold as the web's follow-up does. A confirmed one is settled above,
     between the stamp and Qualification opening. */
  if ((p.verdict ?? "pending") === "pending") {
    await settleRequestFromHandset(principal, customer.id, "follow_up");
  }

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/**
 * The calling desk's pending Prospect request, settled by a verification made on
 * a phone — `settleProspectRequest`'s handset twin, which cannot use that one
 * because it resolves a browser session. A lead with no pending request is left
 * alone. Never fails the call: the call is already recorded.
 */
async function settleRequestFromHandset(
  principal: MbosPrincipal,
  customerId: string,
  outcome: "verified" | "follow_up",
): Promise<void> {
  const request = await requestOf(customerId);
  if (request?.state !== "awaiting" && request?.state !== "followup") return;
  if (outcome === "follow_up") {
    await db
      .update(customers)
      .set({ prospectRequestState: "followup", updatedAt: new Date() })
      .where(eq(customers.id, customerId));
    return;
  }
  const [lead, gate] = await Promise.all([leadRow(customerId), leadGateInput(customerId)]);
  if (!lead || !gate || lead.kind !== "lead") return;
  if (foldStage((lead.leadStage ?? "suspect") as LeadStage) === "suspect") {
    const day = await today();
    const nextAction = {
      action: "Start qualification",
      date: day,
      ownerId: principal.user.id,
      outcome: "Open qualification and take the eight conditions to done",
    };
    const decision = await evaluateLeadStageMove({
      lead,
      gate: {
        ...gate,
        nextAction: nextAction.action,
        nextActionDate: nextAction.date,
        nextActionOwnerId: nextAction.ownerId,
      },
      to: "prospect",
      reasonCode: request.reason ?? null,
      override: null,
      canOverride: false,
    });
    /* Refused: the request stays pending, for the desk to see and finish. */
    if (!decision.ok) return;
    try {
      await applyLeadStageMove(
        { userId: principal.user.id, hat: grantingHat(await hatsFor(principal.user), "lead.verify"), sourceApp: "mbos" },
        lead,
        "prospect",
        {
          decision,
          reasonCode: request.reason ?? null,
          note: request.note ?? null,
          nextAction,
          day,
          expectFrom: lead.leadStage as LeadStage | null,
        },
      );
    } catch (e) {
      if (e instanceof StageAlreadyMoved) return;
      throw e;
    }
  }
  await db
    .update(customers)
    .set({
      prospectRequestState: null,
      ...(lead.leadManagerId ? {} : { leadManagerId: principal.user.id }),
      updatedAt: new Date(),
    })
    .where(eq(customers.id, customerId));
}

/**
 * §F and §G — what the verdict starts.
 *
 * Confirmed sends the salesman back with a requirement visit; the other two
 * move the lead and tell him why. Every branch notifies the person whose work
 * it changes, because a lead that quietly stops being worked is one nobody
 * chases and nobody closes.
 *
 * Best-effort on top of a completed write, like every other notification in
 * this file.
 *
 * AND CONFIRMED STAMPS `lead_verified_at`, WHICH FOR A LONG TIME IT DID NOT.
 *
 * That column had exactly one writer — `recordLeadValidationCall`, the
 * console's own action — and `lead-gates.ts` refuses `qualification` without
 * it. So a Lead Manager who made the call from the handset, which
 * `app/validate.tsx` exists precisely because he is as likely to do from a car
 * as from a desk, recorded the answers, closed the task, told the salesman his
 * prospect was confirmed, and moved the lead nowhere: it sat at Prospect
 * reading "your sales manager has to verify this customer first" over a call
 * that had actually been made. Nothing failed at either end, and the only way
 * out was to ring the shop again from a desk.
 *
 * THE TWO DOORS ARE NOT ONE FUNCTION, and that is a finding rather than a
 * shortcut. `recordLeadValidationCall` is a browser action: it resolves a
 * session through `requireCapability`, mints its own call id, takes §8's twelve
 * answers and the correction rows beside them, and demands a named FINDING
 * before it will close a lead. This one authenticates a device, takes the
 * id off the outbox item so a retry writes nothing twice, carries four feedback
 * fields rather than twelve answers, and has a fourth verdict — `on_hold` —
 * that the console cannot express at all. Welding them together would mean one
 * function with two authentication models and two answer sets, which is how
 * both ends stop being read. What they genuinely share is the CONSEQUENCE of a
 * verdict, and that is what is shared here: the same column, set to the same
 * thing, by the person who made the call.
 */
async function afterValidationVerdict(
  principal: MbosPrincipal,
  customerId: string,
  customerName: string,
  verdict: string,
  reason: string | null,
): Promise<void> {
  const [lead] = await db
    .select({ ownerId: customers.ownerId })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  const salesmanId = lead?.ownerId;

  if (verdict === "confirmed") {
    /*
     * BEFORE the owner guard below, deliberately. A lead with nobody on it is
     * exactly the lead a manager is most likely to be verifying by hand, and
     * skipping the stamp for want of somebody to send a task to would leave the
     * gate shut on the strength of an empty column.
     */
    await db
      .update(customers)
      .set({
        leadSubmitHeldAt: null,
        leadReturnedAt: null,
        leadVerifiedAt: new Date(),
        leadVerifiedById: principal.user.id,
        updatedAt: new Date(),
      })
      .where(eq(customers.id, customerId));

    /*
     * A CONFIRMED VERIFICATION OPENS QUALIFICATION, the same as it does from the
     * console. It used to stamp the column and stop, and raise a "requirement
     * visit" for the lead's owner — a task written for a salesman walking a beat
     * ("take the price list… no price or delivery commitments") on a lead whose
     * next job is now the Telecaller's Qualification, which asks about price and
     * delivery. It was also the ONLY writer of that task, so nothing else read
     * it. It is gone: the shared helper hands the next action to the lead's owner
     * and tells them, through the bell they actually have.
     *
     * The authorisation is above (`handleLeadValidation` asked for
     * `lead.verify`); the helper re-reads `lead_verified_at` and asks the same
     * gate as every other move, with no override. It cannot fail the call.
     */
    await settleRequestFromHandset(principal, customerId, "verified");
    const hats = await hatsFor(principal.user);
    await openQualificationAfterVerification(
      { userId: principal.user.id, hat: grantingHat(hats, "lead.verify"), sourceApp: "mbos" },
      customerId,
    ).catch(() => {});
    return;
  }

  if (verdict === "not_qualified" || verdict === "on_hold") {
    /*
     * A FAILED VERIFICATION CLOSES THE LEAD THE WAY THE CONSOLE CLOSES IT.
     *
     * The console's own path routes this through `advanceLeadStage`, which
     * appends to `lead_stage_transitions` and stamps the loss with the FIXED
     * `verification_failed` code — fixed rather than picked because "wrong lead
     * — should not have been raised" is somebody at Mahek raising something
     * that was never a lead, and this is the verification call finding that the
     * opportunity the salesman reported is not there. Folded together, neither
     * count means anything.
     *
     * This door wrote `lead_stage = 'lost'` straight onto the row: no
     * transition, no code, and therefore no row in the one table §26's report
     * is counted from. The same closure, recorded two ways, depending on
     * whether the manager had signal for the console.
     *
     * A REFUSAL FALLS BACK rather than failing. This whole function is a
     * courtesy on top of a call that is already in the ledger, and the gate can
     * legitimately say no — the lead may already be closed, or this deployment
     * may have no `verification_failed` reason configured, which the console
     * refuses outright because there is somebody at a screen to tell. There is
     * nobody at a screen here, and a lead left OPEN after a manager recorded
     * that the shop does not exist is the worse of the two wrong answers. So
     * the closure still happens, in the shape this door has always written it.
     */
    let closed = false;
    if (verdict === "not_qualified") {
      try {
        const [lead, gate] = await Promise.all([leadRow(customerId), leadGateInput(customerId)]);
        if (lead && gate) {
          const decision = await evaluateLeadStageMove({
            lead,
            gate,
            to: "lost",
            reasonCode: VERIFICATION_FAILED_CODE,
            override: null,
            canOverride: false,
          });
          if (decision.ok) {
            const hats = await hatsFor(principal.user);
            await applyLeadStageMove(
              { userId: principal.user.id, hat: grantingHat(hats, "lead.verify"), sourceApp: "mbos" },
              lead,
              "lost",
              { decision, reasonCode: VERIFICATION_FAILED_CODE, note: reason, day: await today() },
            );
            closed = true;
          }
        }
      } catch {
        /* Swallowed on purpose: the fallback below is the answer. */
      }
    }

    if (!closed) {
      const to = verdict === "on_hold" ? "on_hold" : "lost";
      const [before] = await db
        .select({ kind: customers.kind, stage: customers.leadStage, salesType: customers.leadSalesType })
        .from(customers)
        .where(eq(customers.id, customerId));
      /* A shop that has already converted is not a lead to park or close. */
      if (before?.kind === "lead") {
        await db
          .update(customers)
          .set({
            leadStage: to,
            /* Re-dated only if the rung really changes: the gate may have refused because it was already closed. */
            leadStageSince: sql`case when ${customers.leadStage}::text is distinct from ${to}
                                then ${await today()}::date else ${customers.leadStageSince} end`,
            ...(verdict === "on_hold" ? { leadHoldReason: reason } : { leadLostReason: reason }),
            updatedAt: new Date(),
          })
          .where(eq(customers.id, customerId));
        /* Every move is a row: a later resume reads where it was parked from. */
        if (before.stage !== to) {
          await db.insert(leadStageTransitions).values({
            id: gen("lst"),
            customerId,
            fromStage: before.stage,
            toStage: to,
            salesType: before.salesType,
            note: reason,
            actorId: principal.user.id,
            actorApp: "field",
          });
        }
      }
    }

    await notifyEvent("leads.validation.not_qualified", {
      message: {
        title:
          verdict === "on_hold"
            ? "A Prospect was put on hold"
            : "A Prospect was not qualified",
        body: `${customerName}: ${reason ?? "no reason recorded"}.`,
        kind: "info",
        mbosHref: `/lead?id=${encodeURIComponent(customerId)}`,
      },
      to: { salesman: salesmanId },
      actorId: principal.user.id,
    }).catch(() => {});
  }
}

/* ------------------------------------------------------------------- tasks */

const taskSchema = z.object({
  sourceType: z.string().max(60).nullish(),
  title: z.string().min(1).max(200),
  description: z.string().max(4000).nullish(),
  customerId: z.string().nullish(),
  priority: z.enum(["low", "medium", "high"]).nullish(),
  dueDate: z.string().nullish(),
  status: z.enum(["open", "in_progress", "done", "cancelled"]).nullish(),
  completionNote: z.string().max(2000).nullish(),
  completionPhotoId: z.string().nullish(),
  snoozedTo: z.string().nullish(),
  snoozeReason: z.string().max(500).nullish(),
  /**
   * The answers to the assignment's form, keyed by field id. Taken as any
   * object and CLEANED against the form the office stored (`cleanTaskAnswers`)
   * — never trusted for shape, and never refused for an answer owed: an APK
   * cannot be recalled, and the results screen says what is missing instead.
   */
  responses: z.record(z.string(), z.unknown()).nullish(),
  /*
   * A SNOOZE, IN THE ONLY SHAPE THE HANDSET HAS EVER SENT IT.
   *
   * `snoozedTo` and `snoozeReason` above are written by the handler and read by
   * the screens, and NOTHING HAS EVER SENT EITHER OF THEM. What `snoozeTask`
   * sends is `snoozeHistory`: it asks the salesman for a reason, appends
   * `{ at, to, reason }` to the array already on the row, and posts the whole
   * array — which this schema did not name, so zod dropped it. The `dueDate`
   * in the same payload landed perfectly, so the office watched the date move
   * with nothing saying it was a snooze and nothing saying why, and the two
   * columns sat null waiting for a payload nothing sends.
   *
   * IT IS FIXED ON THIS SIDE RATHER THAN THE PHONE'S, deliberately. An APK
   * cannot be recalled and the field is sending this today, so a handset
   * release would leave every phone already in a pocket writing the same
   * nothing until somebody sideloaded it. The server can move first; the phone
   * cannot.
   *
   * WHAT IS LOST IS THE EARLIER SNOOZES, and it is lost knowingly. The array
   * is a history and the columns hold one value, so the LAST entry wins — it
   * is the snooze this payload is reporting, and "when is it moved to and
   * why" is the question the two columns were added to answer. A task pushed
   * three times keeps the third reason on the desk and all three on the phone;
   * making the office keep the rest means a table of its own, which is
   * Mahek's call rather than this endpoint's.
   */
  snoozeHistory: z
    .array(
      z.object({
        at: z.number().nullish(),
        to: z.string().nullish(),
        reason: z.string().max(500).nullish(),
      }),
    )
    .nullish(),
});

/**
 * Completing a task, snoozing one, moving its date.
 *
 * An update payload names the id and what CHANGED, and nothing else — which is
 * the shape every edit on the handset has always sent and the shape nothing
 * here could read. Parsed against the create schema, a completion was missing
 * `title` and was refused as invalid: the salesman closed the task, the office
 * never heard, and he was told his own tick had been rejected. Absent means
 * unchanged; the columns nobody named are not touched.
 */
async function handleTaskUpdate(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = taskSchema.partial().safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const [existing] = await db
    .select({
      id: mbosTasks.id,
      title: mbosTasks.title,
      assignedToUserId: mbosTasks.assignedToUserId,
      assignedByUserId: mbosTasks.assignedByUserId,
      status: mbosTasks.status,
      customerId: mbosTasks.customerId,
      dueDate: mbosTasks.dueDate,
      originalDueDate: mbosTasks.originalDueDate,
      form: mbosTaskCampaigns.form,
    })
    .from(mbosTasks)
    .leftJoin(mbosTaskCampaigns, eq(mbosTaskCampaigns.id, mbosTasks.campaignId))
    .where(eq(mbosTasks.id, item.entityId))
    .limit(1);

  /* The create is somewhere behind this in the outbox — a retry rather than a
   * refusal, or a tick would be lost for being quicker than the thing it
   * ticked. */
  if (!existing) {
    return {
      kind: "retry",
      message:
        "That task has not reached the office yet, so there is nothing to change. It will be tried again once it has.",
    };
  }

  /* HIS TASK, AND STILL OPEN — see `taskUpdateVerdict`. Any handset could
     write to any task id it held, and a task the office had cancelled could
     be closed as done from a phone that had not heard yet. */
  const verdict = taskUpdateVerdict({
    senderId: principal.user.id,
    assigneeId: existing.assignedToUserId,
    assignerId: existing.assignedByUserId,
    status: existing.status,
    title: existing.title,
    incomingStatus: p.status ?? null,
  });
  if (verdict.kind === "refuse") return { kind: "rejected", value: reject(verdict.code, verdict.message) };
  if (verdict.kind === "already") return { kind: "accepted", value: { serverId: item.entityId } };

  /* A task with a form is answered by the form. The answers ARE the "how",
     so they stand in for the note — written out as one, so every screen that
     reads a completed task's note reads the answers without being taught. */
  const baseForm = parseTaskForm(existing.form);
  /* Linked questions are expanded against the shop's record as it stands —
     one question per contact where the form asked about each — exactly as
     the handset drew them, so the answers' keys match. */
  const context =
    baseForm.length && existing.customerId && formHasLinks(baseForm)
      ? ((await linkContexts([existing.customerId])).get(existing.customerId) ?? null)
      : null;
  const expanded = expandTaskForm(baseForm, context);
  const form = expanded.fields;
  const answers =
    form.length && p.responses != null ? cleanTaskAnswers(form, p.responses) : null;
  if (answers && !p.completionNote) {
    const note = taskAnswersNote(form, answers);
    if (note) p.completionNote = note;
  }

  const config = await getConfig();
  if (
    p.status === "done" &&
    config["mbos.tasks.requireCompletionNote"] &&
    !p.completionNote &&
    !(answers && Object.keys(answers).length)
  ) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `"${existing.title}" was closed with nothing said about how. A completion note is required — reopen it and write one line.`,
      ),
    };
  }

  const changed: Partial<typeof mbosTasks.$inferInsert> = {
    updatedAt: new Date(),
    updatedById: principal.user.id,
  };
  if (p.title != null) changed.title = p.title;
  if (p.description != null) changed.description = p.description;
  if (p.priority != null) changed.priority = p.priority;
  if (p.dueDate != null) changed.dueDate = p.dueDate;
  if (p.status != null) {
    changed.status = p.status;
    changed.completedAt = p.status === "done" ? new Date() : null;
  }
  if (p.completionNote != null) changed.completionNote = p.completionNote;
  if (p.completionPhotoId != null) changed.completionPhotoId = p.completionPhotoId;
  if (p.snoozedTo != null) changed.snoozedTo = p.snoozedTo;
  if (p.snoozeReason != null) changed.snoozeReason = p.snoozeReason;
  /*
   * The wire's own shape, mapped onto the columns that exist — see the schema.
   * The newest entry is the snooze being reported; the fields it names are
   * written and the ones it does not are left alone, so a build that one day
   * sends `snoozedTo` directly does not have its answer overwritten by an
   * array it also sent. `to` is a plain `YYYY-MM-DD`, which is what the column
   * is, so nothing here parses a date — a date-only string turned into an
   * instant is the bug this codebase carries four paragraphs about.
   */
  const snooze = p.snoozeHistory?.at(-1);
  if (snooze) {
    if (p.snoozedTo == null && snooze.to != null) changed.snoozedTo = snooze.to;
    if (p.snoozeReason == null && snooze.reason != null) changed.snoozeReason = snooze.reason;
    /* Set once. A second move keeps the day the office first gave. */
    if (p.dueDate != null && existing.dueDate && p.dueDate !== existing.dueDate && !existing.originalDueDate) {
      changed.originalDueDate = existing.dueDate;
    }
  }

  if (answers) {
    changed.responses = answers;
    changed.respondedAt = new Date();
    if (p.status === "done") changed.completedVia = "answer";
  }

  await db.update(mbosTasks).set(changed).where(eq(mbosTasks.id, item.entityId));
  await bindMbosMedia(p.completionPhotoId, "mbos_task", item.entityId, principal.user.id);
  /* Every photograph the form asked for is filed under the task, so the
     results screen can open it — the media queue uploads them naming the
     task, and this binds the ones that arrived first under `pending`. */
  if (answers) {
    for (const photoId of taskAnswerPhotoIds(form, answers)) {
      await bindMbosMedia(photoId, "mbos_task", item.entityId, principal.user.id);
    }
    /* What the salesman found goes on the record it is about, and any other
       open task asking the same shop for the same thing is then complete.
       Neither can fail the task: the answers are already stored. */
    if (existing.customerId && Object.keys(expanded.links).length) {
      try {
        const linkResults = await applyLinkedAnswers({
          taskId: item.entityId,
          customerId: existing.customerId,
          links: expanded.links,
          fields: form,
          answers,
          actorId: principal.user.id,
        });
        await db.update(mbosTasks).set({ linkResults }).where(eq(mbosTasks.id, item.entityId));
        await settleLinkedTasks([existing.customerId]);
      } catch (e) {
        console.error("task link write-back failed", e);
      }
    }
  }

  return { kind: "accepted", value: { serverId: item.entityId } };
}

async function handleTask(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  if (item.op === "update") return handleTaskUpdate(principal, item);

  const parsed = taskSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  if (p.customerId) {
    const found = await scopedCustomer(principal, p.customerId);
    if (!found.ok) return { kind: "rejected", value: found.value };
  }

  const config = await getConfig();
  if (p.status === "done" && config["mbos.tasks.requireCompletionNote"] && !p.completionNote) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `"${p.title}" was closed with nothing said about how. A completion note is required — reopen it and write one line.`,
      ),
    };
  }

  const done = p.status === "done";
  await db
    .insert(mbosTasks)
    .values({
      id: item.entityId,
      title: p.title,
      description: p.description ?? null,
      assignedToUserId: principal.user.id,
      priority: p.priority ?? "medium",
      dueDate: p.dueDate ?? null,
      customerId: p.customerId ?? null,
      status: p.status ?? "open",
      completionNote: p.completionNote ?? null,
      completionPhotoId: p.completionPhotoId ?? null,
      /* Which follow-up the app raised itself, so it can be sorted as a to-do
         on the phone. Only the kinds a phone raises are believed; the rest of
         the column is the office's. */
      sourceType: PHONE_TASK_SOURCES.includes(p.sourceType ?? "") ? p.sourceType : null,
      completedAt: done ? new Date() : null,
      snoozedTo: p.snoozedTo ?? null,
      snoozeReason: p.snoozeReason ?? null,
      clientCreatedAt: new Date(item.clientCreatedAt),
      createdById: principal.user.id,
      updatedById: principal.user.id,
      deviceId: principal.deviceId,
    })
    .onConflictDoUpdate({
      target: mbosTasks.id,
      set: {
        title: p.title,
        description: p.description ?? null,
        priority: p.priority ?? "medium",
        dueDate: p.dueDate ?? null,
        status: p.status ?? "open",
        completionNote: p.completionNote ?? null,
        completionPhotoId: p.completionPhotoId ?? null,
        completedAt: done ? new Date() : null,
        snoozedTo: p.snoozedTo ?? null,
        snoozeReason: p.snoozeReason ?? null,
        updatedAt: new Date(),
        updatedById: principal.user.id,
      },
    });

  return { kind: "accepted", value: { serverId: item.entityId } };
}

const PHONE_TASK_SOURCES = ["visit_follow_up", "call_follow_up", "cheque_bounced"];

/* ------------------------------------------------------------------- to-dos */

const todoSchema = z.object({
  title: z.string().trim().min(1).max(300),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  status: z.enum(["open", "done", "deleted"]).optional(),
  completedAt: z.number().int().positive().nullish(),
});

/**
 * A salesman's own reminder. Create and update carry the whole of it, so both
 * are one upsert and an edit that somehow arrives first is not lost. It raises
 * no task, no notification, no timeline line and no approval.
 */
async function handleTodo(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = todoSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;
  const values = {
    title: p.title,
    dueDate: p.dueDate ?? null,
    status: p.status ?? "open",
    completedAt: p.completedAt ? new Date(p.completedAt) : null,
    updatedAt: new Date(),
    updatedById: principal.user.id,
  };

  await db
    .insert(mbosTodos)
    .values({
      id: item.entityId,
      userId: principal.user.id,
      ...values,
      clientCreatedAt: new Date(item.clientCreatedAt),
      createdById: principal.user.id,
      deviceId: principal.deviceId,
    })
    /* Only ever his own row. */
    .onConflictDoUpdate({
      target: mbosTodos.id,
      set: values,
      setWhere: eq(mbosTodos.userId, principal.user.id),
    });

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* ---------------------------------------------------------------- expenses */

const expenseSchema = z.object({
  category: z.enum(["travel", "food", "lodging", "other"]),
  amountPaise: z.number().int().positive(),
  expenseDate: z.string(),
  description: z.string().max(2000).nullish(),
  billPhotoId: z.string().nullish(),
  claimId: z.string().nullish(),
  /* ---- the policy module. Every one optional, so a handset that has not
     been updated goes on syncing exactly as it did. ---- */
  kind: z.enum(["travel", "food", "lodging", "local_transport", "other"]).nullish(),
  expenseDayId: z.string().nullish(),
  vendorName: z.string().max(200).nullish(),
  billNumber: z.string().max(100).nullish(),
  billDate: z.string().nullish(),
  /** Requirement 43 — why he is claiming something outside policy. */
  exceptionReason: z.string().max(2000).nullish(),
  /**
   * EVERY file behind the claim — the bill, a second page, the payment
   * screenshot, a PDF. `billPhotoId` stays as the first of them, so a handset
   * that predates this list, and every screen that reads that one column,
   * goes on working exactly as it did.
   */
  attachmentIds: z.array(z.string().min(1).max(100)).max(20).nullish(),
});

/**
 * File a claim's attachments under the claim, on the server.
 *
 * The handset queues a photograph the moment it is taken — before the claim
 * exists — naming its parent `pending`, and the media queue does not wait for
 * the claim: a bill photographed while the form is still being filled in is
 * routinely uploaded first, and lands in `attachments` parented to the literal
 * string `pending`. Nobody can open a file filed there, and the claim reached
 * the office with "no bill". So the claim binds what it names, when it
 * arrives, whichever of the two got here first.
 *
 * Only this person's own uploads: a claim is a URL, and naming somebody else's
 * attachment id must not move their file under this claim.
 */
async function bindExpenseAttachments(
  principal: MbosPrincipal,
  expenseId: string,
  ids: ReadonlyArray<string>,
): Promise<void> {
  if (!ids.length) return;
  await db
    .update(attachments)
    .set({ parentType: "mbos_expense", parentId: expenseId, updatedAt: new Date() })
    .where(and(inArray(attachments.id, [...ids]), eq(attachments.uploadedById, principal.user.id)))
    .catch(() => {});
}

async function handleExpense(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = expenseSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const config = await getConfig();

  /*
   * A CAP DOES NOT REFUSE A CLAIM, and this is where it used to.
   *
   * `mbos.expenses.categoryCapsPaise` was read here PER CLAIM, while the
   * registry called it a daily cap and said in as many words that going over
   * one "is not refused", and the handset read the same key as a monthly
   * running total. The rejection was the reading that did damage: a claim
   * refused at the sync dies in an outbox on a phone, so the money is spent,
   * the bill is photographed, and the only record of either is on a handset
   * nobody is looking at.
   *
   * `engines/expense-policy.ts` states the principle in its own header — the
   * engine never refuses anything, because the money is already spent and a
   * system that refuses to record it has not saved the money, it has only made
   * sure nobody finds out. What a claim is worth is `computeDay`'s answer,
   * taken against the policy in force on the day it happened, and the excess
   * goes up as an exception for a person to decide about. The salesman has
   * already read that same answer on the phone: `claim-preview.ts` runs this
   * engine against his own day before he presses send, and says plainly what
   * needs his manager to agree it.
   *
   * The two refusals below stay, and neither is a cap. A missing bill is a
   * claim that cannot be settled by anybody and is fixed by walking back to
   * the phone; a date months old is a claim the office has said it will not
   * take without a person entering it. Both name the way forward.
   */

  const attachmentIds = [
    ...new Set([...(p.billPhotoId ? [p.billPhotoId] : []), ...(p.attachmentIds ?? [])]),
  ];

  if (p.amountPaise >= config["mbos.expenses.billPhotoThresholdPaise"] && !attachmentIds.length) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `A claim of ${rupees(p.amountPaise)} needs the bill photographed. Attach it and submit again.`,
      ),
    };
  }

  const day = await today();
  const allowed = config["mbos.expenses.backdatedDaysAllowed"];
  const ageDays = Math.floor(
    (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${p.expenseDate}T00:00:00Z`)) / 86_400_000,
  );
  if (Number.isFinite(ageDays) && ageDays > allowed) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `That expense is ${ageDays} days old and claims are accepted up to ${allowed} days back. Ask your manager to enter it for you.`,
      ),
    };
  }

  /* Every expense is filed under its day, because the day is what the policy
     prices it against and what the Expenses desk shows it beside. The handset
     opens the day itself; an older build did not, and its claims floated free
     of any day — so one is opened here rather than the claim landing nowhere. */
  const expenseDayId =
    p.expenseDayId ?? (await ensureDay(principal.user.id, p.expenseDate, principal.deviceId));

  await db
    .insert(mbosExpenses)
    .values({
      id: item.entityId,
      userId: principal.user.id,
      category: p.category,
      amountPaise: p.amountPaise,
      expenseDate: p.expenseDate,
      remarks: p.description ?? null,
      billPhotoId: p.billPhotoId ?? attachmentIds[0] ?? null,
      claimId: p.claimId ?? null,
      kind: p.kind ?? p.category,
      sourceType: "manual",
      expenseDayId,
      vendorName: p.vendorName ?? null,
      billNumber: p.billNumber ?? null,
      billDate: p.billDate ?? null,
      exceptionReason: p.exceptionReason ?? null,
      clientCreatedAt: new Date(item.clientCreatedAt),
      createdById: principal.user.id,
      updatedById: principal.user.id,
      deviceId: principal.deviceId,
    })
    .onConflictDoNothing({ target: mbosExpenses.id });

  /* After the row, and on a retry too: a resend of the same claim is how a
     file that arrived late gets filed. */
  await bindExpenseAttachments(principal, item.entityId, attachmentIds);

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* ------------------------------------------------- travel, and the day itself */

const expenseDaySchema = z.object({
  day: z.string(),
  departedAt: z.number().nullish(),
  returnedAt: z.number().nullish(),
  departedFromHometown: wireBoolean.nullish(),
  destinationCity: z.string().max(200).nullish(),
  arrivedAtDestinationAt: z.number().nullish(),
  overnight: wireBoolean.nullish(),
  stayedInHotel: wireBoolean.nullish(),
  openingOdometerKm: kmSchema.nullish(),
  closingOdometerKm: kmSchema.nullish(),
  tourId: z.string().nullish(),
  note: z.string().max(2000).nullish(),
});

/**
 * The day a salesman opened and closed.
 *
 * Idempotent on `(userId, day)` rather than on the client id, because a
 * handset reinstalled mid-week mints a new id for a day the office already
 * has — and two rows for one Tuesday would give that Tuesday two sets of
 * meals. The client id is kept where it wins the race and the payload is
 * merged where it does not.
 *
 * **A locked day is refused rather than merged.** Requirement 54 is the point
 * of the lock; a handset that has been offline since before the day was
 * submitted must not be able to quietly move the departure time that the
 * meals were worked out from.
 */
async function handleExpenseDay(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = expenseDaySchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const existing = await db
    .select({ id: mbosExpenseDays.id })
    .from(mbosExpenseDays)
    .where(and(eq(mbosExpenseDays.userId, principal.user.id), eq(mbosExpenseDays.day, p.day)))
    .limit(1);

  const cityClass = p.destinationCity ? await classOfCity(p.destinationCity) : null;
  const values = {
    departedAt: p.departedAt ? new Date(p.departedAt) : null,
    returnedAt: p.returnedAt ? new Date(p.returnedAt) : null,
    departedFromHometown: p.departedFromHometown ?? true,
    destinationCity: p.destinationCity ?? null,
    destinationCityClass: cityClass,
    arrivedAtDestinationAt: p.arrivedAtDestinationAt ? new Date(p.arrivedAtDestinationAt) : null,
    overnight: p.overnight ?? false,
    stayedInHotel: p.stayedInHotel ?? false,
    openingOdometerKm: p.openingOdometerKm ?? null,
    closingOdometerKm: p.closingOdometerKm ?? null,
    tourId: p.tourId ?? null,
    note: p.note ?? null,
    updatedAt: new Date(),
    updatedById: principal.user.id,
  };

  if (existing[0]) {
    await db.update(mbosExpenseDays).set(values).where(eq(mbosExpenseDays.id, existing[0].id));
    return { kind: "accepted", value: { serverId: existing[0].id } };
  }

  await db
    .insert(mbosExpenseDays)
    .values({
      id: item.entityId,
      userId: principal.user.id,
      day: p.day,
      clientCreatedAt: new Date(item.clientCreatedAt),
      createdById: principal.user.id,
      deviceId: principal.deviceId,
      ...values,
    })
    .onConflictDoNothing();

  /* Requirement 20's random draw, made HERE and never on the phone. A check a
     device rolls for itself is a check it can decline to fail. Drawn once per
     day, on the day's first arrival, so it cannot be re-rolled by re-syncing. */
  const config = await getConfig();
  const pct = config["expenses.odometerPhotoRandomPct"];
  if (pct > 0 && Math.random() * 100 < pct) {
    await db
      .update(mbosExpenseDays)
      .set({ odometerPhotoDemanded: true })
      .where(eq(mbosExpenseDays.id, item.entityId));
  }

  return { kind: "accepted", value: { serverId: item.entityId } };
}

const travelLegSchema = z.object({
  expenseDayId: z.string().nullish(),
  day: z.string().nullish(),
  modeKey: z.string().max(60),
  fromLabel: z.string().max(200).nullish(),
  toLabel: z.string().max(200).nullish(),
  fromLat: z.number().nullish(),
  fromLng: z.number().nullish(),
  toLat: z.number().nullish(),
  toLng: z.number().nullish(),
  startedAt: z.number().nullish(),
  endedAt: z.number().nullish(),
  purpose: z.string().max(60).nullish(),
  customerId: z.string().nullish(),
  visitId: z.string().nullish(),
  manualMetres: z.number().int().min(0).nullish(),
  manualReason: z.string().max(500).nullish(),
  odometerStartKm: kmSchema.nullish(),
  odometerEndKm: kmSchema.nullish(),
  odometerPhotoId: z.string().nullish(),
  /** The meter on arrival. See `mbosTravelLegs.odometerEndPhotoId`. */
  odometerEndPhotoId: z.string().nullish(),
  ticketAmountPaise: z.number().int().min(0).nullish(),
  ticketPhotoId: z.string().nullish(),
  ticketReference: z.string().max(100).nullish(),
  note: z.string().max(2000).nullish(),
  /** `day_log` | `visit`. See `mbosTravelLegs.origin`. */
  origin: z.enum(["day_log", "visit", "session"]).nullish(),
  /**
   * These kilometres are already counted by the session's own meter pair.
   *
   * Sent by the handset rather than derived here, because the decision is made
   * where the facts are: the phone knows which session was open when the leg
   * was opened, and re-deriving it server-side would mean reconstructing that
   * from timestamps and getting it wrong on the legs that straddle a lunch
   * break. The reason travels with it for the same reason it is a column — an
   * exclusion nobody can read off the record is unanswerable six weeks later.
   */
  claimExcluded: wireBoolean.nullish(),
  claimExcludedReason: z.string().nullish(),
});

/**
 * One movement.
 *
 * The mode is checked against `mbos_travel_modes` rather than trusted: a leg
 * naming a mode nobody has priced would be recorded, be worth nothing, and say
 * nothing about why — and the salesman would find out at month end. Refusing
 * it names the modes that exist, which is something he can act on.
 *
 * The distance is NOT worked out here. The trail arrives in batches and a leg
 * synced the minute it ended has fewer positions behind it than the same leg
 * has by evening, so scoring happens on submission, when the day is complete.
 */
async function handleTravelLeg(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = travelLegSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const [mode] = await db
    .select({ key: mbosTravelModes.key, requiresOdometer: mbosTravelModes.requiresOdometer })
    .from(mbosTravelModes)
    .where(and(eq(mbosTravelModes.key, p.modeKey), eq(mbosTravelModes.active, true)))
    .limit(1);
  if (!mode) {
    const available = await db
      .select({ label: mbosTravelModes.label })
      .from(mbosTravelModes)
      .where(eq(mbosTravelModes.active, true));
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `MahekOne has no travel mode called "${p.modeKey}". The ones it has are: ${available.map((m) => m.label).join(", ")}.`,
      ),
    };
  }

  /* A leg has to belong to a day, and the day is what makes the meals work —
     so one is opened rather than the leg being refused for the want of it. */
  let dayId = p.expenseDayId ?? null;
  if (!dayId && p.day) {
    dayId = await ensureDay(principal.user.id, p.day, principal.deviceId);
  }

  /* A customer named on a leg is checked the same way one named on an order
     is. A leg is how servicing cost is told from acquisition cost, so a leg
     pointing at somebody else's shop moves money between two figures the
     owner reads. */
  if (p.customerId) {
    const scoped = await scopedCustomer(principal, p.customerId);
    if (!scoped.ok) return { kind: "rejected", value: scoped.value };
  }

  /*
   * A VISIT LEG IS HELD TO THE STANDARD THE APP WAS PRESENT FOR.
   *
   * `mbos.travel.odometerModes` does not exist and should not: whether a mode
   * needs a meter read is already `mbos_travel_modes.requires_odometer`, a row
   * an admin edits, and a second answer in a settings file would be a second
   * answer. What this adds is that on a leg the handset opened AT THE MOMENT
   * OF TRAVELLING, the reading and its photograph are both required — the
   * camera screen refuses to open one without them, and this is that rule
   * surviving a build that forgot it or a payload somebody wrote by hand. A
   * mileage claim is money, and a check that lives only in an interface is not
   * a check.
   *
   * A `day_log` leg is deliberately untouched. It is typed from memory once
   * the journey is over; refusing it for want of a photograph nobody can now
   * take would mean refusing to record a journey that happened, which is the
   * rule the whole expense module is built on.
   */
  /*
   * A SESSION LEG IS HELD TO THE SAME STANDARD, and for the same reason.
   *
   * It is opened at the punch-in and closed at the punch-out, so the app is
   * present at both ends exactly as it is for a visit leg — and it now carries
   * the WHOLE of an own-vehicle day's distance rather than one ride of it, so
   * a session accepted without its readings loses far more than a visit leg
   * ever did. The visit legs on such a day arrive `claimExcluded`, priced by
   * nothing, and this pair is what they were excluded in favour of.
   */
  /*
   * TWO LEGS CARRY NO CLAIM, AND DEMANDING READINGS OF THEM REFUSED REAL WORK.
   *
   * A visit leg on an own-vehicle day arrives `claimExcluded` with no readings
   * at all, because the punch-in and the punch-out are what measure the day —
   * asking the meter at every shop is the thing sessions were built to stop.
   * The rule below still demanded a departure reading of it, so every journey
   * on a bike day was refused, and a visit that depended on one went with it.
   * Nothing is paid on such a leg, so there is nothing for a reading to prove.
   *
   * And a leg CLOSED AT ITS OWN READING measures nothing. The handset closes a
   * session nobody punched out of, and a trip called off, exactly that way —
   * no second photograph, because nobody is standing at the meter — and
   * refusing that close left the day open on the server for ever. A second
   * photograph of a distance of zero proves nothing a first one did not.
   */
  /*
   * AN UPDATE THAT DOES NOT MENTION THE EXCLUSION KEEPS IT.
   *
   * The handset opens a visit leg excluded — "counted in the meter readings",
   * or "on a bus day, claim fares in Expenses" — and then sends the arrival,
   * the binding to the visit and the abandon as updates that carry none of
   * those three columns. Upserting every column then reset them: a bus-day leg
   * became a claim line, and a bike-day leg was re-excluded with a reason
   * accusing him of a missing reading the design never asked for. Absent is
   * "unchanged", never "false".
   */
  const [priorLeg] = await db
    .select({
      claimExcluded: mbosTravelLegs.claimExcluded,
      claimExcludedReason: mbosTravelLegs.claimExcludedReason,
      manualReason: mbosTravelLegs.manualReason,
      endedAt: mbosTravelLegs.endedAt,
    })
    .from(mbosTravelLegs)
    .where(and(eq(mbosTravelLegs.id, item.entityId), eq(mbosTravelLegs.userId, principal.user.id)))
    .limit(1);
  /* A DEPARTURE THAT ARRIVES AFTER ITS OWN ARRIVAL CHANGES NOTHING. The phone
     sends the whole journey again when it closes, so the closed row already
     holds everything the departure said — and writing it now would blank the
     arrival and open the journey again. */
  if (priorLeg?.endedAt && p.endedAt == null) {
    return { kind: "accepted", value: { serverId: item.entityId } };
  }
  const wantExcluded = p.claimExcluded ?? priorLeg?.claimExcluded ?? false;
  const wantExcludedReason = p.claimExcludedReason ?? priorLeg?.claimExcludedReason ?? null;
  const excludedVisit = p.origin === "visit" && wantExcluded === true;
  const closedAtOwnReading =
    p.endedAt != null && p.odometerStartKm != null && p.odometerEndKm === p.odometerStartKm;

  /*
   * A MISSING OR IMPOSSIBLE READING UNPAYS THE LEG. IT NEVER REFUSES IT.
   *
   * These three checks used to be rejections, and a rejected leg took the
   * visit behind it down too: the handset blocks everything that depends on a
   * refused record, so a salesman on an older build checked in at a shop and
   * could never check out. Every handset in the field is some build behind the
   * server, an APK cannot be recalled, and the rules here moved twice in a
   * fortnight — so "the payload the old app sends is now invalid" is the
   * ordinary case, not an edge. On 26 Sep 2026 it was eight journeys from two
   * people in one afternoon, on 1.9.0 and 1.10.0.
   *
   * What the checks protect is MONEY, and money is protected just as well by
   * accepting the movement and leaving it out of the claim, with the reason on
   * the record for whoever reviews the day. The journey happened; the visit it
   * led to happened; only the kilometres are unevidenced. That is the rule
   * `engines/geo.ts` states for the whole field product — a reading is
   * evidence, never a gate.
   */
  let unevidenced: string | null = null;
  if ((p.origin === "visit" || p.origin === "session") && mode.requiresOdometer && !excludedVisit) {
    if (p.odometerStartKm == null || !p.odometerPhotoId) {
      unevidenced =
        p.origin === "session"
          ? "Not claimed: the punch-in carried no meter reading and photograph, so the day's distance has nothing to be measured from."
          : "Not claimed: this journey carried no meter reading and photograph at the start, so its distance cannot be checked.";
    } else if (p.endedAt != null && !closedAtOwnReading && (p.odometerEndKm == null || !p.odometerEndPhotoId)) {
      /* Only once it has ENDED. A leg still on the road has no arrival reading
         yet and that is its ordinary state, not a fault. */
      unevidenced =
        p.origin === "session"
          ? "Not claimed: the punch-out carried no meter reading and photograph, and that second reading is the whole of the day's distance."
          : "Not claimed: the arrival carried no meter reading and photograph, and that second reading is the whole of the distance.";
    } else if (p.odometerEndKm != null && p.odometerStartKm != null && p.odometerEndKm < p.odometerStartKm) {
      unevidenced = `Not claimed: the arrival reading of ${p.odometerEndKm} km is lower than the ${p.odometerStartKm} km it set off on, which is usually a digit dropped from the front.`;
    }
  }

  const values = {
    expenseDayId: dayId,
    modeKey: p.modeKey,
    fromLabel: p.fromLabel ?? null,
    toLabel: p.toLabel ?? null,
    fromLat: p.fromLat ?? null,
    fromLng: p.fromLng ?? null,
    toLat: p.toLat ?? null,
    toLng: p.toLng ?? null,
    startedAt: p.startedAt ? new Date(p.startedAt) : null,
    endedAt: p.endedAt ? new Date(p.endedAt) : null,
    purpose: p.purpose ?? null,
    customerId: p.customerId ?? null,
    visitId: p.visitId ?? null,
    manualMetres: p.manualMetres ?? null,
    manualReason: p.manualReason ?? priorLeg?.manualReason ?? null,
    odometerStartKm: p.odometerStartKm ?? null,
    odometerEndKm: p.odometerEndKm ?? null,
    odometerPhotoId: p.odometerPhotoId ?? null,
    odometerEndPhotoId: p.odometerEndPhotoId ?? null,
    ticketAmountPaise: p.ticketAmountPaise ?? null,
    ticketPhotoId: p.ticketPhotoId ?? null,
    ticketReference: p.ticketReference ?? null,
    note: p.note ?? null,
    origin: p.origin ?? "day_log",
    /* Movement, recorded, and not a second claim — see the column's own note.
       Defaulted false, so a handset one build behind goes on sending legs that
       are claimed exactly as they always were. */
    claimExcluded: unevidenced != null || wantExcluded,
    /* An exclusion the design made keeps the design's own reason; only a leg
       that was meant to be claimed is told its evidence is missing. */
    claimExcludedReason: wantExcluded ? (wantExcludedReason ?? unevidenced) : (unevidenced ?? wantExcludedReason),
    updatedAt: new Date(),
    updatedById: principal.user.id,
  };

  /*
   * ONE JOURNEY NEVER CLOSED MUST NOT REFUSE EVERY JOURNEY AFTER IT.
   *
   * The database allows one open journey and one open session per person. A
   * phone whose close never arrived left one open here in October, and every
   * departure for the next two months broke the index: 1,800 records from
   * five salesmen were held for the office over five old rows. He cannot be
   * on two journeys, so the later departure ends the earlier one, exactly as
   * the phone does (`closeAbandoned`): at its own reading and its own start,
   * so it measures nothing and claims nothing. Whichever of the two ARRIVES
   * first, it is the one that STARTED first that is closed. If the phone's
   * own close turns up later, it overwrites this.
   */
  await db.transaction(async (tx) => {
    let stored = values;
    if (values.endedAt == null) {
      const sameKind =
        values.origin === "session" ? eq(mbosTravelLegs.origin, "session") : ne(mbosTravelLegs.origin, "session");
      const others = and(eq(mbosTravelLegs.userId, principal.user.id), ne(mbosTravelLegs.id, item.entityId), sameKind);
      const startedIso = (values.startedAt ?? new Date(item.clientCreatedAt)).toISOString();
      const [later] = await tx
        .select({ id: mbosTravelLegs.id })
        .from(mbosTravelLegs)
        /* The same origin only: a journey typed into the day log is not him setting off again. */
        .where(and(others, eq(mbosTravelLegs.origin, values.origin), sql`${mbosTravelLegs.startedAt} > ${startedIso}::timestamptz`))
        .limit(1);
      if (later) {
        stored = {
          ...values,
          startedAt: new Date(startedIso),
          endedAt: new Date(startedIso),
          odometerEndKm: values.odometerStartKm,
          note: values.note ? `${values.note} · ${LEG_NEVER_CLOSED}` : LEG_NEVER_CLOSED,
        };
      } else {
        await tx
          .update(mbosTravelLegs)
          .set({
            endedAt: sql`coalesce(${mbosTravelLegs.startedAt}, ${mbosTravelLegs.serverCreatedAt})`,
            odometerEndKm: sql`${mbosTravelLegs.odometerStartKm}`,
            note: sql`concat_ws(' · ', ${mbosTravelLegs.note}, ${LEG_NEVER_CLOSED}::text)`,
            updatedAt: new Date(),
            updatedById: principal.user.id,
          })
          .where(and(others, isNull(mbosTravelLegs.endedAt)));
      }
    }
    await tx
      .insert(mbosTravelLegs)
      .values({
        id: item.entityId,
        userId: principal.user.id,
        clientCreatedAt: new Date(item.clientCreatedAt),
        createdById: principal.user.id,
        deviceId: principal.deviceId,
        ...stored,
      })
      .onConflictDoUpdate({ target: mbosTravelLegs.id, set: stored });
  });

  /* The meter and the ticket, filed under the leg they evidence — the camera
     may have closed before the leg reached the office. */
  for (const media of [p.odometerPhotoId, p.odometerEndPhotoId, p.ticketPhotoId]) {
    await bindMbosMedia(media, "mbos_travel_leg", item.entityId, principal.user.id);
  }

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/** Said on a journey the server closed because the next one had begun. */
const LEG_NEVER_CLOSED = "Closed by MahekOne: the next journey had begun and no arrival was saved.";

const submitSchema = z.object({
  day: z.string(),
  /** What the handset made the total. Compared, never trusted. */
  clientClaimedPaise: z.number().int().min(0).nullish(),
  note: z.string().max(2000).nullish(),
});

/**
 * An older phone pressing Send day.
 *
 * There is nothing to send any more: allowances are worked out as the day's
 * records arrive and every expense he logged is already with his manager. A
 * phone built before that still has the button, and refusing what it sends
 * would park the item in his outbox for ever, so it is ACCEPTED, and the day
 * is refreshed — which is all the button can usefully have meant. Nothing is
 * locked and nothing is routed.
 */
async function handleExpenseDaySubmit(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = submitSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  await refreshDayMoney(principal.user.id, parsed.data.day);
  return {
    kind: "accepted",
    value: { serverId: item.entityId, serverNumber: "With your manager" },
  };
}

/* -------------------------------------------------------------- attendance */

const attendanceSchema = z.object({
  day: z.string(),
  checkInAt: z.number().nullish(),
  checkOutAt: z.number().nullish(),
  checkInLat: z.number().nullish(),
  checkInLng: z.number().nullish(),
  checkInAccuracyM: z.number().nullish(),
  checkOutLat: z.number().nullish(),
  checkOutLng: z.number().nullish(),
  checkOutAccuracyM: z.number().nullish(),
  selfieId: z.string().nullish(),
  checkOutSelfieId: z.string().nullish(),
  /**
   * The day as the handset holds it, and the only place N selfies can live.
   *
   * Every check-in and every check-out is photographed, so a day with two
   * breaks carries six — and `selfieId`/`checkOutSelfieId` above can hold two.
   * Sent on every attendance write, create and update both, because the whole
   * list is the answer: a shorter one is how a session is corrected, and
   * merging here would make a correction impossible.
   *
   * Capped at a number no real day reaches. Twelve sessions is six breaks;
   * past that it is a handset in a loop, and an unbounded list from a client
   * is a column somebody can grow without limit.
   */
  sessions: z
    .preprocess(
      /*
       * A STRING IS AS VALID AS AN ARRAY HERE, and refusing one would refuse
       * check-ins.
       *
       * The handset holds `attendance_days.sessions` as TEXT — SQLite has no
       * array — and passes the parsed array into its payload. But the two are
       * one character apart at the call site, the field was never in this
       * schema before (so zod silently stripped whatever arrived, in any
       * shape), and an APK already in somebody's pocket cannot be recalled.
       * Accepting both is the same trade the wire contract makes everywhere
       * else: the server moves first, and a shape it can read costs nothing.
       *
       * A string that will not parse becomes `undefined` rather than an error,
       * so the day is still recorded. The sessions are the richest part of the
       * payload and the least urgent — losing them costs the office a break
       * time; refusing the row costs a salesman his attendance.
       */
      (v) => {
        if (typeof v !== "string") return v;
        try {
          return JSON.parse(v);
        } catch {
          return undefined;
        }
      },
      z
        .array(
          z.object({
            inAt: z.number(),
            outAt: z.number().nullish(),
            inSelfieId: z.string().nullish(),
            outSelfieId: z.string().nullish(),
            /* Closed by the phone, not by him: he had been home for the
               auto-close time (`closeDayAtHome`). Kept on the session so the
               office can say "closed at home" — see
               docs/agents/home-time-and-field-integrity.md. */
            autoClosed: wireBoolean.nullish(),
            /* "office": HRMS closed it (`closeFieldDay`); a reinstalled phone
               restores it and sends it back. */
            closedBy: z.enum(["home", "office"]).nullish().catch(undefined),
          }),
        )
        .max(12),
    )
    .nullish(),
  notes: z.string().max(1000).nullish(),
  /** Whether the check-in was inside the permitted radius, where one is set. */
  withinGeofence: wireBoolean.nullish(),
  geofenceDistanceM: z.number().nullish(),
  /** A correction asked for. The DECISION lives in `mbos_approvals`. */
  regularisationRequested: wireBoolean.nullish(),
  regularisationReason: z.string().max(1000).nullish(),
  /**
   * WHAT THE PHONE SAID ABOUT ITSELF AS THE DAY OPENED, and the office's only
   * answer to "why was he stopped, and did it help".
   *
   * `setupReady` is what the handset could actually check; `setupAcknowledgedAt`
   * is the man saying he did the steps nothing can check, which is a CLAIM and
   * is stored as one; `setupUnverified` is what was still outstanding when he
   * said it. All three are optional and all three stay optional — a handset
   * already in somebody's pocket sends none of them, and a schema that
   * demanded them would refuse the one write in this product that must never
   * be refused.
   *
   * The list is capped and each entry is short because it is a set of item
   * keys the setup screen names, not prose: an unbounded list from a client is
   * a column somebody can grow without limit.
   */
  setupReady: wireBoolean.nullish(),
  setupAcknowledgedAt: z.number().nullish(),
  setupUnverified: z.array(z.string().max(60)).max(20).nullish(),
  /**
   * Sent by the handset when a checked-out day is started again — a lunch
   * break, or a phone that swapped devices mid-afternoon. It carries no date
   * of its own to write anywhere; it is a signal to REOPEN the row, read only
   * below, next to the `checkOutAt` it exists to undo.
   */
  resumedAt: z.number().nullish(),
  /*
   * HOW A TOUR DAY ENDED, said at punch-out on a day inside an approved
   * outstation tour. All optional: an older build sends none of them, and a
   * key that is absent writes nothing (null, sent, clears it — he changed his
   * answer). See docs/agents/app-ids-and-journeys.md, OUTSTATION TOURS.
   */
  /* An answer this build does not know is no answer, never a refused day. */
  dayEnd: z.enum(["night_halt", "overnight", "home", "other"]).nullish().catch(undefined),
  nightHaltCity: z.string().trim().max(120).nullish(),
  nightHaltHotel: z.string().trim().max(160).nullish().catch(undefined),
  tourId: z.string().max(80).nullish(),
});

async function handleAttendance(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = attendanceSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  /* One row per person per day, and a second check-in reopens the same row
   * rather than becoming a second session — a lunch break is not two days. */
  const existing = await db
    .select({ id: mbosAttendanceDays.id, sessions: mbosAttendanceDays.sessions })
    .from(mbosAttendanceDays)
    .where(
      and(eq(mbosAttendanceDays.userId, principal.user.id), eq(mbosAttendanceDays.day, p.day)),
    )
    .limit(1);

  const rowId = existing[0]?.id ?? item.entityId;

  /*
   * The selfies are checked before they are STORED against the day.
   *
   * These columns are foreign keys onto `attachments`, and media syncs AFTER
   * its parent by design — the record goes up first so 840 KB of photograph
   * never delays it. So on the create the attachment row does not exist yet
   * and the key would be violated, which would reject the check-in over a file
   * that is on its way. The id is kept only where the row is already there,
   * and the handset re-sends the same payload as the media queue drains, so
   * the second pass fills it in. `sessions` carries the ids regardless, since
   * it is jsonb and holds what the handset reported whether or not the bytes
   * have landed — the mark is never lost to the ordering of an upload.
   */
  const known = await knownAttachments([
    p.selfieId,
    p.checkOutSelfieId,
    ...(p.sessions ?? []).flatMap((x) => [x.inSelfieId, x.outSelfieId]),
  ]);
  const selfieRef = (id: string | null | undefined) =>
    id && known.has(id) ? id : null;

  /* Normalised to the column's own shape: an open session is explicitly
     `outAt: null`, never a missing key. `undefined` in jsonb is how a row
     comes back with a field that reads as absent rather than as "still
     running", and `openSession` on the handset keys on exactly that. */
  /*
   * A REQUEST IS SOMETHING SOMEBODY ASKED FOR. The handset sends
   * `regularisationRequested: true` on every punch-in outside the radius,
   * reason or none — and with a company-wide base location that is every
   * field salesman who starts his day from home, each one filing a "request"
   * he never made and burying the real ones. It counts here only where a
   * reason came with it; the distance itself is still recorded in
   * `withinGeofence`, which is the fact.
   */
  const asksToRegularise = Boolean(p.regularisationRequested && p.regularisationReason?.trim());

  /* A stretch the office closed stays closed: the phone never hears of it, and
     its open copy would otherwise wipe the hours. Its own punch-out wins. */
  const officeClosed = new Map(
    (existing[0]?.sessions ?? []).filter((x) => x.closedBy === "office").map((x) => [x.inAt, x.outAt]),
  );
  const sessions = p.sessions?.map((x) => {
    const byOffice = x.outAt == null ? officeClosed.get(x.inAt) : undefined;
    return {
      inAt: x.inAt,
      outAt: byOffice ?? x.outAt ?? null,
      inSelfieId: x.inSelfieId ?? null,
      outSelfieId: x.outSelfieId ?? null,
      ...(x.autoClosed ? { autoClosed: true, closedBy: x.closedBy ?? ("home" as const) } : {}),
      ...(byOffice != null || x.closedBy === "office" ? { closedBy: "office" as const } : {}),
    };
  });
  /* Nothing left running after that, so a re-sent resume reopens nothing. */
  const staysClosed = Boolean(officeClosed.size && sessions?.every((x) => x.outAt != null));
  /* The tour this day belongs to — kept only when it is a tour of HIS that
     has reached us. It is a foreign key, and a tour created on the phone a
     minute ago may still be in the outbox behind this row; the handset re-sends
     the day, and a later pass fills it in. */
  let tourRef: string | null | undefined = undefined;
  if (p.tourId === null) tourRef = null;
  else if (p.tourId) {
    const [own] = await db
      .select({ id: mbosTours.id })
      .from(mbosTours)
      .where(and(eq(mbosTours.id, p.tourId), eq(mbosTours.userId, principal.user.id)))
      .limit(1);
    tourRef = own ? own.id : undefined;
  }
  const tourFields = {
    ...(p.dayEnd !== undefined ? { dayEnd: p.dayEnd } : {}),
    ...(p.nightHaltCity !== undefined
      ? { nightHaltCity: p.nightHaltCity?.trim() || null }
      : {}),
    ...(tourRef !== undefined ? { tourId: tourRef } : {}),
    ...(p.nightHaltHotel !== undefined ? { nightHaltHotel: p.nightHaltHotel?.trim() || null } : {}),
  };

  /* The last close was the phone's, at home, rather than his. */
  const closedForHim = Boolean(sessions?.length && sessions[sessions.length - 1].outAt != null && sessions[sessions.length - 1].autoClosed);

  await db
    .insert(mbosAttendanceDays)
    .values({
      id: rowId,
      userId: principal.user.id,
      day: p.day,
      checkInAt: p.checkInAt ? new Date(p.checkInAt) : null,
      checkInLat: p.checkInLat ?? null,
      checkInLng: p.checkInLng ?? null,
      checkInAccuracyM: round(p.checkInAccuracyM),
      checkInSelfieId: selfieRef(p.selfieId),
      checkOutAt: p.checkOutAt ? new Date(p.checkOutAt) : null,
      checkOutLat: p.checkOutLat ?? null,
      checkOutLng: p.checkOutLng ?? null,
      checkOutAccuracyM: round(p.checkOutAccuracyM),
      checkOutSelfieId: selfieRef(p.checkOutSelfieId),
      sessions: sessions ?? [],
      withinGeofence: p.withinGeofence ?? null,
      geofenceDistanceM: round(p.geofenceDistanceM),
      regularisationRequested: asksToRegularise,
      regularisationReason: p.regularisationReason ?? null,
      setupReady: p.setupReady ?? null,
      setupAcknowledgedAt: p.setupAcknowledgedAt ? new Date(p.setupAcknowledgedAt) : null,
      setupUnverified: p.setupUnverified ?? null,
      ...tourFields,
      clientCreatedAt: new Date(item.clientCreatedAt),
      createdById: principal.user.id,
      updatedById: principal.user.id,
      deviceId: principal.deviceId,
    })
    .onConflictDoUpdate({
      target: [mbosAttendanceDays.userId, mbosAttendanceDays.day],
      // Only the check-out is written on a second arrival. A later sync must
      // not move the check-in: the mark is the moment the day started, and
      // `workedSeconds` and `status` are derived caches a job rebuilds from
      // the two marks rather than values this may type.
      set: {
        /* A real checkout wins if both arrive together, which they never do
         * in practice — `resumedAt` only reopens a row when this sync carries
         * no checkout of its own. Without this branch, `checkOutAt` from the
         * PREVIOUS checkout stayed on the row forever: the client had already
         * cleared it locally and resumed GPS collection, but nothing told the
         * server, so the Live map's "who's out" filter (`checkInAt &&
         * !checkOutAt`) kept excluding him and `/api/mbos/positions` kept
         * discarding every fix he sent with `tracking: "not-checked-in"` —
         * both silent, because the sync call itself still answered
         * "accepted". */
        /* AND A CHECK-IN LATER THAN THE RECORDED CHECK-OUT IS A NEW SESSION,
         * which is what the third branch says.
         *
         * `resumedAt` reaches us only from the handset's RESUME path, and it
         * can only take that path while it still holds today's row locally. A
         * phone that reinstalled, signed out, or otherwise lost its local
         * database finds no row for today, takes the CREATE path instead, and
         * sends a fresh id carrying `checkInAt` and neither `checkOutAt` nor
         * `resumedAt`. That arrived here as "no branch matched", so the
         * morning's `check_out_at` stayed on the row — the person checked in
         * on their phone and checked out on every screen, missing from the
         * Live map's `checkInAt && !checkOutAt` filter, with
         * `/api/mbos/positions` refusing every fix they sent because the day
         * it could see was closed. Silent again: the sync answered "accepted".
         *
         * Losing the local database is the ordinary consequence of installing
         * a new build, so this would have met every salesman on the next
         * release — and did, on the first phone to take one.
         *
         * It is COMPARED against the stored check-out rather than believed
         * outright, because a re-sent create must stay idempotent: the
         * morning's own check-in arriving twice is EARLIER than the check-out
         * it later produced, and reopening the day on that would silently undo
         * a real check-out. Only a check-in after the close is a new session.
         *
         * Unqualified `check_out_at` inside DO UPDATE SET is the EXISTING
         * row's value — `excluded` would be the proposed one — so this is the
         * one place a bare column is what is wanted, the opposite of the
         * correlated-subquery trap in AGENTS.md. `.toISOString()` because
         * binding a JS Date into a raw fragment throws inside the driver on
         * Node 25, which is its own rule over there. */
        ...(p.checkOutAt
          ? { checkOutAt: new Date(p.checkOutAt) }
          : p.resumedAt != null && !staysClosed
            ? { checkOutAt: null }
            : p.checkInAt != null
              ? {
                  checkOutAt: sql`case when ${mbosAttendanceDays.checkOutAt} < ${new Date(p.checkInAt).toISOString()}::timestamptz then null else ${mbosAttendanceDays.checkOutAt} end`,
                }
              : {}),
        ...(p.checkOutLat != null ? { checkOutLat: p.checkOutLat } : {}),
        ...(p.checkOutLng != null ? { checkOutLng: p.checkOutLng } : {}),
        ...(p.checkOutAccuracyM != null
          ? { checkOutAccuracyM: round(p.checkOutAccuracyM) }
          : {}),
        /*
         * The photographs, and the sessions they hang off.
         *
         * Written on every arrival rather than only the first, unlike the
         * check-in mark above — a day GROWS: the afternoon session and its two
         * selfies are new facts about a row that already exists, and the whole
         * list is what the handset sends. Each id is only stored once its
         * attachment has actually landed (see `selfieRef`), so a re-send after
         * the media queue drains is what fills the two key columns in; the
         * jsonb list holds the ids from the first pass either way.
         */
        ...(sessions ? { sessions, autoCheckedOut: closedForHim } : {}),
        ...(selfieRef(p.selfieId) ? { checkInSelfieId: selfieRef(p.selfieId) } : {}),
        ...(selfieRef(p.checkOutSelfieId)
          ? { checkOutSelfieId: selfieRef(p.checkOutSelfieId) }
          : {}),
        /* A correction asked for after the fact — the reason for a check-in
         * outside the radius, or a day somebody wants changed. It arrives as
         * its own write because the day starts when the button is pressed:
         * asking why first, and losing the check-in if nobody answers, is the
         * block this whole module exists to avoid. */
        ...(p.regularisationRequested === false
          ? { regularisationRequested: false }
          : asksToRegularise
            ? { regularisationRequested: true }
            : {}),
        ...(p.regularisationReason != null
          ? { regularisationReason: p.regularisationReason }
          : {}),
        /*
         * THE LATEST READING WINS, and an absent one writes nothing.
         *
         * A day is opened more than once — he breaks for lunch and comes back
         * — and the afternoon's check-in is its own reading of the phone: a
         * handset whose battery manager was switched back on at midday stopped
         * being able to record at midday, and the row should say so. What must
         * never happen is the opposite, a re-sent payload from an older build
         * or a retried create writing null over a claim somebody made; hence
         * the same `!= null` guard every field above it uses rather than a
         * plain assignment.
         */
        ...(p.setupReady != null ? { setupReady: p.setupReady } : {}),
        ...(p.setupAcknowledgedAt != null
          ? { setupAcknowledgedAt: new Date(p.setupAcknowledgedAt) }
          : {}),
        ...(p.setupUnverified != null ? { setupUnverified: p.setupUnverified } : {}),
        ...tourFields,
        updatedAt: new Date(),
        updatedById: principal.user.id,
      },
    });

  /* Every selfie the day names, filed under the day. A punch-in photograph is
     taken before the day row exists, so it goes up naming `pending`; this is
     what makes it something a manager — or the salesman — can open. */
  for (const media of new Set([
    p.selfieId,
    p.checkOutSelfieId,
    ...(p.sessions ?? []).flatMap((x) => [x.inSelfieId, x.outSelfieId]),
  ])) {
    await bindMbosMedia(media, "mbos_attendance", rowId, principal.user.id);
  }

  return { kind: "accepted", value: { serverId: rowId } };
}

/**
 * Which of these attachment ids actually exist yet.
 *
 * Media syncs after its parent — that is the whole point of it being a
 * separate queue — so an attendance row routinely names a photograph whose
 * bytes are still on the phone. A foreign key does not care about the reason:
 * it would refuse the check-in, which is the one write in this app that must
 * not be refused over a file.
 */
async function knownAttachments(
  ids: (string | null | undefined)[],
): Promise<Set<string>> {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))];
  if (!wanted.length) return new Set();
  const rows = await db
    .select({ id: attachments.id })
    .from(attachments)
    .where(inArray(attachments.id, wanted));
  return new Set(rows.map((r) => r.id));
}

/** GPS accuracy arrives fractional; the columns it lands in are integers. */
function round(value: number | null | undefined): number | null {
  return value == null ? null : Math.round(value);
}


/* ----------------------------------------------------------------- home pin */

/**
 * "I AM AT HOME — SAVE THIS", from the handset: a PROPOSAL, never a pin.
 *
 * A working day runs from leaving home to getting back to it, so where home is
 * decides hours. The handset may only propose; a manager approves on the Home
 * pins screen, and until then the previous approved pin (or none) stands. A
 * second proposal withdraws the first rather than queueing behind it — the
 * newest standing-at-home reading is the one worth a manager's look.
 *
 * Refused outright, with words, where the reading is too wide to stand behind:
 * a pin dropped two hundred metres out would make every morning at home read
 * as leaving. That costs the salesman a step outside and a second press, and
 * nothing else — no day hangs off it.
 */
const homePinSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(100_000),
  landmark: z.string().max(200).nullish(),
});

async function handleHomePin(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = homePinSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const limit = (await getConfig())["mbos.location.gpsAccuracyThresholdM"];
  if (p.accuracyM > limit) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `The phone could only place you within ${Math.round(p.accuracyM)} m. Stand near a window or step outside and save again. It needs to be within ${limit} m.`,
      ),
    };
  }

  /* Idempotent: the same proposal arriving twice is one proposal. */
  const [already] = await db
    .select({ id: mbosHomePins.id })
    .from(mbosHomePins)
    .where(eq(mbosHomePins.id, item.entityId))
    .limit(1);
  if (already) return { kind: "accepted", value: { serverId: already.id } };

  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(mbosHomePins)
      .set({ status: "withdrawn", decidedAt: now, decidedById: principal.user.id, updatedAt: now })
      .where(and(eq(mbosHomePins.userId, principal.user.id), eq(mbosHomePins.status, "pending")));
    await tx.insert(mbosHomePins).values({
      id: item.entityId,
      userId: principal.user.id,
      lat: p.lat,
      lng: p.lng,
      accuracyM: Math.round(p.accuracyM),
      landmark: p.landmark?.trim() || null,
      source: "handset",
      status: "pending",
      proposedAt: now,
      proposedById: principal.user.id,
      clientCreatedAt: new Date(item.clientCreatedAt),
      deviceId: principal.deviceId,
    });
  });

  await notifyManagers(
    "field.home_pin.saved",
    "manager",
    principal.user.id,
    `${principal.user.name} saved a home pin`,
    "Approve it on Home pins before his home time can be measured.",
    "/sales/attendance/home-pins",
  );

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* -------------------------------------------------------------------- leave */

/**
 * The four leave types the schema knows, keyed by every spelling a handset
 * might send one under.
 *
 * The kind arrives as the WORD the salesman saw on the button — "Casual",
 * "Loss of pay" — because the list on that screen is drawn from his own
 * balances rather than from an enum. Normalising here rather than demanding
 * the enum spelling is what lets the balance channel keep sending readable
 * names; an unrecognised one is refused by name rather than filed as
 * something adjacent, because "we recorded your sick leave as casual" is a
 * conversation about somebody's pay.
 */
function leaveTypeOf(kind: string): LeaveType | null {
  const key = kind.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const direct = LEAVE_TYPES.find((t) => t === key);
  if (direct) return direct;
  /* "Casual leave", "Sick Leave", "LOP" — the words around the word. */
  if (key.includes("casual")) return "casual";
  if (key.includes("sick")) return "sick";
  if (key.includes("earned") || key.includes("privilege")) return "earned";
  if (key.includes("loss_of_pay") || key === "lop" || key.includes("unpaid")) {
    return "loss_of_pay";
  }
  return null;
}

const leaveSchema = z.object({
  kind: z.string().min(1).max(60),
  fromDate: z.string(),
  toDate: z.string(),
  /** "Morning" or "Afternoon" on a single day; absent on a whole one. */
  halfDay: z.string().nullish(),
  reason: z.string().max(2000).nullish(),
});

/** Whole calendar days between two ISO dates, both ends counted. */
function inclusiveDays(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.floor((b - a) / 86_400_000) + 1;
}

/**
 * The working week and the holidays it excludes, for the span being asked for.
 *
 * Only the holidays inside the request are fetched. The table is small, but the
 * query is per leave request and a `select *` here would grow with the years
 * rather than with the request.
 *
 * Only HIS holidays count — company-wide ones, and the state, district, city,
 * area or named ones that reach him (`holidayAppliesSql`). A day off in a
 * state he does not work is a working day for him, and leave across it costs
 * a day.
 */
async function leaveCalendarFor(from: string, to: string, userId: string): Promise<LeaveCalendar> {
  const config = await getConfig();
  /* HIS holidays: a state holiday in Odisha is not a day a man in Nagpur was
     going to be off, so it must not make his leave cheaper. */
  const rows = await db.execute<{ onDate: string }>(
    sql`select h.on_date::text as "onDate" from mbos_holidays h
         where h.on_date between ${from}::date and ${to}::date
           and ${holidayAppliesSql("h", sql`${userId}`)}`,
  );
  return {
    workingDays: config["workingDay.workingDays"],
    holidays: new Set(rows.map((r) => r.onDate)),
  };
}

/**
 * §2.11 — a leave request, and its withdrawal.
 *
 * `days` is RECOMPUTED here rather than taken from the payload, like every
 * other derived figure in this file: it is what a balance is debited by, and a
 * number the handset can set is a number somebody can set. A half day is a
 * single day with `halfDay` true rather than a `days` of 0.5, because the
 * column is an integer and half of one day is a fact about the day, not a
 * different quantity of them.
 *
 * The overlap check is here as well as on the handset. It is one of the two
 * outright refusals in MBOS, and the reason is that the alternative is not a
 * doubtful record — it is a second request approved by somebody who could not
 * see the first, and a balance debited twice for one absence.
 */
async function handleLeave(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  /* A withdrawal is a partial payload naming only the new state. It is not a
   * cancellation by the office — the person asking is the person who asked —
   * so it needs no approval and simply marks the row. */
  if (item.op === "update") {
    const state = typeof item.payload.state === "string" ? item.payload.state : "";
    if (state.toLowerCase() !== "withdrawn") {
      return {
        kind: "rejected",
        value: reject(
          "validation",
          "The only change a handset may make to a leave request is to withdraw it. Anything else is the approver's.",
        ),
      };
    }

    const [existing] = await db
      .select({ id: mbosLeaveRequests.id, cancelledAt: mbosLeaveRequests.cancelledAt })
      .from(mbosLeaveRequests)
      .where(
        and(
          eq(mbosLeaveRequests.id, item.entityId),
          eq(mbosLeaveRequests.userId, principal.user.id),
        ),
      )
      .limit(1);

    if (!existing) {
      return {
        kind: "retry",
        message:
          "That leave request has not reached the office yet, so there is nothing to withdraw. It will be tried again once it has.",
      };
    }

    /* Withdrawing twice is the same withdrawal — the first date stands, or a
     * retried request would move the moment it was cancelled. */
    if (!existing.cancelledAt) {
      await db
        .update(mbosLeaveRequests)
        .set({
          cancelledAt: new Date(),
          cancelReason: typeof item.payload.cancelReason === "string"
            ? item.payload.cancelReason
            : null,
          updatedAt: new Date(),
          updatedById: principal.user.id,
        })
        .where(eq(mbosLeaveRequests.id, item.entityId));

      await notifyManagers(
        "field.leave.withdrawn",
        "manager",
        principal.user.id,
        "A leave request was withdrawn",
        `${principal.user.name} withdrew the leave they had asked for. Nothing needs deciding.`,
      );
    }

    return { kind: "accepted", value: { serverId: item.entityId } };
  }

  const parsed = leaveSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const leaveType = leaveTypeOf(p.kind);
  if (!leaveType) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `"${p.kind}" is not a kind of leave MahekOne records. Ask your manager which of casual, sick, earned or loss of pay this should be, and apply again.`,
      ),
    };
  }

  const from = p.fromDate;
  const to = p.toDate || p.fromDate;
  if (to < from) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        "That request ends before it starts. Check the dates and apply again.",
      ),
    };
  }

  const spanned = inclusiveDays(from, to);
  if (spanned < 1) {
    return {
      kind: "rejected",
      value: reject("validation", "Those are not two dates this can count days between."),
    };
  }
  if (spanned > MAX_LEAVE_SPAN_DAYS) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `That request covers ${spanned} days. Leave is applied for a stretch at a time — if this is right, it is a conversation with your manager rather than a form.`,
      ),
    };
  }

  /* A day nobody works is not a day of leave.
   *
   * This counted plain calendar days until now, so a Friday-to-Monday request
   * spent four days of somebody's balance to be absent for two — and the
   * column's own comment has said "derived from the dates and the working
   * calendar" since the table was written. See `engines/leave.ts`. */
  const days = leaveWorkingDays(from, to, await leaveCalendarFor(from, to, principal.user.id));
  if (days < 1) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        from === to
          ? "That day is a holiday or a day the company does not work, so there is no leave to take. Nothing was saved."
          : "Every day in that range is a holiday or a non-working day, so there is no leave to take. Nothing was saved.",
      ),
    };
  }

  /* A half only means anything on a single day: the middle days of a range are
   * whole days whatever the marker says, which is the same reading the pure
   * engine on the handset takes. */
  const halfDay = Boolean(p.halfDay) && from === to;

  /* Pending AND approved, because two requests for the same week sit in the
   * same inbox and get decided separately by somebody reading them one at a
   * time. A withdrawn one is not in anybody's way. */
  const clashes = await db
    .select({
      id: mbosLeaveRequests.id,
      fromDate: mbosLeaveRequests.fromDate,
      toDate: mbosLeaveRequests.toDate,
    })
    .from(mbosLeaveRequests)
    .where(
      and(
        eq(mbosLeaveRequests.userId, principal.user.id),
        sql`${mbosLeaveRequests.cancelledAt} is null`,
        sql`${mbosLeaveRequests.id} <> ${item.entityId}`,
        sql`${mbosLeaveRequests.fromDate} <= ${to}`,
        sql`${mbosLeaveRequests.toDate} >= ${from}`,
      ),
    )
    .limit(1);

  if (clashes.length) {
    const clash = clashes[0];
    return {
      kind: "rejected",
      value: reject(
        "duplicate",
        `You have already asked for leave covering ${clash.fromDate} to ${clash.toDate}. Withdraw that one first if this is meant to replace it.`,
      ),
    };
  }

  await db
    .insert(mbosLeaveRequests)
    .values({
      id: item.entityId,
      userId: principal.user.id,
      leaveType,
      fromDate: from,
      toDate: to,
      halfDay,
      days,
      reason: p.reason ?? null,
      clientCreatedAt: new Date(item.clientCreatedAt),
      createdById: principal.user.id,
      updatedById: principal.user.id,
      deviceId: principal.deviceId,
    })
    .onConflictDoNothing({ target: mbosLeaveRequests.id });

  const span = from === to
    ? `${from}${halfDay ? " (half day)" : ""}`
    : `${from} to ${to}, ${days} days`;
  await notifyManagers(
    "field.leave.requested",
    "manager",
    principal.user.id,
    "Leave requested",
    `${principal.user.name} has asked for ${leaveType.replace(/_/g, " ")} leave — ${span}.${
      p.reason ? ` ${p.reason}` : ""
    }`,
    "/sales/leave",
  );

  return { kind: "accepted", value: { serverId: item.entityId } };
}

const tourSchema = z.object({
  startDate: z.string(),
  endDate: z.string(),
  cities: z.array(z.string().max(120)).max(20).default([]),
  purpose: z.string().max(500).nullish(),
  estimatedCostPaise: z.number().int().nonnegative().nullish(),
  notes: z.string().max(2000).nullish(),
  /* Outstation mode (0407). Both optional: an older build sends neither. */
  nights: z
    .preprocess(
      /* A handset column is TEXT; it may arrive as the JSON string. */
      (v) => {
        if (typeof v !== "string") return v;
        try {
          return JSON.parse(v);
        } catch {
          return undefined;
        }
      },
      z
        .array(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), city: z.string().trim().min(1).max(120) }))
        .max(60),
    )
    .nullish()
    /* Nights the server cannot read cost the nights, never the tour. */
    .catch(undefined),
  travelMode: z.string().max(60).nullish(),
  /* Started from the phone without a request. Meals wait for approval. */
  startedAt: z.number().int().positive().nullish().catch(undefined),
});

/* Old builds send `endedOn` alone. A build with Start/End tour sends instants. */
const tourUpdateSchema = z.object({
  endedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  startedAt: z.number().int().positive().nullish().catch(undefined),
  endedAt: z.number().int().positive().nullish().catch(undefined),
  /* The phone ended it because it saw him back home. */
  endedByApp: z.union([z.boolean(), z.number()]).nullish(),
  /* "I cannot go", with why. */
  declinedReason: z.string().trim().min(1).max(500).nullish(),
});

/**
 * Working away from the usual beat for several days.
 *
 * `mbosTours` existed with zero code ever writing to it — a real approval
 * type in the enum with no way to create the thing it approves. This is that
 * door, mirroring `handleLeave`'s shape exactly: the subject record is
 * written here, pending; the separate `approval` sync item the handset also
 * sends is what actually asks the office to decide it.
 */
async function handleTour(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  if (item.op === "update") return handleTourUpdate(principal, item);
  const parsed = tourSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  if (p.endDate < p.startDate) {
    return {
      kind: "rejected",
      value: reject("validation", "That tour ends before it starts. Check the dates and ask again."),
    };
  }

  await db
    .insert(mbosTours)
    .values({
      id: item.entityId,
      userId: principal.user.id,
      startDate: p.startDate,
      endDate: p.endDate,
      cities: p.cities,
      purpose: p.purpose ?? null,
      estimatedCostPaise: p.estimatedCostPaise ?? null,
      notes: p.notes ?? null,
      nights: (p.nights ?? []).filter((n) => n.date >= p.startDate && n.date <= p.endDate),
      travelMode: p.travelMode?.trim() || null,
      startedAt: p.startedAt && p.startedAt <= Date.now() + CLOCK_SLACK_MS ? new Date(p.startedAt) : null,
      clientCreatedAt: new Date(item.clientCreatedAt),
      createdById: principal.user.id,
      updatedById: principal.user.id,
      deviceId: principal.deviceId,
    })
    .onConflictDoNothing({ target: mbosTours.id });

  await notifyManagers(
    "field.tour.requested",
    "manager",
    principal.user.id,
    "A tour was requested",
    `${principal.user.name} has asked to work ${p.cities.length ? p.cities.join(", ") : "away from the usual beat"} from ${p.startDate} to ${p.endDate}.${p.purpose ? ` ${p.purpose}` : ""}`,
  );

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/**
 * "BACK HOME, TOUR OVER" — the last day he was actually away, when he came
 * home before the tour's end date. Only his own tour, and idempotent: the same
 * date twice is one answer, and a later answer replaces an earlier one (he
 * pressed it on the wrong day). From the day after `endedOn` the tour no
 * longer covers him — the long day and the away-is-expected rule end with it.
 */
async function handleTourUpdate(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = tourUpdateSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;
  if (!p.endedOn && !p.startedAt && !p.endedAt && !p.declinedReason) {
    return { kind: "rejected", value: reject("validation", "Nothing to change on that tour.") };
  }

  const [tour] = await db
    .select({
      id: mbosTours.id,
      userId: mbosTours.userId,
      startDate: mbosTours.startDate,
      endDate: mbosTours.endDate,
      endedOn: mbosTours.endedOn,
      startedAt: mbosTours.startedAt,
      endedAt: mbosTours.endedAt,
      timesSetById: mbosTours.timesSetById,
      cities: mbosTours.cities,
      cancelledAt: mbosTours.cancelledAt,
      proposedById: mbosTours.proposedById,
    })
    .from(mbosTours)
    .where(eq(mbosTours.id, item.entityId))
    .limit(1);
  if (!tour) {
    return { kind: "retry", message: "That tour has not reached the office yet. This will be sent once it has." };
  }
  if (tour.userId !== principal.user.id) {
    return { kind: "rejected", value: reject("not_permitted", "That tour is not yours to change.") };
  }
  /* THE CANCEL WINS. A phone that was offline still sends its Start or End,
     and answering it as a fault would only leave it retrying. */
  if (tour.cancelledAt) return { kind: "accepted", value: { serverId: tour.id } };

  if (p.declinedReason) {
    if (tour.startedAt) {
      return { kind: "rejected", value: reject("validation", "That tour has already started. Ask HR to cancel it.") };
    }
    await declineTour(tour.id, principal.user.id, p.declinedReason);
    if (tour.proposedById) {
      const title = "A tour was declined";
      const body = `${principal.user.name} declined the tour from ${tour.startDate} to ${tour.endDate}: ${p.declinedReason}`;
      const where = { href: "/hrms/tours", mbosHref: null };
      await notifyEvent("sales.tour.declined", {
        message: { title, body, ...where },
        to: { scheduler: { userId: tour.proposedById, title, body, ...where } } as never,
        actorId: principal.user.id,
      }).catch(() => {});
    }
    return { kind: "accepted", value: { serverId: tour.id } };
  }

  if (p.endedOn && p.endedOn < tour.startDate) {
    return {
      kind: "rejected",
      value: reject("validation", "A tour cannot end before the day it started."),
    };
  }

  /* TIMES A MANAGER WROTE STAND. A phone catching up late does not undo them. */
  const decided = tour.timesSetById != null;
  const latest = Date.now() + CLOCK_SLACK_MS;
  const startedAt =
    !decided && !tour.startedAt && p.startedAt && p.startedAt <= latest ? new Date(p.startedAt) : null;
  const from = startedAt ?? tour.startedAt;
  const endedAt =
    !decided && from && p.endedAt && p.endedAt <= latest && p.endedAt > from.getTime()
      ? new Date(p.endedAt)
      : null;
  /* Past the planned end is the planned end: the tour never covered it. */
  const day = endedAt ? calendarDate(endedAt) : (p.endedOn ?? null);
  const last = day ? [day, tour.endDate].sort()[0]! : null;
  const newEndedOn = last && last >= tour.startDate && last !== tour.endedOn ? last : null;
  if (!startedAt && !endedAt && !newEndedOn) return { kind: "accepted", value: { serverId: tour.id } };

  await db
    .update(mbosTours)
    .set({
      ...(startedAt ? { startedAt } : {}),
      ...(endedAt ? { endedAt } : {}),
      ...(newEndedOn ? { endedOn: newEndedOn } : {}),
      updatedAt: new Date(),
      updatedById: principal.user.id,
    })
    .where(eq(mbosTours.id, tour.id));

  /* Priced now, so his phone shows the meals today and not after tonight's job.
     Never fails the sync: the nightly pass reaches the same dates. */
  const floor = await tourMealsFrom();
  if (floor && from) {
    const dates = tripDates(from, endedAt ?? tour.endedAt, tour.endDate, floor, calendarDate(new Date()));
    await refreshTripDays(dates.map((d) => ({ userId: tour.userId, day: d })));
  }

  const where = tour.cities.length ? tour.cities.join(" → ") : "his tour";
  if (startedAt) {
    await notifyManagers(
      "field.tour.started",
      "manager",
      principal.user.id,
      "A tour has started",
      `${principal.user.name} has started the tour to ${where}.`,
      "/sales/journeys",
    );
  }
  if (endedAt || newEndedOn) {
    await notifyManagers(
      "field.tour.ended",
      "manager",
      principal.user.id,
      "Back home from a tour",
      `${principal.user.name} is back home from ${where}. The tour ended on ${last ?? tour.endedOn}` +
        (last && last < tour.endDate ? `, before the planned ${tour.endDate}.` : ".") +
        (p.endedByApp ? " The app ended it on seeing him at home, so please check the time." : ""),
      "/sales/journeys",
    );
  }

  return { kind: "accepted", value: { serverId: tour.id } };
}

/* A handset clock a few minutes ahead is still telling the truth. */
const CLOCK_SLACK_MS = 15 * 60_000;

const territoryRequestSchema = z.object({
  kind: z.enum(["accept", "change"]),
  currentPlaces: z.array(z.string().max(200)).max(200).default([]),
  requestedPlaces: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
  reason: z.string().max(2000).nullish(),
  signature: z.string().max(20000),
});

/**
 * A salesman's answer to where he has been allocated — accepted as it stands,
 * or a request for different cities.
 *
 * A change request carries no decision: the handset raises an approval of type
 * `territory` beside it, and the office answers on the Approvals queue. A
 * change with no cities named, or no reason, is refused here as well as on the
 * screen, because a manager cannot act on "somewhere else".
 */
async function handleTerritoryRequest(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = territoryRequestSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  if (p.kind === "change") {
    if (!p.requestedPlaces.length) {
      return {
        kind: "rejected",
        value: reject("validation", "Name at least one city or area you would rather work."),
      };
    }
    if (!p.reason?.trim()) {
      return {
        kind: "rejected",
        value: reject("validation", "Say why — your manager decides on the reason as much as the cities."),
      };
    }
  }

  await db
    .insert(mbosTerritoryRequests)
    .values({
      id: item.entityId,
      userId: principal.user.id,
      kind: p.kind,
      currentPlaces: p.currentPlaces,
      requestedPlaces: p.kind === "change" ? p.requestedPlaces : [],
      reason: p.reason?.trim() || null,
      signature: p.signature,
      clientCreatedAt: new Date(item.clientCreatedAt),
      createdById: principal.user.id,
      updatedById: principal.user.id,
      deviceId: principal.deviceId,
    })
    .onConflictDoNothing({ target: mbosTerritoryRequests.id });

  if (p.kind === "change") {
    await notifyManagers(
      "field.territory.change_requested",
      "manager",
      principal.user.id,
      "Asked for different cities",
      `${principal.user.name} has asked to work ${p.requestedPlaces.join(", ")}` +
        (p.currentPlaces.length ? ` instead of ${p.currentPlaces.join(", ")}` : "") +
        `. ${p.reason?.trim() ?? ""} It is waiting on the Approvals queue.`,
      "/sales/approvals",
    );
  }

  return { kind: "accepted", value: { serverId: item.entityId } };
}

const competitorSchema = z.object({
  customerId: z.string().min(1),
  visitId: z.string().nullish(),
  competitorName: z.string().min(1).max(200),
  productName: z.string().max(200).nullish(),
  /** Paise. The handset's own column is `ratePaise`; the server's is `pricePaise`. */
  ratePaise: z.number().int().nonnegative().nullish(),
  /**
   * The sentence beside the figure, and the handset has always sent one.
   *
   * It had no field here and no column there, so every note a salesman typed
   * about a competitor's rate was stripped by this very object on the way in —
   * silently, because that is the only way a `z.object` drops anything. Worse
   * than silent: the handset DISPLAYS it back to him, so he saw his own words
   * on his own phone and had every reason to believe the office had them too.
   */
  rateNote: z.string().max(1000).nullish(),
  /**
   * THEIR CREDIT TERMS IN WORDS, and this is the deliberate answer to a type
   * mismatch rather than a second field beside `creditDays`.
   *
   * The handset sends `comp.credit.trim()` — free text — and this schema
   * declared `creditDays: z.number()`. A string where a number is declared is
   * dropped exactly as an undeclared field is, so the competitor's terms went
   * nowhere at all, and an APK cannot be recalled: whatever the eventual shape,
   * the server has to accept what is arriving from the phones in the field
   * TODAY. It is also the better shape. `lead_credit_days_wanted` is an
   * integer because that figure is one WE have to act on — "can we carry this
   * account for 60 days" wants a number — and this is hearsay about somebody
   * else's arrangement, where the answer worth having is the one an integer
   * destroys: "90 on paper, 120 in practice" becomes 90, and 90 is the half
   * the shopkeeper was warning us about. Free text for the same reason
   * `lead_requirement` is.
   *
   * `creditDays` is kept and stays countable for an office door that may one
   * day type one, and nothing reads a number out of these words.
   */
  creditTerms: z.string().max(1000).nullish(),
  creditDays: z.number().int().nonnegative().nullish(),
  delivery: z.string().max(1000).nullish(),
  strengths: z.string().max(1000).nullish(),
  weaknesses: z.string().max(1000).nullish(),
  recordedOn: z.string().nullish(),
  /**
   * WHEN IT WAS HEARD, as the handset spells it: epoch milliseconds under the
   * name `capturedAt`, which no schema here had and which is the whole reason
   * `recorded_on` was null on every field-captured competitor record. The
   * office's own word for the same fact is `recordedOn`, a date string, and
   * the handset has never sent that name — so this is a RENAME rather than a
   * missing column, and it is answered here rather than in an APK for the
   * usual reason: the server can move and a phone in somebody's pocket cannot.
   *
   * It becomes a date through `calendarDate`, which names `Asia/Kolkata`.
   * `new Date(ms).toISOString().slice(0, 10)` answers in UTC, so a competitor
   * heard about at 2am would be filed on the previous day — the same rule the
   * bare `::date` cast and the bare `toISOString()` slice are both grep-tested
   * for, arriving here on the wire in a third shape.
   */
  capturedAt: z.number().int().positive().nullish(),
});

/**
 * What was heard about somebody else's price at a shop.
 *
 * `mbos_competitor_records` had a table, a read query the customer record's
 * Competitors tab already rendered, and no way for a "+ Add what you heard"
 * button anywhere to actually write one — the button toasted and nothing
 * happened. This is that door.
 *
 * Column names differ from the handset's own local table on purpose rather
 * than by drift: `ratePaise`/`delivery` there, `pricePaise`/`deliveryNote`
 * here, matching this table's own established names rather than renaming a
 * column the customer record already reads from elsewhere.
 */
async function handleCompetitor(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = competitorSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const scoped = await scopedCustomer(principal, p.customerId);
  if (!scoped.ok) return { kind: "rejected", value: scoped.value };

  await db
    .insert(mbosCompetitorRecords)
    .values({
      id: item.entityId,
      customerId: scoped.customer.id,
      visitId: p.visitId ?? null,
      competitorName: p.competitorName,
      productName: p.productName ?? null,
      pricePaise: p.ratePaise ?? null,
      rateNote: p.rateNote ?? null,
      creditTerms: p.creditTerms ?? null,
      creditDays: p.creditDays ?? null,
      deliveryNote: p.delivery ?? null,
      strengths: p.strengths ?? null,
      weaknesses: p.weaknesses ?? null,
      /*
       * The day it was heard, and the handset's own name for it is
       * `capturedAt` — an instant in milliseconds. `recordedOn` is kept first
       * because a caller that sends the office's word means it; `capturedAt`
       * is what every handset in the field actually sends, and reading only
       * the first is why this column was null on every field-captured record.
       * `calendarDate` names Asia/Kolkata, so a note taken at 2am is filed on
       * the day the salesman would say it was.
       */
      recordedOn: p.recordedOn ?? (p.capturedAt ? calendarDate(new Date(p.capturedAt)) : null),
      clientCreatedAt: new Date(item.clientCreatedAt),
      createdById: principal.user.id,
      updatedById: principal.user.id,
      deviceId: principal.deviceId,
    })
    .onConflictDoNothing({ target: mbosCompetitorRecords.id });

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* ------------------------------------------------------------- the plan day */

const planDaySchema = z.object({
  /** `agreed` or `refused`. Nothing else is the handset's to say. */
  answer: z.enum(["agreed", "refused"]),
  reason: z.string().max(2000).nullish(),
  /** Where he would rather go. Optional — "not this" is a legitimate answer. */
  counterCity: z.string().max(120).nullish(),
  /* Only on a day he is STARTING. Both are required there and ignored
     everywhere else — answering a proposed day may not move its date or
     rewrite the city the office asked for. */
  planDate: z.string().nullish(),
  city: z.string().max(120).nullish(),
});

/**
 * The salesman answering a proposed day.
 *
 * This is the half of the negotiation the handset speaks, and it is the whole
 * reason the model exists: the office proposes a city, and the man who walks
 * it is the one who knows the market shuts on Wednesdays.
 *
 * **A refusal must carry a reason.** Without one the manager has nothing to
 * act on and the day sits unplanned while each waits for the other — which is
 * worse than either answer.
 *
 * What he cannot do is move a day to `planned`. That happens when he picks
 * shops, which is an ordinary stop write; conflating the two would let an
 * empty day claim to be a route.
 */
/**
 * HIS DAY LOST A RACE WITH THE OFFICE'S, and the answer is the office's id.
 *
 * He planned a date on the phone; between him opening the form and the create
 * reaching here, the office proposed the same date. One row per person per day
 * is the right rule, so his insert is dropped — and it used to be REFUSED as a
 * duplicate. That refusal stranded everything behind it: the shops he picked
 * went up as `plan_stops` against an id the office never held, which answers
 * `retry` ("not on the office's plan yet") for ever, and the day on his phone
 * kept saying "sending" over a plan that would never arrive.
 *
 * So it is ACCEPTED, and `serverId` is the day that already exists. A
 * `serverId` different from the item's own id is the signal: the handset
 * renames its local day to this id and moves whatever is queued against the
 * old one — the picks, an answer — onto it, and from then on there is one day
 * on both sides.
 *
 * **Planning the city the office proposed IS agreeing to it.** Where the
 * office's day is still waiting on his answer and names the same city he chose
 * (trimmed, ignoring case), the two of them have said the same thing, and
 * making him press Agree on a day he has already planned would be the app
 * asking a question it holds the answer to. It is recorded exactly as an
 * answer is — the same audit action and the same note to his manager — so the
 * calendar reads the way it would have had he agreed it by hand.
 *
 * **A different city is NOT an answer, and nothing about the office's day
 * moves.** He meant to work Wardha; the office asked for Nagpur. Agreeing on
 * his behalf would put words in his mouth, and overwriting the city would be
 * the phone deciding a negotiation. The proposal stays waiting, his picks are
 * refused by `plan_stops` with a sentence telling him to answer it first, and
 * he does — on the Journey tab, where the proposal now is.
 */
async function adoptClashingDay(
  principal: MbosPrincipal,
  item: SyncItem,
  planDate: string,
  city: string,
): Promise<Handled> {
  const [existing] = await db
    .select()
    .from(mbosJourneyPlans)
    .where(
      and(
        eq(mbosJourneyPlans.userId, principal.user.id),
        eq(mbosJourneyPlans.planDate, planDate),
      ),
    )
    .limit(1);

  /* The insert did nothing and there is no day either: the clash was on
     something other than his day, which is not a state the handset can act
     on. Tried again rather than refused, so nothing he planned is lost. */
  if (!existing) {
    return {
      kind: "retry",
      message: `${planDate} could not be saved just now. It will be tried again.`,
    };
  }

  const sameCity =
    (existing.city ?? "").trim().toLowerCase() === city.trim().toLowerCase() && city.trim() !== "";
  if (existing.dayState === "proposed" && sameCity) {
    await db
      .update(mbosJourneyPlans)
      .set({
        dayState: "agreed",
        refusalReason: null,
        counterCity: null,
        respondedAt: new Date(),
        updatedAt: new Date(),
        updatedById: principal.user.id,
      })
      .where(and(eq(mbosJourneyPlans.id, existing.id), eq(mbosJourneyPlans.dayState, "proposed")));

    await db
      .insert(auditLog)
      .values({
        id: gen("aud"),
        actorId: principal.user.id,
        action: "mbos.journey.answered",
        entityType: "mbos_journey_plan",
        entityId: existing.id,
        beforeState: { city: existing.city, dayState: existing.dayState } as never,
        afterState: {
          answer: "agreed",
          reason: null,
          counterCity: null,
          planDate: existing.planDate,
          /* Said, so a reader can tell this from a press of Agree. */
          via: "planned_on_phone",
          handsetDayId: item.entityId,
        } as never,
      })
      .catch(() => undefined);

    await notifyManagers(
      "field.journey.answered",
      "manager",
      principal.user.id,
      `${principal.user.name} agreed ${existing.planDate}`,
      `${existing.city ?? "The day"} is agreed. He planned it on his phone as it was proposed, and picks the shops next.`,
      "/sales/journeys",
      `${existing.city ?? "The day"} is agreed. He planned it on his phone as you proposed it, and picks the shops next.`,
    );
  }

  return { kind: "accepted", value: { serverId: existing.id } };
}

async function handlePlanDay(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = planDaySchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const [plan] = await db
    .select()
    .from(mbosJourneyPlans)
    .where(
      and(
        eq(mbosJourneyPlans.id, item.entityId),
        eq(mbosJourneyPlans.userId, principal.user.id),
      ),
    )
    .limit(1);

  if (!plan) {
    /* A day he is STARTING, not answering.
     *
     * The negotiation this table was built for runs one way — the office
     * proposes, he agrees or refuses — and it left him unable to plan a day
     * nobody had proposed. He could not work on a Tuesday the office had not
     * thought about, which is most Tuesdays.
     *
     * A created day is born `agreed`, because there is nobody to agree with:
     * the whole content of `agreed` is "the city is settled, the shops are
     * next", and that is exactly true of a day he chose. It is NOT born
     * `planned` — that word means the shops are picked, and picking is
     * `plan_stops`, a separate write on a separate screen.
     */
    if (item.op !== "create") {
      return {
        kind: "retry",
        message:
          "That day is not on the office's plan yet. It will be tried again once it is.",
      };
    }

    const planDate = (p.planDate ?? "").trim();
    const city = (p.city ?? "").trim();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(planDate)) {
      return {
        kind: "rejected",
        value: reject("validation", "A day needs the date it is for."),
      };
    }

    /* THE CITY IS REQUIRED, and this is the check that matters most here.
     *
     * `pickCandidates` filters the shop list by the day's city and applies NO
     * clause at all when it is empty — so a day created without one would open
     * the picker on the entire book. That is precisely the unfiltered list
     * Mahek overruled, and it would arrive silently, with nothing on the screen
     * saying the filter had gone. Refusing here is the only place it cannot be
     * got round: the handset asks for a city, and a handset is not a check. */
    if (!city) {
      return {
        kind: "rejected",
        value: reject(
          "validation",
          "A day needs the city you are working. The shop list is filtered by it, and without one the picker would offer your whole book.",
        ),
      };
    }

    /* The business day in Asia/Kolkata, not the server's. `today()` applies
       the configured day boundary; a bare Date would answer in whatever zone
       the machine is set to and refuse a perfectly good tomorrow. */
    const todayIso = await today();
    if (planDate < todayIso) {
      return {
        kind: "rejected",
        value: reject(
          "validation",
          `${planDate} has already gone, so there is nothing left to plan. Pick today or a day ahead.`,
        ),
      };
    }

    /* `agreed` and nothing else. A handset may not mint a day already walked,
     * already refused, or already planned — the states are reached by the acts
     * that earn them. */
    await db
      .insert(mbosJourneyPlans)
      .values({
        id: item.entityId,
        userId: principal.user.id,
        planDate,
        city,
        dayState: "agreed",
        selfPlanned: true,
        respondedAt: new Date(),
        clientCreatedAt: new Date(item.clientCreatedAt),
        createdById: principal.user.id,
        updatedById: principal.user.id,
        deviceId: principal.deviceId,
      })
      /* One row per person per day, on `mbos_journey_plans_user_day_key`. A
       * clash is the office having proposed that date between him opening the
       * form and it reaching here, which is a real race on a slow connection
       * and not an error in what he did. */
      .onConflictDoNothing();

    const [landed] = await db
      .select({ id: mbosJourneyPlans.id })
      .from(mbosJourneyPlans)
      .where(eq(mbosJourneyPlans.id, item.entityId))
      .limit(1);

    if (!landed) {
      return adoptClashingDay(principal, item, planDate, city);
    }

    /* The office is not asked, and is told. That is the difference between
     * this and the negotiation, and the manager still sees the whole calendar
     * rather than discovering the day from the visits that came off it. */
    await notifyManagers(
      "field.journey.day_planned",
      "manager",
      principal.user.id,
      `${principal.user.name} planned ${planDate}`,
      `He is working ${city} on ${planDate}, his own plan rather than a proposed one. He picks the shops next.`,
      "/sales/journeys",
    );

    return { kind: "accepted", value: { serverId: item.entityId } };
  }

  /* Already walked, or already picked. Answering it now would unpick a day
   * that has moved on. */
  if (plan.dayState === "planned") {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `${plan.planDate} already has its shops picked, so there is nothing left to agree. Change the stops instead.`,
      ),
    };
  }

  if (p.answer === "refused" && !p.reason?.trim()) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        "Say why the day will not work. Without a reason your manager has nothing to go on and the day stays unplanned.",
      ),
    };
  }

  await db
    .update(mbosJourneyPlans)
    .set({
      dayState: p.answer,
      refusalReason: p.answer === "refused" ? (p.reason ?? "").trim() : null,
      counterCity: p.answer === "refused" ? (p.counterCity?.trim() || null) : null,
      respondedAt: new Date(),
      updatedAt: new Date(),
      updatedById: principal.user.id,
    })
    .where(eq(mbosJourneyPlans.id, item.entityId));

  /* HIS ANSWER IS WRITTEN DOWN, not only stored on the row. The row holds the
   * latest answer and a fresh proposal clears it, so without this a day that
   * was refused twice reads on Journeys & visits as having been asked once.
   * Never allowed to cost the answer: it has already landed. */
  await db
    .insert(auditLog)
    .values({
      id: gen("aud"),
      actorId: principal.user.id,
      action: "mbos.journey.answered",
      entityType: "mbos_journey_plan",
      entityId: item.entityId,
      beforeState: { city: plan.city, dayState: plan.dayState } as never,
      afterState: {
        answer: p.answer,
        reason: p.answer === "refused" ? (p.reason ?? "").trim() : null,
        counterCity: p.answer === "refused" ? (p.counterCity?.trim() || null) : null,
        planDate: plan.planDate,
      } as never,
    })
    .catch(() => undefined);

  /* The manager is the other half of this conversation and has no reason to
   * be looking at the screen when the answer arrives. */
  await notifyManagers(
    "field.journey.answered",
    "manager",
    principal.user.id,
    p.answer === "agreed"
      ? `${principal.user.name} agreed ${plan.planDate}`
      : `${principal.user.name} cannot work ${plan.planDate}`,
    p.answer === "agreed"
      ? `${plan.city ?? "The day"} is agreed. He picks the shops next.`
      : `${(p.reason ?? "").trim()}${p.counterCity ? ` He would rather have ${p.counterCity.trim()}.` : ""}`,
    "/sales/journeys",
  );

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* ------------------------------------------------------- picking the shops */

const planStopsSchema = z.object({
  /** In the order he means to walk them. The sequence IS the array's order. */
  customerIds: z.array(z.string().min(1)).max(60),
});

/**
 * The shops he picked for a day he agreed.
 *
 * The other half of the negotiation. The office proposes a city; the man who
 * walks it picks the doors, because he is the one who knows which of them are
 * worth a Tuesday morning. Until this existed he could agree to a day and then
 * had no way to fill it — the office arranged the stops, which the console
 * offers as its explicit exception rather than as the ordinary path.
 *
 * **It REPLACES the day's stops rather than adding to them.** Picking is one
 * act performed on one screen, and the payload is the whole answer: sending a
 * shorter list is how a shop is unpicked, and merging would make that
 * impossible. A stop already visited is kept regardless — the day has started
 * and a visit is not a plan any more.
 *
 * **The day only becomes `planned` if something was picked.** An empty day
 * claiming to be a route is the one state this model exists to prevent.
 */
async function handlePlanStops(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = planStopsSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const wanted = [...new Set(parsed.data.customerIds)];

  const [plan] = await db
    .select()
    .from(mbosJourneyPlans)
    .where(
      and(
        eq(mbosJourneyPlans.id, item.entityId),
        eq(mbosJourneyPlans.userId, principal.user.id),
      ),
    )
    .limit(1);

  if (!plan) {
    return {
      kind: "retry",
      message: "That day is not on the office's plan yet. It will be tried again once it is.",
    };
  }

  /* A day he has not agreed to, or has sent back. Picking shops for it would
   * agree to it by the back door, and the answer he gave is the record. */
  if (plan.dayState !== "agreed" && plan.dayState !== "planned") {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        /* Said as what to DO. The usual way here is a day he planned on the
           phone that turned out to be one the office had proposed for another
           city (see `adoptClashingDay`): the proposal is waiting on the Journey
           tab, and answering it is the step between him and these shops. */
        plan.dayState === "proposed"
          ? `The office has proposed ${plan.planDate}${plan.city ? ` in ${plan.city}` : ""}. Answer it on the Journey tab first, then pick the shops again.`
          : `${plan.planDate} has not been agreed, so there is nothing to pick shops for yet. Answer the office's proposal on the Journey tab first.`,
      ),
    };
  }

  /* Every shop, checked against his own book — one bad id must not cost the
   * other nineteen, so an unreachable customer is dropped and counted rather
   * than refusing the whole day. */
  const allowed: string[] = [];
  const refused: string[] = [];
  for (const customerId of wanted) {
    const found = await scopedCustomer(principal, customerId);
    if (found.ok) allowed.push(customerId);
    else refused.push(customerId);
  }

  await db.transaction(async (tx) => {
    /* Anything already walked stays. The rest is replaced, because the payload
     * is the whole answer and a shorter list is how something is unpicked. */
    const removed = await tx
      .delete(mbosJourneyStops)
      .where(
        and(
          eq(mbosJourneyStops.planId, plan.id),
          eq(mbosJourneyStops.status, "planned"),
        ),
      )
      .returning({ id: mbosJourneyStops.id });

    /* A pull says what exists; only a tombstone says what stopped. The stops
       above are deleted and the new ones carry new ids, so without these the
       handset kept every old stop beside its replacement — duplicated shops,
       shops he had unpicked, and a "3 of 14 done" counting both. */
    if (removed.length) {
      await tx.insert(mbosDeletions).values(
        removed.map((r) => ({
          id: gen("del"),
          entity: "journey_stops",
          entityId: r.id,
          userId: principal.user.id,
          reason: "replanned",
        })),
      );
    }

    const kept = await tx
      .select({ customerId: mbosJourneyStops.customerId })
      .from(mbosJourneyStops)
      .where(eq(mbosJourneyStops.planId, plan.id));
    let sequence = kept.length;
    /* A shop already visited or skipped today keeps its stop; picking it again
       must not add a second, planned one beside it. The office's own replan
       has always left these alone. */
    const walked = new Set(kept.map((k) => k.customerId));

    for (const customerId of allowed) {
      if (walked.has(customerId)) continue;
      sequence += 1;
      await tx.insert(mbosJourneyStops).values({
        id: `mbos_stop_${randomUUID()}`,
        planId: plan.id,
        customerId,
        sequence,
        status: "planned",
        createdById: principal.user.id,
        updatedById: principal.user.id,
        deviceId: principal.deviceId,
      });
    }

    await tx
      .update(mbosJourneyPlans)
      .set({
        /* Picked nothing puts the day back to agreed rather than leaving it
         * `planned` with no stops — an empty route is not a route. */
        dayState: sequence > 0 ? "planned" : "agreed",
        updatedAt: new Date(),
        updatedById: principal.user.id,
      })
      .where(eq(mbosJourneyPlans.id, plan.id));
  });

  await notifyManagers(
    "field.journey.shops_picked",
    "manager",
    principal.user.id,
    `${principal.user.name} planned ${plan.planDate}`,
    `${allowed.length} ${allowed.length === 1 ? "shop" : "shops"} picked${plan.city ? ` in ${plan.city}` : ""}.`,
    "/sales/journeys",
  );

  /* Accepted, and the shortfall said out loud rather than swallowed. Silently
   * planning nineteen of twenty shops is how somebody walks a day missing a
   * stop they chose, and finds out at four in the afternoon. It goes as a
   * notification because the accept has no room for a sentence and inventing
   * one would change the shape of every other handler's answer. */
  if (refused.length) {
    const title = `${plan.planDate}: ${refused.length} ${refused.length === 1 ? "shop" : "shops"} left out`;
    await notifyEvent("field.journey.shops_left_out", {
      message: {
        title: `${principal.user.name} · ${title}`,
        body: `${allowed.length} of ${allowed.length + refused.length} picked. The rest are no longer in ${principal.user.name}'s book.`,
        kind: "warn",
        mbosHref: "/journey",
      },
      to: {
        salesman: {
          userId: principal.user.id,
          title,
          body: `${allowed.length} of ${allowed.length + refused.length} picked. The rest are not in your book any more — ask your manager if one of them should be.`,
          kind: "warn",
          mbosHref: "/journey",
        },
      },
      actorId: principal.user.id,
    }).catch(() => {});
  }

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* ------------------------------------------------------- skipping a stop */

const stopSkipSchema = z.object({
  /** Why he is not going. Required — see `stopSkipVerdict`. */
  reason: z.string().max(500).nullish(),
});

/**
 * "SKIP, WITH A REASON", sent from the Next stop card.
 *
 * `mbos_journey_stops.status` has carried `skipped` and `skip_reason` since
 * the table was written, the office's day sheets draw both, and nothing on the
 * phone could ever set them — so a stop he decided not to make (the shop is
 * shut for a wedding, the owner rang to say not today) stayed `planned`, the
 * Next stop card kept pointing at it, and the day closed with it counted as a
 * miss with no sentence anywhere saying why.
 *
 * The decision itself is pure and in `engines/field-day-rules.ts`: a visit
 * wins over a skip, a second skip changes nothing, and the reason is
 * required. Here is only the scope — the stop must be on one of HIS plans,
 * which is checked through the plan rather than trusted from the id, so a
 * payload naming somebody else's stop finds nothing and is refused in the
 * same words as a stop that does not exist.
 */
async function handleStopSkip(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = stopSkipSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);

  const [stop] = await db
    .select({
      id: mbosJourneyStops.id,
      status: mbosJourneyStops.status,
      customerId: mbosJourneyStops.customerId,
      planDate: mbosJourneyPlans.planDate,
    })
    .from(mbosJourneyStops)
    .innerJoin(mbosJourneyPlans, eq(mbosJourneyPlans.id, mbosJourneyStops.planId))
    .where(and(eq(mbosJourneyStops.id, item.entityId), eq(mbosJourneyPlans.userId, principal.user.id)))
    .limit(1);

  if (!stop) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        "That stop is not on your plan any more. The office may have changed the day. Pull to refresh and check the Journey tab.",
      ),
    };
  }

  const verdict = stopSkipVerdict(stop.status, parsed.data.reason);
  if (verdict.kind === "refuse") {
    return { kind: "rejected", value: reject("validation", verdict.message) };
  }
  if (verdict.kind === "noop") {
    return { kind: "accepted", value: { serverId: item.entityId } };
  }

  /* `status = 'planned'` in the statement as well as in the verdict: a visit
     landing between the read and this write must win, not be overwritten. */
  const moved = await db
    .update(mbosJourneyStops)
    .set({
      status: "skipped",
      skipReason: verdict.reason,
      updatedAt: new Date(),
      updatedById: principal.user.id,
    })
    .where(and(eq(mbosJourneyStops.id, stop.id), eq(mbosJourneyStops.status, "planned")))
    .returning({ id: mbosJourneyStops.id });

  if (moved.length) {
    const [shop] = await db
      .select({ name: customers.name })
      .from(customers)
      .where(eq(customers.id, stop.customerId))
      .limit(1);
    await notifyManagers(
      "field.journey.stop_skipped",
      "manager",
      principal.user.id,
      `${principal.user.name} skipped a stop`,
      `${shop?.name ?? "A shop"} on ${stop.planDate}: ${verdict.reason}`,
      "/sales/journeys",
    );
  }

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* ---------------------------------------------------------------- approvals */

const APPROVAL_TYPES = [
  "order",
  "expense_claim",
  "leave",
  "tour",
  "sample",
  "attendance_regularisation",
  "territory",
] as const;
type ApprovalType = (typeof APPROVAL_TYPES)[number];

const approvalSchema = z.object({
  type: z.string().min(1).max(60),
  subjectType: z.string().min(1).max(60),
  subjectId: z.string().min(1),
  reason: z.string().max(2000).nullish(),
});

/**
 * The handset names WHY as well as what — `order_over_credit` and
 * `order_over_threshold` are both an order approval, and the difference
 * between them is a sentence in `reason` rather than a second kind of thing
 * for an approver to learn. `out_of_territory` is a visit somewhere it should
 * not have been, which is the same conversation as regularising a day.
 */
const APPROVAL_ALIASES: Record<string, ApprovalType> = {
  order_over_credit: "order",
  order_over_threshold: "order",
  out_of_territory: "attendance_regularisation",
  expense: "expense_claim",
};

/**
 * WHOSE A SUBJECT IS, by the handset's own name for it — the table it lives in
 * and the column that names the person who made it. Constants, written into
 * SQL as identifiers, so nothing from a payload ever reaches `sql.raw`.
 */
const APPROVAL_SUBJECT_OWNERS: Record<string, { table: string; column: string }> = {
  order: { table: "orders", column: "user_id" },
  expense: { table: "mbos_expenses", column: "user_id" },
  tour: { table: "mbos_tours", column: "user_id" },
  leave: { table: "mbos_leave_requests", column: "user_id" },
  sample: { table: "mbos_samples", column: "salesman_id" },
  attendance: { table: "mbos_attendance_days", column: "user_id" },
  territory_request: { table: "mbos_territory_requests", column: "user_id" },
};

function approvalTypeOf(raw: string): ApprovalType | null {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return APPROVAL_TYPES.find((t) => t === key) ?? APPROVAL_ALIASES[key] ?? null;
}

/**
 * Somebody in the field asking somebody in the office to say yes.
 *
 * This is the record the handset always wrote and never sent: `raiseApproval`
 * filed it locally, marked it queued and stopped, so a salesman standing in a
 * shop over his credit limit waited on a request that existed on his own phone
 * and nowhere else. `mbos_approvals` was on the other end of that the whole
 * time, with the nightly sweep already watching it for anything undecided too
 * long.
 *
 * The decision is deliberately NOT here. Nothing a handset sends may set
 * `state`, `approverUserId` or `decidedAt` — an approval that could approve
 * itself is not an approval — so the row is written pending and the office
 * decides it.
 */
async function handleApproval(principal: MbosPrincipal, item: SyncItem): Promise<Handled> {
  const parsed = approvalSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const type = approvalTypeOf(p.type);
  if (!type) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `MahekOne has nobody to send a "${p.type}" approval to. This is a bug to report rather than something to try again.`,
      ),
    };
  }

  /*
   * THE THING BEING APPROVED HAS TO BE HIS.
   *
   * `subjectId` came from the payload and nothing looked at it, so a handset
   * could raise "approve this" against somebody else's order, leave or expense
   * — filed under its own name, in the queue a manager answers, with the
   * summary the queue joins in describing a record the requester never made.
   * The owner is read off the subject's own table: whoever took the order,
   * asked for the leave, claimed the expense.
   */
  const owner = APPROVAL_SUBJECT_OWNERS[p.subjectType];
  if (!owner) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `MahekOne does not know what a "${p.subjectType}" is, so there is nothing to ask approval for. This is a bug to report rather than something to try again.`,
      ),
    };
  }
  const [subject] = await db.execute<{ ownerId: string | null }>(sql`
    select ${sql.raw(owner.column)} as "ownerId"
      from ${sql.raw(owner.table)} where id = ${p.subjectId} limit 1
  `);
  if (!subject) {
    /* The same answer `missingDependencies` gives: the subject is a separate
       outbox item and is usually just behind this one. */
    return {
      kind: "retry",
      message: "The record this asks approval for has not reached the office yet. It will be tried again once it has.",
    };
  }
  if (subject.ownerId !== principal.user.id) {
    return {
      kind: "rejected",
      value: reject(
        "not_permitted",
        "That record is not yours, so you cannot ask for it to be approved.",
      ),
    };
  }

  await db
    .insert(mbosApprovals)
    .values({
      id: item.entityId,
      type,
      requestedByUserId: principal.user.id,
      subjectType: p.subjectType,
      subjectId: p.subjectId,
      reason: p.reason ?? null,
      requestedAt: new Date(item.clientCreatedAt),
      clientCreatedAt: new Date(item.clientCreatedAt),
      createdById: principal.user.id,
      updatedById: principal.user.id,
      deviceId: principal.deviceId,
    })
    .onConflictDoNothing({ target: mbosApprovals.id });

  return { kind: "accepted", value: { serverId: item.entityId } };
}

/* -------------------------------------------- the one thing that can conflict */

/**
 * Customer details are the only mutable record the handset edits, so they are
 * the only ones that can conflict (PROTOCOL §7). Append-only records — a
 * visit, an order, a payment — created twice are two records, never a merge.
 *
 * Two things this deliberately refuses:
 *
 *  - the credit fields. A limit and a block are decisions accounts made with
 *    the ledger in front of them, and a handset must not be able to raise its
 *    own customer's limit.
 *  - the derived caches. Outstanding, the health score and the last-visit date
 *    are the server's (PROTOCOL §8) and are recomputed, never accepted.
 */
const customerEditSchema = z.object({
  customerId: z.string(),
  /** What the handset held when the edit was made — the base of the merge. */
  baseUpdatedAt: z.number().optional(),
  contactPerson: z.string().max(200).optional(),
  phone: z.string().max(20).optional(),
  altPhone: z.string().max(20).optional(),
  whatsappPhone: z.string().max(20).optional(),
  address: z.string().max(500).optional(),
  city: z.string().max(120).optional(),
  area: z.string().max(120).optional(),
  beat: z.string().max(120).optional(),
  territoryRegion: z.string().max(120).optional(),
  dealerCode: z.string().max(60).optional(),
  customerType: z.enum(["dealer", "manufacturer", "distributor", "retailer"]).optional(),
  potential: z.enum(["high", "medium", "low"]).optional(),
  /* 2-§P — the figure the band cannot give you. A judgement, so who made it and
     when are written with it: an estimate with no date is one nobody can weigh. */
  potentialMonthlyPaise: z.number().int().nonnegative().optional(),
  visitFrequencyDays: z.number().int().positive().optional(),
  gpsLat: z.number().optional(),
  gpsLng: z.number().optional(),
  gpsAccuracyM: z.number().int().optional(),
});

const FORBIDDEN_CUSTOMER_FIELDS = [
  "creditLimitPaise",
  "creditBlocked",
  "creditBlockReason",
  "outstanding",
  "healthScore",
  "status",
  "salesAmId",
  "ownerId",
];

const customerCreateSchema = z.object({
  name: z.string().min(1).max(200),
  contactPerson: z.string().max(200).nullish(),
  phone: z.string().min(6).max(20),
  city: z.string().max(120).nullish(),
  /**
   * The state and district of the area he picked, where his build sends them —
   * the shop form picks the town from his areas or from where he stands, like
   * the lead form, and a village the tree does not know is filed under the
   * district he picked rather than left at its state. Optional: older builds
   * send the town alone.
   */
  state: z.string().max(80).nullish(),
  district: z.string().max(120).nullish(),
  address: z.string().max(500).nullish(),
  /** The lead this shop was won from, so the two records stay joined up. */
  fromLeadId: z.string().nullish(),
  estimatedPotentialPaise: z.number().int().nonnegative().nullish(),
  gpsLat: z.number().nullish(),
  gpsLng: z.number().nullish(),
  /**
   * A shop we DELIVER to and do not bill, opened in the field.
   *
   * The case is a salesman standing in an outlet that is not on the book,
   * taking an order that his distributor will be invoiced for. Without this he
   * either abandons the order or files it as though the distributor received
   * the goods, and where the lorry actually went is lost.
   */
  thirdParty: wireBoolean.nullish(),
  /**
   * Who invoices it. Required WITH `thirdParty`, because a shop marked as one
   * we do not bill, with nobody recorded as billing it, is precisely the row
   * the console already has a tidying list for — and creating those from the
   * field would fill it faster than anybody empties it.
   */
  distributorCustomerId: z.string().nullish(),
});

/**
 * A lead that became a shop.
 *
 * The handset has always been able to convert one — it writes the customer
 * locally, moves the lead to Converted and opens the new record. What it could
 * not do was tell anybody: `customer` only ever meant an EDIT here, so the
 * conversion arrived asking to change a customer that existed on one phone,
 * was refused as out of territory, and the salesman was left working an
 * account MahekOne had never heard of.
 *
 * What it does NOT set is the commercial machinery. A credit limit, a
 * potential band and a visit frequency are the office's to decide with the
 * ledger in front of them, and a new account arriving with a confident zero in
 * each of them reads as a decision somebody made. `salesAmId` is the salesman
 * who won it, because scope has to resolve to somebody who can see the work.
 */
async function handleCustomerCreate(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  const parsed = customerCreateSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  /* Four columns on `customers` are NOT NULL and a lead is not required to
   * carry all of them. Refusing with the missing one named is better than
   * inventing a blank city that somebody has to find and fix later. */
  if (!p.city) {
    return {
      kind: "rejected",
      value: reject(
        "validation",
        `${p.name} cannot be opened as an account without a town. Add it to the lead and convert again.`,
      ),
    };
  }
  /* Held in a const: the guard above narrows `p.city`, and that narrowing does
     not survive into the transaction callback below. */
  const city = p.city;

  const existing = await db
    .select({ id: customers.id })
    .from(customers)
    .where(eq(customers.id, item.entityId))
    .limit(1);
  if (existing.length) {
    /* A replay of the conversion, not a second shop. */
    return { kind: "accepted", value: { serverId: item.entityId } };
  }

  /*
   * A shop we do not bill has to say who does.
   *
   * Checked here rather than trusted: the distributor must be an account we
   * actually invoice — a real customer, and not itself a third party — which
   * is the same rule the console's own picker enforces. A shop pointed at
   * another shop is an arrangement that cannot be acted on.
   */
  let distributor: { id: string; name: string } | null = null;
  /* No distributor named is allowed: the shop is saved as Distributor Pending
     (Dec 2026). One that IS named is still checked, below. Builds before this
     always send one, and are accepted exactly as before. */
  if (p.thirdParty && p.distributorCustomerId) {
    const [biller] = await db
      .select({
        id: customers.id,
        name: customers.name,
        kind: customers.kind,
        thirdParty: customers.thirdParty,
      })
      .from(customers)
      .where(eq(customers.id, p.distributorCustomerId))
      .limit(1);
    if (!biller || biller.kind !== "customer" || biller.thirdParty) {
      return {
        kind: "rejected",
        value: reject(
          "validation",
          `Whoever was named as billing ${p.name} is not an account we invoice. Pick the distributor again and add it.`,
        ),
      };
    }
    distributor = { id: biller.id, name: biller.name };
  }

  /*
   * THE DUPLICATE IS FLAGGED, NOT REFUSED, AND NOT MERGED.
   *
   * Merged is impossible: the handset does not act on the `serverId` we return,
   * so folding this onto an existing record would leave the phone holding a
   * customer id that exists nowhere — and the order queued behind it would
   * fail against a shop that was never created.
   *
   * Refused is worse than it looks. The salesman is standing in the shop with
   * the order in his hand; losing it to a message about a record he cannot see
   * teaches him to type the name slightly differently until it goes through,
   * which is how three spellings of one shop get onto the book.
   *
   * So the shop is created and the collision is written down where somebody
   * can act on it. The phone is the right key: it is the one field two people
   * will type identically, and a shop's name is not.
   */
  const digits = p.phone.replace(/\D/g, "").slice(-10);
  const clash = digits.length === 10
    ? await db
        .select({ id: customers.id, name: customers.name })
        .from(customers)
        /*
         * `[^0-9]`, NOT `\D`. Postgres does not read that escape the way
         * JavaScript does — `regexp_replace('98123 45678', '\D', '', 'g')`
         * returns `8123 45678`, stripping a digit and keeping the space, which
         * would have made this match almost nothing and looked like "we simply
         * have no duplicates". The JS side above is a real JS regex and `\D`
         * is right there.
         */
        .where(sql`right(regexp_replace(${customers.phone}, '[^0-9]', '', 'g'), 10) = ${digits}`)
        .limit(1)
    : [];

  /*
   * ONE LEAD, so winning one PROMOTES the row rather than writing a second.
   *
   * The handset creates a customer locally with its own id and sends
   * `fromLeadId` alongside — a field that has been in this schema since the
   * convert flow shipped and was read by nothing, so the comment claiming the
   * two records stayed joined up was never true. It is now the whole
   * mechanism: the lead row becomes the customer, keeping its calls, its
   * timeline, its GPS fix and its history, and the lead's id goes back as
   * `serverId` so the handset points at the record that already exists.
   *
   * Without this the conversion would write a SECOND row for a shop that is
   * already in the book — which is exactly the duplication collapsing the two
   * tables was meant to end.
   */
  if (p.fromLeadId) {
    /*
     * "CONVERT TO CUSTOMER" IS NOT HOW A LEAD BECOMES ONE, and this branch
     * used to make it so.
     *
     * Older handsets offer the button on every live lead, a Suspect included.
     * Pressing it promoted the lead here — `kind`, `won`, the converted mark —
     * with no §28 gate asked at all, wiped a third-party mark somebody had set
     * (`thirdParty: Boolean(p.thirdParty)` is false whenever the form did not
     * ask) and moved the sales seat to whoever pressed it, which is a
     * reassignment outside `customer.reassign`. And it returned the LEAD's id
     * as `serverId`, which no handset reads: the phone went on holding a
     * customer under its own id that existed nowhere here, so every order and
     * visit taken against it was refused as "not on MahekOne".
     *
     * A lead becomes a customer when its first order is INVOICED
     * (`meetsConversionRule`), and an order can be taken against a lead. So
     * the conversion is REFUSED in words that say exactly that — and because
     * the refusal is a rejection of the create, the order queued behind it is
     * held as blocked with this sentence beside it, rather than refused later
     * against a shop that never existed. Nothing is written.
     */
    const [lead] = await db
      .select({ id: customers.id, kind: customers.kind, name: customers.name })
      .from(customers)
      .where(eq(customers.id, p.fromLeadId))
      .limit(1);
    return {
      kind: "rejected",
      value: reject(
        "validation",
        lead && lead.kind !== "lead"
          ? `${lead.name} is already a customer. Open it from Customers and take the order there; nothing needs converting.`
          : `${lead?.name ?? p.name} becomes a customer when its first order is invoiced. Open the lead and take the order there — converting it by hand is no longer how it works.`,
      ),
    };
  }

  /* Filed under a STATE, as a lead raised on the handset is (see
     `placeNewLead`). With none, the shop matched no state-level allocation and
     fell out of its own creator's book on the very next pull. Never refused
     here: the order is in his hand and the shop is real. */
  const [bookState] = await db.execute<{ state: string | null }>(sql`
    select ${sql.raw(TERRITORY_REGION_SQL)} as state
      from customers
     where lower(trim(customers.city)) = ${city.trim().toLowerCase()}
       and ${sql.raw(TERRITORY_REGION_SQL)} is not null
     group by 1
     order by count(*) desc
     limit 1`);
  const fieldTerritories = await territoriesFor(principal.user.id);
  const placement = placeNewLead(
    fieldTerritories,
    { city, state: p.state ?? null, bookState: bookState?.state ?? null, district: p.district ?? null },
    true,
    await placeIndexFor(fieldTerritories),
  );
  const territoryRegion = placement.ok ? placement.state : (bookState?.state ?? null);

  await db.transaction(async (tx) => {
    await tx.insert(customers).values({
      id: item.entityId,
      name: p.name,
      contactPerson: p.contactPerson || p.name,
      phone: p.phone,
      city,
      address: p.address ?? null,
      territoryRegion,
      kind: "customer",
      leadSource: "mbos",
      ownerId: principal.user.id,
      salesAmId: principal.user.id,
      // Goods here, invoice elsewhere — the mark and the arrangement are
      // written together, or the console gets a shop nobody bills.
      thirdParty: Boolean(p.thirdParty),
      gpsLat: p.gpsLat ?? null,
      gpsLng: p.gpsLng ?? null,
    });

    if (distributor) {
      await tx.insert(customerDistributors).values({
        id: `cd_${randomUUID().slice(0, 12)}`,
        customerId: item.entityId,
        distributorCustomerId: distributor.id,
        // The only one there is, so it is the one that serves it usually.
        isPrimary: true,
        note: "Opened in the field",
        createdById: principal.user.id,
        updatedById: principal.user.id,
      });
    }

    if (clash.length) {
      await tx
        .insert(syncConflicts)
        .values({
          id: `cfl_${randomUUID().slice(0, 12)}`,
          entityType: "customers",
          entityId: item.entityId,
          field: "phone",
          sheetValue: `${clash[0].name} (${clash[0].id})`,
          appValue: `${p.name} (${item.entityId})`,
          decidedById: principal.user.id,
          decidedAt: new Date(),
        })
        .onConflictDoNothing();
    }
  });

  /* On the location tree at once, for the reason the lead path gives: a
     district or town allocation reaches it only through its place there. */
  await placeShopsNow([item.entityId]);
  /* Filed under his district — or on his town, spelled another way — where
     the typed pass could not place it; the same write the lead path makes. */
  if (placement.ok && placement.filedUnder) {
    await db.execute(sql`
      update customers
         set resolved_state_id = ${placement.filedUnder.stateId},
             resolved_district_id = ${placement.filedUnder.districtId},
             resolved_city_id = ${placement.filedUnder.cityId ?? null},
             resolved_area_id = ${placement.filedUnder.areaId ?? null},
             place_source = 'field',
             place_resolved_at = now()
       where id = ${item.entityId}
         and place_decided_at is null
    `);
  }
  /* And where the typed town placed it no further than its state, from the
     pin — the town he typed is a word, the pin is where he stood. */
  await fileShopFromPin(item.entityId, p.gpsLat, p.gpsLng, item.location);

  await notifyManagers(
    "field.account.opened",
    "manager",
    principal.user.id,
    "A new account was opened in the field",
    /* Not "converted from a lead": this path opens a new shop at the counter
       (a third-party shop billed through a distributor), and a conversion is
       refused above — the first order on a lead is what makes it a customer. */
    `${principal.user.name} opened ${p.name} in ${p.city} from the field. It has no credit limit or terms yet — accounts decide those.`,
  );

  return { kind: "accepted", value: { serverId: item.entityId } };
}

async function handleCustomerEdit(
  principal: MbosPrincipal,
  item: SyncItem,
): Promise<Handled> {
  if (item.op === "create") return handleCustomerCreate(principal, item);

  const attempted = FORBIDDEN_CUSTOMER_FIELDS.filter((f) => f in (item.payload ?? {}));
  if (attempted.length) {
    return {
      kind: "rejected",
      value: reject(
        "not_permitted",
        `The field app cannot change ${attempted.join(", ")} — a credit limit, a block and a balance are accounts' decisions with the ledger in front of them. Ring accounts if one of them is wrong.`,
      ),
    };
  }

  const parsed = customerEditSchema.safeParse(item.payload);
  if (!parsed.success) return validationRejection(parsed.error);
  const p = parsed.data;

  const found = await scopedCustomer(principal, p.customerId);
  if (!found.ok) return { kind: "rejected", value: found.value };
  const customer = found.customer;

  const [before] = await db
    .select()
    .from(customers)
    .where(eq(customers.id, customer.id))
    .limit(1);

  /* Named one field at a time rather than spread from the payload. A loop over
   * `Object.entries` needs a cast to reach `.set()`, and a cast there would
   * silence exactly the mistake worth catching: a key that is not a column. */
  const changed: Partial<typeof customers.$inferInsert> = {};
  if (p.contactPerson !== undefined) changed.contactPerson = p.contactPerson;
  if (p.phone !== undefined) changed.phone = p.phone;
  if (p.altPhone !== undefined) changed.altPhone = p.altPhone;
  if (p.whatsappPhone !== undefined) changed.whatsappPhone = p.whatsappPhone;
  if (p.address !== undefined) changed.address = p.address;
  if (p.city !== undefined) changed.city = p.city;
  if (p.area !== undefined) changed.area = p.area;
  if (p.beat !== undefined) changed.beat = p.beat;
  if (p.territoryRegion !== undefined) changed.territoryRegion = p.territoryRegion;
  if (p.dealerCode !== undefined) changed.dealerCode = p.dealerCode;
  if (p.customerType !== undefined) changed.customerType = p.customerType;
  if (p.potential !== undefined) changed.potential = p.potential;
  /* 2-§P. Stamped with WHO and WHEN in the same breath, because this is a
     judgement rather than a measurement — nothing in MahekOne can derive what
     a shop could spend while `products.priceSource` is unset, and a figure with
     no author and no date is one a reader cannot weigh. */
  if (p.potentialMonthlyPaise !== undefined) {
    changed.potentialMonthlyPaise = p.potentialMonthlyPaise;
    changed.potentialEstimatedAt = new Date();
    changed.potentialEstimatedById = principal.user.id;
  }
  if (p.visitFrequencyDays !== undefined) changed.visitFrequencyDays = p.visitFrequencyDays;
  /*
   * A PIN IS SET FROM THE FIELD, NEVER MOVED — the rule `editShop` states on
   * the phone, now stated where it can be relied on. The pin decides the
   * check-in radius; a handset that could move it (an older build, a phone
   * whose copy of the shop predates the office pinning it, or anything that
   * can post to this endpoint) could stand anywhere and never be refused
   * there again. Moving a wrong pin is a manager's answer to the request a
   * refused check-in offers. So the coordinates land only on a shop with none.
   */
  const pinned = before?.gpsLat != null && before?.gpsLng != null;
  const pinSent = p.gpsLat !== undefined || p.gpsLng !== undefined || p.gpsAccuracyM !== undefined;
  if (pinSent && !pinned) {
    if (p.gpsLat !== undefined) changed.gpsLat = p.gpsLat;
    if (p.gpsLng !== undefined) changed.gpsLng = p.gpsLng;
    if (p.gpsAccuracyM !== undefined) changed.gpsAccuracyM = p.gpsAccuracyM;
  }
  const samePin =
    pinned && p.gpsLat === before?.gpsLat && p.gpsLng === before?.gpsLng;

  if (!Object.keys(changed).length) {
    /* A pin alone, onto a shop already pinned somewhere else, is refused in
       words: accepting it silently would tell him the shop moved. The same
       pin again is a resend and passes. */
    if (pinSent && pinned && !samePin) {
      return {
        kind: "rejected",
        value: reject(
          "not_permitted",
          `${customer.name} already has a pin, so it was not moved. If it is in the wrong place, say so when you check in there — a manager moves it.`,
        ),
      };
    }
    return { kind: "accepted", value: { serverId: customer.id } };
  }
  if (changed.gpsLat != null && changed.gpsLng != null) changed.gpsCapturedAt = new Date();

  /* Latest-write-wins on SERVER-RECEIVED time, never on device time — a
   * handset's clock is wrong and its owner can set it. This edit is arriving
   * now, so it is the later of the two; what that costs is the office edit it
   * overwrote, which is why the losing version is kept rather than dropped. */
  const conflicted =
    p.baseUpdatedAt != null && before && before.updatedAt.getTime() > p.baseUpdatedAt;

  await db.transaction(async (tx) => {
    await tx
      .update(customers)
      .set({ ...changed, updatedAt: new Date(), updatedById: principal.user.id })
      .where(eq(customers.id, customer.id));

    if (conflicted) {
      await tx.insert(mbosConflicts).values({
        id: gen("mbos_conflict"),
        recordId: customer.id,
        entityType: "customer",
        localVersion: changed,
        serverVersion: JSON.parse(JSON.stringify(before)),
        resolution: "client_wins",
        flaggedForReview: true,
        clientCreatedAt: new Date(item.clientCreatedAt),
        createdById: principal.user.id,
        updatedById: principal.user.id,
        deviceId: principal.deviceId,
      });
    }
  });

  /* The handset still writes the number COLUMNS; the contacts list is the
     office's truth for them. Folding the edit in here adds the number he typed
     as a contact (and the primary, where it was the phone) rather than leaving
     the panel naming a number the record no longer rings. */
  if (p.phone !== undefined || p.altPhone !== undefined || p.whatsappPhone !== undefined) {
    await reconcileContacts(customer.id, principal.user.id);
  }

  if (conflicted) {
    // Nothing is discarded silently: whoever made the edit that lost is told.
    await notifyEvent("field.customer_edit.overwritten", {
      message: {
        title: "An office edit was overwritten",
        body: `${principal.user.name} changed ${customer.name} from the field after an edit in the office. Both versions are kept — open the conflict log to compare.`,
        kind: "warn",
        href: `/crm/customers/${customer.id}`,
        mbosHref: "/notifications",
      },
      to: {
        previousEditor: before?.updatedById &&
          before.updatedById !== principal.user.id && {
            userId: before.updatedById,
            title: "Your edit was overwritten",
            body: `${principal.user.name} changed ${customer.name} from the field after you did. Both versions are kept — open the conflict log to compare.`,
            /* `warn` is the kind the bell colours; `warning` drew as ordinary. */
            kind: "warn",
            href: `/crm/customers/${customer.id}`,
            mbosHref: "/notifications",
          },
      },
      actorId: principal.user.id,
    });
    return {
      kind: "conflict",
      serverVersion: JSON.parse(JSON.stringify(before)) as Record<string, unknown>,
      resolution: "client_wins",
    };
  }

  return { kind: "accepted", value: { serverId: customer.id } };
}

/* ═══════════════════════════════════════════════════════ rejection follow-up */

/**
 * A rejected ORDER raises a task, because the salesman stood in the shop and
 * said the order was placed. A notification can be missed; a task on the list
 * cannot (PROTOCOL §6).
 */
export async function raiseRejectionTask(
  principal: MbosPrincipal,
  item: SyncItem,
  rejection: { code: string; message: string },
): Promise<void> {
  if (item.entityType !== "order") return;
  const customerId = customerIdOf(item);
  if (!customerId) return;

  /* ONCE per order. Handsets now resend refused records on their own every
     few hours, and the server judges each resend afresh — so an order that is
     still wrong is refused again, and without this every pass would put a
     second "ring back" on his list and a second bell on his phone. */
  const [already] = await db
    .select({ id: mbosTasks.id })
    .from(mbosTasks)
    .where(and(eq(mbosTasks.sourceType, "rejected_order"), eq(mbosTasks.sourceId, item.entityId)))
    .limit(1);
  if (already) return;

  const day = await today();
  await db
    .insert(mbosTasks)
    .values({
      id: gen("mbos_task"),
      title: "Ring back — an order was refused",
      description: rejection.message,
      assignedToUserId: principal.user.id,
      priority: "high",
      dueDate: day,
      customerId,
      status: "open",
      sourceType: "rejected_order",
      sourceId: item.entityId,
      createdById: principal.user.id,
      updatedById: principal.user.id,
    })
    .catch(() => {});

  await notifyEvent("field.order.refused", {
    message: { title: "An order was refused", body: rejection.message, kind: "warn", mbosHref: "/rejections" },
    to: { salesman: principal.user.id },
    actorId: principal.user.id,
  }).catch(() => {});
}

/**
 * The salesman's manager, told — as the event `key`, in its `slot`.
 *
 * Reports to, else the org chart, else platform admins with "No manager set"
 * (`managerOf`). `ownBody` is the manager's own wording where it says "you";
 * `body` is what anybody a rule adds reads.
 */
async function notifyManagers<K extends EventKey>(
  key: K,
  slot: SlotOf<K>,
  actorId: string,
  title: string,
  body: string,
  href = "/sales",
  ownBody?: string,
) {
  /* A manager working from the phone hears it there too. */
  const where = { href, mbosHref: "/notifications" };
  const { ids, missing } = await managerOf(actorId);
  /* Admins standing in read the onlooker's wording, never the one that says "you". */
  const theirs = missing ? `${body} ${NO_MANAGER}.` : (ownBody ?? body);
  await notifyEvent(key, {
    message: { title, body, kind: "info", ...where },
    to: { [slot]: ids.map((userId) => ({ userId, title, body: theirs, kind: "info", ...where })) } as never,
    actorId,
  }).catch(() => {});
}

/* ═════════════════════════════════════════════════════════ number allocation */

/** A prefix with a slash in it would break `split_part`, so it is refused. */
function seriesPrefix(configured: string, fallback: string): string {
  const cleaned = (configured ?? "").trim();
  if (!cleaned || cleaned.includes("/")) return fallback;
  return cleaned;
}

/**
 * `MBOS/26-27/0041`, allocated under an advisory lock held to the end of the
 * transaction that writes the row.
 *
 * Two salesmen offline must never produce the same number, which is exactly
 * why the number is not the identity — but two SYNCS landing in the same
 * second must not either, and nothing about a client id prevents that. The
 * lock is per series and per financial year, so an order and a receipt do not
 * queue behind each other.
 *
 * The highest number is read from the table rather than from a counter,
 * because a counter is a second place the truth lives and the two drift the
 * first time a row is inserted by anything else. It is read from the column
 * that MEANS the number — `orders.order_no`, `payment_receipts.receipt_no` —
 * rather than from `external_ref`, which is a shared scratch column that also
 * holds sheet keys and allocation-line keys and would one day hand out a
 * number already in use.
 */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const NUMBER_COLUMN = {
  orders: { table: "orders", column: "order_no" },
  payments: { table: "payment_receipts", column: "receipt_no" },
} as const;

async function allocateNumber(
  tx: Tx,
  prefix: string,
  fy: string,
  series: "orders" | "payments",
): Promise<string> {
  const { table, column } = NUMBER_COLUMN[series];
  const lockKey = `mbos:number:${series}:${prefix}:${fy}`;
  await tx.execute<Record<string, unknown>>(
    sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`,
  );

  const pattern = `${prefix}/${fy}/%`;
  const rows = await tx.execute<{ n: number }>(sql`
    select coalesce(max(split_part(${sql.raw(column)}, '/', 3)::bigint), 0)::int as n
      from ${sql.raw(table)}
     where ${sql.raw(column)} like ${pattern}
       and split_part(${sql.raw(column)}, '/', 3) ~ '^[0-9]+$'
  `);

  const next = Number(rows[0]?.n ?? 0) + 1;
  return `${prefix}/${fy}/${String(next).padStart(4, "0")}`;
}

/* ═══════════════════════════════════════════════════════════════ the timeline */

/**
 * The handset's half of the shared stream. The CRM writes its own half through
 * the same helper — see `lib/timeline.ts` — so the two cannot drift apart in
 * id shape, conflict handling or which column means what.
 */
async function writeTimeline(
  tx: TimelineWriter,
  event: {
    customerId: string;
    eventType: string;
    sourceRecordId: string;
    occurredAt: Date;
    actorUserId: string;
    summary: string;
  },
) {
  await writeTimelineEvent(tx, { ...event, sourceApp: "mbos" });
}

/* ═════════════════════════════════════════════════════════════ the health score */

/**
 * A derived cache, in exactly the sense `outstanding` and `slowPayer` are.
 * The rule lives in the pure engine; this is the data fetching, which is the
 * only reason it is not in `lib/engines`.
 */
export async function recomputeHealthScore(customerId: string): Promise<void> {
  const config = await getConfig();
  const day = await today();

  const [row] = await db.execute<{
    lastOrderDate: string | null;
    lastVisitDate: string | null;
    cycleDays: number;
    visitFrequencyDays: number | null;
    outstanding: string;
    recentValue: string;
    priorValue: string;
    billsTotal: number;
    billsLate: number;
    overdue: string;
    complaintsOpened: number;
    complaintsOpen: number;
    thirdParty: boolean;
  }>(sql`
    select c.last_order_date::text as "lastOrderDate",
           c.last_visit_date::text as "lastVisitDate",
           c.cycle_days as "cycleDays",
           c.visit_frequency_days as "visitFrequencyDays",
           c.outstanding as "outstanding",
           c.third_party as "thirdParty",
           -- What counts is lib/order-status.ts: three statuses spelled out here
           -- dropped an order once it was in transit or delivered, so a
           -- customer whose ERP orders had arrived read as buying less.
           coalesce((select sum(o.total_amount) from orders o
                      where o.customer_id = c.id
                        and ${orderCountsSql("o")}
                        and o.ordered_at >= now() - interval '90 days'), 0) as "recentValue",
           coalesce((select sum(o.total_amount) from orders o
                      where o.customer_id = c.id
                        and ${orderCountsSql("o")}
                        and o.ordered_at >= now() - interval '180 days'
                        and o.ordered_at <  now() - interval '90 days'), 0) as "priorValue",
           (select count(*)::int from bills b where b.customer_id = c.id) as "billsTotal",
           (select count(*)::int from bills b
             where b.customer_id = c.id and b.status = 'paid'
               and exists (select 1 from payments pm
                            where pm.bill_id = b.id and pm.paid_at > b.due_date)
           ) as "billsLate",
           coalesce((select sum(b.amount - b.paid_amount) from bills b
                      where b.customer_id = c.id
                        and b.due_date < ${day}::date
                        and b.amount > b.paid_amount), 0) as "overdue",
           (select count(*)::int from complaints cp
             where cp.customer_id = c.id
               and cp.created_at >= now() - interval '180 days') as "complaintsOpened",
           (select count(*)::int from complaints cp
             where cp.customer_id = c.id and cp.status <> 'resolved') as "complaintsOpen"
      from customers c
     where c.id = ${customerId}
  `);

  /* A third-party shop gets no automatic verdict. */
  if (!row || row.thirdParty) return;

  const facts: HealthFacts = {
    lastOrderDate: row.lastOrderDate,
    lastVisitDate: row.lastVisitDate,
    cycleDays: Number(row.cycleDays ?? 30),
    recentOrderValuePaise: Number(row.recentValue ?? 0),
    priorOrderValuePaise: Number(row.priorValue ?? 0),
    billsPaidLate: Number(row.billsLate ?? 0),
    billsTotal: Number(row.billsTotal ?? 0),
    overduePaise: Number(row.overdue ?? 0),
    outstandingPaise: Number(row.outstanding ?? 0),
    complaintsOpened: Number(row.complaintsOpened ?? 0),
    complaintsOpen: Number(row.complaintsOpen ?? 0),
    visitFrequencyDays: row.visitFrequencyDays == null ? null : Number(row.visitFrequencyDays),
  };

  const result = computeHealth(facts, config["mbos.health.componentWeights"], day);

  await db
    .update(customers)
    .set({
      healthScore: result.score,
      healthComponents: result.components,
      healthComputedAt: new Date(),
    })
    .where(eq(customers.id, customerId));
}

/* ═══════════════════════════════════════════════════════════════════ media */

export type MediaOutcome =
  | { ok: true; attachmentId: string; deduped: boolean }
  | { ok: false; status: number; error: string };

/**
 * One file, through the EXISTING attachment subsystem — `lib/storage.ts` and
 * the `attachments` table. MBOS does not build its own: the rules about what a
 * file may be, how big it is and who may open it are the same wherever a file
 * lands, and a second implementation is a second place for them to drift.
 *
 * `clientId` is the dedupe key, so a re-POST after a dropped connection is
 * resumable rather than a second copy of 840 KB of shop front. It is stored as
 * the attachment id, which makes the dedupe a primary-key lookup rather than a
 * column somebody has to remember to index.
 */
/**
 * WHAT A FIELD FILE HANGS OFF, in the vocabulary `attachments.parent_type`
 * speaks.
 *
 * The handset names its own tables — `attendance`, `visit`, `expense` — and
 * the enum names them `mbos_*`, except for a payment, which lands in the CRM's
 * own `payment_receipts` and so takes the CRM's own value. Mapping here rather
 * than renaming either side: the enum values are shared with the CRM, and the
 * handset's names are in an APK that cannot be recalled.
 *
 * An unrecognised name parents NOTHING rather than guessing. That is the state
 * every MBOS upload was already in, so it is no worse than before — and it is
 * visibly wrong the moment somebody looks, where a guess would file a
 * photograph under a parent whose `canRead` rules do not apply to it.
 */
const MBOS_PARENTS: Record<string, (typeof attachmentParentEnum.enumValues)[number]> = {
  attendance: "mbos_attendance",
  visit: "mbos_visit",
  expense: "mbos_expense",
  sample: "mbos_sample",
  task: "mbos_task",
  /* A shop front photographed while raising a lead. A lead IS a `customers`
     row, so `canRead` resolves this straight through the customer's scope. */
  lead: "mbos_lead",
  /* Not `mbos_payment`: a field collection is written into `payment_receipts`,
     the same table the CRM's own receipts use, so this is that parent and
     `canRead` resolves it through the customer exactly as it does for one
     captured at a desk. */
  payment: "payment_receipt",
  /*
   * THE ODOMETER PHOTOGRAPHS AND THE TICKET, which were being DELETED nightly.
   *
   * `mbos_travel_leg` has been in the attachment enum since the expense module
   * shipped and the handset has sent `parentType: 'travel_leg'` on every one of
   * these uploads — but this map never named it, so `storeMbosMedia` resolved
   * no parent and every file landed with `parent_id` null. `sweepOrphans`
   * selects exactly that past `attachments.orphanCleanupHours` and removes the
   * bytes: a meter photographed on Monday was gone on Tuesday. Until then it
   * was readable by its uploader alone, because `canRead` falls back to
   * "unbound and still the uploader's own" — so no approver had ever been able
   * to open one either.
   *
   * It is the same bug AGENTS.md already records for the whole MBOS media
   * subsystem, one parent type over, arriving with the module that was written
   * after the fix.
   */
  travel_leg: "mbos_travel_leg",
};

/**
 * BIND A FILE TO THE RECORD THAT NOW EXISTS.
 *
 * Media syncs AFTER its parent — that is the whole point of a separate queue —
 * so the handset uploads a photograph naming `parentId: 'pending'`, because at
 * the moment the camera closed the record it belongs to had not been written
 * yet. Something has to go back and say what it was, and until now nothing did:
 * the attachment kept the literal string `pending` as its parent for ever, so
 * `canRead` looked for a record with that id, found none, and refused the file
 * to everybody.
 *
 * Called from the handler that writes the parent, in the same pass, and
 * deliberately unable to fail it — the record is the thing that matters and a
 * photograph that stays unbound for another sync is recoverable. It is the
 * MBOS half of what `bindAttachments` does for the CRM's own forms.
 */
async function bindMbosMedia(
  attachmentId: string | null | undefined,
  parentType: (typeof attachmentParentEnum.enumValues)[number],
  parentId: string,
  /** Only the uploader's own file is bound — an id in a payload could name
      anybody's photograph, and binding it would move it under this record. */
  uploaderId: string,
): Promise<void> {
  if (!attachmentId) return;
  await db
    .update(attachments)
    .set({ parentType, parentId, updatedAt: new Date() })
    .where(and(eq(attachments.id, attachmentId), eq(attachments.uploadedById, uploaderId)))
    .catch(() => {});
}

/**
 * MAY THIS HANDSET FILE A PHOTOGRAPH UNDER THIS RECORD?
 *
 * `canRead` decides who may open a file FROM its parent, so the parent is a
 * permission: a selfie filed under somebody else's attendance day is read
 * under THEIR rules, and a shop front filed under a customer outside this
 * man's book is shown to whoever can see that customer. The handset named the
 * parent and nothing checked it.
 *
 *  - A record about a PERSON (a day, a visit, an expense, a sample, a task, a
 *    leg) must be his own — the column that names who made it.
 *  - A record about a CUSTOMER (a lead, a payment) must be in his book, the
 *    same `scopedCustomer` every write from a handset asks.
 *  - A record that does not exist YET is allowed, and it is the ordinary case:
 *    media syncs after its parent, and the literal `pending` is what a handset
 *    sends when the camera closed before the record was written. Nobody can
 *    pre-claim an id belonging to somebody else's future record — ids are
 *    minted on the handset that writes it.
 */
async function mayParentMedia(
  principal: MbosPrincipal,
  parentType: (typeof attachmentParentEnum.enumValues)[number],
  parentId: string,
): Promise<boolean> {
  const personal: Partial<Record<typeof parentType, { table: string; column: string }>> = {
    mbos_attendance: { table: "mbos_attendance_days", column: "user_id" },
    mbos_visit: { table: "mbos_visits", column: "salesman_id" },
    mbos_expense: { table: "mbos_expenses", column: "user_id" },
    mbos_sample: { table: "mbos_samples", column: "salesman_id" },
    mbos_task: { table: "mbos_tasks", column: "assigned_to_user_id" },
    mbos_travel_leg: { table: "mbos_travel_legs", column: "user_id" },
  };
  const own = personal[parentType];
  if (own) {
    const [row] = await db.execute<{ ownerId: string | null }>(sql`
      select ${sql.raw(own.column)} as "ownerId"
        from ${sql.raw(own.table)} where id = ${parentId} limit 1
    `);
    return !row || row.ownerId === principal.user.id;
  }

  const customerId =
    parentType === "mbos_lead"
      ? parentId
      : parentType === "payment_receipt"
        ? ((
            await db.execute<{ customerId: string }>(sql`
              select customer_id as "customerId" from payment_receipts where id = ${parentId} limit 1
            `)
          )[0]?.customerId ?? null)
        : null;
  if (parentType === "payment_receipt" && customerId === null) return true;
  if (customerId === null) return false;

  const [exists] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from customers where id = ${customerId}`,
  );
  if (Number(exists?.n ?? 0) === 0) return true;
  return (await scopedCustomer(principal, customerId)).ok;
}

export async function storeMbosMedia(
  principal: MbosPrincipal,
  input: {
    clientId: string;
    kind: string;
    /** The handset's own name for the table — see `MBOS_PARENTS`. */
    parentType?: string;
    parentId?: string;
    filename: string;
    bytes: Uint8Array;
  },
): Promise<MediaOutcome> {
  if (!/^mbos_[a-z_]+_[a-z0-9-]+$/i.test(input.clientId)) {
    return {
      ok: false,
      status: 400,
      error: "That is not a client id this app can store a file under.",
    };
  }

  const existing = await db
    .select({
      id: attachments.id,
      status: attachments.status,
      uploadedById: attachments.uploadedById,
      parentId: attachments.parentId,
    })
    .from(attachments)
    .where(eq(attachments.id, input.clientId))
    .limit(1);
  /*
   * AN ID IS NOT AN INVITATION TO OVERWRITE. The upsert below replaces the
   * bytes and re-parents the row, and the id is whatever the handset says it
   * is — so a handset naming somebody else's photograph would have replaced
   * their check-in selfie, their meter reading or their cheque with its own
   * file, under their name. A row somebody else uploaded is answered the way a
   * missing one is refused anywhere else: plainly, and without its contents.
   */
  if (existing.length && existing[0].uploadedById && existing[0].uploadedById !== principal.user.id) {
    return {
      ok: false,
      status: 409,
      error: "That file id is already taken by another upload. The handset should name a new one.",
    };
  }
  if (existing.length && existing[0].status === "available") {
    /*
     * THE BYTES ARE HERE; THE PARENT MAY NOT BE. A file first sent while its
     * record did not exist yet was filed under the literal `pending`, and a
     * later upload of the same file naming the REAL record used to return
     * here without looking — so it stayed under `pending`, which `canRead`
     * resolves to nothing and refuses to everybody. Re-parent it, under the
     * same check any first upload gets.
     */
    const named = input.parentType ? (MBOS_PARENTS[input.parentType] ?? null) : null;
    if (
      named &&
      input.parentId &&
      input.parentId !== "pending" &&
      (existing[0].parentId == null || existing[0].parentId === "pending") &&
      (await mayParentMedia(principal, named, input.parentId))
    ) {
      await db
        .update(attachments)
        .set({ parentType: named, parentId: input.parentId, updatedAt: new Date() })
        .where(eq(attachments.id, existing[0].id));
    }
    return { ok: true, attachmentId: existing[0].id, deduped: true };
  }

  const config = await getConfig();
  const maxBytes = config["attachments.maxSizeMb"] * 1024 * 1024;
  if (input.bytes.byteLength > maxBytes) {
    const mb = (input.bytes.byteLength / (1024 * 1024)).toFixed(1);
    return {
      ok: false,
      status: 413,
      error: `That file is ${mb} MB and the limit is ${config["attachments.maxSizeMb"]} MB. The handset should resize before queueing it.`,
    };
  }

  /* Validated on the BYTES. `.jpg` is three characters anyone can type, and
   * the declared MIME comes from the same untrusted place the name does. */
  const actual = sniffContentType(input.bytes);

  /* A voice note is the one upload that may be audio, and only that kind may
   * be. Nobody picks an audio file on a form — a handset records one — so the
   * permitted list is not widened for every attachment field in MahekOne to
   * carry this. */
  const isVoiceNote = input.kind === "voice_note";
  const accepted = isVoiceNote
    ? [...config["attachments.acceptedTypes"], ...ACCEPTED_AUDIO_TYPES]
    : config["attachments.acceptedTypes"];

  if (!actual || !accepted.includes(actual)) {
    return {
      ok: false,
      status: 415,
      error: actual
        ? `${input.filename} is a ${actual} file, which is not accepted here.`
        : `${input.filename} is not a file type MahekOne accepts, whatever it is named.`,
    };
  }

  try {
    const stored = await fileStorage.upload({
      key: `attachments/${input.clientId}`,
      body: input.bytes,
      contentType: actual,
    });

    /* The parent, which nothing was recording — see the note in
     * `api/mbos/media/route.ts`. A file with none is readable by its uploader
     * alone and is deleted by the nightly orphan sweep, so this pair of
     * columns is the difference between an attachment and a file with a
     * twenty-four-hour life. */
    const named = input.parentType ? (MBOS_PARENTS[input.parentType] ?? null) : null;
    /* Only a parent this person may file under. See `mayParentMedia`: a
       parent that does not exist YET is the ordinary case and is kept, and
       one that exists and is somebody else's is dropped rather than refusing
       the bytes — they are the only copy, and an unparented file is still
       readable by the man who took it until his own record binds it. */
    const allowed =
      named && input.parentId
        ? await mayParentMedia(principal, named, input.parentId)
        : false;
    const parentType = allowed ? named : null;
    const parentId = allowed ? input.parentId! : null;

    await db
      .insert(attachments)
      .values({
        id: input.clientId,
        filename: input.filename,
        storedRef: stored.ref,
        contentType: actual,
        sizeBytes: stored.sizeBytes,
        thumbnailRef: actual.startsWith("image/") ? stored.ref : null,
        /* Requirement 47. The same file uploaded twice is the commonest
           duplicate there is, and this is the only moment its bytes are here
           to be hashed. */
        contentHash: createHash("sha256").update(input.bytes).digest("hex"),
        status: "available",
        parentType,
        parentId,
        uploadedById: principal.user.id,
      })
      .onConflictDoUpdate({
        target: attachments.id,
        set: {
          storedRef: stored.ref,
          contentType: actual,
          sizeBytes: stored.sizeBytes,
          contentHash: createHash("sha256").update(input.bytes).digest("hex"),
          status: "available",
          /* Re-parented on a re-upload only where this one names a parent: a
             retry that has lost the name must not orphan a file that was
             already filed correctly. */
          ...(parentType ? { parentType, parentId } : {}),
          updatedAt: new Date(),
        },
      });

    /* The transcript, where this was speech. Deliberately AFTER the bytes are
     * safe and deliberately unable to fail the upload: the recording is the
     * only copy of what the customer actually said, and losing it because a
     * transcription provider was slow would be the worst trade in the app. A
     * failure leaves the audio stored and untranscribed, which is exactly the
     * state the handset already knows how to wait in. */
    if (isVoiceNote) {
      await transcribeVoiceNote(principal, input.clientId, actual, input.bytes).catch(
        () => {},
      );
    }

    return { ok: true, attachmentId: input.clientId, deduped: false };
  } catch (e) {
    return {
      ok: false,
      status: 503,
      error: `${input.filename} could not be stored: ${
        e instanceof Error ? e.message : "the store did not answer"
      }. The handset will try again.`,
    };
  }
}

/**
 * What was said in the shop, in writing.
 *
 * The handset keeps the audio until a transcript comes BACK — not merely until
 * the upload succeeded — so this closing of the loop is what lets a salesman's
 * phone let go of a recording. Nothing did it before: the bytes were refused
 * at the door for being audio at all, and had they been accepted there was
 * nothing here to transcribe them and no channel to return one.
 *
 * The same two providers the CRM's own dictation uses, through the same
 * function, so a deployment configures this once. Where neither is configured
 * the audio simply stays audio, and the visit says so rather than claiming a
 * note nobody wrote.
 */
async function transcribeVoiceNote(
  principal: MbosPrincipal,
  attachmentId: string,
  mediaType: string,
  bytes: Uint8Array,
): Promise<void> {
  const config = await getConfig();
  if (!config["voice.enabled"]) return;

  const [visit] = await db
    .select({ id: mbosVisits.id, transcript: mbosVisits.transcript })
    .from(mbosVisits)
    .where(eq(mbosVisits.voiceNoteId, attachmentId))
    .limit(1);

  /* No visit yet, or one somebody has already written a note onto by hand.
   * Media syncs after its parent, so the first is a race rather than a rule —
   * and re-transcribing on a re-upload would overwrite a corrected note. */
  if (!visit || visit.transcript) return;

  const heard = await transcribeSpeech({
    audio: bytes,
    mediaType,
    /* The recorder counted the seconds and the handset does not send them with
     * the file. Past Sarvam's 30-second ceiling this is simply wrong in the
     * safe direction: it routes to OpenAI, which is where a long recording was
     * going anyway. */
    seconds: config["voice.maxSeconds"],
    provider: config["voice.transcriptionProvider"],
    fallbackToOpenai: config["voice.fallbackToOpenai"],
    sarvamModel: config["voice.transcriptionModel"],
    openaiTranscriptionModel: config["voice.openaiTranscriptionModel"],
    languageModel: config["voice.languageModel"],
  });

  if (!heard.ok) return;

  await db
    .update(mbosVisits)
    .set({
      transcript: heard.english,
      transcriptIsAi: true,
      updatedAt: new Date(),
      updatedById: principal.user.id,
    })
    .where(eq(mbosVisits.id, visit.id));
}

/* ------------------------------------------------------------------ helpers */

function validationRejection(error: z.ZodError): Handled {
  const first = error.issues[0];
  const where = first?.path?.length ? ` (${first.path.join(".")})` : "";
  return {
    kind: "rejected",
    value: reject(
      "validation",
      `This record could not be saved: ${first?.message ?? "it is not the shape the server expects"}${where}. Nothing was written — correct it on the handset and send it again.`,
    ),
  };
}

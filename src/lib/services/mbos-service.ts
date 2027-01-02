import "server-only";
import { parseUpdateState, type UpdateState } from "@/lib/engines/update-standing";
import { taskContextSql } from "@/lib/services/task-link-service";
import { notConverted } from "../lead-action-window";
import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { holidayAppliesSql } from "@/lib/holiday-sql";
import { db } from "@/db";
import {
  appAccess,
  customers,
  mbosAttendanceDays,
  mbosDevices,
  notifications,
  users,
  type User,
} from "@/db/schema";
import { canDecideProspect } from "./prospect-verifier";
import {
  scopeForUser,
  scopedUserIds,
  type DataScope, scopedToUsers,} from "../access-control";
import type { Role } from "../role-levels";
import { getConfig } from "../config/store";
import { liveOlaKey } from "./ola-key-service";
import { remoteFor } from "./mbos-remote-service";
import type { RemotePayload } from "../engines/mbos-remote";
import { dictationAvailability } from "../dictation-requests";
import { visitAssistAvailability } from "../visit-assist-availability";
import { leadVoiceAvailability } from "../lead-voice-availability";
import { leadScanAvailability } from "../lead-scan-availability";
import {
  territoriesFor,
  territoryClause,
  type Territory,
} from "./territory-service";
import { territoryName } from "../territory-rules";
import { policyForDate, resolveSubject } from "./expense-policy-service";
import { policySetForUser } from "./expense-policy-set-service";
import { describeRule } from "../expense-rule-forms";
import { verifyPassword } from "../password";
import { findAccount, findAccountForCode, verifyOtp } from "./otp-service";
import { bearerFrom, verifyToken, signingKeyPresent } from "../mbos/token";
import { today } from "../recompute";
import { leaveGivenBackSql } from "../leave-given-back-sql";
import { addDays, addMonths, asDate, APP_TIMEZONE, monthKey, type BusinessDate } from "../business-date";
import { approvedAmountSql, decisionNoteSql, expenseStateSql, isAllowanceSql, paidPaiseSql } from "@/lib/expense-money-sql";
import { customerTargetsCreditedTo } from "./worklist-services";
import { bandFor } from "../engines/inactivity";
import { customerStatusLabel } from "../format";
import {
  leaveBalances as computeLeaveBalances,
  leaveDebitDays,
} from "../engines/leave";
import {
  LEAVE_LABELS,
  type LeaveType,
  type PullDelta,
  type TerritoryState,
} from "../mbos/types";
import { employeeLateral } from "../employee-link";
/* The Accounts ledger's own read. See `customerBills` — the handset must not
   have a second opinion about what a shop owes. */
import { listBills } from "./payment-service";
import { tourAdvanceSql } from "./tour-service";
import { activeScopesAndLists, geographyOf, ratesForCustomer } from "./price-list-service";
import { resolvePriceList } from "../engines/price-resolution";
import { phonePriceTables, phoneRateKey, type PhoneRateGroup } from "../engines/order-price-authority";
import {
  accountKey,
  clearSignInFailures,
  clientAddress,
  recordSignInFailure,
  signInRefusal,
} from "./sign-in-throttle";
/* What "did we sell anything" means, everywhere. See lib/order-status.ts: the
   eight money queries read it and a status list typed into a query is the half
   that drifts. */
import { orderCountsSql, orderDeliveredSql, orderValueSql, PURCHASE_STATUSES } from "../order-status";
import { nextPullCursorAt } from "../mbos/pull-cursor";
import { withoutResent, withoutResentLeads } from "./lead-tombstone-rules";
import { invoicedOrderCountSql } from "./invoiced-orders";
import { relationshipStageFor } from "../relationship-stage";
/* §3.4 — a commitment is a day AND a size, in one place. */
import { confirmedCommitmentSql } from "../lead-commitment";

/* ---------------------------------------------------------------------------
 * MBOS — every read the handset makes.
 *
 * Two things shape this file and nothing else does.
 *
 * **The scope is not this app's to invent.** A salesman's book is decided by
 * `ASSIGNED_TO_SQL`, the one definition every CRM list already reads, and the
 * user's scope comes from `scopeForUser` — the same function the cookie path
 * uses. A field app that filtered by `owner_id` on its own would show a book
 * the CRM would not have shown, and neither side would look wrong.
 *
 * **Internal notes are not in any payload here.** PROTOCOL §9 and brief §6.3:
 * a note that could leak is not on the device to leak. That is enforced by
 * this file never selecting `mbos_internal_notes` at all rather than by a
 * screen declining to draw it — a filter in the app is a filter somebody can
 * turn off, and the bytes would already be on the handset.
 * ------------------------------------------------------------------------- */

export type MbosPrincipal = {
  user: User;
  deviceId: string;
  role: "associate" | "manager" | "admin";
  scope: DataScope;
};

export type AuthFailure = {
  ok: false;
  status: number;
  code: string;
  error: string;
};

export type Authenticated = { ok: true; principal: MbosPrincipal };

/* ------------------------------------------------------------ the five checks
 *
 * PROTOCOL's sign-in, in order, each with its own sentence. The order is the
 * point: telling somebody "no territory assigned" when the real problem is
 * their password sends them to the wrong person, and telling them "wrong
 * password" when their account was closed sends them nowhere at all.
 * ------------------------------------------------------------------------- */

export type LoginCheckFailure = {
  ok: false;
  /** Which of the five it fell at — used for the status code, never shown. */
  step:
    | "unknown_user"
    | "bad_password"
    | "bad_otp"
    | "inactive"
    | "no_app_access"
    | "bootstrap_failed";
  error: string;
};

export type LoginCheckSuccess = { ok: true; user: User };

/** Minimum password length. A field handset types this on a phone keypad. */
const MIN_PASSWORD_LENGTH = 8;

/**
 * ONE ANSWER for "no such number" and "wrong password", word for word and
 * step for step. They used to differ — "No MahekOne account uses 98…" against
 * "That password is not right" — which made this screen a way to find out
 * which numbers belong to staff, the exact thing the WhatsApp-code endpoint
 * was written to refuse. `unknown_user` stays in the type for an older
 * handset that still names it.
 */
const NO_MATCH =
  "That number and password do not match an account that can use Mahek MBOS. Check both, or use Forgot password.";

export async function runLoginChecks(input: {
  mobile: string;
  password?: string;
  /** A WhatsApp code instead of the password — see `lib/services/otp-service.ts`. */
  otp?: string;
}): Promise<LoginCheckSuccess | LoginCheckFailure> {
  const identifier = input.mobile.trim();

  /* 1 — is this anybody? Work number OR email, because a salesman knows their
   * phone and the office knows their address, and one field takes both.
   *
   * THE SAME LOOKUP THE WHATSAPP CODE USES. This compared `users.phone` to the
   * typed digits exactly, while the code endpoint matched the last ten digits
   * of a normalised number — so an account stored as "+91 98200 11006" was
   * sent a code and then told by this function that no account used the
   * number it had just messaged. One lookup, `findAccount`, for both doors. */
  /* A password too short to be anybody's is refused BEFORE the account is
   * looked up, so its answer cannot depend on whether the account exists. */
  if (!input.otp && (input.password ?? "").length < MIN_PASSWORD_LENGTH) {
    return { ok: false, step: "bad_password", error: NO_MATCH };
  }

  // A code is asked for by the personal mobile alone, so it is verified against
  // the account that number names — the one `/api/mbos/auth/otp` sent it for.
  const user = input.otp && !input.password ? await findAccountForCode(identifier) : await findAccount(identifier);

  /* NOT FOUND AND NOT ALLOWED READ THE SAME, as they already do on the code
   * endpoint: a sign-in screen that answers "no account uses this number" for
   * one and "wrong password" for another is a way to find out which numbers
   * belong to staff. */
  if (!user) {
    return { ok: false, step: "bad_password", error: NO_MATCH };
  }

  /* 2 — does the password verify? */
  // A code proves the same thing a password does — it went to the HRMS
  // personal mobile on this account — so it takes the password's place in the same order of
  // checks, and every check after it still applies.
  if (input.otp && !input.password) {
    const verified = await verifyOtp(user.id, "login", input.otp);
    if (!verified.ok) return { ok: false, step: "bad_otp", error: verified.error };
  } else {
  const password = input.password ?? "";
  // The same count the web sign-in keeps, keyed on the same account: a phone
  // is not a second door with its own fresh allowance of guesses.
  const account = accountKey(user.id, identifier);
  const address = await clientAddress();
  const refused = await signInRefusal(account, address);
  if (refused) return { ok: false, step: "bad_password", error: refused };
  if (!(await verifyPassword(password, user.passwordHash))) {
    await recordSignInFailure(account, address);
    return { ok: false, step: "bad_password", error: NO_MATCH };
  }
  await clearSignInFailures(account);
  }

  /* 3 — is the account still open? Named separately from the password, because
   * a leaver typing their own correct password has not made a mistake and must
   * not be sent round the password loop. */
  if (!user.active) {
    return {
      ok: false,
      step: "inactive",
      error: `${user.name}'s MahekOne account has been closed. Ask your manager to reopen it — nothing on this handset is lost in the meantime.`,
    };
  }

  /* 4 — assigned territory. A salesman with no `field` grant has no book: the
   * app would open on an empty customer list with nothing saying why. */
  const [grant] = await db
    .select({ id: appAccess.id, role: appAccess.role })
    .from(appAccess)
    .where(and(eq(appAccess.userId, user.id), eq(appAccess.app, "field")))
    .limit(1);

  if (!grant) {
    return {
      ok: false,
      step: "no_app_access",
      error: `${user.name} has a MahekOne account but has not been given Mahek MBOS. Ask your manager to grant it.`,
    };
  }

  return { ok: true, user };
}

/* ------------------------------------------------------------ device binding */

export type DeviceOutcome =
  | { ok: true; deviceRowId: string; firstBind: boolean }
  | { ok: false; error: string };

/**
 * One active handset per person — by default, and now only by default.
 *
 * A shared handset is how one salesman's visits get attributed to another, and
 * a phone that left the company with a live session is a customer book
 * somebody else is carrying. So a second device is REFUSED rather than
 * silently allowed alongside the first — and the way back in is an admin
 * releasing the old row, which is a decision with a name against it.
 *
 * The override is `active = false` on the previous binding: releasing a device
 * is what an admin does, and this reads that rather than inventing a second
 * flag that could disagree with it.
 *
 * `mbos.devices.onePerPerson` can suspend the rule for a business that needs
 * to — see the note at the check itself. The rule that a handset belongs to
 * ONE employee is not part of that and cannot be switched off.
 */
export async function checkDeviceBinding(
  userId: string,
  deviceId: string,
): Promise<DeviceOutcome> {
  const [existingForDevice] = await db
    .select()
    .from(mbosDevices)
    .where(eq(mbosDevices.deviceId, deviceId))
    .limit(1);

  // The device id is unique across the table, so a handset somebody else is
  // ACTIVELY on is not this person's to sign in on. A RELEASED row is a
  // different fact: `releaseDevice` (Sales Dashboard → Handsets) exists
  // precisely so the physical phone can be handed to somebody else. Refusing
  // here regardless of `active` used to make that impossible — releasing the
  // old employee's row never actually freed the handset for a new one,
  // because this check never looked at `active` at all. The row for the new
  // employee is written by the ordinary `onConflictDoUpdate` below, which
  // already reassigns `userId` on a released row; this is the only change
  // needed to let it be reached.
  //
  // The message stays generic on purpose: whose account this handset is tied
  // to, and which screen releases it, are an admin's business rather than
  // the person holding the phone's — this is the one login refusal that is
  // never that person's own account or credential being wrong.
  if (existingForDevice && existingForDevice.active && existingForDevice.userId !== userId) {
    return {
      ok: false,
      error: "This handset can't be used to sign in right now. Contact your admin.",
    };
  }

  const otherActive = await db
    .select({ id: mbosDevices.id, deviceId: mbosDevices.deviceId })
    .from(mbosDevices)
    .where(and(eq(mbosDevices.userId, userId), eq(mbosDevices.active, true)));

  /*
   * ONE HANDSET PER PERSON IS A SETTING, NOT A CONSTANT.
   *
   * It is on by default and should usually stay on — the reasoning above is
   * still the reasoning. But it is a rule about how a business chooses to run
   * its field team rather than a fact about the data, and it was the one thing
   * in this file a manager could not change: a salesman whose phone broke on a
   * Tuesday had no way back in short of somebody with database access, because
   * the screen the refusal names does not exist yet. A rule with no way to
   * suspend it and no way to satisfy it is a rule people work around by
   * sharing a login, which is worse than the thing it was protecting against.
   *
   * Turning it off never lets somebody take over a handset registered to
   * ANOTHER employee — that check is above this one and is not configurable,
   * because it is about whose phone it is rather than how many they may hold.
   */
  const onePerPerson = (await getConfig())["mbos.devices.onePerPerson"];

  const conflicting = otherActive.filter((d) => d.deviceId !== deviceId);
  /*
   * ONLY HIS OWN ACTIVE HANDSET IS EXEMPT.
   *
   * The exemption was "any handset that already has a row", which takes in a
   * phone an admin RELEASED and another employee's old phone — so the rule
   * was bypassed by signing in on any handset that had ever been bound to
   * anybody, and the upsert below reactivated it beside the one he already
   * held. Re-signing in on the phone he is actively bound to is the only case
   * that is not a second handset.
   */
  const alreadyHisActive =
    !!existingForDevice && existingForDevice.active && existingForDevice.userId === userId;
  if (onePerPerson && conflicting.length && !alreadyHisActive) {
    return {
      ok: false,
      error:
        "You are already signed in on another phone. Ask your manager to release the old one, then sign in here.",
    };
  }

  return {
    ok: true,
    deviceRowId: existingForDevice?.id ?? "",
    firstBind: !existingForDevice,
  };
}

/* ---------------------------------------------------- authenticating a request */

/**
 * The bearer credential on every call but `/login`.
 *
 * Nothing is read from the token except who and which handset. Role, app
 * access and whether the account is still open are read from the database
 * every time, so moving somebody off the field app takes effect on their next
 * request rather than when their token happens to expire.
 */
export async function authenticate(
  request: Request,
): Promise<Authenticated | AuthFailure> {
  if (!signingKeyPresent()) {
    return {
      ok: false,
      status: 503,
      code: "not_configured",
      error:
        "Mahek MBOS sign-in is not switched on yet. Tell your manager — the office has to finish setting it up.",
    };
  }

  const verified = verifyToken(bearerFrom(request), "access");
  if (!verified.ok) {
    return {
      ok: false,
      status: 401,
      code: verified.reason,
      error:
        verified.reason === "expired"
          ? "This sign-in has expired. The app will refresh it and try again."
          : "Not signed in.",
    };
  }

  const principal = await loadPrincipal(verified.claims.sub, verified.claims.did);
  if (!principal.ok) return principal;
  await recordHeartbeat(
    verified.claims.did,
    reportedVersion(request),
    parseUpdateState(request.headers.get("x-mbos-update-state")),
    reportedClock(request),
  );
  return principal;
}

/**
 * The build a handset says it is running, from `x-mbos-app-version` — the same
 * label the sign-in sends ("1.15.0 (21) · a1b2c3d4"). Null where the build is
 * too old to send it, or sent something that is not a label: it is free text
 * from a device, so it is trimmed, capped and stripped before it is stored.
 */
export function reportedVersion(request: Request): string | null {
  const header = request.headers.get("x-mbos-app-version");
  if (!header) return null;
  /* Percent-encoded since SDK 57, whose fetch refuses the label's middle dot
     in a header; a build before that sends it raw, and a raw label has no
     `%` in it, so decoding leaves it exactly as it was. */
  let raw = header;
  try {
    raw = decodeURIComponent(header);
  } catch {
    /* A stray `%` from a device — store what it sent. */
  }
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
  return clean || null;
}

/**
 * EVERY HANDSET REQUEST IS A HEARTBEAT, and it carries the build.
 *
 * The version used to be written at sign-in and nowhere else, so a phone that
 * took a new APK or an over-the-air update went on showing the build it signed
 * in with until somebody signed out — which nobody does. The handset now sends
 * its label on every request and syncs the moment it launches, so the first
 * sync after an upgrade is what moves `app_version`, and
 * `app_version_changed_at` says when.
 *
 * Throttled to one write per device per 15 seconds unless the version moved:
 * a busy handset makes several requests a minute and the row only needs to be
 * right to the quarter-minute. It never fails the request it rides on — a
 * heartbeat that could refuse a sync would cost the work to record a time.
 */
/**
 * THE PHONE'S CLOCK, as it read when it sent this request: `x-mbos-clock`,
 * epoch milliseconds. Phone minus server is the error every fix, punch and
 * visit from that phone carries, and `home-time-service.ts` corrects by it.
 * Anything that is not a plausible instant is dropped rather than stored — a
 * header is whatever somebody chose to send.
 */
export function reportedClock(request: Request): number | null {
  const header = request.headers.get("x-mbos-clock");
  if (!header || !/^\d{12,14}$/.test(header.trim())) return null;
  const phone = Number(header.trim());
  const skew = phone - Date.now();
  /* More than a year out is not a clock, it is garbage. */
  if (!Number.isFinite(skew) || Math.abs(skew) > 366 * 86_400_000) return null;
  return Math.max(-2_147_000_000, Math.min(2_147_000_000, Math.round(skew)));
}

export async function recordHeartbeat(
  deviceId: string,
  version: string | null,
  /** What the phone last decided about the update on offer, when it says. */
  updateState: UpdateState | null = null,
  /** Phone minus server, from `x-mbos-clock` — see `reportedClock`. */
  clockSkewMs: number | null = null,
): Promise<void> {
  const stateJson = updateState ? JSON.stringify(updateState) : null;
  try {
    await db.execute(sql`
      update mbos_devices set
        last_request_at = now(),
        update_state = coalesce(${stateJson}::jsonb, update_state),
        update_state_at = case when ${stateJson}::text is null then update_state_at else now() end,
        clock_skew_ms = coalesce(${clockSkewMs}::int, clock_skew_ms),
        clock_skew_at = case when ${clockSkewMs}::int is null then clock_skew_at else now() end,
        app_version_reported_at = case when ${version}::text is null then app_version_reported_at else now() end,
        app_version_changed_at = case
          when ${version}::text is not null and app_version is distinct from ${version}::text then now()
          else app_version_changed_at end,
        app_version = coalesce(${version}::text, app_version)
      where device_id = ${deviceId}
        and (last_request_at is null
             or last_request_at < now() - interval '15 seconds'
             or (${version}::text is not null and app_version is distinct from ${version}::text)
             or (${stateJson}::jsonb is not null and update_state is distinct from ${stateJson}::jsonb))`);
  } catch (e) {
    console.warn("[mbos] heartbeat not recorded", e);
  }
}

export async function loadPrincipal(
  userId: string,
  deviceId: string,
  /** Off only for the office applying a held record on the salesman's behalf
      (`mbos-held-service`): the phone that sent it may have been released
      since, and the record is still his. Every request from a phone asks. */
  opts: { requireDevice?: boolean } = {},
): Promise<Authenticated | AuthFailure> {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) {
    return { ok: false, status: 401, code: "unknown_user", error: "Not signed in." };
  }
  if (!user.active) {
    return {
      ok: false,
      status: 403,
      code: "inactive",
      error: `${user.name}'s account has been closed. Ask your manager to reopen it.`,
    };
  }

  const [grant] = await db
    .select({ id: appAccess.id, role: appAccess.role })
    .from(appAccess)
    .where(and(eq(appAccess.userId, user.id), eq(appAccess.app, "field")))
    .limit(1);
  if (!grant) {
    return {
      ok: false,
      status: 403,
      code: "no_app_access",
      error: "Mahek MBOS has been taken off this account. Ask your manager.",
    };
  }

  const [device] = await db
    .select()
    .from(mbosDevices)
    .where(eq(mbosDevices.deviceId, deviceId))
    .limit(1);
  if (opts.requireDevice !== false && (!device || device.userId !== user.id || !device.active)) {
    return {
      ok: false,
      status: 403,
      code: "device_released",
      error:
        "This phone has been released from your account. Sign in again.",
    };
  }

  /*
   * `mine` explicitly: A HANDSET IS ONE PERSON WALKING ONE BEAT.
   *
   * The narrowing preference is a cookie and a handset has no cookie jar, so
   * this argument is the whole of the answer rather than a default somebody
   * can move. It used to say `team` on the reasoning that a manager on the
   * field app should see their team — and for a manager that was arguable,
   * but `scopeForUser` does not honour the preference for an ADMIN at all:
   * that branch returns `all` before the narrowing is read. So the one admin
   * holding `field` was handed the entire company — 5,915 customers — onto a
   * phone, where the customer list rendered every one of them and stopped
   * responding.
   *
   * Scope is the right place to fix that rather than the screen, because
   * every MBOS screen is personal in the same way: my day, my visits, my
   * customers, my performance, my pay. There is no screen on this app that a
   * team-wide answer makes better, and a field handset is the one client
   * where the cost of a wide answer is paid in battery, bandwidth and a book
   * nobody can scroll.
   *
   * Still the ONE `scopeForUser` — an argument to it, not a second reading of
   * what "mine" means. `accounts` is unaffected: that branch answers `all`
   * before any preference is read, and no accounts user holds `field`.
   */
  /*
   * AND THE `field` HAT, not the widest level the account holds anywhere.
   *
   * With no hat `scopeForUser` falls back to `users.role`, which is the widest
   * level held in ANY app — so a salesman made a manager of Reports, or of
   * the CRM, signed into his handset as a manager: `territoryExempt` waved him
   * past the allocation rule and handed him the whole book, and the document
   * library opened what is tagged for managers. The handset is the field app
   * and nothing else, so the level is the one on THAT grant — the same reading
   * `levelInApp` gives, from the row already in hand. A grant with no level is
   * an associate's.
   */
  const ctx = await scopeForUser(user, "mine", {
    app: "field",
    role: (grant.role ?? "associate") as Role,
  });
  return {
    ok: true,
    principal: { user, deviceId, role: ctx.role, scope: ctx.scope },
  };
}

/* -------------------------------------------------------------- the cursor */

/**
 * Opaque to the client, and deliberately so: it is a server-received
 * timestamp, and a handset that could read it would be tempted to construct
 * one from its own clock — which PROTOCOL §7 says is wrong and its owner can
 * set.
 */
export function encodeCursor(at: Date): string {
  return Buffer.from(`v1:${at.toISOString()}`).toString("base64url");
}

export function decodeCursor(cursor: string | null | undefined): Date | null {
  if (!cursor) return null;
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    if (!raw.startsWith("v1:")) return null;
    const at = new Date(raw.slice(3));
    return Number.isNaN(at.getTime()) ? null : at;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------- the config */

/** The approved pin and any waiting proposal, in the shape the handset reads. */
async function homePinForHandset(userId: string): Promise<{
  approved: { id: string; lat: number; lng: number; landmark: string | null; approvedAt: number } | null;
  pending: { id: string; proposedAt: number } | null;
  refused: { id: string; note: string | null; decidedAt: number } | null;
}> {
  const rows = (await db.execute<{
    id: string; lat: number; lng: number; landmark: string | null; status: string;
    proposedAt: string; decidedAt: string | null; note: string | null;
  }>(sql`
    select id, lat, lng, landmark, status,
           proposed_at as "proposedAt", decided_at as "decidedAt", decision_note as note
      from mbos_home_pins
     where user_id = ${userId}
       and status in ('approved', 'pending', 'refused')
     order by proposed_at desc
     limit 5
  `)) as unknown as {
    id: string; lat: number; lng: number; landmark: string | null; status: string;
    proposedAt: string; decidedAt: string | null; note: string | null;
  }[];
  const approved = rows.find((r) => r.status === "approved") ?? null;
  const pending = rows.find((r) => r.status === "pending") ?? null;
  /* A refusal is news only until something newer was proposed. */
  const newest = rows[0] ?? null;
  const refused = newest?.status === "refused" ? newest : null;
  return {
    approved: approved
      ? { id: approved.id, lat: approved.lat, lng: approved.lng, landmark: approved.landmark, approvedAt: new Date(approved.decidedAt!).getTime() }
      : null,
    pending: pending ? { id: pending.id, proposedAt: new Date(pending.proposedAt).getTime() } : null,
    refused: refused ? { id: refused.id, note: refused.note, decidedAt: new Date(refused.decidedAt!).getTime() } : null,
  };
}

/**
 * What the handset is allowed to know about configuration: every `mbos.*` key,
 * plus `products.priceSource` — which is not an MBOS setting but decides
 * whether the order form may show a value at all, and a handset that guessed
 * would put a confident wrong figure in front of a customer.
 */
export async function mbosConfigPayload(userId?: string): Promise<Record<string, unknown>> {
  const config = (await getConfig()) as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    /*
     * `leads.` as well as `mbos.`, and the prefix test is why it had to be
     * said out loud.
     *
     * The funnel's settings were named for the FEATURE rather than for the app
     * — `leads.suspectMaxVisits`, `leads.prospectReasons`, `leads.lostReasons`
     * — because the console reads them too. This loop sent only `mbos.*`, so
     * none of them reached a handset: the phone fell back to the defaults
     * compiled into it, and a manager who changed the suspect window on the
     * Settings screen changed it in the office and nowhere else. Silent in both
     * directions, since a defaulted value is a plausible value.
     *
     * The salesman is the person those settings are actually about, so they go
     * where he is.
     */
    if (key.startsWith("mbos.") || key.startsWith("leads.")) out[key] = value;
  }
  /* ONE CAP, under both names — `leads.suspectMaxVisits` is retired and the
     handset's lead record still reads it by that name. */
  out["leads.suspectMaxVisits"] = config["mbos.leads.maxSuspectVisits"];
  out["products.priceSource"] = config["products.priceSource"];
  /* The working week, so the leave form counts the days the balance is
     debited by. Without it the phone counted calendar days: Friday to Monday
     read as four there and was debited as two here. */
  out["workingDay.workingDays"] = config["workingDay.workingDays"];
  /* How money is received, so the collection form offers the office's list
     rather than four literals typed into a screen — a mode accounts add is one
     a salesman can record the same day. Which modes carry a date written on
     the instrument rides with it, so the form asks for a date exactly where
     accounts will want one. Which modes demand a reference goes too, for the
     form to say so — never to refuse, since that rule is for whoever asserts
     the money ARRIVED, and a salesman is repeating what a customer said (see
     `payments.referenceRequiredModes`). The phone drops the two desk-only modes
     itself (`DESK_ONLY_MODES`), because the list is the office's whole one. */
  out["payments.modes"] = config["payments.modes"];
  out["payments.datedModes"] = config["payments.datedModes"];
  out["payments.referenceRequiredModes"] = config["payments.referenceRequiredModes"];
  /* The upload ceiling, so a PDF too large to accept is refused at the moment
     it is picked — with the salesman looking — rather than failing in the
     media queue hours later where nobody will ever see why. */
  out["attachments.maxSizeMb"] = config["attachments.maxSizeMb"];

  /*
   * THE MAP KEY, and it is the one credential that goes down this wire.
   *
   * The handset draws the same maps the console does and must ask Ola for the
   * same tiles — a key that never left the server could not load a single
   * street. It is the exception `lib/secrets.ts` already names for the browser,
   * one client further out, and the caveat is written there: a browser key is
   * restricted to a domain and a phone has none, so a separate revocable key
   * with a spend cap is the honest mitigation.
   *
   * It goes only to a device that has already authenticated as a bound handset
   * — this payload is behind the MBOS bearer token — which is the most this
   * side can do about it.
   *
   * Absent where no key is set, and the map screens draw nothing rather than a
   * grey rectangle: a map that fails when opened is worse than one never
   * offered, which is the same rule the microphone follows.
   */
  /* THE LIVE KEY AT THE MOMENT THE PULL IS ANSWERED. A handset cannot fail
     over any more than a browser can — the key is baked into what it has
     already cached, and MapLibre asks Ola for tiles without going through us —
     so what it gets is whichever key is in force on its NEXT pull, which on a
     phone syncing through the day is minutes rather than a session. */
  const mapKey = await liveOlaKey()
    .then((r) => r.key)
    .catch(() => null);
  if (mapKey) out["maps.olaKey"] = mapKey;

  /*
   * WHETHER A MICROPHONE MAY BE DRAWN, and how long it may listen for.
   *
   * The CRM asks `/api/dictate` at the moment it draws one, which is right for
   * a browser and useless here: a salesman opens the expenses form in a godown
   * with no bars, and a screen that had to ask a server whether it may offer a
   * button would offer none exactly where speaking beats typing most. So the
   * answer rides down on the pull like every other threshold and is read from
   * the local cache.
   *
   * What crosses is the ANSWER, never the question. None of the `voice.*`
   * settings go down this wire and neither do the keys behind them — unlike
   * the map key above, which the handset must spend itself, nothing on a phone
   * calls a transcription provider directly. A handset has no use for a model
   * name and no business holding one; what it needs is whether to draw the
   * mic, when to stop recording, and whether Tighten and Rewrite are worth
   * showing.
   *
   * CAUGHT, like the map key above, and for a reason worth stating: this is a
   * settings read and a secrets read, and it sits inside the payload that
   * bootstraps a handset. A throw here would not disable dictation, it would
   * fail the bootstrap — and a failed bootstrap is a salesman signed in
   * against an empty database with a full day in front of him. The worst this
   * may cost is a microphone that is not drawn.
   */
  const dictation = await dictationAvailability().catch(() => null);
  out["mbos.ai.dictation"] =
    dictation?.available === true
      ? {
          available: true,
          maxSeconds: dictation.maxSeconds,
          maxSizeMb: dictation.maxSizeMb,
          canRefine: dictation.canRefine,
        }
      : { available: false, reason: dictation?.available === false ? dictation.reason : "unknown" };

  /*
   * WHETHER TO DRAW THE VISIT ASSISTANT, for the same reason as the microphone
   * above: the answer rides down with the pull rather than being asked for
   * while a salesman stands in a shop. The ANSWER crosses and nothing behind
   * it — no model name, no key. Caught for the same reason too: a settings
   * read failing must cost a button, never the bootstrap.
   */
  const visitAssist = await visitAssistAvailability().catch(() => null);
  out["mbos.ai.visitAssistant"] = { available: visitAssist?.available === true };

  /*
   * WHETHER TO DRAW THE SCAN BUTTON on the New lead form, and how many photos
   * it takes — an answer, like the two above, and caught for the same reason.
   */
  const leadScan = await leadScanAvailability().catch(() => null);
  out["mbos.ai.leadScan"] =
    leadScan?.available === true
      ? { available: true, maxImages: leadScan.maxImages }
      : { available: false };

  /*
   * WHETHER TO OFFER "SPEAK ABOUT THE SHOP" on the same form — an answer like
   * the three above, and caught for the same reason.
   */
  const leadVoice = await leadVoiceAvailability().catch(() => null);
  out["mbos.ai.leadVoice"] = { available: leadVoice?.available === true };

  /*
   * HIS OWN HOME PIN, and nobody else's: the approved one the phone measures
   * against, and whether a proposal is waiting. ALWAYS sent, null included —
   * the handset upserts keys, so a pin a manager refused or replaced has to
   * arrive as its new answer or the phone would go on believing the old one.
   * Caught: a settings read failing must never fail the bootstrap.
   */
  if (userId) out["mbos.me.homePin"] = await homePinForHandset(userId).catch(() => null);

  return out;
}


/* ------------------------------------------------- the expense policy, sent */

/**
 * The policy this person is under, as the rules his own copy of the engine
 * will read, plus the same rules in English for the screen that shows them.
 *
 * Sent NARROWED to his grade and to nothing else — a policy carries every
 * grade's hotel ceiling and putting all of them on a handset is putting
 * somebody else's allowance on a device in a market. The narrowing keeps the
 * qualifier on each rule, because the engine still matches on it and a rule
 * stripped of its qualifier would apply to a city class it was never meant for.
 */
async function expensePolicyFor(userId: string, onDate: string) {
  const [policy, subject, set] = await Promise.all([
    policyForDate(onDate, userId),
    resolveSubject(userId, null),
    policySetForUser(userId),
  ]);
  const guidelines = set.guidelines;
  if (!policy) return null;

  const mine = policy.rules.filter(
    (r) => r.grade === null || r.grade === subject.grade,
  );

  return {
    policyId: policy.id,
    versionNo: policy.versionNo,
    effectiveFrom: policy.effectiveFrom,
    effectiveTo: policy.effectiveTo,
    grade: subject.grade,
    cityClass: subject.cityClass,
    rules: mine as unknown[],
    /* The policy's written guidelines first, then a sentence per rule — the
       handset draws this list as it comes, so no new APK is needed. */
    sentences: [...guidelines, ...mine.map((r) => describeRule(r))],
  };
}

/** Every mode a leg may name. Read, never a literal on the handset. */
async function travelModeRows() {
  return db.execute<{
    key: string;
    label: string;
    sortOrder: number;
    reimbursementKind: string;
    requiresOdometer: boolean;
    requiresTicket: boolean;
    scope: string;
  }>(sql`
    select key, label, sort_order as "sortOrder",
           reimbursement_kind as "reimbursementKind",
           requires_odometer as "requiresOdometer",
           requires_ticket as "requiresTicket",
           scope
      from mbos_travel_modes
     where active
     order by sort_order asc
  `);
}

/* ------------------------------------------------------------- the payloads */

function scopeIn(ids: string[] | null) {
  return scopedToUsers(ids);
}

/**
 * THE SHOPS THIS SALESMAN IS ASSIGNED TO SELL TO — by his account, never by
 * his name.
 *
 * `scopedToUsers` answers "whose book" through `ASSIGNED_TO_SQL`, and for a
 * LEAD that is the owner: a lead a telecaller owns and a field salesman works
 * would never reach the salesman's handset through it. The sales seat
 * (`sales_am_id`) is who sells to the shop, so the handset adds it here.
 *
 * This used to match `customers.sales_person_name` — text off the party sheet
 * — against his login name, his HRMS name and every old spelling of it. Owner's
 * rule, 2026-11-18: a person is their account, and a name decides nothing.
 * The sheets are retired, every named salesman's seat was filled from his
 * name (659 leads), and on prod the two answers were measured shop for shop
 * before the swap: nobody lost one, and the 17 gained were shops already
 * assigned to the person under a region label or no name at all.
 *
 * MBOS ONLY, deliberately, as the name match was: the CRM's lists keep
 * `scopedToUsers` exactly as it is.
 */
function salesSeatOf(ids: string[]) {
  return inArray(customers.salesAmId, ids);
}

/**
 * WHOSE BOOK, AS A CLAUSE — the security half of `customerIdsInScope`, for a
 * caller asking about one customer rather than listing them all.
 *
 * Exported for the sync handlers' `scopedCustomer`, which used to ask
 * `scopedToUsers` alone. The pull sends the shops `salesSeatOf` adds — the
 * ones this salesman is the sales seat on — and the write
 * path refused every one of them, so a salesman could see a shop on his phone,
 * walk in, take an order, and have it come back "not in your territory". One
 * clause, so what a handset is sent and what it may write cannot disagree.
 *
 * Undefined is unrestricted, exactly as `scopedToUsers(null)` is.
 */
export function principalBookClause(principal: MbosPrincipal): SQL | undefined {
  const ids = scopedUserIds(principal.scope);
  return ids === null ? undefined : or(scopeIn(ids), salesSeatOf(ids));
}

/** The customer ids this principal may see. Every other query filters on it. */
export async function customerIdsInScope(
  principal: MbosPrincipal,
): Promise<string[]> {
  /*
   * WHO MAY SEE IT, AND WHERE HE WORKS — two clauses doing two different jobs,
   * and they are ANDed rather than folded together.
   *
   * The first is the security boundary and is main's: the three seats decide
   * whose book a record is in, `salesSeatOf` adds the shops he is the sales
   * seat on, and `null` short-circuits BEFORE the `or` because
   * `scopeIn(null)` is `undefined` — Drizzle drops an undefined operand, so
   * `or(undefined, salesSeatOf…)` would collapse to the seat match alone and NARROW
   * an admin to it, which is the opposite of what null means.
   *
   * The second is the territory, and it can only ever REMOVE rows from what the
   * first allows. Nobody is given sight of another salesman's customer by being
   * allocated a city. `territoryClauseFor` answers undefined where nothing is
   * allocated and `and()` drops it, so a person with no territory keeps the
   * whole book they had — allocating cities to eight people and forgetting the
   * ninth must not empty her handset.
   *
   * `and(undefined, undefined)` is undefined, so an admin with no territory is
   * still unrestricted. Both null-handling rules survive the pairing.
   */
  const visible = principalBookClause(principal);

  /*
   * NO TERRITORY, NO BOOK — and the short-circuit is here rather than in the
   * clause so the territory is never asked at all. (His own field-created
   * shops are the one exception, below.)
   *
   * Who this applies to is the whole of the carve-out below: a field salesman
   * works a beat somebody allocates him, and an unallocated one carrying five
   * thousand shops is the failure this reverses. A MANAGER or an ADMIN on a
   * handset is not walking a beat — the console is oversight, their scope has
   * already answered the question, and emptying their phone for want of an
   * allocation nobody would think to make reads as a broken sync rather than
   * as a rule. `role` is the level on the FIELD grant (see `loadPrincipal`) —
   * a manager of some other app walking a beat is a salesman here — so this
   * is the same answer `scopeForUser` gave a line earlier rather than a second
   * reading of it.
   *
   * The emptiness is NAMED, never silent: `mbosTerritoryState` puts the reason
   * on the handset and the team screen counts who it has switched off. An
   * empty book that says why is a question; one that does not is a fortnight
   * of somebody assuming the sync is broken.
   */
  const exempt = territoryExempt(principal);
  const territories = await territoriesFor(principal.user.id);

  /*
   * HIS OWN FIELD-CREATED SHOPS STAY IN HIS BOOK whatever their address says.
   *
   * A shop added from the handset arrives with whatever town he typed and, on
   * older builds, no state at all — so under a state-or-city allocation it
   * matched nothing, the pull's `bookIds` left it out, and the handset's
   * reconcile deleted the shop he had created thirty seconds earlier, with his
   * orders still pointing at it. The territory is a narrowing and never a
   * permission (see above), so letting the creator keep the row he created
   * widens nobody's sight beyond what `visible` already allows.
   */
  const ownFieldShops = and(eq(customers.leadSource, "mbos"), eq(customers.ownerId, principal.user.id));

  /*
   * AND WITH NO TERRITORY AT ALL, his own field shops are the whole book.
   *
   * This short-circuited to `[]` before the clause above was ever built, so a
   * salesman with no area who added a shop at a counter — which the shop form
   * allows, because the order is in his hand — had it deleted by the reconcile
   * on the very pull that answered the create, his orders pointing at nothing.
   * Only the creator clause is asked, still inside `visible`, so nothing about
   * "no territory, no book" widens: he holds the shops he made and nothing else.
   */
  if (!exempt && !territories.length) {
    const own = await db
      .select({ id: customers.id })
      .from(customers)
      .where(and(isNull(customers.deletedAt), visible, ownFieldShops));
    return own.map((r) => r.id);
  }

  const territory = territories.length ? or(territoryClause(territories), ownFieldShops) : undefined;

  // A lead in the trash is in nobody's book — on top of both clauses above,
  // because the "named by" arm can admit what the scope arm leaves out.
  const rows = await db
    .select({ id: customers.id })
    .from(customers)
    .where(and(isNull(customers.deletedAt), visible, territory));
  return rows.map((r) => r.id);
}

/**
 * WHY THE BOOK IS THE SIZE IT IS, in the shape the handset renders.
 *
 * Sent so the Customers tab can tell an empty book apart from a switched-off
 * one. Those are different facts about somebody's day and no screen may draw
 * them alike: "nothing in your book yet" sends a salesman to ask why nobody has
 * given him shops, and "no area has been allocated to you" sends him to the one
 * person who can fix it.
 *
 * `allocated` is the answer, `places` is what to print, and `exempt` says the
 * rule does not apply to this principal at all — a manager whose handset is
 * empty for want of customers must not be told to go and ask for a territory.
 */
/** The same, for a caller holding a principal and no list. */
export async function territoryStateFor(
  principal: MbosPrincipal,
): Promise<TerritoryState> {
  return mbosTerritoryState(principal, await territoriesFor(principal.user.id));
}

/**
 * WHO TERRITORY DOES NOT NARROW WHEN NOTHING IS ALLOCATED — a manager or an
 * admin. One definition, read by the book, the state the handset is sent and
 * the lead gate, so the three cannot disagree about one person.
 */
export function territoryExempt(principal: MbosPrincipal): boolean {
  return principal.role === "admin" || principal.role === "manager";
}

export function mbosTerritoryState(
  principal: MbosPrincipal,
  territories: Territory[],
): TerritoryState {
  const exempt = territoryExempt(principal);
  const working = territories.filter((t) => t.kind !== "region");
  return {
    allocated: working.length > 0,
    exempt,
    areas: territories.map((t) => ({ kind: t.kind, value: t.value, parent: t.parent ?? null })),
    /* The narrowest name of each branch, which is what somebody recognises:
       "Pune" rather than "Maharashtra, Pune" on a chip a phone has to fit. */
    places: [...new Set(working.map(territoryName))].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * HIS BOOK BEFORE TERRITORY IS APPLIED — the two seats and the party sheet.
 *
 * Exported for one caller: the action that changes where somebody works has to
 * know which shops LEAVE the handset, and that is this set narrowed by the old
 * territory minus the same set narrowed by the new one. Computing it from the
 * whole `customers` table instead would tombstone thousands of shops that were
 * never on the phone.
 *
 * It takes a user id rather than a principal because the office is holding
 * neither a device nor a session for the person it is reallocating.
 */
export async function bookIdsIgnoringTerritory(userId: string): Promise<string[]> {
  const rows = await db
    .select({ id: customers.id })
    .from(customers)
    .where(and(isNull(customers.deletedAt), or(scopeIn([userId]), salesSeatOf([userId]))));
  return rows.map((r) => r.id);
}

export type BootstrapPayload = {
  serverTime: number;
  cursor: string;
  /** Why the book is the size it is. See `TerritoryState`. */
  territory: TerritoryState;
  user: {
    id: string;
    name: string;
    /* Null where somebody signs in with a work number alone — which on a
       handset is most of them. `mbos-app/src/sync/api.ts` has typed this
       nullable since it was written, so the wire needed nothing; it was only
       ever the server insisting on a value it could not always have. */
    email: string | null;
    phone: string | null;
    role: string;
    initials: string;
  };
  device: { deviceId: string };
  customers: unknown[];
  products: unknown[];
  /**
   * Today's route and tomorrow's, as flat stops.
   *
   * It was `journey: { today, tomorrow }` and the handset reads `journeyStops`
   * — so the plan was built, sent, and applied by nothing. The split is not
   * needed either: every screen there asks for a `planDate`, which is on each
   * row, and a grouping by two fixed days cannot answer "the day after
   * tomorrow" the moment somebody plans one.
   */
  journeyStops: unknown[];
  /**
   * The days themselves, and how far each has got in being agreed.
   *
   * The stops channel above carries a day only once it is PLANNED, so without
   * this a fresh sign-in showed nothing on the Journey tab — no day to agree,
   * no day to pick shops for, no history — and the delta could not make it up
   * afterwards, being gated on `updated_at`: a day proposed before this
   * handset signed in and never touched again would arrive on no pass ever.
   */
  planDays: unknown[];
  /** In force today. See `priceListRows` — the handset replaces it wholesale. */
  priceList: unknown[];
  /**
   * Which shops' rates are filed under a key other than their tag — shops on a
   * tag split across office price lists, or untagged shops a list resolves
   * for — and which products their list prints a dash for. Both replaced
   * wholesale. See `phonePriceTables`. Optional: an older server sends neither.
   */
  priceKeys?: { customerId: string; priceKey: string }[];
  priceUnoffered?: { priceKey: string; productId: string }[];
  /**
   * ORDERED, NOT YET INVOICED, per billing party — open field and CRM orders
   * (pending approval or approved, not yet on a bill) inside
   * `mbos.credit.openOrderWindowDays`, in paise. Sent whole every pass; the
   * handset zeroes what is not listed. See `openOrderedFor`.
   */
  openOrdered?: { customerId: string; paise: number }[];
  /**
   * The office's word on each receipt HE reported — reported, held,
   * confirmed, rejected or reversed — with the reason and the receipt number,
   * so Collections can say what Accounts decided. See `myReceiptStates`.
   */
  myPayments?: { id: string; status: string; receiptNo: string | null; reason: string | null; decidedAt: number | null }[];
  /** Live promotions, as data. Nothing here interprets eligibility or benefit. */
  schemes: unknown[];
  tasks: unknown[];
  todos: unknown[];
  samples: unknown[];
  leads: unknown[];
  timeline: unknown[];
  /**
   * §8 and §5.2 — the office's own call to the shop, and every check anybody
   * has made on one of the nine findings.
   *
   * Both went UP and came back on no channel at all, so a salesman saw only
   * the calls he had made himself and watched his own figures be replaced with
   * nothing saying who replaced them. The validations land in the table the
   * handset already writes, under the id the row was minted with — a call made
   * on the phone comes back as itself rather than as a second copy — and carry
   * the `syncState = 'synced'` guard `leads` and `samples` carry, enforced
   * where the row lands. The checks are reference: nothing on the phone writes
   * that table.
   */
  leadValidations: unknown[];
  leadFieldChecks: unknown[];
  customerOrders: unknown[];
  customerPayments: unknown[];
  /** Every bill inside the statement window, with what was on each. See
      `customerBills`. */
  customerBills: unknown[];
  /** The oldest day the bills and receipts above reach back to. The handset
      prunes on it — see `statementFrom`. */
  statementFrom: string;
  /** The whole book as ids, so the handset can let go of what left it. See
      `bookIds` in `lib/mbos/types.ts` for why this travels on every pass. */
  bookIds: string[];
  leaveBalances: unknown[];
  /**
   * TODAY'S ATTENDANCE, so a fresh install is not blind about a day it already
   * has. The one piece of OWNED data this payload carries, and it is here
   * because the handset cannot ask the question any other way — see
   * `restoreAttendance` on the other side for why it may only ever fill a gap.
   */
  attendanceToday: unknown | null;
  /** This year's and last's; `universal` is "this one is his". See `holidaysFor`. */
  holidays: unknown[];
  documents: unknown[];
  courses: unknown[];
  notifications: unknown[];
  /**
   * The months he is being measured on, from the cache.
   *
   * On the delta channel this is gated on `computed_at`, which is right there
   * and wrong here — a fresh install has no cursor, so the delta sends nothing
   * and a handset signed in on a new phone would show an empty Performance
   * screen until the nightly rebuild happened to run. Bootstrap asks for it
   * unconditionally.
   */
  performance: unknown[];
  /** His customers' targets, this month and last. See `customerTargetsFor`. */
  customerTargets: unknown[];
  /** His expenses and allowances, the office's current word on each. See `expenseBookFor`. */
  expenseBook: ExpenseBook;
  /** This month's and last's. See `salaryFor` — read-only, nothing here writes it. */
  salary: unknown[];
  /**
   * The travel modes a leg may name, and how each is reimbursed.
   *
   * A list, never a constant in the app: requirement 3 says an admin adds one
   * without a developer, and a mode typed into a picker is the same mistake as
   * a product list typed into a screen.
   */
  travelModes: unknown[];
  /** His own field orders, as the office now stands on them. See `myOrderStates`. */
  myOrders: unknown[];
  /** Where each complaint he raised has got to. See `myComplaintStates`. */
  myComplaints: unknown[];
  /** The changes he asked for on approved orders, and their answers. */
  orderChanges: unknown[];
  /** What he said about his allocated areas, and the office's answer. See `myTerritoryRequests`. */
  territoryRequests: unknown[];
  /**
   * The expense policy in force, resolved for THIS person, as rules the
   * handset's own copy of the engine reads.
   *
   * **Replaced wholesale, like the price list, and for the same reason.** A
   * withdrawn rule has to disappear; a per-row upsert leaves a rate nobody
   * pays any more sitting on the phone, and the salesman is told a number the
   * office will not honour.
   *
   * Only the rules that apply to him are sent. The whole table would be every
   * grade's hotel ceiling on every handset, which is somebody else's salary
   * band on a device in a market.
   */
  expensePolicy: {
    policyId: string;
    versionNo: number;
    effectiveFrom: string;
    effectiveTo: string | null;
    grade: string | null;
    cityClass: string | null;
    rules: unknown[];
    /** In English, for the "what am I allowed" screen. */
    sentences: string[];
  } | null;
  /**
   * His own leave, claims, tours and the approvals behind them — see
   * `ownHistory`. The handset only ever fills gaps with these.
   */
  myLeaveRequests: unknown[];
  myExpenses: unknown[];
  myTours: unknown[];
  myApprovals: unknown[];
  config: Record<string, unknown>;
  /** Switches, sentences and banners — `mbos-remote-service.ts`. Null when it could not be read. */
  remote: RemotePayload | null;
};

/** How many timeline events per customer the snapshot carries. */
const TIMELINE_PER_CUSTOMER = 50;

/**
 * Ten orders and ten receipts a customer. Enough to answer "what do they buy"
 * and "do they pay" while standing in the shop; far short of an accounts
 * ledger, which is not what a handset is for and would not fit on one.
 */
const HISTORY_PER_CUSTOMER = 10;

/**
 * How far back the journey channels reach.
 *
 * Both the stops and the days themselves used to filter `plan_date >= today`,
 * on both bootstrap and every delta pass since — deliberately, but it left
 * the handset with no way to show a salesman his own recent history: what
 * was planned for last Tuesday, and what he actually did with it, was gone
 * the moment the day ended. Fifteen days back is a fortnight either side of
 * today, matching the fifteen-to-twenty-day forward window a manager plans
 * in one sitting.
 *
 * Every use of this constant in a query needs `::int` on it explicitly. Bound
 * as a bare parameter next to `(now() at time zone $tz)::date - $this`,
 * Postgres cannot resolve which of `date - integer` and `date - date` the
 * subtraction is before it knows this parameter's type, defaults it to `date`
 * under the datetime category's own preference rule, and the subtraction
 * comes back `integer` — so the surrounding `plan_date >= …` then fails with
 * `operator does not exist: date >= integer`. The cast pins the type before
 * Postgres has to guess. Confirmed by reproducing the exact failure with a
 * plain `PREPARE` carrying no parameter types, and confirming the cast alone
 * fixes it; a literal number typed into the query text never hits this, because
 * a literal is not an unresolved parameter.
 */
/*
 * Sixty days back, not fifteen: the handset's Journeys screen shows past days
 * as a list and a calendar with every stop's outcome, and a fortnight is not
 * enough history to see a month of work in. `JOURNEY_HISTORY_DAYS` on the
 * handset must match it, or that screen asks for days the pull never sent.
 */
const PLAN_HISTORY_DAYS = 60;

export async function buildBootstrap(
  principal: MbosPrincipal,
): Promise<BootstrapPayload> {
  const now = new Date();
  const ids = await customerIdsInScope(principal);
  const day = await today();
  /* Read again rather than threaded out of `customerIdsInScope`: that function
     is the security path and is called from a dozen places, and widening its
     return type to carry a screen's sentence is how a boundary picks up a
     second job. Two cheap reads of one indexed table beat that. */
  const territories = await territoriesFor(principal.user.id);
  /* `PLAN_HISTORY_DAYS` back and the manager's own MAX_PLAN_DAYS (31)
     forward cap — so a fresh sign-in shows
     the whole relevant window immediately rather than waiting for it to
     trickle in through the delta over the following days. */
  const planFrom = addDays(day, -PLAN_HISTORY_DAYS);
  const planTo = addDays(day, 31);
  /* How far back the statement on a customer record reaches. Read here rather
     than inside each channel so the bills and the receipts behind one running
     balance cannot start on different days. */
  const statementStart = statementFrom(day, (await getConfig())["mbos.sync.statementMonths"]);

  const [
    customerRows,
    productRows,
    journeyRows,
    planDayRows,
    priceRows,
    schemeRowsForBootstrap,
    taskRows,
    todoRows,
    sampleRows,
    leadRows,
    validationRows,
    fieldCheckRows,
    timelineRows,
    orderHistoryRows,
    paymentHistoryRows,
    billRows,
    leaveRows,
    attendanceRow,
    holidayRows,
    documentRows,
    courseRows,
    notificationRows,
    performanceRows,
    salaryRows,
    config,
  ] = await Promise.all([
    customersForDevice(ids),
    activeCatalogue(),
    journeyStops(principal.user.id, planFrom, planTo),
    /* Null, so the whole window comes down rather than a delta of it — see
       `planDaysFor`. */
    planDaysFor(principal.user.id, null),
    priceListRows(ids),
    schemeRows(null),
    openTasks(principal.user.id),
    todosFor(principal.user.id, null),
    openSamples(principal.user.id, ids),
    openLeads(principal.user.id, null, ids),
    /* §8 and §5.2 — the office's own call, and every check anybody has made
       on a finding. Null `since`, like every other bootstrap channel: a phone
       signing in fresh has to start with the whole window rather than wait for
       a delta that only carries what has moved since. */
    leadValidations(principal.user.id),
    leadFieldChecks(principal.user.id),
    recentTimeline(ids, TIMELINE_PER_CUSTOMER),
    recentOrders(ids, HISTORY_PER_CUSTOMER),
    recentPayments(ids, { from: statementStart }),
    customerBills(principal, ids, { from: statementStart }),
    leaveBalances(principal.user.id, Number(day.slice(0, 4))),
    attendanceToday(principal.user.id, day),
    holidaysFor(principal.user.id),
    visibleDocuments(principal.role, principal.user.id, ids),
    coursesFor(principal.user.id),
    unreadNotifications(principal.user.id),
    // The epoch, so the cache's own `computed_at` gate lets everything through.
    performanceFor(principal.user.id, new Date(0).toISOString()),
    salaryFor(principal.user.id),
    mbosConfigPayload(principal.user.id),
  ]);
  const own = await ownHistory(principal.user.id);

  return {
    serverTime: now.getTime(),
    /* Stepped back like every delta cursor, so an office write that was
       still committing while this was built arrives on the first sync. */
    cursor: encodeCursor(nextPullCursorAt(now, [])),
    territory: mbosTerritoryState(principal, territories),
    user: {
      id: principal.user.id,
      name: principal.user.name,
      email: principal.user.email,
      phone: principal.user.phone,
      role: principal.role,
      initials: principal.user.initials,
    },
    device: { deviceId: principal.deviceId },
    customers: customerRows,
    products: productRows,
    journeyStops: journeyRows,
    planDays: planDayRows,
    priceList: priceRows.priceList,
    priceKeys: priceRows.priceKeys,
    priceUnoffered: priceRows.priceUnoffered,
    openOrdered: await openOrderedFor(ids, config["mbos.credit.openOrderWindowDays"] as number),
    myPayments: await myReceiptStates(principal.user.id),
    schemes: schemeRowsForBootstrap,
    tasks: taskRows,
    todos: todoRows,
    samples: sampleRows,
    leads: leadRows,
    leadValidations: validationRows,
    leadFieldChecks: fieldCheckRows,
    timeline: timelineRows,
    customerOrders: orderHistoryRows,
    customerPayments: paymentHistoryRows,
    customerBills: billRows,
    statementFrom: statementStart,
    /* The same list every channel above was built from. */
    bookIds: ids,
    leaveBalances: leaveRows,
    attendanceToday: attendanceRow,
    holidays: holidayRows,
    documents: documentRows,
    courses: courseRows,
    notifications: notificationsForWire(notificationRows),
    performance: performanceRows,
    customerTargets: await customerTargetsFor(principal.user.id),
    expenseBook: await expenseBookFor(principal.user.id),
    salary: salaryRows,
    travelModes: await travelModeRows(),
    myOrders: await myOrderStates(principal.user.id),
    myComplaints: (await myComplaintStates(principal.user.id)).rows,
    orderChanges: await myOrderChanges(principal.user.id),
    territoryRequests: await myTerritoryRequests(principal.user.id),
    expensePolicy: await expensePolicyFor(principal.user.id, await today()),
    myLeaveRequests: own.myLeaveRequests,
    myExpenses: own.myExpenses,
    myTours: own.myTours,
    myApprovals: own.myApprovals,
    config,
    remote: await remoteFor(principal),
  };
}

/* -------------------------------------------------------------- the queries */

/**
 * The customer as the handset holds it: identity, where the shop is, what they
 * owe and what they may owe.
 *
 * `outstanding` and `creditLimitPaise` travel together on purpose — a limit
 * without a balance cannot answer the only question the order form asks of
 * either, and `outstandingAsOf` is what lets the app say how old its answer is
 * rather than presenting a cached figure as current (PROTOCOL §8).
 */
/**
 * The book, and — new — who we BILL for each account in it.
 *
 * `thirdParty` says the goods go to this shop and the invoice does not.
 * `distributors` says where the invoice goes instead. A LIST, because a shop
 * on a territory boundary is served by two and storing one of them makes the
 * other unrecordable; `isPrimary` is who serves it usually.
 *
 * Sent so the handset can default the billing party the moment a salesman
 * picks a shop, offline, with no round trip. It is REFERENCE data about the
 * arrangement and not permission to bill: the billing party still has to be a
 * customer in this salesman's own book, because that is the account whose
 * credit limit, term and outstanding decide whether the order can be taken at
 * all. A shop whose distributor belongs to somebody else is one this salesman
 * cannot write an order for — and with this list the handset can say so while
 * he is standing in the shop, rather than the order being refused at sync
 * hours later with nothing on the screen explaining why.
 *
 * The comment above is out here rather than inside the query because the SQL
 * is a template literal, and a backtick in a comment inside one ends the
 * string.
 */
/**
 * THE CUSTOMERS A DELTA SENDS — the same shape the bootstrap sends, because it
 * is the same function.
 *
 * IT WAS A SECOND QUERY, and it was a SUBSET. `customersForDevice` selects
 * thirty-one fields; the delta spelled out twenty of them inline, so eleven
 * reached a handset at sign-in and never again: `thirdParty`, `cycleDays`,
 * `gstin`, `dealerCode`, `territoryRegion`, `customerType`, `potential`,
 * `creditDays`, `visitFrequencyDays`, `gpsAccuracyM` and the `distributors`
 * list — plus `healthBand`, which is not in either SELECT at all but computed
 * by `bandFor` on the way out of the bootstrap and nowhere else.
 *
 * Nothing looked wrong, because `upsert` writes exactly the columns that
 * ARRIVE. A missing column is not written as null; it is simply not written,
 * so the value from the bootstrap sits there being right about the day the
 * salesman signed in and wrong from then on. `pullCursor` is set once and
 * cleared nowhere, so "then on" is the life of the installation.
 *
 * What it cost is three things on the customers card. `thirdParty` is the
 * "Third party" chip, `healthBand` is the whole status dot and its word, and
 * `cycleDays` is the reorder line — so a shop marked third-party in the office
 * on Tuesday still read as an ordinary customer, and a customer who went
 * dormant in March still read Active. A column added for a new handset screen
 * reached a phone only if its owner happened to sign out and back in.
 *
 * The 2,000 cap and the `updated_at` ordering stay where they were and on the
 * IDS, which is the half that has to be ordered: the cap must take the oldest
 * changes first or the ones it drops are never asked for again. Which order
 * `customersForDevice` then returns them in does not matter, because the
 * handset upserts them.
 */
const CUSTOMERS_PER_PULL = 2000;

async function changedCustomersForDevice(ids: string[], sinceIso: string) {
  if (!ids.length) return { rows: [] as Record<string, unknown>[], lastAt: null as Date | null };
  const idList = sql`(${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`;
  const changed = await db.execute<{ id: string; updatedAt: Date | string }>(sql`
    select c.id, c.updated_at as "updatedAt"
      from customers c
     where c.id in ${idList} and c.updated_at > ${sinceIso}
     order by c.updated_at asc
     limit ${CUSTOMERS_PER_PULL}
  `);
  /* A FULL PAGE HOLDS THE CURSOR — see `nextPullCursorAt`. The comment above
     says the cap takes the oldest changes first "or the ones it drops are never
     asked for again"; with the cursor moving to now they were never asked for
     again anyway. */
  const lastAt =
    changed.length === CUSTOMERS_PER_PULL ? asDate(changed[changed.length - 1].updatedAt) : null;
  return { rows: await customersForDevice(changed.map((r) => r.id)), lastAt };
}

async function customersForDevice(ids: string[]) {
  if (!ids.length) return [];
  const rows = await db.execute<Record<string, unknown>>(sql`
    select c.id,
           -- THE SHOP, not the person: a lead raised on the handset keeps the
           -- person spoken to in name and the shop in company_name. The phone
           -- writes its own copy of a new lead this way (lead-shop.ts), and
           -- this is the copy that replaces it — the two have to agree, or the
           -- card turns into somebody's name on the first sync.
           coalesce(nullif(trim(c.company_name), ''), c.name) as name,
           coalesce(c.contact_person, case when nullif(trim(c.company_name), '') is not null then c.name end) as "contactPerson",
           c.phone,
           c.city, c.area, c.beat,
           -- WHERE IT IS, in words. A lead carries its address down the leads
           -- channel; the day it converts that channel stops, and the address
           -- went with it — the customer card had no line for it. Half this
           -- book has no pin, and for that half the address is the way there.
           c.address,
           -- The office's own clock on the row, as epoch milliseconds. The
           -- handset sends it back as baseUpdatedAt on a shop edit, so an edit
           -- made against a copy older than a desk's change is recorded as the
           -- conflict it is rather than silently winning.
           (extract(epoch from c.updated_at) * 1000)::double precision as "serverUpdatedAt",
           c.territory_region as "territoryRegion", c.dealer_code as "dealerCode",
           -- what mbos_price_list is keyed on for this account
           c.price_tag as "priceTag",
           -- A lead reaches this list through its owner, so the card has to be
           -- able to say which it is looking at. See migration v12.
           c.kind, c.status, c.gstin,
           c.gps_lat as "gpsLat", c.gps_lng as "gpsLng",
           c.gps_accuracy_m as "gpsAccuracyM",
           c.customer_type as "customerType", c.potential,
           -- The standing term, falling back the way every other screen falls
           -- back. The handset prints this as "N days" on the shop card and
           -- has no second field to put a term in.
           coalesce(c.credit_days, c.credit_term_days) as "creditDays",
           c.credit_limit_paise as "creditLimitPaise",
           c.credit_blocked as "creditBlocked",
           c.credit_block_reason as "creditBlockReason",
           c.outstanding as "outstandingPaise",
           c.health_score as "healthScore",
           c.health_components as "healthComponents",
           c.last_order_date as "lastOrderDate",
           c.last_visit_date as "lastVisitDate",
           c.visit_frequency_days as "visitFrequencyDays",
           c.cycle_days as "cycleDays",
           -- The server's own status word and reorder date (requirement 13): the
           -- resolver's cache, tidied in JS below. OPTIONAL on the wire - an
           -- older handset has no column for them and drops them, and keeps its
           -- local reckoning.
           c.status_word as "statusWord",
           c.reorder_due_on as "reorderDueOn",
           c.reorder_state as "reorderState",
           -- Buying predictability (derived on the server; optional on the wire)
           c.cycle_predictability as "cyclePredictability",
           c.cycle_variation_pct as "cycleVariationPct",
           -- who we bill for this one; see the note above the function
           c.third_party as "thirdParty",
           coalesce((
             select json_agg(json_build_object(
                      'id', d.distributor_customer_id,
                      'name', dc.name,
                      'isPrimary', d.is_primary
                    ) order by d.is_primary desc, dc.name asc)
               from customer_distributors d
               join customers dc on dc.id = d.distributor_customer_id
              where d.customer_id = c.id
           ), '[]'::json) as "distributors"
      from customers c
     where c.id in ${sql`(${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`}
     order by c.name asc
  `);

  /*
   * THE RETENTION BAND, computed here rather than in the SQL above.
   *
   * `bandFor` is the one definition of "has this customer gone quiet" — the
   * same function `customers.status`, the Call Log and the owner's retention
   * report all read. Spelling it as a CASE expression in the query would have
   * been a second copy of a rule whose whole point is that there is one, and
   * the copy would drift the first time somebody changed a multiplier.
   *
   * It is sent rather than computed on the handset for the reason the score
   * beside it is: one answer, made once. A phone that derived its own would
   * derive it from a book that is hours old, and two salesmen standing in one
   * shop would read different words about it.
   *
   * Null is a real answer and means the customer has never ordered — they have
   * not stopped buying, they have not started, and the handset says so in
   * words rather than drawing a band it invented.
   */
  const config = await getConfig();
  const day = await today();
  /* THE RELATIONSHIP STAGE (New / Regular Customer), derived on the server from
     the invoiced-order count so the phone and the web say the same word. It is
     OPTIONAL on the wire: an older build has no column for it and drops it, and
     null means no invoiced order yet, a lead, or a third-party shop. Added here
     in JS like `healthBand`, so there is one answer and one place it is made. */
  const counted = await db.execute<{ id: string; n: number }>(sql`
    select c.id, ${invoicedOrderCountSql("c.id")} as n
      from customers c
     where c.id in ${sql`(${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`}
       and c.kind = 'customer' and not c.third_party
  `);
  const invoicedBy = new Map(counted.map((c) => [c.id, Number(c.n)]));
  return rows.map((r) => {
    /* ONE WORD, ONE DATE, made on the server by the same functions the web
       reads (`customerStatusLabel` over the resolver's cache; the reorder
       columns are `reorderFor`, the Call Log's rule). The handset prefers these
       and falls back to its own band / reorder arithmetic only where they are
       absent. A third-party shop has no reorder date, and a closed account is
       not chased for orders, whatever an older run cached. */
    const noReorder = Boolean(r.thirdParty) || r.status === "deactivated" || r.status === "lost" || r.status === "dead";
    /* NOT COMPUTED YET (an `active` customer whose cache column is still
       null, before the first recompute after this shipped) is sent as null for
       all three, which tells the handset to keep its local reckoning. A
       non-null `statusWord` means the server has decided, and then a null
       reorder date is an answer too ("not due, or not measurable"). */
    const computed = r.statusWord != null || Boolean(r.thirdParty) || r.status !== "active";
    return {
    ...r,
    statusWord: computed
      ? customerStatusLabel({
          status: String(r.status),
          statusWord: (r.statusWord as string | null) ?? null,
          thirdParty: Boolean(r.thirdParty),
        })
      : null,
    reorderDueOn: !computed || noReorder ? null : (r.reorderDueOn ?? null),
    reorderState: !computed || noReorder ? null : (r.reorderState ?? null),
    relationshipStage: relationshipStageFor({
      kind: r.kind as string,
      thirdParty: Boolean(r.thirdParty),
      invoicedOrders: invoicedBy.get(r.id as string) ?? 0,
    }),
    /* No buying cycle, score, band or automatic status for a third-party shop,
       whatever an older run stored. Only a person's own close is a status. */
    ...(r.thirdParty
      ? { cycleDays: null, cyclePredictability: null, cycleVariationPct: null, healthScore: null, healthComponents: null, status: r.status === "deactivated" || r.status === "lost" || r.status === "dead" ? r.status : "active" }
      : {}),
    healthBand:
      bandFor(
        {
          lastOrderDate: (r.lastOrderDate as BusinessDate | null) ?? null,
          cycleDays: Number(r.cycleDays ?? 0),
          thirdParty: Boolean(r.thirdParty),
        },
        day,
        config,
      )?.band ?? null,
    };
  });
}

/**
 * HIS OWN FIELD ORDERS, AS THE OFFICE NOW STANDS ON THEM.
 *
 * An accounts decision never reached the handset: the phone learned an
 * order's fate only through `mbos_approvals`, which accounts do not write, so
 * every field order read "Sent" or "With the office" for ever and a declined
 * one carried no reason. This is the order's own row — status, the reason, and
 * the lines as they now stand, because an edit or an accepted change rewrites
 * them at the office. One function for the bootstrap and the delta; the
 * bootstrap reaches back ninety days, the delta whatever moved since.
 */
/**
 * WHERE EACH COMPLAINT HE RAISED HAS GOT TO — the office's status word, and
 * nothing else, because the phone already holds the rest.
 *
 * There was no channel at all: a complaint went up from the visit drawer and
 * the shop's Complaints tab read "Open" for the life of the installation, the
 * desk's resolution reaching the phone never. The SAME function for the
 * bootstrap and the delta, ordered by its change and capped, with the last
 * row's time handed back so a full page holds the cursor.
 */
export const COMPLAINTS_PER_PULL = 500;

async function myComplaintStates(userId: string, sinceIso?: string) {
  const rows = await db.execute<{ id: string; status: string; updatedAt: unknown }>(sql`
    select c.id, c.status::text as status, c.updated_at as "updatedAt"
      from complaints c
     where c.logged_by_user_id = ${userId}
       and ${sinceIso ? sql`c.updated_at > ${sinceIso}` : sql`c.created_at > now() - interval '180 days'`}
     order by c.updated_at asc
     limit ${COMPLAINTS_PER_PULL}
  `);
  const list = [...rows];
  const lastAt = list.length === COMPLAINTS_PER_PULL ? asDate(list[list.length - 1].updatedAt) : null;
  return { rows: list.map((r) => ({ id: r.id, status: r.status })), lastAt };
}

async function myOrderStates(userId: string, sinceIso?: string) {
  const rows = await db.execute<Record<string, unknown>>(sql`
    select o.id, o.status::text as status, o.decline_reason as "declineReason",
           o.order_no as "orderNo", o.total_amount::double precision as "totalAmountPaise",
           o.line_items as "lineItems",
           (extract(epoch from o.approved_at) * 1000)::double precision as "decidedAt"
      from orders o
     where o.user_id = ${userId}
       /* A field order the Order Hub gave its order number is the ERP's row now, and still his. */
       and (o.source = 'mbos' or exists (select 1 from erp_order_intakes i where i.origin_order_id = o.id and i.origin = 'mbos'))
       and ${
         sinceIso
           ? /* Where it IS moves without the row: a check on its TO, Accounts or
                the MRP check on its lines, a hold, a step of its tracking. */
             sql`(o.updated_at > ${sinceIso}
               or exists (select 1 from erp_order_intakes i where i.origin_order_id = o.id and i.updated_at > ${sinceIso})
               or (o.external_ref like 'ERP-%' and exists (
                     select 1 from erp_orders e where e.order_no::text = substring(o.external_ref from 5) and e.source = 'erp' and e.updated_at > ${sinceIso}
                     union all select 1 from erp_order_holds h where h.order_no::text = substring(o.external_ref from 5) and coalesce(h.resolved_at, h.raised_at) > ${sinceIso}
                     union all select 1 from erp_order_milestones m where m.order_no::text = substring(o.external_ref from 5) and coalesce(m.withdrawn_at, m.created_at) > ${sinceIso})))`
           : sql`o.created_at > now() - interval '90 days'`
       }
     order by o.updated_at asc
     limit 500
  `);
  const activity = await myActivityOrders(userId, sinceIso);
  const list = [...rows] as Record<string, unknown>[];
  if (!list.length) return activity;
  const { journeysForOrders } = await import("./order-journey-service");
  const journeys = await journeysForOrders(list.map((r) => String(r.id)));
  return [...activity, ...list.map((r) => {
    const j = journeys.get(String(r.id))?.journey;
    if (!j) return r;
    return {
      ...r,
      toNo: j.toNo,
      erpOrderNo: j.orderNo,
      journeyStatus: j.status,
      journeyTone: j.tone,
      journeyBanner: j.banner,
      journeyEditable: j.editable,
      journeySteps: j.steps,
      /* Where it is as a CODE, Accounts' words, and the TO it may duplicate -
         what the handset keys its pill and its buttons on (0350, Option A). */
      journeyState: j.state,
      journeyReason: j.reason,
      duplicateOfToNo: j.duplicateOfToNo,
    };
  })];
}

/**
 * HIS ORDERS AT THIRD-PARTY SHOPS, which are activity and not orders. Sent in
 * the same shape so a handset in the field stops calling one "With office":
 * the words travel as `journeyStatus`, which every build that shows a journey
 * draws, and the status is one no build counts towards the day's sales.
 */
async function myActivityOrders(userId: string, sinceIso?: string): Promise<Record<string, unknown>[]> {
  const rows = await db.execute<{ id: string; cancelled: boolean }>(sql`
    select a.id, (a.cancelled_at is not null) as cancelled
      from third_party_activities a
     where a.kind = 'order' and a.source = 'mbos' and a.user_id = ${userId}
       and ${sinceIso ? sql`a.updated_at > ${sinceIso}` : sql`a.created_at > now() - interval '90 days'`}
     order by a.updated_at asc
     limit 500
  `);
  return rows.map((a) => ({
    id: a.id,
    status: a.cancelled ? "cancelled" : "activity",
    orderNo: "Activity only",
    journeyStatus: a.cancelled ? "Cancelled" : "Activity only",
    journeyTone: "muted",
    journeyBanner: "Third-party shop: recorded as activity, not a Mahek order. Its distributor bills it.",
    journeyEditable: false,
  }));
}

/** The changes he asked for on approved orders, and what accounts said. */
async function myOrderChanges(userId: string, sinceIso?: string) {
  return db.execute<Record<string, unknown>>(sql`
    select r.id, r.order_id as "orderId", r.status::text as status, r.note,
           r.decision_note as "decisionNote",
           r.total_amount_paise::double precision as "totalAmountPaise",
           r.line_items as "lineItems",
           (extract(epoch from r.created_at) * 1000)::double precision as "requestedAt",
           (extract(epoch from r.decided_at) * 1000)::double precision as "decidedAt"
      from order_change_requests r
     where r.requested_by_id = ${userId}
       and ${sinceIso ? sql`r.updated_at > ${sinceIso}` : sql`r.created_at > now() - interval '90 days'`}
     order by r.updated_at asc
     limit 500
  `);
}

/**
 * What he said about his areas, newest last, with the office's answer.
 *
 * An acceptance needs no answer and reads `accepted`. A change request is
 * decided on the Approvals queue, so its state is the approval's — which is
 * also why the delta asks whether the APPROVAL moved, not only the request:
 * deciding one touches `mbos_approvals` and nothing here.
 */
async function myTerritoryRequests(userId: string, sinceIso?: string) {
  return db.execute<Record<string, unknown>>(sql`
    select t.id, t.kind, t.current_places as "currentPlaces",
           t.requested_places as "requestedPlaces", t.reason, t.signature,
           case when t.kind = 'accept' then 'accepted'
                else coalesce(ap.state::text, 'pending') end as state,
           ap.decision_note as "decisionNote",
           (extract(epoch from ap.decided_at) * 1000)::double precision as "decidedAt",
           (extract(epoch from t.client_created_at) * 1000)::double precision as "clientCreatedAt",
           (extract(epoch from t.server_created_at) * 1000)::double precision as "serverCreatedAt"
      from mbos_territory_requests t
      left join lateral (
        select a.state, a.decision_note, a.decided_at, a.updated_at
          from mbos_approvals a
         where a.subject_id = t.id and a.subject_type = 'territory_request'
         order by a.requested_at desc
         limit 1
      ) ap on true
     where t.user_id = ${userId}
       and ${
         sinceIso
           ? sql`(t.updated_at > ${sinceIso} or ap.updated_at > ${sinceIso})`
           : sql`t.server_created_at > now() - interval '180 days'`
       }
     order by t.server_created_at asc
     limit 100
  `);
}

/**
 * The catalogue, and only what can actually be ordered: a SKU is the only
 * level `interaction_product_lines` may point at, so offering anything above
 * it puts a line on an order that cannot be saved.
 */
async function activeCatalogue() {
  return catalogueRows();
}

/**
 * THE CATALOGUE ROWS, for the bootstrap and the delta alike.
 *
 * Two queries until now, and they had drifted the way AGENTS.md says every
 * pair of them does: the delta sent no brand and no formulation — the line
 * that tells two SKUs of one liquid apart — and no status filter, so a SKU
 * held for a duplicate decision would have reached the phone as orderable the
 * moment it was touched. A delta row and a bootstrap row are now the same
 * columns. On the delta, `active` is the ORDERABLE answer rather than the
 * column, so a SKU that stops being orderable is switched off on the phone
 * instead of being left behind.
 */
async function catalogueRows(sinceIso?: string) {
  return db.execute<Record<string, unknown>>(sql`
    select p.id, p.name, p.raw_name as "rawName", p.pack_size as "packSize",
           p.packing, p.millilitres_per_can as "millilitresPerCan",
           p.cans_per_box as "cansPerBox", (p.active and p.status = 'ok') as active,
           -- brand and formulation are what the catalogue and the order
           -- form read for the subtitle under a SKU -- one liquid sells as
           -- Nano, Astar Nano and M5x4 Thinner, and that line is what tells
           -- them apart mid-call.
           b.name as brand, f.name as formulation,
           -- The SKU code: the legacy Product ID, what a salesman and a
           -- shopkeeper call a product by.
           nullif(trim(p.external_code), '') as sku
      from products p
      left join product_brands b on b.id = p.brand_id
      left join product_formulations f on f.id = p.formulation_id
     where ${
       sinceIso
         ? sql`p.updated_at > ${sinceIso}`
         : sql`p.active = true and p.status = 'ok'`
     }
     order by ${sinceIso ? sql`p.updated_at asc` : sql`p.display_order asc, p.name asc`}
     ${sinceIso ? sql`limit 2000` : sql``}
  `);
}

/**
 * The day's route, in the columns the handset's own table has.
 *
 * A pull row IS the local row — `applyPull` upserts whatever columns arrive,
 * verbatim — so this is the one query where the aliases are not MahekOne's
 * vocabulary but the app's. `sequence` is `seq` there and `actual_visit_at` is
 * `actualAt`; sending the server's spelling writes nothing at all, because
 * SQLite refuses a column it does not have and the whole plan goes with it.
 *
 * `beat`, `area` and the plan's status are deliberately NOT sent. The screen
 * joins each stop to the customer it names for everything it shows, and a
 * second copy of the shop's area on the stop is a second thing to keep true.
 */
async function journeyStops(userId: string, fromDate: string, toDate: string) {
  const rows = await db.execute<{ planDate: string } & Record<string, unknown>>(sql`
    select s.id,
           p.plan_date::text as "planDate",
           s.customer_id as "customerId",
           s.sequence as "seq",
           /* HH:MM in Asia/Kolkata, because that is what the SCREEN treats
            * this as -- it prints the value (Planned 09:30) and compares it
            * against the wall clock to decide whether the salesman is running
            * late. A timestamp would print as an ISO string and compare as
            * nonsense. */
           to_char(s.planned_at at time zone ${APP_TIMEZONE}, 'HH24:MI') as "plannedAt",
           /* Epoch milliseconds: the column on the handset is an INTEGER, and
            * every other instant in that store is counted the same way.
            * double precision rather than bigint so it arrives as a number --
            * a bigint comes back as a string, and this is well inside the
            * range a float carries exactly. */
           (extract(epoch from s.actual_visit_at) * 1000)::double precision as "actualAt",
           s.status,
           s.skip_reason as "skipReason"
      from mbos_journey_stops s
      join mbos_journey_plans p on p.id = s.plan_id
     where p.user_id = ${userId}
       and p.plan_date >= ${fromDate}::date
       and p.plan_date <= ${toDate}::date
     order by p.plan_date asc, s.sequence asc
  `);
  return rows;
}

/**
 * The days themselves, and how far each has got in being agreed.
 *
 * A STOP ONLY EXISTS ONCE A DAY IS PLANNED, so the stops channel cannot show
 * a salesman a day he is merely being asked about — which, on a month laid out
 * in advance, is nearly all of them. This is the channel that can, and the
 * bootstrap did not carry it: a fresh sign-in got an empty Journey tab and had
 * to wait for a delta, which is `updated_at`-gated, so a day proposed before
 * that handset signed in and never touched again arrived NEVER. It is the same
 * failure `journeyStops` above already carries a note about — built, sent by
 * one channel, and applied by nothing on the other.
 *
 * `since` null is the bootstrap asking for the whole window, exactly as
 * `holidaysFor` and `openLeads` are asked.
 *
 * **A NUMBER SUBTRACTED FROM A DATE NEEDS ITS TYPE SAID OUT LOUD.**
 * `${PLAN_HISTORY_DAYS}` is a bind parameter, and an untyped parameter next to
 * a date lets Postgres resolve `date - $n` as `date - date` — which yields an
 * integer, and `date >= integer` has no operator, so the query throws. It is
 * the same family as the bare-cast rules in AGENTS.md and it hides the same
 * way: the SQL is correct-looking, `tsc` sees a string, and nothing fails
 * until the query actually runs. `::int` is the fix and the two callers of
 * this now share one copy of it.
 */
async function planDaysFor(userId: string, since: string | null) {
  return db.execute<Record<string, unknown>>(sql`
    select p.id, p.plan_date::text as "planDate", p.city, p.beat,
           p.day_state::text as "dayState",
           p.refusal_reason as "refusalReason",
           p.counter_city as "counterCity",
           p.self_planned as "selfPlanned",
           (extract(epoch from p.proposed_at) * 1000)::double precision as "proposedAt",
           m.name as "proposedBy",
           (select count(*)::int from mbos_journey_stops s where s.plan_id = p.id)
             as "picked"
      from mbos_journey_plans p
      left join users m on m.id = p.proposed_by_id
     where p.user_id = ${userId}
       and p.plan_date >= (now() at time zone ${APP_TIMEZONE})::date - ${PLAN_HISTORY_DAYS}::int
       ${since ? sql`and p.updated_at > ${since}` : sql``}
     order by p.plan_date asc
     limit 200
  `);
}

async function openTasks(userId: string) {
  return db.execute<Record<string, unknown>>(sql`
    select t.id, t.title, t.description,
           t.assigned_to_user_id as "assignedToUserId",
           t.assigned_by_user_id as "assignedByUserId",
           t.priority, t.due_date::text as "dueDate",
           t.customer_id as "customerId", t.status,
           t.snoozed_to::text as "snoozedTo", t.snooze_reason as "snoozeReason",
           t.source_type as "sourceType", t.source_id as "sourceId",
           -- Read by upsertTasks and never sent, so every pull wrote them
           -- back as NULL: a task the salesman completed lost its note and its
           -- photograph the moment the office next mentioned the task at all.
           t.completion_note as "completionNote",
           t.completion_photo_id as "completionPhotoId",
           t.escalated_at as "escalatedAt",
           -- The form the office asked him to fill, and what he has answered.
           -- The form lives on the assignment and only there; the answers are
           -- sent back so a pull never writes NULL over a reply he gave.
           t.campaign_id as "campaignId",
           k.form as "form",
           t.responses as "responses",
           -- What the customer record says, for the questions linked to it:
           -- the handset shows it and starts each answer from it.
           case when t.campaign_id is null or t.customer_id is null then null
                else ${taskContextSql("t.customer_id")} end as "context",
           t.updated_at as "updatedAt"
      from mbos_tasks t
      left join mbos_task_campaigns k on k.id = t.campaign_id
     where t.assigned_to_user_id = ${userId}
       and t.status in ('open', 'in_progress')
     order by t.due_date asc nulls last
  `);
}

/**
 * A task assigned or changed since the last pull.
 *
 * Every status, not only open ones — a task the office just cancelled, or
 * marked done on somebody's behalf, has to reach the handset the same way a
 * newly-assigned one does. Sent only on a real cursor: the empty-since branch
 * of `buildPull` answers nothing for every channel, tasks included, because
 * the FIRST pull is bootstrap's job.
 */
/**
 * HIS OWN REMINDERS. Read by the sign-in and by every pull, and by nothing
 * else — no screen in MahekOne shows them. A fresh phone gets what is still on
 * his list; a pull also carries the deleted ones, so they leave the phone.
 */
async function todosFor(userId: string, sinceIso: string | null) {
  const changed = sinceIso
    ? sql`and t.updated_at >= ${sinceIso}`
    : sql`and (t.status = 'open' or (t.status = 'done' and t.completed_at >= now() - interval '30 days'))`;
  return db.execute<Record<string, unknown>>(sql`
    select t.id, t.title, t.due_date::text as "dueDate", t.status,
           (extract(epoch from t.completed_at) * 1000)::float8 as "completedAt",
           (extract(epoch from t.client_created_at) * 1000)::float8 as "clientCreatedAt"
      from mbos_todos t
     where t.user_id = ${userId} ${changed}
     order by t.updated_at
  `);
}

async function tasksSince(userId: string, sinceIso: string) {
  return db.execute<Record<string, unknown>>(sql`
    select t.id, t.title, t.description,
           t.assigned_to_user_id as "assignedToUserId",
           t.assigned_by_user_id as "assignedByUserId",
           t.priority, t.due_date::text as "dueDate",
           t.customer_id as "customerId", t.status,
           t.snoozed_to::text as "snoozedTo", t.snooze_reason as "snoozeReason",
           t.source_type as "sourceType", t.source_id as "sourceId",
           -- Read by upsertTasks and never sent, so every pull wrote them
           -- back as NULL: a task the salesman completed lost its note and its
           -- photograph the moment the office next mentioned the task at all.
           t.completion_note as "completionNote",
           t.completion_photo_id as "completionPhotoId",
           t.escalated_at as "escalatedAt",
           -- The form the office asked him to fill, and what he has answered.
           -- The form lives on the assignment and only there; the answers are
           -- sent back so a pull never writes NULL over a reply he gave.
           t.campaign_id as "campaignId",
           k.form as "form",
           t.responses as "responses",
           -- What the customer record says, for the questions linked to it:
           -- the handset shows it and starts each answer from it.
           case when t.campaign_id is null or t.customer_id is null then null
                else ${taskContextSql("t.customer_id")} end as "context",
           t.updated_at as "updatedAt"
      from mbos_tasks t
      left join mbos_task_campaigns k on k.id = t.campaign_id
     where t.assigned_to_user_id = ${userId}
       and t.updated_at > ${sinceIso}
     order by t.updated_at asc
     limit ${TASKS_PER_PULL}
  `);
}

/** The page size of the tasks channel. A FULL page holds the cursor at its
    last row (see `nextPullCursorAt`) — without that, a manager who reassigned
    600 tasks at once put 100 of them behind the cursor for good. */
export const TASKS_PER_PULL = 500;
/** The same for the journey channel, which is ordered by its change time on
    a delta for exactly that reason. */
export const JOURNEY_STOPS_PER_PULL = 500;

/**
 * Samples out on trial.
 *
 * `productName` is joined rather than left to the handset to look up: a sample
 * can name a SKU that is no longer active, and the catalogue the handset holds
 * carries only what can currently be ordered — so the one screen that lists
 * these would have printed a row with no product on it. The name is what the
 * salesman asks the shop about; the id is what an order would be raised from.
 *
 * `since` makes it a delta as well as a bootstrap. Without it, a sample the
 * office marked delivered this morning reached the phone only on a fresh
 * sign-in.
 */
async function openSamples(userId: string, customerIds: string[], since?: string | null) {
  if (!customerIds.length) return [];
  return db.execute<Record<string, unknown>>(sql`
    select s.id, s.customer_id as "customerId", s.product_id as "productId",
           pr.name as "productName",
           s.quantity_cans as "quantityCans",
           s.requested_date::text as "requestedDate",
           -- THE OFFICE'S OWN WORD FOR WHERE THIS SAMPLE IS.
           --
           -- It was not sent, and the handset re-derived it from the
           -- timestamps instead — which can never produce the approved state,
           -- because approval has no timestamp behind it. So a sample accounts
           -- had approved and the godown had put on a lorry still told the
           -- salesman the office has to approve it before anything goes out
           -- and there is nothing for him to do; and the It-has-gone-out
           -- button, which only draws at that state, was reachable for one
           -- pull and then gone.
           --
           -- The handset prefers this and keeps the derivation as a fallback,
           -- so a build that predates this column carries on working.
           s.state,
           -- Three assertions by three parties, and never collapsed: we sent
           -- it, the carrier says it arrived, the shop says it has it. Only
           -- the third starts the review clock.
           s.dispatched_at as "dispatchedAt",
           s.courier_name as "courierName",
           s.tracking_number as "trackingNumber",
           s.delivered_at as "deliveredAt",
           s.delivery_photo_id as "deliveryPhotoId",
           s.received_at as "receivedAt",
           s.trial_started_at as "trialStartedAt",
           s.trial_completed_at as "trialCompletedAt",
           s.satisfaction,
           s.additional_requirement as "additionalRequirement",
           s.rejection_reason as "rejectionReason",
           s.trial_outcome as "trialOutcome",
           s.follow_up_date::text as "followUpDate",
           s.feedback_notes as "feedbackNotes",
           s.converted_order_id as "convertedOrderId",
           -- §16 -- HOW MANY TIMES WE HAVE ASKED, and the day we last asked.
           --
           -- The hourly pass has raised this since the lifecycle shipped and
           -- it crossed no wire, so the one number that tells a salesman to
           -- stop waiting and ring the shop himself lived on the server and
           -- nowhere he could read it. chaseCountOf on the handset answered
           -- null for every sample, because a select that does not name the
           -- column does not produce the key at all.
           --
           -- IT LANDS WITH THE COLUMN, not before it and not after.
           -- upsertSamples on the handset is hand-rolled: it types its column
           -- list out, so it cannot fail on a field it does not know, and a
           -- field it READS and the server does not send arrives undefined --
           -- which its conflict clause then writes over whatever was there.
           -- That is how upsertTasks erased completion notes, and it is why
           -- these two lines and the two handset migrations are one change.
           s.review_chase_count as "reviewChaseCount",
           s.last_review_chase_at as "lastReviewChaseAt",
           -- STEP 1 of Sample / Trial: when it is planned to go, and how. They land
           -- with the handset column and the pull upsert, or not at all.
           s.planned_send_date::text as "plannedSendDate",
           s.sending_mode as "sendingMode",
           s.updated_at as "updatedAt"
      from mbos_samples s
      left join products pr on pr.id = s.product_id
     where s.salesman_id = ${userId}
       and s.trial_outcome = 'pending'
       ${since ? sql`and s.updated_at > ${since}` : sql``}
     order by s.follow_up_date asc nulls last
  `);
}

/**
 * The salesman's open leads.
 *
 * ONE LEAD, so this reads `customers` — but the WIRE SHAPE is unchanged, field
 * for field, because a handset in somebody's pocket was built against it and
 * an APK cannot be recalled. `mobile` is `customers.phone`, `id` is the
 * customer's own id, and `convertedCustomerId` is that same id once it has
 * been won rather than a pointer to a second row that no longer exists.
 */
async function openLeads(
  userId: string,
  since?: string | null,
  /**
   * HIS CUSTOMER BOOK — `customerIdsInScope`, the ids the customers channel
   * sends. A shop that is still a lead and reaches him through any seat (the
   * back office, the sales manager, a relationship owner, the party sheet's
   * name, his territory) arrives as a customer row; without its lead row the
   * phone draws "Lead" with no rung and opens the customer page. So the two
   * channels agree: every open lead in his book is sent as a lead too.
   */
  bookIds: string[] = [],
  /** Only these ids — the `missingIds` path, a shop newly his sent whole. */
  onlyIds?: string[],
) {
  /*
   * WHOSE LEADS, built before the select so the wire test can still read the
   * select list ahead of every fragment. The two seats the
   * channel always read are kept — a lead he owns is his even where his
   * territory leaves the shop out of the customers book.
   */
  const book = bookIds.length
    ? sql` or c.id in (${sql.join(bookIds.map((i) => sql`${i}`), sql`, `)})`
    : sql``;
  const whose = onlyIds
    ? sql`c.id in (${sql.join((onlyIds.length ? onlyIds : [""]).map((i) => sql`${i}`), sql`, `)})`
    : sql`(c.owner_id = ${userId} or c.lead_manager_id = ${userId}${book})`;
  /*
   * WHAT MOVED, and the lead row is not the only thing that moves a lead.
   * Two of the §12 gate facts are derived from OTHER tables — the distributor
   * appointment's approvals and the agreement on file — and the distributor
   * profile is a third; a decision on any of them changes no `customers` row,
   * so the phone kept the rung locked after the office had opened it.
   */
  const moved = since
    ? sql`and (c.updated_at > ${since}
           or dp.updated_at > ${since}
           or exists (select 1 from mbos_approvals au
                       where au.type = 'distributor_appointment'
                         and au.subject_type = 'customers'
                         and au.subject_id = c.id
                         and au.updated_at > ${since})
           or exists (select 1 from mbos_documents mu
                       where mu.customer_id = c.id
                         and mu.category = 'agreement'
                         and mu.updated_at > ${since}))`
    : sql``;
  const rows = await db.execute<Record<string, unknown>>(sql`
    select c.id, c.name, c.company_name as "companyName", c.phone as mobile,
           c.city, c.area,
           coalesce(c.lead_source, 'manual') as source, c.lead_stage as stage,
           c.lead_estimated_potential_paise as "estimatedPotentialPaise",
           c.lead_next_follow_up_date::text as "nextFollowUpDate",
           c.lead_notes as notes,
           -- WHERE THE SHOP ACTUALLY IS, in words, which went up and never
           -- came back.
           --
           -- lead-intake.ts writes it and leadSchema accepts it from the
           -- handset, so a salesman standing outside a shop could send it; this
           -- query never selected it, so an address corrected at a desk reached
           -- the phone on no pass, ever. What he navigated from instead was a
           -- pin or a city -- and roughly half this book has no pin, which is
           -- exactly the half where the written address is the only thing that
           -- gets anybody to a door.
           --
           -- The handset has had the column since the capture sheet shipped and
           -- app/lead.tsx has drawn it as "Where it is" all along. What was
           -- missing was this line and the one in upsertLeads that reads it.
           c.address,
           -- WHAT THEY WANT, and WHY IT WAS LOST, which also went up and never
           -- came back: handleLead writes both from the phone and the office
           -- edits both at a desk, and neither was selected here, so a
           -- requirement corrected in the office or a loss recorded there was
           -- on no handset. Read in upsertLeads in the same change, because a
           -- field read there and not sent here writes NULL over the row.
           c.lead_requirement as requirement,
           c.lead_lost_reason as "lostReason",
           c.gps_lat as "gpsLat", c.gps_lng as "gpsLng",
           -- The coordinating seat, and the NAME beside it: a salesman with a
           -- commercial question needs somebody to ring, and an id is not a
           -- person. Resolved here rather than on the handset because the
           -- handset holds no user table.
           c.lead_manager_id as "leadManagerId",
           lm.name as "leadManagerName",
           c.lead_hold_reason as "holdReason",
           -- How many times anybody has stood in this shop.
           --
           -- Counted rather than cached: a cached count needs a recompute
           -- path, an invalidation on every visit write, and a way to be
           -- wrong. This is count(*) on mbos_visits_customer_idx for the
           -- handful of open leads one salesman owns.
           (select count(*)::int from mbos_visits v
             where v.customer_id = c.id) as "visitCount",
           case when c.lead_converted_at is not null then c.id end as "convertedCustomerId",
           c.lead_last_activity_date::text as "lastActivityDate",
           /*
            * THE FUNNEL, SENT — and it was not, which made the whole thing
            * one-way.
            *
            * Everything a salesman AUTHORS reached the office perfectly from
            * the first build: the sales type, the eight answers, the checklist,
            * all of it went up. None of it came back. So a lead the office
            * verified, re-typed or corrected showed the phone the version it
            * had already had — and a lead created on the Leads screen in the
            * console arrived on the handset as a bare name with no ladder,
            * where every gate refused it for want of answers that existed.
            * Exactly the shape of the bug that left MBOS with no reference data
            * at all: the authored half worked, so nothing looked broken.
            *
            * Both sides in ONE change, always. A column added here that the
            * handset has no place for throws inside applyPull and rolls back
            * the entire pull, not just the leads.
            *
            * (And no backticks in this comment: it lives inside a sql template
            * literal, where one would end the literal mid-query.)
            */
           c.lead_sales_type as "salesType",
           c.lead_stage_since::text as "stageSince",
           c.customer_type as "customerType",
           c.lead_monthly_volume_litres as "monthlyLitres",
           c.lead_competitor as competitor,
           c.lead_required_product_id as "requiredProductId",
           p.name as "requiredProductName",
           c.contact_person as "contactPerson",
           c.lead_decision_maker as "decisionMaker",
           c.lead_credit_days_wanted as "creditDaysWanted",
           c.lead_application as application,
           c.gstin,
           -- §11.6 — WHETHER ANYBODY CHECKED THE NUMBER, which is the half the
           -- gate actually turns on and the half that never left the office.
           --
           -- lead-gates.ts asks for the number AND this, on purpose: on the web
           -- validateGstin exists so that the salesman who collected the number
           -- is not the man who certifies it. But this column sat on customers
           -- and reached no handset, so the field read undefined, undefined is
           -- not true, and a shop lead could never once climb to Sample/Trial
           -- from the phone — refused in the words "Get their GST number", over
           -- a number already typed in and already verified at a desk. Nothing
           -- failed anywhere: the gate was working exactly as written against a
           -- fact that never arrived.
           --
           -- It goes DOWN only. The inbound lead payload does not name it and
           -- zod strips what it does not name, so a handset cannot certify its
           -- own GST by sending one.
           c.gst_verified as "gstVerified",
           c.lead_qualification as qualification,
           c.lead_next_action as "nextAction",
           c.lead_next_action_date::text as "nextActionDate",
           c.lead_next_action_owner_id as "nextActionOwnerId",
           c.lead_next_action_outcome as "nextActionOutcome",
           c.lead_suspect_decided_at as "suspectDecidedAt",
           c.lead_verified_at as "verifiedAt",
           -- Submit for Verification: held with its owner, when it was last
           -- sent, and when the manager sent it back.
           (c.lead_submit_held_at is not null and c.lead_verified_at is null) as "submitHeld",
           -- Whether THIS person may verify it, filled in after the query for
           -- the leads that owe a verification. Null elsewhere.
           null::boolean as "canVerify",
           c.lead_submitted_at as "submittedAt",
           c.lead_returned_at as "returnedAt",
           c.third_party as "thirdParty",
           c.lead_distributor_salesman_id as "distributorSalesmanId",
           ds.name as "distributorSalesmanName",
           c.lead_expected_order_date::text as "expectedOrderDate",
           c.lead_expected_order_value_paise as "expectedOrderValuePaise",
           -- §5.5 -- THE OTHER TWO THIRDS OF A COMMITMENT, and until they
           -- landed the handset held them in its own key-value store and the
           -- office heard nothing whatever about either.
           --
           -- Mahek's own answer is that a commitment is a date AND a quantity,
           -- with what is in the way recorded beside it. The date has been on
           -- this wire since §18; the size and the blocker had no column here,
           -- no field on the inbound lead schema and nowhere to land -- so a
           -- salesman typed "40 cans, waiting on their approval" into the
           -- sheet, the app said saved, and the office's forecast carried a day
           -- with no size on it.
           --
           -- They go BOTH ways, unlike the GST verdict above: the salesman is
           -- the one standing in the shop being told the number, and the office
           -- corrects a commitment on the Leads screen. So this sends what the
           -- office holds and leadSchema accepts what the phone reports.
           --
           -- (And no backticks in this comment: it lives inside a sql template
           -- literal, where one would end the literal mid-query.)
           c.lead_expected_order_cans as "expectedOrderQuantityCans",
           c.lead_expected_order_blocker_code as "expectedOrderBlockerCode",
           --
           -- ------------------------------------------------------------
           -- EVERY RUNG ABOVE NEGOTIATION WAS STRUCTURALLY UNREACHABLE, and
           -- this block is the whole of why.
           --
           -- lead-gates.ts is mirrored byte-for-byte onto the handset, so the
           -- phone has always known all twenty-three rungs and every condition
           -- on them. What it did not have is the FACTS those conditions read:
           -- the ledger counts, the distributor application, the two approval
           -- steps and the manager review. An absent field is undefined,
           -- undefined is not greater than or equal to 1, and the rung stayed
           -- shut behind a sentence the salesman had no way to act on -- "There
           -- is no order on this account yet" over a shop that had ordered
           -- three times. Nothing failed at either end: the gate was working
           -- exactly as written against facts that never arrived, which is the
           -- same shape as the GST verdict above it and as every other bug on
           -- this wire.
           --
           -- All of it is DERIVED here rather than sent as a flag somebody
           -- ticks, for the reason lead-service.ts gives about the initial
           -- stock order: a boolean beside an order book that disagrees with it
           -- is how the two come apart.
           -- ------------------------------------------------------------
           --
           -- What the ledger says, three counts rather than one join -- a join
           -- across orders and receipts multiplies the rows and produces a
           -- number nobody notices is wrong until a lead has walked up two
           -- rungs it never earned. It is ledgerCounts in lead-service.ts, said
           -- once per lead instead of once per call, and orderCountsSql is what
           -- "did we sell anything" means everywhere in this product.
           (select count(*)::int from orders o
             where o.customer_id = c.id
               and ${orderCountsSql("o")}) as "countingOrderCount",
           -- DERIVED FROM THE LIST, never retyped -- the same reason
           -- orderCountsSql above it is. This read dispatched alone, and
           -- dispatched stopped being the last word the day §N added
           -- in_transit and delivered to the enum: a lead whose order the
           -- shop had confirmed arrived did not satisfy a gate whose own
           -- refusal reads "the material has not reached them yet". Both ends
           -- of this figure move together -- this one and ledgerCounts in
           -- lead-service.ts -- because a handset drawing the rung open and a
           -- server refusing it is the disagreement §28 exists to prevent.
           (select count(*)::int from orders od
             where od.customer_id = c.id
               and ${orderDeliveredSql("od")}) as "deliveredOrderCount",
           (select count(*)::int from payment_receipts pr
             where pr.customer_id = c.id
               and pr.status = 'confirmed') as "confirmedPaymentCount",
           --
           -- §23 -- who invoices this shop. A COUNT and not an id, because the
           -- gate asks how many and a shop on a territory boundary is served by
           -- two. The handset used to answer this from a distributorCustomerId
           -- that reached it on no wire, so a third-party lead the office had
           -- already given a distributor was refused its sample in the words
           -- "Say which distributor invoices this shop".
           (select count(*)::int from customer_distributors cd
              join customers dcx on dcx.id = cd.distributor_customer_id
             where cd.customer_id = c.id and dcx.status <> 'deactivated') as "distributorCount",
           -- And WHO, for the two columns this table has had since the funnel
           -- landed and never once received: the usual one where somebody has
           -- said which is usual, and any of them where nobody has.
           (select cdp.distributor_customer_id from customer_distributors cdp
             where cdp.customer_id = c.id
             order by cdp.is_primary desc, cdp.id asc
             limit 1) as "distributorCustomerId",
           (select dcn.name from customer_distributors cdn
              join customers dcn on dcn.id = cdn.distributor_customer_id
             where cdn.customer_id = c.id
             order by cdn.is_primary desc, cdn.id asc
             limit 1) as "distributorName",
           --
           -- §11 -- the thirty answers, as the ROW rather than as a checklist.
           -- The gate reads the values, so a condition cannot be ticked without
           -- the answer that satisfies it, and the handset has held a
           -- distributorProfile column reading '{}' on every lead since the
           -- funnel shipped. Keyed in the engine's own words rather than the
           -- database's, because the engine is one file on both ends and a
           -- snake_case key would satisfy nothing.
           -- jsonb_build_object and NOT a derived table: a subselect in a
           -- FROM clause may not see dp from the query above it without
           -- LATERAL, and the lateral form buys nothing here.
           case when dp.id is null then null else jsonb_build_object(
             'gstVerified', dp.gst_verified,
             'panVerified', dp.pan_verified,
             'businessAddressVerified', dp.business_address_verified,
             'businessType', dp.business_type,
             'yearsInBusiness', dp.years_in_business,
             'decisionMaker', dp.decision_maker,
             'hasDealerNetwork', dp.has_dealer_network,
             'activeDealerCount', dp.active_dealer_count,
             'territoryCovered', dp.territory_covered,
             'citiesCovered', dp.cities_covered,
             'salesTeamSize', dp.sales_team_size,
             'deliveryCapability', dp.delivery_capability,
             'hasWarehouse', dp.has_warehouse,
             'storageCapacityLitres', dp.storage_capacity_litres,
             'productPortfolio', dp.product_portfolio,
             'competitorBrands', dp.competitor_brands,
             'monthlyPotentialPaise', dp.monthly_potential_paise,
             'initialOrderPotentialPaise', dp.initial_order_potential_paise,
             'investmentCapacityPaise', dp.investment_capacity_paise,
             'expectedMonthlyPurchasePaise', dp.expected_monthly_purchase_paise,
             'creditDaysRequired', dp.credit_days_required,
             'creditLimitRequiredPaise', dp.credit_limit_required_paise,
             'proposedTerritory', dp.proposed_territory,
             'existingDistributorChecked', dp.existing_distributor_checked,
             'territoryConflict', dp.territory_conflict,
             'exclusivityRequested', dp.exclusivity_requested,
             'initialStockCommitmentPaise', dp.initial_stock_commitment_paise,
             'monthlyPurchaseCommitmentPaise', dp.monthly_purchase_commitment_paise,
             'dealerDevelopmentCommitment', dp.dealer_development_commitment,
             'expectedStartDate', dp.expected_start_date::text
           ) end as "distributorProfile",
           --
           -- §12 -- the two approval steps, and neither is the salesman's to
           -- assert. stepIndex 0 is the sales manager putting them forward and
           -- 1 is management appointing them, which is the same chain every
           -- other MBOS decision runs through.
           exists (select 1 from mbos_approvals ar
                    where ar.type = 'distributor_appointment'
                      and ar.subject_type = 'customers'
                      and ar.subject_id = c.id
                      and ar.step_index = 0
                      and ar.state = 'approved') as "managementReviewApproved",
           exists (select 1 from mbos_approvals aa
                    where aa.type = 'distributor_appointment'
                      and aa.subject_type = 'customers'
                      and aa.subject_id = c.id
                      and aa.step_index = 1
                      and aa.state = 'approved') as "distributorApprovalApproved",
           (dp.commercial_terms_agreed_at is not null) as "commercialTermsAgreed",
           -- On FILE, and derived from the library rather than from a boolean
           -- beside it, so "is the agreement signed" stays answerable by
           -- opening the agreement.
           exists (select 1 from mbos_documents md
                    where md.customer_id = c.id
                      and md.category = 'agreement'
                      and md.active) as "agreementOnFile",
           --
           -- §5.3 -- WHEN somebody last said the four conversion figures still
           -- hold, and not whether they are stale. The threshold is
           -- leads.figuresFreshDays, which already rides down with the rest of
           -- the leads.* keys, so the phone can answer the question itself --
           -- which matters, because a handset that has been in a district with
           -- no signal for a week would otherwise be reading a verdict about
           -- last Tuesday.
           c.lead_figures_confirmed_at as "figuresConfirmedAt",
           -- §5.3 -- the sales manager's verdict on the checklist. Only the two
           -- negative ones hold the lead; the gate treats an unreviewed
           -- checklist as passing, and so does a null here.
           c.lead_qualification_review as "qualificationReview",
           -- §4.2 -- who PLACES the order where that is not who approves it.
           -- The eighth qualification condition is satisfied by this OR by a
           -- confirmed decision maker, and with it on no wire the shop where
           -- one man does both could still be asked for a second name.
           c.lead_buyer as buyer,
           --
           -- The office's own marks on the lead, which the phone has never been
           -- given: what it is worth ranking against, when a parked one comes
           -- back, the coded reason it was parked, and where the lead came from
           -- in more words than "manual".
           c.lead_priority as priority,
           c.lead_hold_resume_date::text as "holdResumeDate",
           c.lead_hold_reason_code as "holdReasonCode",
           c.lead_source_detail as "sourceDetail",
           --
           -- §7 -- the two facts the role instruction forks on, under the same
           -- names sales-service.ts sends them by. A commitment is a day AND a
           -- size, and confirmedCommitmentSql is the one place that rule lives:
           -- a date alone escalated the sales manager to "Confirm actual order"
           -- over an order nobody had agreed a quantity or a price for.
           ${sql.raw(confirmedCommitmentSql("c"))} as "hasCommitment",
           exists (select 1 from orders oh
                    where oh.customer_id = c.id
                      and ${orderCountsSql("oh")}) as "hasOrder",
           -- The seat §7 calls the back office. It is a SEAT and not a role --
           -- see access-control.ts -- so the handset resolves its own vantage
           -- by comparing this id with the signed-in user, exactly as it does
           -- with the lead manager beside it.
           c.back_office_am_id as "backOfficeAmId",
           -- AND WHO THAT IS, because an id is not a person and the handset
           -- holds no user table. The lead manager's name has ridden down
           -- beside its own id since the funnel shipped for exactly this
           -- reason; this seat had only the id, so a screen could say it was
           -- filled and never who filled it. §7 gives the back office real work
           -- at several rungs, and "somebody at the office is holding this" is
           -- a worse sentence than a name when the name exists.
           bo.name as "backOfficeAmName",
           -- WHEN THE LEAD WAS ACTUALLY RAISED, which the handset could not say
           -- and had a column that looked as though it could.
           --
           -- upsertLeads binds the moment of the pull into clientCreatedAt, and
           -- that is honest for a lead the salesman raised on the phone: it is
           -- when he typed it in. For a lead the OFFICE raised it is the moment
           -- this handset first saw the row, which is a different fact wearing
           -- a name that reads like the right one -- so an age read off it says
           -- "today" on a four-year-old lead, and says something else again
           -- after a reinstall. Sent as the fact itself, into a column of its
           -- own, because one column cannot carry two facts.
           c.created_at as "createdAt",
           c.updated_at as "updatedAt"
      from customers c
      left join products p on p.id = c.lead_required_product_id
      left join distributor_salesmen ds on ds.id = c.lead_distributor_salesman_id
      left join users lm on lm.id = c.lead_manager_id
      -- The other seat, for the name beside its id. LEFT, because most leads
      -- have nobody in it and a lead with an empty seat still has to come down.
      left join users bo on bo.id = c.back_office_am_id
      -- §11 -- one profile per candidate, kept unique by
      -- distributor_profiles_customer_key, so this join cannot multiply a row.
      left join distributor_profiles dp on dp.customer_id = c.id
      -- The lead manager reads it too, not only the salesman who raised it.
      -- The commercial half of a lead is his to answer, and a screen that
      -- listed only what a person OWNS would hide every lead he was named on.
     where ${whose}
       and c.lead_stage is not null
       and c.lead_archived = false
       -- Not in the lead trash. A trashed lead's tombstone takes it off the
       -- phone; this is what stops the next pull sending it straight back.
       and c.deleted_at is null
       -- on_hold is deliberately NOT excluded. A held lead is a live
       -- prospect with a reason it is not moving, and taking it off the
       -- handset would make "on hold" mean "gone" — which is exactly the
       -- conflation the status exists to end.
       and c.lead_stage not in ('won', 'lost')
       -- Nor anything else that has become a customer: the same clause the
       -- office's own Leads lists leave out, so a desk and a phone agree on
       -- what a lead is. The handset removes such a row on every pass
       -- (releaseConvertedLeads); sending it would only put it back.
       and ${notConverted()}
       -- A THIRD-PARTY SHOP IS A CUSTOMER, not a lead. A distributor we bill
       -- buys from us and sells on to it, and the salesman visits it to take
       -- orders for that distributor. Most of them were CRM leads before they
       -- were marked, and they kept their old stage, so without this line they
       -- came down as leads: listed under Leads, opened on the funnel, and
       -- asked to be qualified as Suspects. They reach the handset through the
       -- customers channel, like every other shop in his book.
       and not c.third_party
       ${moved}
     order by c.lead_next_follow_up_date asc nulls last
  `);
  /* Whether the phone draws the verify tile, asked of the same rule the server
     applies when the verification arrives. Only the leads that owe one. */
  const owing = rows.filter((r) => r.stage === "prospect" && !r.verifiedAt);
  if (owing.length) {
    const [me] = await db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, userId));
    for (const r of me ? owing : []) r.canVerify = await canDecideProspect(me, r.id as string);
  }
  return rows;
}

/**
 * §8 — THE OFFICE'S OWN CALL TO THE SHOP, coming back down.
 *
 * `mbos_lead_validations` has travelled one way since it was written. The
 * handset records a call (`app/validate.tsx`), sends it, and the office keeps
 * it; a call the office made reached the phone on no channel at all. So a
 * salesman saw only the calls he had made himself, and the one thing this call
 * produces that nothing else could — the shop's own answer standing beside the
 * one he wrote down — was produced for the office alone.
 *
 * **IT LANDS IN THE SAME TABLE THE HANDSET WRITES**, and the alternative is
 * worse than it looks. `handleLeadValidation` keeps `item.entityId` as the row
 * id, so a call this phone made comes back as ITSELF; a second, office-only
 * table would hold a copy of every one of them and the record would show each
 * call twice. It is the shape `leads` and `samples` already have — an OWNED
 * table with an office end — and it carries their guard with it: `upsert` is
 * given `lead_validations.syncState = 'synced'`, so a call sitting in the
 * outbox is never written over by the office's answer to an older one.
 *
 * **AND IT SENDS ALL SEVENTEEN NOW, WHICH IS A REVERSAL.** It sent five, on the
 * reasoning that §8's check ON the salesman — did he visit, did he explain
 * Mahek, did any of it land — is a check he learns to anticipate once he can
 * read it on his own phone, and that the rest were the office's working notes
 * with no screen here asking for them. The first half of that was a real
 * argument and it lost to a worse outcome: the handset WRITES this table, so
 * five columns on the wire meant a call made from a car recorded five answers
 * and the office's own recorded seventeen, into one table, with nothing on any
 * row saying which kind it was. A report counting "how many said credit was the
 * problem" cannot be read at all against that.
 *
 * What is left of the old worry is that the manager's three are answers ABOUT
 * the salesman holding the phone. They are his lead's record either way — the
 * office already rings him about them — and a record he is shown is one he can
 * argue with, which is the whole reason `calledByName` rides down beside them.
 *
 * ONE FUNCTION, bootstrap and delta both, because a column the first sends and
 * the second does not is a value that is right on the day he signed in and
 * stale for the life of the installation: `pullCursor` is set once and cleared
 * by nothing.
 *
 * `since` makes it a delta as well as a bootstrap, like `openSamples`: a
 * verdict reached this morning has to reach the phone before the salesman next
 * walks into that shop, not at his next sign-in.
 */
async function leadValidations(userId: string, since?: string | null) {
  return db.execute<Record<string, unknown>>(sql`
    select k.id, k.customer_id as "customerId",
           -- Epoch milliseconds, because the handset column is an INTEGER and
           -- every instant in that database is one. A timestamp cast to text
           -- would land as a string in a numeric column and sort as one.
           (extract(epoch from k.called_at) * 1000)::double precision as "calledAt",
           k.reached,
           k.product_feedback as "productFeedback",
           k.quality_feedback as "qualityFeedback",
           k.dispatch_feedback as "dispatchFeedback",
           k.salesman_feedback as "salesmanFeedback",
           -- THE FOUR THAT MAKE THE CONTRADICTION VISIBLE. They are never
           -- written over the lead's own columns, at either end -- what the
           -- salesman was told standing in the shop and what the office was
           -- told on the phone are two readings of one shop, and the record is
           -- worth having precisely where they differ.
           k.confirmed_requirement as "confirmedRequirement",
           k.confirmed_monthly_volume_litres as "confirmedMonthlyVolumeLitres",
           k.confirmed_competitor as "confirmedCompetitor",
           k.confirmed_potential_paise as "confirmedPotentialPaise",
           -- AND THE TWELVE THAT HAD NO WIRE AT ALL. The office asks all
           -- seventeen and so does the phone, so a call arriving here with
           -- twelve of them dropped reads on the record as a shorter
           -- conversation rather than as a payload with a hole in it. Every one
           -- of these has a column on the handset; a column it had no place for
           -- would throw in applyPull and roll back the WHOLE pull, not this
           -- channel.
           k.salesman_visited as "salesmanVisited",
           k.mahek_explained as "mahekExplained",
           k.product_understood as "productUnderstood",
           k.current_product as "currentProduct",
           k.growth_potential as "growthPotential",
           k.price_concern as "priceConcern",
           k.genuine_interest as "genuineInterest",
           k.credit_concern as "creditConcern",
           k.competitor_concern as "competitorConcern",
           -- §5.4 decides a sample on these three, and it decides it on what
           -- the SHOP said rather than on the salesman being ready to ask.
           k.ready_for_trial as "readyForTrial",
           k.ready_for_commercial as "readyForCommercial",
           k.ready_for_order as "readyForOrder",
           k.verdict, k.verdict_reason as "verdictReason", k.notes,
           -- An id is not a person and this app holds no user table, so the
           -- name is resolved here -- the same reason leadManagerName rides
           -- beside its own id on the lead.
           u.name as "calledByName",
           -- NOT NULL on the handset, and it has to be filled for a row the
           -- office authored: the office's own call has no client clock, so
           -- the server's stamp stands in for it. Sent rather than stamped on
           -- arrival because a value the handset invents on every pull is one
           -- that moves forward on every pull.
           (extract(epoch from coalesce(k.client_created_at, k.server_created_at)) * 1000)::double precision
             as "clientCreatedAt",
           (extract(epoch from k.server_created_at) * 1000)::double precision as "serverCreatedAt",
           -- WHICH DOOR wrote it, kept rather than guessed. Null here means the
           -- office, and the column is NOT NULL on the phone.
           coalesce(k.device_id, 'server') as "deviceId"
      from mbos_lead_validations k
      join customers c on c.id = k.customer_id
      left join users u on u.id = k.called_by_user_id
      -- The same reach openLeads has, and said the same way: a validation may
      -- not arrive for a lead this handset does not hold, or it lands against a
      -- customerId nothing on the phone can resolve.
     where (c.owner_id = ${userId} or c.lead_manager_id = ${userId})
       and c.deleted_at is null
       ${since ? sql`and k.updated_at > ${since}` : sql``}
     order by k.called_at desc
     limit 500
  `);
}

/**
 * §5.2 — WHO CHANGED WHAT, AND WHY, on the lead's own findings.
 *
 * `lead_verification_corrections` is written from both doors — a manager on
 * the web, and the salesman's own second visit through `leadSchema.fieldChecks`
 * — and was sent down by neither. The corrected VALUES reach the phone on the
 * lead, so what the salesman sees is his figure silently replaced with nothing
 * saying who replaced it or why. That is the exact "silent overwrite" the whole
 * mechanism exists to prevent, kept on the web and broken on the phone.
 *
 * All three verdicts come down, not just corrections. A confirmation is the
 * evidence that somebody asked again and got the same answer, and `unverified`
 * — we asked and could not establish it — is a third fact that is neither.
 * Folding either into the other destroys the only reason to record it.
 *
 * `validationId` rides with the row because null is the answer to WHICH DOOR:
 * a check made on a call names one, a check made standing in the shop names
 * none, and those read differently to the man deciding whether to argue with
 * the figure.
 *
 * It is a REFERENCE table on the handset and nothing there writes it: a
 * salesman's own checks wait in `kv` until a save carries them up, and they
 * come back as rows through this. The delta gate is `changed_at` rather than an
 * `updated_at`, which this table does not have and must not — it is append-only,
 * so a row never changes and the moment it was written is the only cursor it
 * could ever need.
 */
async function leadFieldChecks(userId: string, since?: string | null) {
  return db.execute<Record<string, unknown>>(sql`
    select x.id, x.customer_id as "customerId",
           x.validation_id as "validationId",
           x.field, x.verdict, x.original, x.corrected, x.reason,
           x.changed_by_id as "changedById",
           -- Readable after the account is gone, which is why the office stores
           -- the name on the row rather than joining for it.
           x.changed_by_name as "changedByName",
           (extract(epoch from x.changed_at) * 1000)::double precision as "changedAt"
      from lead_verification_corrections x
      join customers c on c.id = x.customer_id
     where (c.owner_id = ${userId} or c.lead_manager_id = ${userId})
       and c.deleted_at is null
       ${since ? sql`and x.changed_at > ${since}` : sql``}
     order by x.changed_at desc
     limit 500
  `);
}

/**
 * The last N events for each customer, in one query.
 *
 * A window function rather than N queries: a book of six hundred shops would
 * otherwise be six hundred round trips to a database three hundred
 * milliseconds away, which is the bootstrap taking three minutes.
 */
/**
 * What the office knows this shop bought, newest first, capped per customer.
 *
 * The record's Orders tab was a placeholder and the cheap fix was to render it
 * off the timeline, which already syncs. Production says no: 10,874 orders
 * against 61 order timeline events. A tab built that way would show one order
 * to a salesman standing in a shop that has placed forty — and be believed.
 *
 * Capped the same way `recentTimeline` is, and for the same reason: a book of
 * 587 customers must not put its whole order history on a phone.
 *
 * `total_amount` is what was actually billed or typed. Nothing here reaches for
 * the catalogue to value a line — `products.priceSource` is still unset, and a
 * confident wrong figure on a customer's record is worse than no figure.
 */
async function recentOrders(ids: string[], perCustomer: number, changedSince?: string) {
  if (!ids.length) return [];
  const idList = sql`(${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`;
  /* ONLY THE SHOPS WHOSE ORDERS MOVED, on a delta. It sent every shop's ten
     on every pull — twenty-six thousand rows a minute for a book of 2,587 —
     because an eleventh order displaces a row rather than changing one. The
     answer to that is to send the CURRENT ten for any shop with an order that
     moved since the cursor, and let the handset prune to ten; a shop with no
     order touched has nothing new to say. */
  /*
   * AND THE ORDERS DELIVERED TO A SHOP, not only the ones billed to it (Nov
   * 2026). A third-party shop is invoiced through its distributor, so every
   * order it ever received sits under the distributor's id and its own Orders
   * tab read empty — while the salesman stood in it. Each such order comes
   * down a second time under the delivery shop, as `<order id>@<shop id>` so
   * the handset's one-row-per-id table can hold both copies; the journey's
   * "already counted" check strips the suffix.
   */
  const onlyChanged = (col: ReturnType<typeof sql.raw>) =>
    changedSince
      ? sql`and ${col} in (
              select coalesce(oc.delivery_customer_id, oc.customer_id) from orders oc
               where (oc.customer_id in ${idList} or oc.delivery_customer_id in ${idList})
                 and oc.updated_at > ${changedSince}
              union
              select oc.customer_id from orders oc
               where oc.customer_id in ${idList} and oc.updated_at > ${changedSince}
            )`
      : sql``;
  return db.execute<Record<string, unknown>>(sql`
    select id, "customerId", "orderedAt", status, "valuePaise", lines, "orderNo"
      from (
        select x.*,
               row_number() over (
                 partition by x."customerId" order by x."orderedAtTs" desc, x.id desc
               ) as rn
          from (
            select o.id, o.customer_id as "customerId", o.ordered_at as "orderedAtTs",
                   (o.ordered_at at time zone ${APP_TIMEZONE})::date::text as "orderedAt",
                   o.status::text as status,
                   o.total_amount as "valuePaise",
                   coalesce(jsonb_array_length(o.line_items), 0) as lines,
                   o.order_no as "orderNo"
              from orders o
             where o.customer_id in ${idList}
               ${onlyChanged(sql.raw("o.customer_id"))}
            union all
            select o.id || '@' || o.delivery_customer_id, o.delivery_customer_id, o.ordered_at,
                   (o.ordered_at at time zone ${APP_TIMEZONE})::date::text,
                   o.status::text,
                   o.total_amount,
                   coalesce(jsonb_array_length(o.line_items), 0),
                   o.order_no
              from orders o
             where o.delivery_customer_id in ${idList}
               and o.delivery_customer_id <> o.customer_id
               ${onlyChanged(sql.raw("o.delivery_customer_id"))}
          ) x
      ) ranked
     where rn <= ${perCustomer}
     order by "customerId" asc, "orderedAt" desc
  `);
}

/**
 * And what it has paid. Every receipt, whatever its status.
 *
 * A REJECTED or REVERSED receipt is shown rather than hidden, because it is a
 * fact about the account the salesman will be asked about — "we paid that" —
 * and a statement that silently drops it leaves him with no answer. The status
 * rides along so the screen can say which it is; only `confirmed` money has
 * moved anything.
 *
 * A WINDOW rather than the last ten, for the reason the bills channel beside
 * it gives: ten receipts is two months on an account that pays weekly, and the
 * statement it feeds offers "this financial year". Windowed, it can also be
 * `since`-gated, which is what keeps the extra rows off every pull — a receipt
 * inside the window is either already on the phone or has a moved
 * `updated_at`, and there is no third case, because nothing removes a receipt.
 */
async function recentPayments(
  ids: string[],
  window: { from: string; updatedSince?: Date },
) {
  if (!ids.length) return [];
  return db.execute<Record<string, unknown>>(sql`
    select r.id, r.customer_id as "customerId",
           r.received_at::text as "receivedAt",
           r.amount as "amountPaise",
           r.mode, r.reference, r.status::text as status
      from payment_receipts r
     where r.customer_id in ${sql`(${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`}
       and r.received_at >= ${window.from}
       ${window.updatedSince ? sql`and r.updated_at > ${window.updatedSince.toISOString()}` : sql``}
     order by r.customer_id asc, r.received_at desc
  `);
}

/**
 * The oldest day the handset carries a bill or a receipt for.
 *
 * `mbos.sync.statementMonths` in months, resolved to a date here so the two
 * channels that read it cannot disagree by a day — and so the handset's own
 * pruning, which is handed the same date, cannot either.
 */
function statementFrom(day: BusinessDate, months: number): string {
  /*
   * NO `Date` ANYWHERE IN HERE, and the repo's own grep guard is what insisted.
   *
   * The obvious spelling is `new Date(Date.UTC(y, m - 1 - months, 1))` read
   * back with `toISOString().slice(0, 10)`, and on a date-only value built in
   * UTC that is actually correct. The guard in §11 refuses it anyway and is
   * right to: the pattern it matches is the bug, and a reader cannot tell this
   * instance from the ten that were wrong without reconstructing the argument
   * above. `BusinessDate` is a `YYYY-MM-DD` string and months are integers, so
   * this needs no clock at all.
   *
   * THE FIRST OF THE MONTH, not the same day-of-month thirteen months back.
   * Two reasons and the second is the one that matters: subtracting a month
   * from the 31st lands on a day that month does not have, and a boundary that
   * moves every single day churns rows through the delta for nothing — a bill
   * that fell out of the window overnight would be re-pruned on every handset
   * every morning. This moves once a month.
   */
  const [y, m] = day.split("-").map(Number);
  const total = y * 12 + (m - 1) - months;
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  return `${year}-${String(month).padStart(2, "0")}-01`;
}

/**
 * WHAT THE MONEY IS AGAINST — the open bills, read off the Accounts ledger.
 *
 * The handset has always carried `outstandingPaise`, one number, and a
 * salesman could tell a shop it owed ₹47,000 without being able to say which
 * invoices that was. Worse, `handlePayment` has accepted `billIds` since it
 * was written — it validates each against the customer's open bills and runs
 * the same pure `allocate` the record form runs — and nothing on the handset
 * ever filled it. So every rupee collected in the field was spread OLDEST
 * FIRST, including from the customer standing there paying against the
 * invoice in his hand. AGENTS.md says newest-first exists for exactly that
 * person; the field was the one place it could not be expressed.
 *
 * IT IS THE ACCOUNTS READ, not a second one. `listBills` is what the ledger,
 * the Outstanding screen and `listOutstandingByCustomer` all go through, so
 * the due date resolved from the customer's term, the aging and
 * `paymentPosition` are worked out once. A handset totalling a debt from its
 * own query is how a salesman and an accounts clerk come to disagree about a
 * bill in front of the customer.
 *
 * IT WAS `openOnly` AND CAPPED AT TEN, and that was the collections question
 * rather than the ledger one. It is both now, because the customer record grew
 * a statement: a salesman is asked what was billed in July as often as he is
 * asked what is still owed, and a settled bill — which is 10,405 of the 10,815
 * on this book — was on no screen he could reach. So the channel carries every
 * bill inside a WINDOW (`mbos.sync.statementMonths`) and the open ones are a
 * filter the screen applies, not a filter the wire applies.
 *
 * Dropping `openOnly` is what lets this be a DELTA at all, which is the trade
 * that pays for the extra rows. The old channel could not be `since`-gated,
 * and its own comment says why: a bill leaving the open set because somebody
 * settled it has no row left to carry a cursor, so the whole set had to be
 * re-sent on every pull. Sending every bill in the window removes that case —
 * a bill only leaves by ageing out, which is a date the handset can see for
 * itself — and `bills.updated_at` moves when a receipt against it is
 * confirmed, which is the one thing that changes a balance.
 *
 * It is still NOT cut by financial year. The oldest debt on an account is
 * usually last year's and it is the first thing anybody chases, so the window
 * is rolling and generous rather than aligned to April.
 *
 * The payload is TRIMMED rather than forwarded. `listBills` returns the
 * customer's name and the aging bucket, neither of which the handset has a
 * column for, and one extra key on the wire empties the phone.
 */
async function customerBills(
  principal: MbosPrincipal,
  ids: string[],
  window: { from: string; updatedSince?: Date },
) {
  if (!ids.length) return [];

  /*
   * EVERY OPEN BILL, WHATEVER ITS AGE (Nov 2026). The window is the
   * statement's; it is not the debt's. A bill older than
   * `mbos.sync.statementMonths` that is still unpaid is the oldest debt on the
   * account — the one the overdue rule and the collector are about — and the
   * window took it off the phone. So the first send is "in the window, or
   * open", and a delta sends any bill that MOVED, in the window or not: an old
   * open bill being settled is exactly a change the phone has to hear, and
   * the handset prunes an old one once it reads settled.
   */
  const rows = await listBills(
    window.updatedSince
      ? { customerIds: ids, updatedSince: window.updatedSince }
      : { customerIds: ids, openOrFrom: window.from },
    principal,
  );
  if (!rows.length) return [];

  const lines = await billLines(rows.map((b) => b.id));

  /* Oldest first within each customer: that is the order they get chased in,
     and it is the order the automatic spread would settle them in. */
  const ordered = [...rows].sort((a, z) => a.billDate.localeCompare(z.billDate));

  return ordered.map((b) => ({
    id: b.id,
    customerId: b.customerId,
    billNo: b.billNo,
    billDate: b.billDate,
    dueDate: b.dueDate,
    amountPaise: b.amount,
    paidPaise: b.paid,
    balancePaise: b.balance,
    overdueDays: b.overdueDays,
    disputed: b.disputed ? 1 : 0,
    /* Settled, part paid or open, as Accounts holds it. The handset used to
       be sent open bills only, so "which" was never a question it could ask. */
    status: b.status,
    /* WHAT WAS ON IT, as JSON text.
       A column rather than a channel of its own: a bill's lines never change
       after it is raised, so they travel with the row that carries them and
       there is no second table to keep in step, no second cursor, and no
       moment where a bill has arrived and its contents have not. */
    lines: JSON.stringify(lines.get(b.id) ?? []),
    lineCount: (lines.get(b.id) ?? []).length,
    /*
     * Whether anybody has spoken for this bill, carried so the screen can say
     * which kind of number the balance is. On an `unstated` bill it is the
     * full amount purely because nothing has been recorded against it either
     * way — it is not a debt, `recomputeOutstanding` keeps it out of the
     * figure above it, and drawing it as one would be the imported-book
     * mistake arriving on a phone.
     */
    paymentPosition: b.paymentPosition,
  }));
}

/** One line of a bill, as the shop would read it off the invoice. */
export type BillLine = { product: string; qty: number; amountPaise: number | null };

/**
 * WHAT WAS ACTUALLY ON EACH BILL, from the two places a line can live.
 *
 * A sales bill IS the order — AGENTS.md says so, and every one of the 10,815
 * bills on this book carries an `order_id` — so the lines are the order's. But
 * an order records them in one of two ways depending on who took it, and a
 * query that knew about only one would answer honestly for most bills and
 * silently show nothing for the rest:
 *
 *   - the sheet and the handset write `orders.line_items`, a jsonb array
 *     carrying the product as a NAME, because the external system has no
 *     product ids;
 *   - the CRM writes `interaction_product_lines`, keyed on the CALL the order
 *     came out of, with a real product id.
 *
 * 10,867 of 10,957 orders are the first kind and 90 are the second, which is
 * exactly the ratio that makes the second easy to forget and impossible to
 * notice: ninety bills would show "no lines recorded" and nobody would work
 * out why.
 *
 * The amount is whatever was billed, and is NULL where nothing was — the
 * product master holds no prices (`canValueOrders()` still answers no), and a
 * quantity times nothing is not a figure to put in front of a customer.
 */
export async function billLines(billIds: string[]): Promise<Map<string, BillLine[]>> {
  const out = new Map<string, BillLine[]>();
  if (!billIds.length) return out;
  const ids = sql`(${sql.join(billIds.map((i) => sql`${i}`), sql`, `)})`;

  const rows = await db.execute<{
    billId: string;
    product: string;
    qty: number;
    amountPaise: string | number | null;
  }>(sql`
    select b.id as "billId",
           li->>'product' as product,
           coalesce((li->>'quantity')::numeric, 0) as qty,
           nullif(li->>'amount', '')::numeric as "amountPaise"
      from bills b
      join orders o on o.id = b.order_id
      cross join lateral jsonb_array_elements(o.line_items) as li
     where b.id in ${ids}
       and o.line_items is not null

    union all

    select b.id as "billId",
           p.name as product,
           l.quantity as qty,
           null as "amountPaise"
      from bills b
      join orders o on o.id = b.order_id
      join interaction_product_lines l on l.interaction_id = o.call_id
      join products p on p.id = l.product_id
     where b.id in ${ids}
       and o.line_items is null
       and o.call_id is not null
  `);

  for (const r of rows) {
    const at = out.get(r.billId) ?? [];
    at.push({
      product: r.product,
      qty: Number(r.qty),
      amountPaise: r.amountPaise == null ? null : Math.round(Number(r.amountPaise)),
    });
    out.set(r.billId, at);
  }
  return out;
}

async function recentTimeline(ids: string[], perCustomer: number) {
  if (!ids.length) return [];
  return db.execute<Record<string, unknown>>(sql`
    select id, "customerId", "eventType", "sourceApp", "sourceRecordId",
           "occurredAt", actor, summary
      from (
        select t.id, t.customer_id as "customerId", t.event_type as "eventType",
               t.source_app as "sourceApp", t.source_record_id as "sourceRecordId",
               /* EPOCH MILLISECONDS, because that is what the handset's own
                  writes put in this column. See the note in the handset's
                  schema: timeline_events.occurredAt is INTEGER NOT NULL there,
                  and data/visits.ts and data/orders.ts write Date.now() into
                  it for the events this salesman raises himself.

                  Sent as a timestamptz it came across as the STRING
                  2026-09-11 01:28:55.168+05:30, which SQLite cannot convert to
                  an integer and therefore stores as TEXT, in the same column,
                  beside real integers.

                  Two things break, and the second is the one nobody would look
                  for. new Date(...) on that string gives the screen a date it
                  renders as NaN undefined. And SQLite orders ALL integers
                  before ALL text, so ordering by occurredAt desc puts every
                  event the office sent on one side of every event the phone
                  wrote, whatever the dates say - a timeline in an order that
                  has nothing to do with time.

                  double precision rather than bigint: the driver hands a
                  bigint back as a string, which is this same bug one cast
                  along. It is the spelling the journey and approval channels
                  beside this one already use.

                  NO BACKTICKS IN HERE. This comment sits inside a sql template
                  literal, and one would end it. */
               (extract(epoch from t.occurred_at) * 1000)::double precision as "occurredAt",
               t.actor_user_id as actor,
               t.summary,
               row_number() over (
                 partition by t.customer_id order by t.occurred_at desc, t.id desc
               ) as rn
          from timeline_events t
         where t.customer_id in ${sql`(${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`}
      ) ranked
     where rn <= ${perCustomer}
     order by "customerId" asc, "occurredAt" desc
  `);
}

const TIMELINE_PER_PULL = 2000;

/**
 * THE TIMELINE ON A DELTA, in the bootstrap's shape.
 *
 * It was a second spelling inside `buildPull` that sent `occurred_at` as a
 * timestamp — the very string `recentTimeline` above explains SQLite stores as
 * TEXT in an INTEGER column, so every event after sign-in rendered as a date
 * of NaN and sorted after every event the phone wrote. Same columns as
 * `recentTimeline`, same epoch milliseconds, and the WIRE test covers it.
 *
 * `createdAt` is the order and the cursor's clamp, and is taken off before the
 * row is sent — see `buildPull`.
 */
async function timelineSince(ids: string[], sinceIso: string) {
  if (!ids.length) return { rows: [] as Record<string, unknown>[], lastAt: null as Date | null };
  const rows = await db.execute<Record<string, unknown> & { createdAt: Date | string }>(sql`
    select t.id, t.customer_id as "customerId", t.event_type as "eventType",
           t.source_app as "sourceApp", t.source_record_id as "sourceRecordId",
           (extract(epoch from t.occurred_at) * 1000)::double precision as "occurredAt",
           t.actor_user_id as actor,
           t.summary,
           t.created_at as "createdAt"
      from timeline_events t
     where t.customer_id in ${sql`(${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`}
       and t.created_at > ${sinceIso}
     order by t.created_at asc
     limit ${TIMELINE_PER_PULL}
  `);
  const lastAt = rows.length === TIMELINE_PER_PULL ? asDate(rows[rows.length - 1].createdAt) : null;
  return { rows: rows.map((r) => without(r, "createdAt")), lastAt };
}

/**
 * HIS EXPENSES AND ALLOWANCES, as the office now holds them.
 *
 * Sent WHOLE on every pull, over the window an expense may still be logged
 * in — never `since`-gated, for the reason `customerTargetsFor` is not: what
 * changes a row here is as often a decision on its approval, or an allowance
 * re-worked from a trip the trail has only now measured, as the row itself.
 * And an allowance can go away altogether (a trip re-moded to walking pays
 * nothing, and a ₹0 line is never kept), which only a whole list can say.
 *
 * The handset upserts every row and drops any ALLOWANCE in the window this
 * list no longer names. Expenses he logged are never dropped on the phone —
 * they are his, and one the office lost is something he has to be able to see.
 *
 * Every state and amount comes from `lib/expense-money-sql.ts`, the same
 * reading the Expenses desk and the salary screen make.
 */
export type ExpenseBook = { from: string; rows: unknown[] };

const EXPENSE_BOOK_LIMIT = 400;

export async function expenseBookFor(userId: string): Promise<ExpenseBook> {
  const day = await today();
  const window = (await getConfig())["mbos.expenses.backdatedDaysAllowed"];
  const from = addDays(day, -Math.max(window, 31));
  const rows = await db.execute<Record<string, unknown>>(sql`
    select e.id, e.user_id as "userId", e.expense_date::text as "spentOn",
           e.category::text as category, coalesce(e.kind, e.category::text) as kind,
           e.amount_paise::int as "amountPaise", e.remarks,
           e.bill_photo_id as "billPhotoId", e.expense_day_id as "expenseDayId",
           (case when ${isAllowanceSql("e")} then 1 else 0 end) as allowance,
           ${expenseStateSql("e")} as state,
           ${approvedAmountSql("e")}::int as "approvedAmountPaise",
           ${decisionNoteSql("e")} as "decisionNote",
           (extract(epoch from coalesce(e.client_created_at, e.server_created_at)) * 1000)::double precision as "clientCreatedAt",
           (extract(epoch from e.server_created_at) * 1000)::double precision as "serverCreatedAt"
      from mbos_expenses e
     where e.user_id = ${userId}
       and e.superseded_by_id is null
       and e.expense_date >= ${from}::date
     order by e.expense_date desc, e.server_created_at desc
     limit ${EXPENSE_BOOK_LIMIT}
  `);
  return { from, rows: rows as unknown[] };
}

/**
 * HIS OWN REQUESTS, for a phone that holds none of them — a reinstall, a new
 * handset.
 *
 * Leave, expense claims, tours and the approvals behind them are OWNED and were
 * never sent down at all, by the rule that a sync must not write over what
 * somebody authored offline. So a salesman who changed phones saw nothing he
 * had asked for, and an approval decided afterwards landed on no row. The
 * handset only ever fills a GAP with these (`fillOwnHistory`), so a request
 * saved a minute ago without signal still wins.
 *
 * In the HANDSET'S column names — a pulled row is a local row — and with the
 * state those screens read, derived from the request's latest approval
 * exactly as `applyApprovals` derives it on the way down.
 */
const OWN_HISTORY_DAYS = 180;

/**
 * HIS TOURS, in the handset's column names — the bootstrap's `myTours` and the
 * delta's, ONE function so the two cannot drift (mbos-sync-wire.md). The delta
 * passes its cursor and gets the tours that changed, or whose decision did:
 * an office-proposed tour (approved as it is created) and a "back home" end
 * both have to reach a phone that already signed in. The handset fills a gap
 * with each row and refreshes `nights`/`endedOn`/`advancePaise` on one it
 * already holds. `state` is the handset's word, as `applyApprovals` writes it.
 */
export async function myToursFor(userId: string, sinceIso?: string) {
  const verdict = sql`(
    select case ap.state::text
             when 'approved' then 'Approved'
             when 'partially_approved' then 'Approved'
             when 'rejected' then 'Rejected'
             else 'Pending' end
      from mbos_approvals ap
     where ap.subject_type = 'tour' and ap.subject_id = t.id
     order by ap.updated_at desc
     limit 1
  )`;
  const changed = sinceIso
    ? sql`and (t.updated_at > ${sinceIso}::timestamptz
               or exists (select 1 from mbos_approvals ap2
                           where ap2.subject_type = 'tour' and ap2.subject_id = t.id
                             and ap2.updated_at > ${sinceIso}::timestamptz))`
    : sql``;
  return db.execute<Record<string, unknown>>(sql`
      select t.id, t.user_id as "userId", t.start_date::text as "startDate",
             t.end_date::text as "endDate", t.cities, t.purpose,
             t.estimated_cost_paise as "estimatedCostPaise", t.notes,
             /* Called off reads as itself, not as a refusal: HR cancelled it,
                or he declined it. */
             case when t.cancelled_at is null then coalesce(${verdict}, 'Pending')
                  when t.cancelled_by_id = t.user_id then 'Declined'
                  else 'Cancelled' end as state,
             /* Outstation mode (0407). nights goes down as the JSON text the
                handset's TEXT column holds; the advance is the APPROVED one,
                null until somebody approves — see tour-service.ts. */
             t.nights::text as nights, t.travel_mode as "travelMode",
             t.ended_on::text as "endedOn",
             (extract(epoch from t.started_at) * 1000)::double precision as "startedAt",
             (extract(epoch from t.ended_at) * 1000)::double precision as "endedAt",
             (${tourAdvanceSql(sql`t.id`, sql`t.estimated_cost_paise`)})::double precision as "advancePaise",
             (extract(epoch from coalesce(t.client_created_at, t.server_created_at)) * 1000)::double precision as "clientCreatedAt",
             (extract(epoch from t.server_created_at) * 1000)::double precision as "serverCreatedAt"
        from mbos_tours t
       where t.user_id = ${userId}
         and t.end_date >= (now() at time zone ${APP_TIMEZONE})::date - ${OWN_HISTORY_DAYS}::int
         ${changed}
       order by t.start_date
       limit 200
    `);
}

async function ownHistory(userId: string) {
  const verdict = (subject: string, idCol: SQL) => sql`(
    select case ap.state::text
             when 'approved' then 'Approved'
             when 'partially_approved' then 'Approved'
             when 'rejected' then 'Rejected'
             else 'Pending' end
      from mbos_approvals ap
     where ap.subject_type = ${subject} and ap.subject_id = ${idCol}
     order by ap.updated_at desc
     limit 1
  )`;

  const [leave, expenses, tours, approvals] = await Promise.all([
    db.execute<Record<string, unknown>>(sql`
      select l.id, l.user_id as "userId", l.leave_type::text as kind,
             l.from_date::text as "fromDate", l.to_date::text as "toDate",
             l.days, coalesce(l.reason, '') as reason,
             case when l.cancelled_at is not null then 'Withdrawn'
                  else coalesce(${verdict("leave", sql`l.id`)}, 'Pending') end as state,
             (extract(epoch from coalesce(l.client_created_at, l.server_created_at)) * 1000)::double precision as "clientCreatedAt",
             (extract(epoch from l.server_created_at) * 1000)::double precision as "serverCreatedAt"
        from mbos_leave_requests l
       where l.user_id = ${userId}
         and l.to_date >= (now() at time zone ${APP_TIMEZONE})::date - ${OWN_HISTORY_DAYS}::int
    `),
    db.execute<Record<string, unknown>>(sql`
      select e.id, e.user_id as "userId", e.expense_date::text as "spentOn",
             e.category::text as category, e.amount_paise::int as "amountPaise",
             e.remarks, e.kind,
             /* The one reading of a line's state, said in the handset's words:
                an allowance and a part approval are both money he is getting. */
             (case ${expenseStateSql("e")}
                when 'pending' then 'Pending'
                when 'rejected' then 'Rejected'
                else 'Approved' end) as state,
             (case when ${isAllowanceSql("e")} then 1 else 0 end) as allowance,
             ${decisionNoteSql("e")} as "decisionNote",
             (extract(epoch from coalesce(e.client_created_at, e.server_created_at)) * 1000)::double precision as "clientCreatedAt",
             (extract(epoch from e.server_created_at) * 1000)::double precision as "serverCreatedAt"
        from mbos_expenses e
       where e.user_id = ${userId}
         and e.expense_date >= (now() at time zone ${APP_TIMEZONE})::date - ${OWN_HISTORY_DAYS}::int
    `),
    myToursFor(userId),
    db.execute<Record<string, unknown>>(sql`
      select ap.id, ap.type::text as type, ap.subject_type as "subjectType",
             ap.subject_id as "subjectId", ap.reason,
             (extract(epoch from ap.requested_at) * 1000)::double precision as "requestedAt",
             d.name as "approverName", ap.state::text as state,
             (extract(epoch from ap.decided_at) * 1000)::double precision as "decidedAt",
             ap.decision_note as "decisionNote",
             ap.approved_amount_paise as "approvedAmountPaise",
             (extract(epoch from coalesce(ap.client_created_at, ap.requested_at)) * 1000)::double precision as "clientCreatedAt"
        from mbos_approvals ap
        left join users d on d.id = ap.approver_user_id
       where ap.requested_by_user_id = ${userId}
         and ap.requested_at >= now() - (${OWN_HISTORY_DAYS}::int * interval '1 day')
    `),
  ]);

  return { myLeaveRequests: leave, myExpenses: expenses, myTours: tours, myApprovals: approvals };
}

/** A row with one key taken off — what a channel ordered or clamped on but
    the handset has no column for. */
function without<T extends Record<string, unknown>>(row: T, key: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  delete out[key];
  return out;
}

/**
 * NOTIFICATIONS SEND THEIR TIME AS EPOCH MILLISECONDS — the handset's column is
 * `INTEGER NOT NULL` and its own rows are written with `Date.now()`. Sent as a
 * Date they became ISO strings stored as TEXT beside integers, and SQLite sorts
 * all text above all integers: every office notification sat above every one
 * the phone raised, whatever their times, and a fresh "Order not accepted"
 * could fall past the hundred-row limit.
 */
function notificationsForWire<T extends { createdAt?: unknown }>(rows: T[]): T[] {
  return rows.map((n) =>
    n.createdAt == null ? n : { ...n, createdAt: asDate(n.createdAt)?.getTime() ?? Date.now() },
  );
}

/**
 * Today's attendance row, or null.
 *
 * The ONLY owned record this payload carries, and it earns the exception by
 * being the one thing a handset cannot work out for itself. `checkIn()` asks
 * `todayRow()`, which is purely local, so a phone that has just been installed
 * finds nothing and concludes the day has not started — then creates a second
 * check-in for a day the server already holds. Until this existed there was no
 * channel that could have told it otherwise: attendance is pushed and never
 * pulled, by the rule that a sync must not overwrite what somebody authored
 * offline.
 *
 * That rule is kept intact on the other side rather than bent here: the
 * handset FILLS A GAP with this and never overwrites a row it already has, so
 * a check-in saved four minutes ago in a market with no signal still wins.
 */
async function attendanceToday(userId: string, day: string) {
  const [row] = await db
    .select({
      id: mbosAttendanceDays.id,
      userId: mbosAttendanceDays.userId,
      day: mbosAttendanceDays.day,
      checkInAt: mbosAttendanceDays.checkInAt,
      checkInLat: mbosAttendanceDays.checkInLat,
      checkInLng: mbosAttendanceDays.checkInLng,
      checkInAccuracyM: mbosAttendanceDays.checkInAccuracyM,
      checkOutAt: mbosAttendanceDays.checkOutAt,
      status: mbosAttendanceDays.status,
    })
    .from(mbosAttendanceDays)
    .where(and(eq(mbosAttendanceDays.userId, userId), eq(mbosAttendanceDays.day, day)))
    .limit(1);
  if (!row) return null;
  return {
    ...row,
    checkInAt: row.checkInAt ? row.checkInAt.getTime() : null,
    checkOutAt: row.checkOutAt ? row.checkOutAt.getTime() : null,
  };
}

/**
 * What leave somebody has, has spent, and has left — one row per kind they
 * could ask for, whether or not anything has been stored about them.
 *
 * Read from three places, and NONE of them is `mbos_leave_balances.used_days`:
 *
 *  - the entitlement is `mbos.leave.annualEntitlementDays`, configuration,
 *    because nothing in MahekOne ever set one. The only code that created a
 *    balance row was the approval path, at zero days entitled, so a person had
 *    a row for a kind of leave only after taking some — and the handset builds
 *    its list of kinds from these rows, so before anybody had taken any leave
 *    the form could offer nothing but loss of pay. Every request a salesman
 *    could make was unpaid and no screen said why.
 *  - a row in `mbos_leave_balances` overrides it for one person, which is what
 *    that table is for now: somebody on different terms, stated deliberately.
 *  - what has been SPENT is derived from the approved requests themselves,
 *    never from the cached `used_days`. That column was incremented on approval
 *    and decremented by nothing at all, so a request approved and then reversed
 *    left the balance permanently short with no way to notice. Deriving is also
 *    what makes a half day cost half a day: the debit is the request's own
 *    arithmetic rather than a number somebody added up once.
 *
 * `year` is the calendar year the entitlement runs in. Only requests STARTING
 * in it are counted — a leave straddling New Year is spent where it began,
 * which is arbitrary but stated, and the alternative is splitting one absence
 * across two balances so that neither reads as the leave anybody took.
 */
async function leaveBalances(userId: string, year: number) {
  const config = await getConfig();

  const [overrideRows, usedRows] = await Promise.all([
    db.execute<{ kind: string; entitled: number }>(sql`
      select b.leave_type::text as kind, b.entitled_days as entitled
        from mbos_leave_balances b
       where b.user_id = ${userId} and b.year = ${year}
    `),
    /* The approved requests themselves, NOT a sum. What a request costs is
       `leaveDebitDays`, and spelling that arithmetic out in SQL as well would
       be two statements of one rule — the half-day half is exactly the sort
       that drifts, and the drifting copy would be the one debiting somebody's
       balance. A person's year is a few dozen rows. */
    db.execute<{ kind: string; days: number; halfDay: boolean; back: number }>(sql`
      select l.leave_type::text as kind, l.days, l.half_day as "halfDay",
             (${leaveGivenBackSql(sql`'mbos:' || l.id`)}) as back
        from mbos_leave_requests l
        join mbos_approvals a
          on a.subject_id = l.id and a.type = 'leave' and a.state = 'approved'
       where l.user_id = ${userId}
         and l.cancelled_at is null
         and extract(year from l.from_date) = ${year}
    `),
  ]);

  const used: Record<string, number> = {};
  for (const row of usedRows) {
    used[row.kind] =
      (used[row.kind] ?? 0) + Math.max(0, leaveDebitDays(Number(row.days), row.halfDay) - Number(row.back ?? 0));
  }

  const overrides = Object.fromEntries(
    overrideRows.map((r) => [r.kind, Number(r.entitled)]),
  );

  return leaveBalanceRows(
    config["mbos.leave.annualEntitlementDays"],
    used,
    overrides,
    year,
  );
}

/**
 * The rows as the handset stores them. `period` is the year, which is the only
 * thing on the handset's table saying which year a balance belongs to.
 */
function leaveBalanceRows(
  entitlement: Readonly<Record<string, number>>,
  used: Readonly<Record<string, number>>,
  overrides: Readonly<Record<string, number>>,
  year: number,
): Record<string, unknown>[] {
  return computeLeaveBalances(entitlement, used, overrides).map((b) => ({
    /* The label, not the enum. This is what the handset draws its leave
       buttons from, and it was sending `loss_of_pay` — see `LEAVE_LABELS`.
       It comes back as its enum through `leaveTypeOf`, which reads the words
       around the word. */
    kind: LEAVE_LABELS[b.kind as LeaveType] ?? b.kind,
    period: String(year),
    entitled: b.entitled,
    used: b.used,
    available: b.available,
  }));
}

/**
 * The library, filtered by role and by book.
 *
 * `visible_to_roles` empty means everybody, and so does `visible_to_user_ids` — a price list nobody tagged is
 * still a price list the field team needs, and an empty list read as "nobody"
 * would produce a document section that is silently blank on every handset.
 */
async function visibleDocuments(
  role: string,
  userId: string,
  customerIds: string[],
  since?: string | null,
) {
  const scoped = customerIds.length
    ? sql`(d.customer_id is null or d.customer_id in ${sql`(${sql.join(customerIds.map((i) => sql`${i}`), sql`, `)})`})`
    : sql`d.customer_id is null`;

  return db.execute<Record<string, unknown>>(sql`
    select d.id, d.title, d.category,
           -- What the handset fetches the bytes by, and the column it keeps
           -- them under once it has.
           d.attachment_id as "remoteRef",
           -- What the file IS, so the viewer knows to draw pages or a picture,
           -- and so a file handed to another app goes with its real type. The
           -- handset has had this column since v1 and nothing ever filled it.
           a.content_type as kind,
           d.description,
           -- Epoch milliseconds, as every instant on the handset is counted.
           (extract(epoch from d.server_created_at) * 1000)::double precision as "publishedAt",
           case
             when a.size_bytes is null then null
             when a.size_bytes < 1048576 then greatest(1, round(a.size_bytes / 1024.0))::int || ' KB'
             else to_char(a.size_bytes / 1048576.0, 'FM9990.0') || ' MB'
           end as "sizeLabel"
      from mbos_documents d
      left join attachments a on a.id = d.attachment_id
     where d.active = true
       and (jsonb_array_length(d.visible_to_roles) = 0
            or d.visible_to_roles ? ${role})
       -- Tagged to named people narrows further; empty is everybody, for the
       -- same reason an empty role list is.
       and (jsonb_array_length(d.visible_to_user_ids) = 0
            or d.visible_to_user_ids ? ${userId})
       and ${scoped}
       ${since ? sql`and d.updated_at > ${since}` : sql``}
     order by d.category asc, d.title asc
  `);
}

async function coursesFor(userId: string, since?: string | null) {
  return db.execute<Record<string, unknown>>(sql`
    select c.id, c.title, c.category, c.duration_minutes as minutes,
           c.mandatory, c.due_date::text as deadline,
           -- Epoch milliseconds: the column on the handset is an INTEGER and
           -- every other instant in that store is counted the same way. See
           -- actualAt in journeyStops, which does this for the same reason.
           (extract(epoch from p.completed_at) * 1000)::double precision as "completedAt",
           p.quiz_score_percent as "quizScore"
      from mbos_courses c
      left join mbos_course_progress p
             on p.course_id = c.id and p.user_id = ${userId}
     where c.active = true
       ${since ? sql`and (c.updated_at > ${since} or p.updated_at > ${since})` : sql``}
     order by c.mandatory desc, c.due_date asc nulls last, c.title asc
  `);
}

/**
 * The calendar, so attendance can tell a real day off from a missed check-in.
 *
 * The whole year rather than a window: a holiday calendar is a few dozen rows
 * and there is no cheap way to bound "which ones matter" without a client
 * telling us its own working-day horizon, which is exactly the kind of
 * two-projections-that-disagree this codebase keeps getting bitten by.
 *
 * PER PERSON. `universal` used to mean "the row names no place", because a
 * free-text place could not be matched to anybody. Places are picked from the
 * tree now and resolved per salesman (`holidayAppliesSql`), so `universal` is
 * "this is HIS day off" — which is exactly what the handset's attendance
 * engine and leave form already read it as. A holiday that does not reach him
 * still goes down, `universal: false`, so his phone can list the company's
 * calendar and say which days are not his. `scope` carries where it applies,
 * in words ("Odisha", "2 named people"); null is company-wide.
 *
 * A change in who a holiday reaches — an allocation, a territory, a new place
 * — moves the holiday's `updated_at` (`rebuildHolidayMembers`), so the delta
 * carries it with no app update and no new column on the wire.
 */
async function holidaysFor(userId: string, since?: string | null) {
  return db.execute<Record<string, unknown>>(sql`
    select h.id, h.on_date::text as "onDate", h.name, h.audience_label as scope,
           ${holidayAppliesSql("h", sql`${userId}`)} as "universal"
      from mbos_holidays h
     where extract(year from h.on_date) >= extract(year from (now() at time zone ${APP_TIMEZONE})) - 1
       ${since ? sql`and h.updated_at > ${since}` : sql``}
     order by h.on_date asc
     limit 500
  `);
}

/**
 * HIS CUSTOMERS' TARGETS, this month and last — the shops behind his number.
 *
 * `customerTargetsCreditedTo` is the Targets screen's own reading of the
 * month, narrowed to the customers whose orders count towards him, so the
 * figure on the phone and the figure on the office screen for one shop are
 * one figure. Two months for the reason `performanceFor` sends two: on the
 * 2nd, the month somebody is still asking about is the one that just closed.
 *
 * DERIVED PER PULL rather than cached, unlike the score. It reads his own
 * book and nobody else's, and `achieved` and `pending` move the moment
 * accounts decide an order — a cache would have him reading a shop as short
 * an hour after the order that met it was approved.
 */
async function customerTargetsFor(userId: string): Promise<Record<string, unknown>[]> {
  const current = monthKey(await today());
  const periods = [current, addMonths(current, -1)];
  const computedAt = new Date().toISOString();
  const read = await Promise.all(periods.map((p) => customerTargetsCreditedTo(userId, p)));
  /* Mapped as one object literal on purpose: mbos-wire.test.ts reads these
     keys as the columns the handset's customer_targets table has to hold. */
  return periods.flatMap((period, i) =>
    read[i].map((r) => ({
      period: period,
      customerId: r.customerId,
      customerName: r.name,
      customerCity: r.city,
      targetPaise: r.target,
      achievedPaise: r.achieved,
      pendingPaise: r.pending,
      isDefault: r.isDefault,
      carriedForward: r.carriedForward,
      billTarget: r.billTarget,
      billsAchieved: r.billsAchieved,
      computedAt: computedAt,
    })),
  );
}

/**
 * His own pay, this month and last — the channel `app/salary.tsx` on the
 * handset was built to read and never had.
 *
 * Only ever HIS: pay is HRMS's to manage, and the Sales Dashboard's
 * team-wide salary screen was removed so that no sales manager reads what his
 * salesmen earn. The handset keeps this because a man reading his own payslip
 * is a different thing. Same "no incentive column" shape AGENTS.md settled: MahekOne sets no monthly target for a
 * field salesman, so a number computed from one would be an invention on the
 * one screen where a wrong figure is least forgivable.
 *
 * Two periods, current and previous, for the same reason `performanceFor`
 * sends two: on the 2nd of a month the one somebody actually cares about is
 * still last month's, and a handset showing one two-day-old empty month
 * reads as a broken screen rather than an early one.
 */
async function salaryFor(userId: string): Promise<Record<string, unknown>[]> {
  return db.execute<Record<string, unknown>>(sql`
    with periods as (
      select date_trunc('month', (now() at time zone ${APP_TIMEZONE}))::date as "from",
             (date_trunc('month', (now() at time zone ${APP_TIMEZONE})) + interval '1 month')::date as "to"
      union all
      select date_trunc('month', (now() at time zone ${APP_TIMEZONE}) - interval '1 month')::date,
             date_trunc('month', (now() at time zone ${APP_TIMEZONE}))::date
    )
    select p."from"::text as period,
           e.employee_code as "employeeCode",
           e.status_raw as "employeeStatus",
           e.net_salary_paise as "netSalaryPaise",
           e.conveyance_paise as "conveyancePaise",
           e.other_salary_paise as "otherSalaryPaise",
           e.pf_esic_applicable as "pfEsicApplicable",
           e.date_of_joining::text as "dateOfJoining",

           (select count(*)::int from mbos_attendance_days d
             where d.user_id = ${userId} and d.check_in_at is not null
               and d.day >= p."from" and d.day < p."to") as "daysWorked",
           (select count(*)::int from mbos_attendance_days d
             where d.user_id = ${userId} and d.status = 'on_leave'
               and d.day >= p."from" and d.day < p."to") as "daysOnLeave",

           /* Approved expenses at the amount allowed, and every allowance —
              the one reading of "what is he owed", from expense-money-sql. */
           coalesce((select sum(${paidPaiseSql("ex")})
                       from mbos_expenses ex
                      where ex.user_id = ${userId}
                        and ex.superseded_by_id is null
                        and ex.settlement_tour_id is null
                        and ex.expense_date >= p."from" and ex.expense_date < p."to"), 0)
             as "reimbursedPaise",

           /* What was actually PAID BACK that month — mbos_expense_payouts,
              the money handed over, never pinned to an expense. "Approved to
              pay back" beside it was all the phone could say, and approved
              is not in his account. */
           coalesce((select sum(po.amount_paise)
                       from mbos_expense_payouts po
                      where po.user_id = ${userId}
                        and po.voided_at is null
                        and po.paid_on >= p."from" and po.paid_on < p."to"), 0)::double precision
             as "paidBackPaise"

      from periods p
      left join users u on u.id = ${userId}
      /* The same join the Sales Dashboard's Salary screen makes, from the same
         file, so the figure on a handset and the figure in the office cannot
         come from two different readings of who this person is. See
         lib/employee-link.ts. */
      ${employeeLateral("u", "e")}
     order by p."from" desc
  `);
}

async function unreadNotifications(userId: string) {
  return db
    .select({
      id: notifications.id,
      title: notifications.title,
      body: notifications.body,
      kind: notifications.kind,
      /* The HANDSET route, never the web one — see `notifications.mbosHref`. */
      href: notifications.mbosHref,
      createdAt: notifications.createdAt,
    })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.read, false), sql`(${notifications.mbosHref} is not null or coalesce(${notifications.href}, '') = '')`))
    .orderBy(sql`${notifications.createdAt} desc`)
    .limit(100);
}

/**
 * What a customer pays, per can.
 *
 * Only rates in force TODAY. A rate dated out is not a rate — sending it would
 * put the handset in the position of deciding which of two prices applies, and
 * the answer to that is a date comparison the server has already made.
 *
 * The whole list rather than a delta, because the handset replaces it
 * wholesale: a withdrawn rate has to disappear, and there is no `updated_at`
 * on a row that no longer exists to say so.
 */
async function priceListRows(customerIds: string[] = []) {
  const tagRows = await db.execute<{ priceTag: string; productId: string; ratePaise: number }>(sql`
    select pl.customer_price_tag as "priceTag",
           pl.product_id as "productId",
           pl.rate_paise::double precision as "ratePaise"
      from mbos_price_list pl
     where (pl.valid_from is null
            or pl.valid_from <= (now() at time zone ${APP_TIMEZONE})::date)
       and (pl.valid_to is null
            or pl.valid_to >= (now() at time zone ${APP_TIMEZONE})::date)
     order by pl.customer_price_tag asc, pl.product_id asc, pl.valid_from desc nulls last
     limit 20000
  `);
  /*
   * THE OFFICE'S RATES, ON THE WIRE EVERY BUILD ALREADY READS.
   *
   * The handset prices a cart off this table keyed on the customer's
   * `priceTag`, and the office decides prices from the price lists Accounts
   * resolve — two systems, and a salesman could quote one shop a different
   * rate from the office's. The server now refuses a quote that disagrees with
   * the office (`checkFieldOrderPrices`), so the phone has to be TOLD the
   * office's rate or it would be refused for quoting the only one it had.
   *
   * Without a new column or a new channel, which an APK in the field could not
   * read: where every shop in THIS handset's book carrying a tag resolves to
   * the same price list, that list's rates are sent under the tag, replacing
   * the tag table's for the products the list carries (and removing a product
   * the list prints a dash for). A tag whose shops resolve to different lists
   * keeps the tag table — one tag cannot carry two prices — and those shops
   * are the ones an APK reading a per-customer rate would fix.
   */
  return phonePriceTables(tagRows, await officeRateGroups(customerIds));
}

/**
 * Every shop in the book, grouped by the rates the office will hold its
 * orders to — see `phonePriceTables`. A tag whose shops all resolve to one
 * list is one group keyed by the tag (what this always sent); a tag whose
 * shops disagree is one group per list; an untagged shop a list resolves for
 * is grouped by the list. Each group's rates come from ONE of its shops
 * through `ratesForCustomer`, the function the order check prices with.
 */
async function officeRateGroups(customerIds: string[]): Promise<PhoneRateGroup[]> {
  if (!customerIds.length) return [];
  const rows = await db.execute<{ id: string; tag: string | null }>(sql`
    select c.id, nullif(trim(c.price_tag), '') as tag
      from customers c
     where c.id in ${sql`(${sql.join(customerIds.map((i) => sql`${i}`), sql`, `)})`}
  `);
  if (!rows.length) return [];
  const day = await today();
  const [geo, { scopes, lists }] = await Promise.all([geographyOf(rows.map((t) => t.id)), activeScopesAndLists()]);
  const listOf = new Map<string, string | null>();
  const listsByTag = new Map<string, Set<string | null>>();
  for (const r of rows) {
    const g = geo.get(r.id);
    const listId = g ? (resolvePriceList(g, scopes, lists, day)?.listId ?? null) : null;
    listOf.set(r.id, listId);
    if (r.tag) {
      const set = listsByTag.get(r.tag) ?? new Set<string | null>();
      set.add(listId);
      listsByTag.set(r.tag, set);
    }
  }
  const byKey = new Map<string, { tag: string | null; customerIds: string[] }>();
  for (const r of rows) {
    const listId = listOf.get(r.id) ?? null;
    if (!listId) continue;
    const uniform = r.tag ? listsByTag.get(r.tag)!.size === 1 : false;
    const key = phoneRateKey(r.tag, listId, uniform);
    if (!key) continue;
    const entry = byKey.get(key) ?? { tag: r.tag, customerIds: [] };
    entry.customerIds.push(r.id);
    byKey.set(key, entry);
  }
  if (!byKey.size) return [];
  const productIds = (
    await db.execute<{ id: string }>(sql`select id from products where active = true`)
  ).map((r) => r.id);
  const out: PhoneRateGroup[] = [];
  for (const [key, e] of byKey) {
    /* The same function the order check prices with, for one shop of the
       group — so what is sent is what the office will hold the order to. */
    const rates = await ratesForCustomer(e.customerIds[0], productIds, day);
    const m = new Map<string, number | null>();
    for (const [productId, r] of Object.entries(rates)) m.set(productId, r.offered ? r.rateInclGstPaise : null);
    if (m.size) out.push({ key, tag: e.tag, rates: m, customerIds: e.customerIds });
  }
  return out;
}

/**
 * ORDERED, NOT YET INVOICED, per billing party — the figure the handset's
 * credit check adds to what a customer owes (`submittedNotInvoicedPaise` on
 * the phone). The phone used to keep it itself, adding every order it took
 * and taking nothing off when one was billed, declined or refused, so the
 * credit bar only ever filled.
 *
 * Defined here once: field (`mbos`) and CRM orders BILLED TO the customer,
 * still `pending_approval` or approved (`confirmed` and on), with no bill
 * against them yet, ordered inside `mbos.credit.openOrderWindowDays` — at the
 * order's own value (`orderValueSql`). Paise. Only customers with something
 * open are listed; the handset zeroes the rest, because the channel is sent
 * whole on every pass and an absence is an answer.
 */
async function openOrderedFor(ids: string[], windowDays: number) {
  if (!ids.length) return [];
  const statuses = ["pending_approval", ...PURCHASE_STATUSES.filter((st) => st !== "captured")];
  const rows = await db.execute<{ customerId: string; paise: number }>(sql`
    select o.customer_id as "customerId",
           sum(${orderValueSql("o")})::double precision as paise
      from orders o
     where o.customer_id in ${sql`(${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`}
       and o.source in ('mbos', 'crm')
       and o.status::text in ${sql`(${sql.join(statuses.map((st) => sql`${st}`), sql`, `)})`}
       and o.ordered_at >= now() - make_interval(days => ${windowDays}::int)
       and not exists (select 1 from bills b where b.order_id = o.id)
     group by o.customer_id
    having sum(${orderValueSql("o")}) > 0
  `);
  return rows.map((r) => ({ customerId: r.customerId, paise: Math.round(Number(r.paise)) }));
}

/**
 * THE OFFICE'S WORD ON HIS OWN RECEIPTS, for Collections.
 *
 * A field receipt is `reported` until accounts find the money; then it is
 * confirmed, rejected ("never arrived"), held, or — after counting —
 * reversed. The handset heard none of it: `customer_payments` carries a shop's
 * receipts inside the statement window for the RECORD, and nothing joined
 * them back to the receipt he took, so Collections read "Sent" for ever.
 * Keyed on the id the handset minted, which is the receipt's own id.
 * Bootstrap: ninety days. Delta: what moved since the cursor.
 */
async function myReceiptStates(userId: string, sinceIso?: string) {
  const rows = await db.execute<Record<string, unknown>>(sql`
    select r.id, r.status::text as status, r.receipt_no as "receiptNo",
           case r.status::text
             when 'rejected' then r.reject_reason
             when 'reversed' then r.reject_reason
             when 'held' then r.hold_reason
             else null
           end as reason,
           (extract(epoch from coalesce(r.confirmed_at, r.held_at, r.updated_at)) * 1000)::double precision as "decidedAt"
      from payment_receipts r
     where r.reported_by_id = ${userId}
       ${sinceIso ? sql`and r.updated_at > ${sinceIso}` : sql`and r.created_at > now() - interval '90 days'`}
     order by r.updated_at asc
     limit 1000
  `);
  return rows.map((r) => ({
    id: String(r.id),
    status: String(r.status),
    receiptNo: (r.receiptNo as string | null) ?? null,
    reason: (r.reason as string | null) ?? null,
    decidedAt: r.decidedAt == null ? null : Math.round(Number(r.decidedAt)),
  }));
}

/**
 * Live promotions.
 *
 * Eligibility and benefit go down as they are stored — as data. That is what
 * lets a manager add a Diwali scheme in October without shipping a handset
 * build, and it is why nothing here interprets either column.
 *
 * A scheme whose dates have passed is not sent; the tombstone channel is what
 * removes it from a phone that already has it.
 */
async function schemeRows(since: string | null) {
  return db.execute<Record<string, unknown>>(sql`
    select s.id, s.name, s.description, s.eligibility, s.benefit,
           s.valid_from::text as "validFrom", s.valid_to::text as "validTo",
           s.active
      from mbos_schemes s
     where s.active
       and (s.valid_from is null or s.valid_from <= (now() at time zone ${APP_TIMEZONE})::date)
       and (s.valid_to is null or s.valid_to >= (now() at time zone ${APP_TIMEZONE})::date)
       ${since ? sql`and s.updated_at > ${since}` : sql``}
     order by s.updated_at asc
     limit 500
  `);
}

/**
 * Rows the server says are gone.
 *
 * Two kinds in one channel: a tombstone written against this salesman, and one
 * written against nobody — a product withdrawn from the catalogue is gone for
 * the whole team, so `user_id is null` means everybody.
 *
 * Grouped by table on the way out because that is the shape the handset
 * applies: one `DELETE … WHERE id IN` per entity rather than one per row.
 */
const DELETIONS_PER_PULL = 2000;

async function deletionsSince(userId: string, since: string) {
  const rows = await db.execute<{ entity: string; entityId: string; at: Date | string }>(sql`
    select d.entity, d.entity_id as "entityId", d.at
      from mbos_deletions d
     where d.at > ${since}
       and (d.user_id is null or d.user_id = ${userId})
     order by d.at asc
     limit ${DELETIONS_PER_PULL}
  `);

  const byEntity = new Map<string, string[]>();
  for (const row of rows) {
    const list = byEntity.get(row.entity);
    if (list) list.push(row.entityId);
    else byEntity.set(row.entity, [row.entityId]);
  }

  /*
   * A PAGE THAT IS FULL HAS TO HOLD THE CURSOR BACK, or the rows past it are
   * lost rather than delivered next time.
   *
   * The cursor moves to `now` at the top of the pull, so a deletion that did
   * not fit in this page would fall behind it and never be read again — the
   * handset would keep a shop it no longer works, for ever, with nothing
   * anywhere looking wrong. Reallocating a whole territory is exactly the
   * event that fills this page: a book of 2,587 shops moving to somebody else
   * is 2,587 tombstones from one click.
   *
   * `lastAt` is what the caller clamps to. Re-sending the other channels back
   * to that instant costs a few upserts and they are idempotent; losing a
   * tombstone costs a wrong book nobody can see the cause of.
   */
  const full = rows.length === DELETIONS_PER_PULL;
  const lastAt = full ? asDate(rows[rows.length - 1].at) : null;

  return {
    groups: [...byEntity].map(([entity, ids]) => ({ entity, ids })),
    more: full,
    lastAt,
  };
}

/* ---------------------------------------------------------------- the delta */

/**
 * Everything that changed since the cursor, in the same shapes the bootstrap
 * used — so the handset applies one merge path rather than two.
 *
 * With no cursor this returns nothing rather than everything: a client with no
 * cursor should call `/bootstrap`, and quietly answering a full snapshot from
 * the sync endpoint is how a handset on 2G ends up downloading the book on
 * every pass.
 */
/**
 * His own score, from the cache.
 *
 * Two periods rather than one: on the 2nd of a month the month he is actually
 * being judged on is still the previous one, and a handset showing a two-day-
 * old month with nothing in it reads as a broken screen. The categories ride
 * along as JSON on the row, because a handset that has one of the two halves
 * can render neither.
 */
async function performanceFor(
  userId: string,
  sinceIso: string,
): Promise<Record<string, unknown>[]> {
  return db.execute<Record<string, unknown>>(sql`
    select p.period,
           p.revenue_target_paise as "revenueTargetPaise",
           p.revenue_actual_paise as "revenueActualPaise",
           p.revenue_achievement_bp as "revenueAchievementBp",
           p.volume_target_ml as "volumeTargetMl",
           p.volume_actual_ml as "volumeActualMl",
           p.volume_achievement_bp as "volumeAchievementBp",
           p.mix_achievement_bp as "mixAchievementBp",
           p.new_customer_target as "newCustomerTarget",
           p.new_customer_actual as "newCustomerActual",
           p.collection_target_paise as "collectionTargetPaise",
           p.collection_actual_paise as "collectionActualPaise",
           /* What the money and the tasks are a SHARE OF. The phone reads this
              row and nothing else, so without these two the figures on it are
              a numerator with no denominator anywhere. Null on any row written
              before the columns existed, which the screen says in words. */
           p.collection_base_paise as "collectionBasePaise",
           p.activity_target as "activityTarget",
           p.activity_actual as "activityActual",
           p.activity_assigned as "activityAssigned",
           p.total_score_bp as "totalScoreBp",
           p.rating,
           p.untargeted,
           p.unmatched_revenue_paise as "unmatchedRevenuePaise",
           p.computed_at as "computedAt",
           /* Whether a published target stands behind this row at all. The
              office writes a row for anybody who sold something, target or
              not, and stores an unasked component as zero — so the phone could
              only GUESS from the figures, and guessed wrong. This is the fact. */
           (p.target_id is not null) as "hasTarget",
           /*
            * A BAND IS ABOUT A FORMULATION NOW, and an inner join onto
            * product_categories silently dropped every one of them.
            *
            * The mix moved off the three categories onto the nineteen
            * formulations, so a row written for a formulation carries a null
            * category_id — and this join, the last reader of the pair that was
            * not updated, matched none of them. The handset then received an
            * empty list for a target that plainly had bands set on it, which
            * reads on the phone as nothing having been asked of him rather
            * than as a payload with a hole in it. Both are read and coalesced,
            * since a target set before the change still scores on its
            * categories. (No backticks in here: they end the sql literal.)
            */
           coalesce(
             (select json_agg(json_build_object(
                        'name', coalesce(pf.name, pc.name),
                        'targetBp', c.target_bp,
                        'minimumBp', c.minimum_bp,
                        'actualBp', c.actual_bp,
                        'actualMl', c.actual_ml,
                        'status', c.status)
                      order by coalesce(pc.display_order, 0),
                               coalesce(pf.name, pc.name))
                from sales_performance_categories c
                left join product_categories pc on pc.id = c.category_id
                left join product_formulations pf on pf.id = c.formulation_id
               where c.performance_id = p.id),
             '[]'::json
           ) as categories
      from sales_performance p
     where p.user_id = ${userId}
       and p.computed_at > ${sinceIso}
     order by p.period desc
     limit 2
  `);
}

const NOTIFICATIONS_PER_PULL = 200;
const APPROVALS_PER_PULL = 500;

/** At most this many shops sent whole because the handset asked for them. */
const MISSING_PER_PULL = 300;

export async function buildPull(
  principal: MbosPrincipal,
  cursor: string | null | undefined,
  opts: { missingIds?: string[] } = {},
): Promise<PullDelta> {
  const now = new Date();
  const since = decodeCursor(cursor);
  const nextCursor = encodeCursor(nextPullCursorAt(now, []));

  if (!since) {
    return {
      cursor: nextCursor,
      territory: await territoryStateFor(principal),
      customers: [],
      products: [],
      timeline: [],
      config: await mbosConfigPayload(principal.user.id),
      remote: await remoteFor(principal),
      notifications: [],
      transcripts: [],
      journeyStops: [],
      approvals: [],
      myOrders: [],
      myComplaints: [],
      orderChanges: [],
      territoryRequests: [],
      performance: [],
      tasks: [],
      todos: [],
      planDays: [],
      leaveBalances: [],
      holidays: [],
      priceList: [],
      schemes: [],
      documents: [],
      courses: [],
      salary: [],
      travelModes: [],
      /* ABSENT, not null. The handset reads null as "no policy covers today"
         and deletes the one the bootstrap delivered a second earlier; this
         reply sends no rows of anything, and says nothing about policy. */
      expensePolicy: undefined,
      leads: [],
      leadValidations: [],
      leadFieldChecks: [],
      samples: [],
      customerOrders: [],
      customerPayments: [],
      customerBills: [],
      /* The window still, even on the no-cursor pull that sends no rows: the
         handset prunes on it, and withholding it would leave a phone whose
         window had just been narrowed holding rows the office had stopped
         sending until its next real delta. */
      statementFrom: statementFrom(
        await today(),
        (await getConfig())["mbos.sync.statementMonths"],
      ),
      deletions: [],
    };
  }

  /* A parameter is a STRING, not a Date.
   *
   * `postgres` serialises a JS Date by asking Node to measure it as text, and
   * on Node 25 that throws — so every query in this delta carrying the cursor
   * failed, which is every query in it. It fails inside the driver rather than
   * in SQL, so the type checker sees nothing and the whole pull answers 500
   * the moment a handset has a cursor. Bootstrap passes no Date at all, which
   * is exactly why sign-in worked and syncing after it did not.
   *
   * An ISO instant carries its own zone, so this is not the bare-cast rule in
   * different clothes — nothing is being truncated to a day here. */
  const sinceIso = since.toISOString();

  const ids = await customerIdsInScope(principal);

  /*
   * SHOPS THAT ARE NEWLY HIS, asked for by id.
   *
   * Everything below sends what CHANGED since the cursor. A shop that became
   * his this morning — a territory allocated, an account moved — has not
   * changed, so it reached his phone on no pass at all: under "no territory
   * means no book" that is every newly allocated salesman, starting empty and
   * staying empty until he signed out. The handset knows the difference
   * between the book's ids (sent on every pass) and what it holds, and asks for
   * the gap; this sends those shops whole, with the history the bootstrap
   * would have sent. Only ids inside his scope — a request is not a
   * permission.
   */
  const inScope = new Set(ids);
  const missing = [...new Set(opts.missingIds ?? [])]
    .filter((id) => typeof id === "string" && inScope.has(id))
    .slice(0, MISSING_PER_PULL);
  /* The same window the bootstrap used. It MOVES with the day, which is the
     half worth stating: a bill inside it yesterday and outside it today simply
     stops being sent, and the handset prunes by the same date rather than
     waiting for a tombstone that is never coming. */
  const statementStart = statementFrom(
    await today(),
    (await getConfig())["mbos.sync.statementMonths"],
  );

  /* The business day's year, not the server's. `today()` applies the working
     day boundary in Asia/Kolkata; reading the year off a bare `Date` answers
     in whatever zone the machine is set to, which on the last night of
     December is a different year and a different leave balance. */
  const deltaYear = Number((await today()).slice(0, 4));

  const [
    changedCustomers,
    changedProducts,
    newTimeline,
    freshNotifications,
    newTranscripts,
    journeyRows,
    approvalRows,
    planDayRows,
    leaveBalanceRows,
    holidayRows,
    priceRows,
    schemeChanges,
    documentChanges,
    courseChanges,
    salaryRows,
    deletionRows,
    taskChanges,
    todoChanges,
    leadChanges,
    validationChanges,
    fieldCheckChanges,
    sampleChanges,
    orderHistoryChanges,
    paymentHistoryChanges,
    billChanges,
  ] = await Promise.all([
      changedCustomersForDevice(ids, sinceIso),
      catalogueRows(sinceIso),
      timelineSince(ids, sinceIso),
      db
        .select({
          id: notifications.id,
          title: notifications.title,
          body: notifications.body,
          kind: notifications.kind,
          /* The HANDSET route, never the web one — see `notifications.mbosHref`. */
          href: notifications.mbosHref,
          createdAt: notifications.createdAt,
        })
        .from(notifications)
        .where(
          and(
            eq(notifications.userId, principal.user.id),
            sql`${notifications.createdAt} > ${sinceIso}`,
            /* A desk's notification stays at the desk: same rule as `reachesHandset`. */
            sql`(${notifications.mbosHref} is not null or coalesce(${notifications.href}, '') = '')`,
          ),
        )
        .orderBy(sql`${notifications.createdAt} asc`)
        .limit(NOTIFICATIONS_PER_PULL),

      /* What the voice note said.
       *
       * This is what lets a handset let go of a recording: the audio is kept
       * until the transcript is confirmed STORED, not merely until the upload
       * succeeded, because it is the only copy of what the customer actually
       * said. Without this channel the confirmation never came and every
       * recording ever made stayed on the phone. */
      db.execute<Record<string, unknown>>(sql`
        select v.voice_note_id as "mediaId", v.transcript, v.id as "visitId"
          from mbos_visits v
         where v.created_by_id = ${principal.user.id}
           and v.voice_note_id is not null
           and v.transcript is not null
           and v.updated_at > ${sinceIso}
         order by v.updated_at asc
         limit 200
      `),

      /* The route, on every pass and not only at sign-in.
       *
       * A plan is made in the office, often for tomorrow and sometimes for
       * this afternoon. Sending it only in the bootstrap meant a salesman had
       * to sign out and back in to see a day somebody had just planned for
       * him — and signing out is the one thing an offline-first app makes
       * expensive, because the outbox goes with the session. */
      db.execute<Record<string, unknown>>(sql`
        select s.id,
               p.plan_date::text as "planDate",
               s.customer_id as "customerId",
               s.sequence as "seq",
               to_char(s.planned_at at time zone ${APP_TIMEZONE}, 'HH24:MI') as "plannedAt",
               (extract(epoch from s.actual_visit_at) * 1000)::double precision as "actualAt",
               s.status,
               s.skip_reason as "skipReason",
               greatest(s.updated_at, p.updated_at) as "updatedAt"
          from mbos_journey_stops s
          join mbos_journey_plans p on p.id = s.plan_id
         where p.user_id = ${principal.user.id}
           and p.plan_date >= (now() at time zone ${APP_TIMEZONE})::date - ${PLAN_HISTORY_DAYS}::int
           and (s.updated_at > ${sinceIso} or p.updated_at > ${sinceIso})
         -- ORDERED BY THE CHANGE, not the day: a capped page has to take the
         -- oldest changes first or the cursor cannot be held at its last row.
         order by greatest(s.updated_at, p.updated_at) asc, p.plan_date asc, s.sequence asc
         limit ${JOURNEY_STOPS_PER_PULL}
      `),

      /* The answer to something he asked for.
       *
       * The handset has applied this channel since the day it was written — it
       * moves the expense to Approved, the leave to Rejected, the order to
       * approved — and the server had never sent a single row, so a salesman
       * who asked for anything watched it sit at Pending for ever. There was
       * nothing to send until the Sales Dashboard existed to decide them.
       *
       * Pending rows go too, not only decided ones: the handset minted the id
       * and this is what confirms the office holds it. */
      db.execute<Record<string, unknown>>(sql`
        select ap.id, ap.subject_type as "subjectType", ap.subject_id as "subjectId",
               ap.state::text as state,
               (extract(epoch from ap.decided_at) * 1000)::double precision as "decidedAt",
               ap.decision_note as "decisionNote",
               ap.approved_amount_paise as "approvedAmountPaise",
               d.name as "approverName",
               ap.updated_at as "updatedAt"
          from mbos_approvals ap
          left join users d on d.id = ap.approver_user_id
         where ap.requested_by_user_id = ${principal.user.id}
           and ap.updated_at > ${sinceIso}
         order by ap.updated_at asc
         limit ${APPROVALS_PER_PULL}
      `),

      /* The days themselves, and how far each has got in being agreed.
       *
       * A stop only exists once a day is PLANNED, so the stops channel alone
       * cannot show a salesman the days he is being asked about — which, on a
       * month laid out in advance, is nearly all of them.
       *
       * The SAME function the bootstrap calls, for the reason `leaveBalances`
       * beside it carries: two spellings of one channel drift, and the half
       * that drifts is the one nobody is looking at. */
      planDaysFor(principal.user.id, sinceIso),

      /* What leave he has left.
       *
       * The SAME function the bootstrap calls, not a second spelling of it.
       * This was one — four columns off `mbos_leave_balances`, a table that
       * only ever got a row after somebody had already taken leave — and the
       * two would now disagree about every person in the company, because the
       * entitlement moved into configuration and the usage is derived from the
       * requests. That is exactly the drift the delta test downstairs exists to
       * catch, and the cheapest way to pass it is to have one query. */
      leaveBalances(principal.user.id, deltaYear),

      holidaysFor(principal.user.id, sinceIso),

      /* What the customer pays.
       *
       * Sent whole on every pass rather than as a delta, because the handset
       * replaces the table wholesale — a rate that was withdrawn has to
       * disappear, and a row that no longer exists has no `updated_at` to say
       * so. It is a few hundred rows of three columns; a delta would save
       * nothing worth the way it fails. */
      priceListRows(ids),

      schemeRows(sinceIso),

      /* The library and the training, narrowed exactly as the bootstrap
       * narrows them — same functions, so a document a salesman could not see
       * at sign-in cannot arrive an hour later through the delta. */
      visibleDocuments(principal.role, principal.user.id, ids, sinceIso),
      coursesFor(principal.user.id, sinceIso),

      /* Not `since`-gated — see `salaryFor`. Two small rows, one join each,
         cheap enough to send on every pass rather than track a change time
         nothing here otherwise needs. */
      salaryFor(principal.user.id),

      deletionsSince(principal.user.id, sinceIso),

      tasksSince(principal.user.id, sinceIso),
      todosFor(principal.user.id, sinceIso),

      /* A lead raised at a desk and a sample the office has moved on — both
       * were sent at sign-in and nowhere else, and applied nowhere at all.
       * Narrowed by the same functions the bootstrap uses, so nothing can
       * reach a handset through the delta that sign-in would have withheld. */
      openLeads(principal.user.id, sinceIso, ids),

      /* THE SAME FUNCTIONS THE BOOTSTRAP CALLS, which is the only way to be
         sure a delta sends what the bootstrap sends. A second spelling of a
         channel is a second thing to get right, and every one that has existed
         here drifted — see the DELTA list in mbos-wire.test.ts, whose whole
         purpose is to watch the ones that have not been folded back yet. */
      leadValidations(principal.user.id, sinceIso),
      leadFieldChecks(principal.user.id, sinceIso),

      openSamples(principal.user.id, ids, sinceIso),

      /* The current ten for every shop with an order that moved, and only
         those — see `recentOrders`. The handset prunes to ten, which is what
         lets a displaced order leave. */
      recentOrders(ids, HISTORY_PER_CUSTOMER, sinceIso),

      /* THE OTHER TWO ARE `since`-GATED NOW, and dropping the cap is what
         made that honest.
         Both used to be sent whole on every pull for the reason above, and the
         bills had a second one: a bill leaving the OPEN set because somebody
         settled it has no row left to carry a cursor. Neither survives a
         window. Inside one, a row is either already on the phone or has a
         moved `updated_at`; nothing is displaced, because nothing is capped,
         and nothing vanishes, because a bill leaves only by ageing past a date
         the handset can read for itself. Which matters at this size: the last
         thirteen months is 4,532 bills and 7,939 receipts on this book, and
         re-sending a salesman's share of that every few minutes all day is not
         a thing to do to a phone on 2G. */
      recentPayments(ids, { from: statementStart, updatedSince: since ?? undefined }),
      customerBills(principal, ids, { from: statementStart, updatedSince: since ?? undefined }),
    ]);

  /* The newly-his shops, whole — see the top of this function. The same
     functions the bootstrap calls, so a shop arriving this way looks exactly
     like one that came at sign-in. */
  const [missingCustomers, missingTimeline, missingOrders, missingPayments, missingBills, missingLeads] = missing.length
    ? await Promise.all([
        customersForDevice(missing),
        recentTimeline(missing, TIMELINE_PER_CUSTOMER),
        recentOrders(missing, HISTORY_PER_CUSTOMER),
        recentPayments(missing, { from: statementStart }),
        customerBills(principal, missing, { from: statementStart }),
        /* AND ITS LEAD ROW, where the shop is still an open lead. A newly-his
           lead that has not moved is in no delta, so sending only its customer
           row put "Lead" on his list with no rung and nothing to open. */
        openLeads(principal.user.id, null, [], missing),
      ])
    : [[], [], [], [], [], []];

  /* A PULL NEVER TOMBSTONES A LEAD IT IS ALSO SENDING. The handset applies
     upserts before tombstones, so a lead lost and reopened — or taken off him
     and given back — between two of his syncs would arrive and be archived in
     the same pull. See `lead-tombstone.ts`. */
  const sentLeads = [...leadChanges, ...missingLeads] as unknown as { id: string }[];
  const leadsById = new Map<string, unknown>();
  for (const r of sentLeads) leadsById.set(r.id, r);
  /* The same for a bill an administrator moved to another customer: gone from
     the phones of the old one, and sent afresh to whoever holds the new. */
  const deletionGroups = withoutResent(
    withoutResentLeads(deletionRows.groups, leadsById.keys()),
    "customer_bills",
    [...billChanges, ...missingBills].map((b) => (b as { id: string }).id),
  );

  const notificationLastAt =
    freshNotifications.length === NOTIFICATIONS_PER_PULL
      ? asDate(freshNotifications[freshNotifications.length - 1].createdAt)
      : null;
  const approvalLastAt =
    approvalRows.length === APPROVALS_PER_PULL
      ? asDate((approvalRows[approvalRows.length - 1] as { updatedAt?: unknown }).updatedAt)
      : null;

  const complaintStates = await myComplaintStates(principal.user.id, sinceIso);
  const taskLastAt =
    taskChanges.length === TASKS_PER_PULL
      ? asDate((taskChanges[taskChanges.length - 1] as { updatedAt?: unknown }).updatedAt)
      : null;
  const journeyLastAt =
    journeyRows.length === JOURNEY_STOPS_PER_PULL
      ? asDate((journeyRows[journeyRows.length - 1] as { updatedAt?: unknown }).updatedAt)
      : null;

  return {
    /* CLAMPED wherever a capped page came back full, and stepped back a
       little always — see `nextPullCursorAt`. Everything is re-sent from that
       instant and is idempotent; a row that fell behind the cursor is a row
       nobody can get onto the phone. */
    cursor: encodeCursor(
      nextPullCursorAt(now, [
        deletionRows.lastAt,
        changedCustomers.lastAt,
        newTimeline.lastAt,
        notificationLastAt,
        approvalLastAt,
        taskLastAt,
        journeyLastAt,
        complaintStates.lastAt,
      ]),
    ),
    territory: await territoryStateFor(principal),
    customers: [...changedCustomers.rows, ...missingCustomers] as unknown[],
    products: changedProducts as unknown[],
    timeline: [...newTimeline.rows, ...missingTimeline] as unknown[],
    config: await mbosConfigPayload(principal.user.id),
    remote: await remoteFor(principal),
    notifications: notificationsForWire(freshNotifications) as unknown[],
    transcripts: newTranscripts as unknown[],
    journeyStops: journeyRows.map((r) => without(r, "updatedAt")) as unknown[],
    approvals: approvalRows.map((r) => without(r, "updatedAt")) as unknown[],
    planDays: planDayRows as unknown[],
    leaveBalances: leaveBalanceRows as unknown[],
    holidays: holidayRows as unknown[],
    priceList: priceRows.priceList as unknown[],
    priceKeys: priceRows.priceKeys,
    priceUnoffered: priceRows.priceUnoffered,
    openOrdered: await openOrderedFor(ids, (await getConfig())["mbos.credit.openOrderWindowDays"]),
    myPayments: await myReceiptStates(principal.user.id, sinceIso),
    schemes: schemeChanges as unknown[],
    documents: documentChanges as unknown[],
    courses: courseChanges as unknown[],
    deletions: deletionGroups,
    myOrders: await myOrderStates(principal.user.id, sinceIso),
    myComplaints: complaintStates.rows,
    orderChanges: await myOrderChanges(principal.user.id, sinceIso),
    territoryRequests: await myTerritoryRequests(principal.user.id, sinceIso),
    /* His tours that changed, or whose decision did — the bootstrap's own
       function. An office-proposed tour and a "back home" end reach a phone
       that is already signed in only this way. Filled ahead of the approvals
       on the handset (`fillOwnHistory`), like the bootstrap's. */
    myTours: (await myToursFor(principal.user.id, sinceIso)) as unknown[],
    performance: await performanceFor(principal.user.id, sinceIso),
    /* NOT `since`-gated, and the same function the bootstrap calls. What a
       shop has achieved moves when an order is approved, which touches no row
       this channel could carry a cursor on — and the handset replaces the
       table wholesale, so a shop that left his book leaves the screen too. */
    customerTargets: await customerTargetsFor(principal.user.id),
    expenseBook: await expenseBookFor(principal.user.id),
    tasks: taskChanges as unknown[],
    todos: todoChanges as unknown[],
    salary: salaryRows as unknown[],
    travelModes: await travelModeRows(),
    /* Sent on EVERY delta rather than gated on the cursor, and deliberately.
       It is a handful of rows, and the failure it prevents is the expensive
       one: a phone quietly holding a superseded rate and telling a salesman a
       number the office will not pay. */
    expensePolicy: await expensePolicyFor(principal.user.id, await today()),
    /* One row per lead even where the delta and the missing path both
       carried it. */
    leads: [...leadsById.values()],
    leadValidations: validationChanges as unknown[],
    leadFieldChecks: fieldCheckChanges as unknown[],
    samples: sampleChanges as unknown[],
    customerOrders: [...orderHistoryChanges, ...missingOrders] as unknown[],
    customerPayments: [...paymentHistoryChanges, ...missingPayments] as unknown[],
    customerBills: [...billChanges, ...missingBills] as unknown[],
    statementFrom: statementStart,
    /* The same list every channel above was built from — including the empty
       one an unallocated salesman gets, which is exactly the answer his
       handset has never been told. */
    bookIds: ids,
  };
}

import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, customers, customerStatusRequests, users, type User } from "@/db/schema";
import { assignedUserId, canFor } from "@/lib/access-control";
import { getConfig } from "@/lib/config/store";
import { err, ok, type Result } from "@/lib/result";
import { notifyEvent } from "@/lib/notify-event";
import { recomputeInactivity, today } from "@/lib/recompute";

/* ---------------------------------------------------------------------------
 * CUSTOMER LOST AND DEAD (requirements 13.3, 13.5).
 *
 * Two statuses a PERSON decides, through a request that waits for the right
 * person and changes nothing until then. SEPARATE from a lead's lost/dead.
 *
 *   lost             a Salesman (the account's own salesman, or an Admin) asks;
 *                    the Sales Manager OF THAT TEAM or an Admin decides.
 *   reactivate_lost  the salesman, a team Manager or an Admin asks; a team
 *                    Manager or an Admin decides. The way back from Lost.
 *   dead             a Manager (team) or an Admin asks; ONLY an Admin decides,
 *                    with remarks, and sees the outstanding when they do.
 *
 * Dead is permanent: nothing here, and nothing else, brings it back. It blocks
 * new orders (refused where they are taken) and stops sales follow-up, but the
 * history, the bills and PAYMENT RECOVERY stay (see queue.ts `paymentOnly`).
 *
 * Every decision is audited, recorded on the request row (who, when, remarks,
 * what was owed) and notified. The automatic calculation never overwrites any
 * of it (`recomputeInactivity` only moves active <-> inactive).
 * ------------------------------------------------------------------------- */

export type StatusRequestKind = "lost" | "reactivate_lost" | "dead";

/** Every audit code spelled out (never built from a template), so each has its sentence in audit-labels.ts. */
const AUDIT_CODE: Record<StatusRequestKind, Record<"requested" | "approved" | "rejected" | "withdrawn", string>> = {
  lost: { requested: "customer.lost_requested", approved: "customer.lost_approved", rejected: "customer.lost_rejected", withdrawn: "customer.lost_withdrawn" },
  reactivate_lost: {
    requested: "customer.reactivate_lost_requested",
    approved: "customer.reactivate_lost_approved",
    rejected: "customer.reactivate_lost_rejected",
    withdrawn: "customer.reactivate_lost_withdrawn",
  },
  dead: { requested: "customer.dead_requested", approved: "customer.dead_approved", rejected: "customer.dead_rejected", withdrawn: "customer.dead_withdrawn" },
};

const KIND_WORD: Record<StatusRequestKind, string> = {
  lost: "Lost",
  reactivate_lost: "bring back from Lost",
  dead: "Dead",
};

const TITLE: Record<StatusRequestKind, string> = {
  lost: "Lost customer",
  reactivate_lost: "Bring back from Lost",
  dead: "Dead customer",
};

type CustomerRow = typeof customers.$inferSelect;

async function loadCustomer(customerId: string): Promise<CustomerRow | null> {
  const [row] = await db.select().from(customers).where(eq(customers.id, customerId));
  return row ?? null;
}

const isAdmin = (user: Pick<User, "role">) => user.role === "admin";
const isManagerLevel = (user: Pick<User, "role">) => user.role === "manager" || user.role === "admin";

/** The person's team: themselves and the people who report to them. */
async function teamIds(user: Pick<User, "id">): Promise<string[]> {
  const rows = await db.select({ id: users.id }).from(users).where(eq(users.reportsToId, user.id));
  return [user.id, ...rows.map((r) => r.id)];
}

/**
 * Is this customer inside THIS manager's team? An Admin is everywhere. A
 * manager reaches the customer whose Sales Manager seat they hold, or whose
 * salesman reports to them. "Team only" is the whole rule: an Accounts manager
 * with no reports, or a manager of another team, gets false.
 */
export async function customerInTeam(user: Pick<User, "id" | "role">, c: CustomerRow): Promise<boolean> {
  if (isAdmin(user)) return true;
  if (c.salesManagerId === user.id) return true;
  const holder = assignedUserId(c);
  if (!holder) return false;
  return (await teamIds(user)).includes(holder);
}

export type StatusRequestAuthority = {
  /** May raise a Lost request for this customer. */
  requestLost: boolean;
  requestReactivateLost: boolean;
  requestDead: boolean;
  /** May decide a request of the given kind. */
  decide: Record<StatusRequestKind, boolean>;
};

/** What this person may do about this customer's Lost / Dead status. The screens and the actions both ask. */
export async function statusRequestAuthority(user: User, c: CustomerRow): Promise<StatusRequestAuthority> {
  const direct = c.kind === "customer" && !c.thirdParty && !c.deletedAt;
  const own = assignedUserId(c) === user.id;
  const manager = isManagerLevel(user) && (await canFor(user, "customer.deactivate"));
  const inTeam = manager ? await customerInTeam(user, c) : false;
  const admin = isAdmin(user);
  const open = c.status === "active" || c.status === "inactive";
  return {
    requestLost: direct && open && (own || admin),
    requestReactivateLost: direct && c.status === "lost" && (own || inTeam || admin),
    requestDead: direct && c.status !== "dead" && (inTeam || admin),
    decide: {
      lost: manager && inTeam && direct,
      reactivate_lost: manager && inTeam && direct,
      dead: admin,
    },
  };
}

async function audit(user: User, action: string, customerId: string, before: unknown, after: unknown) {
  await db.insert(auditLog).values({
    id: `aud_${randomUUID().slice(0, 12)}`,
    actorId: user.id,
    action,
    entityType: "customer",
    entityId: customerId,
    beforeState: before as never,
    afterState: after as never,
  });
}

/** Active managers who can decide this kind for this customer, and every admin. */
async function decidersFor(kind: StatusRequestKind, c: CustomerRow): Promise<string[]> {
  const admins = await db.select({ id: users.id }).from(users).where(and(eq(users.role, "admin"), eq(users.active, true)));
  const ids = new Set(admins.map((a) => a.id));
  if (kind !== "dead") {
    if (c.salesManagerId) ids.add(c.salesManagerId);
    const holder = assignedUserId(c);
    if (holder) {
      const [h] = await db.select({ reportsToId: users.reportsToId }).from(users).where(eq(users.id, holder));
      if (h?.reportsToId) ids.add(h.reportsToId);
    }
  }
  return [...ids];
}

export async function raiseStatusRequest(
  user: User,
  input: { customerId: string; kind: StatusRequestKind; reason: string; remarks?: string },
): Promise<Result<{ requestId: string }>> {
  const reason = input.reason?.trim();
  if (!reason) return err("A reason is required.", "validation");
  const c = await loadCustomer(input.customerId);
  if (!c) return err("That customer no longer exists.", "not_found");
  const auth = await statusRequestAuthority(user, c);
  const allowed =
    input.kind === "lost" ? auth.requestLost : input.kind === "dead" ? auth.requestDead : auth.requestReactivateLost;
  if (!allowed) {
    const why =
      c.kind !== "customer" || c.thirdParty
        ? "Lost and Dead apply to Direct customers only."
        : input.kind === "lost" && !(c.status === "active" || c.status === "inactive")
          ? `This customer is already ${c.status}.`
          : input.kind === "reactivate_lost" && c.status !== "lost"
            ? "Only a Lost customer can be brought back this way."
            : input.kind === "dead" && c.status === "dead"
              ? "This customer is already Dead."
              : "You are not allowed to raise this request for this customer.";
    return err(why, "not_permitted");
  }

  const id = `csr_${randomUUID().slice(0, 12)}`;
  try {
    await db.insert(customerStatusRequests).values({
      id,
      customerId: c.id,
      kind: input.kind,
      status: "pending",
      reason,
      remarks: input.remarks?.trim() || null,
      statusAtRequest: c.status,
      requestedById: user.id,
    });
  } catch (e) {
    const cause = (e as { cause?: { code?: string; constraint_name?: string } })?.cause;
    if (cause?.code === "23505" || (e as { code?: string })?.code === "23505" || String((e as { message?: string })?.message ?? e).includes("customer_status_requests_pending_key")) {
      return err(`There is already a pending ${KIND_WORD[input.kind]} request for ${c.name}.`, "conflict");
    }
    throw e;
  }

  await audit(user, AUDIT_CODE[input.kind].requested, c.id, { status: c.status }, { status: c.status, requestId: id, reason });
  await notifyEvent("customers.status_request.raised", {
    message: {
      title: `${TITLE[input.kind]} requested`,
      body: `${user.name} asked for ${c.name} to be ${input.kind === "reactivate_lost" ? "brought back from Lost" : `marked ${KIND_WORD[input.kind]}`}: ${reason}`,
      kind: "warn",
      href: "/crm/status-requests",
    },
    to: { deciders: (await decidersFor(input.kind, c)).filter((u) => u !== user.id) },
    actorId: user.id,
  });
  return ok({ requestId: id }, `${TITLE[input.kind]} request sent - the status does not change until it is approved`);
}

export async function decideStatusRequest(
  user: User,
  input: { requestId: string; approve: boolean; remarks?: string },
): Promise<Result<{ status: string }>> {
  const [req] = await db.select().from(customerStatusRequests).where(eq(customerStatusRequests.id, input.requestId));
  if (!req) return err("That request no longer exists.", "not_found");
  if (req.status !== "pending") return err(`That request was already ${req.status}.`, "conflict");
  const c = await loadCustomer(req.customerId);
  if (!c) return err("That customer no longer exists.", "not_found");
  const kind = req.kind as StatusRequestKind;
  const auth = await statusRequestAuthority(user, c);
  if (!auth.decide[kind]) {
    return err(
      kind === "dead"
        ? "Only an Admin can approve or reject a Dead request."
        : "Only the customer's own Sales Manager (their team) or an Admin can decide this.",
      "not_permitted",
    );
  }
  const remarks = input.remarks?.trim() || null;
  if (kind === "dead" && !remarks) return err("Approval remarks are required to decide a Dead request.", "validation");
  if (input.approve && kind === "lost" && !(c.status === "active" || c.status === "inactive")) {
    return err(`This customer is now ${c.status}, so there is nothing to mark Lost.`, "conflict");
  }
  if (input.approve && kind === "reactivate_lost" && c.status !== "lost") {
    return err("This customer is not Lost any more.", "conflict");
  }
  if (input.approve && kind === "dead" && c.status === "dead") return err("This customer is already Dead.", "conflict");

  const now = new Date();
  const outstanding = Number(c.outstanding ?? 0);
  const newStatus = !input.approve ? c.status : kind === "lost" ? "lost" : kind === "dead" ? "dead" : "active";

  await db.transaction(async (tx) => {
    await tx
      .update(customerStatusRequests)
      .set({
        status: input.approve ? "approved" : "rejected",
        decidedById: user.id,
        decidedAt: now,
        decisionRemarks: remarks,
        outstandingAtDecision: outstanding,
      })
      .where(eq(customerStatusRequests.id, req.id));

    if (input.approve) {
      await tx
        .update(customers)
        .set({
          status: newStatus as "lost" | "dead" | "active",
          // A person ruled on this account: the sheet and the automatic
          // calculation stop speaking for its status.
          statusDecidedAt: now,
          updatedAt: now,
          updatedById: user.id,
          ...(kind === "dead"
            ? { deactivationRequested: false, reactivationRequested: false }
            : {}),
        })
        .where(eq(customers.id, c.id));
      if (kind === "dead") {
        // Nothing else may be pending against a permanently closed customer.
        await tx
          .update(customerStatusRequests)
          .set({ status: "withdrawn", decidedById: user.id, decidedAt: now, decisionRemarks: "Closed by a Dead decision." })
          .where(and(eq(customerStatusRequests.customerId, c.id), eq(customerStatusRequests.status, "pending")));
      }
    }
  });

  const decision = input.approve ? ("approved" as const) : ("rejected" as const);
  await audit(
    user,
    AUDIT_CODE[kind][decision],
    c.id,
    { status: c.status },
    { status: newStatus, requestId: req.id, remarks, outstandingPaise: outstanding },
  );

  // The people it matters to: whoever asked, and the account's salesman.
  const holder = assignedUserId(c);
  await notifyEvent("customers.status_request.decided", {
    message: {
      title: `${TITLE[kind]} request ${input.approve ? "approved" : "rejected"}`,
      body: `${c.name}: ${input.approve ? "approved" : "rejected"} by ${user.name}${remarks ? ` - ${remarks}` : ""}`,
      kind: input.approve ? "info" : "warn",
      href: `/crm/customers/${c.id}`,
    },
    to: { requester: req.requestedById ? [req.requestedById] : [], salesman: holder ? [holder] : [] },
    actorId: user.id,
  });

  if (input.approve && kind === "reactivate_lost") {
    // Back to active, then let the calculation place them honestly.
    await recomputeInactivity(c.id);
  }
  const [after] = await db.select({ status: customers.status }).from(customers).where(eq(customers.id, c.id));
  return ok({ status: after?.status ?? newStatus }, input.approve ? "Approved" : "Request rejected");
}

/** The asker takes a pending request back. */
export async function withdrawCustomerStatusRequest(user: User, requestId: string): Promise<Result> {
  const [req] = await db.select().from(customerStatusRequests).where(eq(customerStatusRequests.id, requestId));
  if (!req) return err("That request no longer exists.", "not_found");
  if (req.status !== "pending") return err(`That request was already ${req.status}.`, "conflict");
  if (req.requestedById !== user.id) return err("Only whoever asked can withdraw a request.", "not_permitted");
  await db
    .update(customerStatusRequests)
    .set({ status: "withdrawn", decidedById: user.id, decidedAt: new Date() })
    .where(eq(customerStatusRequests.id, requestId));
  await audit(user, AUDIT_CODE[req.kind as StatusRequestKind].withdrawn, req.customerId, {}, { requestId });
  return { ok: true, data: undefined, message: "Request withdrawn" };
}

/* ------------------------------------------------------------------ reads */

export type LostDeadRequestRow = {
  id: string;
  customerId: string;
  customerName: string;
  kind: StatusRequestKind;
  reason: string;
  remarks: string | null;
  askedBy: string | null;
  askedById: string | null;
  askedOn: string | null;
  assignedTo: string | null;
  customerStatus: string;
  outstanding: number;
  lastOrderDate: string | null;
  /** The viewer may approve / reject THIS request. */
  canDecide: boolean;
};

/** Every pending Lost / Dead / reactivation request the viewer may see: their own, or ones they can decide. */
export async function listLostDeadRequests(user: User): Promise<LostDeadRequestRow[]> {
  const rows = await db.execute<Record<string, unknown>>(sql`
    select r.id, r.customer_id, c.name as customer_name, r.kind, r.reason, r.remarks,
           u.name as asked_by, r.requested_by_id as asked_by_id,
           (r.requested_at at time zone 'Asia/Kolkata')::date::text as asked_on,
           c.status::text as customer_status, coalesce(c.outstanding, 0)::bigint as outstanding,
           c.last_order_date::text as last_order_date,
           (select a.name from users a where a.id = coalesce(c.sales_am_id, c.owner_id)) as assigned_to
      from customer_status_requests r
      join customers c on c.id = r.customer_id
      left join users u on u.id = r.requested_by_id
     where r.status = 'pending'
     order by r.requested_at asc, r.id asc`);
  const out: LostDeadRequestRow[] = [];
  for (const r of rows as unknown as Array<Record<string, unknown>>) {
    const [c] = await db.select().from(customers).where(eq(customers.id, String(r.customer_id)));
    if (!c) continue;
    const kind = r.kind as StatusRequestKind;
    const auth = await statusRequestAuthority(user, c);
    const mine = r.asked_by_id === user.id;
    if (!auth.decide[kind] && !mine) continue;
    out.push({
      id: String(r.id),
      customerId: String(r.customer_id),
      customerName: String(r.customer_name),
      kind,
      reason: String(r.reason),
      remarks: (r.remarks as string | null) ?? null,
      askedBy: (r.asked_by as string | null) ?? null,
      askedById: (r.asked_by_id as string | null) ?? null,
      askedOn: (r.asked_on as string | null) ?? null,
      assignedTo: (r.assigned_to as string | null) ?? null,
      customerStatus: String(r.customer_status),
      outstanding: Number(r.outstanding ?? 0),
      lastOrderDate: (r.last_order_date as string | null) ?? null,
      canDecide: auth.decide[kind],
    });
  }
  return out;
}

export type LostReviewRow = {
  customerId: string;
  customerName: string;
  assignedTo: string | null;
  lastOrderDate: string;
  daysSinceOrder: number;
  cycleDays: number | null;
  cyclesSinceOrder: number | null;
  outstanding: number;
  status: string;
};

/**
 * THE LOST REVIEW ALERT: long-inactive Direct customers somebody should look
 * at. A LIST ONLY. It writes nothing and can never change a status - Lost is a
 * decision, requested by a salesman and approved by the right person.
 * Thresholds are configuration (`lostReview.afterDays`, `lostReview.afterCycles`).
 */
export async function lostReview(user: User): Promise<LostReviewRow[]> {
  const config = await getConfig();
  const days = Number(config["lostReview.afterDays"] ?? 0);
  const cycles = Number(config["lostReview.afterCycles"] ?? 0);
  if (days <= 0 && cycles <= 0) return [];
  const day = await today();
  const rows = await db.execute<Record<string, unknown>>(sql`
    select c.id, c.name, c.last_order_date::text as last_order_date,
           (${day}::date - c.last_order_date)::int as days_since,
           c.cycle_days, c.cycle_is_default, coalesce(c.outstanding, 0)::bigint as outstanding, c.status::text as status,
           (select a.name from users a where a.id = coalesce(c.sales_am_id, c.owner_id)) as assigned_to
      from customers c
     where c.kind = 'customer' and not c.third_party and c.deleted_at is null
       and c.status in ('active','inactive') and c.last_order_date is not null
       and not exists (select 1 from customer_status_requests r
                        where r.customer_id = c.id and r.kind = 'lost' and r.status = 'pending')
       and (
         (${days} > 0 and (${day}::date - c.last_order_date) >= ${days})
         or (${cycles} > 0 and not c.cycle_is_default and (${day}::date - c.last_order_date) >= ${cycles} * c.cycle_days)
       )
     order by days_since desc, c.id asc
     limit 200`);
  const out: LostReviewRow[] = [];
  for (const r of rows as unknown as Array<Record<string, unknown>>) {
    const [c] = await db.select().from(customers).where(eq(customers.id, String(r.id)));
    if (!c) continue;
    // Only the people who could act on it see it: the account's salesman, a team manager, an Admin.
    const auth = await statusRequestAuthority(user, c);
    if (!(auth.requestLost || auth.decide.lost)) continue;
    const days_since = Number(r.days_since);
    const isDefault = Boolean(r.cycle_is_default);
    out.push({
      customerId: String(r.id),
      customerName: String(r.name),
      assignedTo: (r.assigned_to as string | null) ?? null,
      lastOrderDate: String(r.last_order_date),
      daysSinceOrder: days_since,
      cycleDays: isDefault ? null : Number(r.cycle_days),
      cyclesSinceOrder: isDefault || !Number(r.cycle_days) ? null : Math.round((days_since / Number(r.cycle_days)) * 10) / 10,
      outstanding: Number(r.outstanding ?? 0),
      status: String(r.status),
    });
  }
  return out;
}

/** Pending requests of one customer, for the record screen. */
export async function pendingStatusRequestsFor(customerId: string): Promise<Array<{ id: string; kind: StatusRequestKind; reason: string; askedBy: string | null }>> {
  const rows = await db.execute<Record<string, unknown>>(sql`
    select r.id, r.kind, r.reason, u.name as asked_by
      from customer_status_requests r left join users u on u.id = r.requested_by_id
     where r.customer_id = ${customerId} and r.status = 'pending' order by r.requested_at asc`);
  return (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    kind: r.kind as StatusRequestKind,
    reason: String(r.reason),
    askedBy: (r.asked_by as string | null) ?? null,
  }));
}

export async function hasOwnLostDeadRequest(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(customerStatusRequests)
    .where(and(eq(customerStatusRequests.requestedById, userId), eq(customerStatusRequests.status, "pending")));
  return (row?.n ?? 0) > 0;
}

/** The sidebar badge: pending Lost / Dead requests this person may decide. */
export async function lostDeadRequestCount(user: User): Promise<number> {
  return (await listLostDeadRequests(user)).filter((r) => r.canDecide).length;
}


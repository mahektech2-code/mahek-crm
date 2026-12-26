"use server";

import { moveLeadFollowUpsTo } from "@/lib/services/lead-followup-service";
import { assertLeadInScope } from "@/lib/services/lead-scope";
import { revalidatePath } from "next/cache";
import { randomUUID } from "node:crypto";
import { eq, and, isNull } from "drizzle-orm";
import { salesManagerForOwner } from "@/lib/recompute";
import { z } from "zod";
import { db } from "@/db";
import { auditLog, customers, users } from "@/db/schema";
import { canOpenModule } from "@/lib/access";
import { requireCapability } from "@/lib/access-control";
import { notifyEvent } from "@/lib/notify-event";
import { err, fromThrown, ok, type Result } from "@/lib/result";
import { MBOS_EVENT, writeTimelineEvent } from "@/lib/timeline";
import { leadRow } from "@/lib/services/lead-service";
import { leadSeatHolders, syncLeadHolders } from "@/lib/services/lead-tombstone";
import { realignNotice, realignVerifierSeats } from "@/lib/services/lead-verifier";
import {
  DESK_MODULE,
  assignableOwner,
  placeSentence,
  type OwnerPlace,
} from "@/lib/services/lead-desk-assignment-service";
import { LEAD_BULK_CAP } from "@/lib/services/sales-service";

/* ---------------------------------------------------------------------------
 * GIVING A LEAD TO A TELECALLER — and moving it to another.
 *
 * The owner IS the assignment: `ASSIGNED_TO_SQL` resolves a lead through
 * `owner_id`, so this one write is what puts the lead on the person's calling
 * desk and in every scoped list — there is no second table and nothing else to
 * keep in step.
 *
 * THIS IS THE REASSIGN. There used to be a second one on the leads list
 * (`reassignLead`, in the Sales Dashboard's actions) that only accepted a
 * person holding the FIELD app — a salesman's handset. In a workflow whose
 * owner is the Telecaller that picker offered nobody who could work the lead
 * and would have put it on a phone the Telecaller does not have, so the record,
 * the list and the pipeline all reassign through here instead.
 *
 * WHAT A REASSIGNMENT CHANGES is `owner_id`, and one thing that follows from it:
 * a next action that was OWED BY THE OLD OWNER moves to the new one. A
 * Telecaller's "Complete the qualification" that stayed with the person the lead
 * was taken from would be a promise to nobody. A next action owed by anybody
 * else — above all the Sales Manager's "verification call" or "Review
 * qualification" — is left exactly where it is: the manager's job does not
 * become the Telecaller's because the lead changed hands, which is the failure
 * the workflow exists to prevent.
 *
 * WHAT IT NEVER CHANGES is who raised the lead. There is no created-by column to
 * touch: the creator is the actor on the append-only `lead_created` timeline
 * event, and a reassignment adds a row to that history rather than editing it.
 *
 * `lead.verify` because handing work out is the manager's judgement, the same
 * capability that sets a lead's priority; an administrator holds it by
 * construction. The receiving person has to hold the desk (asked with the same
 * module check as every other door), because a lead handed to somebody who
 * cannot open the screen would vanish into a book they cannot read — the
 * failure this action exists to prevent.
 *
 * An UNOWNED lead is nobody's, so anybody who may assign may pick it up. One
 * that already has an owner is somebody's book and is checked against scope
 * like every other write on it.
 * ------------------------------------------------------------------------- */
const schema = z.object({
  customerId: z.string().min(1),
  ownerId: z.string().min(1, "Pick who it goes to.").nullable(),
});

type Actor = Awaited<ReturnType<typeof requireCapability>>;

type AssignResult =
  | {
      ok: true;
      changed: boolean;
      leadName: string;
      /** Moved, but its verification seat could not follow — said, never swallowed. */
      notice?: string;
    }
  | { ok: false; error: string; code: "not_found" | "rule_violation"; leadName?: string };

/**
 * One reassignment, with every check and every write — shared by the single and
 * the bulk door so they cannot come apart.
 *
 * Throws only where `assertCustomerInScope` does, which is the scope answer and
 * is not caught here: a lead the actor may not see must not be named back to
 * them.
 */
/** `null` is UNASSIGNED: the lead goes back to the pool nobody's desk holds. */
type Target = { id: string; name: string; place: OwnerPlace; noArea?: boolean } | null;

async function assignOne(
  ctx: Actor,
  customerId: string,
  target: Target,
): Promise<AssignResult> {
  const lead = await leadRow(customerId);
  if (!lead || lead.leadStage === null) {
    return { ok: false, code: "not_found", error: "That lead is not on MahekOne." };
  }
  if (lead.leadArchived) {
    return {
      ok: false,
      code: "rule_violation",
      error: "That lead is archived. Restore it before assigning it.",
      leadName: lead.name,
    };
  }

  if (lead.ownerId) {
    await assertLeadInScope(customerId, {
      kind: lead.kind,
      ownerId: lead.ownerId,
      salesAmId: lead.salesAmId,
      backOfficeAmId: lead.backOfficeAmId,
      leadManagerId: lead.leadManagerId,
    });
  }
  if ((lead.ownerId ?? null) === (target?.id ?? null)) return { ok: true, changed: false, leadName: lead.name };

  /* A next action owed by the old owner follows the lead; one owed by anybody
     else — the manager's verification, the manager's review — stays with them.
     Matched on the OWNER column, not on the words, so a next action a person
     typed by hand follows the same rule as one the workflow wrote. */
  const followsOwner = Boolean(lead.ownerId) && lead.leadNextActionOwnerId === lead.ownerId;

  const previous = lead.ownerId
    ? (await db.select({ name: users.name }).from(users).where(eq(users.id, lead.ownerId)).limit(1))[0]
    : undefined;

  let realigned: Awaited<ReturnType<typeof realignVerifierSeats>>;
  /* An EMPTY Sales Manager seat is filled from the new owner's manager on the Org
     Chart, the same answer a new lead is born with. Only an empty one: a seat
     somebody holds or decided is not this act's to move. */
  const seat = target ? await salesManagerForOwner(target.id) : null;

  try {
    realigned = await db.transaction(async (tx) => {
    const holdersBefore = await leadSeatHolders(tx, lead.id);
    await tx
      .update(customers)
      .set({
        ownerId: target?.id ?? null,
        ...(followsOwner ? { leadNextActionOwnerId: target?.id ?? null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(customers.id, lead.id));
    if (seat?.id || seat?.personName) {
      await tx
        .update(customers)
        .set({ salesManagerId: seat.id, salesManagerPersonName: seat.personName })
        .where(
          and(
            eq(customers.id, lead.id),
            isNull(customers.salesManagerId),
            isNull(customers.salesManagerDecidedAt),
          ),
        );
    }
    /* Its open follow-up reminder goes with it; finished ones stay where they were. */
    await moveLeadFollowUpsTo(tx, lead.id, target?.id ?? null, ctx.user.id);
    /* A lead given to or taken off a Salesman has a different verifier now, so
       the Sales Manager seat, the verification next action and the open call
       follow it IN THIS COMMIT: if they cannot, the owner does not move either.
       A verifier that is merely unusable does not roll this back — it comes back
       in the result and is said below. The owner is never written by it. */
    const aligned = await realignVerifierSeats(
      [lead.id],
      ctx.user.id,
      { app: ctx.authorisedIn, role: ctx.authorisedBy },
      { tx },
    );
    /* Off the old holder's handset, back onto the new one's (lead-tombstone.ts). */
    await syncLeadHolders(tx, lead.id, holdersBefore);
    await writeTimelineEvent(tx, {
      customerId: lead.id,
      eventType: MBOS_EVENT.ownerChange,
      sourceApp: "crm",
      sourceRecordId: `${lead.id}:desk:${randomUUID().slice(0, 8)}`,
      occurredAt: new Date(),
      actorUserId: ctx.user.id,
      summary: !target
        ? `Unassigned${previous ? ` from ${previous.name}` : ""}`
        : previous
          ? `Reassigned from ${previous.name} to ${target.name}`
          : `Assigned to ${target.name} on the calling desk`,
    });
    await tx.insert(auditLog).values({
      id: `aud_${randomUUID().slice(0, 12)}`,
      actorId: ctx.user.id,
      action: !target ? "lead.unassigned" : lead.ownerId ? "lead.reassigned" : "lead.deskAssigned",
      entityType: "customer",
      entityId: lead.id,
      actorRole: ctx.authorisedBy,
      actorApp: ctx.authorisedIn,
      beforeState: {
        ownerId: lead.ownerId ?? null,
        nextActionOwnerId: lead.leadNextActionOwnerId ?? null,
      },
      afterState: {
        ownerId: target?.id ?? null,
        nextActionOwnerId: followsOwner ? (target?.id ?? null) : (lead.leadNextActionOwnerId ?? null),
        nextActionFollowed: followsOwner,
      },
    });
    return aligned;
    });
  } catch (e) {
    /* Nothing was written: the transaction rolled back as one. Said, so the lead
       is not left looking moved. (A scope refusal threw earlier, outside this
       block, and is still the caller's.) */
    return {
      ok: false,
      code: "rule_violation",
      error: `Not moved — nothing was changed, because its verification seat could not be updated (${
        e instanceof Error ? e.message : "database error"
      }). Try again.`,
      leadName: lead.name,
    };
  }
  const notice = realignNotice(realigned) ?? undefined;

  /* The new owner is told, and the old one — a lead that leaves a book silently
     reads as a bug in the list. Never able to fail the assignment. */
  await notifyEvent("leads.lead.assigned", {
    message: {
      title: `${lead.name} was assigned`,
      body: target ? `${ctx.user.name} assigned it to ${target.name}.` : `${ctx.user.name} took it off its desk. It is unassigned for now.`,
      kind: "info",
      href: `/crm/leads/${lead.id}`,
    },
    to: {
      newOwner: target &&
        target.id !== ctx.user.id && {
          userId: target.id,
          title: `A lead was assigned to you: ${lead.name}`,
          body: `${ctx.user.name} put it on your calling desk.`,
          kind: "info",
          /* Where it will actually be for THEM: a person with no Calling desk is
             sent to the record, and a handset-only person to no web route at all. */
          ...(target.place === "desk"
            ? { href: `/crm/leads/calling-desk/${lead.id}` }
            : target.place === "crm"
              ? { href: `/crm/leads/${lead.id}` }
              : { mbosHref: "/notifications" }),
        },
      previousOwner: lead.ownerId &&
        lead.ownerId !== ctx.user.id &&
        lead.ownerId !== (target?.id ?? null) && {
          userId: lead.ownerId,
          title: `${lead.name} was moved`,
          body: target
            ? `${ctx.user.name} reassigned it to ${target.name}.`
            : `${ctx.user.name} took it off your desk. It is unassigned for now.`,
          kind: "info",
          href: `/crm/leads/${lead.id}`,
          mbosHref: "/notifications",
        },
    },
    actorId: ctx.user.id,
  }).catch(() => {});

  return { ok: true, changed: true, leadName: lead.name, notice };
}

function refresh(customerId?: string) {
  try {
    revalidatePath("/crm/leads/calling-desk");
    revalidatePath("/crm/leads");
    revalidatePath("/sales/leads");
    if (customerId) {
      revalidatePath(`/crm/leads/calling-desk/${customerId}`);
      revalidatePath(`/crm/leads/${customerId}`);
      revalidatePath(`/sales/leads/${customerId}`);
    }
  } catch {
    /* no request context — a job or a test, where nothing is cached */
  }
}

async function requireAssigner(): Promise<{ ctx: Actor } | { refusal: ReturnType<typeof err> }> {
  const ctx = await requireCapability("lead.verify");
  if (!(await canOpenModule(ctx.user.id, DESK_MODULE))) {
    return { refusal: err("You have not been given the Calling desk. Ask whoever manages access to grant it.", "not_permitted") };
  }
  return { ctx };
}

/* Anybody active who holds the CRM or the Salesman App — the same people the
   picker offers (`ownerChoices`), so an offered choice is never refused. The
   Calling desk used to be required here; it no longer is, and `placeSentence`
   says where the lead lands when it is not on one. */
async function assignee(ownerId: string) {
  return assignableOwner(ownerId);
}

const NOT_ASSIGNABLE =
  "That person has no active CRM or Salesman App account, so a lead given to them would not be visible to anybody. Grant them an app on the Access screen first.";

export async function assignDeskLead(
  input: z.input<typeof schema>,
): Promise<Result<{ ownerName: string }>> {
  try {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "Pick who it goes to.", "validation");
    const p = parsed.data;

    const gate = await requireAssigner();
    if ("refusal" in gate) return gate.refusal;

    /* `null` is Unassigned; anybody else must be an active CRM or Salesman App account. */
    const target = p.ownerId === null ? null : await assignee(p.ownerId);
    if (p.ownerId !== null && !target) {
      return err(NOT_ASSIGNABLE, "rule_violation", [{ field: "ownerId", message: "Not an active CRM or Salesman App account." }]);
    }

    const done = await assignOne(gate.ctx, p.customerId, target);
    if (!done.ok) return err(done.error, done.code);
    if (!done.changed) {
      return ok({ ownerName: target?.name ?? "Unassigned" }, target ? `Already ${target.name}'s.` : "Already unassigned.");
    }

    refresh(p.customerId);
    const said = target
      ? `Assigned to ${target.name}.${placeSentence(target.name, target.place, target.noArea)}`
      : "Unassigned — it is on nobody's desk until somebody is given it.";
    /* Moved, but never reported as complete when its verification seat could not
       follow. */
    return done.notice
      ? ok({ ownerName: target?.name ?? "Unassigned" }, `${said} ${done.notice}`, [done.notice])
      : ok({ ownerName: target?.name ?? "Unassigned" }, said);
  } catch (e) {
    return fromThrown(e);
  }
}

const bulkSchema = z.object({
  leadIds: z.array(z.string().min(1)).min(1, "Nothing selected."),
  ownerId: z.string().min(1, "Pick who they go to.").nullable(),
});

/**
 * Change the owner of a selection — the same act as {@link assignDeskLead}, once
 * per lead, sequentially, so a batch cannot come out different from doing them
 * one at a time. What did not move comes back NAMED with the reason, so exactly
 * those leads can stay ticked.
 */
export async function bulkAssignDeskLeads(
  input: z.input<typeof bulkSchema>,
): Promise<
  Result<{
    done: number;
    failed: Array<{ id: string; name: string; why: string }>;
    /** Moved, but the verification seat could not follow — named, never swallowed. */
    attention?: Array<{ id: string; name: string; why: string }>;
  }>
> {
  try {
    const parsed = bulkSchema.safeParse(input);
    if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "Nothing selected.", "validation");

    const gate = await requireAssigner();
    if ("refusal" in gate) return gate.refusal;

    const target = parsed.data.ownerId === null ? null : await assignee(parsed.data.ownerId);
    if (parsed.data.ownerId !== null && !target) {
      return err(NOT_ASSIGNABLE, "rule_violation", [{ field: "ownerId", message: "Not an active CRM or Salesman App account." }]);
    }

    const ids = Array.from(new Set(parsed.data.leadIds)).slice(0, LEAD_BULK_CAP);
    let done = 0;
    const failed: Array<{ id: string; name: string; why: string }> = [];
    const attention: Array<{ id: string; name: string; why: string }> = [];
    for (const id of ids) {
      try {
        const r = await assignOne(gate.ctx, id, target);
        if (!r.ok) failed.push({ id, name: r.leadName ?? "A lead", why: r.error });
        else if (!r.changed) failed.push({ id, name: r.leadName, why: target ? "already theirs" : "already unassigned" });
        else {
          done += 1;
          if (r.notice) attention.push({ id, name: r.leadName, why: r.notice });
        }
      } catch {
        /* Out of scope: refused without being named — a lead the caller may not
           see is not described back to them. */
        failed.push({ id, name: "A lead", why: "not in your book" });
      }
    }

    refresh();
    const head = target
      ? `${done} ${done === 1 ? "lead" : "leads"} now ${target.name}'s.${placeSentence(target.name, target.place, target.noArea)}`
      : `${done} ${done === 1 ? "lead" : "leads"} now unassigned.`;
    const attn = attention.length
      ? ` ${attention.length} moved but still need${attention.length === 1 ? "s" : ""} attention: ${attention
          .slice(0, 3)
          .map((a) => `${a.name} — ${a.why}`)
          .join("; ")}`
      : "";
    return ok(
      { done, failed, ...(attention.length ? { attention } : {}) },
      failed.length
        ? `${head} ${failed.length} did not move: ${failed
            .slice(0, 3)
            .map((f) => `${f.name} — ${f.why}`)
            .join("; ")}${attn}`
        : `${head}${attn}`,
    );
  } catch (e) {
    return fromThrown(e);
  }
}

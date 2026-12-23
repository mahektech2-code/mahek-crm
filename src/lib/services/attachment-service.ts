import "server-only";
import { MAX_PROOFS } from "@/lib/tasks/rules";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  attachments,
  complaints,
  calls,
  customers,
  followUpAttempts,
  mbosAttendanceDays,
  mbosCourses,
  mbosDocuments,
  mbosExpenses,
  mbosSamples,
  mbosTasks,
  mbosTravelLegs,
  mbosVisits,
  paymentReceipts,
} from "@/db/schema";
import { activityById } from "./third-party-activity";
import { resolveScope, assertCustomerInScope, canFor } from "../access-control";
import { canSeeFeedback, feedbackBehindMessage } from "./feedback-access";
import { getConfig } from "../config/store";
import { fileStorage } from "../storage";
import { sniffContentType } from "../file-types";
import { smallerForStorage } from "../store-image";
import { scopeCovers } from "../sales-gate";
import { err, ok, okVoid, type Result } from "../result";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

/* ---------------------------------------------------------------------------
 * §4 — the attachment subsystem.
 *
 * Three features attach files and all three come through here, because the
 * rules are the same wherever a file lands: what it may be, how big, how many,
 * who may see it, and what "delete" means. Three implementations would be
 * three places for those to drift.
 *
 * Two rules shape the whole design:
 *
 *  - The upload starts when the file is CHOSEN, not when the form saves, so
 *    the parent record usually does not exist yet. An attachment is created
 *    unparented and bound later. That is what makes orphans possible, and why
 *    a scheduled sweep is part of the subsystem rather than an afterthought.
 *
 *  - A save is NEVER blocked by an attachment. Attachments are optional
 *    everywhere in this request; a failed upload leaves the record intact and
 *    says so, rather than losing the call the telecaller just logged.
 * ------------------------------------------------------------------------- */

export type ParentType =
  | "interaction"
  | "complaint"
  | "follow_up_attempt"
  | "payment_receipt"
  | "feedback"
  | "feedback_message"
  /** The document library: a price sheet, a policy, one customer's agreement. */
  | "mbos_document"
  /** Training material — a slide deck, a product sheet, a safety brief. */
  | "mbos_course"
  /** A price list somebody uploaded to be parsed: the PDF, scan or photograph itself. */
  | "price_list_document"
  /** A supplier's invoice on a vendor payout — one file per invoice row. */
  | "vendor_payout_invoice"
  /** The screenshots somebody attached when closing a task (the Tasks app). */
  | "task"
  /** A scan of a Locker asset: the licence, the policy, the agreement — every version. */
  | "locker_asset"
  /** The file a meeting was read from: a PDF, a scan, a photo of the whiteboard. */
  | "meeting"
  /** The bill behind a department's expense. */
  | "expense_entry";

export type AttachmentView = {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  uploadedAt: string;
  uploadedByName: string | null;
  isImage: boolean;
};

/** How many each context allows, from configuration rather than a constant. */
export async function limitFor(parentType: ParentType): Promise<number> {
  const config = await getConfig();
  switch (parentType) {
    case "complaint":
      return config["attachments.maxPerComplaint"];
    case "follow_up_attempt":
    case "payment_receipt":
      // Proof of one payment is the same handful of images as proof of one
      // collections call, and for the same reason: it is photographed, not
      // filed.
      return config["attachments.maxPerFollowUp"];
    case "feedback":
    case "feedback_message":
      return config["attachments.maxPerFeedback"];
    case "task":
      return MAX_PROOFS;
    case "locker_asset":
      /* Every renewal adds a document and none is ever removed (spec P9). */
      return 200;
    case "meeting":
      return 50;
    case "expense_entry":
      return 10;
    case "mbos_document":
    case "mbos_course":
    case "price_list_document":
    case "vendor_payout_invoice":
      /* A document IS its file. Two would make "open the price list"
       * ambiguous on a handset, and the row carries one `attachment_id`
       * anyway — a second could never be found. */
      return 1;
    default:
      // An interaction carries whatever the complaint it produced carries.
      return config["attachments.maxPerComplaint"];
  }
}

/**
 * Stores one file and returns its identifier, unparented. Validation happens
 * against the bytes: the declared type and the extension both come from the
 * browser and neither is evidence of anything.
 */
export async function createAttachment(input: {
  filename: string;
  bytes: Uint8Array;
  /** What the browser claimed. Recorded nowhere; used only to explain a refusal. */
  declaredType?: string;
  /**
   * A caller's own accepted list, checked against the SNIFFED type exactly as
   * the configured one is. The ERP's test video is the reason: an MP4 is
   * recognised by its `ftyp` box, which the sniffer names `audio/mp4`, and the
   * suite-wide list is images and PDFs. Passing it widens this one upload and
   * nothing else.
   */
  accepted?: string[];
  /** Store an MP4-family container as `video/mp4` rather than `audio/mp4`. */
  asVideo?: boolean;
  /**
   * A caller's own ceiling in megabytes, in place of `attachments.maxSizeMb`.
   * The Documents library is the reason: a catalogue is thirty megabytes where
   * a complaint photograph is three, and raising the shared setting for one
   * would raise it for the other. See `lib/publish-limits.ts`.
   */
  maxSizeMb?: number;
  /**
   * Store the bytes exactly as they arrived, however large. For a file whose
   * exactness is the point — a scanned licence, a published price list.
   */
  keepOriginal?: boolean;
}): Promise<Result<{ id: string }>> {
  const ctx = await resolveScope();
  const config = await getConfig();

  const limitMb = input.maxSizeMb ?? config["attachments.maxSizeMb"];
  const maxBytes = limitMb * 1024 * 1024;
  if (input.bytes.byteLength > maxBytes) {
    const mb = (input.bytes.byteLength / (1024 * 1024)).toFixed(1);
    return err(
      `${input.filename} is ${mb} MB. The limit is ${limitMb} MB.`,
      "validation",
      [{ field: "file", message: "Too large." }],
    );
  }

  const sniffed = sniffContentType(input.bytes);
  const accepted = input.accepted ?? config["attachments.acceptedTypes"];
  const actual =
    input.asVideo && sniffed === "audio/mp4" ? "video/mp4" : input.asVideo && sniffed === "audio/webm" ? "video/webm" : sniffed;
  if (!actual || !(accepted.includes(actual) || (sniffed != null && accepted.includes(sniffed)))) {
    // Named precisely, because "invalid file" tells somebody nothing about
    // what to do next — and a renamed file is the interesting case.
    return err(
      actual
        ? `${input.filename} is a ${actual} file, which is not accepted here.`
        : `${input.filename} is not a JPG, PNG or PDF, whatever it is named.`,
      "validation",
      [{ field: "file", message: "Type not accepted." }],
    );
  }

  const attachmentId = id("att");
  const bytes = input.keepOriginal ? input.bytes : await smallerForStorage(input.bytes, actual);
  try {
    const stored = await fileStorage.upload({
      key: `attachments/${attachmentId}`,
      body: bytes,
      contentType: actual,
    });

    await db.insert(attachments).values({
      id: attachmentId,
      filename: input.filename,
      storedRef: stored.ref,
      contentType: actual,
      sizeBytes: stored.sizeBytes,
      // Images are their own thumbnail: the stored photograph is already a
      // small one (`smallerForStorage`). PDFs show a file icon, per §4.2.
      thumbnailRef: actual.startsWith("image/") ? stored.ref : null,
      /* Requirement 47 — see the column's own note. Taken here because this is
         the only moment the bytes are in hand; hashing later would mean
         reading every file back out of the store. Of what was STORED, so it
         can be checked against the file later; the same photograph sent twice
         shrinks to the same bytes, so it still finds a duplicate. */
      contentHash: createHash("sha256").update(bytes).digest("hex"),
      status: "available",
      uploadedById: ctx.user.id,
    });

    return ok({ id: attachmentId }, `${input.filename} attached`);
  } catch (e) {
    // The row records the failure so the screen can say which file did not
    // make it, rather than the file simply not appearing.
    await db
      .insert(attachments)
      .values({
        id: attachmentId,
        filename: input.filename,
        storedRef: "",
        contentType: actual,
        sizeBytes: input.bytes.byteLength,
        status: "failed",
        uploadedById: ctx.user.id,
      })
      .catch(() => {});
    return err(
      `${input.filename} could not be stored. ${e instanceof Error ? e.message : ""}`.trim(),
      "conflict",
    );
  }
}

/**
 * Binds uploaded files to the record the form just wrote. Over the limit, the
 * extras are left unparented for the sweep rather than rejected — the parent
 * is already saved, and failing here would mean reporting an error about a
 * thing that succeeded.
 */
export async function bindAttachments(
  attachmentIds: string[],
  parentType: ParentType,
  parentId: string,
): Promise<Result<{ bound: number; skipped: number }>> {
  if (!attachmentIds.length) return ok({ bound: 0, skipped: 0 });

  const limit = await limitFor(parentType);
  const existing = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(attachments)
    .where(
      and(
        eq(attachments.parentType, parentType),
        eq(attachments.parentId, parentId),
        eq(attachments.status, "available"),
      ),
    );

  const room = Math.max(0, limit - Number(existing[0]?.n ?? 0));
  const toBind = attachmentIds.slice(0, room);
  const skipped = attachmentIds.length - toBind.length;

  if (toBind.length) {
    await db
      .update(attachments)
      .set({ parentType, parentId, updatedAt: new Date() })
      .where(
        and(inArray(attachments.id, toBind), isNull(attachments.parentId)),
      );
  }

  return ok({ bound: toBind.length, skipped });
}

/** Everything visible on one record, newest last so it reads as a sequence. */
export async function listAttachments(
  parentType: ParentType,
  parentId: string,
): Promise<AttachmentView[]> {
  const rows = await db.execute<{
    id: string;
    filename: string;
    content_type: string;
    size_bytes: number;
    uploaded_at: Date;
    uploaded_by: string | null;
  }>(sql`
    select a.id, a.filename, a.content_type, a.size_bytes, a.uploaded_at,
           u.name as uploaded_by
      from attachments a
      left join users u on u.id = a.uploaded_by_id
     where a.parent_type = ${parentType}
       and a.parent_id = ${parentId}
       and a.status = 'available'
     order by a.uploaded_at asc
  `);

  return rows.map((r) => ({
    id: r.id,
    filename: r.filename,
    contentType: r.content_type,
    sizeBytes: Number(r.size_bytes),
    uploadedAt: new Date(r.uploaded_at).toISOString(),
    uploadedByName: r.uploaded_by,
    isImage: r.content_type.startsWith("image/"),
  }));
}

/**
 * Detaches and marks removed. NEVER hard-deletes: §3.1 rule 2 says nothing
 * representing a customer interaction is destroyed, and a payment proof
 * outlives whoever tidied it off a screen. The bytes go only when the
 * retention policy says so.
 */
export async function removeAttachment(attachmentId: string): Promise<Result> {
  const ctx = await resolveScope();
  const [row] = await db
    .select()
    .from(attachments)
    .where(eq(attachments.id, attachmentId));
  if (!row) return err("That attachment no longer exists.", "not_found");

  await db
    .update(attachments)
    .set({
      status: "removed",
      parentType: null,
      parentId: null,
      /* Where it was, so the recycle bin can put it back while the bytes
         are held (`attachments.removedRetentionDays`). */
      removedParentType: row.parentType,
      removedParentId: row.parentId,
      removedAt: new Date(),
      updatedAt: new Date(),
      updatedById: ctx.user.id,
    } as never)
    .where(eq(attachments.id, attachmentId));

  return okVoid(`${row.filename} removed`);
}

/**
 * Whether this user may read this attachment's bytes. Anyone who can see the
 * parent record can see what is attached to it, so the question is answered by
 * the parent's own scope rather than by a rule of its own.
 */
export async function canRead(attachmentId: string): Promise<boolean> {
  const [row] = await db
    .select()
    .from(attachments)
    .where(eq(attachments.id, attachmentId));
  if (!row || row.status !== "available") return false;

  // Unbound and still the uploader's own: their form has not saved yet.
  if (!row.parentType || !row.parentId) {
    const ctx = await resolveScope();
    return row.uploadedById === ctx.user.id;
  }

  // Feedback is the one parent with no customer behind it, so it cannot be
  // answered by a customer's scope. The two sides of the thread may see the
  // screenshot and nobody else — the same rule that decides who may read the
  // words it was attached to, asked in one place.
  /* A price list document has no customer behind it either: whoever may read
   * price lists may open the file the list was read from, and nobody else.
   * Asked through the capability rather than the app, so the same rule answers
   * under /crm, /sales and the API. */
  /* ERP files belong to an ERP screen, never to a customer's scope: whoever may
     open the screen may open its files, and nobody else. */
  if (row.parentType.startsWith("erp_")) {
    const ctx = await resolveScope();
    const { canReadErpAttachment } = await import("@/lib/erp/attachments");
    return canReadErpAttachment(ctx.user.id, row.parentType, row.parentId);
  }

  /* HRMS files belong to an HRMS record, read under the screen it lives on. */
  if (row.parentType.startsWith("hrms_")) {
    const { canReadHrmsAttachment } = await import("@/lib/hrms/attachments");
    return canReadHrmsAttachment(row.parentType, row.parentId);
  }

  /* A factory job's photograph is evidence about the job: anybody holding the
     Factory app may open it, which is the team that loaded the truck and the
     Production Head who reviews it. */
  if (row.parentType === "factory_task") {
    const { listUserApps } = await import("@/lib/access");
    const ctx = await resolveScope();
    return (await listUserApps(ctx.user.id)).includes("factory");
  }

  /* A vendor's invoice has no customer behind it: whoever holds Accounts →
     Vendor payouts may open it, and nobody else. */
  if (row.parentType === "vendor_payout_invoice") {
    const ctx = await resolveScope();
    const { canReadPayoutInvoice } = await import("@/lib/services/vendor-payout-service");
    return canReadPayoutInvoice(ctx.user.id);
  }

  /* A task's screenshots are evidence about the task: whoever may see the task
     — its assignee, its creator, the person it is offered to, and anybody above
     the assignee on the org chart — may open them, and nobody else. */
  if (row.parentType === "task") {
    const ctx = await resolveScope();
    const { canSeeTaskById } = await import("@/lib/tasks/service");
    return canSeeTaskById(ctx.user, row.parentId);
  }

  /* A Locker asset's document: whoever may open that asset's category in the
     Locker may open its files (lib/locker/access.ts), and nobody else. */
  if (row.parentType === "locker_asset") {
    const ctx = await resolveScope();
    const { canReadLockerAsset } = await import("@/lib/locker/register-service");
    return canReadLockerAsset(ctx.user.id, row.parentId);
  }

  /* A department expense's bill: whoever may open the expense may open it. */
  if (row.parentType === "expense_entry") {
    const ctx = await resolveScope();
    const { canSeeExpense } = await import("@/lib/services/expense-entry-service");
    return canSeeExpense(ctx.user, row.parentId);
  }

  /* A meeting's file: whoever may see the meeting may open it (lib/meetings/service.ts). */
  if (row.parentType === "meeting") {
    const ctx = await resolveScope();
    const { canReadMeetingFile } = await import("@/lib/meetings/service");
    return canReadMeetingFile(ctx.user, row.parentId);
  }

  if (row.parentType === "price_list_document") {
    const ctx = await resolveScope();
    return canFor(ctx.user, "pricelist.read");
  }

  if (row.parentType === "feedback" || row.parentType === "feedback_message") {
    const ctx = await resolveScope();
    const feedbackId =
      row.parentType === "feedback"
        ? row.parentId
        : await feedbackBehindMessage(row.parentId);
    if (!feedbackId) return false;
    return canSeeFeedback(ctx.user, feedbackId);
  }

  /* The library, and the training beside it.
   *
   * A published document has no customer behind it unless somebody named one,
   * so it cannot be answered by a customer's scope either. Who may open it is
   * who the document was published TO: the roles on the row, and — where it
   * names a customer — that customer's scope on top. A withdrawn document is
   * refused, because withdrawing is how the office takes something back and it
   * would be no kind of withdrawal if the file stayed readable.
   *
   * Training is simpler: a course is published to the whole field or it is not
   * published. */
  if (row.parentType === "mbos_document") {
    return canReadDocument(row.parentId);
  }
  if (row.parentType === "mbos_course") {
    const [course] = await db
      .select({ active: mbosCourses.active })
      .from(mbosCourses)
      .where(eq(mbosCourses.id, row.parentId));
    return Boolean(course?.active);
  }

  /*
   * ATTENDANCE HAS NO CUSTOMER BEHIND IT, and every selfie was a 404.
   *
   * `customerBehind` below falls through to `calls` for any parent type it
   * does not name, so an attendance selfie's `parentId` — an
   * `mbos_attendance_days` id — was looked up in the calls table, found
   * nothing, and this returned false. Every check-in photograph ever taken was
   * refused to everybody, including the person in it and the manager it exists
   * for. It failed SHUT, which is the safe direction and exactly why it
   * survived: no screen displayed one, so there was nothing to notice it on.
   * It is the same bug AGENTS.md already records for the whole subsystem, one
   * parent type over, and it matters more now that the photograph is
   * mandatory: a proof nobody can open is not a proof.
   *
   * Who may see it: the salesman himself, and whoever can see his attendance —
   * which is the Sales Dashboard's own narrowing, `scopedToUsers`, so a
   * manager sees their own people and an admin sees everybody. Not "anyone
   * with the field app": a salesman must not be able to fetch a colleague's
   * photograph by id.
   */
  if (row.parentType === "mbos_attendance") {
    return canReadAttendanceSelfie(row.parentId);
  }

  /*
   * EVERY ODOMETER PHOTOGRAPH AND EVERY TICKET WAS A 404, to everybody.
   *
   * The same bug as the attendance selfie above, one parent type over, and it
   * arrived with the expense module: `mbos_travel_leg` had a place in the
   * enum, the media route filed files under it correctly, and nothing here
   * named it — so `customerBehind` fell through to `calls`, looked a
   * `mbos_travel_legs` id up among the calls, found nothing, and refused the
   * read. To the salesman who took it and to the manager approving the claim
   * it belongs to. It fails SHUT, which is the safe direction and exactly why
   * it survived: the only screen that shows one is the claim review, and a
   * broken image there reads as a photograph nobody took.
   *
   * It cannot be answered by the customer's scope either, though a leg often
   * names a shop. An odometer photograph is not evidence about the customer —
   * it is evidence about the SALESMAN, on a record somebody is eventually paid
   * out on. Read through the shop, a telecaller holding that book could open a
   * colleague's expense evidence.
   */
  if (row.parentType === "mbos_travel_leg") {
    return canReadTravelLegPhoto(row.parentId);
  }

  if (row.parentType === "mbos_expense") {
    return canReadExpenseAttachment(row.parentId);
  }

  /*
   * A VISIT'S PHOTOGRAPHS AND VOICE NOTE, A SAMPLE'S PROOF, A TASK'S PHOTO —
   * and every one of them was a 404, to everybody.
   *
   * The same fall-through the attendance selfie and the odometer photograph
   * were rescued from, three parent types over: `customerBehind` looked an
   * `mbos_visits` id up among `calls`, found nothing, and refused. The handset
   * has uploaded a shop photo, a customer photo and a voice note on visits
   * since it shipped, and no manager could ever open one — which is why the
   * Visits screen could only print how many there were.
   *
   * Read as field evidence: the salesman who took it, and whoever holds a
   * Sales Dashboard screen that shows it with him in scope. Then, failing
   * that, the customer's own scope for a visit or a sample — a shop photo is
   * also a fact about the shop, and a CRM user who may open the account may
   * see what it looks like. A task names no customer, so it stops at the first.
   */
  if (row.parentType === "mbos_visit") {
    const [visit] = await db
      .select({ salesmanId: mbosVisits.salesmanId, customerId: mbosVisits.customerId })
      .from(mbosVisits)
      .where(eq(mbosVisits.id, row.parentId));
    if (!visit) return false;
    if (await canReadSalesmansOwnEvidence(visit.salesmanId, ["sales.journeys", "sales.people"])) {
      return true;
    }
    return customerInScope(visit.customerId);
  }
  if (row.parentType === "mbos_sample") {
    const [sample] = await db
      .select({ salesmanId: mbosSamples.salesmanId, customerId: mbosSamples.customerId })
      .from(mbosSamples)
      .where(eq(mbosSamples.id, row.parentId));
    if (!sample) return false;
    if (await canReadSalesmansOwnEvidence(sample.salesmanId, ["sales.samples", "sales.leads"])) {
      return true;
    }
    return customerInScope(sample.customerId);
  }
  if (row.parentType === "mbos_task") {
    const [task] = await db
      .select({ userId: mbosTasks.assignedToUserId })
      .from(mbosTasks)
      .where(eq(mbosTasks.id, row.parentId));
    if (!task) return false;
    return canReadSalesmansOwnEvidence(task.userId, ["sales.tasks"]);
  }

  const customerId = await customerBehind(row.parentType, row.parentId);
  if (!customerId) return false;

  // Drizzle, not raw SQL, and no cast. This was a hand-written query handing
  // snake_case columns to a function that reads camelCase ones, with `as never`
  // silencing the compiler: `kind` was absent and `ownerId` was undefined, so
  // assignedUserId() answered null and EVERY read was refused. It failed shut,
  // which is the safe direction and the reason nobody noticed — no screen had
  // ever displayed an attachment to notice with.
  const [customer] = await db
    .select({
      kind: customers.kind,
      ownerId: customers.ownerId,
      salesAmId: customers.salesAmId,
    })
    .from(customers)
    .where(eq(customers.id, customerId));
  if (!customer) return false;

  try {
    await assertCustomerInScope(customer);
    return true;
  } catch {
    /* A FIELD COLLECTION OR A FIELD COMPLAINT IS ALSO THE SALESMAN'S EVIDENCE.
       The customer's scope answers for the CRM; a sales manager is scoped by
       the salesman, not the book, and the Payments and Field reports screens
       show these photographs to exactly that person. Asked only after the
       customer's scope has said no, so it can widen and never narrow. */
    if (row.parentType === "payment_receipt") {
      const [receipt] = await db
        .select({ by: paymentReceipts.reportedById })
        .from(paymentReceipts)
        .where(eq(paymentReceipts.id, row.parentId));
      if (receipt?.by && (await canReadSalesmansOwnEvidence(receipt.by, ["sales.payments"]))) {
        return true;
      }
    }
    if (
      row.parentType === "mbos_lead" &&
      row.uploadedById &&
      (await canReadSalesmansOwnEvidence(row.uploadedById, ["sales.leads"]))
    ) {
      return true;
    }
    if (row.parentType === "complaint") {
      const [complaint] = await db
        .select({ by: complaints.loggedByUserId })
        .from(complaints)
        .where(eq(complaints.id, row.parentId));
      if (complaint?.by && (await canReadSalesmansOwnEvidence(complaint.by, ["sales.field-reports"]))) {
        return true;
      }
    }
    /* A complaint is also the ERP's "customer request". Whoever may open the
       ERP's complaints screen decides complaints and may open their
       photographs and credit notes, whether or not that customer is in a CRM
       book of theirs — the rule the request's files were read under before
       they became the complaint's (0184). */
    if (row.parentType === "complaint") {
      const ctx = await resolveScope();
      const { canReadErpAttachment } = await import("@/lib/erp/attachments");
      return canReadErpAttachment(ctx.user.id, "complaint", row.parentId);
    }
    return false;
  }
}

/**
 * One document, and whether this person is among the people it was published
 * to. The role list is checked here rather than only in the pull, because a
 * file the payload declines to mention is still a file a URL can ask for.
 */
async function canReadDocument(documentId: string): Promise<boolean> {
  const [doc] = await db
    .select({
      active: mbosDocuments.active,
      customerId: mbosDocuments.customerId,
      visibleToRoles: mbosDocuments.visibleToRoles,
      visibleToUserIds: mbosDocuments.visibleToUserIds,
    })
    .from(mbosDocuments)
    .where(eq(mbosDocuments.id, documentId));
  if (!doc) return false;

  const ctx = await resolveScope();
  /* WHOEVER PUBLISHES THE LIBRARY MAY OPEN ANY OF IT, withdrawn included. The
   * Documents screen links every row to its file, and the rules below are
   * about who it was published TO — so a manager who tagged three salesmen,
   * or withdrew a price list, was refused the file on his own screen. */
  const { canOpenModule } = await import("@/lib/access");
  if (await canOpenModule(ctx.user.id, "sales.documents")) return true;

  if (!doc.active) return false;
  if (doc.visibleToRoles?.length && !doc.visibleToRoles.includes(ctx.user.role)) {
    return false;
  }
  if (doc.visibleToUserIds?.length && !doc.visibleToUserIds.includes(ctx.user.id)) {
    return false;
  }
  if (!doc.customerId) return true;

  const [customer] = await db
    .select({
      kind: customers.kind,
      ownerId: customers.ownerId,
      salesAmId: customers.salesAmId,
    })
    .from(customers)
    .where(eq(customers.id, doc.customerId));
  if (!customer) return false;
  try {
    await assertCustomerInScope(customer);
    return true;
  } catch {
    return false;
  }
}

/**
 * Who may open an attendance selfie.
 *
 * Three answers, in this order, because they are three different people:
 *
 *   The salesman in the photograph. Always — it is a photograph of him,
 *   attached to his own attendance, and the handset shows it back to him.
 *
 *   Whoever can see his attendance. That is the Sales Dashboard's own
 *   narrowing and not a second opinion about it: `managerScope` gives a
 *   regional manager their own salesmen and a national one everybody, which is
 *   exactly the list `attendanceForDay` draws the screen from. Two definitions
 *   of who may look at a person's day would drift, and the generous one always
 *   wins in the end.
 *
 *   Nobody else. Not "anybody holding the field app" — a salesman must not be
 *   able to fetch a colleague's photograph by guessing at an id, and these ids
 *   travel in payloads.
 *
 * A missing attendance row answers no rather than throwing: an unbound selfie
 * is already handled above, so a bound one naming a row that does not exist is
 * a bug and refusing is the safe direction.
 */
async function canReadAttendanceSelfie(attendanceId: string): Promise<boolean> {
  const [day] = await db
    .select({ userId: mbosAttendanceDays.userId })
    .from(mbosAttendanceDays)
    .where(eq(mbosAttendanceDays.id, attendanceId));
  if (!day) return false;

  const ctx = await resolveScope();
  if (day.userId === ctx.user.id) return true;

  /*
   * THE `sales` GRANT IS ASKED FIRST, and it is what makes the third answer
   * above true rather than merely intended.
   *
   * `managerScope` narrows a manager to their own salesmen — but it answers
   * `salesmanIds: null`, meaning "national, sees everybody", for anybody with
   * no `region` row in `mbos_user_territories`, and a plain field salesman has
   * none. Three separate returns in that function do it: no session, no rows,
   * no usable region key. So reading it straight through gave every salesman
   * the national answer, and one could open a colleague's check-in photograph
   * by id — exactly what the comment above this function has always said must
   * not happen. It failed OPEN, which is the dangerous direction and the
   * reason it survived: nothing looked broken, because everything worked.
   *
   * The narrowing is real for a REGIONAL manager and vacuous for everybody
   * else, so it cannot be the whole check. It has to sit behind the question
   * of whether this person may look at the field's work at all, and the answer
   * to that is the `sales` grant — the same one `src/app/sales/layout.tsx`
   * redirects on. Every OTHER caller of `managerScope` is a list inside
   * `/sales/*`, already behind that layout; this one is reached from
   * `/api/attachments/[id]`, which has no gate but a signed-in session, which
   * is why the check belongs here.
   *
   * `canReadTravelLegPhoto` below is the same rule for the same reason, and
   * these two are the only places in this file that ask.
   */
  /*
   * AND THE MODULE, not only the app. "Whoever can see his attendance" means
   * whoever can open `/sales/attendance`, and that layout asks for
   * `sales.attendance` — so a manager given the Sales Dashboard with Attendance
   * unticked had no screen showing anybody's check-in and could still fetch
   * every photograph by id. `canOpenModule` asks the grant first, so this one
   * call replaces the bare grant check that stood here.
   */
  const { canOpenModule } = await import("../access");
  if (!(await canOpenModule(ctx.user.id, "sales.attendance"))) return false;

  const { managerScope } = await import("./sales-service");
  /* `scopeCovers` rather than reading `salesmanIds === null` here: null is a
     national manager everywhere EXCEPT the CRM Sales Manager seat, whose null
     means "no list of people at all", and an associate is now `[self]`. */
  return scopeCovers(await managerScope(), day.userId);
}

/**
 * Who may open a leg's odometer photographs or its ticket: the man who took
 * them, and whoever can see his claims.
 *
 * The `sales` GRANT is asked first and `managerScope` alone is not enough.
 * `managerScope` answers `salesmanIds: null` — "national, sees everybody" —
 * for anybody with no row in `mbos_manager_territories`, and a plain field
 * salesman has none, so falling straight through to it would let one salesman
 * open another's mileage evidence by id. These ids travel in payloads. The
 * grant is the same one `src/app/sales/layout.tsx` redirects on, which makes
 * this the same question as "may you look at the field's work at all".
 */
async function canReadTravelLegPhoto(legId: string): Promise<boolean> {
  const [leg] = await db
    .select({ userId: mbosTravelLegs.userId })
    .from(mbosTravelLegs)
    .where(eq(mbosTravelLegs.id, legId));
  if (!leg) return false;
  /* The Travel ledger shows a leg's meter photographs, and so does the
     Expenses desk that prices them — either screen is a reason to open one. */
  return canReadSalesmansOwnEvidence(leg.userId, ["sales.travel", "sales.expenses"]);
}

/**
 * An expense claim's bills, photographs and PDFs.
 *
 * They had no rule at all: `mbos_expense` fell through to `customerBehind`,
 * which looks for a customer an expense does not have, and every read was
 * refused — to the salesman who claimed it and to the manager deciding it.
 * The claim is evidence about a person's own spending, never about a
 * customer, so it is read exactly as his mileage evidence is.
 */
async function canReadExpenseAttachment(expenseId: string): Promise<boolean> {
  const [expense] = await db
    .select({ userId: mbosExpenses.userId })
    .from(mbosExpenses)
    .where(eq(mbosExpenses.id, expenseId));
  if (!expense) return false;
  /* Decided on Expenses, questioned on Expense exceptions. */
  return canReadSalesmansOwnEvidence(expense.userId, ["sales.expenses", "sales.exceptions"]);
}

/**
 * Evidence a salesman produced about HIMSELF — his meter, his bills: he may
 * read it, and so may whoever holds the Sales Dashboard with him in scope.
 *
 * The grant is asked FIRST and is not optional: `managerScope` answers
 * "national, sees everybody" for anybody with no region row, which is every
 * plain salesman, so falling straight through to it would let one salesman
 * open another's bills by id.
 */
async function canReadSalesmansOwnEvidence(
  ownerId: string,
  /** The screens that show this evidence — any one of them is a reason to open it. */
  modules: readonly string[],
): Promise<boolean> {
  const ctx = await resolveScope();
  if (ownerId === ctx.user.id) return true;

  /* The MODULE, which asks the grant first. Holding the Sales Dashboard with
     Travel and Expenses both withheld left no screen that shows a meter
     photograph or a bill, and the file was still one id away. */
  const { canOpenModule } = await import("../access");
  const held = await Promise.all(modules.map((k) => canOpenModule(ctx.user.id, k)));
  if (!held.some(Boolean)) return false;

  const { managerScope } = await import("./sales-service");
  /* See `scopeCovers`: a national manager covers everybody, an associate only
     himself, and the CRM Sales Manager seat's null covers nobody. */
  return scopeCovers(await managerScope(), ownerId);
}

/** Whether the signed-in person may see this customer — the scope the
 * customer-parented files below are read under, asked for a field record that
 * names a shop. */
async function customerInScope(customerId: string): Promise<boolean> {
  const [customer] = await db
    .select({
      kind: customers.kind,
      ownerId: customers.ownerId,
      salesAmId: customers.salesAmId,
    })
    .from(customers)
    .where(eq(customers.id, customerId));
  if (!customer) return false;
  try {
    await assertCustomerInScope(customer);
    return true;
  } catch {
    return false;
  }
}

async function customerBehind(
  parentType: string,
  parentId: string,
): Promise<string | null> {
  /*
   * §12 — the agreement's parent IS the customer, so there is nothing to look
   * up. Named explicitly rather than left to the fall-through below: that
   * fall-through goes to `calls`, which is how every attendance selfie came to
   * answer 404 to the salesman in it — an id looked up among calls, found
   * nothing, and the read was refused.
   */
  if (parentType === "distributor_agreement") return parentId;

  /*
   * A LEAD IS THE CUSTOMER ROW, so there is nothing to look up.
   *
   * `mbos_lead` parents a shop photograph taken while raising a lead, and its
   * `parentId` is already a `customers.id` — the whole point of collapsing the
   * two tables into one. Falling through to the switch below would look it up
   * among `calls`, find nothing, and refuse the file to everybody, which is
   * exactly the bug `mbos_attendance` was fixed for, and the same one the
   * branch immediately above names.
   */
  if (parentType === "mbos_lead") return parentId;

  const table =
    parentType === "complaint"
      ? complaints
      : parentType === "follow_up_attempt"
        ? followUpAttempts
        : parentType === "payment_receipt"
          ? paymentReceipts
          : calls;
  const [row] = await db
    .select({ customerId: table.customerId })
    .from(table)
    .where(eq(table.id, parentId));
  if (row) return row.customerId;
  /* A cheque photographed against a third-party payment, which is activity and
     has no receipt row. */
  if (parentType === "payment_receipt") return (await activityById(parentId))?.customerId ?? null;
  return null;
}

/**
 * An abandoned form leaves files belonging to nothing. Swept after the
 * configured window — long enough that a telecaller interrupted mid-call still
 * finds their file when they come back to it.
 */
/**
 * THE ATTENDANCE PHOTOGRAPHS, DELETED ON A CLOCK.
 *
 * The one file in this product with a life of its own. Everything else here is
 * a photograph OF something — a damaged can, a cheque, a shop front — attached
 * to a record that stands without it, and it is kept as long as the record is.
 * A check-in selfie is not that: it is evidence that the person who marked the
 * day is the person who worked it, and that is a question asked within a day or
 * two of the day or never. Held beyond it, it stops being verification and
 * becomes a standing collection of photographs of employees — a different thing
 * to hold, a worse thing to leak, and one nobody asked for.
 *
 * WHAT GOES IS THE IMAGE AND NOTHING ELSE. The attachment row stays, the day
 * keeps its `check_in_selfie_id`, and every `sessions` entry keeps the ids it
 * was written with. That is deliberate: "a photograph was taken at 09:04 and
 * has since been deleted" and "no photograph was ever taken" are different
 * facts about somebody's attendance, and a sweep that nulled the columns would
 * turn the first into the second — retrospectively making an honest day look
 * like a skipped one, on the record a payslip is read against. The same
 * distinction `removeAttachment` keeps, for the same reason.
 *
 * MEASURED FROM WHEN IT ARRIVED, not from when it was taken. A salesman in a
 * district with no signal photographs himself on Monday and syncs on
 * Wednesday; anchored to the check-in, that file would be swept within hours of
 * landing and the manager would never once have been able to open it. The
 * window is a promise about how long somebody has to LOOK, so it runs from the
 * first moment there was anything to look at.
 *
 * Hourly rather than nightly, so "72 hours" means about seventy-three and not
 * up to ninety-six. The number is on a screen; a nightly sweep would make it
 * wrong by a day for everybody who checked in during the morning.
 */
export async function sweepAttendanceSelfies(): Promise<{ swept: number }> {
  const config = await getConfig();
  const cutoff = new Date(
    Date.now() - config["mbos.attendance.selfieRetentionHours"] * 60 * 60 * 1000,
  );

  const expired = await db
    .select({ id: attachments.id, storedRef: attachments.storedRef })
    .from(attachments)
    .where(
      and(
        eq(attachments.parentType, "mbos_attendance"),
        eq(attachments.status, "available"),
        lt(attachments.uploadedAt, cutoff),
      ),
    );

  for (const row of expired) {
    /* The bytes first, the row second. The other order leaves a row saying
       "removed" over a file still sitting in storage, which is the one state
       nothing later would ever go back and tidy. */
    if (row.storedRef) await fileStorage.remove(row.storedRef).catch(() => {});
    await db
      .update(attachments)
      .set({ status: "removed", removedAt: new Date(), purgedAt: new Date(), updatedAt: new Date() })
      .where(eq(attachments.id, row.id));
  }

  return { swept: expired.length };
}

export async function sweepOrphans(): Promise<{ swept: number }> {
  const config = await getConfig();
  const cutoff = new Date(
    Date.now() - config["attachments.orphanCleanupHours"] * 60 * 60 * 1000,
  );

  /* A file a PERSON removed is held for the recycle bin; one that never had
     a record, or whose hold has run out, goes. Purged rows are not asked again. */
  const holdCutoff = new Date(Date.now() - config["attachments.removedRetentionDays"] * 86_400_000);
  const orphans = await db
    .select()
    .from(attachments)
    .where(
      and(
        isNull(attachments.parentId),
        isNull(attachments.purgedAt),
        lt(attachments.uploadedAt, cutoff),
        or(isNull(attachments.removedParentId), lt(attachments.removedAt, holdCutoff)),
      ),
    );

  for (const row of orphans) {
    // The bytes go here: nothing points at them any more, and a removed
    // file's hold has run out.
    if (row.storedRef) await fileStorage.remove(row.storedRef).catch(() => {});
    await db
      .update(attachments)
      .set({ status: "removed", removedAt: row.removedAt ?? new Date(), purgedAt: new Date(), updatedAt: new Date() })
      .where(eq(attachments.id, row.id));
  }

  return { swept: orphans.length };
}

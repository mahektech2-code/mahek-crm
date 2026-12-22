"use server";

import { z } from "zod";
import { db } from "@/db";
import { bills, customers } from "@/db/schema";
import { canOpen } from "@/lib/access";
import { NotPermittedError, requireCapability } from "@/lib/access-control";
import { randomUUID } from "node:crypto";
import { auditLog } from "@/db/schema";
import { recomputeBillStatuses, recomputeFollowUpState, recomputeOutstanding } from "@/lib/recompute";
import { err as fail, fromThrown, ok, type Result as ActionResult } from "@/lib/result";
import { today } from "@/lib/recompute";

const newId = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

/* ---------------------------------------------------------------------------
 * CSV import — how real Mahek data gets in.
 *
 * Rows are validated one at a time and reported per row, so a single bad
 * telephone number never silently drops a customer or aborts the whole file.
 * ------------------------------------------------------------------------- */

export type ImportIssue = { row: number; name: string; problem: string };
export type ImportSummary = {
  created: number;
  updated: number;
  skipped: ImportIssue[];
  /**
   * What the file asked for and the import deliberately did not do — said in
   * words on the result, because a column silently ignored reads afterwards as
   * an import that did not work.
   */
  notes: string[];
};

/*
 * WHO MAY RUN AN IMPORT, asked on the server for both files.
 *
 * It was `isManager`, the widest level held anywhere — so a manager of the
 * Reports app or of HRMS, with no business in the calling book at all, could
 * post a CSV that created and rewrote customers. It is `sheet.import` now, the
 * capability every other import door in MahekOne asks for, AND the CRM grant,
 * because this is the CRM's import screen: a capability is a union over hats,
 * and holding it on the ledger desk is not a reason to be writing the calling
 * book from a door the CRM layout would never have shown you.
 */
async function requireImporter() {
  const ctx = await requireCapability("sheet.import");
  if (!(await canOpen(ctx.user.id, "crm"))) throw new NotPermittedError("sheet.import");
  return ctx.user;
}

/*
 * A BLANK CELL IS "NOT STATED", never a value. A missing column and an empty
 * cell both arrive as `undefined`, so a re-import keeps what is stored. Left
 * as text, an empty credit term read as 0 days and an empty GSTIN erased one.
 * A cell that IS filled and cannot be read skips the row rather than being
 * replaced with a default nobody typed.
 */
const stated = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (typeof v === "string" && !v.trim() ? undefined : v), schema.optional());

const customerRow = z.object({
  name: stated(z.string().trim().min(2, "the name is too short")),
  contactPerson: stated(z.string().trim()),
  phone: z
    .string("the phone number is missing")
    .trim()
    .transform((v) => v.replace(/\D/g, "").slice(-10))
    .refine((v) => /^[6-9]\d{9}$/.test(v), "not a valid 10-digit mobile number"),
  city: stated(z.string().trim()),
  gstin: stated(z.string().trim()),
  creditTermDays: stated(
    z
      .string()
      .trim()
      .regex(/^\d{1,3}$/, "the credit term must be a whole number of days")
      .transform(Number)
      .refine((v) => v <= 180, "the credit term cannot be more than 180 days"),
  ),
  route: stated(z.string().trim()),
  ownerName: stated(z.string().trim()),
});

/*
 * A THROW HERE IS A DEAD BUTTON.
 *
 * These two ran their whole body outside a try, so anything the database
 * objected to on row four hundred left the screen with a rejected promise
 * rather than a Result — no message about what went wrong, and an Import
 * button stuck on "Importing…" until somebody reloaded the page. Every other
 * action in MahekOne answers with a Result whatever happens, and these two
 * now do the same. What is already written stays written: the import reports
 * per row and is re-runnable, so a failure part way is recoverable by running
 * it again rather than by unwinding it.
 */
export async function importCustomers(
  rows: Array<Record<string, string>>,
  defaultOwnerId: string,
): Promise<ActionResult<ImportSummary>> {
  try {
    return await importCustomersInner(rows, defaultOwnerId);
  } catch (e) {
    return fromThrown(e);
  }
}

async function importCustomersInner(
  rows: Array<Record<string, string>>,
  defaultOwnerId: string,
): Promise<ActionResult<ImportSummary>> {
  const user = await requireImporter();
  if (!rows.length) return fail("That file had no rows.");

  /* A CSV names an owner as text — the one place a name has to become a
     person. Through the directory, so an old spelling or an HRMS name still
     finds them and a name two people share finds nobody. */
  const { personDirectory } = await import("@/lib/services/person-identity-service");
  const dir = await personDirectory();

  const existing = await db.query.customers.findMany({
    columns: {
      id: true,
      phone: true,
      ownerId: true,
      name: true,
      contactPerson: true,
      city: true,
      gstin: true,
      creditTermDays: true,
      route: true,
    },
  });
  const byPhone = new Map(existing.map((c) => [c.phone, c]));

  const summary: ImportSummary = { created: 0, updated: 0, skipped: [], notes: [] };
  /* Existing customers whose row named a different owner — kept, and counted. */
  let ownerKept = 0;
  /* Rows that matched a customer and said nothing new. */
  let untouched = 0;

  for (const [i, raw] of rows.entries()) {
    const parsed = customerRow.safeParse(raw);
    if (!parsed.success) {
      summary.skipped.push({
        row: i + 2, // +1 for the header, +1 for 1-based counting
        name: raw.name ?? "(no name)",
        problem: parsed.error.issues[0].message,
      });
      continue;
    }

    const d = parsed.data;
    const namedOwner = d.ownerName ? dir.accountByName(d.ownerName) : null;

    /* Only what the row states. An absent key is never written. */
    const given = Object.fromEntries(
      Object.entries({
        name: d.name,
        contactPerson: d.contactPerson,
        city: d.city,
        gstin: d.gstin,
        creditTermDays: d.creditTermDays,
        route: d.route,
      }).filter(([, v]) => v !== undefined),
    ) as Partial<typeof customers.$inferInsert>;

    // Phone is the natural key — re-importing the same sheet updates, not duplicates.
    const found = byPhone.get(d.phone);
    if (found) {
      /*
       * AN IMPORT NEVER MOVES AN EXISTING CUSTOMER'S BOOK.
       *
       * Whose book an account sits in decides who is credited for its orders,
       * whose target it counts towards and whose Call Log it lands on — which is
       * why reassignment is `customer.reassign`, accounts' and admin's, with a
       * reason, a history row and both people told. A re-imported sheet carrying
       * a different owner column was a way to do all of that silently, by
       * anybody who could import, with no record of who decided it. So the owner
       * is written on CREATE only; a row that asks to move an existing account
       * is applied everywhere else and counted, and the result says so.
       */
      if (d.ownerName && (namedOwner ?? defaultOwnerId) !== found.ownerId) ownerKept += 1;
      const changed = Object.fromEntries(
        Object.entries(given).filter(([k, v]) => v !== found[k as keyof typeof found]),
      ) as Partial<typeof customers.$inferInsert>;
      if (!Object.keys(changed).length) {
        untouched += 1;
        continue;
      }
      /* A term the file changed is one somebody stated, which is what stops the
         party sheet filling it again. `updatedAt` is what sends it to a phone. */
      if (changed.creditTermDays !== undefined) changed.creditDays = changed.creditTermDays;
      await db
        .update(customers)
        .set({ ...changed, updatedAt: new Date(), updatedById: user.id })
        .where(eqId(found.id));
      Object.assign(found, changed);
      summary.updated += 1;
    } else {
      const missing = [
        !d.name && "a name",
        !d.contactPerson && "a contact person",
        !d.city && "a city",
      ].filter(Boolean);
      if (missing.length) {
        summary.skipped.push({
          row: i + 2,
          name: d.name ?? "(no name)",
          problem: `a new customer needs ${missing.join(", ")}`,
        });
        continue;
      }
      const values = {
        ...given,
        name: d.name!,
        contactPerson: d.contactPerson!,
        phone: d.phone,
        city: d.city!,
        ownerId: namedOwner ?? defaultOwnerId,
        ...(d.creditTermDays !== undefined ? { creditDays: d.creditTermDays } : {}),
      };
      const id = newId("cus");
      await db
        .insert(customers)
        .values({ ...values, id, status: "active", cycleIsDefault: true, customerSince: await today() });
      byPhone.set(d.phone, {
        id,
        phone: d.phone,
        ownerId: values.ownerId,
        name: values.name,
        contactPerson: values.contactPerson,
        city: values.city,
        gstin: d.gstin ?? null,
        creditTermDays: d.creditTermDays ?? 30,
        route: d.route ?? null,
      });
      summary.created += 1;
    }
  }

  if (untouched) {
    summary.notes.push(
      `${untouched} row${untouched === 1 ? "" : "s"} matched a customer and changed nothing. A blank cell keeps what is already stored.`,
    );
  }
  if (rows.some((r) => (r.cycleDays ?? "").trim())) {
    summary.notes.push("The buying cycle column was ignored. The buying cycle is measured from orders and cannot be imported.");
  }

  if (ownerKept) {
    summary.notes.push(
      `${ownerKept} existing customer${ownerKept === 1 ? "" : "s"} named a different owner in the file and ${ownerKept === 1 ? "was" : "were"} left in the book ${ownerKept === 1 ? "it was" : "they were"} in. An import does not reassign accounts — change the account manager from the customer list, where the move is recorded and both people are told.`,
    );
  }

  await db.insert(auditLog).values({
    id: newId("aud"),
    actorId: user.id,
    action: "import.customers",
    entityType: "customer",
    afterState: summary as never,
  });

  return ok(
    summary,
    `${summary.created} created, ${summary.updated} updated` +
      (summary.skipped.length ? `, ${summary.skipped.length} skipped` : ""),
  );
}

const billRow = z.object({
  billNo: z.string().trim().min(1),
  phone: z
    .string()
    .trim()
    .transform((v) => v.replace(/\D/g, "").slice(-10)),
  billDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD"),
  dueDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "due date must be YYYY-MM-DD"),
  amount: z.coerce.number().positive("amount must be a positive number"),
  paid: z.coerce.number().min(0).catch(0),
});

export async function importBills(
  rows: Array<Record<string, string>>,
): Promise<ActionResult<ImportSummary>> {
  try {
    return await importBillsInner(rows);
  } catch (e) {
    return fromThrown(e);
  }
}

async function importBillsInner(
  rows: Array<Record<string, string>>,
): Promise<ActionResult<ImportSummary>> {
  const user = await requireImporter();
  if (!rows.length) return fail("That file had no rows.");

  const existingCustomers = await db.query.customers.findMany({
    columns: { id: true, phone: true, thirdParty: true },
  });
  const byPhone = new Map(existingCustomers.map((c) => [c.phone, c.id]));
  const thirdParty = new Set(existingCustomers.filter((c) => c.thirdParty).map((c) => c.id));

  const existingBills = await db.query.bills.findMany({
    columns: { id: true, billNo: true, customerId: true },
  });
  const byNo = new Map(existingBills.map((b) => [b.billNo, b.id]));
  /* Whose a bill was before this file, so a bill the file moves to another
     customer is taken off the old one's outstanding too, not left there until
     the nightly job. */
  const ownerOf = new Map(existingBills.map((b) => [b.id, b.customerId]));

  const summary: ImportSummary = { created: 0, updated: 0, skipped: [], notes: [] };
  const touched = new Set<string>();
  /* Rows that carried a paid figure, which the import does not write. */
  let paidIgnored = 0;

  for (const [i, raw] of rows.entries()) {
    const parsed = billRow.safeParse(raw);
    if (!parsed.success) {
      summary.skipped.push({
        row: i + 2,
        name: raw.billNo ?? "(no bill number)",
        problem: parsed.error.issues[0].message,
      });
      continue;
    }

    const d = parsed.data;
    const customerId = byPhone.get(d.phone);
    if (!customerId) {
      summary.skipped.push({
        row: i + 2,
        name: d.billNo,
        problem: `no customer with telephone ${d.phone} - import customers first`,
      });
      continue;
    }

    /*
     * A FILE NEVER WRITES MONEY — the rule the order-sheet projection already
     * keeps, applied to its CSV cousin.
     *
     * This wrote the file's `paid` column straight into `bills.paidAmount`, so
     * a spreadsheet cell reduced outstanding, aged the debt and took customers
     * off the collections list with no person behind any of it. `paidAmount`
     * is rebuilt from CONFIRMED receipts and nothing else; whether money
     * arrived is the ledger desk's to record. So a new bill lands owed in full
     * — a bill nobody has spoken for is owed from its due date, Mahek's rule
     * since October 2026 — and an existing bill keeps the position and paid
     * figure it already has, so a re-import never undoes a recorded payment.
     * A paid figure in the file is counted and said, not quietly dropped.
     */
    // Rupees in the sheet, paise in the database.
    const values = {
      customerId,
      billDate: d.billDate,
      dueDate: d.dueDate,
      amount: Math.round(d.amount * 100),
    };
    if (d.paid > 0) paidIgnored += 1;

    const found = byNo.get(d.billNo);
    if (found) {
      await db.update(bills).set(values).where(eqBillId(found));
      const before = ownerOf.get(found);
      if (before && before !== customerId) touched.add(before);
      ownerOf.set(found, customerId);
      summary.updated += 1;
    } else if (thirdParty.has(customerId)) {
      /* No new bill to a third-party shop: its distributor is billed. Bills it
         already has are updated above, so they can still be collected. */
      summary.skipped.push({ row: i + 2, name: d.billNo, problem: "a third-party shop is billed by its distributor - no new bill raised" });
      continue;
    } else {
      const id = newId("bil");
      await db
        .insert(bills)
        .values({ ...values, id, billNo: d.billNo, paymentPosition: "stated" });
      byNo.set(d.billNo, id);
      summary.created += 1;
    }
    touched.add(customerId);
  }

  // An amount the file changed can move a bill between open and paid, so the
  // statuses are rebuilt before the balances that read them — the order every
  // other money path keeps.
  if (touched.size) await recomputeBillStatuses();
  for (const customerId of touched) {
    await recomputeOutstanding(customerId);
    await recomputeFollowUpState(customerId);
  }

  if (paidIgnored) {
    summary.notes.push(
      `${paidIgnored} row${paidIgnored === 1 ? "" : "s"} carried a paid amount, which was not recorded. A file cannot say money arrived — record or confirm the payment in Accounts, and the bill's balance follows from that.`,
    );
  }

  await db.insert(auditLog).values({
    id: newId("aud"),
    actorId: user.id,
    action: "import.bills",
    entityType: "bill",
    afterState: summary as never,
  });

  return ok(
    summary,
    `${summary.created} created, ${summary.updated} updated` +
      (summary.skipped.length ? `, ${summary.skipped.length} skipped` : ""),
  );
}

/* Tiny helpers so the drizzle `eq` import stays out of the action signatures. */
import { eq } from "drizzle-orm";
function eqId(id: string) {
  return eq(customers.id, id);
}
function eqBillId(id: string) {
  return eq(bills.id, id);
}

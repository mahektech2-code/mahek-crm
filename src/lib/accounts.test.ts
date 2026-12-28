/**
 * The Accounts app, end to end.
 *
 * Every screen in the app is one of these functions with a table around it, so
 * what these prove is the thing a screenshot cannot: that a decision moves the
 * figures it claims to move, and that the ones it must NOT move stay still.
 *
 *   npm run test:accounts
 *
 * They need mahekone_test, which `npm run test:db` creates from the committed
 * migrations. Never point them at a database anybody is using — the harness
 * truncates everything between tests.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  auditLog,
  bills,
  complaints,
  customers,
  appAccess,
  notifications,
  orders,
  paymentReceipts,
  payments,
  sheetSyncRuns,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { correctReceiptAction } from "@/lib/actions/payments";
import { NotPermittedError } from "@/lib/access-control";
import { invalidateConfig, seedConfig, updateSetting } from "@/lib/config/store";
import { addDays } from "@/lib/business-date";
import { today, recomputeOutstanding } from "@/lib/recompute";

import { accountsHome, bucketise } from "@/lib/services/accounts-home-service";
import { accountsAudit } from "@/lib/services/accounts-audit-service";
import { queueUrgency } from "@/lib/services/accounts-queue-service";
import { launcherApps } from "@/lib/access";
import {
  issueCreditNote,
  pendingCreditNoteCount,
  pendingCreditNotes,
  refuseCreditNote,
} from "@/lib/services/credit-note-service";
import {
  applyOnAccount,
  onAccountLedger,
  onAccountHolders,
} from "@/lib/services/on-account-service";
import { importState } from "@/lib/services/bill-import-service";
import {
  approveOrder,
  declineOrder,
  pendingOrderCount,
  pendingOrders,
} from "@/lib/services/order-approval-service";
import {
  confirmReceipt,
  correctReceipt,
  amendConfirmedReceipt,
  holdReceipt,
  myReportedReceipts,
  customerLedger,
  openBillsFor,
  paymentSearch,
  pendingReceipts,
  recordReceipt,
  rejectReceipt,
} from "@/lib/services/receipt-service";
import { listBills } from "@/lib/services/payment-service";
import { testPhone } from "@/lib/test-phone";

/* ------------------------------------------------------------------ harness */

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let TODAY: string;
let manager: typeof users.$inferSelect;
let priya: typeof users.$inferSelect;
let deepa: typeof users.$inferSelect;

async function makeUser(name: string, role: "associate" | "manager", app: "crm" | "accounts" = "crm") {
  const [row] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase()}@test.local`,
      phone: testPhone(),
      passwordHash: "x",
      role,
      initials: name.slice(0, 2).toUpperCase(),
    })
    .returning();
  /*
   * THE APP GRANT, because a level on its own is not one.
   *
   * A capability hangs on (app, level) now, so `role: "manager"` with no
   * `app_access` row is a manager of nothing — which is right, and is what
   * production looks like too: an app's layout refuses anybody without a
   * grant, so a person who can reach a screen always has one. A fixture
   * without it was testing somebody who cannot sign in.
   *
   * The CRM by default, because that is the book these tests work. The
   * ledger desk asks for `accounts` instead and holds NOTHING else — Deepa
   * is granted `apps: ["accounts"]` in the seed on purpose: "the person
   * deciding whether a customer may take more credit is not the person
   * chasing them for the next order".
   */
  await db.insert(appAccess).values({
    id: id("aca"),
    userId: row.id,
    app,
    role,
  });

  return row;
}

/**
 * The ledger desk, which is an APP GRANT and not a role any more.
 *
 * `role: "manager"` alone is a manager of nothing — the capabilities that make
 * somebody accounts (approving an order, confirming a payment, issuing a
 * credit note) hang on holding the Accounts app at manager level. A test that
 * set only the level would be testing a person who cannot do the job.
 */
async function makeAccountsUser(name: string) {
  return makeUser(name, "manager", "accounts");
}

async function makeCustomer(over: Partial<typeof customers.$inferInsert> = {}) {
  const [row] = await db
    .insert(customers)
    .values({
      id: id("cus"),
      name: over.name ?? `Customer ${randomUUID().slice(0, 6)}`,
      contactPerson: "Contact Person",
      phone: testPhone(),
      city: "Mumbai",
      ownerId: priya.id,
      salesAmId: priya.id,
      customerSince: addDays(TODAY, -400),
      ...over,
    })
    .returning();
  return row;
}

async function makeBill(
  customerId: string,
  amount: number,
  over: Partial<typeof bills.$inferInsert> = {},
) {
  const [row] = await db
    .insert(bills)
    .values({
      id: id("bil"),
      customerId,
      billNo: over.billNo ?? `MMI/26-27/${Math.floor(Math.random() * 899999) + 100000}`,
      billDate: over.billDate ?? addDays(TODAY, -40),
      dueDate: over.dueDate ?? addDays(TODAY, -10),
      amount,
      ...over,
    })
    .returning();
  await recomputeOutstanding(customerId);
  return row;
}

async function makeComplaintWithCn(
  customerId: string,
  over: Partial<typeof complaints.$inferInsert> = {},
) {
  const [row] = await db
    .insert(complaints)
    .values({
      id: id("cmp"),
      customerId,
      category: "packaging_damage",
      description: "Two drums arrived with the seals broken.",
      loggedByUserId: priya.id,
      slaDueAt: new Date(Date.now() + 86_400_000),
      requestCn: true,
      ...over,
    })
    .returning();
  return row;
}

before(async () => {
  assert.match(
    process.env.DATABASE_URL ?? "",
    /mahekone_test/,
    "Integration tests must run against mahekone_test. Run `npm run test:db` first.",
  );
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table
      audit_log, job_runs, notifications, complaint_status_history, complaints,
      attachments, follow_up_attempts, follow_up_states, payments, bills,
      orders, calls, app_access, sessions, customers, users, app_settings,
      sheet_sync_runs
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();

  manager = await makeUser("Vikram", "manager");
  priya = await makeUser("Priya", "associate");
  deepa = await makeAccountsUser("Deepa");

  setTestUser(deepa);
  TODAY = await today();
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

/* =========================================================== order approvals */

describe("Order approvals", () => {
  async function pendingOrder(customerId: string, amount = 5_000_00) {
    const [row] = await db
      .insert(orders)
      .values({
        id: id("ord"),
        customerId,
        userId: priya.id,
        orderedAt: new Date(Date.now() - 30 * 3600_000),
        // Waiting is measured from when it was logged, not the date it is for.
        createdAt: new Date(Date.now() - 30 * 3600_000),
        totalAmount: amount,
        status: "pending_approval",
      })
      .returning();
    return row;
  }

  test("waiting starts when the order was logged, not the date it is for", async () => {
    const customer = await makeCustomer();
    await db.insert(orders).values({
      id: id("ord"),
      customerId: customer.id,
      userId: priya.id,
      // Logged now for an order taken three days ago.
      orderedAt: new Date(Date.now() - 72 * 3600_000),
      totalAmount: 1_000_00,
      status: "pending_approval",
    });
    const [row] = await pendingOrders();
    assert.equal(row.waitingHours, 0);
    assert.equal((await queueUrgency()).oldestOrderHours, 0);
  });

  test("the overdue count counts only bills somebody has spoken for", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 5_000_00, { dueDate: addDays(TODAY, -20) });
    await makeBill(customer.id, 7_000_00, { dueDate: addDays(TODAY, -20), paymentPosition: "unstated" });
    await pendingOrder(customer.id, 1_000_00);
    const [row] = await pendingOrders();
    assert.equal(row.overdueBills, 1);
  });

  test("the queue carries the credit picture accounts decide on", async () => {
    const customer = await makeCustomer({ name: "Shree Paints", slowPayer: true });
    await makeBill(customer.id, 24_000_00, { dueDate: addDays(TODAY, -20) });
    await pendingOrder(customer.id, 18_600_00);

    const rows = await pendingOrders();
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.customerName, "Shree Paints");
    assert.equal(row.totalAmount, 18_600_00);
    // The three signals the drawer's risk panel is built from, all live.
    assert.equal(row.outstanding, 24_000_00);
    assert.equal(row.overdueBills, 1);
    assert.equal(row.slowPayer, true);
    assert.ok(row.waitingHours >= 29, `waited ${row.waitingHours}h`);
    assert.equal(await pendingOrderCount(), 1);
  });

  test("two people approving one order at once decide it once", async () => {
    const customer = await makeCustomer();
    const order = await pendingOrder(customer.id);

    /*
     * The race made to happen rather than hoped for: somebody else holds the
     * order's row while three decisions read it as pending and queue behind
     * the lock. Only the guard on the write can stop the second and third.
     */
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select id from orders where id = ${order.id} for update`);
      locked();
      await held;
    });
    await isLocked;
    const deciding = Promise.all([approveOrder(order.id), approveOrder(order.id), declineOrder(order.id, "Over the limit")]);
    await new Promise((r) => setTimeout(r, 500));
    release();
    await holder;
    const results = await deciding;

    assert.equal(results.filter((r) => r.ok).length, 1, "exactly one decision stands");
    const decisions = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityId, order.id), inArray(auditLog.action, ["order.approve", "order.decline"])));
    assert.equal(decisions.length, 1);
    const [row] = await db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(row.status, decisions[0].action === "order.approve" ? "confirmed" : "declined", "and it is the one on the order");
  });

  test("approving moves it out of the queue and writes an audit row", async () => {
    const customer = await makeCustomer();
    const order = await pendingOrder(customer.id);

    const result = await approveOrder(order.id);
    assert.equal(result.ok, true, result.ok ? "" : result.error);

    const [after_] = await db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(after_.status, "confirmed");
    assert.equal(after_.approvedById, deepa.id);
    assert.equal(await pendingOrderCount(), 0);

    const log = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "order.approve"));
    assert.equal(log.length, 1);
    assert.equal(log[0].actorId, deepa.id);
  });

  test("declining demands a reason, and the reason reaches the row", async () => {
    const customer = await makeCustomer();
    const order = await pendingOrder(customer.id);

    const blank = await declineOrder(order.id, "   ");
    assert.equal(blank.ok, false);
    assert.equal(blank.ok === false && blank.code, "validation");

    const done = await declineOrder(order.id, "Outstanding is over their limit.");
    assert.equal(done.ok, true);

    const [row] = await db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(row.status, "declined");
    assert.equal(row.declineReason, "Outstanding is over their limit.");
  });

  test("a second decision is refused rather than overwriting the first", async () => {
    const customer = await makeCustomer();
    const order = await pendingOrder(customer.id);
    await approveOrder(order.id);

    const again = await declineOrder(order.id, "changed my mind");
    assert.equal(again.ok, false);
    assert.equal(again.ok === false && again.code, "conflict");
  });

  test("a decline reaches the person who took the order, carrying the reason", async () => {
    const customer = await makeCustomer({ name: "Shree Paints" });
    const order = await pendingOrder(customer.id);

    await declineOrder(order.id, "Outstanding is over their limit.");

    const [note] = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, priya.id));
    assert.ok(note, "the telecaller who took the order was told nothing");
    assert.match(note.title, /declined/);
    assert.match(note.title, /Shree Paints/);
    // The reason is the whole point: she has to ring back and say something.
    assert.match(note.body, /Outstanding is over their limit\./);
    assert.equal(note.kind, "warn");
    assert.equal(note.href, `/crm/customers/${customer.id}`);
  });

  test("an approval is told too, and it is not drawn as a warning", async () => {
    const customer = await makeCustomer({ name: "Shree Paints" });
    const order = await pendingOrder(customer.id);

    await approveOrder(order.id);

    const [note] = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, priya.id));
    assert.ok(note, "the telecaller was never told her order went through");
    assert.match(note.title, /approved/);
    assert.notEqual(note.kind, "warn");
  });

  test("accounts deciding their own order tell nobody", async () => {
    const customer = await makeCustomer();
    // Deepa both took it and decides it — the notification would tell her
    // what she had just done, which is the reassignment rule one level down.
    const [order] = await db
      .insert(orders)
      .values({
        id: id("ord"),
        customerId: customer.id,
        userId: deepa.id,
        orderedAt: new Date(),
        totalAmount: 5_000_00,
        status: "pending_approval",
      })
      .returning();

    await declineOrder(order.id, "Over the limit.");

    const notes = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, deepa.id));
    assert.equal(notes.length, 0);
  });

  test("an order the sheet imported has no author, and notifies nobody", async () => {
    const customer = await makeCustomer();
    // `orders.userId` is null on everything the projection writes. The
    // decision still stands; there is simply nobody to tell.
    const [order] = await db
      .insert(orders)
      .values({
        id: id("ord"),
        customerId: customer.id,
        orderedAt: new Date(),
        totalAmount: 5_000_00,
        status: "pending_approval",
      })
      .returning();

    const done = await declineOrder(order.id, "Over the limit.");
    assert.equal(done.ok, true, done.ok ? "" : done.error);
    assert.equal((await db.select().from(notifications)).length, 0);
  });

  test("a telecaller cannot approve, however the screen is reached", async () => {
    const customer = await makeCustomer();
    const order = await pendingOrder(customer.id);
    setTestUser(priya);
    await assert.rejects(() => approveOrder(order.id), NotPermittedError);
    setTestUser(manager);
    // Not a manager either: the person chasing the target must not sign off
    // the orders that hit it.
    await assert.rejects(() => approveOrder(order.id), NotPermittedError);
  });
});

/* ======================================================= payments to confirm */

describe("Payments to confirm", () => {
  test("a telecaller's report moves nothing until accounts find it", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 10_000_00);

    setTestUser(priya);
    const recorded = await recordReceipt({
      customerId: customer.id,
      amount: 4_000_00,
      receivedAt: TODAY,
      mode: "Bank transfer",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });
    assert.equal(recorded.ok, true, recorded.ok ? "" : recorded.error);
    assert.equal(recorded.ok && recorded.data.status, "reported");

    // Nothing moved: not the bill, not outstanding.
    const [b] = await db.select().from(bills).where(eq(bills.id, bill.id));
    assert.equal(b.paidAmount, 0);
    const [c] = await db.select().from(customers).where(eq(customers.id, customer.id));
    assert.equal(c.outstanding, 10_000_00);

    setTestUser(deepa);
    const waiting = await pendingReceipts();
    assert.equal(waiting.length, 1);
    assert.equal(waiting[0].amount, 4_000_00);
    assert.equal(waiting[0].reportedBy, "Priya");
    assert.equal(waiting[0].source, "collections_call");
    assert.equal(waiting[0].lines.length, 1);
    assert.equal(waiting[0].lines[0].billNo, bill.billNo);
  });

  test("confirming settles the bill and clears the account", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 10_000_00);

    setTestUser(priya);
    await recordReceipt({
      customerId: customer.id,
      amount: 10_000_00,
      receivedAt: TODAY,
      mode: "Bank transfer",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });

    setTestUser(deepa);
    const [waiting] = await pendingReceipts();
    const done = await confirmReceipt(waiting.receiptId);
    assert.equal(done.ok, true, done.ok ? "" : done.error);
    assert.equal(done.ok && done.data.cleared, true);

    const [b] = await db.select().from(bills).where(eq(bills.id, bill.id));
    assert.equal(b.paidAmount, 10_000_00);
    assert.equal(b.status, "paid");
    const [c] = await db.select().from(customers).where(eq(customers.id, customer.id));
    assert.equal(c.outstanding, 0);
  });

  test("rejecting keeps the row, leaves the balance owed and stays on the statement", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 10_000_00);

    setTestUser(priya);
    await recordReceipt({
      customerId: customer.id,
      amount: 10_000_00,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });

    setTestUser(deepa);
    const [waiting] = await pendingReceipts();

    const rejected = await rejectReceipt(waiting.receiptId, "No cash was handed over.");
    assert.equal(rejected.ok, true, rejected.ok ? "" : rejected.error);

    // Nothing came off the bill, and nothing is waiting any more.
    assert.equal((await pendingReceipts()).length, 0);
    const [b] = await db.select().from(bills).where(eq(bills.id, bill.id));
    assert.equal(b.paidAmount, 0);
    const [c] = await db.select().from(customers).where(eq(customers.id, customer.id));
    assert.equal(c.outstanding, 10_000_00);

    // And the receipt is still there, with its reason, on the statement.
    const ledger = await customerLedger(customer.id);
    const dead = ledger!.entries.find((e) => e.status === "rejected");
    assert.ok(dead, "a rejected receipt must stay on the statement");
    assert.equal(dead.credit, 0, "it credits nothing");
    assert.match(dead.detail, /No cash was handed over/);
  });

  test("a confirmed receipt cannot be rejected — it is reversed instead", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 10_000_00);

    setTestUser(priya);
    await recordReceipt({
      customerId: customer.id,
      amount: 10_000_00,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });
    setTestUser(deepa);
    const [waiting] = await pendingReceipts();
    assert.ok((await confirmReceipt(waiting.receiptId)).ok);

    const refused = await rejectReceipt(waiting.receiptId, "No cash was handed over.");
    assert.equal(refused.ok, false);
    assert.equal(refused.ok === false && refused.code, "conflict");
    assert.match(refused.ok === false ? refused.error : "", /Reverse it/);

    const [r] = await db.select().from(paymentReceipts).where(eq(paymentReceipts.id, waiting.receiptId));
    assert.equal(r.status, "confirmed", "the statement does not say it never arrived");
    const [b] = await db.select().from(bills).where(eq(bills.id, bill.id));
    assert.equal(b.paidAmount, 10_000_00, "and the money still counts");
  });

  test("two receipts confirmed at once against one bill cannot both settle it", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 10_000_00);

    setTestUser(priya);
    for (let i = 0; i < 2; i++) {
      const r = await recordReceipt({
        customerId: customer.id,
        amount: 10_000_00,
        receivedAt: TODAY,
        mode: "Bank transfer",
        allocation: "auto",
        source: "collections_call",
        idempotencyKey: randomUUID(),
      });
      assert.ok(r.ok);
    }
    setTestUser(deepa);
    const waiting = await pendingReceipts();
    assert.equal(waiting.length, 2);

    const results = await Promise.all(waiting.map((w) => confirmReceipt(w.receiptId)));
    assert.equal(results.filter((r) => r.ok).length, 1, "exactly one confirmation applies");
    const loser = results.find((r) => !r.ok);
    assert.match(loser && !loser.ok ? loser.error : "", /settled since/);

    const [b] = await db.select().from(bills).where(eq(bills.id, bill.id));
    assert.equal(b.paidAmount, 10_000_00, "the bill is paid once, not twice");
  });

  test("the same receipt confirmed twice at once is confirmed once", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00);

    setTestUser(priya);
    await recordReceipt({
      customerId: customer.id,
      amount: 4_000_00,
      receivedAt: TODAY,
      mode: "Bank transfer",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });
    setTestUser(deepa);
    const [waiting] = await pendingReceipts();

    const results = await Promise.all([confirmReceipt(waiting.receiptId), confirmReceipt(waiting.receiptId)]);
    assert.equal(results.filter((r) => r.ok).length, 1);
    const audits = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityId, waiting.receiptId), eq(auditLog.action, "payment.confirm")));
    assert.equal(audits.length, 1, "one decision, one audit row");
  });

  test("a stale allocation is refused rather than silently moved", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 10_000_00);

    setTestUser(priya);
    await recordReceipt({
      customerId: customer.id,
      amount: 10_000_00,
      receivedAt: TODAY,
      mode: "Bank transfer",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });

    // Somebody else settles the same bill in the meantime.
    setTestUser(deepa);
    await db
      .update(bills)
      .set({ paidAmount: 10_000_00 })
      .where(eq(bills.id, bill.id));

    const [waiting] = await pendingReceipts();
    const blocked = await confirmReceipt(waiting.receiptId);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.ok === false && blocked.code, "conflict");
    assert.match(blocked.ok === false ? blocked.error : "", /settled since/);
  });

  test("accounts recording money confirms it as it is written", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00);

    const recorded = await recordReceipt({
      customerId: customer.id,
      amount: 6_000_00,
      receivedAt: TODAY,
      mode: "Bank transfer",
      reference: "UTR904312",
      allocation: "auto",
      source: "accounts",
      idempotencyKey: randomUUID(),
    });
    assert.equal(recorded.ok, true, recorded.ok ? "" : recorded.error);
    assert.equal(recorded.ok && recorded.data.status, "confirmed");
    // It never appears on the confirm queue — that would be a queue of their
    // own keystrokes.
    assert.equal((await pendingReceipts()).length, 0);
  });

  /*
   * A reference is ASKED FOR and not demanded. Accounts confirm money they are
   * already looking at in the statement, so the entry is itself the
   * cross-check; refusing the save turned a receipt somebody could see into one
   * nobody could record. Both halves are pinned here — that it saves by
   * default, and that naming a mode brings the old rule back for it.
   */
  test("accounts can confirm a bank transfer with no reference", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00);

    const recorded = await recordReceipt({
      customerId: customer.id,
      amount: 6_000_00,
      receivedAt: TODAY,
      mode: "Bank transfer",
      allocation: "auto",
      source: "accounts",
      idempotencyKey: randomUUID(),
    });
    assert.equal(recorded.ok, true, recorded.ok ? "" : recorded.error);
    assert.equal(recorded.ok && recorded.data.status, "confirmed");
  });

  test("a mode named in the settings still demands one", async () => {
    await updateSetting("payments.referenceRequiredModes", ["Bank transfer"], deepa.id);
    invalidateConfig();

    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00);

    const refused = await recordReceipt({
      customerId: customer.id,
      amount: 6_000_00,
      receivedAt: TODAY,
      mode: "Bank transfer",
      allocation: "auto",
      source: "accounts",
      idempotencyKey: randomUUID(),
    });
    assert.equal(refused.ok, false);
    assert.match(refused.ok === false ? refused.error : "", /needs its reference/);
  });

  test("a retried save is the same payment, not a second one", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00);
    const key = randomUUID();

    const first = await recordReceipt({
      customerId: customer.id,
      amount: 5_000_00,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "auto",
      source: "accounts",
      idempotencyKey: key,
    });
    const second = await recordReceipt({
      customerId: customer.id,
      amount: 5_000_00,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "auto",
      source: "accounts",
      idempotencyKey: key,
    });
    assert.equal(first.ok && second.ok, true);
    assert.equal(
      first.ok && second.ok && first.data.receiptId,
      second.ok ? second.data.receiptId : "",
    );
    const rows = await db.select().from(paymentReceipts);
    assert.equal(rows.length, 1);
  });
});

/* ============================================================= credit notes */

describe("Editing a payment that has already counted", () => {
  async function accountsEntry(customerId: string, amount: number) {
    setTestUser(deepa);
    const r = await recordReceipt({
      customerId,
      amount,
      receivedAt: TODAY,
      mode: "Bank transfer",
      reference: "UTR-1",
      allocation: "auto",
      source: "accounts",
      idempotencyKey: randomUUID(),
    });
    assert.ok(r.ok, r.ok ? "" : r.error);
    assert.equal(r.data.status, "confirmed", "Accounts' own entry counts at once");
    return r.data.receiptId;
  }

  test("Accounts fix their own mistyped amount: the old entry reversed, the right one counted on the same bill", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 10_000_00);
    const receiptId = await accountsEntry(customer.id, 9_000_00);
    const [b0] = await db.select().from(bills).where(eq(bills.id, bill.id));
    assert.equal(b0.paidAmount, 9_000_00);

    setTestUser(deepa);
    const r = await amendConfirmedReceipt(receiptId, { amount: 900_00 }, "Typed 9,000; the transfer is 900.");
    assert.equal(r.ok, true, r.ok ? "" : r.error);

    const [old] = await db.select().from(paymentReceipts).where(eq(paymentReceipts.id, receiptId));
    assert.equal(old.status, "reversed");
    assert.match(old.rejectReason ?? "", /Corrected: Typed 9,000/);
    const newId = r.ok ? r.data.receiptId : "";
    const [fresh] = await db.select().from(paymentReceipts).where(eq(paymentReceipts.id, newId));
    assert.equal(fresh.status, "confirmed");
    assert.equal(Number(fresh.amount), 900_00);
    assert.equal(fresh.reference, "UTR-1", "what was not changed is carried over");
    const lines = await db.select().from(payments).where(eq(payments.receiptId, newId));
    assert.deepEqual(lines.map((l) => [l.billId, Number(l.amount)]), [[bill.id, 900_00]]);
    const [b1] = await db.select().from(bills).where(eq(bills.id, bill.id));
    assert.equal(b1.paidAmount, 900_00, "the bill counts only the corrected money");
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.entityId, newId), eq(auditLog.action, "payment.amended")));
    assert.ok(audit, "audited, naming the entry it replaced");
    assert.equal((audit.afterState as { replaces: string }).replaces, receiptId);
  });

  test("a larger corrected amount fills the same bill and puts the rest on account", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 5_000_00);
    const receiptId = await accountsEntry(customer.id, 4_000_00);
    setTestUser(deepa);
    const r = await amendConfirmedReceipt(receiptId, { amount: 6_000_00 }, "Customer paid 6,000, not 4,000.");
    assert.ok(r.ok, r.ok ? "" : r.error);
    const lines = await db.select().from(payments).where(eq(payments.receiptId, r.ok ? r.data.receiptId : ""));
    assert.deepEqual(lines.map((l) => [l.billId, Number(l.amount)]).sort(), [[bill.id, 5_000_00], [null, 1_000_00]].sort());
  });

  test("only Accounts; a pending claim is pointed at Correct; nothing changed is a no-op", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00);
    const receiptId = await accountsEntry(customer.id, 2_000_00);

    setTestUser(priya);
    await assert.rejects(amendConfirmedReceipt(receiptId, { amount: 1_00 }, "Not mine to change."));

    setTestUser(deepa);
    const same = await amendConfirmedReceipt(receiptId, { amount: 2_000_00 }, "No change really.");
    assert.ok(same.ok && same.message === "Nothing to change.");

    setTestUser(priya);
    const claim = await recordReceipt({ customerId: customer.id, amount: 1_000_00, receivedAt: TODAY, mode: "Bank transfer", allocation: "auto", source: "collections_call", idempotencyKey: randomUUID() });
    assert.ok(claim.ok);
    setTestUser(deepa);
    const pending = await amendConfirmedReceipt(claim.ok ? claim.data.receiptId : "", { amount: 900_00 }, "Wrong figure here.");
    assert.equal(pending.ok, false);
    assert.match(pending.ok ? "" : pending.error, /Correct/);
  });
});

describe("Correcting a claim before it is decided", () => {
  async function claim(customerId: string, amount: number) {
    setTestUser(priya);
    const r = await recordReceipt({
      customerId,
      amount,
      receivedAt: TODAY,
      mode: "Bank transfer",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });
    assert.ok(r.ok, r.ok ? "" : r.error);
    return r.data.receiptId;
  }
  const linesOf = (receiptId: string) => db.select().from(payments).where(eq(payments.receiptId, receiptId));

  test("accounts fix a mistyped amount: the same bill, nothing counted, the reason kept — and it confirms at the new figure", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 10_000_00);
    const receiptId = await claim(customer.id, 9_000_00);

    setTestUser(deepa);
    const r = await correctReceipt(receiptId, { amount: 900_00, reference: "UTR123" }, "Typed 9,000; the transfer is 900.");
    assert.equal(r.ok, true, r.ok ? "" : r.error);

    const [receipt] = await db.select().from(paymentReceipts).where(eq(paymentReceipts.id, receiptId));
    assert.equal(Number(receipt.amount), 900_00);
    assert.equal(receipt.status, "reported", "still waiting to be decided");
    const lines = await linesOf(receiptId);
    assert.deepEqual(lines.map((l) => [l.billId, Number(l.amount), l.reference]), [[bill.id, 900_00, "UTR123"]]);
    const [b] = await db.select().from(bills).where(eq(bills.id, bill.id));
    assert.equal(b.paidAmount, 0, "a correction counts nothing");

    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.entityId, receiptId), eq(auditLog.action, "payment.corrected")));
    assert.ok(audit, "the correction is in the audit log");
    assert.equal((audit.afterState as { reason: string }).reason, "Typed 9,000; the transfer is 900.");

    const done = await confirmReceipt(receiptId);
    assert.equal(done.ok, true, done.ok ? "" : done.error);
    const [after] = await db.select().from(bills).where(eq(bills.id, bill.id));
    assert.equal(after.paidAmount, 900_00);
  });

  test("whoever recorded it may correct it while it waits; another telecaller may not", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00);
    const receiptId = await claim(customer.id, 4_000_00);

    setTestUser(priya);
    const mine = await correctReceipt(receiptId, { receivedAt: addDays(TODAY, -1) }, "Paid yesterday, not today.");
    assert.equal(mine.ok, true, mine.ok ? "" : mine.error);
    const lines = await linesOf(receiptId);
    assert.ok(lines.every((l) => String(l.paidAt) === addDays(TODAY, -1)), "the lines carry the date too");

    const other = await makeUser("Rakesh Two", "associate");
    setTestUser(other);
    const theirs = await correctReceipt(receiptId, { amount: 1_00 }, "Not mine to change.");
    assert.equal(theirs.ok, false);
  });

  test("once accounts hold it, only accounts correct it", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00);
    const receiptId = await claim(customer.id, 4_000_00);
    setTestUser(deepa);
    assert.ok((await holdReceipt(receiptId, "Looking for it in the statement.")).ok);

    setTestUser(priya);
    assert.equal((await correctReceipt(receiptId, { amount: 3_000_00 }, "Wrong amount.")).ok, false);
    setTestUser(deepa);
    const r = await correctReceipt(receiptId, { amount: 3_000_00 }, "Statement says 3,000.");
    assert.equal(r.ok, true, r.ok ? "" : r.error);
    const [receipt] = await db.select().from(paymentReceipts).where(eq(paymentReceipts.id, receiptId));
    assert.equal(receipt.status, "held", "correcting does not end the hold");
  });

  test("a confirmed receipt is reversed, never corrected; and the reason is required", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00);
    const receiptId = await claim(customer.id, 4_000_00);

    setTestUser(deepa);
    const noReason = await correctReceipt(receiptId, { amount: 3_000_00 }, " ");
    assert.equal(noReason.ok, false);
    assert.ok((await confirmReceipt(receiptId)).ok);
    const late = await correctReceipt(receiptId, { amount: 3_000_00 }, "Too late for this.");
    assert.equal(late.ok, false);
    assert.equal(late.ok ? "" : late.code, "conflict");
  });

  test("the CRM Ledger tab lists only the viewer's own claims still waiting, and Correct from there writes", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00);
    const waiting = await claim(customer.id, 2_000_00);
    const held = await claim(customer.id, 1_000_00);
    setTestUser(deepa);
    assert.ok((await holdReceipt(held, "Looking for it in the statement.")).ok);
    const other = await makeUser("Rakesh Three", "associate");

    const mine = await myReportedReceipts(customer.id, priya.id);
    assert.deepEqual(mine.receipts.map((r) => r.receiptId), [waiting], "held ones are Accounts' now");
    assert.ok(mine.correct.modes.includes("Bank transfer"));
    assert.deepEqual((await myReportedReceipts(customer.id, other.id)).receipts, [], "nobody else's claims");

    setTestUser(priya);
    const r = await correctReceiptAction(waiting, { amount: 2_500_00 }, "Customer sent 2,500.");
    assert.ok(r.ok || /static generation store/.test(r.error), r.ok ? "" : r.error);
    const [receipt] = await db.select().from(paymentReceipts).where(eq(paymentReceipts.id, waiting));
    assert.equal(Number(receipt.amount), 2_500_00);

    setTestUser(other);
    const refused = await correctReceiptAction(waiting, { amount: 1_00 }, "Not mine to change.");
    assert.equal(refused.ok, false);
    assert.ok(!refused.ok && !/static generation store/.test(refused.error));
  });
});

describe("Credit notes", () => {
  test("a request reaches the queue with its complaint and its bill", async () => {
    const customer = await makeCustomer({ name: "Om Sai" });
    const bill = await makeBill(customer.id, 20_000_00);
    await makeComplaintWithCn(customer.id, {
      billId: bill.id,
      cnAmount: 1_240_00,
      goodsDescription: "Two 20L drums, seals broken",
    });

    const rows = await pendingCreditNotes();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].customerName, "Om Sai");
    assert.equal(rows[0].amount, 1_240_00);
    assert.equal(rows[0].billNo, bill.billNo);
    assert.equal(rows[0].billBalance, 20_000_00);
    // The stored enum is never what reaches the screen.
    assert.equal(rows[0].categoryLabel, "Leakage / Packaging");
    assert.equal(rows[0].raisedByName, "Priya");
    assert.equal(await pendingCreditNoteCount(), 1);
  });

  test("a request naming no bill still reaches accounts", async () => {
    const customer = await makeCustomer();
    await makeComplaintWithCn(customer.id, { cnAmount: null });

    const rows = await pendingCreditNotes();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].billId, null);
    // Nobody put a figure on it, and that is ordinary — accounts set it.
    assert.equal(rows[0].amount, null);
  });

  test("issuing one comes off the bill and shows on the statement", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 20_000_00);
    const complaint = await makeComplaintWithCn(customer.id, { billId: bill.id });

    const done = await issueCreditNote({ complaintId: complaint.id, amount: 1_240_00 });
    assert.equal(done.ok, true, done.ok ? "" : done.error);

    const [b] = await db.select().from(bills).where(eq(bills.id, bill.id));
    assert.equal(b.paidAmount, 1_240_00, "the credit settles part of the bill");
    const [c] = await db.select().from(customers).where(eq(customers.id, customer.id));
    assert.equal(c.outstanding, 18_760_00);

    const [row] = await db.select().from(complaints).where(eq(complaints.id, complaint.id));
    assert.equal(row.cnStatus, "issued");
    assert.equal(row.cnAmount, 1_240_00);
    assert.equal(await pendingCreditNoteCount(), 0);

    // It is a receipt like any other, so it is on the statement and reversible.
    const ledger = await customerLedger(customer.id);
    const line = ledger!.entries.find((e) => e.ref === "Adjustment");
    assert.ok(line, "the credit note appears on the statement");
    assert.equal(line.credit, 1_240_00);
  });

  test("a credit note is not money in", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 20_000_00);
    const complaint = await makeComplaintWithCn(customer.id, { billId: bill.id });
    await issueCreditNote({ complaintId: complaint.id, amount: 1_240_00 });

    const home = await accountsHome();
    // It settled a bill, so the book shrank...
    assert.equal(home.aging.total, 18_760_00);
    // ...but no cash arrived, and a figure headed "money in" that counts
    // paperwork is one somebody reconciles against the bank and finds short.
    assert.equal(home.money.confirmedToday, 0);
    assert.equal(home.money.confirmedTodayCount, 0);
    assert.equal(home.money.confirmedThisMonth, 0);
  });

  test("a credit note cannot be worth more than the bill it comes off", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 1_000_00);
    const complaint = await makeComplaintWithCn(customer.id, { billId: bill.id });

    const refused = await issueCreditNote({ complaintId: complaint.id, amount: 5_000_00 });
    assert.equal(refused.ok, false);
    assert.match(refused.ok === false ? refused.error : "", /only ₹1,000 open/);
  });

  test("issued with no bill named, it sits on account", async () => {
    const customer = await makeCustomer();
    const complaint = await makeComplaintWithCn(customer.id);

    const done = await issueCreditNote({ complaintId: complaint.id, amount: 900_00 });
    assert.equal(done.ok, true, done.ok ? "" : done.error);

    const held = await onAccountHolders();
    assert.equal(held.length, 1);
    assert.equal(held[0].amount, 900_00);
  });

  test("refusing demands a reason and leaves the money alone", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 20_000_00);
    const complaint = await makeComplaintWithCn(customer.id, { billId: bill.id });

    const blank = await refuseCreditNote(complaint.id, "  ");
    assert.equal(blank.ok, false);

    const done = await refuseCreditNote(complaint.id, "Seals were intact on the LR copy.");
    assert.equal(done.ok, true);

    const [row] = await db.select().from(complaints).where(eq(complaints.id, complaint.id));
    assert.equal(row.cnStatus, "rejected");
    assert.match(row.resolutionNotes ?? "", /Seals were intact/);
    const [b] = await db.select().from(bills).where(eq(bills.id, bill.id));
    assert.equal(b.paidAmount, 0);
    assert.equal(await pendingCreditNoteCount(), 0);
  });

  test("issuing twice is refused", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 20_000_00);
    const complaint = await makeComplaintWithCn(customer.id, { billId: bill.id });

    await issueCreditNote({ complaintId: complaint.id, amount: 500_00 });
    const again = await issueCreditNote({ complaintId: complaint.id, amount: 500_00 });
    assert.equal(again.ok, false);
    assert.equal(again.ok === false && again.code, "conflict");
  });

  test("only accounts may issue one", async () => {
    const customer = await makeCustomer();
    const complaint = await makeComplaintWithCn(customer.id);
    setTestUser(manager);
    await assert.rejects(
      () => issueCreditNote({ complaintId: complaint.id, amount: 100_00 }),
      NotPermittedError,
    );
    setTestUser(priya);
    await assert.rejects(
      () => refuseCreditNote(complaint.id, "no"),
      NotPermittedError,
    );
  });
});

/* ============================================================== on account */

describe("On account", () => {
  /** A confirmed receipt bigger than the bills it names leaves a credit. */
  async function overpay(customerId: string, amount: number, billTotal: number) {
    if (billTotal > 0) await makeBill(customerId, billTotal);
    const done = await recordReceipt({
      customerId,
      amount,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "auto",
      source: "accounts",
      idempotencyKey: randomUUID(),
    });
    assert.equal(done.ok, true, done.ok ? "" : done.error);
  }

  test("a remainder becomes a credit rather than being refused at the door", async () => {
    const customer = await makeCustomer({ name: "Vinayak Hardware" });
    await overpay(customer.id, 12_000_00, 10_000_00);

    const held = await onAccountHolders();
    assert.equal(held.length, 1);
    assert.equal(held[0].customerName, "Vinayak Hardware");
    assert.equal(held[0].amount, 2_000_00);
    assert.equal(held[0].outstanding, 0);
    assert.equal(held[0].oldestOpenBillId, null, "nothing left open to point it at");
  });

  test("applying it settles the oldest open bill and rebuilds the figures", async () => {
    const customer = await makeCustomer();
    await overpay(customer.id, 12_000_00, 10_000_00);
    // A new bill arrives after the credit was taken.
    const next = await makeBill(customer.id, 5_000_00, {
      billNo: "MMI/26-27/9001",
      billDate: TODAY,
    });

    const done = await applyOnAccount(customer.id);
    assert.equal(done.ok, true, done.ok ? "" : done.error);
    assert.equal(done.ok && done.data.applied, 2_000_00);
    assert.deepEqual(done.ok && done.data.bills, ["MMI/26-27/9001"]);

    const [b] = await db.select().from(bills).where(eq(bills.id, next.id));
    assert.equal(b.paidAmount, 2_000_00);
    const [c] = await db.select().from(customers).where(eq(customers.id, customer.id));
    assert.equal(c.outstanding, 3_000_00);
    assert.equal((await onAccountHolders()).length, 0, "the credit is spent");
  });

  test("it goes against the newest bill, or by hand across several, and never past what was held", async () => {
    const customer = await makeCustomer();
    await overpay(customer.id, 10_000_00, 0);
    const old = await makeBill(customer.id, 4_000_00, { billDate: addDays(TODAY, -40) });
    const mid = await makeBill(customer.id, 4_000_00, { billDate: addDays(TODAY, -20) });
    const fresh = await makeBill(customer.id, 4_000_00, { billDate: TODAY });
    const paid = async () => {
      const rows = await db.select().from(bills).where(eq(bills.customerId, customer.id));
      return [old, mid, fresh].map((b) => rows.find((r) => r.id === b.id)!.paidAmount);
    };

    const over = await applyOnAccount(customer.id, { mode: "custom", custom: { [old.id]: 4_000_00, [mid.id]: 4_000_00, [fresh.id]: 4_000_00 } });
    assert.equal(over.ok, false, "more than is held");
    assert.deepEqual(await paid(), [0, 0, 0]);

    const split = await applyOnAccount(customer.id, { mode: "custom", custom: { [old.id]: 1_000_00, [mid.id]: 2_000_00 } });
    assert.equal(split.ok, true, split.ok ? "" : split.error);
    assert.deepEqual(await paid(), [1_000_00, 2_000_00, 0]);
    assert.equal((await onAccountHolders())[0].amount, 7_000_00);

    const newest = await applyOnAccount(customer.id, { mode: "auto", order: "newest" });
    assert.equal(newest.ok, true, newest.ok ? "" : newest.error);
    assert.deepEqual(await paid(), [2_000_00, 4_000_00, 4_000_00], "newest first, the oldest last");
    assert.equal((await onAccountHolders()).length, 0);

    const lines = await db.select().from(payments).where(eq(payments.customerId, customer.id));
    assert.equal(lines.reduce((n, l) => n + l.amount, 0), 10_000_00, "no money made or lost");

    const ledger = await onAccountLedger(customer.id);
    assert.equal(ledger.filter((e) => e.kind === "applied").reduce((n, e) => n + e.amount, 0), 10_000_00);
  });

  test("a payment with nothing chosen goes on account, and the setting can say otherwise", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 5_000_00);
    const record = (key: string) => recordReceipt({ customerId: customer.id, amount: 1_000_00, receivedAt: TODAY, mode: "UPI", reference: key, idempotencyKey: `unsaid-${key}` });
    const first = await record("a");
    assert.equal(first.ok && first.data.onAccount, 1_000_00);
    await updateSetting("payments.defaultAllocation", "oldest", deepa.id);
    const second = await record("b");
    assert.equal(second.ok && second.data.allocated, 1_000_00);
    const [b] = await db.select().from(bills).where(eq(bills.id, bill.id));
    assert.equal(b.paidAmount, 1_000_00);
  });

  test("a credit larger than the bill splits, and the rest stays on account", async () => {
    const customer = await makeCustomer();
    await overpay(customer.id, 12_000_00, 0);
    const small = await makeBill(customer.id, 3_000_00, { billDate: TODAY });

    const done = await applyOnAccount(customer.id);
    assert.equal(done.ok, true, done.ok ? "" : done.error);
    assert.equal(done.ok && done.data.applied, 3_000_00);

    const [b] = await db.select().from(bills).where(eq(bills.id, small.id));
    assert.equal(b.paidAmount, 3_000_00);

    const held = await onAccountHolders();
    assert.equal(held.length, 1);
    assert.equal(held[0].amount, 9_000_00, "the remainder is still a credit");

    // The split kept the money on the receipt it arrived on — one arrival of
    // money, two lines.
    const receipts = await db.select().from(paymentReceipts);
    assert.equal(receipts.length, 1);
    const lines = await db
      .select()
      .from(payments)
      .where(eq(payments.receiptId, receipts[0].id));
    assert.equal(lines.reduce((a, l) => a + l.amount, 0), 12_000_00);
  });

  test("applying twice at once moves the credit once", async () => {
    const customer = await makeCustomer();
    await overpay(customer.id, 10_000_00, 0);
    await makeBill(customer.id, 6_000_00, { billDate: TODAY });

    const both = await Promise.all([applyOnAccount(customer.id), applyOnAccount(customer.id)]);
    assert.equal(both.filter((r) => r.ok).length, 1, "one apply, one refusal");
    const lines = await db.select().from(payments).where(eq(payments.customerId, customer.id));
    assert.equal(lines.reduce((a, l) => a + l.amount, 0), 10_000_00, "no money made");
    const held = await onAccountHolders();
    assert.equal(held[0].amount, 4_000_00);
  });

  test("an overpaid bill counts as nothing owed, not as a credit netted off", async () => {
    const customer = await makeCustomer();
    const paid = await makeBill(customer.id, 10_000_00);
    await makeBill(customer.id, 20_000_00);
    await recordReceipt({
      customerId: customer.id,
      amount: 10_000_00,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "settle",
      selectedBillIds: [paid.id],
      source: "accounts",
      idempotencyKey: randomUUID(),
    });
    // A rate edit lowers the paid bill after the money arrived.
    await db.update(bills).set({ amount: 8_000_00 }).where(eq(bills.id, paid.id));
    await recomputeOutstanding(customer.id);
    const [c] = await db.select().from(customers).where(eq(customers.id, customer.id));
    assert.equal(c.outstanding, 20_000_00);
  });

  test("with nothing open it says so rather than doing nothing", async () => {
    const customer = await makeCustomer();
    await overpay(customer.id, 12_000_00, 10_000_00);
    const refused = await applyOnAccount(customer.id);
    assert.equal(refused.ok, false);
    assert.match(refused.ok === false ? refused.error : "", /nothing open/);
  });

  test("a telecaller cannot move money between bills", async () => {
    const customer = await makeCustomer();
    await overpay(customer.id, 12_000_00, 10_000_00);
    setTestUser(priya);
    await assert.rejects(() => applyOnAccount(customer.id), NotPermittedError);
  });
});

/* ================================================================= the desk */

describe("Today", () => {
  test("every figure on it is the one its own screen shows", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00);
    await db.insert(orders).values({
      id: id("ord"),
      customerId: customer.id,
      userId: priya.id,
      orderedAt: new Date(Date.now() - 30 * 3600_000),
      totalAmount: 7_500_00,
      status: "pending_approval",
    });
    await makeComplaintWithCn(customer.id, { cnAmount: 600_00 });

    setTestUser(priya);
    await recordReceipt({
      customerId: customer.id,
      amount: 2_000_00,
      receivedAt: TODAY,
      mode: "Bank transfer",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });

    setTestUser(deepa);
    const home = await accountsHome();

    assert.equal(home.orders.count, 1);
    assert.equal(home.orders.value, 7_500_00);
    assert.ok(home.orders.oldestHours >= 29);
    assert.equal(home.payments.count, 1);
    assert.equal(home.payments.value, 2_000_00);
    assert.equal(home.credits.count, 1);
    assert.equal(home.credits.value, 600_00);

    // The counts agree with the services the queues themselves read.
    assert.equal(home.orders.count, await pendingOrderCount());
    assert.equal(home.payments.count, (await pendingReceipts()).length);
    assert.equal(home.credits.count, await pendingCreditNoteCount());

    // Reported money is in exactly one figure and nowhere else.
    assert.equal(home.money.awaiting, 2_000_00);
    assert.equal(home.money.confirmedToday, 0);
    assert.equal(home.money.confirmedThisMonth, 0);

    // The whole open book is on the aging strip.
    assert.equal(home.aging.total, 10_000_00);
    assert.equal(home.aging.bills, 1);
  });

  test("confirmed money reaches today's figure and the aging strip empties", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00);
    await recordReceipt({
      customerId: customer.id,
      amount: 10_000_00,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "auto",
      source: "accounts",
      idempotencyKey: randomUUID(),
    });

    const home = await accountsHome();
    assert.equal(home.money.confirmedToday, 10_000_00);
    assert.equal(home.money.confirmedTodayCount, 1);
    assert.equal(home.money.awaiting, 0);
    assert.equal(home.aging.total, 0, "nothing is open any more");
  });

  test("what was decided today is read from the log, not from the rows", async () => {
    const customer = await makeCustomer({ name: "Balaji Traders" });
    const [order] = await db
      .insert(orders)
      .values({
        id: id("ord"),
        customerId: customer.id,
        userId: priya.id,
        orderedAt: new Date(),
        totalAmount: 6_200_00,
        status: "pending_approval",
      })
      .returning();

    await approveOrder(order.id);

    const home = await accountsHome();
    assert.equal(home.decided.length, 1);
    assert.equal(home.decided[0].line, "Approved an order worth ₹6,200");
    assert.equal(home.decided[0].actorName, "Deepa");
    assert.equal(home.decided[0].customerName, "Balaji Traders");
  });

  test("the aging strip buckets on the configured boundaries", () => {
    const rows = [
      { overdueDays: 0, balance: 100 },
      { overdueDays: 10, balance: 200 },
      { overdueDays: 30, balance: 400 },
      { overdueDays: 60, balance: 800 },
      { overdueDays: 200, balance: 1600 },
    ];
    const { buckets, total } = bucketise(rows, [0, 15, 45, 90]);
    assert.equal(total, 3100);
    // The labels are the escalation engine's, not this file's — the Bills
    // table stamps each row with the same function.
    assert.deepEqual(
      buckets.map((b) => [b.label, b.amount]),
      [
        ["Not due", 100],
        ["1–15 days", 200],
        ["16–45 days", 400],
        ["46–90 days", 800],
        ["91+ days", 1600],
      ],
    );
  });
});

/* ================================================================== the log */

describe("Audit log", () => {
  test("every decision this desk makes is readable afterwards", async () => {
    const customer = await makeCustomer({ name: "Ganesh Chemicals" });
    const bill = await makeBill(customer.id, 10_000_00);
    const [order] = await db
      .insert(orders)
      .values({
        id: id("ord"),
        customerId: customer.id,
        userId: priya.id,
        orderedAt: new Date(),
        totalAmount: 5_000_00,
        status: "pending_approval",
      })
      .returning();
    const complaint = await makeComplaintWithCn(customer.id, { billId: bill.id });

    await declineOrder(order.id, "Outstanding is over their limit.");
    await issueCreditNote({ complaintId: complaint.id, amount: 500_00 });

    setTestUser(priya);
    await recordReceipt({
      customerId: customer.id,
      amount: 1_000_00,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });
    setTestUser(deepa);
    const [waiting] = await pendingReceipts();
    await rejectReceipt(waiting.receiptId, "Not in the statement.");

    const rows = await accountsAudit();
    const actions = rows.map((r) => r.action);
    assert.ok(actions.includes("order.decline"));
    assert.ok(actions.includes("creditnote.issue"));
    assert.ok(actions.includes("payment.record"));
    assert.ok(actions.includes("payment.reject"));

    // Every row names a person, a customer and says what happened in words.
    for (const row of rows) {
      assert.ok(row.what.length > 0, `${row.action} has no sentence`);
      assert.notEqual(row.what, row.action, `${row.action} reached the screen raw`);
      assert.equal(row.on, "Ganesh Chemicals");
    }

    const declined = rows.find((r) => r.action === "order.decline");
    assert.match(declined!.what, /Outstanding is over their limit/);
    const rejected = rows.find((r) => r.action === "payment.reject");
    assert.match(rejected!.what, /₹1,000/);
  });
});

/* ============================================================ the money screens */

describe("Bills, search and the statement", () => {
  test("the ledger is cut by financial year", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 1_000_00, {
      billNo: "MMI/26-27/1119",
      billDate: "2026-07-26",
      dueDate: "2026-08-25",
    });
    await makeBill(customer.id, 2_000_00, {
      billNo: "MMI/25-26/0912",
      billDate: "2026-02-14",
      dueDate: "2026-03-16",
    });

    const thisYear = await listBills({ financialYear: "26-27" });
    assert.equal(thisYear.length, 1);
    assert.equal(thisYear[0].billNo, "MMI/26-27/1119");

    const lastYear = await listBills({ financialYear: "25-26" });
    assert.equal(lastYear.length, 1);
    assert.equal(lastYear[0].billNo, "MMI/25-26/0912");

    const all = await listBills();
    assert.equal(all.length, 2);
  });

  test("search finds a customer by name, by bill and by reference", async () => {
    const customer = await makeCustomer({ name: "Krishna Paint House" });
    const bill = await makeBill(customer.id, 5_000_00, { billNo: "MMI/26-27/1140" });
    await recordReceipt({
      customerId: customer.id,
      amount: 100_00,
      receivedAt: TODAY,
      mode: "Bank transfer",
      reference: "HDFC22104",
      allocation: "auto",
      source: "accounts",
      idempotencyKey: randomUUID(),
    });

    const byName = await paymentSearch("Krishna");
    assert.equal(byName.length, 1);
    assert.equal(byName[0].matchedOn, "Customer");

    const byBill = await paymentSearch("1140");
    assert.equal(byBill.length, 1);
    assert.equal(byBill[0].matchedOn, `Bill ${bill.billNo}`);

    const byRef = await paymentSearch("HDFC22104");
    assert.equal(byRef.length, 1);
    assert.equal(byRef[0].matchedOn, "Reference HDFC22104");

    assert.deepEqual(await paymentSearch("K"), [], "one character searches nothing");
  });

  test("open bills subtract money already reported against them", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 10_000_00);

    setTestUser(priya);
    await recordReceipt({
      customerId: customer.id,
      amount: 4_000_00,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });

    setTestUser(deepa);
    const open = await openBillsFor(customer.id);
    assert.equal(open.length, 1);
    assert.equal(open[0].balance, 10_000_00, "the bill has not moved");
    assert.equal(open[0].reported, 4_000_00, "but ₹4,000 is already claimed");
    assert.equal(open[0].id, bill.id);
  });

  /*
   * THE BILL A TELECALLER HAS CLAIMED IS STILL RECORDABLE AGAINST.
   *
   * This is the whole point of not subtracting. A customer says they have paid
   * bill X; the telecaller writes it down; days later the transfer appears on
   * the statement and accounts go to record it against bill X — which is
   * exactly the bill the claim had made unavailable. There was no way through
   * it but to reject the claim first.
   */
  test("a fully claimed bill can still be settled by accounts", async () => {
    const customer = await makeCustomer();
    const bill = await makeBill(customer.id, 10_000_00);

    setTestUser(priya);
    await recordReceipt({
      customerId: customer.id,
      amount: 10_000_00,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });

    setTestUser(deepa);
    const open = await openBillsFor(customer.id);
    assert.equal(open[0].balance, 10_000_00, "the whole balance is still offered");
    assert.equal(open[0].reported, 10_000_00, "and what is claimed is said beside it");

    const recorded = await recordReceipt({
      customerId: customer.id,
      amount: 10_000_00,
      receivedAt: TODAY,
      mode: "Bank transfer",
      reference: "UTR7781",
      allocation: "settle",
      selectedBillIds: [bill.id],
      source: "accounts",
      idempotencyKey: randomUUID(),
    });
    assert.equal(recorded.ok, true, recorded.ok ? "" : recorded.error);
    assert.equal(recorded.ok && recorded.data.onAccount, 0, "it lands on the bill, not on account");
    assert.equal(recorded.ok && recorded.data.billsTouched, 1);
  });

  test("the statement balance counts confirmed money only", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 10_000_00, { billDate: addDays(TODAY, -5) });

    setTestUser(priya);
    await recordReceipt({
      customerId: customer.id,
      amount: 3_000_00,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });

    setTestUser(deepa);
    const ledger = await customerLedger(customer.id);
    assert.equal(ledger!.entries.length, 2);
    assert.equal(ledger!.totals.outstanding, 10_000_00);
    assert.equal(ledger!.awaiting.count, 1);
    assert.equal(ledger!.awaiting.amount, 3_000_00);
    // The last balance agrees with what the customer owes.
    assert.equal(ledger!.entries.at(-1)!.balance, 10_000_00);
  });

  test("a period's opening and closing balance add up across it", async () => {
    const customer = await makeCustomer();
    // Before the period, inside it, and after it.
    await makeBill(customer.id, 5_000_00, { billDate: "2025-12-15" });
    await makeBill(customer.id, 3_000_00, { billDate: "2026-02-10" });
    await makeBill(customer.id, 2_000_00, { billDate: "2027-01-05" });

    setTestUser(deepa);
    const ledger = await customerLedger(customer.id, { from: "2026-01-01", to: "2026-12-31" });
    assert.equal(ledger!.openingBalance, 5_000_00, "what was owed before 1 January");
    assert.equal(ledger!.totals.billed, 3_000_00, "only the bill inside the year");
    assert.equal(ledger!.closingBalance, 8_000_00, "opening + billed − received");
    assert.equal(
      ledger!.closingBalance,
      ledger!.openingBalance + ledger!.totals.billed - ledger!.totals.received,
    );

    // All time closes after the last entry.
    const all = await customerLedger(customer.id);
    assert.equal(all!.openingBalance, 0);
    assert.equal(all!.closingBalance, 10_000_00);
  });

  test("bills filter by a calendar year as well as a financial one", async () => {
    const customer = await makeCustomer();
    await makeBill(customer.id, 1_000_00, { billDate: "2026-02-10" }); // FY 25-26, CY 2026
    await makeBill(customer.id, 2_000_00, { billDate: "2026-05-10" }); // FY 26-27, CY 2026

    setTestUser(deepa);
    const cy = await listBills({ year: "2026", customerId: customer.id });
    const fy = await listBills({ year: "26-27", customerId: customer.id });
    assert.equal(cy.length, 2);
    assert.equal(fy.length, 1);
  });

  test("the statement says which bills each payment settled, both ways", async () => {
    const customer = await makeCustomer();
    const older = await makeBill(customer.id, 4_000_00, { billDate: addDays(TODAY, -20) });
    const newer = await makeBill(customer.id, 10_000_00, { billDate: addDays(TODAY, -5) });

    setTestUser(deepa);
    const recorded = await recordReceipt({
      customerId: customer.id,
      amount: 6_000_00,
      receivedAt: TODAY,
      mode: "Bank transfer",
      reference: "UTR5150",
      allocation: "auto",
      source: "accounts",
      idempotencyKey: randomUUID(),
    });
    assert.equal(recorded.ok, true, recorded.ok ? "" : recorded.error);
    const waiting = (await pendingReceipts()).find((r) => r.customerId === customer.id);
    if (waiting) await confirmReceipt(waiting.receiptId);

    const ledger = await customerLedger(customer.id);
    const receipt = ledger!.entries.find((e) => e.kind === "receipt")!;
    assert.deepEqual(
      receipt.links!.map((l) => [l.id, l.label, l.amount]),
      [
        [older.id, older.billNo, 4_000_00],
        [newer.id, newer.billNo, 2_000_00],
      ],
      "oldest first, and the amounts add up to the receipt",
    );
    assert.equal(receipt.onAccount, 0);

    const olderLine = ledger!.entries.find((e) => e.billId === older.id)!;
    assert.equal(olderLine.paid, 4_000_00);
    assert.deepEqual(olderLine.links!.map((l) => [l.label, l.amount]), [["UTR5150", 4_000_00]]);
    const newerLine = ledger!.entries.find((e) => e.billId === newer.id)!;
    assert.equal(newerLine.paid, 2_000_00);
    assert.equal(newerLine.links![0].id, receipt.receiptId);

    // The older bill was cleared; the newer one was only part paid.
    assert.equal(receipt.links![0].billDue, 0);
    assert.equal(receipt.links![1].billDue, 8_000_00);
    assert.equal(receipt.links![1].billAmount, 10_000_00);
    // And each bill knows the payment was split across two of them.
    assert.equal(newerLine.links![0].receiptAmount, 6_000_00);
    assert.equal(newerLine.links![0].receiptBills, 2);
  });
});

/* =============================================================== the badges */

describe("The sidebar", () => {
  test("urgency is read from the oldest thing waiting", async () => {
    const customer = await makeCustomer();
    await db.insert(orders).values({
      id: id("ord"),
      customerId: customer.id,
      userId: priya.id,
      orderedAt: new Date(Date.now() - 50 * 3600_000),
      createdAt: new Date(Date.now() - 50 * 3600_000),
      totalAmount: 1_000_00,
      status: "pending_approval",
    });

    setTestUser(priya);
    await recordReceipt({
      customerId: customer.id,
      amount: 100_00,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });

    setTestUser(deepa);
    const urgency = await queueUrgency();
    assert.ok(urgency.oldestOrderHours >= 49, `got ${urgency.oldestOrderHours}`);
    assert.ok(urgency.oldestReceiptHours < 1, `got ${urgency.oldestReceiptHours}`);
  });
});

/* ============================================================ the launcher */

describe("The launcher tile", () => {
  test("counts all three queues, and the sentence names what the number is", async () => {
    const customer = await makeCustomer();
    /* The grant is `makeAccountsUser`'s now — the ledger desk IS an app
       grant rather than a role, so adding one here is a second row for the
       same person and app. */

    await db.insert(orders).values({
      id: id("ord"),
      customerId: customer.id,
      userId: priya.id,
      orderedAt: new Date(),
      totalAmount: 5_000_00,
      status: "pending_approval",
    });
    await makeComplaintWithCn(customer.id, { cnAmount: 500_00 });
    await makeBill(customer.id, 10_000_00);

    setTestUser(priya);
    await recordReceipt({
      customerId: customer.id,
      amount: 1_000_00,
      receivedAt: TODAY,
      mode: "Cash",
      allocation: "auto",
      source: "collections_call",
      idempotencyKey: randomUUID(),
    });

    setTestUser(deepa);
    const tile = (await launcherApps(deepa)).find((a) => a.id === "accounts");
    assert.ok(tile, "accounts must see their own app on the launcher");
    // One order, one payment, one credit note. The badge was counting orders
    // alone, which left two queues invisible from the launcher.
    assert.equal(tile.count, 3);
    assert.match(tile.status, /1 order to approve/);
    assert.match(tile.status, /1 payment to confirm/);
    assert.match(tile.status, /1 credit note/);
  });

  test("an empty desk says so rather than showing a zero", async () => {

    const tile = (await launcherApps(deepa)).find((a) => a.id === "accounts");
    assert.equal(tile?.count, 0);
    assert.equal(tile?.status, "Nothing waiting");
  });
});

/* ============================================================ the import */

describe("Sheet import", () => {
  test("the screen reads what the runs actually did, newest first", async () => {
    await db.insert(sheetSyncRuns).values([
      {
        id: id("syn"),
        source: "order_details",
        spreadsheetId: "sheet1",
        tabTitle: "Order Details",
        status: "ok",
        startedAt: new Date(Date.now() - 7200_000),
        finishedAt: new Date(Date.now() - 7100_000),
        rowsCreated: 555,
        rowsUnchanged: 23_619,
        rowsWithIssues: 2,
      },
      {
        id: id("syn"),
        source: "order_details",
        spreadsheetId: "sheet1",
        tabTitle: "Order Details",
        status: "failed",
        startedAt: new Date(Date.now() - 10_800_000),
        error: "The sheet could not be read.",
      },
    ]);

    const state = await importState();
    assert.equal(state.runs.length, 2);
    assert.equal(state.last!.ok, true, "the newest run is the one reported at the top");
    assert.equal(state.last!.created, 555);
    assert.equal(state.last!.unchanged, 23_619);
    assert.equal(state.last!.withIssues, 2);
    assert.equal(state.runs[1].ok, false);
    assert.equal(state.runs[1].error, "The sheet could not be read.");

    // Accounts may run it; that is the whole reason this screen exists.
    assert.equal(state.canRun, true);
    assert.ok(state.owners.length >= 3, "an owner has to be choosable");
  });

  test("a telecaller may not run it", async () => {
    setTestUser(priya);
    const state = await importState();
    assert.equal(state.canRun, false);
    assert.equal(state.owners.length, 0, "the owner list is not a staff directory");
  });
});

/* ---------------------------------------------------------------------------
 * The list and the record have to agree about who may see a customer.
 *
 * When they disagreed, the Accounts bill list showed a customer and opening
 * them threw — a 500, because a throw in a server component is not a redirect.
 * ------------------------------------------------------------------------- */

describe("Seeing a customer you hold only the back office seat on", () => {
  test("the statement opens rather than throwing", async () => {
    // Seema does the dispatch and the paperwork for this account and sells to
    // nobody on it. `scopedToUsers` puts it on her list; the row check used to
    // say it was not hers, so the list offered a row that could not be opened.
    const seema = await makeUser("Seema", "associate");
    const customer = await makeCustomer({
      ownerId: priya.id,
      salesAmId: priya.id,
      backOfficeAmId: seema.id,
    });
    await makeBill(customer.id, 10_000_00);

    setTestUser(seema);
    const ledger = await customerLedger(customer.id);
    assert.ok(ledger, "the customer's own statement refused to open for them");
    assert.equal(ledger.customerId, customer.id);
    setTestUser(deepa);
  });

  test("and somebody holding neither seat still cannot", async () => {
    // The widening is both seats, not no check at all.
    const stranger = await makeUser("Stranger", "associate");
    const customer = await makeCustomer({
      ownerId: priya.id,
      salesAmId: priya.id,
      backOfficeAmId: null,
    });

    setTestUser(stranger);
    await assert.rejects(
      () => customerLedger(customer.id),
      (e: Error) => e instanceof NotPermittedError,
      "an account on neither of somebody's seats was readable",
    );
    setTestUser(deepa);
  });
});

/**
 * ADD CN against a real database and a stand-in Tally on localhost.
 *
 * A clerk raises across bills and SKUs, nothing moves until an approver sends
 * it to Tally and Tally takes a number, and only then do the bill and the
 * SKU's margin change. A send with an unknown end is never sent twice.
 *
 * Needs a database whose name contains mahekone_test. It truncates what it touches.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, appSettings, bills, complaints, creditNotes, customers, orders, paymentReceipts, payments, tallyLedgers, tallyPartyLinks, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { addDays } from "@/lib/business-date";
import { issuedCreditNotes as marginCredits } from "@/lib/erp/screens/complaints";
import { recomputeOutstanding, today } from "@/lib/recompute";
import { approveCreditNote, cnCustomer, raiseCreditNote, raisedCreditNotes, rejectCreditNote } from "@/lib/services/credit-note-raise-service";
import { cancelCreditNote, issueCreditNote, issuedCreditNotes, pendingCreditNotes } from "@/lib/services/credit-note-service";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
type User = typeof users.$inferSelect;
let clerk: User;
let admin: User;
let customerId = "";
let day = "";

/* ------------------------------------------------------------- the stand-in */

let server: Server;
const vouchers: string[] = [];
const imports: string[] = [];
/** Take the voucher and then drop the line, as a PC going to sleep would. */
let dropAfterImport = false;

async function startTally(): Promise<string> {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (body.includes("Import Data")) {
        imports.push(body);
        vouchers.push(/<VOUCHERNUMBER>(.*?)<\/VOUCHERNUMBER>/.exec(body)![1]);
        if (dropAfterImport) {
          dropAfterImport = false;
          return void req.socket.destroy();
        }
        return void res.end("<RESPONSE><CREATED>1</CREATED><ERRORS>0</ERRORS></RESPONSE>");
      }
      if (body.includes("MahekCompanies")) return void res.end("<ENVELOPE><C><N>Mahek</N><P></P><F>20260401</F></C></ENVELOPE>");
      res.end(`<ENVELOPE>${vouchers.map((n, i) => `<V><G>g${i}</G><D>20261201</D><T>Credit Note</T><N>${n}</N><M>1.00</M></V>`).join("")}</ENVELOPE>`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function setting(key: string, value: string) {
  await db.update(appSettings).set({ value }).where(eq(appSettings.key, key));
  invalidateConfig();
}

/* ------------------------------------------------------------------- setup */

async function makeUser(name: string, level: "associate" | "admin") {
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${id("e")}@cn.test`, phone: testPhone(), passwordHash: "x", role: level === "admin" ? "manager" : "associate", initials: "CN" })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "accounts", role: level });
  return u;
}

async function makeBill(no: string) {
  const orderId = id("ord");
  await db.insert(orders).values({
    id: orderId,
    customerId,
    userId: clerk.id,
    orderedAt: new Date(),
    totalAmount: 236000,
    lineItems: [
      { product: "Nano Thinner - 20 Liter", quantity: 3, unitPrice: 59000, amount: 177000, netAmount: 150000 },
      { product: "Astar Nano - 5 Liter", quantity: 1, unitPrice: 59000, amount: 59000, netAmount: 50000 },
    ],
  });
  const [bill] = await db
    .insert(bills)
    .values({ id: id("bil"), customerId, orderId, billNo: no, billDate: addDays(day, -10), dueDate: addDays(day, 20), amount: 236000 })
    .returning();
  await recomputeOutstanding(customerId);
  return bill;
}

const paidOf = async (billId: string) => Number((await db.select().from(bills).where(eq(bills.id, billId)))[0].paidAmount);
const stateOf = async (complaintId: string) => (await db.select().from(complaints).where(eq(complaints.id, complaintId)))[0];

const raise = (billId: string, value: number, extra: { complaintId?: string; mode?: "amount" | "percent" } = {}) =>
  raiseCreditNote({
    customerId,
    reason: "payment_discount",
    remarks: "",
    keepExcess: false,
    complaintId: extra.complaintId,
    lines: [{ billId, product: "Nano Thinner - 20 Liter", mode: extra.mode ?? "amount", value }],
  });

async function raisedId(billId: string, value: number) {
  setTestUser(clerk);
  const r = await raise(billId, value);
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.data.complaintId;
}

before(async () => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run against a mahekone_test database.");
  await db.execute(sql`
    truncate table audit_log, app_access, sessions, notifications, customers, users, app_settings,
      orders, bills, payment_receipts, payments, complaints, credit_notes, credit_note_lines, tally_ledgers, tally_party_links
    restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  clerk = await makeUser("Clerk One", "associate");
  admin = await makeUser("Accounts Admin", "admin");
  day = await today();
  customerId = id("cus");
  await db.insert(customers).values({ id: customerId, name: "Colour Camp", kind: "customer", ownerId: clerk.id, contactPerson: "A", phone: "9820011111", city: "Pune", gstin: "27ABIPK2688M1Z0", salesPersonName: "Rahul" });
});

after(async () => {
  setTestUser(null);
  server?.close();
  await db.$client.end();
});

/* ------------------------------------------------------------------- tests */

describe("Add CN", () => {
  let billId = "";
  let complaintId = "";

  test("the form reads the salesman, the bills and each bill's SKUs", async () => {
    billId = (await makeBill("MMI/26-27/1119")).id;
    setTestUser(clerk);
    const c = await cnCustomer(customerId);
    assert.equal(c?.salesman, "Rahul");
    assert.equal(c?.bills.length, 1);
    assert.deepEqual(c?.bills[0].skus.map((s) => [s.product, s.billedPaise, s.gstBp]), [
      ["Nano Thinner - 20 Liter", 177000, 1800],
      ["Astar Nano - 5 Liter", 59000, 1800],
    ]);
  });

  test("a clerk raises, and nothing on the bill moves", async () => {
    setTestUser(clerk);
    const r = await raise(billId, 1000, { mode: "percent" });
    assert.ok(r.ok, r.ok ? "" : r.error);
    complaintId = r.data.complaintId;
    assert.equal(r.data.total, 17700);
    assert.equal(await paidOf(billId), 0);
    const c = await stateOf(complaintId);
    assert.equal(c.cnStatus, "under_review");
    assert.equal(c.status, "resolved");
    assert.equal((await pendingCreditNotes()).length, 0);
  });

  test("a clerk cannot approve, nor issue it the old way", async () => {
    setTestUser(clerk);
    await assert.rejects(approveCreditNote(complaintId));
    await assert.rejects(rejectCreditNote(complaintId, "no"));
    setTestUser(admin);
    const direct = await issueCreditNote({ complaintId, amount: 17700 });
    assert.equal(direct.ok, false);
  });

  test("what is waiting is held against the bill", async () => {
    setTestUser(clerk);
    const c = await cnCustomer(customerId);
    assert.equal(c?.bills[0].held, 17700);
    assert.equal(c?.waiting, 1);
  });

  test("with no Tally it is approved and waits, and nothing moves", async () => {
    setTestUser(admin);
    const r = await approveCreditNote(complaintId);
    assert.ok(r.ok, r.ok ? "" : r.error);
    assert.equal(r.data.issued, false);
    assert.equal((await stateOf(complaintId)).cnStatus, "approved");
    assert.equal(await paidOf(billId), 0);
  });

  test("Tally takes the number, then the bill and the margin move, once", async () => {
    const host = await startTally();
    await setting("tally.hosts", host);
    await setting("tally.company", "Mahek");
    await setting("tally.creditNoteLedger", "Discount Allowed");
    await db.insert(tallyLedgers).values({ guid: "l1", company: "Mahek", name: "Colour Camp", primaryGroup: "Sundry Debtors", hash: "x" });
    await db.insert(tallyPartyLinks).values({ customerId, ledgerName: "Colour Camp" });

    setTestUser(admin);
    const r = await approveCreditNote(complaintId);
    assert.ok(r.ok, r.ok ? "" : r.error);
    assert.equal(r.data.issued, true, r.message);
    const c = await stateOf(complaintId);
    assert.equal(c.cnStatus, "issued");
    assert.equal(c.cnReference, "CN/26-27/1");
    assert.equal(await paidOf(billId), 17700);
    assert.equal((await marginCredits()).get(`${customerId}|MMI/26-27/1119|Nano Thinner - 20 Liter`), 17700);
    assert.equal((await issuedCreditNotes())[0].billNo, "MMI/26-27/1119");

    const again = await approveCreditNote(complaintId);
    assert.ok(again.ok);
    assert.equal(imports.length, 1);
  });

  test("cancelling puts the money back on the bill and the margin", async () => {
    setTestUser(admin);
    const r = await cancelCreditNote(complaintId, "wrong customer");
    assert.ok(r.ok, r.ok ? "" : r.error);
    assert.equal(await paidOf(billId), 0);
    assert.equal((await marginCredits()).size, 0);
  });

  test("a send with no answer is found in Tally and not sent twice", async () => {
    const pending = await raisedId(billId, 5000);
    setTestUser(admin);
    dropAfterImport = true;
    const first = await approveCreditNote(pending);
    assert.ok(first.ok, first.ok ? "" : first.error);
    assert.equal(first.data.issued, false);
    assert.equal(await paidOf(billId), 0);
    const [n] = await db.select().from(creditNotes).where(eq(creditNotes.complaintId, pending));
    assert.equal(n.tallyStatus, "unknown");
    assert.equal((await rejectCreditNote(pending, "no")).ok, false, "it may be in Tally");

    const before = imports.length;
    const second = await approveCreditNote(pending);
    assert.ok(second.ok, second.ok ? "" : second.error);
    assert.equal(second.data.issued, true, second.message);
    assert.equal(imports.length, before);
    assert.equal(await paidOf(billId), 5000);
  });

  test("one receipt, split over two bills", async () => {
    const two = await makeBill("MMI/26-27/1120");
    setTestUser(clerk);
    const r = await raiseCreditNote({
      customerId,
      reason: "scheme",
      remarks: "",
      keepExcess: false,
      lines: [
        { billId, product: "Astar Nano - 5 Liter", mode: "amount", value: 2000 },
        { billId: two.id, product: "Nano Thinner - 20 Liter", mode: "amount", value: 3000 },
      ],
    });
    assert.ok(r.ok, r.ok ? "" : r.error);
    setTestUser(admin);
    const done = await approveCreditNote(r.data.complaintId);
    assert.ok(done.ok && done.data.issued, done.ok ? done.message : done.error);
    assert.equal(await paidOf(two.id), 3000);
    assert.equal(await paidOf(billId), 7000);
    const [receipt] = await db.select().from(paymentReceipts).where(eq(paymentReceipts.idempotencyKey, `creditnote:${r.data.complaintId}`));
    assert.equal(Number(receipt.amount), 5000);
    assert.equal((await db.select().from(payments).where(eq(payments.receiptId, receipt.id))).length, 2);
  });

  test("a rejection says why and moves nothing", async () => {
    const pending = await raisedId(billId, 100);
    setTestUser(admin);
    assert.equal((await rejectCreditNote(pending, " ")).ok, false);
    assert.ok((await rejectCreditNote(pending, "not agreed")).ok);
    assert.equal((await stateOf(pending)).cnStatus, "rejected");
    assert.equal((await raisedCreditNotes(["rejected"]))[0].rejectReason, "not agreed");
    assert.equal((await approveCreditNote(pending)).ok, false);
  });

  test("a telecaller's request is answered by raising against it", async () => {
    const requestId = id("cmp");
    await db.insert(complaints).values({ id: requestId, customerId, category: "packaging_damage", description: "Seals broken", loggedByUserId: clerk.id, slaDueAt: new Date(), requestCn: true, cnStatus: "requested" });
    setTestUser(clerk);
    assert.equal((await pendingCreditNotes()).length, 1);
    const r = await raise(billId, 200, { complaintId: requestId });
    assert.ok(r.ok, r.ok ? "" : r.error);
    assert.equal(r.data.complaintId, requestId);
    assert.equal((await pendingCreditNotes()).length, 0);
    const twice = await raise(billId, 200, { complaintId: requestId });
    assert.equal(twice.ok, false);
  });
});

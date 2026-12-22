/**
 * The employee record page, against a real database through the real
 * handlers: who sees how much of a record, ID numbers revealed only by HR
 * with a reason and every reveal logged without the number, HR's tick lapsing
 * when a fact changes, an address the employee changed waiting for HR (sent
 * back puts the old one back), family nominee shares that never pass 100%,
 * joining documents, and the reminder.
 *
 *   npm run test:integration
 *
 * Needs `mahekone_test` (npm run test:db). It truncates what it touches.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, attachments, auditLog, employeeReporting, employees, hrmsAddressChanges, hrmsEmployeeDocuments, hrmsFamilyMembers, hrmsIdReveals, hrmsUserPowers, notifications, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { employeeRecord, recordAccess } from "@/lib/hrms/services/employee-record";
import {
  decideAddressChange,
  receiveDocument,
  revealId,
  saveFamilyMember,
  saveRecordFacts,
  sendRecordReminder,
  verifyDocument,
  verifyPart,
} from "@/lib/hrms/services/employee-record-ops";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let ramesh: typeof employees.$inferSelect;
let boss: typeof employees.$inferSelect;
let other: typeof employees.$inferSelect;
let rameshUser: typeof users.$inferSelect;
let bossUser: typeof users.$inferSelect;
let hrUser: typeof users.$inferSelect;

async function account(name: string, emp: { id: string } | null, role: "associate" | "manager" = "associate", powers: string[] = []) {
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\s/g, ".")}@record.test`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "XX", employeeId: emp?.id ?? null })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role });
  if (powers.length) await db.insert(hrmsUserPowers).values(powers.map((power) => ({ userId: u.id, power })));
  return u;
}
const as = async (u: typeof users.$inferSelect) => {
  setTestUser(u);
  return hrmsContext();
};
const person = (name: string, code: string, extra: Partial<typeof employees.$inferInsert> = {}) =>
  db
    .insert(employees)
    .values({ id: id("emp"), rowNumber: 0, employeeCode: code, name, officeName: "Ambernath", status: "active", raw: {}, rowHash: "x", sheetStatus: "present", source: "hrms", ...extra })
    .returning()
    .then((r) => r[0]);

before(async () => {
  await db.execute(
    sql`truncate users, sessions, employees, employee_reporting, hrms_user_powers, hrms_record_verifications, hrms_address_changes, hrms_family_members, hrms_previous_employers, hrms_employee_documents, hrms_id_reveals, audit_log restart identity cascade`,
  );
  ramesh = await person("Ramesh Patil", "MMI-0142", {
    dateOfJoining: "2024-03-04",
    dateOfBirth: "1992-08-14",
    gender: "Male",
    personalMobile: "9820011412",
    emergencyContact: "9700000230",
    address: "Flat 12, Shivkrupa Chawl, Kalyan (E)",
    permanentAddress: "At post Wadi, Tal. Karad",
    aadhaarNumber: "123456784821",
    aadhaarLast4: "4821",
    panNumber: "ABCDE3421K",
    bankName: "SBI",
    ifscCode: "SBIN0000001",
    accountNumber: "30001234567712",
    accountNumberLast4: "7712",
  });
  boss = await person("Santosh Jadhav", "MMI-0007");
  other = await person("Vijay Gaikwad", "MMI-0200");
  await db.insert(employeeReporting).values({ id: id("rep"), employeeId: ramesh.id, managerId: boss.id });
  rameshUser = await account("Ramesh Patil", ramesh);
  bossUser = await account("Santosh Jadhav", boss, "manager");
  hrUser = await account("Sneha HR", null, "associate", ["hr"]);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("who sees the record", () => {
  test("HR sees anybody's; a manager their team's; the person is sent to My HR", async () => {
    assert.equal(recordAccess(await as(hrUser), ramesh.id), "hr");
    assert.equal(recordAccess(await as(bossUser), ramesh.id), "team");
    assert.equal(recordAccess(await as(bossUser), other.id), null);
    assert.equal(recordAccess(await as(rameshUser), ramesh.id), null);
  });

  test("a manager's view has no pay, no bank and no reveal log", async () => {
    const ctx = await as(bossUser);
    const rec = await employeeRecord(ctx, ramesh.id, "team");
    assert.equal(rec!.money, null);
    assert.equal(rec!.employee.accountMasked, "");
    assert.equal(rec!.employee.bankName, null);
    assert.equal(rec!.employee.aadhaarMasked, "•••• •••• 4821");
    assert.deepEqual(rec!.reveals, []);
  });

  test("a manager does not see family, nominee, UAN or ESIC number; HR does", async () => {
    await db.update(employees).set({ uanNo: "100200300400", esicNo: "3100012345", nomineeName: "Sunita Patil", nomineeRelation: "Spouse" }).where(eq(employees.id, ramesh.id));
    await db.insert(hrmsFamilyMembers).values({ id: id("hfam"), employeeId: ramesh.id, name: "Sunita Patil", relation: "Spouse" } as typeof hrmsFamilyMembers.$inferInsert);
    const team = await employeeRecord(await as(bossUser), ramesh.id, "team");
    assert.deepEqual(team!.family, []);
    assert.equal(team!.employee.uan, null);
    assert.equal(team!.employee.esicNo, null);
    assert.equal(team!.employee.nominee, null);
    const hr = await employeeRecord(await as(hrUser), ramesh.id, "hr");
    assert.equal(hr!.family.length, 1);
    assert.equal(hr!.employee.uan, "100200300400");
    assert.equal(hr!.employee.nominee?.name, "Sunita Patil");
  });
});

describe("revealing an ID", () => {
  test("only HR, only with a reason, and logged without the number", async () => {
    assert.equal((await revealId(await as(bossUser), ramesh.id, "aadhaar", "PF registration")).ok, false);
    const bare = await revealId(await as(hrUser), ramesh.id, "aadhaar", "");
    assert.equal(!bare.ok ? bare.fieldErrors?.[0]?.field : "", "reason");
    const r = await revealId(await as(hrUser), ramesh.id, "aadhaar", "PF registration");
    assert.ok(r.ok);
    assert.equal(r.ok && r.data.value, "1234 5678 4821");
    const pan = await revealId(await as(hrUser), ramesh.id, "pan", "TDS filing");
    assert.equal(pan.ok && pan.data.value, "ABCDE3421K");
    const rows = await db.select().from(hrmsIdReveals).where(eq(hrmsIdReveals.employeeId, ramesh.id));
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((x) => x.field).sort(), ["aadhaar", "pan"]);
    assert.equal(rows[0].revealedById, hrUser.id);
    const logged = JSON.stringify(await db.select().from(auditLog).where(eq(auditLog.action, "hrms.record.reveal")));
    assert.ok(!logged.includes("123456784821") && !logged.includes("ABCDE3421K"), "the number never reaches the log");
  });
});

describe("verified vs awaiting HR", () => {
  test("HR's tick holds until a fact in it changes", async () => {
    const hr = await as(hrUser);
    assert.ok((await verifyPart(hr, ramesh.id, "personal")).ok);
    let rec = await employeeRecord(hr, ramesh.id, "hr");
    assert.equal(rec!.parts.personal.verified, true);
    assert.equal(rec!.parts.personal.by, "Sneha HR");
    assert.ok((await saveRecordFacts(hr, ramesh.id, { education: "ITI — Fitter", bloodGroup: "B+", employmentType: "Permanent" })).ok);
    rec = await employeeRecord(hr, ramesh.id, "hr");
    assert.equal(rec!.parts.personal.verified, false);
    assert.equal(rec!.parts.personal.lapsed, true);
    assert.equal(rec!.employee.employmentType, "Permanent");
    assert.equal((await saveRecordFacts(hr, ramesh.id, { bloodGroup: "Q+" })).ok, false);
    assert.equal((await verifyPart(await as(bossUser), ramesh.id, "personal")).ok, false);
  });
});

describe("an address the employee changed", () => {
  test("waits for HR, and sending it back puts the old one back", async () => {
    const editSelf = hrmsScreenModule("employees")!.forms!.editSelf;
    const me = await as(rameshUser);
    const r = await editSelf(me, { mobile: "9820011412", emergency: "9700000230", address: "Flat 12, Station Rd, Ambernath (W)", permAddress: "At post Wadi, Tal. Karad" }, [], ramesh.id);
    assert.ok(r.ok, !r.ok ? r.error : "");
    const [c] = await db.select().from(hrmsAddressChanges).where(eq(hrmsAddressChanges.employeeId, ramesh.id));
    assert.equal(c.status, "pending");
    assert.equal(c.kind, "current");
    assert.equal(c.oldValue, "Flat 12, Shivkrupa Chawl, Kalyan (E)");
    const hr = await as(hrUser);
    assert.equal((await verifyPart(hr, ramesh.id, "address_current")).ok, false, "a pending change is decided, not ticked");
    const bare = await decideAddressChange(hr, c.id, "send_back", "");
    assert.equal(!bare.ok ? bare.fieldErrors?.[0]?.field : "", "note");
    assert.ok((await decideAddressChange(hr, c.id, "send_back", "The rent agreement is for a different flat")).ok);
    const [e] = await db.select().from(employees).where(eq(employees.id, ramesh.id));
    assert.equal(e.address, "Flat 12, Shivkrupa Chawl, Kalyan (E)");
    assert.equal((await decideAddressChange(hr, c.id, "verify")).ok, false, "decided once");
  });

  test("changed again and verified: the address is ticked", async () => {
    const editSelf = hrmsScreenModule("employees")!.forms!.editSelf;
    await editSelf(await as(rameshUser), { mobile: "9820011412", emergency: "9700000230", address: "Flat 12, Station Rd, Ambernath (W) 421501", permAddress: "At post Wadi, Tal. Karad" }, [], ramesh.id);
    const hr = await as(hrUser);
    const before = await employeeRecord(hr, ramesh.id, "hr");
    assert.equal(before!.pending.length, 1);
    assert.ok((await decideAddressChange(hr, before!.pending[0].id, "verify")).ok);
    const rec = await employeeRecord(hr, ramesh.id, "hr");
    assert.equal(rec!.pending.length, 0);
    assert.equal(rec!.parts.address_current.verified, true);
    assert.equal(rec!.employee.address, "Flat 12, Station Rd, Ambernath (W) 421501");
  });
});

describe("family and nominees", () => {
  test("shares never pass 100%, only for a scheme the person is covered under, and a short scheme is named", async () => {
    const hr = await as(hrUser);
    assert.ok((await saveFamilyMember(hr, ramesh.id, { name: "Sunanda Patil", relation: "Spouse", dob: "1995-06-02", coveredPf: "1", coveredEsic: "1", coveredInsurance: "1", pfShare: "100", insuranceShare: "50" })).ok);
    const uncovered = await saveFamilyMember(hr, ramesh.id, { name: "Aarav Patil", relation: "Son", coveredEsic: "1", pfShare: "10" });
    assert.equal(uncovered.ok, false);
    const over = await saveFamilyMember(hr, ramesh.id, { name: "Aarav Patil", relation: "Son", coveredInsurance: "1", insuranceShare: "60" });
    assert.equal(!over.ok ? over.fieldErrors?.[0]?.field : "", "insuranceShare");
    assert.ok((await saveFamilyMember(hr, ramesh.id, { name: "Aarav Patil", relation: "Son", dob: "2019-01-19", coveredEsic: "1", coveredInsurance: "1", insuranceShare: "50" })).ok);
    const rec = await employeeRecord(hr, ramesh.id, "hr");
    assert.deepEqual(rec!.nomineeGaps, ["esic"]);
    assert.ok(rec!.missing.includes("nominee for ESIC"));
    assert.ok(!rec!.missing.includes("nominee for PF"));
  });
});

describe("joining documents", () => {
  test("received, then verified; a file somebody else uploaded is never bound", async () => {
    const hr = await as(hrUser);
    const [foreign] = await db
      .insert(attachments)
      .values({ id: id("att"), filename: "aadhaar.pdf", storedRef: "x", contentType: "application/pdf", sizeBytes: 10, status: "available", uploadedById: rameshUser.id })
      .returning();
    const refused = await receiveDocument(hr, ramesh.id, "aadhaar", foreign.id, null);
    assert.equal(!refused.ok ? refused.fieldErrors?.[0]?.field : "", "file");
    assert.equal((await receiveDocument(hr, ramesh.id, "aadhaar", null, null)).ok, false, "a file or a note");
    const [mine] = await db
      .insert(attachments)
      .values({ id: id("att"), filename: "aadhaar.pdf", storedRef: "x", contentType: "application/pdf", sizeBytes: 10, status: "available", uploadedById: hrUser.id })
      .returning();
    assert.ok((await receiveDocument(hr, ramesh.id, "aadhaar", mine.id, null)).ok);
    const [att] = await db.select().from(attachments).where(eq(attachments.id, mine.id));
    assert.equal(att.parentType, "hrms_employee_document");
    const [doc] = await db.select().from(hrmsEmployeeDocuments).where(eq(hrmsEmployeeDocuments.employeeId, ramesh.id));
    assert.equal(att.parentId, doc.id);
    let rec = await employeeRecord(hr, ramesh.id, "hr");
    assert.equal(rec!.documents.find((d) => d.kind === "aadhaar")!.state, "to_verify");
    assert.ok((await verifyDocument(hr, doc.id)).ok);
    rec = await employeeRecord(hr, ramesh.id, "hr");
    assert.equal(rec!.documents.find((d) => d.kind === "aadhaar")!.state, "verified");
    assert.equal(rec!.documents.find((d) => d.kind === "experience")!.state, "not_needed", "no previous employer, no experience letter");
    assert.ok(rec!.missing.includes("bank proof"));
  });
});

describe("the reminder", () => {
  test("goes to the person's bell, and is refused when nobody can receive it", async () => {
    const hr = await as(hrUser);
    assert.ok((await sendRecordReminder(hr, ramesh.id)).ok);
    const bells = await db.select().from(notifications).where(eq(notifications.userId, rameshUser.id));
    assert.ok(bells.some((n) => /HR needs/.test(n.title) && /bank proof/.test(n.body)));
    assert.equal((await sendRecordReminder(hr, other.id)).ok, false, "no sign-in to remind");
    const history = await employeeRecord(hr, ramesh.id, "hr");
    assert.ok(history!.history.some((h) => h.action === "hrms.record.reminder"));
    assert.ok(history!.history.some((h) => h.action === "hrms.record.reveal"));
  });
});

describe("opening a joining document", () => {
  test("is HR's only and is written to the audit log with who, which document and whose record", async () => {
    const { GET } = await import("@/app/hrms/employee/[id]/document/[kind]/route");
    const call = (kind: string) => GET(new Request("http://x/doc"), { params: Promise.resolve({ id: ramesh.id, kind }) });
    await as(bossUser);
    assert.equal((await call("aadhaar")).status, 404, "a manager is refused");
    const none = await db.select().from(auditLog).where(eq(auditLog.action, "hrms.document.open"));
    assert.equal(none.length, 0, "a refusal is not an open");
    await as(hrUser);
    await call("aadhaar"); /* the stored bytes are a stub here; the open is logged before they are read */
    const logged = await db.select().from(auditLog).where(eq(auditLog.action, "hrms.document.open"));
    assert.equal(logged.length, 1);
    assert.equal(logged[0].actorId, hrUser.id);
    assert.equal(logged[0].entityId, ramesh.id);
    assert.equal((logged[0].afterState as { kind: string }).kind, "aadhaar");
  });
});

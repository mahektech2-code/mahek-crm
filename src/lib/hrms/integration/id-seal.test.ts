/**
 * Aadhaar, PAN and bank numbers at rest, against a real database (HRMS PRD §2,
 * §15): the backfill seals what is stored — the columns and the sheet's `raw`
 * cells — and writes nothing on a dry run or a second pass; everything that
 * reads a number still gets it, and nothing of it is left readable in a dump.
 * Synthetic numbers only.
 *
 *   npm run test:integration
 */
process.env.JWT_SECRET ??= "integration-test-signing-secret";

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, auditLog, employees, hrmsOffices, hrmsUserPowers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { isSealed, openId } from "@/lib/hrms/id-seal";
import { payEmployees } from "@/lib/hrms/screens/pay";
import { employeeRecord, hashValues, partValues } from "@/lib/hrms/services/employee-record";
import { revealId } from "@/lib/hrms/services/employee-record-ops";
import { HR_COL } from "@/lib/hr-parse";
import { syncEmployeeSheet } from "@/lib/services/employee-sync-service";
import { sealReportLine, sealStoredIds } from "@/lib/hrms/services/seal-ids-backfill";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const AADHAAR = "123456784821";
const PAN = "ABCDE3421K";
const ACCOUNT = "30001234567712";
const SHEET_ACCOUNT = "50100123456789";

let hr: typeof users.$inferSelect;
let own: typeof employees.$inferSelect; /* signed up in HRMS: the numbers are in the columns */
let sheet: typeof employees.$inferSelect; /* from the HR sheet: the numbers are in raw */

const as = async (u: typeof users.$inferSelect) => {
  setTestUser(u);
  return hrmsContext();
};
const row = async (eid: string) => (await db.select().from(employees).where(eq(employees.id, eid)))[0];

before(async () => {
  await db.execute(sql`truncate users, sessions, employees, employee_reporting, hrms_user_powers, hrms_record_verifications, hrms_id_reveals, audit_log restart identity cascade`);
  const base = { rowNumber: 0, officeName: "Ambernath", status: "active", rowHash: "x", sheetStatus: "present" } as const;
  [own] = await db
    .insert(employees)
    .values({ ...base, id: id("emp"), employeeCode: "SEAL-1", name: "Own Signup", raw: {}, source: "hrms", aadhaarNumber: AADHAAR, aadhaarLast4: "4821", panNumber: PAN, accountNumber: ACCOUNT, accountNumberLast4: "7712", bankName: "SBI", ifscCode: "SBIN0000001" })
    .returning();
  [sheet] = await db
    .insert(employees)
    .values({ ...base, id: id("emp"), employeeCode: "SEAL-2", name: "From Sheet", source: "sheet", aadhaarLast4: "4821", accountNumberLast4: "9789", raw: { "Account Number": SHEET_ACCOUNT, "Adhar Number": AADHAAR, "Employee Name": "From Sheet" } })
    .returning();
  const [u] = await db
    .insert(users)
    .values({ id: id("usr"), name: "Seal HR", email: "seal.hr@seal.test", phone: testPhone(), passwordHash: "x", role: "associate", initials: "SH" })
    .returning();
  hr = u;
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  await db.insert(hrmsUserPowers).values(["hr", "aadhaar", "payroll"].map((power) => ({ userId: u.id, power })));
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("sealing what is already stored", () => {
  let hashBefore = "";

  test("a dry run reports and writes nothing", async () => {
    hashBefore = hashValues(partValues("personal", await row(own.id)));
    const r = await sealStoredIds({ dryRun: true });
    assert.deepEqual({ employees: r.employees, columns: r.columns, rawCells: r.rawCells }, { employees: 2, columns: 3, rawCells: 2 });
    assert.match(sealReportLine(r), /dry run/);
    assert.equal((await row(own.id)).aadhaarNumber, AADHAAR);
  });

  test("the real run seals the columns and the sheet cells; the dump holds no number", async () => {
    await sealStoredIds();
    const a = await row(own.id);
    const b = await row(sheet.id);
    for (const v of [a.aadhaarNumber, a.panNumber, a.accountNumber]) assert.ok(isSealed(v), String(v));
    const dump = JSON.stringify([a, b]);
    for (const secret of [AADHAAR, PAN, ACCOUNT, SHEET_ACCOUNT]) assert.ok(!dump.includes(secret), `${secret.slice(0, 3)}… is still readable`);
    assert.equal(b.raw["Employee Name"], "From Sheet", "the other cells are untouched");
    assert.equal(a.aadhaarLast4, "4821", "the masked tail is still there for the screens");
  });

  test("a second run writes nothing", async () => {
    const r = await sealStoredIds();
    assert.deepEqual({ employees: r.employees, columns: r.columns, rawCells: r.rawCells }, { employees: 0, columns: 0, rawCells: 0 });
  });

  test("HR's verification tick does not lapse because the numbers were sealed", async () => {
    assert.equal(hashValues(partValues("personal", await row(own.id))), hashBefore);
  });

  test("a logged reveal still returns the number, from the column and from the sheet's cells", async () => {
    const ctx = await as(hr);
    const a = await revealId(ctx, own.id, "aadhaar", "PF registration");
    assert.ok(a.ok && a.data.value === "1234 5678 4821");
    const p = await revealId(ctx, own.id, "pan", "TDS filing");
    assert.ok(p.ok && p.data.value === PAN);
    const bk = await revealId(ctx, own.id, "bank", "Bank mandate");
    assert.ok(bk.ok && bk.data.value === ACCOUNT);
    const sa = await revealId(ctx, sheet.id, "aadhaar", "PF registration");
    assert.ok(sa.ok && sa.data.value === "1234 5678 4821");
    const sb = await revealId(ctx, sheet.id, "bank", "Bank mandate");
    assert.ok(sb.ok && sb.data.value === SHEET_ACCOUNT);
    const trail = JSON.stringify(await db.select().from(auditLog).where(eq(auditLog.action, "hrms.record.reveal")));
    for (const secret of [AADHAAR, PAN, ACCOUNT, SHEET_ACCOUNT]) assert.ok(!trail.includes(secret), "the audit trail never carries a number");
  });

  test("payroll still gets the whole account number; the record shows a masked PAN and no ciphertext", async () => {
    const pay = (await payEmployees([own.id])).get(own.id);
    assert.equal(pay?.accountNumber, ACCOUNT);
    assert.equal(openId((await row(own.id)).panNumber), PAN);
    const rec = await employeeRecord(await as(hr), own.id, "hr");
    assert.ok(!String(rec!.employee.panMasked).includes("enc:"));
    assert.ok(String(rec!.employee.panMasked).endsWith("421K"));
  });
});

describe("a number typed in HRMS is sealed as it is written", () => {
  const values = {
    name: "Typed Newcomer",
    gender: "Female",
    mobile: "9820099001",
    emergency: "9820099002",
    address: "12 Test Lane",
    office: "Ambernath",
    posType: "Office Staff",
    position: "Clerk",
    joining: "2026-12-01",
    salary: "18000",
    bank: "HDFC Bank",
    ifsc: "HDFC0001234",
    pf: "No",
    account: "40001234567890",
    aadhaar: "999988887777",
  };

  test("signing up stores the account and Aadhaar sealed, and the masked tails beside them", async () => {
    await db.insert(hrmsOffices).values({ id: id("hof"), name: "Ambernath" } as typeof hrmsOffices.$inferInsert).onConflictDoNothing();
    const ctx = await as(hr);
    const r = await hrmsScreenModule("employees")!.forms!.new!(ctx, values, []);
    assert.ok(r.ok, !r.ok ? r.error : "");
    const [e] = await db.select().from(employees).where(eq(employees.name, "Typed Newcomer"));
    assert.ok(isSealed(e.accountNumber) && isSealed(e.aadhaarNumber));
    assert.ok(!JSON.stringify(e).includes(values.account) && !JSON.stringify(e).includes(values.aadhaar));
    assert.equal(openId(e.accountNumber), values.account);
    assert.equal(openId(e.aadhaarNumber), values.aadhaar);
    assert.equal(e.accountNumberLast4, "7890");
    assert.equal(e.aadhaarLast4, "7777");
    assert.equal(e.needsHrVerification, true);
  });

  test("an edit that changes the account seals the new one; a blank edit keeps what is on file", async () => {
    const ctx = await as(hr);
    const [e] = await db.select().from(employees).where(eq(employees.name, "Typed Newcomer"));
    const edit = hrmsScreenModule("employees")!.forms!.edit!;
    assert.ok((await edit(ctx, { ...values, account: "", aadhaar: "" }, [], e.id)).ok);
    assert.equal(openId((await row(e.id)).accountNumber), values.account, "blank keeps the number");
    assert.ok((await edit(ctx, { ...values, account: "40009999999999", aadhaar: "" }, [], e.id)).ok);
    const after = await row(e.id);
    assert.ok(isSealed(after.accountNumber));
    assert.equal(openId(after.accountNumber), "40009999999999");
    assert.equal(after.accountNumberLast4, "9999");
  });
});

describe("the HR sheet sync seals what it stores", () => {
  const cells = (salary: string): Record<string, string> => ({
    [HR_COL.employeeCode]: "SHEET-77",
    [HR_COL.name]: "Sheet Person",
    [HR_COL.gender]: "Male",
    [HR_COL.status]: "Active",
    [HR_COL.officeName]: "Ambernath",
    [HR_COL.dateOfJoining]: "01-Jan-2025",
    [HR_COL.netSalary]: salary,
    [HR_COL.accountNumber]: "60001234567812",
    [HR_COL.aadhaar]: "555566667777",
    [HR_COL.panNumber]: "PQRST1234U",
  });
  const reader = (c: Record<string, string>) => async () => ({ headers: Object.keys(c), rows: [{ rowNumber: 3, cells: c }], rowsInWindow: 1 });
  const sync = (c: Record<string, string>, mode: "reconcile" | "reparse" = "reconcile") =>
    syncEmployeeSheet({ spreadsheetId: "test", mode, reader: reader(c) });
  const get = async () => (await db.select().from(employees).where(eq(employees.employeeCode, "SHEET-77")))[0];

  test("a new row is stored with its PAN and its identity cells sealed, and the masked tails readable", async () => {
    await sync(cells("20000"));
    const e = await get();
    assert.ok(e, "the row was stored");
    assert.ok(isSealed(e.panNumber));
    assert.equal(openId(e.panNumber), "PQRST1234U");
    assert.equal(e.aadhaarLast4, "7777");
    assert.equal(e.accountNumberLast4, "7812");
    assert.ok(!JSON.stringify(e).includes("555566667777") && !JSON.stringify(e).includes("60001234567812") && !JSON.stringify(e).includes("PQRST1234U"));
    assert.deepEqual(Object.keys(e.raw).length > 0, true);
  });

  test("a changed row keeps them sealed and still readable", async () => {
    await sync(cells("22000"));
    const e = await get();
    assert.equal(e.netSalaryPaise, 2200000);
    assert.ok(isSealed(e.panNumber));
    assert.ok(!JSON.stringify(e).includes("555566667777"));
    const r = await revealId(await as(hr), e.id, "bank", "Bank mandate");
    assert.ok(r.ok && r.data.value === "60001234567812");
  });

  test("a reparse of the stored cells keeps the masked tails and the sealed PAN", async () => {
    await sync(cells("22000"), "reparse");
    const e = await get();
    assert.equal(e.aadhaarLast4, "7777", "read from the OPENED cells, not from ciphertext");
    assert.equal(e.accountNumberLast4, "7812");
    assert.ok(isSealed(e.panNumber));
    assert.equal(openId(e.panNumber), "PQRST1234U");
  });
});

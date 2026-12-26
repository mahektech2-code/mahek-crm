/**
 * A lead raised on the web is under its OWNER's Org Chart manager from the
 * moment it exists. It used to be left empty (the only web path sat behind a
 * switch that is always off), so nobody could validate its GST number.
 *
 * Real actions against `mahekone_test`.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, appModuleAccess, customers, employeeReporting, employees, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { captureLead } from "@/lib/actions/lead-intake";
import { assignDeskLead } from "@/lib/actions/lead-desk-assignment";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
type U = typeof users.$inferSelect;
let tele: U, manager: U, admin: U;
let rowNo = 1;

async function makeUser(name: string, level: "associate" | "manager" | "admin", modules: string[] = []) {
  const [emp] = await db
    .insert(employees)
    .values({ id: id("emp"), rowNumber: rowNo++, employeeCode: id("E"), name, status: "active", raw: {}, rowHash: id("h") })
    .returning();
  const [u] = await db
    .insert(users)
    .values({
      id: id("usr"), name, email: `${randomUUID().slice(0, 8)}@test.local`, phone: testPhone(),
      passwordHash: "x", role: level, initials: "XX", employeeId: emp.id,
    })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "crm", role: level });
  for (const key of modules) {
    await db.insert(appModuleAccess).values({ id: id("ama"), userId: u.id, app: "crm", module: key });
  }
  return u;
}
const reportsTo = (u: U, m: U) =>
  db.insert(employeeReporting).values({ id: id("rep"), employeeId: u.employeeId!, managerId: m.employeeId! });
const capture = async () => {
  const made = await captureLead({
    salesType: "direct", name: `Shop ${randomUUID().slice(0, 6)}`, phone: testPhone(), city: "Nashik", source: "telecalling",
  } as never);
  assert.ok(made.ok, made.ok ? "" : made.error);
  return made.data.customerId;
};
const seat = async (leadId: string) =>
  (await db.select().from(customers).where(eq(customers.id, leadId)))[0];

before(() => assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run `npm run test:db` first."));
after(async () => {
  setTestUser(null);
  await db.$client.end();
});
beforeEach(async () => {
  await db.execute(sql`
    truncate table lead_stage_transitions, mbos_tasks, notifications, timeline_events, audit_log,
      app_module_access, app_access, employee_reporting, employees, customers, users, app_settings
      restart identity cascade`);
  invalidateConfig();
  await seedConfig();
  tele = await makeUser("Tara Telecaller", "associate", ["crm.lead-calling-desk"]);
  manager = await makeUser("Heena Manager", "manager");
  admin = await makeUser("Asha Admin", "admin");
});

describe("the Sales Manager of a lead raised on the web", () => {
  test("a Telecaller's lead takes the Telecaller's manager, as a fill and not a decision", async () => {
    await reportsTo(tele, manager);
    setTestUser(tele);
    const lead = await seat(await capture());
    assert.equal(lead.ownerId, tele.id);
    assert.equal(lead.salesManagerId, manager.id);
    assert.equal(lead.salesManagerDecidedAt, null);
  });

  test("with nobody above the owner on the chart it stays empty", async () => {
    setTestUser(tele);
    assert.equal((await seat(await capture())).salesManagerId, null);
  });

  test("giving an empty-seated lead to a new owner fills it at once", async () => {
    setTestUser(tele);
    const leadId = await capture();
    const other = await makeUser("Omar Telecaller", "associate", ["crm.lead-calling-desk"]);
    await reportsTo(other, manager);
    setTestUser(admin);
    const moved = await assignDeskLead({ customerId: leadId, ownerId: other.id });
    assert.ok(moved.ok, moved.ok ? "" : moved.error);
    assert.equal((await seat(leadId)).salesManagerId, manager.id);
  });
});

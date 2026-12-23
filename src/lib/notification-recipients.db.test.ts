/**
 * WHO IS TOLD BY DEFAULT: the one person who must act, never every manager.
 *
 * Every case has an HRMS manager and an Accounts manager standing by —
 * `users.role = 'manager'`, which is all the old recipient lists asked — and
 * neither may hear about an unrelated salesman or customer.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { appAccess, customers, employeeReporting, employees, notificationRules, notifications, users } from "@/db/schema";
import { invalidateNotificationRules, notifyEvent } from "@/lib/notify-event";
import { customerRequestRecipients, managerOf } from "@/lib/services/notification-recipients";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
let n = 0;

type Role = "associate" | "manager" | "admin";
async function person(name: string, grants: [string, Role][] = [], more: Partial<typeof users.$inferInsert> = {}) {
  n++;
  const [u] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `n${n}@test.local`,
      phone: `98201${String(10000 + n)}`,
      passwordHash: "x",
      role: grants.some(([, r]) => r !== "associate") ? "manager" : "associate",
      initials: name.slice(0, 2).toUpperCase(),
      ...more,
    })
    .returning();
  for (const [app, role] of grants) await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: app as never, role });
  return u;
}

async function bystanders() {
  await person("Hema HR", [["hrms", "manager"]]);
  await person("Deepa Accounts", [["accounts", "manager"]]);
  await person("Other Sales", [["sales", "manager"], ["crm", "manager"]]);
}

const admin = () => person("Admin", [["admin", "admin"], ["crm", "admin"], ["sales", "admin"]]);

async function customer(salesManagerId: string | null) {
  const [c] = await db
    .insert(customers)
    .values({ id: id("cus"), name: "Shop", phone: "9820000000", city: "Nagpur", salesManagerId })
    .returning();
  return c.id;
}

async function employee(name: string, userId: string) {
  const employeeId = id("emp");
  await db.insert(employees).values({ id: employeeId, employeeCode: employeeId, name, status: "active", rowNumber: ++n, rowHash: employeeId, raw: {} } as never);
  await db.execute(sql`update users set employee_id = ${employeeId} where id = ${userId}`);
  return employeeId;
}

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run `npm run test:db` first.");
});

beforeEach(async () => {
  await db.execute(
    sql`truncate table notifications, notification_rules, customers, employee_reporting, employees, app_access, sessions, users restart identity cascade`,
  );
  invalidateNotificationRules();
});

after(async () => {
  await db.$client.end();
});

test("Reports to is the salesman's manager, and nobody else", async () => {
  await bystanders();
  const boss = await person("Boss", [["sales", "manager"]]);
  const salesman = await person("Mahesh", [["field", "associate"]], { reportsToId: boss.id });
  assert.deepEqual(await managerOf(salesman.id), { ids: [boss.id], missing: false });
});

test("Reports to empty, the org chart names the manager", async () => {
  await bystanders();
  const boss = await person("Boss", [["sales", "manager"]]);
  const salesman = await person("Mahesh", [["field", "associate"]]);
  const bossEmp = await employee("Boss", boss.id);
  const salesmanEmp = await employee("Mahesh", salesman.id);
  await db.insert(employeeReporting).values({ id: id("rep"), employeeId: salesmanEmp, managerId: bossEmp } as never);
  assert.deepEqual(await managerOf(salesman.id), { ids: [boss.id], missing: false });
});

test("no manager at all, or a switched-off one: platform admins only, marked missing", async () => {
  await bystanders();
  const boss = await admin();
  const left = await person("Left", [["sales", "manager"]], { active: false });
  const nobody = await person("Mahesh", [["field", "associate"]]);
  const orphan = await person("Ravi", [["field", "associate"]], { reportsToId: left.id });
  assert.deepEqual(await managerOf(nobody.id), { ids: [boss.id], missing: true });
  assert.deepEqual(await managerOf(orphan.id), { ids: [boss.id], missing: true });
});

test("a bulk customer request tells each sales manager about their own, and admins about the unmanaged", async () => {
  await bystanders();
  const boss = await admin();
  const a = await person("A", [["crm", "manager"]]);
  const b = await person("B", [["crm", "manager"]]);
  const left = await person("Left", [["crm", "manager"]], { active: false });
  const ids = [await customer(a.id), await customer(a.id), await customer(b.id), await customer(null), await customer(left.id)];
  const entries = await customerRequestRecipients(ids, (what) => ({ title: "t", body: what, href: "/crm/customers" }));
  assert.deepEqual(
    Object.fromEntries(entries.map((e) => [e.userId, e.body])),
    { [a.id]: "2 customers of yours", [b.id]: "1 customer of yours", [boss.id]: "2 customers with no manager set" },
  );
});

test("somebody the admin adds is told too, and unrelated managers still are not", async () => {
  await bystanders();
  const boss = await person("Boss", [["sales", "manager"]]);
  const added = await person("Added", [["crm", "associate"]]);
  const sm = await person("SM", [["crm", "manager"]]);
  await db.insert(notificationRules).values({ eventKey: "customers.complaint.overdue", slots: {}, extras: [{ kind: "user", userId: added.id }] });
  invalidateNotificationRules();
  await notifyEvent("customers.complaint.overdue", {
    message: { title: "late", body: "", href: "/crm/complaints" },
    to: { managers: [sm.id] },
  });
  const told = (await db.select({ userId: notifications.userId }).from(notifications)).map((r) => r.userId).sort();
  assert.deepEqual(told, [added.id, sm.id].sort());
  void boss;
});

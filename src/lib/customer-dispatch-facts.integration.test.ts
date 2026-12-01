/**
 * The call panel's area, transport name and standing instructions, read from
 * mahekone_test through the real `customerInformation`.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import {
  appAccess,
  customers,
  erpCustomerProfiles,
  places,
  sheetPartyRows,
  sheetSyncRuns,
  users,
} from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { foldName } from "@/lib/customer-rename";
import { customerInformation } from "@/lib/services/customer-info-service";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let caller: typeof users.$inferSelect;
let stranger: typeof users.$inferSelect;

async function makeUser(name: string) {
  const [row] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase()}-${randomUUID().slice(0, 4)}@test.local`,
      phone: testPhone(),
      passwordHash: "x",
      role: "associate",
      initials: name.slice(0, 2).toUpperCase(),
    })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app: "crm", role: "associate" });
  return row;
}

async function makeCustomer(extra: Partial<typeof customers.$inferInsert> = {}) {
  const [row] = await db
    .insert(customers)
    .values({
      id: id("cus"),
      name: `Shop ${randomUUID().slice(0, 6)}`,
      contactPerson: "Ganesh",
      phone: testPhone(),
      city: "Nashik",
      kind: "customer",
      ownerId: caller.id,
      ...extra,
    })
    .returning();
  return row;
}

async function sheetRow(name: string) {
  const syncId = id("sync");
  await db
    .insert(sheetSyncRuns)
    .values({ id: syncId, source: "party", spreadsheetId: "test", tabTitle: "Sales Party", mode: "reconcile" });
  await db.insert(sheetPartyRows).values({
    id: id("prow"),
    syncId,
    rowNumber: 2,
    partyName: name,
    partyKey: foldName(name),
    raw: {},
    rowHash: randomUUID(),
    area: "Sheet area",
    standingInstructions: "Sheet note",
    transportDetail: "Sheet carrier",
  });
}

async function pinArea(source: string) {
  const [place] = await db
    .insert(places)
    .values({ id: id("plc"), kind: "area", name: "Map area", key: randomUUID() } as typeof places.$inferInsert)
    .returning();
  return { resolvedAreaId: place.id, placeSource: source };
}

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run against mahekone_test (`npm run test:db`).");
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table sheet_party_rows, sheet_sync_runs, erp_customer_profiles, app_access, customers, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  caller = await makeUser("Caller");
  stranger = await makeUser("Stranger");
  setTestUser(caller);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("call panel dispatch facts", () => {
  test("saved values are read, and the sheet does not override them", async () => {
    const c = await makeCustomer({ area: "Saved area" });
    await db
      .insert(erpCustomerProfiles)
      .values({ customerId: c.id, standingInstructions: "Saved note", transporter: "Saved carrier" });
    await sheetRow(c.name);
    assert.deepEqual((await customerInformation(c.id))?.dispatch, {
      standingInstructions: { value: "Saved note", source: "saved" },
      area: { value: "Saved area", source: "saved" },
      transportName: { value: "Saved carrier", source: "saved" },
    });
  });

  test("blanks fall back to the sheet, and nothing is written back", async () => {
    const c = await makeCustomer(await pinArea("gps"));
    await sheetRow(c.name);
    const facts = (await customerInformation(c.id))!.dispatch;
    assert.deepEqual(facts.standingInstructions, { value: "Sheet note", source: "sheet" });
    assert.deepEqual(facts.area, { value: "Sheet area", source: "sheet" });
    assert.deepEqual(facts.transportName, { value: "Sheet carrier", source: "sheet" });

    const [stored] = await db.select().from(customers).where(eq(customers.id, c.id));
    assert.equal(stored.area, null);
    assert.equal((await db.select().from(erpCustomerProfiles)).length, 0);
  });

  test("a renamed customer is still found under the sheet's name", async () => {
    const c = await makeCustomer({ sheetName: "Old Sheet Name" });
    await sheetRow("Old Sheet Name");
    assert.equal((await customerInformation(c.id))!.dispatch.area?.value, "Sheet area");
  });

  test("the map answers for a GPS pin, and not for a geocoded guess", async () => {
    const pinned = await makeCustomer(await pinArea("gps"));
    assert.deepEqual((await customerInformation(pinned.id))!.dispatch.area, { value: "Map area", source: "map" });
    const guessed = await makeCustomer(await pinArea("geocode"));
    assert.equal((await customerInformation(guessed.id))!.dispatch.area, null);
  });

  test("a lead with nothing anywhere answers nothing", async () => {
    const lead = await makeCustomer({ kind: "lead" });
    assert.deepEqual((await customerInformation(lead.id))!.dispatch, {
      standingInstructions: null,
      area: null,
      transportName: null,
    });
  });

  test("somebody outside the book is still refused", async () => {
    const c = await makeCustomer({ area: "Saved area" });
    setTestUser(stranger);
    await assert.rejects(() => customerInformation(c.id));
  });
});

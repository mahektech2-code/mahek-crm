/**
 * The call panel's area, transport name and standing instructions, read from
 * mahekone_test through the real `customerInformation`.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import postgres from "postgres";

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

async function sheetRow(name: string, extra: Partial<typeof sheetPartyRows.$inferInsert> = {}) {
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
    ...extra,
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

  test("blanks fall back to a confirmed sheet row, and nothing is written back", async () => {
    const c = await makeCustomer(await pinArea("gps"));
    await sheetRow(c.name, { mobileNo: c.phone.replace(/\D/g, "").slice(-10) });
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

  const hidden = { standingInstructions: null, transportName: null };
  const unverified = { value: "Sheet area", source: "sheet_unverified" };

  test("name only: the area, unverified; transport and instructions hidden", async () => {
    const c = await makeCustomer();
    await sheetRow(c.name);
    assert.deepEqual((await customerInformation(c.id))!.dispatch, { ...hidden, area: unverified });
  });

  test("a matching GST number confirms; a different one rejects the row", async () => {
    const ok = await makeCustomer({ gstin: "27ABCDE1234F1Z5" });
    await sheetRow(ok.name, { gstNumber: "27ABCDE1234F1Z5" });
    assert.equal((await customerInformation(ok.id))!.dispatch.transportName?.source, "sheet");

    const wrong = await makeCustomer({ gstin: "27ZZZZZ9999Z9Z9" });
    await sheetRow(wrong.name, {
      gstNumber: "27ABCDE1234F1Z5",
      mobileNo: wrong.phone.replace(/\D/g, "").slice(-10),
    });
    assert.deepEqual((await customerInformation(wrong.id))!.dispatch, { ...hidden, area: null });
  });

  test("two customers of one name are shown neither's sheet row", async () => {
    const a = await makeCustomer({ name: "Twin Traders", gstin: "27ABCDE1234F1Z5" });
    const b = await makeCustomer({ name: "  twin   traders " });
    await sheetRow(a.name, { gstNumber: "27ABCDE1234F1Z5" });
    for (const c of [a, b]) {
      assert.deepEqual((await customerInformation(c.id))!.dispatch, { ...hidden, area: null });
    }
  });

  test("a name another customer holds as its sheet name is shared", async () => {
    const c = await makeCustomer({ name: "New Corner Shop" });
    await makeCustomer({ name: "Renamed Since", sheetName: "New Corner Shop" });
    await sheetRow(c.name);
    assert.equal((await customerInformation(c.id))!.dispatch.area, null);
  });

  test("two rows, under the current and the sheet name, are ambiguous", async () => {
    const c = await makeCustomer({ sheetName: "Earlier Name" });
    await sheetRow(c.name);
    await sheetRow("Earlier Name");
    assert.equal((await customerInformation(c.id))!.dispatch.area, null);
  });

  test("a mobile another shop also carries does not confirm", async () => {
    const c = await makeCustomer();
    await makeCustomer({ phone: c.phone });
    await sheetRow(c.name, { mobileNo: c.phone.replace(/\D/g, "").slice(-10) });
    assert.deepEqual((await customerInformation(c.id))!.dispatch, { ...hidden, area: unverified });
  });

  test("the production report reaches the same verdicts, and writes nothing", async () => {
    const ten = (p: string) => p.replace(/\D/g, "").slice(-10);
    const confirmed = await makeCustomer({ gstin: "27ABCDE1234F1Z5" });
    await sheetRow(confirmed.name, { gstNumber: "27ABCDE1234F1Z5" });
    const byMobile = await makeCustomer();
    await sheetRow(byMobile.name, { mobileNo: ten(byMobile.phone) });
    const nameOnly = await makeCustomer();
    await sheetRow(nameOnly.name);
    const conflict = await makeCustomer({ gstin: "27ZZZZZ9999Z9Z9" });
    await sheetRow(conflict.name, { gstNumber: "27ABCDE1234F1Z5" });
    const twin = await makeCustomer({ name: "Twin Traders" });
    const other = await makeCustomer({ name: "twin  traders" });
    await sheetRow(twin.name);
    await db.insert(erpCustomerProfiles).values({ customerId: twin.id, transporter: "Unlisted Carrier" });

    type Line = { section: string; detail: string; customer_id: string | null; item: string; kind: string; customers: number };
    // Its own connection: the script opens a read-only transaction, as it does on the droplet.
    const one = postgres(process.env.DATABASE_URL!, { max: 1 });
    const results = (await one.unsafe(readFileSync("scripts/report-dispatch-mapping.sql", "utf8")).simple()) as unknown as Line[][];
    await one.end();
    const lines = results.find((r) => r.length)!;

    const review = new Map(lines.filter((l) => l.section === "2 review").map((l) => [l.customer_id, l.detail]));
    assert.equal(review.get(confirmed.id), undefined);
    assert.equal(review.get(byMobile.id), undefined);
    assert.equal(review.get(nameOnly.id), "name_only");
    assert.equal(review.get(conflict.id), "gst_conflict");
    assert.equal(review.get(twin.id), "ambiguous_shared_name");
    assert.equal(review.get(other.id), "ambiguous_shared_name");

    const count = (item: string, detail: string) =>
      lines.find((l) => l.section === "1 counts" && l.item === item && l.detail === detail)?.customers ?? 0;
    assert.equal(count("2 transport", "from sheet"), 2);
    assert.equal(count("1 area", "from sheet - unverified"), 1);
    assert.equal(count("2 transport", "saved"), 1);
    assert.deepEqual(lines.filter((l) => l.section === "3 saved").map((l) => l.customer_id), [twin.id]);
    assert.ok(lines.some((l) => l.section === "4 carrier" && l.detail === "Unlisted Carrier"));

    // The app agrees about the one that matters most.
    assert.equal((await customerInformation(byMobile.id))!.dispatch.transportName?.source, "sheet");
    assert.equal((await db.select().from(erpCustomerProfiles)).length, 1);
  });

  test("somebody outside the book is still refused", async () => {
    const c = await makeCustomer({ area: "Saved area" });
    setTestUser(stranger);
    await assert.rejects(() => customerInformation(c.id));
  });
});

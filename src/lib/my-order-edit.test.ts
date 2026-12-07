/**
 * A TELECALLER'S TO IS HERS TO CHANGE UNTIL ACCOUNTS DECIDE IT, and the server
 * says so whatever a stale screen still offers: opening the editor, saving and
 * the open record's "is it still mine to change" all answer from the row.
 *
 *   npm run test:integration
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, customers, erpOrderIntakeLines, erpOrderIntakes, finishedGoods, productBrands, productFormulations, products, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { testPhone } from "@/lib/test-phone";
import { editMyToAction, loadMyToAction, myTosClosedAction } from "@/lib/actions/my-orders";
import { createIntake } from "@/lib/erp/order-hub";

const tag = randomUUID().slice(0, 6);
const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

let taker: typeof users.$inferSelect;
let skuId = "";
let customerId = "";

const linesOf = async (intakeId: string) =>
  (await db.select().from(erpOrderIntakeLines).where(eq(erpOrderIntakeLines.intakeId, intakeId))).map((l) => Number(l.qtyCans));

async function takeTo() {
  const r = await createIntake(taker.id, {
    origin: "crm",
    orderDate: "2026-11-10",
    billingId: customerId,
    deliveryId: null,
    takenById: taker.id,
    lines: [{ skuId, qtyCans: 6, ratePaise: 10000 }],
  } as Parameters<typeof createIntake>[1]);
  return r.id;
}

describe("a telecaller edits her own TO until Accounts decide it", () => {
  before(async () => {
    assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run `npm run test:db` first.");
    [taker] = await db
      .insert(users)
      .values({ id: id("usr"), name: "Edit Taker", email: `edit.taker.${tag}@oe.test`, phone: testPhone(), passwordHash: "x", role: "associate", initials: "ET" })
      .returning();
    await db.insert(appAccess).values({ id: id("aca"), userId: taker.id, app: "crm", role: "associate" });
    const [f] = await db.insert(productFormulations).values({ id: id("pf"), slug: `oe-${tag}`, name: `OE ${tag}` }).returning();
    const [b] = await db.insert(productBrands).values({ id: id("pb"), name: `OE brand ${tag}`, slug: `oe-b-${tag}`, formulationId: f.id }).returning();
    const [fg] = await db.insert(finishedGoods).values({ id: id("fg"), brandId: b.id, formulationId: f.id, slug: `oe-fg-${tag}`, name: `OE 1 L ${tag}`, millilitres: 1000 }).returning();
    const [p] = await db.insert(products).values({ id: id("prd"), name: `OE Thinner 1 L ${tag} (Loose)`, finishedGoodId: fg.id, brandId: b.id, formulationId: f.id, cansPerBox: 1, millilitresPerCan: 1000, active: true }).returning();
    skuId = p.id;
    [{ id: customerId }] = await db
      .insert(customers)
      .values({ id: id("cus"), name: `OE Shop ${tag}`, contactPerson: "R", phone: testPhone(), city: "Nagpur", kind: "customer", ownerId: taker.id, salesAmId: taker.id })
      .returning({ id: customers.id });
    setTestUser(taker);
  });
  /* The pool is closed or the process never exits: CI's shard 1 sat an hour on this file after its last test passed. */
  after(async () => {
    setTestUser(null);
    await db.$client.end();
  });

  test("while it waits for Accounts, it opens and saves", async () => {
    const intakeId = await takeTo();
    assert.ok((await loadMyToAction(intakeId)).ok);
    const saved = await editMyToAction({ intakeId, lines: [{ skuId, qtyCans: 9 }] });
    assert.ok(saved.ok, saved.ok ? "" : saved.error);
    assert.deepEqual(await linesOf(intakeId), [9]);
    const closed = await myTosClosedAction([intakeId]);
    assert.ok(closed.ok && closed.data === false);
  });

  test("once it has its order number, it neither opens nor saves", async () => {
    const intakeId = await takeTo();
    await db.update(erpOrderIntakes).set({ status: "verified", orderNo: 990001 }).where(eq(erpOrderIntakes.id, intakeId));
    for (const res of [await loadMyToAction(intakeId), await editMyToAction({ intakeId, lines: [{ skuId, qtyCans: 99 }] })]) {
      assert.ok(!res.ok);
      assert.match(res.error, /has its order number \(990001\)/);
      assert.equal(res.code, "rule_violation");
    }
    assert.deepEqual(await linesOf(intakeId), [6]);
    const closed = await myTosClosedAction([intakeId]);
    assert.ok(closed.ok && closed.data === true);
  });
});

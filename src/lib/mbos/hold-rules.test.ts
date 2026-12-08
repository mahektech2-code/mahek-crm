import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { heldAnswer, heldDependency, splitBatch } from "./hold-rules";
import type { SyncItem } from "./types";

const item = (entityId: string, dependsOn: string[] = []): SyncItem => ({
  queueId: `q_${entityId}`,
  entityType: "order",
  entityId,
  op: "create",
  idempotencyKey: `${entityId}:create:h`,
  clientCreatedAt: 0,
  dependsOn,
  payload: {},
});

test("a held record is answered accepted under the handset's own id, so no phone keeps it", () => {
  const a = heldAnswer(item("mbos_order_1"), 42);
  assert.deepEqual(a, { queueId: "q_mbos_order_1", status: "accepted", serverId: "mbos_order_1", serverReceivedAt: 42 });
});

test("a record waiting on a held one is held behind it, and so is what waits on THAT, in one batch", () => {
  const visit = item("mbos_visit_1", ["mbos_customer_1"]);
  const order = item("mbos_order_1", ["mbos_visit_1"]);
  const payment = item("mbos_payment_1", ["mbos_order_1"]);
  const other = item("mbos_order_2", ["cus_office"]);
  const { send, holdBehind } = splitBatch([visit, order, payment, other], new Set(["mbos_customer_1"]));
  assert.deepEqual(send.map((i) => i.entityId), ["mbos_order_2"]);
  assert.deepEqual(
    holdBehind.map((h) => [h.item.entityId, h.behind]),
    [
      ["mbos_visit_1", "mbos_customer_1"],
      ["mbos_order_1", "mbos_visit_1"],
      ["mbos_payment_1", "mbos_order_1"],
    ],
  );
});

test("nothing held, nothing held back", () => {
  const { send, holdBehind } = splitBatch([item("a", ["b"])], new Set());
  assert.equal(send.length, 1);
  assert.equal(holdBehind.length, 0);
  assert.equal(heldDependency(item("a", ["x", "b"]), new Set(["b"])), "b");
});

test("the phone's own door holds refusals; the rules' function still refuses", () => {
  const route = readFileSync(new URL("../../app/api/mbos/sync/route.ts", import.meta.url), "utf8");
  assert.match(route, /ingestHoldingRefusals\(auth\.principal, items\)/);
  assert.doesNotMatch(route, /await ingestSyncBatch\(/);
});

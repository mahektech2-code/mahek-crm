import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { heldAnswer, heldDependency, plainHeldMessage, saveFailureCause, saveFailureMessage, retryKind, shouldHoldRetry, splitBatch } from "./hold-rules";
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


/* ═══════════════════════════════════════════ a retry that never comes good */

const RULES = { holdAfterServerErrors: 4, holdMissingParentHours: 24 };
const NOW = Date.UTC(2026, 11, 8, 6, 0);

test("a save that throws is held on the fourth failure in a row, not before", () => {
  const f = (failures: number) => ({ kind: "server_error" as const, failures, firstFailedAt: new Date(NOW) });
  assert.equal(shouldHoldRetry(f(3), NOW, RULES), false);
  assert.equal(shouldHoldRetry(f(4), NOW, RULES), true);
  /* Below the six tries an older phone makes before it gives up on its own. */
  assert.ok(RULES.holdAfterServerErrors < 6);
});

test("a missing parent is ordinary for minutes and held only after the hours AND the tries", () => {
  const f = (failures: number, hoursAgo: number) => ({
    kind: "dependency_missing" as const,
    failures,
    firstFailedAt: new Date(NOW - hoursAgo * 3_600_000),
  });
  assert.equal(shouldHoldRetry(f(50, 2), NOW, RULES), false, "two hours is a batch behind, not lost");
  assert.equal(shouldHoldRetry(f(2, 30), NOW, RULES), false, "one stray resend a day later is not enough");
  assert.equal(shouldHoldRetry(f(4, 24), NOW, RULES), true);
});

test("only dependency_missing is a missing parent; every other retry is the server failing", () => {
  assert.equal(retryKind("dependency_missing"), "dependency_missing");
  assert.equal(retryKind("server_error"), "server_error");
  /* Older servers spelt a thrown save `validation`. */
  assert.equal(retryKind("validation"), "server_error");
  assert.equal(retryKind(undefined), "server_error");
});

/* ═══════════════════════════════════════════ what a person reads */

const thrown = (cause: Record<string, unknown>) =>
  Object.assign(new Error('Failed query: insert into "mbos_travel_legs" ("id") values ($1) params: mbos_leg_1,Prajapathi Hardware Store'), {
    cause: Object.assign(new Error("duplicate key value"), cause),
  });

test("a save that threw never shows the statement or its values", () => {
  const dup = thrown({ code: "23505", constraint_name: "mbos_travel_legs_one_open_per_user" });
  assert.equal(
    saveFailureMessage(dup),
    "The server could not save this yet (mbos_travel_legs_one_open_per_user). It will be tried again.",
  );
  assert.doesNotMatch(saveFailureCause(dup), /insert into|Prajapathi/);
  assert.match(
    saveFailureMessage(thrown({ code: "23503", constraint_name: "mbos_travel_legs_odometer_end_photo_id_attachments_id_fk" })),
    /photograph has not reached the office/,
  );
  assert.equal(saveFailureMessage(new Error("Failed query: select 1")), "The server could not save this yet. It will be tried again.");
});

test("a sentence stored with the statement in it is read without it", () => {
  const stored =
    "The server failed to save this 4 times in a row, so it was taken off the phone and kept here. Last error: The server could not save this yet: Failed query: insert into \"x\" values ($1)\nparams: mbos_leg_1,A shop. It will be tried again.";
  assert.equal(
    plainHeldMessage(stored),
    "The server failed to save this 4 times in a row, so it was taken off the phone and kept here. Last error: The server could not save this yet. It will be tried again.",
  );
  assert.equal(plainHeldMessage("Kolkata is outside your area."), "Kolkata is outside your area.");
});

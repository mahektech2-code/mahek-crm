import test from "node:test";
import assert from "node:assert/strict";
import { bonusStepRefusal, type BonusStatus } from "./bonus";

const b = (status: BonusStatus, approvedById: string | null = null) => ({ status, addedById: "hr", approvedById });

test("whoever added a bonus cannot decide it, and whoever approved it cannot pay it", () => {
  assert.equal(bonusStepRefusal(b("waiting"), "approve", "owner"), null);
  assert.match(bonusStepRefusal(b("waiting"), "approve", "hr") ?? "", /You added/);
  assert.equal(bonusStepRefusal(b("approved", "owner"), "pay", "accounts"), null);
  assert.match(bonusStepRefusal(b("approved", "owner"), "pay", "owner") ?? "", /You approved/);
});

test("nothing is paid before approval, and a finished bonus takes no step", () => {
  assert.match(bonusStepRefusal(b("waiting"), "pay", "accounts") ?? "", /before it is paid/);
  for (const s of ["paid", "rejected", "cancelled"] as const)
    for (const step of ["approve", "reject", "pay", "cancel"] as const) assert.ok(bonusStepRefusal(b(s), step, "x"), `${step} on ${s}`);
});

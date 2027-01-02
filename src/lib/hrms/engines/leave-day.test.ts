import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withLeaveReturned } from "./leave-day";

const req = { id: "a", days: 3, paid: 2, unpaid: 1 };
const day = (choice: string, date = "2026-12-16") => ({ employeeId: "e", date, leaveRef: "a", choice });

describe("leave given back for a day worked", () => {
  it("returns unpaid days first, then paid", () => {
    const [r] = withLeaveReturned([req], [day("cancel_leave"), day("cancel_leave", "2026-12-17")]);
    assert.equal(r.days, 1);
    assert.equal(r.unpaid, 0);
    assert.equal(r.paid, 1);
    assert.deepEqual(r.returned, ["2026-12-16", "2026-12-17"]);
  });
  it("returns half a day for a half-day change", () => {
    const [r] = withLeaveReturned([{ id: "a", days: 1, paid: 1, unpaid: 0 }], [day("half_leave")]);
    assert.equal(r.days, 0.5);
    assert.equal(r.paid, 0.5);
  });
  it("leaves the request alone where the leave is kept", () => {
    const [r] = withLeaveReturned([req], [day("comp_off")]);
    assert.equal(r.days, 3);
    assert.equal(r.returned, undefined);
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findTallyBill, isOpenRequest, lockedByRequest, partyKey, requestBillingWord, waitTone, waitedMinutes, waitedText, type TallyBillCandidate } from "./bill-request";
import { billingOf } from "./order-flow";

describe("the bill requested step", () => {
  it("only requested and in progress hold the order", () => {
    assert.equal(isOpenRequest("requested"), true);
    assert.equal(isOpenRequest("in_progress"), true);
    for (const s of ["billed", "sent_back", "withdrawn", null, undefined]) assert.equal(isOpenRequest(s), false);
  });

  it("says the word the order shows", () => {
    assert.equal(requestBillingWord("requested"), "Bill Requested");
    assert.equal(requestBillingWord("in_progress"), "Being Made in Tally");
    assert.equal(requestBillingWord("sent_back"), "Sent Back");
    assert.equal(requestBillingWord("withdrawn"), null);
    assert.equal(requestBillingWord(null), null);
  });

  it("locks the order only while the request is open, and says what to do", () => {
    assert.match(lockedByRequest("requested", 12)!, /withdraw the request/);
    assert.match(lockedByRequest("in_progress", 12)!, /send it back/);
    assert.equal(lockedByRequest("sent_back", 12), null);
    assert.equal(lockedByRequest(null, 12), null);
  });

  it("billing words: a request shows until the bill is confirmed, and the bill's own words win after", () => {
    const base = { status: "Ready", billed: false, invoiceCheck: null };
    assert.equal(billingOf(base), "Invoice Pending");
    assert.equal(billingOf({ ...base, request: "requested" }), "Bill Requested");
    assert.equal(billingOf({ ...base, request: "in_progress" }), "Being Made in Tally");
    assert.equal(billingOf({ ...base, request: "sent_back" }), "Sent Back");
    assert.equal(billingOf({ ...base, request: "withdrawn" }), "Invoice Pending");
    assert.equal(billingOf({ ...base, billed: true, invoiceCheck: "Pending", request: "billed" }), "Verification Pending");
    assert.equal(billingOf({ ...base, status: "Cancel", request: "requested" }), null);
  });
});

describe("waiting", () => {
  it("counts whole minutes and never goes negative", () => {
    assert.equal(waitedMinutes(0, 59_999), 0);
    assert.equal(waitedMinutes(0, 130 * 60_000), 130);
    assert.equal(waitedMinutes(10_000, 0), 0);
  });

  it("says it the way the page does", () => {
    assert.equal(waitedText(25), "25 min");
    assert.equal(waitedText(60), "1 h");
    assert.equal(waitedText(130), "2 h 10 min");
    assert.equal(waitedText(27 * 60), "1 d 3 h");
    assert.equal(waitedText(48 * 60), "2 d");
  });

  it("turns amber, then red", () => {
    assert.equal(waitTone(59, 60, 120), "ok");
    assert.equal(waitTone(60, 60, 120), "warn");
    assert.equal(waitTone(120, 60, 120), "late");
    /* A red limit set below the amber one never makes amber unreachable-then-red early. */
    assert.equal(waitTone(70, 60, 30), "late");
    assert.equal(waitTone(50, 60, 30), "ok");
  });
});

describe("spotting the bill in Tally", () => {
  const v = (o: Partial<TallyBillCandidate>): TallyBillCandidate => ({ voucherNumber: "MMI/26-27/2238", voucherDate: "2026-12-04", party: "PATIL TRADERS", amountPaise: 8_644_200, taken: false, ...o });
  const want = { partyNames: ["Patil Traders"], totalPaise: 8_644_200, requestedOn: "2026-12-04", tolerancePaise: 100 };

  it("reads a party name past case, spaces, dots and M/S", () => {
    assert.equal(partyKey("M/S. Patil  Traders"), partyKey("PATIL TRADERS"));
    assert.equal(partyKey("Shree Sai Paints."), "SHREESAIPAINTS");
    assert.equal(partyKey(null), "");
  });

  it("finds the one bill with the same party and total", () => {
    assert.equal(findTallyBill(want, [v({})])?.voucherNumber, "MMI/26-27/2238");
  });

  it("allows the round off either side, and no more", () => {
    assert.ok(findTallyBill(want, [v({ amountPaise: 8_644_250 })]));
    assert.equal(findTallyBill(want, [v({ amountPaise: 8_644_400 })]), null);
  });

  it("matches a name the Tally ledger carries for the customer", () => {
    assert.ok(findTallyBill({ ...want, partyNames: ["Patil Traders Kolhapur", "PATIL TRADERS"] }, [v({})]));
  });

  it("never offers a bill already on another order, an older one, or one with no number", () => {
    assert.equal(findTallyBill(want, [v({ taken: true })]), null);
    assert.equal(findTallyBill(want, [v({ voucherDate: "2026-12-02" })]), null);
    assert.ok(findTallyBill(want, [v({ voucherDate: "2026-12-03" })]), "the day before still counts — a bill made late the evening before");
    assert.equal(findTallyBill(want, [v({ voucherNumber: null })]), null);
  });

  it("does not guess between two that fit", () => {
    assert.equal(findTallyBill(want, [v({}), v({ voucherNumber: "MMI/26-27/2240" })]), null);
  });

  it("a different party is not this bill", () => {
    assert.equal(findTallyBill(want, [v({ party: "Patil Hardware" })]), null);
  });
});

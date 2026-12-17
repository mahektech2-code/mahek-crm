import { test } from "node:test";
import assert from "node:assert/strict";
import { amountEditProblems, billProblems, editRefusal, freightBillName, inFreightMonth, invoiceDates, invoiceDatesText, lineEligibility, markPaidRefusal, paiseFromRupees, shareCommonAmount, singleInvoiceDate, splitBill, staleShares, undoPaymentRefusal } from "./freight-bill";

test("the PRD's own example: ₹1,000 over 500 L is ₹2 a litre, and the shares are the bill", () => {
  const r = splitBill(100000, [
    { orderId: "a", litres: 100 },
    { orderId: "b", litres: 150 },
    { orderId: "c", litres: 250 },
  ]);
  assert.ok(r.ok);
  assert.equal(r.totalLitres, 500);
  assert.equal(r.costPerLitrePaise, 200);
  assert.deepEqual(
    r.rows.map((x) => x.amountPaise),
    [20000, 30000, 50000],
  );
});

test("a rate that does not divide evenly still adds up to the bill to the paisa", () => {
  const r = splitBill(400000, [
    { orderId: "a", litres: 400 },
    { orderId: "b", litres: 360 },
    { orderId: "c", litres: 110 },
    { orderId: "d", litres: 630 },
    { orderId: "e", litres: 370 },
  ]);
  assert.ok(r.ok);
  assert.equal(
    r.rows.reduce((a, x) => a + x.amountPaise, 0),
    400000,
  );
});

test("only Paid freight is a company expense", () => {
  assert.deepEqual(lineEligibility({ freightTerm: "Paid", litres: 10, takenBy: null }), { ok: true });
  assert.equal(lineEligibility({ freightTerm: "To Pay", litres: 10, takenBy: null }).ok, false);
  assert.equal(lineEligibility({ freightTerm: "to-pay", litres: 10, takenBy: null }).ok, false);
  assert.equal(lineEligibility({ freightTerm: "TBB", litres: 10, takenBy: null }).ok, false);
  assert.equal(lineEligibility({ freightTerm: null, litres: 10, takenBy: null }).ok, false);
});

test("a line already on another bill, or with no litres, cannot be ticked", () => {
  const taken = lineEligibility({ freightTerm: "Paid", litres: 10, takenBy: "TB-4 · LR 1" });
  assert.ok(!taken.ok && taken.kind === "taken" && /TB-4/.test(taken.why));
  const none = lineEligibility({ freightTerm: "Paid", litres: 0, takenBy: null });
  assert.ok(!none.ok && none.kind === "no_litres");
});

test("rupees as typed become paise, and nonsense is refused", () => {
  assert.equal(paiseFromRupees("1,000"), 100000);
  assert.equal(paiseFromRupees("₹ 1000.5"), 100050);
  assert.equal(paiseFromRupees("0"), 0);
  assert.equal(paiseFromRupees("0.00"), 0);
  assert.equal(paiseFromRupees(""), null);
  assert.equal(paiseFromRupees("-5"), null);
  assert.equal(paiseFromRupees("ten"), null);
  assert.equal(paiseFromRupees("1.234"), null);
});

test("a bill needs its number, date, transporter, vehicle, amount and at least one line", () => {
  const ok = { lrNo: "88213", billDate: "2026-11-02", transporter: "Shree Ganesh", vehicleNo: "MH04", dispatchOn: "2026-11-02", amountPaise: 100000, orderIds: ["a"] };
  assert.deepEqual(billProblems(ok, "2026-11-13"), {});
  assert.deepEqual(billProblems({ ...ok, vehicleNo: "" }, "2026-11-13"), {});
  const bad = billProblems({ ...ok, lrNo: " ", amountPaise: null, orderIds: [], billDate: "2026-12-01" }, "2026-11-13");
  assert.deepEqual(Object.keys(bad).sort(), ["amount", "billDate", "lrNo", "orderIds"]);
});

test("a bill of ₹0 is allowed, and a missing or negative amount still is not", () => {
  const ok = { lrNo: "88213", billDate: "2026-11-02", transporter: "Shree Ganesh", vehicleNo: "MH04", dispatchOn: "2026-11-02", amountPaise: 0, orderIds: ["a"] };
  assert.deepEqual(billProblems(ok, "2026-11-13"), {});
  assert.deepEqual(Object.keys(billProblems({ ...ok, amountPaise: null }, "2026-11-13")), ["amount"]);
  assert.deepEqual(Object.keys(billProblems({ ...ok, amountPaise: -1 }, "2026-11-13")), ["amount"]);
  assert.deepEqual(Object.keys(billProblems({ ...ok, amountPaise: 10.5 }, "2026-11-13")), ["amount"]);
  /* Shared over its lines, ₹0 is ₹0 on every one, and the litres are still counted. */
  const s = splitBill(0, [{ orderId: "a", litres: 30 }, { orderId: "b", litres: 70 }]);
  assert.ok(s.ok);
  if (s.ok) {
    assert.deepEqual(s.rows.map((r) => [r.id, r.litres, r.amountPaise]), [["a", 30, 0], ["b", 70, 0]]);
    assert.equal(s.totalLitres, 100);
    assert.equal(s.costPerLitrePaise, 0);
  }
  /* A line with no litres still stops the split, whatever the amount. */
  assert.equal(splitBill(0, [{ orderId: "a", litres: 0 }]).ok, false);
  /* A non-zero bill splits exactly as before. */
  const n = splitBill(1001, [{ orderId: "a", litres: 1 }, { orderId: "b", litres: 2 }]);
  assert.ok(n.ok);
  if (n.ok) assert.equal(n.rows.reduce((a, r) => a + r.amountPaise, 0), 1001);
});

test("a split goes stale when a line's litres, freight or dispatch change", () => {
  const stored = [
    { orderId: "a", litres: 120 },
    { orderId: "b", litres: 50 },
    { orderId: "c", litres: 30 },
    { orderId: "d", litres: 10 },
  ];
  const now = new Map([
    ["a", { orderId: "a", litres: 110, freightTerm: "Paid", gone: false }],
    ["b", { orderId: "b", litres: 50, freightTerm: "Paid", gone: false }],
    ["c", { orderId: "c", litres: 30, freightTerm: "To Pay", gone: false }],
  ]);
  const s = staleShares(stored, now);
  assert.deepEqual(
    s.map((x) => [x.orderId, x.why]),
    [
      ["a", "litres"],
      ["c", "not_paid"],
      ["d", "gone"],
    ],
  );
});

test("a share stored at two decimals is not stale against its own three-decimal litres (M10)", () => {
  /* A 375 ml can: the split stores what splitBill returns, 0.38. */
  const split = splitBill(1000, [{ orderId: "a", litres: 0.375 }, { orderId: "b", litres: 1.125 }]);
  assert.ok(split.ok);
  const stored = split.rows.map((r) => ({ orderId: r.id, litres: r.litres }));
  assert.deepEqual(stored.map((r) => r.litres), [0.38, 1.13]);
  const now = new Map([
    ["a", { orderId: "a", litres: 0.375, freightTerm: "Paid", gone: false }],
    ["b", { orderId: "b", litres: 1.125, freightTerm: "Paid", gone: false }],
  ]);
  assert.deepEqual(staleShares(stored, now), []);
  assert.equal(markPaidRefusal("pending", staleShares(stored, now).length), null);
  /* A real correction still shows. */
  now.set("a", { orderId: "a", litres: 0.5, freightTerm: "Paid", gone: false });
  assert.deepEqual(staleShares(stored, now).map((x) => x.why), ["litres"]);
});

test("a paid bill cannot be edited; a stale one cannot be paid; only a manager undoes a payment", () => {
  assert.equal(editRefusal("pending"), null);
  assert.match(editRefusal("paid") ?? "", /Undo the payment/);
  assert.equal(markPaidRefusal("pending", 0), null);
  assert.match(markPaidRefusal("pending", 1) ?? "", /Split it again/);
  assert.match(markPaidRefusal("paid", 0) ?? "", /already paid/);
  assert.match(undoPaymentRefusal("paid", false) ?? "", /manager/);
  assert.equal(undoPaymentRefusal("paid", true), null);
  assert.match(undoPaymentRefusal("pending", true) ?? "", /paid bill/);
});

test("a bill is named by its number and its LR", () => {
  assert.equal(freightBillName(1041, "88213"), "TB-1041 · LR 88213");
});

test("a bill's invoice dates: one, a range, years apart, and the missing ones counted per sales bill", () => {
  const line = (orderId: string, billNo: string | null, invoiceDate: string | null) => ({ orderId, billNo, invoiceDate });
  const text = (...l: ReturnType<typeof line>[]) => invoiceDatesText(invoiceDates(l));
  assert.equal(text(line("a", "M/1", "2026-10-30"), line("b", "M/2", "2026-10-30")), "30 Oct");
  assert.equal(text(line("a", "M/1", "2026-11-03"), line("b", "M/2", "2026-10-30")), "30 Oct – 3 Nov");
  assert.equal(text(line("a", "M/1", "2026-12-30"), line("b", "M/2", "2027-01-03")), "30 Dec 2026 – 3 Jan 2027");
  assert.equal(text(line("a", "M/1", "2026-10-30"), line("b", "M/2", null), line("c", "m/2", null)), "30 Oct · 1 missing");
  assert.equal(text(line("a", "M/1", null), line("b", null, null)), "—");
  assert.deepEqual(invoiceDates([line("a", "M/1", null), line("b", null, null)]), { from: null, to: null, missing: 2 });
});

test("Enter the bill shows a sales invoice date only where the bills share one", () => {
  const line = (orderId: string, billNo: string | null, invoiceDate: string | null) => ({ orderId, billNo, invoiceDate });
  assert.equal(singleInvoiceDate([line("a", "MMI/26-27/1602", "2026-10-01")]), "2026-10-01");
  assert.equal(singleInvoiceDate([line("a", "M/1", "2026-10-01"), line("b", "m/1 ", "2026-10-01"), line("c", "M/2", "2026-10-01")]), "2026-10-01");
  assert.equal(singleInvoiceDate([line("a", "M/1", "2026-10-01"), line("b", "M/2", "2026-10-03")]), null, "different dates: nobody picks one for the user");
  assert.equal(singleInvoiceDate([line("a", "M/1", "2026-10-01"), line("b", "M/2", null)]), null, "an undated bill is not assumed to share the other's date");
  assert.equal(singleInvoiceDate([line("a", null, null)]), null);
  assert.equal(singleInvoiceDate([]), null);
});

test("a dispatch paid on the old tab cannot be paid again", () => {
  assert.match(markPaidRefusal("pending", 0, true)!, /already paid/);
  assert.equal(markPaidRefusal("pending", 0, false), null);
});

test("a common amount over five LRs: shares follow litres and add up to the paisa", () => {
  const rows = [["9868", 30], ["9867", 360], ["09994", 70], ["0993", 40], ["240", 30]].map(([id, litres]) => ({ id: String(id), label: `LR ${id}`, litres: litres as number }));
  const r = shareCommonAmount(1000000, rows);
  assert.ok(r.ok);
  assert.deepEqual(rows.map((x) => r.shares.get(x.id)), [56604, 679245, 132075, 75472, 56604]);
  assert.equal([...r.shares.values()].reduce((a, b) => a + b, 0), 1000000);
});

test("a common amount that does not divide still adds up exactly, for awkward totals", () => {
  for (const total of [1, 2, 3, 99999, 100001, 123457]) {
    const rows = [{ id: "a", label: "a", litres: 33 }, { id: "b", label: "b", litres: 33 }, { id: "c", label: "c", litres: 34 }];
    const r = shareCommonAmount(total, rows);
    assert.ok(r.ok);
    assert.equal([...r.shares.values()].reduce((a, b) => a + b, 0), total);
  }
});

test("a common amount names the LR with no eligible litres and refuses to split", () => {
  const r = shareCommonAmount(50000, [{ id: "a", label: "LR 1", litres: 10 }, { id: "b", label: "LR 2", litres: 0 }, { id: "c", label: "LR 3", litres: null }]);
  assert.ok(!r.ok);
  assert.match(r.reason, /LR 2, LR 3 have no eligible litres/);
});

test("a common amount needs an amount and a row", () => {
  assert.ok(!shareCommonAmount(null, [{ id: "a", label: "a", litres: 5 }]).ok);
  assert.ok(!shareCommonAmount(0, [{ id: "a", label: "a", litres: 5 }]).ok);
  assert.ok(!shareCommonAmount(1000, []).ok);
});

test("one LR gets the whole common amount", () => {
  const r = shareCommonAmount(77777, [{ id: "a", label: "a", litres: 12.5 }]);
  assert.ok(r.ok);
  assert.equal(r.shares.get("a"), 77777);
});

test("correcting an amount needs a different positive amount and a reason", () => {
  assert.deepEqual(amountEditProblems(48000, 60000, "keyed wrong"), {});
  assert.match(amountEditProblems(60000, 60000, "keyed wrong").amount, /already has/);
  assert.match(amountEditProblems(null, 60000, "keyed wrong").amount, /Enter the amount/);
  assert.match(amountEditProblems(0, 60000, "keyed wrong").amount, /Enter the amount/);
  assert.match(amountEditProblems(48000, 60000, "  ").reason, /Say why/);
  assert.match(amountEditProblems(48000, 60000, "ab").reason, /Say why/);
});

test("the corrected amount is split by litres to the paisa, like the original", () => {
  const lines = [
    { orderId: "a", litres: 40 },
    { orderId: "b", litres: 30 },
    { orderId: "c", litres: 17 },
  ];
  const was = splitBill(60000, lines);
  const now = splitBill(48000, lines);
  assert.ok(was.ok && now.ok);
  assert.deepEqual(was.rows.map((r) => r.amountPaise), [27586, 20690, 11724]);
  assert.deepEqual(now.rows.map((r) => r.amountPaise), [22069, 16552, 9379]);
  assert.equal(now.rows.reduce((a, r) => a + r.amountPaise, 0), 48000);
});

test("the month calendar: invoice date decides, the fallback day only where no invoice date is recorded", () => {
  assert.ok(inFreightMonth(null, [null], "2026-10-04"));
  assert.ok(inFreightMonth("2026-11", ["2026-11-30"], "2026-12-01"));
  assert.ok(!inFreightMonth("2026-12", ["2026-11-30"], "2026-12-01"));
  assert.ok(inFreightMonth("2026-12", ["2026-11-30", "2026-12-02"], "2026-12-03"));
  assert.ok(inFreightMonth("2026-12", [null], "2026-12-01"));
  assert.ok(!inFreightMonth("2026-11", [], "2026-12-01"));
});

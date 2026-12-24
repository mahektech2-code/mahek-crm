import test from "node:test";
import assert from "node:assert/strict";
import { billPrefix, compareReceipts, receiptHint, type OurReceipt, type ReceiptRules, type TallyReceipt } from "./tally-receipts";

const R: ReceiptRules = { tolerancePaise: 500, sameDays: 7, nearDays: 3 };
let n = 0;
const t = (amountPaise: number, date: string, customerId: string | null = "kwality", over: Partial<TallyReceipt> = {}): TallyReceipt => ({ key: `t${++n}`, company: "MAHEK", date, party: "P", amountPaise, customerId, bank: "HDFC", isCash: false, reference: null, ...over });
const o = (amountPaise: number, date: string, customerId = "kwality", over: Partial<OurReceipt> = {}): OurReceipt => ({ id: `r${++n}`, customerId, date, amountPaise, mode: "Bank transfer", status: "confirmed", company: "MAHEK", ...over });
const one = (tally: TallyReceipt[], ours: OurReceipt[]) => compareReceipts(tally, ours, R);

test("the same money within the week is a match, and Tally's rounding is not a difference", () => {
  const [r] = one([t(3727800, "2026-10-24")], [o(3727796, "2026-10-29")]);
  assert.equal(r.status, "match");
  assert.equal(one([t(1000000, "2026-10-01")], [o(1000000, "2026-10-09")]).filter((x) => x.status === "match").length, 0);
});

test("two equal payments each take the nearest one", () => {
  const [a, b] = [t(500000, "2026-10-01"), t(500000, "2026-10-06")];
  const [x, y] = [o(500000, "2026-10-06"), o(500000, "2026-10-01")];
  const rows = one([a, b], [x, y]);
  assert.equal(rows.find((r) => r.key === a.key)!.ours[0].id, y.id);
  assert.equal(rows.find((r) => r.key === b.key)!.ours[0].id, x.id);
});

test("a receipt entered here in parts counts as one", () => {
  const rows = one([t(9000000, "2026-11-10")], [o(5000000, "2026-11-10"), o(3000000, "2026-11-11"), o(1000000, "2026-11-09")]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "match");
  assert.equal(rows[0].ours.length, 3);
});

test("100 times too big is found, comes first, and beats a nearer amount", () => {
  const rows = one([t(1000000, "2026-12-20", "geeta"), t(3727800, "2026-10-24", "elite")], [o(372779600, "2026-10-24", "elite"), o(3000000, "2026-10-24", "elite")]);
  assert.equal(rows[0].hundred, true);
  assert.equal(rows[0].status, "differs");
  assert.equal(rows[0].diffPaise, 372779600 - 3727800);
});

test("another amount within three days differs; nothing near is not entered", () => {
  const rows = one([t(14074000, "2026-12-15", "gmp"), t(1070600, "2026-12-22", "geeta")], [o(13977500, "2026-12-15", "gmp"), o(1070600, "2026-11-01", "geeta")]);
  assert.equal(rows.find((r) => r.tally?.customerId === "gmp")!.status, "differs");
  assert.equal(rows.find((r) => r.tally?.customerId === "gmp")!.diffPaise, -96500);
  assert.equal(rows.find((r) => r.tally?.customerId === "geeta")!.status, "missing");
  assert.equal(rows.filter((r) => r.status === "only_here").length, 1);
});

test("the same money on one other customer is pointed at; on two it is not guessed", () => {
  const at = (ours: OurReceipt[]) => one([t(993300, "2026-12-19", "rangwala")], ours).find((r) => r.tally)!.status;
  assert.equal(at([o(993300, "2026-12-19", "carcolor")]), "elsewhere");
  assert.equal(at([o(993300, "2026-12-19", "carcolor"), o(993300, "2026-12-20", "other")]), "missing");
});

test("money reported here and waiting is said, so it is not entered twice", () => {
  const rows = one([t(500000, "2026-12-10")], [o(500000, "2026-12-09", "kwality", { status: "reported" })]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "missing");
  assert.ok(rows[0].waiting);
});

test("an adjustment or a credit note is not money, on either side", () => {
  assert.deepEqual(one([], [o(100, "2026-12-01", "x", { mode: "Credit note" }), o(100, "2026-12-01", "x", { mode: "Adjustment" })]), []);
});

test("the hint while typing: 100 times, a different amount near the day, and silence otherwise", () => {
  const waiting = [t(4378200, "2026-12-11")];
  assert.equal(receiptHint(waiting, { amountPaise: 437820000, receivedAt: "2026-12-24" }, R)?.kind, "hundred");
  assert.equal(receiptHint(waiting, { amountPaise: 4000000, receivedAt: "2026-12-12" }, R)?.kind, "differs");
  assert.equal(receiptHint(waiting, { amountPaise: 4378200, receivedAt: "2026-12-11" }, R), null);
  assert.equal(receiptHint(waiting, { amountPaise: 4000000, receivedAt: "2026-12-24" }, R), null);
  assert.equal(receiptHint([], { amountPaise: 4000000, receivedAt: "2026-12-24" }, R), null);
});

test("a bill's books are told by its first word, whatever the year", () => {
  assert.equal(billPrefix("MMI/25-26/0999"), "MMI");
  assert.equal(billPrefix(" m/26-27/12"), "M");
});

test("a payment entered from a Tally receipt is that receipt, on whichever customer it went", () => {
  const unlinked = t(1000000, "2026-12-02", null);
  const rows = one([unlinked], [o(1000000, "2026-12-02", "raj", { enteredFor: unlinked.key }), o(1000000, "2026-12-02", "other")]);
  assert.equal(rows.find((r) => r.tally)!.status, "match");
  assert.equal(rows.find((r) => r.tally)!.ours[0].customerId, "raj");
});

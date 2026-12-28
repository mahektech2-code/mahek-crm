import test from "node:test";
import assert from "node:assert/strict";
import { linkSuppliers, settleSupplier, withoutRecorded, type SettleBill } from "./tally-suppliers";

test("a supplier is linked by bills of the same number and money, never by name or one coincidence", () => {
  const v = (number: string, party: string, amountPaise: number) => ({ number, party, amountPaise });
  const p = (supplierId: string, billNo: string | null, amountPaise: number) => ({ supplierId, billNo, amountPaise });
  const links = linkSuppliers(
    [p("garnet", "GCC000677", 18408000), p("garnet", "GCC 000648", 23836000), p("garnet", "1234", 500), p("ganesh", "101", 100000), p("once", "777", 5000), p("tie", "801", 1), p("tie", "802", 1), p("none", null, 1)],
    [v("GCC000677", "Garnet Chemical Corporation", 18408000), v("GCC000648", "Garnet Chemical Corporation", 23836000), v("1234", "J M Impex", 900000), v("777", "Someone", 5000), v("801", "A", 1), v("802", "B", 1)],
  );
  assert.deepEqual([...links], [["garnet", "Garnet Chemical Corporation"]]);
});

const pay = (key: string, date: string, amountPaise: number) => ({ key, date, amountPaise, isCash: false, reference: null });
const bill = (id: string, date: string | null, amountPaise: number, x: Partial<SettleBill> = {}): SettleBill => ({ id, ref: id, date, amountPaise, paidPaise: 0, skip: false, waiting: false, ...x });
const run = (bills: SettleBill[], payments: ReturnType<typeof pay>[], owedPaise: number, over = {}) =>
  new Map(settleSupplier({ bills, payments, owedPaise, booksFrom: "2026-04-01", openingOwedPaise: 0, tolerancePaise: 100, ...over }).map((r) => [r.id, r]));
const left = (m: ReturnType<typeof run>) => Object.fromEntries([...m.values()].map((r) => [r.id, r.leftPaise]));

test("a payment of a bill's exact amount paid that bill, and the older one stays owed", () => {
  const r = run([bill("a", "2026-10-30", 100_000), bill("b", "2026-11-05", 184_080)], [pay("1", "2026-12-18", 184_080)], 100_000);
  assert.deepEqual(left(r), { a: 100_000, b: 0 });
  assert.deepEqual(r.get("b")!.lines.map((l) => [l.key, l.amountPaise]), [["1", 184_080]]);
});

test("a lump covers several bills oldest first, the last of them in part, and what is left is Tally's balance", () => {
  const r = run([bill("a", "2026-05-01", 100_000), bill("b", "2026-06-01", 100_000), bill("c", "2026-07-01", 100_000)], [pay("1", "2026-07-10", 90_000), pay("2", "2026-07-20", 60_000)], 150_000);
  assert.deepEqual(left(r), { a: 0, b: 50_000, c: 100_000 });
  assert.deepEqual(r.get("a")!.lines.map((l) => [l.key, l.amountPaise]), [["1", 90_000], ["2", 10_000]]);
  assert.deepEqual(r.get("b")!.lines.map((l) => [l.key, l.amountPaise]), [["2", 50_000]]);
});

test("a bill Tally does not have yet, or a person kept back, is left alone; a recorded payment stands", () => {
  const r = run([bill("a", "2026-05-01", 100_000, { paidPaise: 40_000 }), bill("kept", "2026-05-02", 5_000, { skip: true }), bill("new", "2026-12-01", 70_000, { waiting: true })], [], 0);
  assert.deepEqual(left(r), { a: 0, kept: 5_000, new: 70_000 });
  assert.deepEqual(r.get("a")!.lines, [{ key: null, date: null, amountPaise: 60_000, isCash: false, reference: null }], "no payment explains it: Tally's balance does");
});

test("last year's bills past what Tally opened owing were paid, newest covered first", () => {
  const bills = [bill("jan", "2026-01-10", 1000), bill("feb", "2026-02-10", 1000), bill("mar", "2026-03-10", 1000), bill("may", "2026-05-01", 1000)];
  assert.deepEqual(left(run(bills, [], 999_999, { openingOwedPaise: 1500 })), { jan: 0, feb: 1000, mar: 1000, may: 1000 });
});

test("money within the tolerance neither opens nor half-pays a bill", () => {
  assert.deepEqual(left(run([bill("a", "2026-05-01", 100_000)], [], 99_950)), { a: 100_000 });
  assert.deepEqual(left(run([bill("a", "2026-05-01", 100_000)], [], 60)), { a: 0 });
});

test("a payment a person recorded is not Tally's to spend again", () => {
  const { left: l, unseen } = withoutRecorded([pay("1", "2026-12-18", 500_000), pay("2", "2026-12-01", 500_000)], [{ date: "2026-12-16", amountPaise: 500_000 }, { date: "2026-12-20", amountPaise: 7_000 }], 100);
  assert.deepEqual(l.map((p) => p.key), ["2"]);
  assert.deepEqual(unseen, [{ date: "2026-12-20", amountPaise: 7_000 }]);
});

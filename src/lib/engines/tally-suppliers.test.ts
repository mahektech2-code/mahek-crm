import test from "node:test";
import assert from "node:assert/strict";
import { linkSuppliers, settleSupplier } from "./tally-suppliers";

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
const bill = (id: string, date: string | null, amountPaise: number) => ({ id, ref: id, date, amountPaise });
const run = (bills: ReturnType<typeof bill>[], payments: ReturnType<typeof pay>[], over = {}) => new Map(settleSupplier({ bills, payments, booksFrom: "2026-04-01", openingOwedPaise: 0, tolerancePaise: 100, ...over }).map((r) => [r.id, r]));

test("a bill is ticked by a payment of its amount after its date, once", () => {
  const r = run([bill("a", "2026-10-30", 184080), bill("b", "2026-11-05", 184080), bill("c", "2026-12-04", 166380)], [pay("1", "2026-12-18", 184080), pay("2", "2026-11-03", 166380)]);
  assert.equal(r.get("a")!.payment?.key, "1");
  assert.equal(r.get("b")!.payment, null, "one payment settles one bill");
  assert.equal(r.get("c")!.payment, null);
  assert.equal(r.get("c")!.earlier, "2026-11-03");
});

test("last year's bills are old only past what Tally opened owing, newest covered first", () => {
  const bills = [bill("jan", "2026-01-10", 1000), bill("feb", "2026-02-10", 1000), bill("mar", "2026-03-10", 1000), bill("may", "2026-05-01", 1000), bill("nodate", null, 1000)];
  const r = run(bills, [], { openingOwedPaise: 1500 });
  assert.deepEqual([...r.values()].filter((x) => x.old).map((x) => x.id), ["jan"]);
  assert.deepEqual([...run(bills, []).values()].filter((x) => x.old).map((x) => x.id).sort(), ["feb", "jan", "mar"]);
});

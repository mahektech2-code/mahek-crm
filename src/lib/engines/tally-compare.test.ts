import { test } from "node:test";
import assert from "node:assert/strict";
import { compareDebtors, compareSales, linkParties, matchKey, seriesOf, summariseSales, tallyNumberOf } from "./tally-compare";

test("a bill's line suffix folds back onto its Tally number, and only that", () => {
  assert.equal(tallyNumberOf("MMI/26-27/1067/2"), "MMI/26-27/1067");
  assert.equal(tallyNumberOf("MMI/26-27/1067"), "MMI/26-27/1067");
  assert.equal(tallyNumberOf(" mmi/26-27/0001 "), "MMI/26-27/0001");
  assert.equal(tallyNumberOf("M/26-27/12"), "M/26-27/12");
  assert.equal(seriesOf("MMI/26-27/1067"), "MMI/26-27/");
});

const v = (number: string, date: string, amountPaise: number, party = "SHOP A") => ({ guid: number, number, date, party, amountPaise });
const b = (billNo: string, billDate: string, amount: number, customerId = "c1") => ({ billNo, billDate, amount, customerId, customerName: "Shop A" });

test("sales: match, amount, date, and each side alone", () => {
  const rows = compareSales({
    from: "2026-04-01",
    tolerancePaise: 100,
    vouchers: [
      v("MMI/26-27/0001", "2026-04-01", 100000),
      v("MMI/26-27/0002", "2026-04-02", 200000),
      v("MMI/26-27/0003", "2026-04-03", 300000),
      v("MMI/26-27/0004", "2026-04-04", 400000),
    ],
    bills: [
      b("MMI/26-27/0001", "2026-04-01", 100050), // within a rupee
      b("MMI/26-27/0002", "2026-04-02", 150000),
      b("MMI/26-27/0003", "2026-04-05", 300000),
      b("MMI/26-27/0005", "2026-04-06", 500000),
    ],
  });
  const by = Object.fromEntries(rows.map((r) => [r.number, r]));
  assert.equal(by["MMI/26-27/0001"].status, "match");
  assert.equal(by["MMI/26-27/0002"].status, "amount");
  assert.equal(by["MMI/26-27/0002"].diffPaise, 50000);
  assert.equal(by["MMI/26-27/0003"].status, "date");
  assert.equal(by["MMI/26-27/0004"].status, "only_tally");
  assert.equal(by["MMI/26-27/0005"].status, "only_mahekone");
  const s = summariseSales(rows);
  assert.equal(s.match.count, 1);
  assert.equal(s.amount.paise, 50000);
  // Newest first.
  assert.equal(rows[0].number, "MMI/26-27/0005");
});

test("sales: padding is not a difference — 001982 here is Tally's 1982", () => {
  assert.equal(matchKey("MMI/26-27/001982"), "MMI/26-27/1982");
  assert.equal(matchKey("MMI/26-27/0001"), "MMI/26-27/1");
  assert.equal(matchKey("MMI/26-27/0"), "MMI/26-27/0");
  const rows = compareSales({
    from: "2026-04-01",
    tolerancePaise: 100,
    vouchers: [v("MMI/26-27/1982", "2026-11-06", 100000)],
    bills: [b("MMI/26-27/001982", "2026-11-06", 100000)],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "match");
  assert.equal(rows[0].number, "MMI/26-27/1982");
});

test("sales: a multi-line order's bills sum onto one Tally voucher", () => {
  const rows = compareSales({
    from: "2026-04-01",
    tolerancePaise: 100,
    vouchers: [v("MMI/26-27/1067", "2026-08-01", 300000)],
    bills: [b("MMI/26-27/1067/1", "2026-08-01", 100000), b("MMI/26-27/1067/2", "2026-08-01", 200000)],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "match");
  assert.deepEqual(rows[0].mahek?.bills, ["MMI/26-27/1067/1", "MMI/26-27/1067/2"]);
});

test("sales: a series Tally never uses, or a bill before its books, is not expected there", () => {
  const rows = compareSales({
    from: "2026-04-01",
    tolerancePaise: 100,
    vouchers: [v("MMI/26-27/0001", "2026-04-01", 100000)],
    bills: [b("MMI/26-27/0001", "2026-04-01", 100000), b("M/26-27/0001", "2026-04-02", 5000), b("MMI/25-26/0999", "2026-03-30", 5000), b("MMI/26-27/0000", "2026-03-31", 5000)],
  });
  assert.deepEqual(rows.map((r) => r.number), ["MMI/26-27/0001"]);
});

test("parties link to the customer most of their bills belong to, never on a tie", () => {
  const rows = compareSales({
    from: "2026-04-01",
    tolerancePaise: 100,
    vouchers: [v("X/1", "2026-04-01", 1, "SHOP A"), v("X/2", "2026-04-01", 1, "SHOP A"), v("X/3", "2026-04-01", 1, "SHOP A"), v("X/4", "2026-04-01", 1, "SHOP B"), v("X/5", "2026-04-01", 1, "SHOP B")],
    bills: [b("X/1", "2026-04-01", 1, "c1"), b("X/2", "2026-04-01", 1, "c1"), b("X/3", "2026-04-01", 1, "c2"), b("X/4", "2026-04-01", 1, "c3"), b("X/5", "2026-04-01", 1, "c4")],
  });
  const links = linkParties(rows);
  assert.equal(links.get("SHOP A"), "c1");
  assert.equal(links.has("SHOP B"), false);
});

test("debtors: credit counts as nothing owed; unlinked and ledger-less are said apart", () => {
  const rows = compareDebtors({
    tolerancePaise: 100,
    links: new Map([["SHOP A", "c1"], ["SHOP C", "c3"]]),
    debtors: new Map([
      ["c1", { customerId: "c1", name: "Shop A", outstanding: 50000 }],
      ["c2", { customerId: "c2", name: "Shop B", outstanding: 7000 }],
      ["c3", { customerId: "c3", name: "Shop C", outstanding: 0 }],
    ]),
    ledgers: [
      { guid: "1", name: "SHOP A", parent: "Sundry Debtors", closingPaise: 80000 },
      { guid: "2", name: "SHOP Z", parent: "Sundry Debtors", closingPaise: 9000 },
      { guid: "3", name: "SHOP C", parent: "Sundry Debtors", closingPaise: -4000 },
      { guid: "4", name: "SHOP Q", parent: "Sundry Debtors", closingPaise: 0 },
    ],
  });
  const by = Object.fromEntries(rows.map((r) => [r.party ?? r.customerId, r]));
  assert.equal(by["SHOP A"].status, "differs");
  assert.equal(by["SHOP A"].diffPaise, 30000);
  assert.equal(by["SHOP Z"].status, "not_linked");
  assert.equal(by["SHOP C"].status, "match"); // their credit vs nothing owed here
  assert.equal(by["c2"].status, "no_ledger");
  assert.equal(by["SHOP Q"], undefined); // nothing either side
  assert.equal(rows[0].party, "SHOP A"); // biggest difference first
});

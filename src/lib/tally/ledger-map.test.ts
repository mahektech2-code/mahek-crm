import { test } from "node:test";
import assert from "node:assert/strict";
import { isMoneyLedger, movementsOf, movementTotals, needsPurpose, suggestLedger, type LedgerRole, type MoneyLine, type MoneyVoucher } from "./ledger-map";

const on = (name: string, parent: string, primaryGroup = parent) => {
  const r = suggestLedger({ name, parent, primaryGroup });
  return r.subcategory ?? r.kind;
};

test("the group says what most ledgers are", () => {
  assert.equal(on("SHREE PAINTS", "SUNDRY DEBTORS - Rajasthan", "Sundry Debtors"), "customer");
  assert.equal(on("A CHEMICALS", "Sundry Creditors"), "supplier");
  assert.equal(on("A PERSON - SALARY", "Provision for Salary", "Provisions"), "salary");
  assert.equal(on("A PERSON - ADVANCE", "Loans & Advances (Asset)"), "advance");
  assert.equal(on("A PERSON - LOAN", "Loans & Advances (Asset)"), "loan");
  assert.equal(on("CGST @ 9% on Purchases", "Duties & Taxes"), "tax");
  assert.equal(on("A Partner's Current A/c", "Partners Current A/c", "Capital Account"), "partner");
  assert.equal(on("Suspense A/c.", "Suspense A/c"), "unknown");
  for (const g of ["Bank Accounts", "Bank OD A/c", "Cash-in-hand", "Cash-in-Hand"]) assert.ok(isMoneyLedger({ primaryGroup: g }), g);
  assert.ok(!isMoneyLedger({ primaryGroup: "Deposits (Asset)" }));
});

test("an expense's name says which subcategory, the narrow reading first", () => {
  const exp = (n: string) => on(n, "Indirect Expenses");
  assert.equal(exp("INSURANCE - TRUCK @ 18% GST"), "EXP-14-05");
  assert.equal(exp("INSURANCE CHARGES - EMPLOYEES"), "EXP-11-01");
  assert.equal(exp("REPAIRS & MAINTENANCE - TRUCK @ 5%"), "EXP-14-06");
  assert.equal(exp("Repairs & Maintenance"), "EXP-03-07");
  assert.equal(exp("FASTAG TOLL CHARGES"), "EXP-14-01");
  assert.equal(exp("CGST BANK CHARGES"), "EXP-20-01");
  assert.equal(exp("BANK INTEREST ON TRUCK LOAN"), "EXP-20-04");
  assert.equal(exp("TRANSPORTATION CHARGES - LOCAL"), "EXP-13-03");
  assert.equal(exp("WATER CHARGES"), "EXP-01-02");
  assert.equal(exp("INCOME TAX"), "tax");
  assert.equal(exp("Depreciation"), "unknown");
  /* What its name does not say is left to a person, never put under Miscellaneous. */
  assert.deepEqual(suggestLedger({ name: "SUNDRY EXPENSES", parent: "Indirect Expenses", primaryGroup: "Indirect Expenses" }), { kind: "expense", subcategory: null });
});

test("a creditor kept for expenses is the expense it is paid for", () => {
  assert.equal(on("A LANDLORD - OFFICE RENT", "SUNDRY CREDITORS - EXP", "Sundry Creditors"), "EXP-02-01");
  assert.equal(on("IRCTC, DELHI", "SUNDRY CREDITORS - EXP", "Sundry Creditors"), "EXP-12-04");
  assert.equal(on("Bisleri International Pvt Ltd", "SUNDRY CREDITORS - EXP", "Sundry Creditors"), "EXP-22-03");
});

const v = (guid: string): MoneyVoucher => ({ guid, date: "2026-12-01", type: "Payment", number: "1", alterId: 1 });
const l = (voucherGuid: string, ledgerName: string, amountPaise: number, isMoney = false): MoneyLine => ({ voucherGuid, ledgerGuid: ledgerName, ledgerName, amountPaise, isMoney, reference: null, clearedOn: null, narration: null });
const roles: Record<string, LedgerRole> = { Rent: { kind: "expense", subcategory: "EXP-02-01" }, Charges: { kind: "expense", subcategory: "EXP-20-01" }, Shop: { kind: "customer", subcategory: null } };
const roleOf = (g: string | null) => roles[g ?? ""] ?? { kind: "unknown" as const, subcategory: null };

test("a receipt, a payment and a transfer with its charge", () => {
  const ms = movementsOf(
    [v("in"), v("out"), v("move"), v("odd")],
    [
      l("in", "HDFC", 50000, true), l("in", "Shop", -50000),
      l("out", "HDFC", -22000, true), l("out", "Rent", 22000),
      l("move", "HDFC", -100500, true), l("move", "Cash", 100000, true), l("move", "Charges", 500),
      l("odd", "Cash", -700, true), l("odd", "Suspense", 700),
    ],
    roleOf,
  );
  assert.equal(ms.length, 5, "a transfer is one entry on each account");
  assert.deepEqual(ms.map((m) => m.transfer), [false, false, true, true, false]);
  assert.deepEqual(ms[2].other.map((o) => [o.ledger, o.kind]), [["Cash", "money"], ["Charges", "expense"]]);
  assert.deepEqual(movementTotals(ms), { inPaise: 50000, outPaise: 22000 + 500 + 700, transferPaise: 100000 }, "a transfer is counted once and only its charge is spending");
  assert.deepEqual(ms.map(needsPurpose), [false, false, false, false, true]);
});

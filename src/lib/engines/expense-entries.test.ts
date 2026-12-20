import { test } from "node:test";
import assert from "node:assert/strict";
import { areaOf, expenseProblems, expenseTotals, looksSame, mayUse, statusOf, type ExpenseInput, type SubcategoryRule } from "./expense-entries";

const sub: SubcategoryRule = { code: "EXP-12-05", name: "Flight", categoryCode: "EXP-12", category: "Travel", departments: ["sales", "accounts", "admin"], billRequired: false, descriptionRequired: false, guidance: null };
const x: ExpenseInput = { requestKey: "k", date: "2026-12-10", company: "mahek", department: "Sales", subcategory: sub.code, amountPaise: 500000, description: "", payee: "", forEmployeeId: null, billNo: "", paidBy: "unpaid", reference: "", files: [], separate: false };
const fields = (over: Partial<ExpenseInput>, s: SubcategoryRule | undefined = sub, files = 0) => expenseProblems({ ...x, ...over }, s, "2026-12-21", files).map((p) => p.field);

test("an unpaid expense is a whole expense", () => assert.deepEqual(fields({}), []));

test("what the category asks for is asked for, and nothing else is", () => {
  assert.deepEqual(fields({}, { ...sub, billRequired: true }), ["files"]);
  assert.deepEqual(fields({}, { ...sub, billRequired: true }, 1), []);
  assert.deepEqual(fields({}, { ...sub, descriptionRequired: true }), ["description"]);
  assert.deepEqual(expenseProblems({ ...x, amountPaise: 0, date: "2026-12-22", company: "", paidBy: "" }, undefined, "2026-12-21", 0).map((p) => p.field), ["amount", "date", "company", "paidBy", "subcategory"]);
});

test("a department uses the categories the workbook gives it; one the workbook has no word for uses any", () => {
  assert.deepEqual(fields({ department: "Production" }), ["subcategory"]);
  assert.ok(mayUse(sub, null) && mayUse(sub, "Legal") && mayUse({ departments: [] }, "Production"));
  assert.deepEqual(["Accounts", "Human Resources", "HR", "Logistic", "Sales & Marketing", "Factory", "administation", "Three"].map(areaOf), ["accounts", "hr", "hr", "logistics", "sales", "production", "admin", null]);
});

test("the same money on the same day is the same expense, unless two bills say otherwise", () => {
  const a = { date: "2026-12-10", amountPaise: 100, billNo: "A/12" };
  assert.ok(looksSame(a, { ...a, billNo: "a-12" }));
  assert.ok(looksSame(a, { ...a, billNo: null }));
  assert.ok(!looksSame(a, { ...a, billNo: "A/13" }));
  assert.ok(!looksSame(a, { ...a, date: "2026-12-11" }));
});

test("a cancelled expense counts nowhere", () => {
  const t = expenseTotals([
    { status: "submitted", paidBy: "unpaid", amountPaise: 100 },
    { status: "returned", paidBy: "employee", amountPaise: 20 },
    { status: "cancelled", paidBy: "bank", amountPaise: 3 },
  ]);
  assert.deepEqual(t, { n: 2, paise: 120, unpaidPaise: 100, employeePaise: 20, returned: 1 });
  assert.equal(statusOf({ status: "submitted", paidBy: "bank" }).label, "Not checked yet", "saying it was paid is not proof");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  advanceEmi,
  bankFile,
  computeSalary,
  csvCell,
  cycleOf,
  daysInSalaryMonth,
  lateHalfDays,
  lineNet,
  openRunMonth,
  payDateOf,
  professionalTax,
  runJournal,
  runStepRefusal,
  runTotals,
  salaryBlock,
  salaryMonth,
  type PayrollCfg,
  type RunLine,
  type SalaryInput,
} from "./payroll";

/* The salary (spec §10.1), against the configuration's shipped defaults — the
   source's rates, caps and slabs. Money is paise throughout. */

const CFG: PayrollCfg = {
  pfRatePercent: 12,
  pfCapPaise: 180000,
  employerPfExtraPercent: 1,
  esicEmployeePercent: 0.75,
  esicEmployerPercent: 3.25,
  esicCeilingPaise: 2100000,
  februaryDays: 28,
  ptSlabs: { female: [{ upToPaise: 2500000, pt: 0 }], male: [{ upToPaise: 750000, pt: 0 }, { upToPaise: 1000000, pt: 17500 }], rest: 20000, february: 30000 },
  lateBands: [[25, 5], [20, 4], [15, 3], [10, 2], [5, 1]],
};

/** A whole September worked, nothing else: every figure below varies one thing. */
function input(over: Partial<SalaryInput> = {}): SalaryInput {
  return {
    month: "2026-09",
    salaryPaise: 3000000,
    conveyancePaise: 0,
    otherSalaryPaise: 0,
    pfApplies: true,
    gender: "Male",
    fullDays: 30,
    halfDays: 0,
    pendingCheckouts: 0,
    lateCount: 0,
    paidLeave: 0,
    unpaidLeave: 0,
    leaveDays: 0,
    holidaysInsideLeave: 0,
    officialHolidays: 0,
    compDays: 0,
    incentivePaise: 0,
    advanceDeductionPaise: 0,
    ...over,
  };
}

test("the salary month is always the month before the salary date (A15)", () => {
  assert.equal(salaryMonth("2026-10-05"), "2026-09");
  assert.equal(salaryMonth("2026-01-31"), "2025-12");
});

test("February pays on the configured days (A08); other months on their own", () => {
  assert.equal(daysInSalaryMonth("2026-02", CFG), 28);
  assert.equal(daysInSalaryMonth("2028-02", CFG), 28);
  assert.equal(daysInSalaryMonth("2028-02", { februaryDays: 29 }), 29);
  assert.equal(daysInSalaryMonth("2026-09", CFG), 30);
  assert.equal(daysInSalaryMonth("2026-10", CFG), 31);
});

test("employee PF is 12% of half the basic, capped at ₹1,800; employer adds 1% uncapped", () => {
  const low = computeSalary(input({ salaryPaise: 2000000 }), CFG);
  assert.equal(low.basicPaise, 2000000);
  assert.equal(low.pfPaise, 120000);
  assert.equal(low.employerPfPaise, 120000 + 10000);

  const high = computeSalary(input({ salaryPaise: 6000000 }), CFG);
  assert.equal(high.pfPaise, 180000, "₹3,600 would be due; the cap is ₹1,800");
  assert.equal(high.employerPfPaise, 180000 + 30000);
});

test("no PF and no ESIC when the employee is not PF/ESIC applicable", () => {
  const f = computeSalary(input({ salaryPaise: 1500000, pfApplies: false }), CFG);
  assert.equal(f.pfPaise, 0);
  assert.equal(f.esicPaise, 0);
  assert.equal(f.employerPfPaise, 0);
  assert.equal(f.employerEsicPaise, 0);
  assert.equal(f.ctcPaise, f.grossPaise);
});

test("ESIC applies only while gross is strictly below ₹21,000", () => {
  const under = computeSalary(input({ salaryPaise: 2000000 }), CFG);
  assert.equal(under.esicPaise, 15000);
  assert.equal(under.employerEsicPaise, 65000);
  assert.equal(under.ctcPaise, 2000000 + 130000 + 65000);

  const at = computeSalary(input({ salaryPaise: 2100000 }), CFG);
  assert.equal(at.esicPaise, 0);
  assert.equal(at.employerEsicPaise, 0);
});

test("professional tax: female slab, male slabs, and February", () => {
  const pt = (gross: number, gender: string, month = "2026-09") => professionalTax(gross, gender, month, CFG.ptSlabs);
  assert.equal(pt(2500000, "Female"), 0);
  assert.equal(pt(2500100, "Female"), 20000);
  assert.equal(pt(2500100, "Female", "2026-02"), 30000);
  assert.equal(pt(750000, "Male"), 0);
  assert.equal(pt(750100, "Male"), 17500);
  assert.equal(pt(1000000, "Male"), 17500);
  assert.equal(pt(1000100, "Male"), 20000);
  assert.equal(pt(1000100, "Male", "2026-02"), 30000);
  assert.equal(pt(1000100, "", "2026-09"), 20000, "an unrecorded gender takes the male slabs");
});

test("late check-ins become half-days by band", () => {
  const b = CFG.lateBands;
  assert.deepEqual([0, 4, 5, 9, 10, 14, 15, 19, 20, 24, 25, 40].map((n) => lateHalfDays(n, b)), [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
  const f = computeSalary(input({ lateCount: 10 }), CFG);
  assert.equal(f.lateHalfDays, 2);
  assert.equal(f.lateDeductionPaise, 100000, "half a day of ₹1,000 a day, twice");
});

test("attendance count and the days reconciliation", () => {
  const f = computeSalary(
    input({ fullDays: 20, halfDays: 2, officialHolidays: 4, paidLeave: 2, unpaidLeave: 1, leaveDays: 3, holidaysInsideLeave: 1, compDays: 1 }),
    CFG,
  );
  /* 20 + 2 ÷ 2 + 4 + 2 − 1 − 1 */
  assert.equal(f.attendanceCount, 25);
  /* 20 + 2 + 3 + 4 − 1 − 1 of 30 */
  assert.equal(f.accounted, 27);
  assert.equal(f.missingDays, 3);
  assert.equal(salaryBlock(f), "3 days of 30 are not covered by attendance, leave or holidays. Check the month's attendance and leave before preparing the salary.");
  assert.equal(f.basicPaise, 2500000);
  assert.equal(f.specialPaise, 100000, "one compensation day paid as special allowance");
});

test("a month that reconciles is not blocked; a pending check-out is", () => {
  const whole = computeSalary(input({ fullDays: 26, officialHolidays: 4 }), CFG);
  assert.equal(whole.missingDays, 0);
  assert.equal(salaryBlock(whole), null);
  assert.equal(
    salaryBlock(computeSalary(input({ pendingCheckouts: 2 }), CFG)),
    "2 days this month have a check-in with no check-out. Add the check-outs before preparing the salary.",
  );
});

test("gross, deductions and in hand; other payment sits beside in hand (A10)", () => {
  const f = computeSalary(
    input({ salaryPaise: 3000000, conveyancePaise: 300000, otherSalaryPaise: 600000, incentivePaise: 50000, advanceDeductionPaise: 200000, lateCount: 5 }),
    CFG,
  );
  assert.equal(f.conveyancePaise, 300000);
  assert.equal(f.grossPaise, 3000000 + 50000 + 300000);
  assert.equal(f.pfPaise, 180000);
  assert.equal(f.esicPaise, 0);
  assert.equal(f.ptPaise, 20000);
  assert.equal(f.lateDeductionPaise, 50000);
  assert.equal(f.grossDeductionPaise, 200000 + 50000 + 180000 + 20000);
  assert.equal(f.inHandPaise, f.grossPaise - f.grossDeductionPaise);
  assert.equal(f.otherPaymentPaise, 600000);
});

/* ---------------------------------------------------------------- runs */


const CYCLES = [
  { key: "probation", label: "Probation", payDay: 18 },
  { key: "regular", label: "Regular", payDay: 7 },
];
const RULE = { newJoinerCycle: "probation", newJoinerMonths: 6, otherwise: "regular" };

test("a new joiner is paid in the probation cycle until six months at the month's end, then the regular one", () => {
  assert.equal(cycleOf({ joined: "2026-07-01" }, "2026-11", RULE, CYCLES), "probation");
  assert.equal(cycleOf({ joined: "2026-05-30" }, "2026-11", RULE, CYCLES), "regular", "six whole months by 30 November");
  assert.equal(cycleOf({ joined: "2026-06-01" }, "2026-11", RULE, CYCLES), "probation", "a day short of six months");
  assert.equal(cycleOf({ joined: null }, "2026-11", RULE, CYCLES), "regular", "no joining date is not guessed new");
});

test("HR's move wins over the rule, and a cycle that no longer exists falls back to it", () => {
  assert.equal(cycleOf({ joined: "2020-01-01", override: "probation" }, "2026-11", RULE, CYCLES), "probation");
  assert.equal(cycleOf({ joined: "2026-10-01", override: "regular" }, "2026-11", RULE, CYCLES), "regular");
  assert.equal(cycleOf({ joined: "2020-01-01", override: "weekly" }, "2026-11", RULE, CYCLES), "regular");
  assert.equal(cycleOf({ joined: "2020-01-01" }, "2026-11", { ...RULE, otherwise: "gone" }, CYCLES), "probation", "an unknown rule target takes the first cycle");
});

test("a cycle pays its day of the following month, never past the month's end", () => {
  assert.equal(payDateOf({ payDay: 18 }, "2026-11"), "2026-12-18");
  assert.equal(payDateOf({ payDay: 7 }, "2026-12"), "2027-01-07");
  assert.equal(payDateOf({ payDay: 31 }, "2027-01"), "2027-02-28");
});

test("a cycle's screen shows last month until it is paid, then this month", () => {
  assert.equal(openRunMonth("2026-12-17", () => false), "2026-11");
  assert.equal(openRunMonth("2026-12-17", (m) => m === "2026-11"), "2026-12");
});

test("maker, checker and approver are three different people", () => {
  const calc = { status: "Calculated" as const, preparedById: "sneha", checkedById: null };
  assert.equal(runStepRefusal({ status: null, preparedById: null, checkedById: null }, "calculate", "sneha"), null);
  assert.equal(runStepRefusal(calc, "calculate", "sneha"), null, "the maker calculates again while it is unchecked");
  assert.match(runStepRefusal(calc, "check", "sneha")!, /somebody else checks/);
  assert.equal(runStepRefusal(calc, "check", "deepa"), null);
  assert.match(runStepRefusal(calc, "approve", "boss")!, /Accounts checks/);
  const checked = { status: "Checked" as const, preparedById: "sneha", checkedById: "deepa" };
  assert.match(runStepRefusal(checked, "approve", "sneha")!, /You calculated/);
  assert.match(runStepRefusal(checked, "approve", "deepa")!, /You checked/);
  assert.equal(runStepRefusal(checked, "approve", "boss"), null);
  assert.match(runStepRefusal(checked, "calculate", "sneha")!, /Send it back/);
  assert.match(runStepRefusal(checked, "sendBack", "sneha")!, /Calculate it again/);
  assert.equal(runStepRefusal(checked, "sendBack", "boss"), null);
  const approved = { status: "Approved" as const, preparedById: "sneha", checkedById: "deepa" };
  assert.match(runStepRefusal(approved, "sendBack", "boss")!, /reopen it instead/);
  assert.equal(runStepRefusal(approved, "reopen", "sneha"), null);
  assert.equal(runStepRefusal(approved, "pay", "deepa"), null);
  assert.match(runStepRefusal({ ...approved, status: "Paid" }, "reopen", "boss")!, /final/);
});

const line = (over: Partial<RunLine> = {}): RunLine => ({
  daysInMonth: 30,
  attendanceCount: 30,
  grossPaise: 1500000,
  pfPaise: 90000,
  esicPaise: 11300,
  ptPaise: 20000,
  advanceDeductionPaise: 0,
  lateDeductionPaise: 0,
  inHandPaise: 1500000 - 90000 - 11300 - 20000,
  otherPaymentPaise: 0,
  reimbursementPaise: 0,
  employerPfPaise: 105000,
  employerEsicPaise: 48750,
  ctcPaise: 1500000 + 105000 + 48750,
  ...over,
});

test("the register's sums: net is in hand plus what is paid beside it, deductions include the EMI", () => {
  const a = line({ reimbursementPaise: 124000 });
  const b = line({ attendanceCount: 28.5, grossPaise: 1520000, inHandPaise: 1520000 - 91200 - 11400 - 20000 - 150000, pfPaise: 91200, esicPaise: 11400, advanceDeductionPaise: 150000 });
  assert.equal(lineNet(a), 1378700 + 124000);
  const t = runTotals([a, b]);
  assert.equal(t.people, 2);
  assert.equal(t.withLossOfPay, 1);
  assert.equal(t.grossPaise, 3020000);
  assert.equal(t.deductionsPaise, 90000 + 11300 + 20000 + 91200 + 11400 + 20000 + 150000);
  assert.equal(t.reimbursementPaise, 124000);
  assert.equal(t.netPaise, t.grossPaise - t.deductionsPaise + t.reimbursementPaise);
});

test("the journal balances, late deductions off wages, and empty ledgers left out", () => {
  const t = runTotals([line({ reimbursementPaise: 50000, otherPaymentPaise: 20000 }), line({ lateDeductionPaise: 25000, inHandPaise: 1378700 - 25000 })]);
  const L = { salaries: "S", employerPf: "EPF", employerEsic: "EESIC", reimbursements: "R", pfPayable: "PF", esicPayable: "ESIC", ptPayable: "PT", advances: "ADV", net: "NET" };
  const j = runJournal(t, L);
  const dr = j.reduce((a, l) => a + l.debitPaise, 0);
  const cr = j.reduce((a, l) => a + l.creditPaise, 0);
  assert.equal(dr, cr);
  assert.equal(j.find((l) => l.ledger === "S")!.debitPaise, 3000000 - 25000);
  assert.ok(!j.some((l) => l.ledger === "ADV"), "no advance recovered, no advance line");
});

test("the bank file carries whole accounts only, says why for the rest, and pays within the bank by IFSC", () => {
  const { rows, missing } = bankFile(
    [
      { code: "E1", name: "Pooja", accountNumber: "5010 0123 4567", accountLast4: "4567", ifsc: "hdfc0001234", netPaise: 1502700 },
      { code: "E2", name: "Tejas", accountNumber: "001234567890", accountLast4: null, ifsc: "SBIN0004321", netPaise: 1397400 },
      { code: "E3", name: "Kiran", accountNumber: null, accountLast4: "9876", ifsc: "SBIN0004321", netPaise: 1658500 },
      { code: "E4", name: "Arjun", accountNumber: "123456789", accountLast4: null, ifsc: "BAD", netPaise: 1762200 },
      { code: "E5", name: "Nil", accountNumber: "123456789", accountLast4: null, ifsc: "SBIN0004321", netPaise: 0 },
    ],
    "HDFC Bank",
  );
  assert.deepEqual(
    rows.map((r) => [r.code, r.mode, r.accountNumber, r.ifsc]),
    [
      ["E1", "Within bank", "501001234567", "HDFC0001234"],
      ["E2", "NEFT", "001234567890", "SBIN0004321"],
    ],
  );
  assert.deepEqual(missing.map((m) => m.code), ["E3", "E4"]);
  assert.match(missing[0].why, /last four digits \(••••9876\)/);
  assert.match(missing[1].why, /not a valid IFSC/);
});

test("the advance EMI: a request's monthly cut, a hand-given advance whole, nothing once recovered", () => {
  assert.equal(advanceEmi([{ amountPaise: 1500000, recoveredPaise: 0, monthlyPaise: 500000 }]), 500000);
  assert.equal(advanceEmi([{ amountPaise: 1500000, recoveredPaise: 1200000, monthlyPaise: 500000 }]), 300000);
  assert.equal(advanceEmi([{ amountPaise: 800000, recoveredPaise: 300000, monthlyPaise: null }]), 500000);
  assert.equal(advanceEmi([{ amountPaise: 800000, recoveredPaise: 800000, monthlyPaise: null }, { amountPaise: 600000, recoveredPaise: 0, monthlyPaise: 200000 }]), 200000);
});

test("a CSV cell is quoted when it must be and never read as a formula", () => {
  assert.equal(csvCell("Das, Arjun"), '"Das, Arjun"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(csvCell("-1500.50"), "-1500.50");
  assert.equal(csvCell(15027), "15027");
});

test("a month is never paid for more days than it has", () => {
  const f = computeSalary(input({ fullDays: 40 }), CFG);
  assert.equal(f.attendanceCount, 30);
  assert.equal(f.basicPaise, 3000000);
});

test("an advance recovers only what the month's pay can bear: in-hand is never negative", () => {
  const f = computeSalary(input({ salaryPaise: 1000000, pfApplies: false, advanceDeductionPaise: 5000000 }), CFG);
  assert.ok(f.inHandPaise >= 0);
  assert.equal(f.advanceDeductionPaise, f.grossPaise - f.ptPaise);
  assert.equal(f.inHandPaise, 0);
});

test("an advance that fits is recovered whole", () => {
  const f = computeSalary(input({ advanceDeductionPaise: 500000 }), CFG);
  assert.equal(f.advanceDeductionPaise, 500000);
});

test("whoever approved a run never pays it", () => {
  const run = { status: "Approved" as const, preparedById: "u1", checkedById: "u2", approvedById: "u3" };
  assert.match(runStepRefusal(run, "pay", "u3") ?? "", /You approved this run/);
  assert.equal(runStepRefusal(run, "pay", "u4"), null);
  assert.equal(runStepRefusal({ ...run, approvedById: null }, "pay", "u3"), null, "an old run with no recorded approver is not stranded");
});

test("with no Basic set, PF is worked on half the pro-rated gross exactly as before", () => {
  const f = computeSalary(input({ salaryPaise: 3000000 }), CFG);
  assert.equal(f.pfPaise, 180000, "12% of half of 30,000 is 1,800, which is the cap");
  const small = computeSalary(input({ salaryPaise: 1000000 }), CFG);
  assert.equal(small.pfPaise, Math.round((500000 * 12) / 100));
});

test("the admin's Basic is what PF is worked on, pro-rated by the days paid", () => {
  const full = computeSalary(input({ salaryPaise: 2000000, fixedBasicPaise: 800000 }), CFG);
  assert.equal(full.pfPaise, Math.round((800000 * 12) / 100), "12% of a Basic of 8,000");
  const half = computeSalary(input({ salaryPaise: 2000000, fixedBasicPaise: 800000, fullDays: 15 }), CFG);
  assert.equal(half.pfPaise, Math.round((800000 / 30) * 15 * 0.12), "paid for 15 of 30 days, PF on 15 days of Basic");
  const capped = computeSalary(input({ salaryPaise: 5000000, fixedBasicPaise: 4000000 }), CFG);
  assert.equal(capped.pfPaise, 180000, "never above the cap");
  assert.equal(full.employerPfPaise, full.pfPaise + Math.round((800000 * 1) / 100), "the employer's extra is on the same wage");
});

test("PF and ESIC are decided separately once ESIC has its own answer", () => {
  const both = computeSalary(input({ salaryPaise: 1500000 }), CFG);
  assert.ok(both.pfPaise > 0 && both.esicPaise > 0);
  const pfOnly = computeSalary(input({ salaryPaise: 1500000, esicApplies: false }), CFG);
  assert.ok(pfOnly.pfPaise > 0);
  assert.equal(pfOnly.esicPaise, 0);
  const esicOnly = computeSalary(input({ salaryPaise: 1500000, pfApplies: false, esicApplies: true }), CFG);
  assert.equal(esicOnly.pfPaise, 0);
  assert.ok(esicOnly.esicPaise > 0, "an employee outside PF can still be inside ESIC");
  const follow = computeSalary(input({ salaryPaise: 1500000, pfApplies: false }), CFG);
  assert.equal(follow.esicPaise, 0, "left out, ESIC follows PF as it always did");
});

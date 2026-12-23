import "server-only";
import { and, asc, desc, eq, gte, isNull, lt, ne } from "drizzle-orm";
import { db } from "@/db";
import { openId } from "@/lib/hrms/id-seal";
import { employeeReporting, employees, hrmsAdvanceRequests, hrmsAssetAssignments, hrmsAssetStock, hrmsExpenses, hrmsHelp, hrmsLeaveRequests, hrmsSalaries, hrmsUserPowers, hrmsWorkdayClaims, hrmsAttendance, users } from "@/db/schema";
import { holidayApplies } from "../engines/leave";
import { addDaysISO } from "../time";
import { today } from "../server";
import { attendanceRows, holidays } from "./attendance";
import { advanceStanding, type AdvanceStanding } from "./advances";
import { pendingPolicyAcks } from "./policies-register";

/* ---------------------------------------------------------------------------
 * MY HR (Dec 2026): everything one employee needs about themselves, read
 * once. The HRMS home draws it for an associate, and the handset's
 * "My days & pay" reads the same answer, so the web and the phone cannot
 * disagree about a person's leave, pay or advance.
 *
 * Only the person's own rows, and only what they may already see on the
 * HRMS screens: a salary appears once it is PAID (the Salaries tab's rule),
 * never while payroll is still preparing it.
 * ------------------------------------------------------------------------- */

export type MyRequest = { kind: "Leave" | "Help" | "Advance" | "Expense" | "Correction"; id: string; date: string; what: string; status: string; tab: string; amountPaise?: number };
export type MyPayslip = {
  id: string;
  month: string;
  paidOn: string | null;
  inHandPaise: number;
  /** Days paid of the month's days — "30 of 30 days paid". */
  daysPaid: number;
  daysInMonth: number;
  /** What it was made of: basic, conveyance, special, incentive — each 0 when absent. */
  basicPaise: number;
  conveyancePaise: number;
  specialPaise: number;
  incentivePaise: number;
  grossPaise: number;
  pfPaise: number;
  esicPaise: number;
  ptPaise: number;
  advancePaise: number;
  latePaise: number;
  otherPaise: number;
};
export type RecordGap = { key: string; label: string };

/**
 * A document on the record as the person sees it. HR enters every one of
 * these from the paper, so one that is there is one HR has CHECKED; the
 * person cannot change a checked one from the phone, only tell HR.
 */
export type MyDocument = { key: string; label: string; status: "checked" | "missing"; detail: string | null };
export type MyAsset = { id: string; name: string; qty: number; issuedOn: string; status: string };

export type MyHr = {
  /**
   * `reportsTo` is the manager's NAME from the org chart (`employee_reporting`,
   * by id) — the sheet's `reports_to` text only where nobody is on the chart.
   * `department` is the sheet's "Position Type".
   */
  employee: { id: string; name: string; code: string; position: string | null; office: string | null; joined: string | null; reportsTo: string | null; department: string | null };
  today: { checkIn: string | null; checkOut: string | null; field: boolean };
  openDays: number;
  /**
   * Leave TAKEN this year and requests waiting — never a balance. Mahek does
   * not show an employee how many days they have left (the handset's leave
   * screen says why); whether a day is paid is decided on approval.
   */
  leave: { takenThisYear: number; waiting: number };
  /** The newest PAID salary — kept for the web home and older handset bundles. */
  payslip: MyPayslip | null;
  /** Up to six paid months, newest first — the payslip screen's month tabs. */
  payslips: MyPayslip[];
  /** Bank the salary goes to, as "HDFC ••4410" — null until HR has it. */
  bank: string | null;
  /** The advance being repaid: the last month's cut and when it was taken. */
  advanceRepay: { monthlyPaise: number; lastOn: string | null } | null;
  /** The newest advance request still moving (Requested, Verified, Approved). */
  advanceOpen: { id: string; reqNo: string; amountPaise: number; months: number; status: string; appliedOn: string } | null;
  documents: MyDocument[];
  assets: MyAsset[];
  /** Requests not yet decided — the Me tab's "2 open". */
  openRequests: number;
  /** Expense claims still with HR or the manager. */
  claimsWaiting: number;
  /** Whom "Talk to HR" reaches: the first person holding the HR power. */
  hrContact: string | null;
  /** Their work number, for "Call HR" — null when HR has none on the account. */
  hrPhone: string | null;
  /** Published policies they have still to read and acknowledge (`pendingPolicyAcks`). */
  policyAcks: { policyId: string; title: string; version: number }[];
  /** Who they report to on the org chart — the person a punch fix or leave goes to first. */
  managerName: string | null;
  /** The newest salary not yet paid — "being prepared", "approved". */
  salaryInProgress: { month: string; status: string } | null;
  advance: AdvanceStanding | null;
  requests: MyRequest[];
  comingUp: { date: string; label: string; kind: "holiday" | "leave" }[];
  gaps: RecordGap[];
  /** How many of the record's checks are filled: `RECORD_CHECKS` less the gaps. */
  recordChecks: number;
  nominee: { name: string; relation: string | null; mobile: string | null } | null;
  assetsWithMe: number;
};

/** The things a complete record holds — each a gap below when it is missing. */
export const RECORD_CHECKS = 9;

const num = (v: unknown) => (typeof v === "number" ? v : Number(v ?? 0)) || 0;

export async function myHr(employeeId: string): Promise<MyHr | null> {
  const t = today();
  const [e] = await db.select().from(employees).where(eq(employees.id, employeeId));
  if (!e) return null;
  const ahead = addDaysISO(t, 60);
  const recent = addDaysISO(t, -120);
  const [days, open, taken, waiting, salaries, advance, leave, help, adv, exp, claims, hols, assets] = await Promise.all([
    attendanceRows({ employeeIds: [employeeId], from: t, to: t }),
    db.select({ id: hrmsAttendance.id }).from(hrmsAttendance).where(and(eq(hrmsAttendance.employeeId, employeeId), isNull(hrmsAttendance.checkOut), lt(hrmsAttendance.date, t))),
    db
      .select({ days: hrmsLeaveRequests.days, start: hrmsLeaveRequests.startDate })
      .from(hrmsLeaveRequests)
      .where(and(eq(hrmsLeaveRequests.employeeId, employeeId), eq(hrmsLeaveRequests.status, "Approved"), gte(hrmsLeaveRequests.startDate, `${t.slice(0, 4)}-01-01`))),
    db.select({ id: hrmsLeaveRequests.id }).from(hrmsLeaveRequests).where(and(eq(hrmsLeaveRequests.employeeId, employeeId), eq(hrmsLeaveRequests.status, "Waiting"))),
    db.select().from(hrmsSalaries).where(eq(hrmsSalaries.employeeId, employeeId)).orderBy(desc(hrmsSalaries.month)).limit(8),
    advanceStanding(employeeId),
    db.select().from(hrmsLeaveRequests).where(and(eq(hrmsLeaveRequests.employeeId, employeeId), gte(hrmsLeaveRequests.endDate, recent))).orderBy(desc(hrmsLeaveRequests.appliedOn)).limit(10),
    db.select().from(hrmsHelp).where(and(eq(hrmsHelp.employeeId, employeeId), gte(hrmsHelp.date, recent))).orderBy(desc(hrmsHelp.date)).limit(10),
    db.select().from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.employeeId, employeeId)).orderBy(desc(hrmsAdvanceRequests.appliedOn)).limit(10),
    db.select().from(hrmsExpenses).where(and(eq(hrmsExpenses.employeeId, employeeId), eq(hrmsExpenses.payType, "Claim"), gte(hrmsExpenses.date, recent))).orderBy(desc(hrmsExpenses.date)).limit(10),
    db.select().from(hrmsWorkdayClaims).where(and(eq(hrmsWorkdayClaims.employeeId, employeeId), gte(hrmsWorkdayClaims.date, recent))).orderBy(desc(hrmsWorkdayClaims.date)).limit(10),
    holidays(t, ahead),
    db
      .select({ id: hrmsAssetAssignments.id, qty: hrmsAssetAssignments.qty, date: hrmsAssetAssignments.date, status: hrmsAssetAssignments.status, name: hrmsAssetStock.name })
      .from(hrmsAssetAssignments)
      .innerJoin(hrmsAssetStock, eq(hrmsAssetStock.id, hrmsAssetAssignments.stockId))
      .where(and(eq(hrmsAssetAssignments.employeeId, employeeId), ne(hrmsAssetAssignments.status, "Restored")))
      .orderBy(asc(hrmsAssetAssignments.date)),
  ]);
  const [boss] = await db
    .select({ name: employees.name })
    .from(employeeReporting)
    .innerJoin(employees, eq(employees.id, employeeReporting.managerId))
    .where(eq(employeeReporting.employeeId, employeeId))
    .limit(1);
  const hr = await db
    .select({ name: users.name, phone: users.phone })
    .from(hrmsUserPowers)
    .innerJoin(users, eq(users.id, hrmsUserPowers.userId))
    .where(and(eq(hrmsUserPowers.power, "hr"), eq(users.active, true)))
    .orderBy(asc(users.name))
    .limit(1);

  const day = days[0];
  const paidRows = salaries.filter((s) => s.status === "Paid");
  const paid = paidRows[0] ?? null;
  const pending = salaries.find((s) => s.status !== "Paid" && (!paid || s.month > paid.month)) ?? null;
  const slip = (r: (typeof salaries)[number]): MyPayslip => {
    const f = (r.figures ?? {}) as Record<string, unknown>;
    return {
      id: r.id,
      month: r.month,
      paidOn: r.paidOn,
      inHandPaise: r.inHandPaise,
      daysPaid: num(f.accounted),
      daysInMonth: num(f.daysInMonth) || r.daysInMonth || 0,
      basicPaise: num(f.basicPaise),
      conveyancePaise: num(f.conveyancePaise),
      specialPaise: num(f.specialPaise),
      incentivePaise: num(f.incentivePaise),
      grossPaise: num(f.grossPaise),
      pfPaise: num(f.pfPaise),
      esicPaise: num(f.esicPaise),
      ptPaise: num(f.ptPaise),
      advancePaise: r.advanceDeductionPaise,
      latePaise: num(f.lateDeductionPaise),
      otherPaise: num(f.otherPaymentPaise),
    };
  };
  const payslips = paidRows.slice(0, 6).map(slip);
  const lastCut = paidRows.find((r) => r.advanceDeductionPaise > 0) ?? null;
  const moving = adv.find((r) => r.status === "Requested" || r.status === "Verified" || r.status === "Approved") ?? null;
  /* Still waiting on somebody: an advance until it is paid, everything else
     until it is decided. */
  const stillOpen = (r: MyRequest) =>
    r.kind === "Advance" ? /^(requested|verified|approved)$/i.test(r.status) : /^(waiting|requested|pending|open|new|submitted|unverified)?$/i.test(r.status ?? "");

  const requests: MyRequest[] = [
    ...leave.map((r): MyRequest => ({ kind: "Leave", id: r.id, date: r.appliedOn, what: `${r.type} · ${r.days} day${Number(r.days) === 1 ? "" : "s"} from ${r.startDate}`, status: r.status, tab: "leave" })),
    ...help.map((r): MyRequest => ({ kind: "Help", id: r.id, date: r.date, what: r.type, status: r.status, tab: "help" })),
    ...adv.map((r): MyRequest => ({ kind: "Advance", id: r.id, date: r.appliedOn, what: `${r.reqNo} · over ${r.months} months`, status: r.status, tab: "advanceRequests", amountPaise: r.amountPaise })),
    ...exp.map((r): MyRequest => ({ kind: "Expense", id: r.id, date: r.date, what: [r.category, r.particular].filter(Boolean).join(" · ") || "Claim", status: r.verify, tab: "expenses", amountPaise: r.claimPaise ?? undefined })),
    ...claims.map((r): MyRequest => ({ kind: "Correction", id: r.id, date: r.date, what: r.category, status: r.status, tab: "workdayClaims" })),
  ]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 8);

  const comingUp = [
    /* A weekly off is every Sunday — "coming up" is for the days that are news. */
    ...hols.filter((h) => h.category !== "Weekly" && holidayApplies(h, employeeId, e.officeName)).map((h) => ({ date: h.date, label: h.name, kind: "holiday" as const })),
    ...leave
      .filter((r) => r.endDate >= t && (r.status === "Approved" || r.status === "Waiting"))
      .map((r) => ({ date: r.startDate < t ? t : r.startDate, label: `Your ${r.type.toLowerCase()} to ${r.endDate}${r.status === "Waiting" ? " (waiting)" : ""}`, kind: "leave" as const })),
  ]
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 6);

  const gaps: RecordGap[] = [];
  if (!e.personalMobile) gaps.push({ key: "mobile", label: "Personal mobile" });
  if (!e.emergencyContact) gaps.push({ key: "emergency", label: "Emergency contact" });
  if (!e.address) gaps.push({ key: "address", label: "Current address" });
  if (!e.nomineeName) gaps.push({ key: "nominee", label: "Nominee" });
  if (!e.dateOfBirth) gaps.push({ key: "dob", label: "Date of birth" });
  if (!e.bankName || !e.ifscCode || !e.accountNumberLast4) gaps.push({ key: "bank", label: "Bank account for salary" });
  if (!e.panNumber) gaps.push({ key: "pan", label: "PAN" });
  if (!e.aadhaarLast4) gaps.push({ key: "aadhaar", label: "Aadhaar" });
  if (!e.photoAttachmentId && !e.photoPath) gaps.push({ key: "photo", label: "Photo" });

  return {
    employee: { id: e.id, name: e.name, code: e.employeeCode, position: e.position, office: e.officeName, joined: e.dateOfJoining, reportsTo: boss?.name ?? e.reportsTo ?? null, department: e.department ?? null },
    today: { checkIn: day?.checkIn ?? null, checkOut: day?.checkOut ?? null, field: day?.method === "field" },
    openDays: open.length,
    leave: { takenThisYear: Math.round(taken.reduce((a, r) => a + Number(r.days), 0) * 100) / 100, waiting: waiting.length },
    payslip: payslips[0] ?? null,
    payslips,
    bank: e.bankName && e.accountNumberLast4 ? `${e.bankName} ••${e.accountNumberLast4}` : null,
    advanceRepay: lastCut ? { monthlyPaise: lastCut.advanceDeductionPaise, lastOn: lastCut.paidOn } : null,
    advanceOpen: moving ? { id: moving.id, reqNo: moving.reqNo, amountPaise: moving.amountPaise, months: moving.months, status: moving.status, appliedOn: moving.appliedOn } : null,
    documents: [
      { key: "aadhaar", label: "Aadhaar", status: e.aadhaarLast4 ? "checked" : "missing", detail: e.aadhaarLast4 ? `•••• ${e.aadhaarLast4}` : null },
      { key: "pan", label: "PAN", status: e.panNumber ? "checked" : "missing", detail: e.panNumber ? `•••••${(openId(e.panNumber) ?? "").slice(-4)}` : null },
      { key: "bank", label: "Bank account", status: e.bankName && e.ifscCode && e.accountNumberLast4 ? "checked" : "missing", detail: e.bankName && e.accountNumberLast4 ? `${e.bankName} ••${e.accountNumberLast4}` : null },
      { key: "photo", label: "Photo", status: e.photoAttachmentId || e.photoPath ? "checked" : "missing", detail: null },
      { key: "address", label: "Address", status: e.address ? "checked" : "missing", detail: e.address },
    ],
    assets: assets.map((a) => ({ id: a.id, name: a.name, qty: a.qty, issuedOn: a.date, status: a.status })),
    openRequests: requests.filter(stillOpen).length,
    claimsWaiting: exp.filter((r) => !/^(verified|paid|rejected)$/i.test(r.verify ?? "")).length,
    hrContact: hr[0]?.name ?? null,
    hrPhone: hr[0]?.phone ?? null,
    policyAcks: (await pendingPolicyAcks(employeeId)).map((a) => ({ policyId: a.policyId, title: a.title, version: a.version })),
    managerName: boss?.name ?? null,
    salaryInProgress: pending ? { month: pending.month, status: pending.status } : null,
    advance,
    requests,
    comingUp,
    gaps,
    recordChecks: RECORD_CHECKS,
    nominee: e.nomineeName ? { name: e.nomineeName, relation: e.nomineeRelation, mobile: e.nomineeMobile } : null,
    assetsWithMe: assets.reduce((a, x) => a + x.qty, 0),
  };
}

/** The nominee, as the person gives it — the one part of the record they fill in from the handset. */
export async function setMyNominee(employeeId: string, x: { name?: string; relation?: string; mobile?: string }): Promise<{ ok: true } | { ok: false; field: string; error: string }> {
  const name = String(x.name ?? "").trim();
  const relation = String(x.relation ?? "").trim();
  const mobile = String(x.mobile ?? "").replace(/\D/g, "");
  if (!name) return { ok: false, field: "name", error: "Write your nominee’s name" };
  if (!relation) return { ok: false, field: "relation", error: "Say how they are related to you" };
  if (mobile && mobile.length !== 10) return { ok: false, field: "mobile", error: "A mobile number is 10 digits" };
  await db.update(employees).set({ nomineeName: name, nomineeRelation: relation, nomineeMobile: mobile || null, updatedAt: new Date() }).where(eq(employees.id, employeeId));
  return { ok: true };
}

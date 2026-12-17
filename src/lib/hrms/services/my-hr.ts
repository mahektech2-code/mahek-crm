import "server-only";
import { and, desc, eq, gte, isNull, lt, ne } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsAdvanceRequests, hrmsAssetAssignments, hrmsExpenses, hrmsHelp, hrmsLeaveRequests, hrmsSalaries, hrmsWorkdayClaims, hrmsAttendance } from "@/db/schema";
import { holidayApplies } from "../engines/leave";
import { addDaysISO } from "../time";
import { today } from "../server";
import { attendanceRows, holidays } from "./attendance";
import { advanceStanding, type AdvanceStanding } from "./advances";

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
  grossPaise: number;
  pfPaise: number;
  esicPaise: number;
  ptPaise: number;
  advancePaise: number;
  latePaise: number;
  otherPaise: number;
};
export type RecordGap = { key: string; label: string };

export type MyHr = {
  employee: { id: string; name: string; code: string; position: string | null; office: string | null; joined: string | null };
  today: { checkIn: string | null; checkOut: string | null; field: boolean };
  openDays: number;
  /**
   * Leave TAKEN this year and requests waiting — never a balance. Mahek does
   * not show an employee how many days they have left (the handset's leave
   * screen says why); whether a day is paid is decided on approval.
   */
  leave: { takenThisYear: number; waiting: number };
  payslip: MyPayslip | null;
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
    db.select().from(hrmsSalaries).where(eq(hrmsSalaries.employeeId, employeeId)).orderBy(desc(hrmsSalaries.month)).limit(3),
    advanceStanding(employeeId),
    db.select().from(hrmsLeaveRequests).where(and(eq(hrmsLeaveRequests.employeeId, employeeId), gte(hrmsLeaveRequests.endDate, recent))).orderBy(desc(hrmsLeaveRequests.appliedOn)).limit(10),
    db.select().from(hrmsHelp).where(and(eq(hrmsHelp.employeeId, employeeId), gte(hrmsHelp.date, recent))).orderBy(desc(hrmsHelp.date)).limit(10),
    db.select().from(hrmsAdvanceRequests).where(eq(hrmsAdvanceRequests.employeeId, employeeId)).orderBy(desc(hrmsAdvanceRequests.appliedOn)).limit(10),
    db.select().from(hrmsExpenses).where(and(eq(hrmsExpenses.employeeId, employeeId), eq(hrmsExpenses.payType, "Claim"), gte(hrmsExpenses.date, recent))).orderBy(desc(hrmsExpenses.date)).limit(10),
    db.select().from(hrmsWorkdayClaims).where(and(eq(hrmsWorkdayClaims.employeeId, employeeId), gte(hrmsWorkdayClaims.date, recent))).orderBy(desc(hrmsWorkdayClaims.date)).limit(10),
    holidays(t, ahead),
    db.select({ qty: hrmsAssetAssignments.qty }).from(hrmsAssetAssignments).where(and(eq(hrmsAssetAssignments.employeeId, employeeId), ne(hrmsAssetAssignments.status, "Restored"))),
  ]);

  const day = days[0];
  const paid = salaries.find((s) => s.status === "Paid") ?? null;
  const pending = salaries.find((s) => s.status !== "Paid" && (!paid || s.month > paid.month)) ?? null;
  const f = (paid?.figures ?? {}) as Record<string, unknown>;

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
    ...hols.filter((h) => holidayApplies(h, employeeId, e.officeName)).map((h) => ({ date: h.date, label: h.name, kind: "holiday" as const })),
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
    employee: { id: e.id, name: e.name, code: e.employeeCode, position: e.position, office: e.officeName, joined: e.dateOfJoining },
    today: { checkIn: day?.checkIn ?? null, checkOut: day?.checkOut ?? null, field: day?.method === "field" },
    openDays: open.length,
    leave: { takenThisYear: Math.round(taken.reduce((a, r) => a + Number(r.days), 0) * 100) / 100, waiting: waiting.length },
    payslip: paid
      ? {
          id: paid.id,
          month: paid.month,
          paidOn: paid.paidOn,
          inHandPaise: paid.inHandPaise,
          grossPaise: num(f.grossPaise),
          pfPaise: num(f.pfPaise),
          esicPaise: num(f.esicPaise),
          ptPaise: num(f.ptPaise),
          advancePaise: paid.advanceDeductionPaise,
          latePaise: num(f.lateDeductionPaise),
          otherPaise: num(f.otherPaymentPaise),
        }
      : null,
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

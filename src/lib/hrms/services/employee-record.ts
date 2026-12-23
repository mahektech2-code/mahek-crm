import "server-only";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { openId } from "@/lib/hrms/id-seal";
import {
  auditLog,
  employeeReporting,
  employees,
  hrmsAddressChanges,
  hrmsAdvances,
  hrmsAssetAssignments,
  hrmsAssetStock,
  hrmsEmployeeDocuments,
  hrmsExits,
  hrmsFamilyMembers,
  hrmsIdReveals,
  hrmsPreviousEmployers,
  hrmsRecordVerifications,
  hrmsSalaries,
  users,
} from "@/db/schema";
import { has, type HrmsContext } from "../access";
import { today } from "../server";
import { monthOf, todayIST } from "../time";
import { cycleOf } from "../engines/payroll";
import { cycleOverrides, payrollSetup } from "./payroll-runs";
import { myHr } from "./my-hr";
import {
  JOINING_DOCUMENTS,
  REQUIRED_DOCUMENTS,
  RECORD_PARTS,
  SCHEMES,
  maskAadhaar,
  maskAccount,
  maskPan,
  maskPhone,
  nomineeGaps,
  type DocumentKind,
  type FamilyCover,
  type RecordPart,
} from "./employee-record-rules";

/* ---------------------------------------------------------------------------
 * ONE EMPLOYEE'S RECORD, as HR reads it (Dec 2026, the canvas's "Employee").
 * One read for the page at `/hrms/employee/<id>`: the facts, which parts HR
 * has verified and which wait on HR, addresses the employee changed, family
 * and nominee shares, previous employers, joining documents, the company's
 * things with them, money at a glance and the record's history.
 *
 * WHO SEES IT: the HR team (the `hr` power; an HRMS administrator holds every
 * power) sees all of it and may reveal an ID. A manager sees their team's
 * record — the org chart's — without ID numbers, pay or bank. Anybody else,
 * the person themself included, is sent to their own My HR.
 * ------------------------------------------------------------------------- */

export type RecordAccess = "hr" | "team";

export function recordAccess(ctx: HrmsContext, employeeId: string): RecordAccess | null {
  if (has(ctx, "hr")) return "hr";
  if (ctx.employee?.id === employeeId) return null;
  if ((ctx.level === "manager" || ctx.isHead) && ctx.team.has(employeeId)) return "team";
  return null;
}

type Employee = typeof employees.$inferSelect;

/** What a part of the record holds: when any of it changes, HR's tick lapses by itself. */
export function partValues(part: RecordPart, e: Employee, family: (typeof hrmsFamilyMembers.$inferSelect)[] = []): unknown[] {
  switch (part) {
    case "personal":
      return [e.name, e.dateOfBirth, e.gender, e.education, e.aadhaarLast4, openId(e.panNumber), e.emergencyContactName, e.emergencyContactRelation, e.emergencyContact];
    case "address_current":
      return [e.address];
    case "address_permanent":
      return [e.permanentAddress];
    case "bank":
      return [e.bankName, e.ifscCode, e.accountNumberLast4];
    case "family":
      return [...family]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((m) => [m.name, m.relation, m.dateOfBirth, m.coveredPf, m.coveredEsic, m.coveredInsurance, m.pfShare, m.esicShare, m.insuranceShare]);
  }
}

export const hashValues = (v: unknown[]) => createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex");

export const coverOf = (m: typeof hrmsFamilyMembers.$inferSelect): FamilyCover => ({
  id: m.id,
  name: m.name,
  covered: { pf: m.coveredPf, esic: m.coveredEsic, insurance: m.coveredInsurance },
  share: { pf: m.pfShare, esic: m.esicShare, insurance: m.insuranceShare },
});

export type PartState = { verified: boolean; by: string | null; at: string | null; lapsed: boolean };

export type RecordDocument = {
  id: string | null;
  kind: DocumentKind;
  label: string;
  /** missing · to_verify · verified · not_needed */
  state: "missing" | "to_verify" | "verified" | "not_needed";
  hasFile: boolean;
  note: string | null;
  receivedBy: string | null;
  receivedAt: string | null;
  verifiedBy: string | null;
  verifiedAt: string | null;
};

export type HistoryEntry = { id: string; at: string; action: string; by: string | null; what: string; detail: string | null };

export type EmployeeRecord = Awaited<ReturnType<typeof employeeRecord>>;

/** The record, for a person `recordAccess` let through. */
export async function employeeRecord(ctx: HrmsContext, employeeId: string, access: RecordAccess) {
  const hr = access === "hr";
  const t = today();
  const [e] = await db.select().from(employees).where(eq(employees.id, employeeId));
  if (!e) return null;

  const [mine, manager, reports, verifications, changes, family, previous, documents, salaries, advances, exits, assets, reveals, audit] = await Promise.all([
    myHr(employeeId),
    db
      .select({ id: employees.id, name: employees.name, position: employees.position })
      .from(employeeReporting)
      .innerJoin(employees, eq(employees.id, employeeReporting.managerId))
      .where(eq(employeeReporting.employeeId, employeeId))
      .limit(1),
    db
      .select({ id: employees.id, name: employees.name, position: employees.position })
      .from(employeeReporting)
      .innerJoin(employees, eq(employees.id, employeeReporting.employeeId))
      .where(and(eq(employeeReporting.managerId, employeeId), eq(employees.status, "active")))
      .orderBy(asc(employees.name)),
    db
      .select({ part: hrmsRecordVerifications.part, hash: hrmsRecordVerifications.valuesHash, at: hrmsRecordVerifications.verifiedAt, by: users.name })
      .from(hrmsRecordVerifications)
      .leftJoin(users, eq(users.id, hrmsRecordVerifications.verifiedById))
      .where(eq(hrmsRecordVerifications.employeeId, employeeId)),
    db
      .select({ c: hrmsAddressChanges, by: users.name })
      .from(hrmsAddressChanges)
      .leftJoin(users, eq(users.id, hrmsAddressChanges.decidedById))
      .where(eq(hrmsAddressChanges.employeeId, employeeId))
      .orderBy(desc(hrmsAddressChanges.requestedAt))
      .limit(20),
    db.select().from(hrmsFamilyMembers).where(eq(hrmsFamilyMembers.employeeId, employeeId)).orderBy(asc(hrmsFamilyMembers.createdAt)),
    db
      .select({ p: hrmsPreviousEmployers, by: users.name })
      .from(hrmsPreviousEmployers)
      .leftJoin(users, eq(users.id, hrmsPreviousEmployers.referenceCheckedById))
      .where(eq(hrmsPreviousEmployers.employeeId, employeeId))
      .orderBy(desc(hrmsPreviousEmployers.createdAt)),
    db.select().from(hrmsEmployeeDocuments).where(eq(hrmsEmployeeDocuments.employeeId, employeeId)),
    hr
      ? db
          .select({ id: hrmsSalaries.id, month: hrmsSalaries.month, status: hrmsSalaries.status, paidOn: hrmsSalaries.paidOn, inHand: hrmsSalaries.inHandPaise, advance: hrmsSalaries.advanceDeductionPaise })
          .from(hrmsSalaries)
          .where(eq(hrmsSalaries.employeeId, employeeId))
          .orderBy(desc(hrmsSalaries.month))
          .limit(24)
      : Promise.resolve([]),
    hr ? db.select().from(hrmsAdvances).where(eq(hrmsAdvances.employeeId, employeeId)).orderBy(asc(hrmsAdvances.date)) : Promise.resolve([]),
    hr
      ? db
          .select({ id: hrmsExits.id, exitNo: hrmsExits.exitNo, paidOn: hrmsExits.paidOn, recovered: hrmsExits.advanceRecoveredPaise })
          .from(hrmsExits)
          .where(and(eq(hrmsExits.employeeId, employeeId), eq(hrmsExits.status, "Settled")))
      : Promise.resolve([]),
    db
      .select({ id: hrmsAssetAssignments.id, name: hrmsAssetStock.name, code: hrmsAssetStock.code, qty: hrmsAssetAssignments.qty, date: hrmsAssetAssignments.date, status: hrmsAssetAssignments.status, restoredOn: hrmsAssetAssignments.restoredOn, responsibility: hrmsAssetAssignments.responsibility })
      .from(hrmsAssetAssignments)
      .innerJoin(hrmsAssetStock, eq(hrmsAssetStock.id, hrmsAssetAssignments.stockId))
      .where(eq(hrmsAssetAssignments.employeeId, employeeId))
      .orderBy(desc(hrmsAssetAssignments.date)),
    hr
      ? db
          .select({ id: hrmsIdReveals.id, field: hrmsIdReveals.field, reason: hrmsIdReveals.reason, at: hrmsIdReveals.revealedAt, by: users.name })
          .from(hrmsIdReveals)
          .leftJoin(users, eq(users.id, hrmsIdReveals.revealedById))
          .where(eq(hrmsIdReveals.employeeId, employeeId))
          .orderBy(desc(hrmsIdReveals.revealedAt))
          .limit(50)
      : Promise.resolve([]),
    db
      .select({ id: auditLog.id, action: auditLog.action, at: auditLog.at, by: users.name, after: auditLog.afterState, before: auditLog.beforeState })
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.actorId))
      .where(and(eq(auditLog.entityType, "employees"), eq(auditLog.entityId, employeeId)))
      .orderBy(desc(auditLog.at))
      .limit(hr ? 100 : 20),
  ]);

  /* ------------------------------------------------------ verified parts */
  const byPart = new Map(verifications.map((v) => [v.part, v]));
  const parts = {} as Record<RecordPart, PartState>;
  for (const p of RECORD_PARTS) {
    const v = byPart.get(p);
    const now = hashValues(partValues(p, e, family));
    const verified = !!v && v.hash === now;
    parts[p] = { verified, by: verified ? (v!.by ?? null) : null, at: verified ? todayIST(v!.at) : null, lapsed: !!v && !verified };
  }

  /* ----------------------------------------------------------- addresses */
  const pending = changes.filter((c) => c.c.status === "pending").map((c) => ({ id: c.c.id, kind: c.c.kind as "current" | "permanent", oldValue: c.c.oldValue, newValue: c.c.newValue, at: todayIST(c.c.requestedAt) }));
  const proof = documents.find((d) => d.kind === "address_proof");

  /* -------------------------------------------------------------- family */
  const covers = family.map(coverOf);
  const gaps = nomineeGaps(covers);

  /* ----------------------------------------------------------- documents */
  const hasPrevious = previous.length > 0;
  const docs: RecordDocument[] = JOINING_DOCUMENTS.map((d) => {
    const row = documents.find((r) => r.kind === d.kind);
    const notNeeded = !row && ((d.kind === "experience" && !hasPrevious) || (d.kind === "education" && !e.education));
    return {
      id: row?.id ?? null,
      kind: d.kind,
      label: d.kind === "education" && e.education ? `${e.education.split(/\s+[—–-]\s+/)[0]} certificate` : d.label,
      state: row ? (row.status === "verified" ? "verified" : "to_verify") : notNeeded ? "not_needed" : "missing",
      hasFile: !!row?.attachmentId,
      note: row?.note ?? null,
      receivedBy: null,
      receivedAt: row ? todayIST(row.receivedAt) : null,
      verifiedBy: null,
      verifiedAt: row?.verifiedAt ? todayIST(row.verifiedAt) : null,
    };
  });
  const people = new Set(documents.flatMap((d) => [d.receivedById, d.verifiedById]).filter((x): x is string => !!x));
  if (people.size) {
    const names = new Map((await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, [...people]))).map((u) => [u.id, u.name]));
    for (const d of docs) {
      const row = documents.find((r) => r.kind === d.kind);
      if (!row) continue;
      d.receivedBy = row.receivedById ? (names.get(row.receivedById) ?? null) : null;
      d.verifiedBy = row.verifiedById ? (names.get(row.verifiedById) ?? null) : null;
    }
  }

  /* ---------------------------------------------------------- complete % */
  const checks: { label: string; ok: boolean }[] = [
    { label: "photo", ok: !!(e.photoAttachmentId || e.photoPath) },
    { label: "date of birth", ok: !!e.dateOfBirth },
    { label: "personal mobile", ok: !!e.personalMobile },
    { label: "emergency contact", ok: !!e.emergencyContact },
    { label: "current address", ok: !!e.address },
    { label: "Aadhaar", ok: !!e.aadhaarLast4 },
    { label: "PAN", ok: !!e.panNumber },
    { label: "bank account", ok: !!(e.bankName && e.ifscCode && e.accountNumberLast4) },
    ...REQUIRED_DOCUMENTS.map((k) => ({ label: JOINING_DOCUMENTS.find((d) => d.kind === k)!.label.replace(/^(Bank|Address|Appointment)/, (w) => w.toLowerCase()), ok: documents.some((d) => d.kind === k) })),
  ];
  if (covers.length) for (const s of SCHEMES) if (covers.some((m) => m.covered[s.key])) checks.push({ label: `nominee for ${s.label}`, ok: !gaps.includes(s.key) });
  if (!covers.length) checks.push({ label: "nominee", ok: !!e.nomineeName });
  const missing = checks.filter((c) => !c.ok).map((c) => c.label);
  const complete = Math.round(((checks.length - missing.length) * 100) / checks.length);

  /* ------------------------------------------------------- advance ledger */
  type LedgerLine = { date: string; what: string; givenPaise: number; recoveredPaise: number; balancePaise: number };
  const ledger: LedgerLine[] = [];
  if (hr) {
    const raw = [
      ...advances.map((a) => ({ date: a.date, what: a.remark ? `Advance · ${a.remark}` : "Advance given", given: a.amountPaise, back: 0 })),
      ...salaries.filter((s) => s.advance > 0).map((s) => ({ date: s.paidOn ?? `${s.month}-28`, what: `Cut from ${s.month} salary${s.status === "Paid" ? "" : ` (${s.status.toLowerCase()})`}`, given: 0, back: s.advance })),
      ...exits.filter((x) => x.recovered > 0).map((x) => ({ date: x.paidOn ?? t, what: `Recovered in full and final ${x.exitNo}`, given: 0, back: x.recovered })),
    ].sort((a, b) => a.date.localeCompare(b.date));
    let bal = 0;
    for (const r of raw) {
      bal += r.given - r.back;
      ledger.push({ date: r.date, what: r.what, givenPaise: r.given, recoveredPaise: r.back, balancePaise: bal });
    }
  }

  /* -------------------------------------------------------------- history */
  const history: HistoryEntry[] = audit.map((a) => describe(a, e.name));

  /* The pay cycle this person is paid in this month — payroll's own rule
     (`cycleOf`), with HR's move if there is one. */
  const [setup, overrides] = await Promise.all([payrollSetup(), cycleOverrides()]);
  const cycleKey = cycleOf({ joined: e.dateOfJoining, override: overrides.get(e.id) }, monthOf(t), setup.rule, setup.cycles);
  const cycle = setup.cycles.find((c) => c.key === cycleKey) ?? null;

  const directory = await db.select({ id: users.id }).from(users).where(and(eq(users.employeeId, employeeId), eq(users.active, true))).limit(1);

  return {
    access,
    today: t,
    employee: {
      id: e.id,
      code: e.employeeCode,
      name: e.name,
      status: e.status,
      gender: e.gender,
      position: e.position,
      department: e.department,
      office: e.officeName,
      area: e.areaAllocated,
      joined: e.dateOfJoining,
      left: e.dateOfLeaving,
      dob: e.dateOfBirth,
      education: e.education,
      bloodGroup: e.bloodGroup,
      employmentType: e.employmentType,
      nativePlace: e.nativePlace,
      photoId: e.photoAttachmentId,
      idCard: !!e.idCardAttachmentId,
      phoneMasked: maskPhone(e.personalMobile),
      email: e.email,
      companyMobileMasked: maskPhone(e.companyMobile),
      emergencyName: e.emergencyContactName,
      emergencyRelation: e.emergencyContactRelation,
      emergencyPhoneMasked: maskPhone(e.emergencyContact),
      address: e.address,
      permanentAddress: e.permanentAddress,
      /* Family, nominee, UAN and ESIC are HR's: a manager reading a report's record does not need them (HRMS PRD acceptance 10). */
      anniversary: hr ? e.marriageAnniversary : null,
      nominee: hr && e.nomineeName ? { name: e.nomineeName, relation: e.nomineeRelation } : null,
      pfEsic: hr ? e.pfEsicApplicable : null,
      uan: hr ? e.uanNo : null,
      esicNo: hr ? e.esicNo : null,
      source: e.source,
      hasAccount: directory.length > 0,
      /* ID numbers: masked for everybody; the full number only through a logged reveal. */
      aadhaarMasked: maskAadhaar(e.aadhaarLast4),
      panMasked: maskPan(openId(e.panNumber)),
      accountMasked: hr ? maskAccount(e.accountNumberLast4) : "",
      bankName: hr ? e.bankName : null,
      ifsc: hr ? e.ifscCode : null,
    },
    payCycle: cycle ? { label: cycle.label, payDay: cycle.payDay } : null,
    manager: manager[0] ?? null,
    reports,
    parts,
    pending,
    addressProof: proof ? { verified: proof.status === "verified" } : null,
    lastAddressDecision: changes.find((c) => c.c.status !== "pending") ? { status: changes.find((c) => c.c.status !== "pending")!.c.status, by: changes.find((c) => c.c.status !== "pending")!.by } : null,
    family: hr ? family.map((m) => ({ ...coverOf(m), relation: m.relation, dob: m.dateOfBirth })) : [],
    nomineeGaps: hr ? gaps : [],
    previous: previous.map(({ p, by }) => ({
      id: p.id,
      company: p.company,
      designation: p.designation,
      lastDrawnPaise: hr ? p.lastDrawnPaise : null,
      contactName: p.contactName,
      contactPhoneMasked: maskPhone(p.contactPhone),
      contactPhone: hr ? p.contactPhone : null,
      checkedBy: by,
      checkedAt: p.referenceCheckedAt ? todayIST(p.referenceCheckedAt) : null,
    })),
    documents: docs,
    documentsWaiting: docs.filter((d) => d.state === "missing" || d.state === "to_verify").length,
    complete,
    missing,
    assets: assets,
    money: hr
      ? {
          grossPaise: mine?.advance?.monthlyPaise ?? null,
          owedPaise: mine?.advance?.owedPaise ?? 0,
          emi: mine?.advanceRepay ?? null,
          leaveTaken: mine?.leave.takenThisYear ?? 0,
          leaveWaiting: mine?.leave.waiting ?? 0,
          salary: { net: e.netSalaryPaise, conveyance: e.conveyancePaise, other: e.otherSalaryPaise },
        }
      : null,
    attendance: { today: mine?.today ?? null, openDays: mine?.openDays ?? 0, leaveTaken: mine?.leave.takenThisYear ?? 0, leaveWaiting: mine?.leave.waiting ?? 0 },
    payslips: hr ? salaries.map((s) => ({ id: s.id, month: s.month, status: s.status, paidOn: s.paidOn, inHandPaise: s.inHand })) : [],
    ledger,
    reveals: reveals.map((r) => ({ id: r.id, field: r.field, reason: r.reason, at: todayIST(r.at), by: r.by })),
    history,
  };
}

/* ---------------------------------------------------------- the history */

const FIELD_WORD: Record<string, string> = { aadhaar: "Aadhaar", pan: "PAN", bank: "bank account" };

function describe(a: { id: string; action: string; at: Date; by: string | null; after: unknown; before: unknown }, name: string): HistoryEntry {
  const x = (a.after ?? {}) as Record<string, unknown>;
  const s = (k: string) => (x[k] == null ? "" : String(x[k]));
  const base = { id: a.id, at: todayIST(a.at), action: a.action, by: a.by };
  switch (a.action) {
    case "hrms.employee.signUp":
      return { ...base, what: `Signed up as ${s("code")}`, detail: null };
    case "hrms.employee.edit":
      return { ...base, what: "Record edited", detail: null };
    case "hrms.employee.editSelf":
      return { ...base, what: `Details changed by ${name.split(" ")[0]}`, detail: s("from") === "handset" ? "from the phone" : "on HRMS" };
    case "hrms.employee.photo":
      return { ...base, what: "Photo changed", detail: null };
    case "hrms.record.reveal":
      return { ...base, what: `Full ${FIELD_WORD[s("field")] ?? s("field")} number revealed`, detail: s("reason") || null };
    case "hrms.record.verify":
      return { ...base, what: `${s("label") || "Record"} verified`, detail: null };
    case "hrms.record.addressChanged":
      return { ...base, what: `${s("kind") === "permanent" ? "Permanent" : "Current"} address changed by ${name.split(" ")[0]}`, detail: "awaiting HR verification" };
    case "hrms.record.addressVerified":
      return { ...base, what: `${s("kind") === "permanent" ? "Permanent" : "Current"} address change verified`, detail: null };
    case "hrms.record.addressSentBack":
      return { ...base, what: `${s("kind") === "permanent" ? "Permanent" : "Current"} address change sent back`, detail: s("note") || null };
    case "hrms.record.family":
      return { ...base, what: `${s("name")} ${a.before ? "updated" : "added"} under family`, detail: null };
    case "hrms.record.familyRemove":
      return { ...base, what: `${String((a.before as Record<string, unknown> | null)?.name ?? "A family member")} removed from family`, detail: null };
    case "hrms.record.previous":
      return { ...base, what: `Previous employer ${s("company")} ${a.before ? "updated" : "added"}`, detail: null };
    case "hrms.record.previousRemove":
      return { ...base, what: "Previous employer removed", detail: null };
    case "hrms.record.reference":
      return { ...base, what: `Reference checked with ${s("company")}`, detail: null };
    case "hrms.record.document":
      return { ...base, what: `${s("label")} received`, detail: s("note") || null };
    case "hrms.record.documentVerify":
      return { ...base, what: `${s("label")} verified`, detail: null };
    case "hrms.record.documentRemove":
      return { ...base, what: `${s("label")} removed`, detail: null };
    case "hrms.record.facts": {
      const changed = Object.keys(x).filter((k) => k !== "label");
      return { ...base, what: "Record details edited", detail: changed.length ? changed.map((k) => FACT_WORD[k] ?? k).join(", ") : null };
    }
    case "hrms.record.reminder":
      return { ...base, what: "Reminder sent about the record", detail: s("missing") || null };
    case "hrms.employee.deactivate":
      return { ...base, what: "Deactivated", detail: null };
    case "hrms.employee.activate":
      return { ...base, what: "Activated", detail: null };
    default:
      return { ...base, what: a.action.replace(/^hrms\./, "").replace(/[._]/g, " "), detail: null };
  }
}

const FACT_WORD: Record<string, string> = {
  education: "education",
  bloodGroup: "blood group",
  employmentType: "employment type",
  nativePlace: "native place",
  emergencyContactName: "emergency contact",
  emergencyContactRelation: "emergency contact's relation",
};

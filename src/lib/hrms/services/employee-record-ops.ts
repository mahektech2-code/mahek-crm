import "server-only";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { openId, openRaw } from "@/lib/hrms/id-seal";
import {
  attachments,
  employees,
  hrmsAddressChanges,
  hrmsEmployeeDocuments,
  hrmsFamilyMembers,
  hrmsIdReveals,
  hrmsPreviousEmployers,
  hrmsRecordVerifications,
} from "@/db/schema";
import { err, fieldErr, ok, okVoid, type Result } from "@/lib/result";
import { has, type HrmsContext } from "../access";
import { hrmsAudit, hrmsId, paise, text, today } from "../server";
import { hrmsLink } from "../registry";
import { tellEmployees, tellPowerHolders, usersOfEmployees } from "./notify";
import { coverOf, employeeRecord, hashValues, partValues } from "./employee-record";
import {
  BLOOD_GROUPS,
  EMPLOYMENT_TYPES,
  FAMILY_RELATIONS,
  JOINING_DOCUMENTS,
  PART_LABEL,
  RECORD_PARTS,
  familyRefusal,
  isDocumentKind,
  revealReasonRefusal,
  type FamilyCover,
  type RecordPart,
} from "./employee-record-rules";

/* ---------------------------------------------------------------------------
 * The employee record's writes. Every one is the HR team's (the `hr` power;
 * an HRMS administrator holds every power), checked here and not by which
 * buttons the page draws — except `recordAddressChanges`, which is the
 * employee's own Edit my details noting what it changed.
 * ------------------------------------------------------------------------- */

type Values = Record<string, string | undefined>;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const yes = (v: string | undefined) => /^(1|true|yes|on)$/i.test(String(v ?? ""));
const digits = (v: string | null | undefined) => String(v ?? "").replace(/\D/g, "");
const recordHref = (id: string) => `/hrms/employee/${id}`;

const notHr = () => err("This needs the HR power. An HRMS administrator can grant it on the Access screen.", "not_permitted");

async function employeeOf(id: string) {
  const [e] = await db.select().from(employees).where(eq(employees.id, id));
  return e ?? null;
}

/** A sheet cell from the raw snapshot, by its header, however the header was spaced or cased. */
function rawCell(raw: Record<string, string> | null | undefined, header: string): string {
  const hit = Object.entries(raw ?? {}).find(([k]) => k.trim().toLowerCase().replace(/\s+/g, "_") === header);
  return hit?.[1] ?? "";
}

/* ================================================================ REVEAL */

/**
 * THE FULL ID NUMBER, ONCE, AND LOGGED. Only the HR team, only with a reason,
 * and every reveal is a row of `hrms_id_reveals` (who, when, which number,
 * why) plus an audit entry — the number itself is never written to either.
 * A sheet-sourced row keeps its full numbers in `raw`, which no list reads;
 * this is the one read of it, and it is the logged one.
 */
export async function revealId(ctx: HrmsContext, employeeId: string, field: string, reason: string): Promise<Result<{ value: string }>> {
  if (!has(ctx, "hr")) return notHr();
  if (field !== "aadhaar" && field !== "pan" && field !== "bank") return err("Which number?");
  const why = revealReasonRefusal(reason ?? "");
  if (why) return fieldErr("reason", why);
  const e = await employeeOf(employeeId);
  if (!e) return err("That employee no longer exists.", "not_found");
  let value = "";
  if (field === "aadhaar") {
    const d = digits(openId(e.aadhaarNumber)) || digits(rawCell(openRaw(e.raw), "adhar_number"));
    value = d.length === 12 ? d.replace(/(\d{4})(?=\d)/g, "$1 ") : "";
  } else if (field === "pan") value = (openId(e.panNumber) ?? "").toUpperCase();
  else value = digits(openId(e.accountNumber)) || digits(rawCell(openRaw(e.raw), "account_number"));
  if (!value) return err("Only the last digits are on file for this number — there is nothing more to reveal.", "not_found");
  await db.insert(hrmsIdReveals).values({ id: hrmsId("hidr"), employeeId, field, reason: reason.trim(), revealedById: ctx.user.id });
  await hrmsAudit(ctx, "hrms.record.reveal", "employees", employeeId, null, { field, reason: reason.trim() });
  return ok({ value });
}

/* ================================================================ VERIFY */

/** HR's tick on one part of the record, against what it holds right now. */
export async function verifyPart(ctx: HrmsContext, employeeId: string, part: string): Promise<Result> {
  if (!has(ctx, "hr")) return notHr();
  if (!(RECORD_PARTS as readonly string[]).includes(part)) return err("Which part of the record?");
  const p = part as RecordPart;
  const e = await employeeOf(employeeId);
  if (!e) return err("That employee no longer exists.", "not_found");
  if (p === "address_current" || p === "address_permanent") {
    const kind = p === "address_current" ? "current" : "permanent";
    const [pending] = await db
      .select({ id: hrmsAddressChanges.id })
      .from(hrmsAddressChanges)
      .where(and(eq(hrmsAddressChanges.employeeId, employeeId), eq(hrmsAddressChanges.kind, kind), eq(hrmsAddressChanges.status, "pending")));
    if (pending) return err("The employee changed this address — verify the change or send it back.", "rule_violation");
    if (!(kind === "current" ? e.address : e.permanentAddress)) return err("There is no address to verify.", "rule_violation");
  }
  const family = p === "family" ? await db.select().from(hrmsFamilyMembers).where(eq(hrmsFamilyMembers.employeeId, employeeId)) : [];
  if (p === "family" && !family.length) return err("Nobody is listed under family yet.", "rule_violation");
  if (p === "bank" && !(e.bankName && e.accountNumberLast4)) return err("There is no bank account to verify.", "rule_violation");
  await upsertVerification(ctx, employeeId, p, hashValues(partValues(p, e, family)));
  await hrmsAudit(ctx, "hrms.record.verify", "employees", employeeId, null, { part: p, label: PART_LABEL[p] });
  await releaseForPayroll(ctx, e);
  return okVoid(`${PART_LABEL[p]} verified`);
}

/**
 * A record signed up in HRMS is held out of payroll until HR has verified every
 * part of it that holds data (HRMS PRD acceptance 1). Verifying the last one
 * lifts the hold; the lift is audited.
 */
async function releaseForPayroll(ctx: HrmsContext, e: NonNullable<Awaited<ReturnType<typeof employeeOf>>>) {
  if (!e.needsHrVerification) return;
  const done = new Set((await db.select({ part: hrmsRecordVerifications.part }).from(hrmsRecordVerifications).where(eq(hrmsRecordVerifications.employeeId, e.id))).map((r) => r.part));
  const owed: RecordPart[] = ["personal"];
  if (e.address) owed.push("address_current");
  if (e.permanentAddress) owed.push("address_permanent");
  if (e.bankName && e.accountNumberLast4) owed.push("bank");
  if (owed.some((x) => !done.has(x))) return;
  await db.update(employees).set({ needsHrVerification: false }).where(eq(employees.id, e.id));
  await hrmsAudit(ctx, "hrms.record.releasedForPayroll", "employees", e.id, { needsHrVerification: true }, { needsHrVerification: false });
}

async function upsertVerification(ctx: HrmsContext, employeeId: string, part: RecordPart, hash: string) {
  await db
    .insert(hrmsRecordVerifications)
    .values({ id: hrmsId("hver"), employeeId, part, valuesHash: hash, verifiedById: ctx.user.id, verifiedAt: new Date() })
    .onConflictDoUpdate({ target: [hrmsRecordVerifications.employeeId, hrmsRecordVerifications.part], set: { valuesHash: hash, verifiedById: ctx.user.id, verifiedAt: new Date() } });
}

/* ============================================================= ADDRESSES */

const norm = (v: string | null | undefined) => (v ?? "").trim().replace(/\s+/g, " ");

/**
 * An address the EMPLOYEE changed waits for HR. Called by Edit my details
 * after it saved: one pending row per kind, which keeps the address it was
 * first changed from, and goes away if the person puts the old one back.
 */
export async function recordAddressChanges(
  ctx: HrmsContext,
  employeeId: string,
  before: { address: string | null; permanentAddress: string | null },
  after: { address: string | null; permanentAddress: string | null },
): Promise<number> {
  let changed = 0;
  for (const kind of ["current", "permanent"] as const) {
    const was = kind === "current" ? before.address : before.permanentAddress;
    const now = kind === "current" ? after.address : after.permanentAddress;
    if (norm(was) === norm(now)) continue;
    const [pending] = await db
      .select()
      .from(hrmsAddressChanges)
      .where(and(eq(hrmsAddressChanges.employeeId, employeeId), eq(hrmsAddressChanges.kind, kind), eq(hrmsAddressChanges.status, "pending")));
    if (pending && norm(pending.oldValue) === norm(now)) {
      await db.delete(hrmsAddressChanges).where(eq(hrmsAddressChanges.id, pending.id));
      continue;
    }
    if (pending) await db.update(hrmsAddressChanges).set({ newValue: now, requestedAt: new Date(), requestedById: ctx.user.id }).where(eq(hrmsAddressChanges.id, pending.id));
    else await db.insert(hrmsAddressChanges).values({ id: hrmsId("hadc"), employeeId, kind, oldValue: was, newValue: now, requestedById: ctx.user.id });
    await hrmsAudit(ctx, "hrms.record.addressChanged", "employees", employeeId, null, { kind });
    changed++;
  }
  if (changed) {
    const [e] = await db.select({ name: employees.name }).from(employees).where(eq(employees.id, employeeId));
    await tellPowerHolders("hrms.record.address_changed", "hr", ctx.user.id, "hr", {
      title: `${e?.name ?? "An employee"} changed their address`,
      body: "It waits on their record for you to verify or send back.",
      kind: "warn",
      href: recordHref(employeeId),
    });
  }
  return changed;
}

/** Verify an address change, or send it back — which puts the old address back and tells the person why. */
export async function decideAddressChange(ctx: HrmsContext, changeId: string, decision: "verify" | "send_back", note?: string): Promise<Result> {
  if (!has(ctx, "hr")) return notHr();
  const [c] = await db.select().from(hrmsAddressChanges).where(eq(hrmsAddressChanges.id, changeId));
  if (!c || c.status !== "pending") return err("That change has already been decided.", "conflict");
  const e = await employeeOf(c.employeeId);
  if (!e) return err("That employee no longer exists.", "not_found");
  const kind = c.kind as "current" | "permanent";
  const part: RecordPart = kind === "current" ? "address_current" : "address_permanent";
  const word = kind === "current" ? "current address" : "permanent address";
  if (decision === "verify") {
    await db.update(hrmsAddressChanges).set({ status: "verified", decidedById: ctx.user.id, decidedAt: new Date() }).where(eq(hrmsAddressChanges.id, c.id));
    await upsertVerification(ctx, e.id, part, hashValues(partValues(part, e)));
    await hrmsAudit(ctx, "hrms.record.addressVerified", "employees", e.id, null, { kind });
    await tellEmployees("hrms.record.address_decided", "employee", ctx.user.id, [e.id], {
      title: `Your ${word} is verified`,
      body: "HR checked the change you made.",
      kind: "success",
      href: hrmsLink("employees", { open: e.id }),
    });
    return okVoid(`The ${word} change is verified`);
  }
  const why = (note ?? "").trim();
  if (why.length < 4) return fieldErr("note", "Say why it is sent back — the employee reads this");
  await db.transaction(async (tx) => {
    await tx.update(hrmsAddressChanges).set({ status: "sent_back", decidedById: ctx.user.id, decidedAt: new Date(), note: why }).where(eq(hrmsAddressChanges.id, c.id));
    /* Only while the record still says what was sent back: a newer edit is its own change. */
    const current = kind === "current" ? e.address : e.permanentAddress;
    if (norm(current) === norm(c.newValue))
      await tx
        .update(employees)
        .set(kind === "current" ? { address: c.oldValue, updatedAt: new Date() } : { permanentAddress: c.oldValue, updatedAt: new Date() })
        .where(eq(employees.id, e.id));
  });
  await hrmsAudit(ctx, "hrms.record.addressSentBack", "employees", e.id, { [kind]: c.newValue }, { kind, note: why });
  await tellEmployees("hrms.record.address_decided", "employee", ctx.user.id, [e.id], {
    title: `Your ${word} change was sent back`,
    body: why,
    kind: "warn",
    href: hrmsLink("employees", { open: e.id }),
  });
  return okVoid(`Sent back — the old ${word} is on the record again`);
}

/* ================================================================ FAMILY */

function readMember(v: Values): { ok: true; cols: Omit<typeof hrmsFamilyMembers.$inferInsert, "id" | "employeeId"> } | { ok: false; res: Result } {
  const name = text(v.name);
  if (!name) return { ok: false, res: fieldErr("name", "Required") };
  const relation = text(v.relation);
  if (!relation || !(FAMILY_RELATIONS as readonly string[]).includes(relation)) return { ok: false, res: fieldErr("relation", "Pick the relation") };
  const dob = text(v.dob);
  if (dob && (!DATE.test(dob) || dob > today())) return { ok: false, res: fieldErr("dob", "Enter a valid date of birth") };
  const share = (k: string) => {
    const t = (v[k] ?? "").trim();
    return t === "" ? 0 : Number(t);
  };
  return {
    ok: true,
    cols: {
      name,
      relation,
      dateOfBirth: dob,
      coveredPf: yes(v.coveredPf),
      coveredEsic: yes(v.coveredEsic),
      coveredInsurance: yes(v.coveredInsurance),
      pfShare: share("pfShare"),
      esicShare: share("esicShare"),
      insuranceShare: share("insuranceShare"),
    },
  };
}

/** Add a family member, or change one: the scheme shares across the family are checked together. */
export async function saveFamilyMember(ctx: HrmsContext, employeeId: string, v: Values, memberId?: string): Promise<Result> {
  if (!has(ctx, "hr")) return notHr();
  if (!(await employeeOf(employeeId))) return err("That employee no longer exists.", "not_found");
  const read = readMember(v);
  if (!read.ok) return read.res;
  const family = await db.select().from(hrmsFamilyMembers).where(eq(hrmsFamilyMembers.employeeId, employeeId));
  const before = memberId ? family.find((m) => m.id === memberId) : undefined;
  if (memberId && !before) return err("That family member is no longer on the record.", "not_found");
  const c = read.cols;
  const mine: FamilyCover = {
    name: c.name,
    covered: { pf: !!c.coveredPf, esic: !!c.coveredEsic, insurance: !!c.coveredInsurance },
    share: { pf: c.pfShare ?? 0, esic: c.esicShare ?? 0, insurance: c.insuranceShare ?? 0 },
  };
  const refusal = familyRefusal([...family.filter((m) => m.id !== memberId).map(coverOf), mine]);
  if (refusal) return fieldErr(refusal.field, refusal.error);
  if (before) await db.update(hrmsFamilyMembers).set({ ...c, updatedAt: new Date(), updatedById: ctx.user.id }).where(eq(hrmsFamilyMembers.id, before.id));
  else await db.insert(hrmsFamilyMembers).values({ ...c, id: hrmsId("hfam"), employeeId, createdById: ctx.user.id, updatedById: ctx.user.id });
  await hrmsAudit(ctx, "hrms.record.family", "employees", employeeId, before ? { name: before.name } : null, { name: c.name, relation: c.relation });
  return okVoid(before ? `${c.name} updated` : `${c.name} added`);
}

export async function removeFamilyMember(ctx: HrmsContext, memberId: string): Promise<Result> {
  if (!has(ctx, "hr")) return notHr();
  const [m] = await db.select().from(hrmsFamilyMembers).where(eq(hrmsFamilyMembers.id, memberId));
  if (!m) return err("That family member is no longer on the record.", "not_found");
  await db.delete(hrmsFamilyMembers).where(eq(hrmsFamilyMembers.id, m.id));
  await hrmsAudit(ctx, "hrms.record.familyRemove", "employees", m.employeeId, { name: m.name, relation: m.relation }, null);
  return okVoid(`${m.name} removed`);
}

/* ====================================================== PREVIOUS EMPLOYER */

export async function savePreviousEmployer(ctx: HrmsContext, employeeId: string, v: Values, id?: string): Promise<Result> {
  if (!has(ctx, "hr")) return notHr();
  if (!(await employeeOf(employeeId))) return err("That employee no longer exists.", "not_found");
  const company = text(v.company);
  if (!company) return fieldErr("company", "Required");
  const drawn = text(v.lastDrawn) ? paise(v.lastDrawn) : null;
  if (text(v.lastDrawn) && (drawn == null || drawn < 0)) return fieldErr("lastDrawn", "Enter the monthly amount in rupees");
  const phone = digits(v.contactPhone);
  if (phone && phone.length !== 10) return fieldErr("contactPhone", `A mobile number has 10 digits; this one has ${phone.length}`);
  const cols = { company, designation: text(v.designation), lastDrawnPaise: drawn, contactName: text(v.contactName), contactPhone: phone || null };
  let before: typeof hrmsPreviousEmployers.$inferSelect | undefined;
  if (id) {
    [before] = await db.select().from(hrmsPreviousEmployers).where(and(eq(hrmsPreviousEmployers.id, id), eq(hrmsPreviousEmployers.employeeId, employeeId)));
    if (!before) return err("That employer is no longer on the record.", "not_found");
    /* A changed contact is a different reference: the check is asked for again. */
    const recheck = before.contactPhone !== cols.contactPhone || before.company !== cols.company;
    await db
      .update(hrmsPreviousEmployers)
      .set({ ...cols, ...(recheck ? { referenceCheckedAt: null, referenceCheckedById: null } : {}), updatedAt: new Date(), updatedById: ctx.user.id })
      .where(eq(hrmsPreviousEmployers.id, id));
  } else await db.insert(hrmsPreviousEmployers).values({ ...cols, id: hrmsId("hpre"), employeeId, createdById: ctx.user.id, updatedById: ctx.user.id });
  await hrmsAudit(ctx, "hrms.record.previous", "employees", employeeId, before ? { company: before.company } : null, { company });
  return okVoid(before ? `${company} updated` : `${company} added`);
}

export async function removePreviousEmployer(ctx: HrmsContext, id: string): Promise<Result> {
  if (!has(ctx, "hr")) return notHr();
  const [p] = await db.select().from(hrmsPreviousEmployers).where(eq(hrmsPreviousEmployers.id, id));
  if (!p) return err("That employer is no longer on the record.", "not_found");
  await db.delete(hrmsPreviousEmployers).where(eq(hrmsPreviousEmployers.id, id));
  await hrmsAudit(ctx, "hrms.record.previousRemove", "employees", p.employeeId, { company: p.company }, null);
  return okVoid(`${p.company} removed`);
}

/** HR spoke to the previous employer's contact. */
export async function checkReference(ctx: HrmsContext, id: string): Promise<Result> {
  if (!has(ctx, "hr")) return notHr();
  const [p] = await db.select().from(hrmsPreviousEmployers).where(eq(hrmsPreviousEmployers.id, id));
  if (!p) return err("That employer is no longer on the record.", "not_found");
  if (p.referenceCheckedAt) return err("The reference is already checked.", "conflict");
  await db.update(hrmsPreviousEmployers).set({ referenceCheckedAt: new Date(), referenceCheckedById: ctx.user.id, updatedAt: new Date() }).where(eq(hrmsPreviousEmployers.id, id));
  await hrmsAudit(ctx, "hrms.record.reference", "employees", p.employeeId, null, { company: p.company });
  return okVoid("Reference checked");
}

/* ============================================================= DOCUMENTS */

const docLabel = (kind: string) => JOINING_DOCUMENTS.find((d) => d.kind === kind)?.label ?? kind;

/**
 * A joining document received: its file (uploaded through the HRMS upload
 * door and bound here, only if this person uploaded it and nothing owns it
 * yet) and a note. A new file for a verified document asks for verifying again.
 */
export async function receiveDocument(ctx: HrmsContext, employeeId: string, kind: string, attachmentId: string | null, note: string | null): Promise<Result> {
  if (!has(ctx, "hr")) return notHr();
  if (!isDocumentKind(kind)) return err("Which document?");
  if (!(await employeeOf(employeeId))) return err("That employee no longer exists.", "not_found");
  if (!attachmentId && !text(note ?? "")) return fieldErr("file", "Attach the scan, or note where the original is kept");
  const [existing] = await db.select().from(hrmsEmployeeDocuments).where(and(eq(hrmsEmployeeDocuments.employeeId, employeeId), eq(hrmsEmployeeDocuments.kind, kind)));
  const id = existing?.id ?? hrmsId("hdoc");
  const res = await db.transaction(async (tx) => {
    if (attachmentId) {
      const bound = await tx
        .update(attachments)
        .set({ parentType: "hrms_employee_document", parentId: id, updatedAt: new Date() })
        .where(and(eq(attachments.id, attachmentId), isNull(attachments.parentId), eq(attachments.uploadedById, ctx.user.id)))
        .returning({ id: attachments.id });
      if (!bound.length) return fieldErr("file", "That file could not be attached. Upload it again.");
    }
    const cols = {
      attachmentId: attachmentId ?? existing?.attachmentId ?? null,
      note: text(note ?? "") ?? existing?.note ?? null,
      status: "received",
      receivedById: ctx.user.id,
      receivedAt: new Date(),
      verifiedById: null,
      verifiedAt: null,
    };
    if (existing) await tx.update(hrmsEmployeeDocuments).set(cols).where(eq(hrmsEmployeeDocuments.id, id));
    else await tx.insert(hrmsEmployeeDocuments).values({ ...cols, id, employeeId, kind });
    return null;
  });
  if (res) return res;
  await hrmsAudit(ctx, "hrms.record.document", "employees", employeeId, null, { kind, label: docLabel(kind), note: text(note ?? "") });
  return okVoid(`${docLabel(kind)} received — verify it against the original`);
}

export async function verifyDocument(ctx: HrmsContext, documentId: string): Promise<Result> {
  if (!has(ctx, "hr")) return notHr();
  const [d] = await db.select().from(hrmsEmployeeDocuments).where(eq(hrmsEmployeeDocuments.id, documentId));
  if (!d) return err("That document is no longer on the record.", "not_found");
  if (d.status === "verified") return err("Already verified.", "conflict");
  await db.update(hrmsEmployeeDocuments).set({ status: "verified", verifiedById: ctx.user.id, verifiedAt: new Date() }).where(eq(hrmsEmployeeDocuments.id, d.id));
  await hrmsAudit(ctx, "hrms.record.documentVerify", "employees", d.employeeId, null, { kind: d.kind, label: docLabel(d.kind) });
  return okVoid(`${docLabel(d.kind)} verified`);
}

export async function removeDocument(ctx: HrmsContext, documentId: string): Promise<Result> {
  if (!has(ctx, "hr")) return notHr();
  const [d] = await db.select().from(hrmsEmployeeDocuments).where(eq(hrmsEmployeeDocuments.id, documentId));
  if (!d) return err("That document is no longer on the record.", "not_found");
  await db.delete(hrmsEmployeeDocuments).where(eq(hrmsEmployeeDocuments.id, d.id));
  await hrmsAudit(ctx, "hrms.record.documentRemove", "employees", d.employeeId, { kind: d.kind, label: docLabel(d.kind) }, { kind: d.kind, label: docLabel(d.kind) });
  return okVoid(`${docLabel(d.kind)} removed`);
}

/** The document row for a kind, for the file route. */
export async function documentFor(employeeId: string, kind: string) {
  const [d] = await db.select().from(hrmsEmployeeDocuments).where(and(eq(hrmsEmployeeDocuments.employeeId, employeeId), eq(hrmsEmployeeDocuments.kind, kind)));
  return d ?? null;
}

/* ================================================================= FACTS */

/**
 * The record's own facts: education, blood group, employment type, native
 * place and the emergency contact's name and relation. Not sheet columns, so
 * saving them does not take the row from the sheet (no `hrmsDecidedAt`).
 */
export async function saveRecordFacts(ctx: HrmsContext, employeeId: string, v: Values): Promise<Result> {
  if (!has(ctx, "hr")) return notHr();
  const e = await employeeOf(employeeId);
  if (!e) return err("That employee no longer exists.", "not_found");
  const blood = text(v.bloodGroup)?.replace("-", "−") ?? null;
  if (blood && !(BLOOD_GROUPS as readonly string[]).includes(blood)) return fieldErr("bloodGroup", "Pick a blood group");
  const type = text(v.employmentType);
  if (type && !(EMPLOYMENT_TYPES as readonly string[]).includes(type)) return fieldErr("employmentType", "Pick an employment type");
  const cols = {
    education: text(v.education),
    bloodGroup: blood,
    employmentType: type,
    nativePlace: text(v.nativePlace),
    emergencyContactName: text(v.emergencyName),
    emergencyContactRelation: text(v.emergencyRelation),
  };
  const changed = Object.fromEntries(Object.entries(cols).filter(([k, val]) => (e as Record<string, unknown>)[k] !== val));
  if (!Object.keys(changed).length) return okVoid("Nothing changed");
  await db
    .update(employees)
    .set({ ...cols, updatedAt: new Date() })
    .where(eq(employees.id, employeeId));
  await hrmsAudit(ctx, "hrms.record.facts", "employees", employeeId, null, changed);
  return okVoid("Record updated");
}

/* ============================================================== REMINDER */

/** Tell the employee what their record is still missing — in the bell and on the phone. */
export async function sendRecordReminder(ctx: HrmsContext, employeeId: string): Promise<Result> {
  if (!has(ctx, "hr")) return notHr();
  const rec = await employeeRecord(ctx, employeeId, "hr");
  if (!rec) return err("That employee no longer exists.", "not_found");
  if (!rec.missing.length) return err("Nothing is missing from this record.", "rule_violation");
  const to = await usersOfEmployees([employeeId]);
  if (!to.length) return err(`${rec.employee.name} has no MahekOne sign-in to remind. Give them access first.`, "rule_violation");
  const list = rec.missing.join(", ");
  await tellEmployees("hrms.record.reminder", "employee", ctx.user.id, [employeeId], {
    title: "HR needs a few things for your record",
    body: `Missing: ${list}. Bring the originals to HR, or fill in what you can under Edit my details.`,
    kind: "warn",
    href: hrmsLink("employees", { open: employeeId }),
  });
  await hrmsAudit(ctx, "hrms.record.reminder", "employees", employeeId, null, { missing: list });
  return okVoid(`Reminder sent to ${rec.employee.name}`);
}


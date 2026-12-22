/* ---------------------------------------------------------------------------
 * STATUTORY RATES CHANGE BY A VERSION, NOT BY AN EDIT (HRMS PRD §8, §15).
 *
 * PF, ESIC, the PT slabs and the February divisor used to be settings anyone
 * with settings access saved, applied to every calculation from that moment —
 * including a recalculated past month. A change now goes
 *
 *     Admin drafts → HR reviews → the Owner approves
 *
 * three different people, and takes effect from the first of a month that no
 * approved or paid payroll has reached. Each version is kept, so any month can
 * say which rates it was worked on. Until the first approved version, the
 * stored settings stand as the baseline, so adding this moved nothing.
 *
 * PURE: no I/O. The service wires it to data.
 * ------------------------------------------------------------------------- */

export type PtSlabs = { female: { upToPaise: number; pt: number }[]; male: { upToPaise: number; pt: number }[]; rest: number; february: number };

/** What a version carries — the statutory part of the payroll configuration. */
export type StatutoryValues = {
  pfRatePercent: number;
  pfCapPaise: number;
  employerPfExtraPercent: number;
  esicEmployeePercent: number;
  esicEmployerPercent: number;
  esicCeilingPaise: number;
  februaryDays: number;
  ptSlabs: PtSlabs;
};

/** The settings these values replace — saved only through a version from now on. */
export const STATUTORY_KEYS = [
  "hrms.payroll.pfRatePercent",
  "hrms.payroll.pfCapPaise",
  "hrms.payroll.employerPfExtraPercent",
  "hrms.payroll.esicEmployeePercent",
  "hrms.payroll.esicEmployerPercent",
  "hrms.payroll.esicCeilingPaise",
  "hrms.payroll.februaryDays",
  "hrms.payroll.ptSlabs",
] as const;

export const isStatutoryKey = (k: string): boolean => (STATUTORY_KEYS as readonly string[]).includes(k);

export const STATUTORY_WORKFLOW_HINT = "Statutory rates change through Pay → Statutory rates: an Admin draft, HR review, then the Owner’s approval, from a month nothing has been approved in yet.";

export type StatutoryStatus = "draft" | "in_review" | "awaiting_owner" | "approved" | "rejected" | "withdrawn";
export type StatutoryStep = "edit" | "submit" | "withdraw" | "review" | "sendBack" | "approve" | "reject";

export type VersionPeople = { status: StatutoryStatus; draftedById: string; reviewedById: string | null };

/**
 * Why this person may not take this step on this version, or null when they
 * may. The powers are the caller's to check; this is who and when.
 *  - edit / submit / withdraw: the drafter, while it is a draft (withdraw also in review).
 *  - review: HR, never the drafter.
 *  - sendBack: whoever is reviewing or deciding, never the drafter.
 *  - approve / reject: the Owner, never the drafter and never the reviewer.
 */
export function statutoryStepRefusal(v: VersionPeople, step: StatutoryStep, userId: string): string | null {
  const s = v.status;
  switch (step) {
    case "edit":
    case "submit":
      if (s !== "draft") return `Only a draft is changed or sent for review. This one is ${label(s)}.`;
      if (v.draftedById !== userId) return "Somebody else drafted this. Only they change it or send it for review.";
      return null;
    case "withdraw":
      if (s !== "draft" && s !== "in_review") return `Only a draft, or one still with HR, is withdrawn. This one is ${label(s)}.`;
      if (v.draftedById !== userId) return "Only whoever drafted it withdraws it.";
      return null;
    case "review":
      if (s !== "in_review") return `Only a version waiting for HR is reviewed. This one is ${label(s)}.`;
      if (v.draftedById === userId) return "You drafted this, so somebody else reviews it.";
      return null;
    case "sendBack":
      if (s !== "in_review" && s !== "awaiting_owner") return `Only a version under review is sent back. This one is ${label(s)}.`;
      if (v.draftedById === userId) return "You drafted this. Withdraw it instead of sending it back.";
      return null;
    case "approve":
    case "reject":
      if (s !== "awaiting_owner") return s === "in_review" ? "HR reviews it before the Owner decides." : `Only a version waiting for the Owner is decided. This one is ${label(s)}.`;
      if (v.draftedById === userId) return "You drafted this, so somebody else approves it.";
      if (v.reviewedById === userId) return "You reviewed this, so somebody else approves it.";
      return null;
  }
}

export function label(s: StatutoryStatus): string {
  return { draft: "a draft", in_review: "with HR for review", awaiting_owner: "waiting for the Owner", approved: "approved", rejected: "rejected", withdrawn: "withdrawn" }[s];
}

/** The month a date falls in, "YYYY-MM". */
const monthOfDate = (d: string) => d.slice(0, 7);

/**
 * Why a version may not take effect from this date, or null. It starts on the
 * first of a month, and strictly after the latest month an approved or paid
 * payroll has reached — a change never reaches back into money already
 * approved. (`lockedThrough` is that month, "YYYY-MM", or null.)
 */
export function effectiveFromRefusal(effectiveFrom: string, lockedThrough: string | null): string | null {
  if (!/^\d{4}-\d{2}-01$/.test(effectiveFrom)) return "A rate takes effect from the first of a month.";
  if (lockedThrough && monthOfDate(effectiveFrom) <= lockedThrough) return `Payroll has already been approved for ${lockedThrough}, so a change cannot start before ${nextMonth(lockedThrough)}.`;
  return null;
}

export function nextMonth(m: string): string {
  const [y, mo] = m.split("-").map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
}

/**
 * Which approved version a month is worked on: the latest whose date is on or
 * before the month's first day. Ties go to the one approved last. Null means
 * the baseline settings stand.
 */
export function versionFor<T extends { effectiveFrom: string; approvedAt: string }>(approved: T[], month: string): T | null {
  const day = `${month}-01`;
  let best: T | null = null;
  for (const v of approved) {
    if (v.effectiveFrom > day) continue;
    if (!best || v.effectiveFrom > best.effectiveFrom || (v.effectiveFrom === best.effectiveFrom && v.approvedAt > best.approvedAt)) best = v;
  }
  return best;
}

/* ------------------------------------------------------------ the form */

const rupees = (paise: number) => String(paise / 100);
const slabLine = (list: { upToPaise: number; pt: number }[]) => list.map((x) => `${rupees(x.upToPaise)}=${rupees(x.pt)}`).join(", ");

/** The values as the form's text boxes hold them (rupees, not paise). */
export function valuesToForm(v: StatutoryValues): Record<string, string> {
  return {
    pfRate: String(v.pfRatePercent),
    pfCap: rupees(v.pfCapPaise),
    pfEmployerExtra: String(v.employerPfExtraPercent),
    esicEmployee: String(v.esicEmployeePercent),
    esicEmployer: String(v.esicEmployerPercent),
    esicCeiling: rupees(v.esicCeilingPaise),
    februaryDays: String(v.februaryDays),
    ptMale: slabLine(v.ptSlabs.male),
    ptFemale: slabLine(v.ptSlabs.female),
    ptRest: rupees(v.ptSlabs.rest),
    ptFebruary: rupees(v.ptSlabs.february),
  };
}

const num = (s: string | undefined): number | null => {
  const t = (s ?? "").trim();
  if (!t || !/^\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
};
const toPaise = (s: string | undefined): number | null => {
  const n = num(s);
  return n == null ? null : Math.round(n * 100);
};

/** "7500=0, 10000=175" → slabs in paise; null when it is not that. Ascending, each cap above the last. */
export function parseSlabs(text: string | undefined): { upToPaise: number; pt: number }[] | null {
  const t = (text ?? "").trim();
  if (!t) return [];
  const out: { upToPaise: number; pt: number }[] = [];
  for (const part of t.split(",")) {
    const m = part.trim().match(/^(\d+(?:\.\d+)?)\s*=\s*(\d+(?:\.\d+)?)$/);
    if (!m) return null;
    const upToPaise = Math.round(Number(m[1]) * 100);
    if (out.length && upToPaise <= out[out.length - 1].upToPaise) return null;
    out.push({ upToPaise, pt: Math.round(Number(m[2]) * 100) });
  }
  return out;
}

export type ReadResult = { ok: true; values: StatutoryValues } | { ok: false; field: string; message: string };

/** The form's text boxes as values, or the first field that is not right. */
export function valuesFromForm(h: Record<string, string | undefined>): ReadResult {
  const bad = (field: string, message: string): ReadResult => ({ ok: false, field, message });
  const pfRate = num(h.pfRate);
  if (pfRate == null || pfRate > 100) return bad("pfRate", "A rate between 0 and 100");
  const pfCap = toPaise(h.pfCap);
  if (pfCap == null) return bad("pfCap", "An amount in rupees");
  const extra = num(h.pfEmployerExtra);
  if (extra == null || extra > 100) return bad("pfEmployerExtra", "A rate between 0 and 100");
  const esicE = num(h.esicEmployee);
  if (esicE == null || esicE > 100) return bad("esicEmployee", "A rate between 0 and 100");
  const esicR = num(h.esicEmployer);
  if (esicR == null || esicR > 100) return bad("esicEmployer", "A rate between 0 and 100");
  const ceil = toPaise(h.esicCeiling);
  if (ceil == null) return bad("esicCeiling", "An amount in rupees");
  const feb = num(h.februaryDays);
  if (feb == null || !Number.isInteger(feb) || feb < 28 || feb > 31) return bad("februaryDays", "28 to 31 days");
  const male = parseSlabs(h.ptMale);
  if (!male) return bad("ptMale", "Like 7500=0, 10000=175 — each limit above the last");
  const female = parseSlabs(h.ptFemale);
  if (!female) return bad("ptFemale", "Like 25000=0 — each limit above the last");
  const rest = toPaise(h.ptRest);
  if (rest == null) return bad("ptRest", "An amount in rupees");
  const february = toPaise(h.ptFebruary);
  if (february == null) return bad("ptFebruary", "An amount in rupees");
  return {
    ok: true,
    values: { pfRatePercent: pfRate, pfCapPaise: pfCap, employerPfExtraPercent: extra, esicEmployeePercent: esicE, esicEmployerPercent: esicR, esicCeilingPaise: ceil, februaryDays: feb, ptSlabs: { female, male, rest, february } },
  };
}

const FIELD_LABEL: Record<string, string> = {
  pfRate: "Employee PF rate (%)",
  pfCap: "PF cap (₹)",
  pfEmployerExtra: "Employer PF extra (%)",
  esicEmployee: "Employee ESIC (%)",
  esicEmployer: "Employer ESIC (%)",
  esicCeiling: "ESIC ceiling (₹ gross)",
  februaryDays: "February divisor (days)",
  ptMale: "PT slabs, male",
  ptFemale: "PT slabs, female",
  ptRest: "PT above the last slab (₹)",
  ptFebruary: "PT in February (₹)",
};
export const statutoryFieldLabel = (k: string) => FIELD_LABEL[k] ?? k;

/** What a version changes against another, one line each — what the reviewer and the Owner read. */
export function changeLines(from: StatutoryValues, to: StatutoryValues): string[] {
  const a = valuesToForm(from);
  const b = valuesToForm(to);
  return Object.keys(a)
    .filter((k) => a[k] !== b[k])
    .map((k) => `${FIELD_LABEL[k]}: ${a[k] || "none"} → ${b[k] || "none"}`);
}

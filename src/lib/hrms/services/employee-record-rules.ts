/* ---------------------------------------------------------------------------
 * THE EMPLOYEE RECORD'S RULES (Dec 2026, the canvas's record page). Pure and
 * client-safe: the record page, its dialogs and the handlers read the same
 * lists, masks and nominee arithmetic, so a screen cannot offer what the
 * server would refuse.
 * ------------------------------------------------------------------------- */

/** The parts of a record HR verifies. A part stays verified while its facts are unchanged. */
export const RECORD_PARTS = ["personal", "address_current", "address_permanent", "bank", "family"] as const;
export type RecordPart = (typeof RECORD_PARTS)[number];

export const PART_LABEL: Record<RecordPart, string> = {
  personal: "Personal",
  address_current: "Current address",
  address_permanent: "Permanent address",
  bank: "Bank",
  family: "Family, dependents & nominees",
};

/** The joining documents, in the canvas's order. `experience` is asked for only when a previous employer is on record. */
export const JOINING_DOCUMENTS = [
  { kind: "aadhaar", label: "Aadhaar" },
  { kind: "pan", label: "PAN" },
  { kind: "bank_proof", label: "Bank proof" },
  { kind: "address_proof", label: "Address proof" },
  { kind: "education", label: "Education certificate" },
  { kind: "experience", label: "Experience letter" },
  { kind: "appointment", label: "Appointment letter" },
] as const;
export type DocumentKind = (typeof JOINING_DOCUMENTS)[number]["kind"];
export const isDocumentKind = (k: string): k is DocumentKind => JOINING_DOCUMENTS.some((d) => d.kind === k);

/** The documents a complete record holds (education and experience depend on the person). */
export const REQUIRED_DOCUMENTS: DocumentKind[] = ["aadhaar", "pan", "bank_proof", "address_proof", "appointment"];

export const EMPLOYMENT_TYPES = ["Probation", "Permanent", "Contract", "Trainee"] as const;
export const BLOOD_GROUPS = ["A+", "A−", "B+", "B−", "AB+", "AB−", "O+", "O−"] as const;
export const FAMILY_RELATIONS = ["Spouse", "Son", "Daughter", "Father", "Mother", "Brother", "Sister", "Other"] as const;

export const SCHEMES = [
  { key: "pf", label: "PF", short: "PF" },
  { key: "esic", label: "ESIC", short: "ESIC" },
  { key: "insurance", label: "Insurance", short: "Ins." },
] as const;
export type SchemeKey = (typeof SCHEMES)[number]["key"];

export type FamilyCover = {
  id?: string;
  name: string;
  covered: Record<SchemeKey, boolean>;
  share: Record<SchemeKey, number>;
};

/** "•••• •••• 4821" — what anybody but a revealer sees of an Aadhaar. */
export const maskAadhaar = (last4: string | null | undefined) => (last4 ? `•••• •••• ${last4}` : "");
/** "•••••3421K" — the last five characters of a PAN. */
export const maskPan = (pan: string | null | undefined) => (pan ? `•••••${pan.slice(-5)}` : "");
/** "••••7712" — a bank account by its last four. */
export const maskAccount = (last4: string | null | undefined) => (last4 ? `••••${last4}` : "");
/** "+91 98•• ••• 412" — a mobile number, recognisable and not callable. */
export function maskPhone(v: string | null | undefined): string {
  const d = String(v ?? "").replace(/\D/g, "").slice(-10);
  if (d.length < 6) return d ? "•••" : "";
  return `+91 ${d.slice(0, 2)}•• ••• ${d.slice(-3)}`;
}

/**
 * Which schemes still want a nominee: somebody is covered under it and the
 * shares named come to less than 100%. A scheme nobody is covered under asks
 * for nothing.
 */
export function nomineeGaps(members: FamilyCover[]): SchemeKey[] {
  return SCHEMES.filter((s) => members.some((m) => m.covered[s.key]) && members.reduce((a, m) => a + (m.covered[s.key] ? m.share[s.key] : 0), 0) < 100).map((s) => s.key);
}

/**
 * Why a set of family members cannot be saved, or null. A share is a whole
 * percent from 0 to 100, only for a scheme the person is covered under, and a
 * scheme's shares never add past 100.
 */
export function familyRefusal(members: FamilyCover[]): { field: string; error: string } | null {
  for (const m of members)
    for (const s of SCHEMES) {
      const v = m.share[s.key];
      if (!Number.isInteger(v) || v < 0 || v > 100) return { field: `${s.key}Share`, error: `A ${s.label} share is a whole percent from 0 to 100` };
      if (v > 0 && !m.covered[s.key]) return { field: `${s.key}Share`, error: `${m.name || "This person"} is not covered under ${s.label}, so cannot be its nominee` };
    }
  for (const s of SCHEMES) {
    const total = members.reduce((a, m) => a + m.share[s.key], 0);
    if (total > 100) return { field: `${s.key}Share`, error: `${s.label} nominee shares come to ${total}%; they cannot pass 100%` };
  }
  return null;
}

/** "PF 100% · Ins. 50%" — one person's nominee shares, as the canvas writes them. */
export const shareLine = (m: FamilyCover) =>
  SCHEMES.filter((s) => m.share[s.key] > 0)
    .map((s) => `${s.short} ${m.share[s.key]}%`)
    .join(" · ");

/** "PF · ESIC · Insurance" — what a person is covered under. */
export const coverLine = (m: FamilyCover) =>
  SCHEMES.filter((s) => m.covered[s.key])
    .map((s) => s.label)
    .join(" · ");

/** "1 yr 9 mo" — time with the company, from two ISO dates. */
export function serviceLength(from: string, to: string): string {
  const [y1, m1, d1] = from.split("-").map(Number);
  const [y2, m2, d2] = to.split("-").map(Number);
  const months = Math.max(0, (y2 - y1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0));
  const y = Math.floor(months / 12);
  const m = months % 12;
  if (!y) return `${m} mo`;
  return m ? `${y} yr ${m} mo` : `${y} yr`;
}

/** A reveal's reason: something a reader of the log can understand. */
export const revealReasonRefusal = (reason: string) => (reason.trim().length < 4 ? "Say why you need the full number — it is logged with your name" : null);

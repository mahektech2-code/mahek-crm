import "server-only";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { employees, hireApplications, hireAssetIssues, hireDocuments, hireEmploymentDocs, hireOffers, hireOnboardingItems, trainingEnrollments, users } from "@/db/schema";
import { APP_TIMEZONE } from "@/lib/business-date";
import { listUserApps } from "@/lib/access";
import type { HireContext } from "@/lib/hire/access";
import { can as hireCan, ROLE_LABEL } from "@/lib/hire/roles";
import type { BlueprintDefinition } from "@/lib/hire/blueprint-types";
import type { OnboardingStatus } from "@/lib/hire/engines/onboarding";
import { loadBlueprint } from "@/lib/hire/services/core";
import { onboardingRows, type OnboardRow } from "@/lib/hire/services/onboarding-board";
import { enrollmentView } from "@/lib/training/service";
import { MODULE_STATE_LABEL } from "@/lib/training/types";
import type { HrmsContext } from "../access";

/* ---------------------------------------------------------------------------
 * HRMS'S ONBOARDING BOARD (Dec 2026, the canvas's Onboarding screen) — a
 * READER of Hire, never a second onboarding system.
 *
 * Hire runs onboarding: the offer, documents and verification, employment
 * documents and their courier, provisioning the account, assets and the
 * training track (docs/agents/hire.md). Its onboarding status is DERIVED from
 * those records by `engines/onboarding.ts`, and Hire's own board reads it
 * through `onboardingRows`. This reads the same rows — with the scope of
 * Hire's Onboarding role, everybody past an advanced gate or hired — and
 * lays them on the canvas's eight stages. Every act (ask for a document,
 * verify, prepare a letter, provision, issue an asset) is Hire's, so every
 * card and button links into Hire. Nothing here writes.
 *
 * The HR team holds the screen (`hr("hr")`); somebody holding it without Hire
 * sees the board and is told the acts are in Hire.
 * ------------------------------------------------------------------------- */

export const ONB_STAGES = [
  { n: 1, label: "Selected" },
  { n: 2, label: "Terms agreed" },
  { n: 3, label: "Documents" },
  { n: 4, label: "Verification" },
  { n: 5, label: "Offer & appointment" },
  { n: 6, label: "Signatures" },
  { n: 7, label: "Assets" },
  { n: 8, label: "Induction & training" },
] as const;

/** Where in Hire each status's work is done — the same map Hire's own board uses. */
const WHERE: Partial<Record<OnboardingStatus, string>> = {
  selected: "/hire/offers",
  compensation_discussion: "/hire/offers",
  awaiting_acceptance: "/hire/offers",
  accepted: "/hire/offers",
  document_collection: "/hire/documents",
  verification: "/hire/documents",
  employment_documents: "/hire/employment-docs",
  courier_pending: "/hire/employment-docs",
  ready_to_provision: "/hire/provision",
  assets_pending: "/hire/induction",
  training: "/hire/induction",
  training_completed: "/hire/induction",
  onboarding_completed: "/hire/induction",
};

/** A Hire stage type, for somebody on hold: the canvas stage they were held at. */
const HELD_AT: Record<string, number> = { compensation: 1, document_collection: 3, reference_check: 4, employment_docs: 5, system_setup: 7, checklist: 7, training: 8 };

/**
 * Hire's fourteen statuses on the canvas's eight stages. PURE.
 *  - Selected: past the gate, until the offer is accepted (drafting, negotiating, issued).
 *  - Terms agreed: the offer accepted.
 *  - Documents / Verification: as Hire says.
 *  - Offer & appointment: employment documents (offer letter, contract…) being prepared and approved, none sent.
 *  - Signatures: sent for signature, or their hard copies on the courier.
 *  - Assets: everything back and the account to create, then the kit issued and acknowledged.
 *  - Induction & training: the training track, and the month after it finished.
 */
export function canvasStage(ob: OnboardingStatus, liveStageType: string, empDocsSent: boolean): number {
  switch (ob) {
    case "selected":
    case "compensation_discussion":
    case "awaiting_acceptance":
      return 1;
    case "accepted":
      return 2;
    case "document_collection":
      return 3;
    case "verification":
      return 4;
    case "employment_documents":
      return empDocsSent ? 6 : 5;
    case "courier_pending":
      return 6;
    case "ready_to_provision":
    case "assets_pending":
      return 7;
    case "training":
    case "training_completed":
    case "onboarding_completed":
      return 8;
    default:
      return HELD_AT[liveStageType] ?? 1;
  }
}

/** Hire's Onboarding role, as a read-only context: its scope is everybody past an advanced gate, or hired. */
function readerContext(ctx: HrmsContext): HireContext {
  return { user: ctx.user, role: "onboarding", roleLabel: ROLE_LABEL.onboarding, can: (cap) => hireCan("onboarding", cap) };
}

export type OnbCard = {
  id: string;
  name: string;
  role: string;
  location: string | null;
  stage: number;
  ob: OnboardingStatus;
  line: string;
  tone: "late" | "done" | "held" | null;
  days: number;
  /** Where in Hire the card's next act is done. */
  hireHref: string;
  recordHref: string;
};

export type OnbBoard = { cards: OnbCard[]; hire: boolean };

/** The board: every card, on its stage, in the order they entered it. */
export async function onboardingBoard(ctx: HrmsContext, nowMs: number): Promise<OnbBoard> {
  const [rows, apps] = await Promise.all([onboardingRows(readerContext(ctx), nowMs), listUserApps(ctx.user.id)]);
  const sent = await sentEmploymentDocs(rows);
  const cards = rows.map((r): OnbCard => {
    const stage = canvasStage(r.ob, r.liveStageType, sent.has(r.id));
    const days = Math.floor(r.hoursInStage / 24);
    const line =
      r.ob === "on_hold"
        ? `On hold${r.holdReason ? ` · ${r.holdReason}` : ""}`
        : r.ob === "selected"
          ? `from Hire · ${days === 0 ? "today" : `${days} day${days === 1 ? "" : "s"}`}`
          : r.line;
    return {
      id: r.id,
      name: r.name,
      role: r.blueprintTitle,
      location: r.location,
      stage,
      ob: r.ob,
      line,
      tone: r.ob === "on_hold" ? "held" : r.late ? "late" : r.ob === "onboarding_completed" || r.ob === "training_completed" ? "done" : null,
      days,
      hireHref: `${WHERE[r.ob] ?? `/hire/c/${r.id}`}?app=${r.id}`,
      recordHref: `/hire/c/${r.id}`,
    };
  });
  return { cards, hire: apps.includes("hire") };
}

async function sentEmploymentDocs(rows: OnboardRow[]): Promise<Set<string>> {
  const ids = rows.filter((r) => r.ob === "employment_documents").map((r) => r.id);
  const out = new Set<string>();
  for (const id of ids) {
    const docs = await db.select({ status: hireEmploymentDocs.status }).from(hireEmploymentDocs).where(and(eq(hireEmploymentDocs.applicationId, id), isNull(hireEmploymentDocs.supersededById)));
    if (docs.some((d) => d.status === "sent" || d.status === "signed" || d.status === "filed")) out.add(id);
  }
  return out;
}

/* ================================================================ detail */

export type OnbDocLine = { key: string; label: string; state: "verified" | "to_verify" | "requested" | "failed" | "waived" | "missing"; note: string };
export type OnbReadyLine = { label: string; value: string; tone: "done" | "todo" | "na" };
export type OnbTrainingLine = { label: string; note: string };

export type OnbDetail = {
  card: OnbCard;
  /** "₹16,000 gross a month · ₹2,40,000 CTC a year" pieces, and when they join. */
  joining: string | null;
  grossMonthPaise: number | null;
  ctcPaise: number | null;
  /** Documents asked of the candidate, and when first asked; documents HR put in for them. */
  asked: { count: number; first: string | null };
  docs: OnbDocLine[];
  docsDue: number;
  ready: OnbReadyLine[];
  induction: OnbTrainingLine[];
  training: OnbTrainingLine[];
  trackTitle: string | null;
  employeeRecord: { linked: boolean; code: string | null; accountName: string | null } | null;
};

/** "18 Dec": a stored date as written, a moment in the business's zone. */
const fmtDay = (d: Date | string) =>
  typeof d === "string"
    ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${d}T00:00:00Z`))
    : new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: APP_TIMEZONE }).format(d);

/** One card's record, read from Hire: the offer, every required document, the kit and the training. */
export async function onboardingDetail(board: OnbBoard, appId: string, nowMs: number): Promise<OnbDetail | null> {
  const card = board.cards.find((c) => c.id === appId);
  if (!card) return null;
  const [app] = await db.select().from(hireApplications).where(eq(hireApplications.id, appId)).limit(1);
  if (!app) return null;
  const bp = await loadBlueprint(app.blueprintId);
  if (!bp) return null;
  const def: BlueprintDefinition = bp.definition;

  const [offers, docs, assets, items, enrols] = await Promise.all([
    db.select().from(hireOffers).where(and(eq(hireOffers.applicationId, appId), isNull(hireOffers.supersededById))).orderBy(desc(hireOffers.createdAt)),
    db.select().from(hireDocuments).where(and(eq(hireDocuments.applicationId, appId), isNull(hireDocuments.supersededById))),
    db.select().from(hireAssetIssues).where(and(eq(hireAssetIssues.applicationId, appId), isNull(hireAssetIssues.supersededById))),
    db.select().from(hireOnboardingItems).where(eq(hireOnboardingItems.applicationId, appId)),
    db.select({ id: trainingEnrollments.id, status: trainingEnrollments.status }).from(trainingEnrollments).where(eq(trainingEnrollments.applicationId, appId)),
  ]);

  const offer = offers.find((o) => o.status === "accepted") ?? offers[0] ?? null;
  const monthly = offer ? offer.basicPaise + (offer.components ?? []).filter((c) => c.per === "month").reduce((n, c) => n + c.amountPaise, 0) : null;

  /* ------------------------------------------------------------ documents */
  const docLines: OnbDocLine[] = def.documents.map((req) => {
    const d = docs.find((x) => x.requirementKey === req.key);
    const label = req.mandatory ? req.label : `${req.label} (if any)`;
    if (!d) return { key: req.key, label, state: req.mandatory ? "missing" : "waived", note: req.mandatory ? "not asked yet" : "optional" };
    switch (d.verificationStatus) {
      case "verified":
        return { key: req.key, label, state: "verified", note: d.verifiedAt ? `checked ${fmtDay(d.verifiedAt)}` : "checked" };
      case "waived":
        return { key: req.key, label, state: "waived", note: d.verificationNotes || "waived" };
      case "pending":
      case "manual_review":
        return { key: req.key, label, state: "to_verify", note: "received" };
      case "failed":
        return { key: req.key, label, state: "failed", note: d.verificationNotes || "did not pass" };
      default:
        return { key: req.key, label, state: "requested", note: d.requestedAt ? `asked ${fmtDay(d.requestedAt)} · not received` : "not received" };
    }
  });
  const ok = new Set(docLines.filter((l) => l.state === "verified" || l.state === "waived").map((l) => l.key));
  const docsDue = def.documents.filter((d) => d.mandatory && !ok.has(d.key)).length;
  const requested = docs.filter((d) => d.requestedAt);
  const first = requested.map((d) => d.requestedAt!).sort((a, b) => +a - +b)[0] ?? null;

  /* -------------------------------------------------------- ready, day one */
  const ready: OnbReadyLine[] = [];
  let employeeRecord: OnbDetail["employeeRecord"] = null;
  if (app.employeeUserId) {
    const [u] = await db.select({ name: users.name, employeeId: users.employeeId }).from(users).where(eq(users.id, app.employeeUserId)).limit(1);
    const [e] = u?.employeeId ? await db.select({ code: employees.employeeCode }).from(employees).where(eq(employees.id, u.employeeId)).limit(1) : [];
    employeeRecord = { linked: Boolean(e), code: e?.code ?? null, accountName: u?.name ?? null };
    ready.push({ label: "MahekOne account", value: "Created", tone: "done" });
    ready.push({ label: "Employee record", value: e ? e.code : "Not linked yet", tone: e ? "done" : "todo" });
  } else {
    ready.push({ label: "MahekOne account", value: "At provisioning", tone: "todo" });
  }
  for (const a of def.onboarding.assets) {
    const row = assets.find((x) => x.assetKey === a.key);
    const applicable = row ? row.applicable : (a.applicableByDefault ?? true);
    ready.push(
      !applicable
        ? { label: a.label, value: "Not for this role", tone: "na" }
        : row?.acknowledgedAt
          ? { label: a.label, value: "Acknowledged", tone: "done" }
          : row?.issuedOn
            ? { label: a.label, value: a.acknowledge ? "Issued · to acknowledge" : "Issued", tone: a.acknowledge ? "todo" : "done" }
            : { label: a.label, value: "To issue", tone: "todo" },
    );
  }
  for (const s of def.onboarding.setup) {
    const done = s.steps.filter((st) => items.some((i) => i.kind === "setup" && i.groupKey === s.key && i.itemKey === st.key && i.done)).length;
    ready.push({ label: s.system, value: done === s.steps.length ? "Set up" : `${done} of ${s.steps.length} steps`, tone: done === s.steps.length ? "done" : "todo" });
  }

  /* --------------------------------------------------- induction, training */
  const induction: OnbTrainingLine[] = def.onboarding.modules.map((m) => {
    const taught = m.topics.filter((t) => items.some((i) => i.kind === "topic" && i.groupKey === m.key && i.itemKey === t.key && i.done)).length;
    return { label: m.name, note: m.topics.length ? `${taught} of ${m.topics.length} topics taught` : "—" };
  });
  const en = enrols.find((e) => e.status !== "withdrawn");
  const view = en ? await enrollmentView(en.id, nowMs) : null;
  const training: OnbTrainingLine[] = (view?.modules ?? []).map((m) => ({
    label: m.title,
    note: `${MODULE_STATE_LABEL[m.state]}${m.bestScore != null ? ` · MCQ ${m.bestScore}%` : ""}${m.required ? "" : " · optional"}`,
  }));

  return {
    card,
    joining: offer?.joiningDate ? fmtDay(offer.joiningDate) : null,
    grossMonthPaise: monthly,
    ctcPaise: offer?.ctcPaise ?? null,
    asked: { count: requested.length, first: first ? fmtDay(first) : null },
    docs: docLines,
    docsDue,
    ready,
    induction,
    training,
    trackTitle: view?.track.title ?? null,
    employeeRecord,
  };
}

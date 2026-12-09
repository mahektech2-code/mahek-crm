import "server-only";
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { attachments, erpGodowns, erpInward, erpPurchaseOrders, erpRawMaterials, erpSuppliers, erpTests, users } from "@/db/schema";
import { holdsTick, tickFor, tickWhy } from "@/lib/erp/action-ticks";
import { erpContextFor, ErpNotPermitted, requireErpScreen } from "@/lib/erp/access";
import { lotNumber } from "@/lib/erp/engines/purchase";
import { poName } from "@/lib/erp/engines/purchase-flow";
import { testBucket, waitedTooLong, waitingText } from "@/lib/erp/engines/lot-testing";
import { EVIDENCE_FIELDS } from "@/lib/erp/engines/sfg-tests";
import type { ErpContext } from "@/lib/erp/access";
import { missingEvidence, recordInwardTest } from "@/lib/erp/screens/purchase";
import { screenModule } from "@/lib/erp/screens";
import { getConfig } from "@/lib/config/store";
import { calendarDate } from "@/lib/business-date";
import { today, type FactoryCtx } from "./server";
import type { LtField, LtInput, LtKit, LtLot, LtSave } from "./types";

/* ---------------------------------------------------------------------------
 * LOT TESTING FROM THE PHONE — ERP → Purchase → Lot testing, the same work.
 *
 * Nothing here decides anything the ERP does not. The queue is the ERP's
 * buckets (`engines/lot-testing.ts`); the evidence a lot is asked for is the
 * ERP's list for its tests (`EVIDENCE_FIELDS`, every piece required bar the pH
 * reading, as the ERP's form has it); Record test, Record evidence, Verify and
 * Not verified are the ERP screen's own handlers (`recordInwardTest`,
 * `forms.edit`, `actions.verify`, `actions.unverify`), run with the person's
 * OWN ERP context — so the screen access, the Edit tick and the `verifyTest`
 * power are checked exactly as `erpSubmitForm` and `erpRunAction` check them.
 *
 * It lists the lots at the phone's godown, as every factory screen does. The
 * test video is not taken on the phone (it records no sound, and the ERP does
 * not require one): a video already on a test is kept when evidence is saved.
 * ------------------------------------------------------------------------- */

const SCREEN = "testing";
/** How far back a decided lot stays on the list, as on Quality check. */
const DECIDED_DAYS = 7;

/** The field keys and the `erp_tests` columns they read from. */
const PHOTO_OF: Record<string, keyof typeof erpTests.$inferSelect> = {
  ph: "phPhotoId",
  color: "colorPhotoId",
  oil: "oilPhotoId",
  fast: "fastPhotoId",
  nc: "ncPhotoId",
  primer: "primerPhotoId",
  densityPhoto: "densityPhotoId",
  thermocol: "thermocolPhotoId",
  video: "videoId",
};

const NO_ACCESS = {
  title: "Lot testing is not on your account",
  text: "Lot testing on the phone follows ERP → Purchase → Lot testing.",
  fix: "Ask the office to give you Lot testing in the ERP.",
};

/** The evidence a lot's tests ask for, in the ERP form's order: every piece required but the pH reading. */
export function ltFields(tests: string[]): LtField[] {
  return EVIDENCE_FIELDS.filter((f) => tests.includes(f.test)).map((f) => ({
    k: f.k,
    l: f.l,
    t: f.t === "photo" ? "photo" : f.t === "num" ? "num" : "select",
    test: f.test,
    ...(f.opts ? { opts: [...f.opts] } : {}),
    ...(f.min != null ? { min: f.min } : {}),
    ...(f.max != null ? { max: f.max } : {}),
    req: f.k !== "phValue",
  }));
}

type Access = { ctx: ErpContext; canRecord: boolean; canEdit: boolean; canVerify: boolean; verifyWhy: string };

/** The person's own ERP, asked as the ERP's actions ask it. Null when Lot testing is not theirs. */
async function access(fc: FactoryCtx): Promise<Access | null> {
  const ctx = await erpContextFor(fc.user);
  if (!ctx.level) return null;
  try {
    await requireErpScreen(ctx, SCREEN);
  } catch (e) {
    if (e instanceof ErpNotPermitted) return null;
    throw e;
  }
  const tick = (kind: "forms" | "actions", id: string) => holdsTick(ctx, SCREEN, tickFor(SCREEN, kind, id));
  const verifyTick = tickFor(SCREEN, "actions", "verify");
  const verifyWhy = !ctx.powers.has("verifyTest") ? "Only the verifier decides a purchase test." : !tick("actions", "verify") ? tickWhy(SCREEN, verifyTick!) : "";
  return { ctx, canRecord: tick("forms", "new"), canEdit: tick("forms", "edit"), canVerify: !verifyWhy, verifyWhy };
}

/** "PR-15 · PO-2 · Asian Solvents": where the lot came from, as the ERP row says it. */
const lineOf = (pr: number, po: { poNumber: number | null; qmPoNo: string | null }, supplier: string | null) =>
  [`PR-${pr}`, po.poNumber != null ? poName({ poNumber: po.poNumber, qmPoNo: po.qmPoNo }) : null, supplier].filter(Boolean).join(" · ");

const qtyOf = (q: number | null | undefined, unit: string | null | undefined) => (q == null ? "" : `${Number(q).toLocaleString("en-IN", { maximumFractionDigits: 3 })} ${unit ?? ""}`.trim());

export async function lotTestKit(fc: FactoryCtx): Promise<LtKit> {
  const a = await access(fc);
  if (!a) return { ok: false, ...NO_ACCESS };
  const since: string = calendarDate(new Date(Date.now() - DECIDED_DAYS * 86_400_000));
  const [untested, tests, config] = await Promise.all([
    db
      .select({
        inw: erpInward,
        item: erpRawMaterials.name,
        itemCode: erpRawMaterials.code,
        tests: erpRawMaterials.testingList,
        godown: erpGodowns.name,
        supplier: erpSuppliers.name,
        partyCode: erpSuppliers.partyCode,
        poNumber: erpPurchaseOrders.poNumber,
        qmPoNo: erpPurchaseOrders.qmPoNo,
      })
      .from(erpInward)
      .innerJoin(erpRawMaterials, eq(erpRawMaterials.id, erpInward.rawMaterialId))
      .innerJoin(erpGodowns, eq(erpGodowns.id, erpInward.godownId))
      .innerJoin(erpSuppliers, eq(erpSuppliers.id, erpInward.supplierId))
      .leftJoin(erpPurchaseOrders, eq(erpPurchaseOrders.id, erpInward.poId))
      .where(and(eq(erpInward.routed, "Testing"), eq(erpInward.godownId, fc.godown.id), sql`not exists (select 1 from erp_tests t where t.inward_id = ${erpInward.id})`)),
    db
      .select({
        t: erpTests,
        item: erpRawMaterials.name,
        itemCode: erpRawMaterials.code,
        godown: erpGodowns.name,
        tester: users.name,
        supplier: erpSuppliers.name,
        partyCode: erpSuppliers.partyCode,
        receivedAt: erpInward.createdAt,
        poNumber: erpPurchaseOrders.poNumber,
        qmPoNo: erpPurchaseOrders.qmPoNo,
      })
      .from(erpTests)
      .innerJoin(erpRawMaterials, eq(erpRawMaterials.id, erpTests.rawMaterialId))
      .innerJoin(erpGodowns, eq(erpGodowns.id, erpTests.godownId))
      .leftJoin(users, eq(users.id, erpTests.testerId))
      .leftJoin(erpSuppliers, eq(erpSuppliers.id, erpTests.supplierId))
      .leftJoin(erpInward, eq(erpInward.id, erpTests.inwardId))
      .leftJoin(erpPurchaseOrders, eq(erpPurchaseOrders.id, erpInward.poId))
      /* Waiting is always read; a decided test only for the last week. */
      .where(and(eq(erpTests.godownId, fc.godown.id), or(isNull(erpTests.decidedAt), gte(erpTests.testingDate, since))))
      .orderBy(desc(erpTests.testingDate), desc(erpTests.prNumber)),
    getConfig(),
  ]);
  const waitHours = config["erp.purchase.testWaitingHours"];
  const now = Date.now();
  const waited = (at: Date | string) => {
    const ms = now - new Date(at).getTime();
    return { waiting: waitingText(ms), late: waitedTooLong(ms, waitHours) };
  };

  const toTest: LtLot[] = untested
    .map((x) => ({
      id: x.inw.id,
      bucket: "toTest" as const,
      lot: lotNumber(x.partyCode, x.itemCode, x.inw.prNumber),
      item: x.item,
      line: lineOf(x.inw.prNumber, x, x.supplier),
      qty: qtyOf(x.inw.quantity, x.inw.unit),
      godown: x.godown,
      received: x.inw.createdAt.toISOString(),
      ...waited(x.inw.createdAt),
      tests: x.tests,
      fields: ltFields(x.tests),
      values: {},
      missing: [],
      tester: null,
      date: null,
      remark: x.inw.remark ?? null,
    }))
    .sort((p, q) => p.received.localeCompare(q.received));

  const recorded: LtLot[] = tests.map((x) => {
    const t = x.t;
    const bucket = testBucket(t);
    const from = x.receivedAt ?? t.createdAt;
    const values: Record<string, string> = {};
    for (const [k, col] of Object.entries(PHOTO_OF)) {
      const v = t[col];
      if (typeof v === "string" && v) values[k] = v;
    }
    if (t.smell) values.smell = t.smell;
    if (t.density != null) values.density = String(t.density);
    if (t.phValue != null) values.phValue = String(t.phValue);
    return {
      id: t.id,
      bucket,
      lot: lotNumber(x.partyCode, x.itemCode, t.prNumber),
      item: x.item,
      line: lineOf(t.prNumber, x, x.supplier),
      qty: qtyOf(t.quantity, t.unit),
      godown: x.godown,
      received: new Date(from).toISOString(),
      ...(bucket === "toVerify" ? waited(from) : { waiting: null, late: false }),
      tests: t.tests,
      fields: ltFields(t.tests),
      values,
      missing: missingEvidence(t),
      tester: x.tester,
      date: t.testingDate,
      remark: t.remark,
    };
  });

  return {
    ok: true,
    today: today(),
    canRecord: a.canRecord,
    canEdit: a.canEdit,
    canVerify: a.canVerify,
    verifyWhy: a.verifyWhy,
    toTest,
    toVerify: recorded.filter((l) => l.bucket === "toVerify").sort((p, q) => p.received.localeCompare(q.received)),
    decided: recorded.filter((l) => l.bucket === "verified" || l.bucket === "failed"),
  };
}

/** Why a form is refused — the ERP's own words for the tick it needs. */
function whyNot(form: string): string {
  const t = tickFor(SCREEN, "forms", form);
  return t ? tickWhy(SCREEN, t) : "Lot testing in the ERP does not allow this on your account.";
}

/** The ERP's refusal, in the phone's three parts. */
function refusal(error: string, field?: string): LtSave {
  return { ok: false, title: "Not saved", text: error, fix: field ? "Check that piece of evidence and save again." : "Check it and try again.", ...(field ? { field } : {}) };
}

/**
 * Record test (a To test lot) or Record evidence (a recorded one), through the
 * ERP form handlers. The header is the ERP form's: the evidence by its keys,
 * the tester (the person saving, or the test's own tester on an edit), the
 * testing date (today, or the test's own), the remark.
 */
export async function saveLotTest(fc: FactoryCtx, input: LtInput): Promise<LtSave> {
  const a = await access(fc);
  if (!a) return { ok: false, ...NO_ACCESS };
  const id = String(input?.id ?? "");
  const values = (input?.values ?? {}) as Record<string, unknown>;
  const h: Record<string, string> = {};
  for (const k of [...Object.keys(PHOTO_OF), "smell", "density", "phValue"]) {
    const v = values[k];
    if (v != null && String(v).trim()) h[k] = String(v).trim().slice(0, 100);
  }
  h.remark = String(input?.remark ?? "").trim().slice(0, 1000);

  /* A photo is the sender's own fresh upload, or one already on this test: anybody else's file is refused. */
  const photos = Object.keys(PHOTO_OF).map((k) => h[k]).filter(Boolean);
  if (photos.length) {
    const rows = await db
      .select({ id: attachments.id, by: attachments.uploadedById, parentType: attachments.parentType, parentId: attachments.parentId })
      .from(attachments)
      .where(inArray(attachments.id, photos));
    const fine = new Set(rows.filter((r) => (r.parentId == null && r.by === fc.user.id) || (r.parentType === "erp_test" && r.parentId === id)).map((r) => r.id));
    const bad = Object.keys(PHOTO_OF).find((k) => h[k] && !fine.has(h[k]));
    if (bad) return { ok: false, title: "Take that photo again", text: "One of the photos is not one this phone took.", fix: "Take the photo again, then save.", field: bad };
  }

  if (input?.bucket === "toTest") {
    if (!a.canRecord) return refusal(whyNot("new"));
    const res = await recordInwardTest(a.ctx, id, { ...h, tester: fc.user.id, date: today() });
    if (!res.ok) return refusal(res.error, res.fieldErrors?.[0]?.field);
    return { ok: true, msg: res.message ?? "Test saved · waiting for the verifier" };
  }

  if (!a.canEdit) return refusal(whyNot("edit"));
  const [t] = await db.select({ testerId: erpTests.testerId, date: erpTests.testingDate, godownId: erpTests.godownId }).from(erpTests).where(eq(erpTests.id, id));
  if (!t) return refusal("That test no longer exists.");
  if (t.godownId !== fc.godown.id) return refusal("This test is at another godown.");
  const res = await screenModule(SCREEN)!.forms!.edit(a.ctx, { ...h, tester: t.testerId ?? fc.user.id, date: t.date }, [], id);
  if (!res.ok) return refusal(res.error, res.fieldErrors?.[0]?.field);
  return { ok: true, msg: res.message ?? "Evidence saved" };
}

/** Verify or Not verified, by the ERP's own actions — the `verifyTest` power and the Edit tick, as on the ERP. */
export async function decideLotTest(fc: FactoryCtx, id: string, verdict: "verify" | "unverify"): Promise<LtSave> {
  const a = await access(fc);
  if (!a) return { ok: false, ...NO_ACCESS };
  if (!a.canVerify) return refusal(a.verifyWhy);
  const [t] = await db.select({ godownId: erpTests.godownId }).from(erpTests).where(eq(erpTests.id, String(id ?? "")));
  if (!t) return refusal("That test no longer exists.");
  if (t.godownId !== fc.godown.id) return refusal("This test is at another godown.");
  const handler = screenModule(SCREEN)!.actions![verdict === "verify" ? "verify" : "unverify"];
  const res = await handler(a.ctx, String(id), {});
  if (!res.ok) return refusal(res.error);
  return { ok: true, msg: res.message ?? (verdict === "verify" ? "Verified" : "Marked Not Verified") };
}

/** May this person see this photo on the phone: their own upload, or evidence on a lot test while Lot testing is theirs. */
export async function mayViewLotPhoto(fc: FactoryCtx, attachmentId: string): Promise<boolean> {
  const [r] = await db.select({ by: attachments.uploadedById, parentType: attachments.parentType }).from(attachments).where(eq(attachments.id, attachmentId));
  if (!r) return false;
  if (r.by === fc.user.id) return true;
  return r.parentType === "erp_test" && fc.lots;
}

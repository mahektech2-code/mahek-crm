import "server-only";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { attachments, customers, erpTransports, erpVideos, users } from "@/db/schema";
import { err, fieldErr, okVoid } from "@/lib/result";
import { bindErpFiles } from "../attachments";
import { erpAudit, erpId, multi, stampLine, text, visibleCols, withoutHidden, type ScreenModule } from "../server";
import type { ActionSpec, CellValue, ColSpec, FormSpec, ListRow } from "../ui";
import type { ErpContext } from "../access";
import { monthId } from "../engines/sales";
import { refValues } from "../refs";
import { type Col, has, isErpManager, today } from "./common";
import { monthlySalesFor } from "./sales";
import { confirmImpact } from "@/lib/impact/registry";
import { readConfirmation } from "@/lib/impact/types";
import { tooWide, unscoped, windowWhere } from "../window";
import { syncBookOrders } from "../book";
import { CLOSED, freightWord, isPaidFreight, STAGES } from "../engines/logistics";
import { REGISTER_DEFAULT } from "../period";

/* ---------------------------------------------------------------------------
 * Logistics, customer requests and credit notes, order follow-up and help
 * videos (spec §12–§13).
 * ------------------------------------------------------------------------- */

/**
 * Where a consignment is. Mahek Plus's first two were "Dispatch from Bhiwandi"
 * and "Dispatch from Ambernath" — a godown written into the list, so a third
 * godown needed a code change (spec A-26). It is one "Dispatched" stage now,
 * and the screen names the godown from the order.
 */
export const MATERIAL_STAGES: string[] = [...STAGES];

/**
 * On the road: it has an LR and has not reached the party. Mahek Plus asked for
 * "Track / Don't Track" as well, which could only ever agree with these two
 * facts or contradict them.
 */
export const onTheRoad = (t: { lrNo: string | null; materialStage: string }) => !!t.lrNo && t.materialStage !== CLOSED;

/* ============================================================ transport */

type TransportScope = "transport" | "pendingLr" | "trackLr";

/**
 * The register of every bill in logistics, as a list. The Logistics desk
 * (src/app/erp/transport) is where the flow is worked; "All bills" is this list
 * read-only, and `pendingLr` / `trackLr` are kept as modules so a dashboard
 * tile, an alert or the AI LR reading that names them still resolves.
 */
/** The bills register is read by bill date; the LR and tracking lists are open work, read by state. */
const BILLS_WINDOW = { label: "Bill date", default: REGISTER_DEFAULT } as const;

function transportList(scope: TransportScope, key: string = scope): ScreenModule {
  const register = key === "allBills";
  const windowed = scope === "transport";
  return {
    key,
    ...(windowed ? { window: BILLS_WINDOW } : {}),
    async load(ctx, s) {
      const sc = s ?? unscoped();
      const where =
        scope === "pendingLr"
          ? sql`coalesce(${erpTransports.lrNo}, '') = ''`
          : scope === "trackLr"
            ? sql`coalesce(${erpTransports.lrNo}, '') <> '' and ${erpTransports.materialStage} <> ${CLOSED}`
            : windowWhere(sql`${erpTransports.billDate}`, sql`${erpTransports.id}`, sc);
      const wide = windowed ? tooWide(Number((await db.select({ n: sql<number>`count(*)::int` }).from(erpTransports).where(where))[0]?.n ?? 0), sc) : null;
      const rows = wide
        ? []
        : await db
            .select({
              t: erpTransports,
              party: customers.name,
              salesPerson: customers.salesPersonName,
              by: users.name,
              /* The vehicle trip and this bill's live share of its transport payment (0285) — Logistics → Trips & freight. */
              tripNo: sql<number | null>`(select tp.trip_no from erp_trips tp where tp.id = ${erpTransports.tripId})`,
              share: sql<number | null>`(select a.amount_paise from erp_transport_allocations a where a.transport_id = ${erpTransports.id} and not a.reversed)`,
            })
            .from(erpTransports)
            .innerJoin(customers, eq(customers.id, erpTransports.billingCustomerId))
            .leftJoin(users, eq(users.id, erpTransports.updatedById))
            .where(where)
            .orderBy(desc(erpTransports.billDate), desc(erpTransports.orderNo));
      const details = { monthly: await monthlySalesFor(rows.map((r) => r.t.billDate)) };
      const shown = rows.filter((r) => (scope === "pendingLr" ? !r.t.lrNo : scope === "trackLr" ? onTheRoad(r.t) : true));
      /* The godown a bill left from, for "Dispatched from …". */
      const nos = [...new Set(rows.map((r) => r.t.orderNo))];
      const from = new Map(
        (nos.length ? ((await db.execute(sql`select o.order_no as n, min(g.name) as g from erp_orders o join erp_godowns g on g.id = o.godown_id where o.order_no in ${nos} group by o.order_no`)) as unknown as { n: number; g: string }[]) : []).map((x) => [Number(x.n), x.g]),
      );
      const stageWord = (t: typeof rows[number]["t"]) => (t.materialStage === "Dispatched" && from.get(t.orderNo) ? `Dispatched from ${from.get(t.orderNo)}` : t.materialStage);
      const { featureState, pendingFor } = await import("../ai");
      const pendingLr = await pendingFor("photos");
      const photosOn = (await featureState("photos", true)).on;
      const all: Col[] = [
        { k: "orderNo", l: "Order no", t: "mono" },
        { k: "billDate", l: "Bill date", t: "d" },
        { k: "party", l: "Billing party", t: "b" },
        { k: "billNo", l: "Bill no", t: "mono" },
        { k: "lr", l: "LR no", t: "mono" },
        { k: "transporter", l: "Transporter", t: "t" },
        { k: "area", l: "Area", t: "t" },
        { k: "trip", l: "Trip", t: "mono" },
        { k: "vehicle", l: "Vehicle", t: "mono" },
        { k: "tripCost", l: "Transport cost (by litres)", t: "m" },
        { k: "track", l: "On the road", t: "s" },
        { k: "payment", l: "Payment type", t: "s" },
        { k: "extra", l: "Extra expense", t: "m" },
        { k: "note", l: "Note", t: "t" },
        { k: "stage", l: "Material stage", t: "s" },
        { k: "reminder", l: "Reminder call", t: "d" },
        { k: "salesMan", l: "Tag sales man", t: "t" },
        { k: "monthly", l: "Monthly sales", t: "m", pw: "viewSalesAmounts" },
      ];
      const { cols, hidden, hiddenKeys } = visibleCols(all, has(ctx));
      const monthly = details.monthly;
      return {
        spec: {
          screen: key,
          cols,
          hidden,
          groups: scope === "transport" ? ["billDate"] : ["transporter"],
          stats: [
            { l: "Bills" },
            { l: "Transporters", kind: "distinct", k: "transporter" },
            { l: "On the road", where: { k: "track", in: ["Yes"] }, tone: "info" },
            { l: "Delivered", where: { k: "stage", in: [CLOSED] }, tone: "success" },
            { l: "Call due", where: { flag: "today" }, tone: "warn" },
            { l: "Extra expense", kind: "sum", k: "extra" },
          ],
          filters: ["transporter", "stage", "payment", "track", "area", "salesMan", "extra", "tripCost"],
          readOnly: register,
          noDataLine:
            scope === "pendingLr" ? "Every dispatched bill has its LR number." : scope === "trackLr" ? "No consignment is being tracked." : "Nothing dispatched yet. A bill appears here once its first line is dispatch-verified.",
        },
        tooWide: wide,
        rows: shown.map((r): ListRow => {
          const t = r.t;
          const mid = monthId(t.billDate);
          return {
            id: t.id,
            v: withoutHidden(
              {
                orderNo: String(t.orderNo),
                billDate: t.billDate,
                party: r.party,
                billNo: t.billNo,
                lr: t.lrNo,
                transporter: t.transporter,
                area: t.area,
                trip: r.tripNo == null ? null : String(r.tripNo),
                vehicle: t.vehicleNo,
                tripCost: r.share == null ? null : Number(r.share),
                track: onTheRoad(t) ? "Yes" : "No",
                payment: freightWord(t.paymentType),
                extra: isPaidFreight(t.paymentType) ? t.extraExpensePaise : null,
                note: t.note,
                stage: stageWord(t),
                reminder: t.reminderDate,
                salesMan: r.salesPerson,
                monthly: mid ? (monthly.get(`${mid}|${t.billingCustomerId}`) ?? 0) : null,
              } as Record<string, CellValue>,
              hiddenKeys,
            ),
            flags: t.reminderDate && t.reminderDate <= today() && t.materialStage !== "Close - Received to Party" ? ["today"] : [],
            title: `${r.party} · bill ${t.billNo ?? t.orderNo}`,
            header: `${t.transporter ?? "No transporter"} · ${stageWord(t)}`,
            actions: register ? [] : [
              ...(pendingLr.has(t.id)
                ? [
                    { id: "aiLr", l: "Review LR reading", ai: true, primary: true, loadsForm: true } as ActionSpec,
                    { id: "aiLrReject", l: "Reject LR reading", confirm: "Reject the AI reading of this LR? Nothing changes." } as ActionSpec,
                  ]
                : photosOn && !t.lrNo
                  ? [{ id: "aiLrRead", l: "Read LR photo", ai: true, prompt: { title: "Photograph the lorry receipt", sub: "The LR number is read and checked against this bill; you confirm it before it is saved.", submit: "Read the LR", fields: [{ k: "photo", l: "LR photo", t: "photo" as const, req: true }] } } as ActionSpec]
                  : []),
              {
                id: "update",
                l: t.lrNo ? "Update consignment" : "Enter LR",
                primary: true,
                prompt: {
                  title: t.lrNo ? "Update the consignment" : "Enter the LR number",
                  sub: `${r.party} · bill ${t.billNo ?? "—"}`,
                  submit: "Save",
                  fields: [
                    { k: "lr", l: "Despatch LR no", t: "text" },
                    { k: "stage", l: "Material stage", t: "select", req: true, opts: MATERIAL_STAGES },
                    ...(t.materialStage === CLOSED ? [] : [{ k: "deliveredOn", l: "Received by the party on (needed to close)", t: "date" as const }]),
                    { k: "reminder", l: "Reminder call", t: "date" },
                    { k: "note", l: "Note", t: "area", mic: true },
                  ],
                  init: { lr: t.lrNo ?? "", stage: MATERIAL_STAGES.includes(t.materialStage) ? t.materialStage : "Dispatched", reminder: t.reminderDate ?? "", note: t.note ?? "" },
                },
              },
            ],
            by: stampLine(r.by, t.updatedAt).replace(/^Created/, "Updated"),
          };
        }),
      };
    },
    formLoaders: {
      aiLr: async (_ctx, id) => (await import("../ai-photos")).lrReviewForm(scope, id),
    },
    forms: {
      aiLr: async (ctx, h, _l, suggestionId) => (suggestionId ? (await import("../ai-photos")).applyLr(ctx, suggestionId, h) : err("No reading named.", "not_found")),
    },
    actions: {
      aiLrRead: async (ctx, id, v) => (await import("../ai-photos")).readLr(ctx, id, text(v.photo)),
      aiLrReject: async (ctx, id) => (await import("../ai-photos")).rejectPhotoReading(ctx, id),
      async update(ctx, id, values) {
        const stage = text(values.stage);
        if (!stage || !MATERIAL_STAGES.includes(stage)) return fieldErr("stage", "Material stage is required");
        const lr = text(values.lr);
        const track = onTheRoad({ lrNo: lr, materialStage: stage }) ? "Track" : "Don't Track";
        const [before] = await db.select().from(erpTransports).where(eq(erpTransports.id, id));
        if (!before) return err("That bill is not in transport follow-up.", "not_found");
        /* A shipment never closes without the day the goods arrived: the customer's page counts to it. */
        const closing = stage === CLOSED && before.materialStage !== CLOSED;
        const arrived = text(values.deliveredOn);
        if (closing) {
          if (!arrived || !/^\d{4}-\d{2}-\d{2}$/.test(arrived)) return fieldErr("deliveredOn", "Pick the day the party received it");
          if (arrived > today()) return fieldErr("deliveredOn", "Delivery cannot be in the future");
          if (before.billDate && arrived < before.billDate) return fieldErr("deliveredOn", `This left on ${before.billDate}; it cannot arrive before that`);
        }
        const after = { lrNo: lr, trackStatus: track, materialStage: stage, ...(closing ? { deliveredOn: arrived } : {}), reminderDate: text(values.reminder), note: text(values.note), updatedAt: new Date(), updatedById: ctx.user.id };
        await db.update(erpTransports).set(after).where(eq(erpTransports.id, id));
        await erpAudit(ctx, "erp.transport.update", "erp_transport", id, before, after);
        /* Where the goods are is what everybody else reads the order for. */
        if (stage !== before.materialStage) await syncBookOrders([before.orderNo]);
        return okVoid(lr && !before.lrNo ? `LR ${lr} recorded` : "Consignment updated");
      },
    },
  };
}

/* ================================================================ videos */

function youtubeId(url: string): string | null {
  const m = url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/))([\w-]{11})/);
  return m ? m[1] : null;
}

const YT = "YouTube link";
const UPLOAD = "Uploaded file";

/** YouTube serves a still for every video at a fixed address. */
function youtubeThumb(id: string | null): string {
  return id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : "";
}

/** The help video form, new or for one video. */
async function videoForm(id?: string): Promise<FormSpec | null> {
  const tags = await refValues("videoTag");
  let init: Record<string, string> = { source: YT };
  if (id) {
    const [v] = await db.select().from(erpVideos).where(eq(erpVideos.id, id));
    if (!v) return null;
    init = {
      title: v.title,
      source: v.source === "youtube" ? YT : UPLOAD,
      url: v.youtubeUrl ?? "",
      file: v.fileId ?? "",
      tags: v.tags.join("|"),
      description: v.description ?? "",
    };
  }
  return {
    screen: "videos",
    id: id ? "edit" : "new",
    recordId: id,
    title: id ? "Edit help video" : "New help video",
    submit: id ? "Save changes" : "Add video",
    init,
    header: [
      { k: "title", l: "Title", t: "text", req: true },
      { k: "source", l: "Video from", t: "select", req: true, opts: [YT, UPLOAD] },
      { k: "url", l: "YouTube link", t: "text", req: true, when: { k: "source", eq: YT } },
      { k: "file", l: "Video file", t: "video", req: true, when: { k: "source", eq: UPLOAD } },
      { k: "tags", l: "Search tags", t: "multi", opts: tags },
      { k: "description", l: "Description", t: "area" },
    ],
  };
}

async function saveVideo(ctx: ErpContext, h: Record<string, string>, id?: string) {
  if (!isErpManager(ctx)) return err("A manager adds and edits help videos.", "not_permitted");
  const title = text(h.title);
  if (!title) return fieldErr("title", "Give the video a title.");
  /* "From File Upload" is what a page loaded before the rename still sends. */
  const youtube = h.source !== UPLOAD && h.source !== "From File Upload";
  const url = youtube ? text(h.url) : null;
  if (youtube && (!url || !youtubeId(url))) return fieldErr("url", "Paste a YouTube link.");
  const file = youtube ? null : text(h.file);
  if (!youtube && !file) return fieldErr("file", "Upload the video.");
  const values = { title, source: youtube ? "youtube" : "file", youtubeUrl: url, fileId: file, tags: multi(h.tags), description: text(h.description) };
  if (id) {
    const [before] = await db.select().from(erpVideos).where(eq(erpVideos.id, id));
    if (!before) return err("That video was already removed.", "not_found");
    await db.transaction(async (tx) => {
      await tx.update(erpVideos).set(values).where(eq(erpVideos.id, id));
      /* A replaced upload is taken off with the change, as a deleted video's is. */
      if (before.fileId && before.fileId !== file)
        await tx
          .update(attachments)
          .set({ status: "removed", removedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(attachments.parentType, "erp_video"), eq(attachments.parentId, id), eq(attachments.id, before.fileId), eq(attachments.status, "available")));
      if (file && file !== before.fileId) await bindErpFiles(tx as unknown as typeof db, [file], "erp_video", id, ctx.user.id);
    });
    await erpAudit(ctx, "erp.video.edit", "erp_video", id, before, values);
    return okVoid(`"${title}" saved`);
  }
  const newId = erpId("vid");
  await db.transaction(async (tx) => {
    await tx.insert(erpVideos).values({ id: newId, ...values, createdById: ctx.user.id });
    await bindErpFiles(tx as unknown as typeof db, [file], "erp_video", newId, ctx.user.id);
  });
  await erpAudit(ctx, "erp.video.create", "erp_video", newId, null, { title });
  return okVoid(`"${title}" added`);
}

const videos: ScreenModule = {
  key: "videos",
  async load(ctx) {
    const rows = await db.select({ v: erpVideos, by: users.name }).from(erpVideos).leftJoin(users, eq(users.id, erpVideos.createdById)).orderBy(desc(erpVideos.createdAt));
    const cols: ColSpec[] = [
      { k: "title", l: "Title", t: "b" },
      { k: "tags", l: "Tags", t: "t" },
      { k: "description", l: "Description", t: "t", w: 320 },
      { k: "source", l: "Source", t: "s" },
    ];
    const editor = isErpManager(ctx);
    return {
      spec: {
        screen: "videos",
        cols,
        hidden: [],
        newForm: editor ? ((await videoForm()) ?? undefined) : undefined,
        newLabel: "New video",
        noDataLine: "No help videos yet.",
        cards: { img: "thumb", title: "title", lines: ["tags", "description"], empty: "", play: true, toggle: true },
      },
      rows: rows.map((r) => {
        const yt = r.v.youtubeUrl ? youtubeId(r.v.youtubeUrl) : null;
        return {
          id: r.v.id,
          v: { title: r.v.title, tags: r.v.tags.join(", "), description: r.v.description, source: r.v.source === "youtube" ? "YouTube" : "File", thumb: youtubeThumb(yt) },
          flags: [],
          title: r.v.title,
          header: r.v.tags.join(" · "),
          panel: { kind: "video", data: { youtube: yt, file: r.v.fileId, url: r.v.youtubeUrl } },
          actions: editor
            ? [
                { id: "edit", l: "Edit", primary: true, loadsForm: true },
                { id: "delete", l: "Delete", impact: { kind: "erp-video", id: r.v.id } },
              ]
            : [],
          by: stampLine(r.by, r.v.createdAt),
        };
      }),
    };
  },
  formLoaders: {
    edit: async (ctx, id) => (isErpManager(ctx) ? videoForm(id) : null),
  },
  forms: {
    new: (ctx, h) => saveVideo(ctx, h),
    edit: (ctx, h, _l, id) => saveVideo(ctx, h, id),
  },
  actions: {
    async delete(ctx, id, values) {
      if (!isErpManager(ctx)) return err("A manager removes help videos.", "not_permitted");
      const [v] = await db.select().from(erpVideos).where(eq(erpVideos.id, id));
      if (!v) return err("That video was already removed.", "not_found");
      const refusal = await confirmImpact("erp-video", id, readConfirmation(values));
      if (refusal) return refusal;
      await db.transaction(async (tx) => {
        await tx.delete(erpVideos).where(eq(erpVideos.id, id));
        /* An uploaded file went on being an available attachment of a video
           that no longer existed — never swept, since it still named a parent,
           and stored for good. It is taken off with the video, as a removed
           photo is: the row stays, retention decides the bytes. */
        await tx
          .update(attachments)
          .set({ status: "removed", removedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(attachments.parentType, "erp_video"), eq(attachments.parentId, id), eq(attachments.status, "available")));
      });
      await erpAudit(ctx, "erp.video.delete", "erp_video", id, v, null);
      return okVoid("Video removed");
    },
  },
};

export const LOGISTICS_SCREENS: ScreenModule[] = [
  transportList("transport"),
  transportList("transport", "allBills"),
  transportList("pendingLr"),
  transportList("trackLr"),
  videos,
];

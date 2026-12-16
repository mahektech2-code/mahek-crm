import "server-only";
import { asc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { productFormulations, products } from "@/db/schema";
import { canonicalName, matchKey } from "@/lib/catalogue";
import { err, fieldErr, okVoid, type Result } from "@/lib/result";
import type { ErpContext } from "../access";
import { refValues } from "../refs";
import { erpAudit, erpId, multi, stampLine, text, type ScreenModule } from "../server";
import type { ActionSpec, ColSpec, FormSpec, ListRow } from "../ui";
import { inTx, isErpManager, refuse, type Tx } from "./common";

/* ---------------------------------------------------------------------------
 * MASTERS → SFG PRODUCTS: the liquids an SFG batch makes, with the tests QC
 * must record for each — Raw materials, for what we make rather than buy.
 *
 * An SFG product IS a `product_formulations` row, the same one the Admin
 * Console's Catalogue lists (PRD §8: the ERP extends MahekOne's records rather
 * than copying them). So a name changed or a product added here is changed or
 * added there, and Retire is the catalogue's own `active`: the product leaves
 * New SFG batch, Recipes and the Factory app, while its SKUs keep selling.
 *
 * The Testing list is what SFG batches → QC approve asks for and requires
 * (`engines/sfg-tests.ts`). Because it decides what an approval needs, and a
 * name here is the catalogue's name, writing needs the ERP's manager level.
 * Reading is open to whoever holds the screen.
 * ------------------------------------------------------------------------- */

const NOT_A_MANAGER = "A manager changes an SFG product";

type Row = {
  id: string;
  name: string;
  notes: string | null;
  active: boolean;
  residual: boolean;
  tests: string[];
  createdAt: Date | string;
  brands: string | null;
  skus: number;
};

async function rowsOf(): Promise<Row[]> {
  return db
    .select({
      id: productFormulations.id,
      name: productFormulations.name,
      notes: productFormulations.notes,
      active: productFormulations.active,
      residual: productFormulations.isResidual,
      tests: productFormulations.testingList,
      createdAt: productFormulations.createdAt,
      brands: sql<string | null>`(select string_agg(b.name, ', ' order by b.name) from product_brands b where b.formulation_id = product_formulations.id)`,
      skus: sql<number>`(select count(*)::int from products p where p.formulation_id = product_formulations.id)`,
    })
    .from(productFormulations)
    .orderBy(asc(productFormulations.displayOrder), asc(productFormulations.name));
}

async function sfgProductForm(id?: string): Promise<FormSpec | null> {
  const active = await refValues("testingList");
  let init: Record<string, string> | undefined;
  let own: string[] = [];
  if (id) {
    const [r] = await db.select().from(productFormulations).where(eq(productFormulations.id, id));
    if (!r) return null;
    own = r.testingList.filter((t) => active.includes(t));
    init = { name: r.name, testingList: own.join("|"), remark: r.notes ?? "" };
  }
  return {
    screen: "sfgProducts",
    id: id ? "edit" : "new",
    recordId: id,
    title: id ? "Edit SFG product" : "New SFG product",
    sub: "QC approve on a batch of this product asks for these tests, and needs every one of them.",
    submit: id ? "Save changes" : "Add SFG product",
    init,
    header: [
      { k: "name", l: "Formulation name", t: "text", req: true, sec: "Product", hint: "The same name Admin Console → Catalogue shows. Changing it here changes it there." },
      { k: "testingList", l: "Testing list", t: "multi", opts: active, hint: "Leave empty and QC is asked about every test, with none required." },
      { k: "remark", l: "Remark", t: "area", mic: true },
    ],
  };
}

async function save(ctx: ErpContext, h: Record<string, string>, id?: string): Promise<Result<unknown>> {
  if (!isErpManager(ctx)) return err(`${NOT_A_MANAGER}.`, "not_permitted");
  const name = canonicalName(text(h.name) ?? "");
  if (name.length < 2) return fieldErr("name", "Name the SFG product.");
  const slug = matchKey(name);
  const active = await refValues("testingList");
  const tests = multi(h.testingList);
  const unknown = tests.find((t) => !active.includes(t));
  if (unknown) return fieldErr("testingList", `${unknown} is not on the Testing list.`);
  const notes = text(h.remark);

  return inTx(async (tx) => {
    const taken = (await tx.execute(sql`
      select id from product_formulations where (slug = ${slug} or lower(name) = lower(${name})) and id <> ${id ?? ""}
    `)) as unknown as { id: string }[];
    if (taken.length) return refuse(fieldErr("name", "Another SFG product already has that name."));
    const now = new Date();
    if (!id) {
      const newId = erpId("form");
      await tx.insert(productFormulations).values({ id: newId, name, slug, notes, testingList: tests, editedAt: now });
      await erpAudit(ctx, "erp.sfgProduct.create", "product_formulation", newId, null, { name, tests });
      return okVoid(`${name} added`);
    }
    const [before] = await tx.select().from(productFormulations).where(eq(productFormulations.id, id));
    if (!before) return refuse(err("That SFG product no longer exists.", "not_found"));
    const renamed = before.name !== name;
    await tx
      .update(productFormulations)
      .set({
        name,
        notes,
        testingList: tests,
        updatedAt: now,
        /* A rename is the catalogue's: the old slug is kept so the deploy-time import still finds the row, and `editedAt` stops it renaming it back. */
        ...(renamed
          ? {
              slug,
              editedAt: now,
              formerSlugs: sql`case when ${before.slug} = any(former_slugs) or ${before.slug} = ${slug} then former_slugs else array_append(former_slugs, ${before.slug}) end`,
            }
          : {}),
      })
      .where(eq(productFormulations.id, id));
    /* The handset pulls a SKU by its own `updated_at`, and shows this name on it. */
    if (renamed) await touchSkus(tx, id);
    await erpAudit(ctx, "erp.sfgProduct.edit", "product_formulation", id, { name: before.name, tests: before.testingList }, { name, tests });
    return okVoid("Saved");
  });
}

async function touchSkus(tx: Tx, id: string) {
  await tx.update(products).set({ updatedAt: new Date() }).where(eq(products.formulationId, id));
}

async function setActive(ctx: ErpContext, id: string, active: boolean): Promise<Result<unknown>> {
  if (!isErpManager(ctx)) return err(`${NOT_A_MANAGER}.`, "not_permitted");
  return inTx(async (tx) => {
    const [before] = await tx.select().from(productFormulations).where(eq(productFormulations.id, id));
    if (!before) return refuse(err("That SFG product no longer exists.", "not_found"));
    if (!active && before.isResidual) return refuse(err(`${before.name} catches everything unclassified and cannot be retired.`, "rule_violation"));
    await tx.update(productFormulations).set({ active, updatedAt: new Date(), editedAt: new Date() }).where(eq(productFormulations.id, id));
    await touchSkus(tx, id);
    await erpAudit(ctx, active ? "erp.sfgProduct.restore" : "erp.sfgProduct.retire", "product_formulation", id);
    return okVoid(active ? "Restored" : "Retired · no longer offered on new batches");
  });
}

export const sfgProductsScreen: ScreenModule = {
  key: "sfgProducts",
  async load(ctx) {
    const rows = await rowsOf();
    const manager = isErpManager(ctx);
    const why = manager ? "" : NOT_A_MANAGER;
    const cols: ColSpec[] = [
      { k: "sn", l: "S.no", t: "n" },
      { k: "name", l: "Formulation", t: "b" },
      { k: "brands", l: "Brand lines", t: "t" },
      { k: "skus", l: "SKUs", t: "n" },
      { k: "tests", l: "Testing list", t: "t" },
      { k: "status", l: "Status", t: "s" },
    ];
    return {
      spec: {
        screen: "sfgProducts",
        cols,
        hidden: [],
        subtabs: [
          { id: "active", l: "In use", k: "status", in: ["Active"] },
          { id: "retired", l: "Retired", k: "status", in: ["Retired"] },
          { id: "all", l: "All SFG products" },
        ],
        stats: [{ l: "Products" }, { l: "Retired", where: { flag: "inactive" }, tone: "muted" }],
        filters: ["tests", "brands"],
        readOnly: !manager,
        newForm: manager ? ((await sfgProductForm()) ?? undefined) : undefined,
        newLabel: "New SFG product",
      },
      rows: rows.map((r, i): ListRow => {
        const actions: ActionSpec[] = [
          { id: "edit", l: "Edit", primary: true, why, loadsForm: true },
          ...(r.active
            ? r.residual
              ? []
              : [{ id: "retire", l: "Retire", why, confirm: `Retire ${r.name}? It will no longer be offered on New SFG batch, Recipes or the Factory app. Its SKUs keep selling, batches already made stay as they are, and you can restore it later.` }]
            : [{ id: "restore", l: "Restore", why }]),
        ];
        return {
          id: r.id,
          v: {
            sn: i + 1,
            name: r.name,
            brands: r.brands,
            skus: Number(r.skus),
            tests: r.tests.join(", ") || "—",
            status: r.active ? "Active" : "Retired",
          },
          flags: r.active ? [] : ["inactive"],
          title: r.name,
          fields: r.notes ? [{ l: "Remark", v: r.notes }] : [],
          actions,
          by: stampLine(null, r.createdAt),
        };
      }),
    };
  },
  formLoaders: {
    edit: async (ctx, id) => (isErpManager(ctx) ? sfgProductForm(id) : null),
  },
  forms: {
    new: (ctx, h) => save(ctx, h),
    async edit(ctx, h, _l, id) {
      if (!id) return err("No SFG product named.", "not_found");
      return save(ctx, h, id);
    },
  },
  actions: {
    retire: (ctx, id) => setActive(ctx, id, false),
    restore: (ctx, id) => setActive(ctx, id, true),
  },
};

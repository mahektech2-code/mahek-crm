import "server-only";
import { priceFreightTerm } from "@/lib/erp/engines/logistics";
import { cache } from "react";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { customers } from "@/db/schema";
import type {
  PriceDeliveryBasis,
  PriceDerivation,
  PriceDiscountKind,
  PriceDocumentStatus,
  PriceFilenameHints,
  PriceFreightTerm,
  PriceListStatus,
  PriceMatchStatus,
  PriceParsedHeader,
  PriceScopeKind,
} from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { addDays } from "@/lib/business-date";
import { today } from "@/lib/recompute";
import { leadOrCustomerSql } from "@/lib/lead-identity";
import { assertCustomerInScope, canFor, resolveScope, userIdsInScope } from "@/lib/access-control";
import { canonicalState } from "@/lib/india-states";
import { inferDerivation, perLitrePaise, rateChange } from "@/lib/engines/price-math";
import {
  lineageRoot,
  listValidity,
  placeKey,
  rateFromCandidates,
  resolvePriceList,
  type ChainedRate,
  type CustomerGeo,
  type ListMeta,
  type Resolution,
  type ResolveOptions,
  type ScopeRow,
} from "@/lib/engines/price-resolution";
import { discountTermSentence, SCOPE_KIND_LABEL } from "@/lib/price-list-labels";
import type { Config } from "@/lib/config/registry";
import type {
  Comparison,
  CompareRow,
  CoverageReport,
  CustomerHit,
  CustomerPricing,
  CustomerRates,
  DiscountTermView,
  DocumentView,
  GridColumn,
  ParseGrid,
  ParseRowView,
  PriceListDetail,
  PriceListSummary,
  PricingCounts,
  PricingOptions,
  PlaceOption,
  RateGrid,
  RateRow,
  RequestView,
  ScopeView,
  VarianceReport,
  VarianceRow,
} from "@/lib/price-list-views";

/* ---------------------------------------------------------------------------
 * READING PRICE LISTS — every question a screen asks, in one place.
 *
 * The rules themselves are in `engines/price-math.ts` and
 * `engines/price-resolution.ts` and have no I/O in them; this file is the wire
 * between those and the database, which is the split every other module here
 * keeps. Two consequences worth stating because they are easy to undo:
 *
 * THE RESOLVER RUNS IN MEMORY, NOT IN SQL. "Which list applies to this shop"
 * is a hierarchy with a freight term and a priority in it, and expressing that
 * as a query would be a second copy of the engine written in a language the
 * tests cannot reach. The scopes and the lists are a few hundred rows; they
 * are loaded once per request (`activeScopesAndLists`, cached) and the pure
 * function answers for one customer or for five thousand.
 *
 * A SHOP IS KNOWN BY SEVERAL NAMES. `customers.city` holds whatever the sheet
 * typed and `resolved_city_id` holds what the place master made of it, so the
 * geography a scope matches against carries BOTH — the folded raw text and the
 * resolved place's key. A book whose places have never been resolved still
 * matches on what the sheet said, which is the state prod is in today.
 * ------------------------------------------------------------------------- */

const LIST_LIMIT = 500;

/**
 * Whose book a read is narrowed to, as a fragment.
 *
 * Null means every book — a manager or an admin — and an EMPTY list means
 * nobody, which is a real answer and not the same as "no narrowing". An empty
 * array cannot be bound as a Postgres array without a type it does not have,
 * so the two ends are written out rather than parameterised.
 */
export function bookClause(ids: string[] | null) {
  if (ids === null) return sql`true`;
  if (!ids.length) return sql`false`;
  const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  return sql`(coalesce(c.sales_am_id, c.owner_id) in (${list}) or c.back_office_am_id in (${list}))`;
}

/* ------------------------------------------------------------------ lists */

export type ListRow = {
  id: string;
  bookId: string;
  refNo: string | null;
  name: string;
  version: number;
  status: PriceListStatus;
  effectiveFrom: string;
  effectiveTo: string | null;
  validityDays: number | null;
  taxBasis: "inclusive" | "exclusive";
  gstBp: number;
  deliveryBasis: PriceDeliveryBasis | null;
  freightTerm: PriceFreightTerm;
  unitBasis: "per_can" | "per_litre";
  parentListId: string | null;
  parentListName: string | null;
  derivation: PriceDerivation | null;
  supersedesId: string | null;
  supersededById: string | null;
  documentId: string | null;
  rateCount: number;
  scopeCount: number;
  scopeParts: Array<{ kind: PriceScopeKind; label: string | null; value: string; freight: string }> | null;
  createdAt: string;
  publishedAt: string | null;
  updatedAt: string;
};

/**
 * The scopes said in words: "Odisha · Paid", "Everybody", "S M Traders".
 *
 * A list nobody has scoped says so rather than printing nothing — an empty
 * cell reads as a screen that failed to load, and "nobody yet" is the single
 * most important thing to know about a list that has just been published.
 */
function scopeSummary(parts: ListRow["scopeParts"]): string {
  if (!parts?.length) return "Nobody yet";
  const words = parts.slice(0, 3).map((p) => {
    const where = p.label ?? p.value;
    const term = p.freight === "any" ? "" : p.freight === "paid" ? " · Paid" : " · To Pay";
    if (p.kind === "everybody") return "Everybody";
    if (p.kind === "customer" || p.kind === "salesman") return `${where}${term}`;
    return `${where}${term}`;
  });
  const more = parts.length - words.length;
  return words.join(", ") + (more > 0 ? ` +${more}` : "");
}

/**
 * What the resolver is told about validity, read off configuration once.
 * The screens build their "expired" from the same two values through
 * `listValidity`, so a list the order form prices from is never drawn as one
 * that has stopped.
 */
export function resolveOptionsFrom(
  config: Pick<Config, "pricing.defaultValidityDays" | "pricing.expiredListsKeepPricing">,
): ResolveOptions {
  return {
    defaultValidityDays: config["pricing.defaultValidityDays"],
    expiredListsKeepPricing: config["pricing.expiredListsKeepPricing"],
  };
}

export async function resolveOptions(): Promise<ResolveOptions> {
  return resolveOptionsFrom(await getConfig());
}

export function toSummary(row: ListRow, day: string, opts: ResolveOptions): PriceListSummary {
  // A list is valid for its own window from the day it takes effect, and the
  // list that supersedes it ends it sooner. The earlier of the two is what a
  // screen has to say, or a list replaced last week reads as current. Whether
  // it still PRICES is the resolver's own rule, asked through the same function.
  const validity = listValidity(row, day, opts);
  const expiresOn = validity.expiresOn;
  return {
    id: row.id,
    bookId: row.bookId ?? row.id,
    refNo: row.refNo,
    name: row.name,
    version: row.version,
    status: row.status,
    effectiveFrom: row.effectiveFrom,
    effectiveTo: row.effectiveTo,
    validityDays: row.validityDays,
    expiresOn,
    expired: row.status === "published" && expiresOn != null && expiresOn < day,
    validityState: row.status === "published" ? validity.state : row.status === "draft" ? "current" : "expired",
    taxBasis: row.taxBasis,
    gstBp: row.gstBp,
    deliveryBasis: row.deliveryBasis,
    freightTerm: row.freightTerm,
    unitBasis: row.unitBasis,
    parentListId: row.parentListId,
    parentListName: row.parentListName,
    derivation: row.derivation,
    supersedesId: row.supersedesId,
    supersededById: row.supersededById,
    documentId: row.documentId,
    rateCount: Number(row.rateCount),
    scopeCount: Number(row.scopeCount),
    scopeSummary: scopeSummary(row.scopeParts),
    createdAt: row.createdAt,
    publishedAt: row.publishedAt,
    updatedAt: row.updatedAt,
  };
}

export const LIST_SELECT = sql`
  select l.id, coalesce(l.book_id, l.id) as "bookId", l.ref_no as "refNo", l.name, l.version, l.status,
         l.effective_from::text as "effectiveFrom",
         l.effective_to::text as "effectiveTo",
         l.validity_days as "validityDays",
         l.tax_basis as "taxBasis", l.gst_bp as "gstBp",
         l.delivery_basis as "deliveryBasis", l.freight_term as "freightTerm",
         l.unit_basis as "unitBasis",
         l.parent_list_id as "parentListId",
         (select p.name from price_lists p where p.id = l.parent_list_id) as "parentListName",
         l.derivation, l.supersedes_id as "supersedesId",
         (select s.id from price_lists s where s.supersedes_id = l.id order by s.effective_from desc limit 1) as "supersededById",
         l.document_id as "documentId",
         (select count(*)::int from price_list_rates r where r.price_list_id = l.id) as "rateCount",
         (select count(*)::int from price_list_scopes sc where sc.price_list_id = l.id) as "scopeCount",
         (select coalesce(json_agg(json_build_object(
                   'kind', sc.scope_kind, 'label', sc.scope_label,
                   'value', sc.scope_value, 'freight', sc.freight_term_match)
                 order by sc.priority desc, sc.scope_kind), '[]'::json)
            from price_list_scopes sc where sc.price_list_id = l.id) as "scopeParts",
         to_char(l.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "createdAt",
         to_char(l.published_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "publishedAt",
         to_char(l.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "updatedAt"
    from price_lists l
`;

export async function listPriceLists(filter?: {
  status?: PriceListStatus | "all";
  q?: string;
  freightTerm?: PriceFreightTerm;
}): Promise<PriceListSummary[]> {
  const [config, day] = await Promise.all([getConfig(), today()]);
  const status = filter?.status && filter.status !== "all" ? filter.status : null;
  const q = filter?.q?.trim() ? `%${filter.q.trim()}%` : null;
  const rows = await db.execute<ListRow>(sql`
    ${LIST_SELECT}
    where (${status}::text is null or l.status = ${status})
      and (${q}::text is null or l.name ilike ${q} or l.ref_no ilike ${q})
      and (${filter?.freightTerm ?? null}::text is null or l.freight_term = ${filter?.freightTerm ?? null})
    order by (l.status = 'published') desc, l.effective_from desc, l.name asc, l.id desc
    limit ${LIST_LIMIT}
  `);
  return [...rows].map((r) => toSummary(r, day, resolveOptionsFrom(config)));
}

/* ------------------------------------------------------------------ rates */

/** The same coercion, for a term whose threshold is a bigint. */
function toDiscountTerm(t: Omit<DiscountTermView, "sentence">): DiscountTermView {
  const term = {
    ...t,
    thresholdPaise: t.thresholdPaise == null ? null : Number(t.thresholdPaise),
  };
  return { ...term, sentence: discountTermSentence(term) };
}

const RATE_SELECT = sql`
  select r.id, r.price_list_id as "listId", r.product_id as "productId", p.name as "productName",
         b.name as "brandName", f.name as "formulationName",
         p.millilitres_per_can as "millilitresPerCan", p.cans_per_box as "cansPerBox",
         p.packing, p.active as "productActive",
         r.rate_ex_gst_paise as "rateExGstPaise", r.rate_incl_gst_paise as "rateInclGstPaise",
         r.min_cans as "minCans", r.max_cans as "maxCans", r.offered,
         r.raw_product_text as "rawProductText", r.raw_pack_text as "rawPackText",
         r.raw_price_text as "rawPriceText",
         r.match_status as "matchStatus", r.match_confidence as "matchConfidence",
         to_char(r.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "updatedAt"
    from price_list_rates r
    join products p on p.id = r.product_id
    left join product_brands b on b.id = p.brand_id
    left join product_formulations f on f.id = p.formulation_id
`;

type RawRate = Omit<RateRow, "perLitrePaise">;

/**
 * A BIGINT COMES BACK AS A STRING, and that is the trap in this whole file.
 *
 * `db.execute` runs raw SQL, so drizzle's `{ mode: "number" }` never gets a
 * look in: postgres.js hands a bigint over as text because it cannot promise a
 * JavaScript number holds it. The type says `number`, the value is `"228100"`,
 * and nothing complains until a screen adds two of them and prints
 * "228100228600". Every rate that leaves this file is coerced here.
 */
function withPerLitre(row: RawRate): RateRow {
  const ex = Number(row.rateExGstPaise);
  return {
    ...row,
    rateExGstPaise: ex,
    rateInclGstPaise: Number(row.rateInclGstPaise),
    perLitrePaise: perLitrePaise(ex, row.millilitresPerCan),
  };
}

/**
 * The grid a list is READ as: product families down, pack configurations
 * across, exactly as the PDF prints it.
 *
 * Families are the brand line rather than the SKU, because "Nano Thinner"
 * across six pack sizes is one row on paper and six rows in the catalogue,
 * and a manager checking a list against the document needs the shape they are
 * holding. A cell with no rate is empty; a cell whose rate says `offered:
 * false` is the document's dash, and the two are different facts.
 */
export function buildGrid(rates: RateRow[]): RateGrid {
  const columns = new Map<string, GridColumn>();
  for (const r of rates) {
    const key = `${r.millilitresPerCan ?? "?"}|${r.cansPerBox ?? "?"}|${r.packing ?? ""}`;
    if (!columns.has(key)) {
      const litres = r.millilitresPerCan == null ? "?" : r.millilitresPerCan >= 1000 ? `${r.millilitresPerCan / 1000} L` : `${r.millilitresPerCan} ml`;
      columns.set(key, {
        key,
        label: `${litres}${r.packing ? ` · ${r.packing}` : ""}`,
        millilitres: r.millilitresPerCan,
        cansPerBox: r.cansPerBox,
        packing: r.packing,
      });
    }
  }
  const ordered = [...columns.values()].sort(
    (a, b) => (a.millilitres ?? 0) - (b.millilitres ?? 0) || (b.cansPerBox ?? 0) - (a.cansPerBox ?? 0),
  );

  const families = new Map<string, { family: string; familyKey: string; byColumn: Map<string, RateRow> }>();
  for (const r of rates) {
    const family = r.brandName ?? (r.productName.includes(" - ") ? r.productName.slice(0, r.productName.indexOf(" - ")) : r.productName);
    const familyKey = family.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!families.has(familyKey)) families.set(familyKey, { family, familyKey, byColumn: new Map() });
    const key = `${r.millilitresPerCan ?? "?"}|${r.cansPerBox ?? "?"}|${r.packing ?? ""}`;
    // A slabbed SKU shows its base rate in the grid; the table view has them all.
    const existing = families.get(familyKey)!.byColumn.get(key);
    if (!existing || (r.minCans ?? 0) < (existing.minCans ?? 0)) families.get(familyKey)!.byColumn.set(key, r);
  }

  return {
    columns: ordered,
    rows: [...families.values()]
      .sort((a, b) => a.family.localeCompare(b.family))
      .map((f) => ({
        family: f.family,
        familyKey: f.familyKey,
        cells: ordered.map((column) => ({ column, rate: f.byColumn.get(column.key) ?? null })),
      })),
  };
}

/* ----------------------------------------------------------------- detail */

export async function priceListDetail(id: string): Promise<PriceListDetail | null> {
  const [config, day] = await Promise.all([getConfig(), today()]);
  const [row] = await db.execute<
    ListRow & {
      termsText: string | null;
      signatory: string | null;
      notes: string | null;
      freightPerLitrePaise: number | null;
      withdrawReason: string | null;
      publishedByName: string | null;
      createdByName: string | null;
    }
  >(sql`
    select l.id, l.ref_no as "refNo", l.name, l.version, l.status,
           l.effective_from::text as "effectiveFrom", l.effective_to::text as "effectiveTo",
           l.validity_days as "validityDays", l.tax_basis as "taxBasis", l.gst_bp as "gstBp",
           l.delivery_basis as "deliveryBasis", l.freight_term as "freightTerm",
           l.unit_basis as "unitBasis", l.parent_list_id as "parentListId",
           (select p.name from price_lists p where p.id = l.parent_list_id) as "parentListName",
           l.derivation, l.supersedes_id as "supersedesId",
           (select s.id from price_lists s where s.supersedes_id = l.id order by s.effective_from desc limit 1) as "supersededById",
           l.document_id as "documentId",
           (select count(*)::int from price_list_rates r where r.price_list_id = l.id) as "rateCount",
           (select count(*)::int from price_list_scopes sc where sc.price_list_id = l.id) as "scopeCount",
           (select coalesce(json_agg(json_build_object(
                     'kind', sc.scope_kind, 'label', sc.scope_label,
                     'value', sc.scope_value, 'freight', sc.freight_term_match)
                   order by sc.priority desc, sc.scope_kind), '[]'::json)
              from price_list_scopes sc where sc.price_list_id = l.id) as "scopeParts",
           to_char(l.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "createdAt",
           to_char(l.published_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "publishedAt",
           to_char(l.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "updatedAt",
           l.terms_text as "termsText", l.signatory, l.notes,
           l.freight_per_litre_paise as "freightPerLitrePaise",
           l.withdraw_reason as "withdrawReason",
           (select u.name from users u where u.id = l.published_by_id) as "publishedByName",
           (select u.name from users u where u.id = l.created_by_id) as "createdByName"
      from price_lists l
     where l.id = ${id}
  `);
  if (!row) return null;

  const [rateRows, scopeRows, termRows, versionRows, childRows] = await Promise.all([
    db.execute<RawRate>(sql`${RATE_SELECT} where r.price_list_id = ${id}
      order by p.millilitres_per_can asc nulls last, p.name asc, r.min_cans asc nulls first`),
    db.execute<
      Omit<ScopeView, "customersMatched"> & { parentLabel: string | null }
    >(sql`
      select sc.id, sc.scope_kind as "scopeKind", sc.scope_value as "scopeValue",
             sc.scope_label as "scopeLabel", sc.parent_key as "parentKey",
             null::text as "parentLabel",
             sc.freight_term_match as "freightTermMatch", sc.priority,
             sc.valid_from::text as "validFrom", sc.valid_to::text as "validTo", sc.excluded
        from price_list_scopes sc
       where sc.price_list_id = ${id}
       order by sc.priority desc, sc.scope_kind asc, sc.id asc
    `),
    db.execute<Omit<DiscountTermView, "sentence">>(sql`
      select t.id, t.kind, t.percent_bp as "percentBp",
             t.threshold_litres as "thresholdLitres", t.threshold_paise as "thresholdPaise",
             t.raw_text as "rawText"
        from price_list_discount_terms t
       where t.price_list_id = ${id}
       order by t.kind asc, t.percent_bp desc
    `),
    db.execute<{ id: string; version: number; status: PriceListStatus; effectiveFrom: string; effectiveTo: string | null; name: string }>(sql`
      with recursive chain as (
        select v.id, v.version, v.status, v.effective_from, v.effective_to, v.name, v.supersedes_id
          from price_lists v where v.id = ${id}
        union
        select o.id, o.version, o.status, o.effective_from, o.effective_to, o.name, o.supersedes_id
          from price_lists o join chain c on o.id = c.supersedes_id or o.supersedes_id = c.id
      )
      select chain.id, chain.version, chain.status,
             chain.effective_from::text as "effectiveFrom",
             chain.effective_to::text as "effectiveTo", chain.name
        from chain order by chain.effective_from desc, chain.version desc
    `),
    db.execute<{ id: string; name: string; status: PriceListStatus; derivation: PriceDerivation | null }>(sql`
      select c.id, c.name, c.status, c.derivation from price_lists c
       where c.parent_list_id = ${id} order by c.name asc
    `),
  ]);

  const rates = [...rateRows].map(withPerLitre);
  const scopes = await withCustomerCounts([...scopeRows]);
  const document = row.documentId ? await documentView(row.documentId) : null;

  return {
    list: {
      ...toSummary(row, day, resolveOptionsFrom(config)),
      termsText: row.termsText,
      signatory: row.signatory,
      notes: row.notes,
        freightPerLitrePaise: row.freightPerLitrePaise == null ? null : Number(row.freightPerLitrePaise),
      withdrawReason: row.withdrawReason,
      publishedByName: row.publishedByName,
      createdByName: row.createdByName,
    },
    rates,
    grid: buildGrid(rates),
    scopes,
    discountTerms: [...termRows].map(toDiscountTerm),
    document,
    versions: [...versionRows],
    children: [...childRows],
    parent: row.parentListId && row.parentListName ? { id: row.parentListId, name: row.parentListName } : null,
  };
}

/**
 * How many shops each scope row actually names.
 *
 * The number nobody can work out from the screen and everybody wants: a city
 * scope that matches four shops is probably the wrong spelling of the city.
 * Counted against the same keys the resolver matches on, not against a
 * prettier version of them.
 */
async function withCustomerCounts(rows: Array<Omit<ScopeView, "customersMatched"> & { parentLabel: string | null }>): Promise<ScopeView[]> {
  if (!rows.length) return [];
  const book = await bookGeography();
  const scopes: ScopeRow[] = rows.map((r) => ({
    id: r.id,
    priceListId: "x",
    scopeKind: r.scopeKind,
    scopeValue: r.scopeValue,
    parentKey: r.parentKey,
    freightTermMatch: r.freightTermMatch,
    priority: r.priority,
    validFrom: r.validFrom,
    validTo: r.validTo,
    scopeLabel: r.scopeLabel,
    /* A leave-out row is counted by the shops it names: "leaves out 3". */
    excluded: false,
  }));
  const counts = new Map<string, number>();
  for (const geo of book) {
    for (const s of scopes) {
      if (namesCustomer(s, geo)) counts.set(s.id, (counts.get(s.id) ?? 0) + 1);
    }
  }
  return rows.map((r) => ({ ...r, customersMatched: counts.get(r.id) ?? 0 }));
}

/** The engine's own matching, asked about one scope rather than a whole list. */
function namesCustomer(scope: ScopeRow, geo: CustomerGeo): boolean {
  const single = resolvePriceList(
    geo,
    [scope],
    [
      {
        id: "x",
        name: "x",
        status: "published",
        effectiveFrom: "1970-01-01",
        effectiveTo: null,
        freightTerm: "not_stated",
        version: 1,
      },
    ],
    "9999-12-31",
  );
  return single != null;
}

/* ------------------------------------------------------------- documents */

const DOCUMENT_SELECT = sql`
  select d.id, d.filename, d.source_kind as "sourceKind", d.byte_size as "byteSize",
         d.page_count as "pageCount", d.parse_status as "parseStatus",
         d.stage_note as "stageNote",
         to_char(d.stage_started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "stageStartedAt",
         d.confidence, d.layout, d.header, d.problems,
         d.filename_hints as "filenameHints", d.attachment_id as "attachmentId",
         d.price_list_id as "priceListId",
         (select l.name from price_lists l where l.id = d.price_list_id) as "priceListName",
         (select u.name from users u where u.id = d.uploaded_by_id) as "uploadedByName",
         to_char(d.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "createdAt",
         to_char(d.parsed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "parsedAt",
         to_char(d.published_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "publishedAt",
         d.reject_reason as "rejectReason",
         (select count(*)::int from price_list_parse_rows r where r.document_id = d.id) as "rowCount",
         (select count(*)::int from price_list_parse_rows r
           where r.document_id = d.id and r.match_status in ('matched','alias','manual')) as "matchedCount",
         (select count(*)::int from price_list_parse_rows r
           where r.document_id = d.id and r.match_status = 'suggested') as "suggestedCount",
         (select count(*)::int from price_list_parse_rows r
           where r.document_id = d.id and r.match_status = 'held') as "heldCount",
         (select count(*)::int from price_list_parse_rows r
           where r.document_id = d.id and r.match_status = 'skipped') as "skippedCount"
    from price_list_documents d
`;

export async function listDocuments(filter?: { view?: "waiting" | "all" }): Promise<DocumentView[]> {
  const waiting = (filter?.view ?? "waiting") === "waiting";
  const rows = await db.execute<DocumentView>(sql`
    ${DOCUMENT_SELECT}
    where (${!waiting}::boolean or d.parse_status not in ('published','rejected'))
    order by d.created_at desc, d.id desc
    limit 200
  `);
  return [...rows];
}

async function documentView(id: string): Promise<DocumentView | null> {
  const [row] = await db.execute<DocumentView>(sql`${DOCUMENT_SELECT} where d.id = ${id}`);
  return row ?? null;
}

export async function documentDetail(
  id: string,
): Promise<{ document: DocumentView; rows: ParseRowView[]; grid: ParseGrid } | null> {
  const document = await documentView(id);
  if (!document) return null;

  const rows = await db.execute<ParseRowView>(sql`
    select r.id, r.page, r.row_index as "rowIndex", r.col_index as "colIndex",
           r.raw_product_text as "rawProductText", r.raw_pack_text as "rawPackText",
           r.raw_price_text as "rawPriceText", r.millilitres, r.cans_per_box as "cansPerBox",
           r.container, r.rate_incl_gst_paise as "rateInclGstPaise",
           r.rate_ex_gst_paise as "rateExGstPaise", r.offered,
           r.matched_product_id as "matchedProductId",
           (select p.name from products p where p.id = r.matched_product_id) as "matchedProductName",
           r.match_status as "matchStatus", r.match_confidence as "matchConfidence",
           r.candidates, r.problem,
           to_char(r.decided_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "decidedAt"
      from price_list_parse_rows r
     where r.document_id = ${id}
     order by r.row_index asc, r.col_index asc
  `);

  const all = [...rows];
  const columns = new Map<number, string>();
  for (const r of all) if (!columns.has(r.colIndex)) columns.set(r.colIndex, r.rawPackText ?? `Column ${r.colIndex + 1}`);
  const byRow = new Map<number, ParseRowView[]>();
  for (const r of all) byRow.set(r.rowIndex, [...(byRow.get(r.rowIndex) ?? []), r]);

  return {
    document,
    rows: all,
    grid: {
      columns: [...columns.entries()].sort((a, b) => a[0] - b[0]).map(([colIndex, label]) => ({ colIndex, label })),
      rows: [...byRow.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([rowIndex, cells]) => ({
          rowIndex,
          rawProductText: cells[0]?.rawProductText ?? "",
          cells: cells.sort((a, b) => a.colIndex - b.colIndex),
        })),
    },
  };
}

/* -------------------------------------------------------------- resolving */

/** A scope row as the resolver takes it, read off `price_list_scopes sc`. */
const SCOPE_COLUMNS = sql`
  sc.id, sc.price_list_id as "priceListId", sc.scope_kind as "scopeKind",
  sc.scope_value as "scopeValue", sc.scope_label as "scopeLabel",
  sc.parent_key as "parentKey", sc.freight_term_match as "freightTermMatch",
  sc.priority, sc.valid_from::text as "validFrom", sc.valid_to::text as "validTo",
  sc.excluded
`;

/**
 * Which lists can price anything: published ones, and superseded ones that
 * carry the day they stopped — so an order of last month is read against the
 * version in force then. The resolver honours the dates either way, so a list
 * that is still `published` until its successor starts (or one already marked
 * superseded) resolves on exactly the days it was in force. Drafts and
 * withdrawn lists never price.
 */
const PRICING_LIST = sql`(l.status = 'published' or (l.status = 'superseded' and l.effective_to is not null))`;

/**
 * Every list that can price, and every scope row on one, once per request.
 *
 * Cached because the resolver needs the whole picture to answer about ONE
 * customer, and the customer record, the order form and the coverage report
 * all ask within a single render. Ordered, so nothing downstream ever depends
 * on the order the heap happened to return rows in; the resolver breaks its
 * own ties on ids as well.
 */
export const activeScopesAndLists = cache(async function activeScopesAndLists(): Promise<{
  scopes: ScopeRow[];
  lists: ListMeta[];
}> {
  const [scopeRows, listRows] = await Promise.all([
    db.execute<ScopeRow>(sql`
      select ${SCOPE_COLUMNS}
        from price_list_scopes sc
        join price_lists l on l.id = sc.price_list_id
       where ${PRICING_LIST}
       order by sc.price_list_id asc, sc.id asc
    `),
    db.execute<ListMeta>(sql`
      select l.id, l.name, l.status, l.effective_from::text as "effectiveFrom",
             l.effective_to::text as "effectiveTo", l.freight_term as "freightTerm", l.version,
             l.validity_days as "validityDays"
        from price_lists l
       where ${PRICING_LIST}
       order by l.effective_from desc, l.id asc
    `),
  ]);
  return { scopes: [...scopeRows], lists: [...listRows] };
});

/* ------------------------------------------------- a shop's rates */

/** One row of a list for one product, as both order forms price it. */
export type PricedRow = {
  productId: string;
  rateExGstPaise: number;
  rateInclGstPaise: number;
  gstBp: number;
  minCans: number | null;
  maxCans: number | null;
  offered: boolean;
};

/**
 * Every row these lists carry for these products — slabs and dashes included,
 * because the fall-through reads "does the list have this product at all" and
 * the slab is picked by quantity afterwards. Keyed list → product → rows.
 *
 * THE ONE READ OF A RATE. The CRM's order form, the Which-list-applies panel,
 * the variance report and the ERP's order form all take their rows from here
 * and their answer from `rateFromCandidates`, so two screens cannot quote one
 * shop two prices for one SKU on one day. `productIds` null reads every product,
 * which is what the ERP's form (every SKU it offers) asks for.
 */
export async function rowsForLists(
  listIds: readonly string[],
  productIds: readonly string[] | null,
): Promise<Map<string, Map<string, PricedRow[]>>> {
  const out = new Map<string, Map<string, PricedRow[]>>();
  if (!listIds.length || (productIds && !productIds.length)) return out;
  const lists = sql.join(listIds.map((id) => sql`${id}`), sql`, `);
  const products = productIds ? sql.join(productIds.map((id) => sql`${id}`), sql`, `) : null;
  const rows = await db.execute<{ listId: string } & PricedRow>(sql`
    select r.price_list_id as "listId", r.product_id as "productId",
           r.rate_ex_gst_paise as "rateExGstPaise", r.rate_incl_gst_paise as "rateInclGstPaise",
           l.gst_bp as "gstBp", r.min_cans as "minCans", r.max_cans as "maxCans", r.offered
      from price_list_rates r
      join price_lists l on l.id = r.price_list_id
     where r.price_list_id in (${lists})
       ${products ? sql`and r.product_id in (${products})` : sql``}
     order by r.price_list_id asc, r.product_id asc, r.min_cans asc nulls first, r.id asc
  `);
  for (const r of rows) {
    const byProduct = out.get(r.listId) ?? new Map<string, PricedRow[]>();
    out.set(r.listId, byProduct);
    const row: PricedRow = {
      productId: r.productId,
      rateExGstPaise: Number(r.rateExGstPaise),
      rateInclGstPaise: Number(r.rateInclGstPaise),
      gstBp: Number(r.gstBp),
      minCans: r.minCans == null ? null : Number(r.minCans),
      maxCans: r.maxCans == null ? null : Number(r.maxCans),
      offered: r.offered,
    };
    byProduct.set(r.productId, [...(byProduct.get(r.productId) ?? []), row]);
  }
  return out;
}

/** A shop's rate for one product off rows already read: the shared answer. */
export function chainedRate(
  resolution: Resolution | null,
  rows: Map<string, Map<string, PricedRow[]>>,
  productId: string,
  cans?: number | null,
): ChainedRate<PricedRow> | null {
  if (!resolution) return null;
  return rateFromCandidates(resolution.candidates, (listId) => rows.get(listId)?.get(productId) ?? [], cans);
}

export type GeoRow = {
  customerId: string;
  salesAmId: string | null;
  ownerId: string | null;
  city: string | null;
  area: string | null;
  beat: string | null;
  region: string | null;
  territoryRegion: string | null;
  resolvedState: string | null;
  resolvedDistrict: string | null;
  resolvedCity: string | null;
  resolvedArea: string | null;
  customerType: string | null;
  freightTerm: string | null;
};

/** Every spelling a shop can be matched by, folded to keys. */
export function toGeo(row: GeoRow): CustomerGeo {
  const keys = (...values: Array<string | null>) =>
    [...new Set(values.map((v) => placeKey(v)).filter((v) => v !== ""))];
  return {
    customerId: row.customerId,
    // The SALES SEAT only. `owner_id` on an imported book is whoever ran the
    // import — one person on a thousand rows — so a salesman list for that
    // person used to catch the whole imported book.
    salesmanIds: row.salesAmId ? [row.salesAmId] : [],
    beatKeys: keys(row.beat),
    areaKeys: keys(row.area, row.resolvedArea),
    cityKeys: keys(row.city, row.resolvedCity),
    districtKeys: keys(row.resolvedDistrict, row.territoryRegion),
    // The sheet writes a state into `region` and spells it several ways;
    // `canonicalState` folds those together, and the raw text is kept beside
    // it so a scope written from the sheet's own spelling still matches.
    stateKeys: keys(row.region, canonicalState(row.region), row.resolvedState, row.territoryRegion),
    customerType: row.customerType,
    freightTerm: priceFreightTerm(row.freightTerm),
  };
}

export const GEO_SELECT = sql`
  select c.id as "customerId", c.sales_am_id as "salesAmId", c.owner_id as "ownerId",
         c.city, c.area, c.beat, c.region, c.territory_region as "territoryRegion",
         (select p.name from places p where p.id = c.resolved_state_id) as "resolvedState",
         (select p.name from places p where p.id = c.resolved_district_id) as "resolvedDistrict",
         (select p.name from places p where p.id = c.resolved_city_id) as "resolvedCity",
         (select p.name from places p where p.id = c.resolved_area_id) as "resolvedArea",
         c.customer_type::text as "customerType", c.freight_term as "freightTerm"
    from customers c
`;

export async function customerGeo(customerId: string): Promise<CustomerGeo | null> {
  const [row] = await db.execute<GeoRow>(sql`${GEO_SELECT} where c.id = ${customerId}`);
  return row ? toGeo(row) : null;
}

/**
 * Several named shops' geography in one read, for a screen that prices many
 * parties at once — the ERP's order form resolves every billing party it
 * offers. Not narrowed by the CRM's scope: the ERP decides who may see its own
 * parties, and a list resolved for fewer of them would leave rates blank.
 */
export async function geographyOf(customerIds: string[]): Promise<Map<string, CustomerGeo>> {
  const out = new Map<string, CustomerGeo>();
  for (let i = 0; i < customerIds.length; i += 1000) {
    const ids = customerIds.slice(i, i + 1000);
    const rows = await db.execute<GeoRow>(sql`${GEO_SELECT} where c.id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
    for (const r of rows) out.set(r.customerId, toGeo(r));
  }
  return out;
}

/** The whole book's geography, for the reports that resolve every shop. */
async function bookGeography(): Promise<CustomerGeo[]> {
  const ids = await userIdsInScope();
  const rows = await db.execute<GeoRow>(sql`
    ${GEO_SELECT}
    where c.kind = 'customer' and c.status not in ('deactivated','lost','dead') and ${bookClause(ids)}
  `);
  return [...rows].map(toGeo);
}

export async function resolveForCustomer(customerId: string, todayIso: string): Promise<Resolution | null> {
  const [geo, { scopes, lists }, opts] = await Promise.all([customerGeo(customerId), activeScopesAndLists(), resolveOptions()]);
  if (!geo) return null;
  return resolvePriceList(geo, scopes, lists, todayIso, opts);
}

/* ----------------------------------------------- taking one away */

export type PricingShift = {
  /** Shops the list, or the one rule, names on the day asked about — whether or not it is the list they are priced from. */
  named: number;
  /** Shops whose list changes without it, by name, and the list each lands on — null where nothing else names them. */
  moves: Array<{ customerId: string; name: string; toListId: string | null; toListName: string | null }>;
};

/**
 * WHO MOVES IF A LIST, OR ONE RULE ON IT, IS TAKEN AWAY — what the impact
 * report says before a list is withdrawn or a scope removed.
 *
 * The resolver is asked twice for every shop the target names: once with the
 * book as it stands and once without the target, and a shop moves where the
 * two answers differ. Narrowest-wins makes the second answer impossible to
 * guess — a shop on its city's list may fall to its state's, to everybody's,
 * or to nothing — so it is asked rather than inferred, by the same engine the
 * order form prices with.
 *
 * Every account that is not deactivated is read, leads included, and NOT the
 * caller's own book: a withdrawal reaches the whole company whoever presses
 * it, and only the price desk can press it.
 */
export async function pricingShiftWithout(
  take: { listId: string } | { scopeId: string },
  asOf: string,
): Promise<PricingShift> {
  const targets = await db.execute<ScopeRow & { listFreightTerm: PriceFreightTerm }>(sql`
    select ${SCOPE_COLUMNS}, l.freight_term as "listFreightTerm"
      from price_list_scopes sc
      join price_lists l on l.id = sc.price_list_id
     where ${"listId" in take ? sql`sc.price_list_id = ${take.listId}` : sql`sc.id = ${take.scopeId}`}
  `);
  if (!targets.length) return { named: 0, moves: [] };

  /* "Does the target name this shop at all" is the target alone, on a list
     forced into force — the same trick `namesCustomer` plays, but on the day
     asked about, so a rule's own validity dates still count. */
  const probe: ListMeta = {
    id: "__probe",
    name: "",
    status: "published",
    effectiveFrom: "0001-01-01",
    effectiveTo: null,
    freightTerm: targets[0].listFreightTerm,
    version: 1,
  };
  /* A leave-out row "names" the shops it leaves out: taking it away moves them back. */
  const probeScopes = targets.map((t) => ({ ...t, priceListId: probe.id, excluded: false }));

  const [{ scopes, lists }, rows, opts] = await Promise.all([
    activeScopesAndLists(),
    db.execute<GeoRow & { name: string }>(sql`
      select g.*, named.name
        from (${GEO_SELECT} where c.status not in ('deactivated','lost','dead')) g
        join customers named on named.id = g."customerId"
    `),
    resolveOptions(),
  ]);
  const scopesAfter = "scopeId" in take ? scopes.filter((s) => s.id !== take.scopeId) : scopes;
  const listsAfter = "listId" in take ? lists.filter((l) => l.id !== take.listId) : lists;

  let named = 0;
  const moves: PricingShift["moves"] = [];
  for (const row of rows) {
    const geo = toGeo(row);
    if (!resolvePriceList(geo, probeScopes, [probe], asOf)) continue;
    named++;
    const before = resolvePriceList(geo, scopes, lists, asOf, opts);
    const after = resolvePriceList(geo, scopesAfter, listsAfter, asOf, opts);
    if ((before?.listId ?? null) === (after?.listId ?? null)) continue;
    moves.push({ customerId: row.customerId, name: row.name, toListId: after?.listId ?? null, toListName: after?.listName ?? null });
  }
  moves.sort((a, b) => a.name.localeCompare(b.name));
  return { named, moves };
}

/* ------------------------------------------------------- one customer */

/**
 * Throws unless the caller may see this customer — the CRM's own scope rule,
 * asked of the WHOLE row so every seat it reads is there (a narrow shape makes
 * the check stricter than the record page's, and a shop somebody may open
 * would answer "not found" here). False where it does not exist. Read by the
 * two pricing routes and by `customerPricing`, so a rate is never a way round
 * the customer's scope.
 */
export async function assertPricingCustomerInScope(customerId: string): Promise<boolean> {
  const [row] = await db.select().from(customers).where(eq(customers.id, customerId));
  if (!row) return false;
  await assertCustomerInScope(row);
  return true;
}

export async function customerPricing(customerId: string, todayIso: string): Promise<CustomerPricing | null> {
  const [row] = await db.execute<{
    id: string;
    name: string;
    city: string;
    region: string | null;
    freightTerm: string | null;
    priceTag: string | null;
    salesmanName: string | null;
    kind: "lead" | "customer";
    salesAmId: string | null;
    ownerId: string | null;
    backOfficeAmId: string | null;
  }>(sql`
    select c.id, c.name, c.city, c.region, c.freight_term as "freightTerm",
           c.price_tag as "priceTag", c.kind,
           coalesce((select u.name from users u where u.id = c.sales_am_id), c.sales_person_name) as "salesmanName",
           c.sales_am_id as "salesAmId", c.owner_id as "ownerId", c.back_office_am_id as "backOfficeAmId"
      from customers c where c.id = ${customerId}
  `);
  if (!row) return null;
  await assertPricingCustomerInScope(customerId);

  const [config, day, resolution] = await Promise.all([
    getConfig(),
    today(),
    resolveForCustomer(customerId, todayIso),
  ]);

  const list = resolution ? (await listById(resolution.listId, day, resolveOptionsFrom(config))) : null;
  const rates = resolution ? await ratesOfShop(resolution) : [];
  const discountTerms = resolution
    ? [...(await db.execute<Omit<DiscountTermView, "sentence">>(sql`
        select t.id, t.kind, t.percent_bp as "percentBp", t.threshold_litres as "thresholdLitres",
               t.threshold_paise as "thresholdPaise", t.raw_text as "rawText"
          from price_list_discount_terms t where t.price_list_id = ${resolution.listId}
      `))].map(toDiscountTerm)
    : [];

  const [lastOrder] = await db.execute<{ listId: string | null; listName: string | null; orderedAt: string }>(sql`
    select o.price_list_id as "listId",
           (select l.name from price_lists l where l.id = o.price_list_id) as "listName",
           o.ordered_at::text as "orderedAt"
      from orders o
     where o.customer_id = ${customerId}
     order by o.ordered_at desc, o.id desc limit 1
  `);

  return {
    customer: {
      id: row.id,
      name: row.name,
      city: row.city,
      region: row.region,
      freightTerm: priceFreightTerm(row.freightTerm),
      priceTag: row.priceTag,
      salesmanName: row.salesmanName,
      kind: row.kind,
    },
    resolution,
    list,
    rates,
    grid: rates.length ? buildGrid(rates) : null,
    discountTerms,
    lastOrder: lastOrder ?? null,
    // Their last order was priced off a different list. The telecaller has to
    // say so before the customer finds out from the invoice.
    // It is the LINEAGE that is compared — a list and every version it
    // replaced — because each new version has a new id, and a routine revision
    // of the shop's own list is not a change of list.
    listChangedSinceLastOrder: !!(
      lastOrder?.listId &&
      resolution &&
      (await lineageRootOf(lastOrder.listId)) !== (await lineageRootOf(resolution.listId))
    ),
    pendingRequests: await listRequests({ status: "pending", customerId }),
  };
}

async function listById(id: string, day: string, opts: ResolveOptions): Promise<PriceListSummary | null> {
  const [row] = await db.execute<ListRow>(sql`${LIST_SELECT} where l.id = ${id}`);
  return row ? toSummary(row, day, opts) : null;
}

/** Every list's predecessor, once per request, for following a lineage to its root. */
const supersedesMap = cache(async function supersedesMap(): Promise<Map<string, string | null>> {
  const rows = await db.execute<{ id: string; supersedesId: string | null }>(sql`
    select l.id, l.supersedes_id as "supersedesId" from price_lists l
  `);
  return new Map([...rows].map((r) => [r.id, r.supersedesId]));
});

async function lineageRootOf(listId: string): Promise<string> {
  const map = await supersedesMap();
  return lineageRoot(listId, (id) => map.get(id));
}

/**
 * What a shop pays, product by product, off its whole candidate chain: the
 * list that applies, and for every product it has no row for, the next list
 * down that does (`rateFromCandidates`). Every row carries the list it came
 * from, so the screen can say which. A product's rows come whole from ONE list
 * — its slabs are never mixed with another list's.
 */
async function ratesOfShop(resolution: Resolution): Promise<RateRow[]> {
  const ids = resolution.candidates.map((c) => c.listId);
  if (!ids.length) return [];
  const rows = await db.execute<RawRate>(sql`
    ${RATE_SELECT} where r.price_list_id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
    order by p.millilitres_per_can asc nulls last, p.name asc, r.min_cans asc nulls first, r.id asc
  `);
  const listOf = new Map(resolution.candidates.map((c) => [c.listId, c.listName]));
  const byListProduct = new Map<string, RateRow[]>();
  const order: string[] = [];
  for (const raw of rows) {
    const r = withPerLitre(raw);
    const listId = raw.listId!;
    const key = `${listId}|${r.productId}`;
    if (!byListProduct.has(key)) byListProduct.set(key, []);
    byListProduct.get(key)!.push({ ...r, listId, listName: listOf.get(listId) ?? "" });
    if (!order.includes(r.productId)) order.push(r.productId);
  }
  const out: RateRow[] = [];
  for (const productId of order) {
    const picked = rateFromCandidates(
      resolution.candidates,
      (listId) => byListProduct.get(`${listId}|${productId}`) ?? [],
    );
    if (picked) out.push(...picked.rows);
  }
  return out;
}

export async function ratesOfList(listId: string): Promise<RateRow[]> {
  const rows = await db.execute<RawRate>(sql`
    ${RATE_SELECT} where r.price_list_id = ${listId}
    order by p.millilitres_per_can asc nulls last, p.name asc, r.min_cans asc nulls first
  `);
  return [...rows].map(withPerLitre);
}

/**
 * What this shop pays for these products, for an order form.
 *
 * Keyed by product so a cart can be priced in one lookup. Each product's rate
 * is the first list in the shop's chain that has a row for it, so a shop on a
 * one-rate "agreed prices" list keeps every other product's price from the
 * list beneath it — and every answer names the list it came from. Where a
 * quantity is given the slab it falls in is the rate; the slabs ride along
 * either way, so a form can re-pick as a quantity is typed.
 *
 * An empty answer is the honest one where no list resolves — the form then
 * shows quantities and no money, which is what it did before price lists
 * existed.
 */
export async function ratesForCustomer(
  customerId: string,
  productIds: string[],
  todayIso: string,
  cans?: Record<string, number>,
): Promise<CustomerRates> {
  return (await shopRates(customerId, productIds, todayIso, cans)).rates;
}

/** The same, with the resolution beside it — the list an order is FILED under is the one that applies. */
export async function shopRates(
  customerId: string,
  productIds: string[],
  todayIso: string,
  cans?: Record<string, number>,
): Promise<{ resolution: Resolution | null; rates: CustomerRates }> {
  if (!productIds.length) return { resolution: null, rates: {} };
  const resolution = await resolveForCustomer(customerId, todayIso);
  if (!resolution) return { resolution: null, rates: {} };
  const rows = await rowsForLists(
    resolution.candidates.map((c) => c.listId),
    productIds,
  );
  const out: CustomerRates = {};
  for (const productId of new Set(productIds)) {
    const picked = chainedRate(resolution, rows, productId, cans?.[productId]);
    if (!picked) continue;
    /* A dash shows its figure and says not offered; a quantity no slab covers
       has no rate at all from that list, and is left out like an unlisted
       product rather than priced at a slab it is not in. */
    const shown = picked.row ?? (picked.offered ? null : picked.rows[0] ?? null);
    if (!shown) continue;
    out[productId] = {
      listId: picked.listId,
      listName: picked.listName,
      rateExGstPaise: shown.rateExGstPaise,
      rateInclGstPaise: shown.rateInclGstPaise,
      gstBp: shown.gstBp,
      offered: picked.offered && picked.row != null,
      fellThrough: picked.fellThrough,
      slabs: picked.rows.map((r) => ({
        minCans: r.minCans,
        maxCans: r.maxCans,
        rateExGstPaise: r.rateExGstPaise,
        rateInclGstPaise: r.rateInclGstPaise,
        offered: r.offered,
      })),
    };
  }
  return { resolution, rates: out };
}

/* ------------------------------------------------------------- comparing */

export async function compareLists(aId: string, bId: string): Promise<Comparison | null> {
  const [config, day] = await Promise.all([getConfig(), today()]);
  const [a, b] = await Promise.all([
    listById(aId, day, resolveOptionsFrom(config)),
    listById(bId, day, resolveOptionsFrom(config)),
  ]);
  if (!a || !b) return null;

  const [aRates, bRates] = await Promise.all([ratesOfList(aId), ratesOfList(bId)]);
  const byProduct = new Map<string, CompareRow>();
  for (const r of aRates) {
    if (r.minCans != null) continue;
    byProduct.set(r.productId, {
      productId: r.productId,
      productName: r.productName,
      millilitresPerCan: r.millilitresPerCan,
      cansPerBox: r.cansPerBox,
      aEx: Number(r.rateExGstPaise),
      bEx: null,
      aIncl: Number(r.rateInclGstPaise),
      bIncl: null,
      deltaPaise: null,
      deltaBp: null,
    });
  }
  for (const r of bRates) {
    if (r.minCans != null) continue;
    const existing = byProduct.get(r.productId);
    if (existing) {
      existing.bEx = Number(r.rateExGstPaise);
      existing.bIncl = Number(r.rateInclGstPaise);
    } else {
      byProduct.set(r.productId, {
        productId: r.productId,
        productName: r.productName,
        millilitresPerCan: r.millilitresPerCan,
        cansPerBox: r.cansPerBox,
        aEx: null,
        bEx: Number(r.rateExGstPaise),
        aIncl: null,
        bIncl: Number(r.rateInclGstPaise),
        deltaPaise: null,
        deltaBp: null,
      });
    }
  }

  const rows = [...byProduct.values()].map((r) => ({ ...r, ...rateChange(r.aEx, r.bEx) }));
  rows.sort((x, y) => (x.deltaBp ?? 0) - (y.deltaBp ?? 0) || x.productName.localeCompare(y.productName));

  const moved = rows.filter((r) => r.deltaBp != null && r.deltaBp !== 0);
  const deltas = moved.map((r) => r.deltaBp!).sort((p, q) => p - q);

  return {
    a,
    b,
    rows,
    summary: {
      changed: moved.length,
      up: moved.filter((r) => (r.deltaBp ?? 0) > 0).length,
      down: moved.filter((r) => (r.deltaBp ?? 0) < 0).length,
      onlyInA: rows.filter((r) => r.aEx != null && r.bEx == null).length,
      onlyInB: rows.filter((r) => r.bEx != null && r.aEx == null).length,
      medianDeltaBp: deltas.length ? deltas[Math.floor(deltas.length / 2)] : null,
    },
    // What rule would turn A into B, where one would. It is what makes "this
    // month is last month plus twelve rupees a litre" a thing somebody can
    // see rather than work out with a calculator on ten rows.
    inferredDerivation: inferDerivation(
      rows
        .filter((r) => r.aEx != null && r.bEx != null)
        .map((r) => ({ parentExPaise: r.aEx!, childExPaise: r.bEx!, millilitresPerCan: r.millilitresPerCan })),
    ),
  };
}

/* ------------------------------------------------------------- coverage */

export async function coverageReport(todayIso: string): Promise<CoverageReport> {
  const [config, day, { scopes, lists }] = await Promise.all([getConfig(), today(), activeScopesAndLists()]);
  const ids = await userIdsInScope();
  const rows = await db.execute<GeoRow & { name: string; salesmanName: string | null }>(sql`
    select c.id as "customerId", c.sales_am_id as "salesAmId", c.owner_id as "ownerId",
           c.city, c.area, c.beat, c.region, c.territory_region as "territoryRegion",
           (select p.name from places p where p.id = c.resolved_state_id) as "resolvedState",
           (select p.name from places p where p.id = c.resolved_district_id) as "resolvedDistrict",
           (select p.name from places p where p.id = c.resolved_city_id) as "resolvedCity",
           (select p.name from places p where p.id = c.resolved_area_id) as "resolvedArea",
           c.customer_type::text as "customerType", c.freight_term as "freightTerm",
           c.name,
           coalesce((select u.name from users u where u.id = c.sales_am_id), c.sales_person_name) as "salesmanName"
      from customers c
     where c.kind = 'customer' and c.status not in ('deactivated','lost','dead') and ${bookClause(ids)}
     order by c.name asc
  `);

  const perList = new Map<string, number>();
  const unresolved: CoverageReport["unresolvedCustomers"] = [];
  let resolved = 0;
  let noFreightTerm = 0;

  for (const row of rows) {
    const geo = toGeo(row);
    if (geo.freightTerm == null) noFreightTerm++;
    const r = resolvePriceList(geo, scopes, lists, todayIso, resolveOptionsFrom(config));
    if (r) {
      resolved++;
      perList.set(r.listId, (perList.get(r.listId) ?? 0) + 1);
    } else if (unresolved.length < 200) {
      unresolved.push({
        id: row.customerId,
        name: row.name,
        city: row.city ?? "",
        region: row.region,
        freightTerm: row.freightTerm,
        salesmanName: row.salesmanName,
      });
    }
  }

  const listRows = await db.execute<ListRow>(sql`${LIST_SELECT} where l.status = 'published'`);
  const summaries = [...listRows].map((l) => toSummary(l, day, resolveOptionsFrom(config)));

  return {
    customersConsidered: rows.length,
    resolved,
    unresolved: rows.length - resolved,
    noFreightTerm,
    unresolvedCustomers: unresolved,
    perList: summaries
      .map((l) => ({ listId: l.id, name: l.name, status: l.status, customers: perList.get(l.id) ?? 0 }))
      .sort((a, b) => b.customers - a.customers || a.name.localeCompare(b.name)),
    listsWithNobody: summaries.filter((l) => !perList.get(l.id)),
  };
}

/* ------------------------------------------------------------- variance */

/**
 * What was BILLED against what the list says, off the order sheet and the ERP.
 *
 * The sheet's Rate is ex-GST per can, which is the same figure a list stores,
 * so the two are comparable without converting anything. Each row is resolved
 * as of its own order date, because a list published since would otherwise
 * make last month look like a month of discounting.
 *
 * THE ERP'S OWN LINES ARE READ BESIDE THE SHEET'S, and only its own: the rate
 * on an ERP line is the same ex-GST figure (the ERP was built off the sheet's
 * columns), and once `erp.orders.live` is on the sheet stops being typed, so a
 * report reading the sheet alone would show every month after the cut-over as
 * empty. A line copied in from the sheet (`source = 'sheet'`) is already here
 * as its Order Details row, and reading it twice would double the month.
 * Cancelled lines are not a price anybody agreed to.
 *
 * AS OF THE LINE'S OWN DATE, versions included. `activeScopesAndLists` carries
 * superseded lists with the day they stopped, so a line from before a
 * revision is read against the version that was in force on it — not against
 * whatever list happens to be published today. The rate is the shop's chain
 * rate (`chainedRate`), slab by the line's cans, exactly as an order form would
 * have quoted it that day.
 *
 * NARROWED TO THE READER'S BOOK, as coverage is: a telecaller sees the lines
 * of the shops they may see. Somebody who sees every book (`userIdsInScope`
 * answers null — a manager, the price desk) sees every line, including the
 * sheet's lines no customer was matched to; nobody else can be shown those,
 * because nothing says whose they are.
 */
export async function varianceReport(month: string): Promise<VarianceReport> {
  const from = `${month}-01`;
  const to = addDays(`${month}-01`, 31).slice(0, 8) + "01";
  return { month, ...(await varianceForRange(from, to)) };
}

/**
 * The same reading as `varianceReport` over any window of days: `from`
 * inclusive, `to` EXCLUSIVE, at most 2,000 lines as the month report always
 * read. Today's "billed below price in the last seven days" is this over a
 * week, so the two cannot disagree about a line.
 */
export async function varianceForRange(from: string, to: string): Promise<Omit<VarianceReport, "month">> {
  const out: VarianceRow[] = (await varianceRowsForRange(from, to, { limit: 2000 })).map((r) => ({
    orderDate: r.orderDate,
    orderNumber: r.orderNumber,
    customerId: r.customerId,
    customerName: r.customerName,
    productId: r.productId,
    productName: r.productName,
    cans: r.cans,
    billedExPaise: r.billedExPaise,
    listExPaise: r.listExPaise,
    listId: r.listId,
    listName: r.listName,
    deltaPaise: r.deltaPaise,
    deltaBp: r.deltaBp,
    sheetDiscountBp: r.sheetDiscountBp,
  }));

  out.sort((a, b) => (a.deltaBp ?? 1e9) - (b.deltaBp ?? 1e9));
  const priced = out.filter((r) => r.listExPaise != null);
  return {
    rows: out,
    summary: {
      lines: out.length,
      onList: priced.filter((r) => r.deltaPaise === 0).length,
      belowList: priced.filter((r) => (r.deltaPaise ?? 0) < 0).length,
      aboveList: priced.filter((r) => (r.deltaPaise ?? 0) > 0).length,
      unresolved: out.length - priced.length,
      totalBelowPaise: priced
        .filter((r) => (r.deltaPaise ?? 0) < 0)
        .reduce((sum, r) => sum + Math.abs(r.deltaPaise ?? 0) * (r.cans ?? 1), 0),
    },
  };
}

/**
 * A variance line with what the record says about WHO took it. The sheet names
 * a salesman as text (`sales_man`); the ERP names the account that created the
 * line and — since 0300 — whoever typed a rate other than the list's and
 * whoever saved its discount. Null wherever the record does not say.
 */
export type VarianceRangeRow = VarianceRow & {
  lineId: string;
  source: "sheet" | "erp";
  takenByName: string | null;
  takenById: string | null;
  rateSetById: string | null;
  rateSetByName: string | null;
  discountAuthorisedById: string | null;
  discountAuthorisedByName: string | null;
  /** The resolved list row's inclusive rate and GST, where one resolved. */
  listInclPaise: number | null;
  listGstBp: number | null;
};

/**
 * Every priced order line from `from` (INCLUSIVE) to `to` (EXCLUSIVE), each
 * judged against the list live on its own date — the body of the month
 * report, over any window. Oldest first, at most `limit` lines (20,000 unless
 * said; the month report keeps its 2,000).
 */
export async function varianceRowsForRange(
  from: string,
  to: string,
  options?: { limit?: number },
): Promise<VarianceRangeRow[]> {
  const limit = options?.limit ?? 20_000;
  const [{ scopes, lists }, opts, ids] = await Promise.all([activeScopesAndLists(), resolveOptions(), userIdsInScope()]);

  const rows = await db.execute<{
    orderDate: string;
    orderNumber: string | null;
    customerId: string | null;
    customerName: string;
    productId: string | null;
    productName: string;
    cans: number | null;
    billedExPaise: number;
    sheetDiscountBp: number | null;
    lineId: string;
    source: "sheet" | "erp";
    takenByName: string | null;
    takenById: string | null;
    rateSetById: string | null;
    rateSetByName: string | null;
    discountAuthorisedById: string | null;
    discountAuthorisedByName: string | null;
  }>(sql`
    select * from (
      select o.order_date::text as "orderDate", o.order_number as "orderNumber",
             o.matched_customer_id as "customerId",
             coalesce(c.name, o.billing_party_name, 'Unknown') as "customerName",
             o.matched_product_id as "productId",
             coalesce(p.name, o.description, 'Unknown') as "productName",
             o.cans, o.rate_paise as "billedExPaise", o.discount_bp as "sheetDiscountBp", o.id as "lineId",
             'sheet'::text as "source", nullif(btrim(o.sales_man), '') as "takenByName", null::text as "takenById",
             null::text as "rateSetById", null::text as "rateSetByName",
             null::text as "discountAuthorisedById", null::text as "discountAuthorisedByName"
        from sheet_order_rows o
        left join customers c on c.id = o.matched_customer_id
        left join products p on p.id = o.matched_product_id
       where o.status = 'present'
         and o.rate_paise is not null
         and o.order_date >= ${from}::date and o.order_date < ${to}::date
         and ${bookClause(ids)}
      union all
      select e.order_date::text, e.order_no::text,
             e.billing_customer_id,
             coalesce(c.name, 'Unknown'),
             e.sku_id,
             coalesce(p.name, 'Unknown'),
             e.qty_cans, e.rate_paise, e.discount_bp, e.id,
             'erp'::text, cu.name, e.created_by_id,
             e.rate_set_by_id, ru.name,
             e.discount_authorised_by_id, du.name
        from erp_orders e
        left join customers c on c.id = e.billing_customer_id
        left join products p on p.id = e.sku_id
        left join users cu on cu.id = e.created_by_id
        left join users ru on ru.id = e.rate_set_by_id
        left join users du on du.id = e.discount_authorised_by_id
       where e.source = 'erp'
         and e.status <> 'Cancel'
         and e.rate_paise is not null
         and e.order_date >= ${from}::date and e.order_date < ${to}::date
         and ${bookClause(ids)}
    ) x
     order by x."orderDate" asc, x."lineId" asc
     limit ${limit}
  `);

  // One resolution per customer per date, not per line: a twelve-line order
  // asks the same question twelve times.
  const geoCache = new Map<string, CustomerGeo | null>();
  const resolutionCache = new Map<string, Resolution | null>();
  const rateCache = new Map<string, Map<string, PricedRow[]>>();

  const out: VarianceRangeRow[] = [];
  for (const row of rows) {
    let listId: string | null = null;
    let listName: string | null = null;
    if (row.customerId) {
      const key = `${row.customerId}|${row.orderDate}`;
      if (!resolutionCache.has(key)) {
        if (!geoCache.has(row.customerId)) geoCache.set(row.customerId, await customerGeo(row.customerId));
        const geo = geoCache.get(row.customerId) ?? null;
        resolutionCache.set(key, geo ? resolvePriceList(geo, scopes, lists, row.orderDate, opts) : null);
      }
      const r = resolutionCache.get(key) ?? null;
      listId = r?.listId ?? null;
      listName = r?.listName ?? null;
    }

    let listExPaise: number | null = null;
    let listInclPaise: number | null = null;
    let listGstBp: number | null = null;
    const resolution = row.customerId ? (resolutionCache.get(`${row.customerId}|${row.orderDate}`) ?? null) : null;
    if (resolution && row.productId) {
      const missing = resolution.candidates.map((c) => c.listId).filter((id) => !rateCache.has(id));
      if (missing.length) {
        const read = await rowsForLists(missing, null);
        for (const id of missing) rateCache.set(id, read.get(id) ?? new Map());
      }
      const picked = chainedRate(resolution, rateCache, row.productId, row.cans == null ? null : Number(row.cans));
      if (picked) {
        // Named for the list the rate came from, which for a product the
        // shop's own list lacks is the list beneath it.
        listId = picked.listId;
        listName = picked.listName;
        listExPaise = picked.row?.rateExGstPaise ?? null;
        listInclPaise = picked.row?.rateInclGstPaise ?? null;
        listGstBp = picked.row?.gstBp ?? null;
      }
    }

    const billed = Number(row.billedExPaise);
    const { deltaPaise, deltaBp } = rateChange(listExPaise, billed);
    out.push({
      orderDate: row.orderDate,
      orderNumber: row.orderNumber,
      customerId: row.customerId,
      customerName: row.customerName,
      productId: row.productId,
      productName: row.productName,
      cans: row.cans,
      billedExPaise: billed,
      listExPaise,
      listId,
      listName,
      deltaPaise,
      deltaBp,
      sheetDiscountBp: row.sheetDiscountBp,
      lineId: row.lineId,
      source: row.source,
      takenByName: row.takenByName,
      takenById: row.takenById,
      rateSetById: row.rateSetById,
      rateSetByName: row.rateSetByName,
      discountAuthorisedById: row.discountAuthorisedById,
      discountAuthorisedByName: row.discountAuthorisedByName,
      listInclPaise,
      listGstBp,
    });
  }
  return out;
}

/* ------------------------------------------------------------- requests */

/**
 * Whose requests this person is shown: everybody's for the PRICE DESK — whoever
 * holds `pricelist.manage`, which is both levels of Accounts and of the Founder
 * Dashboard, the people who decide them — and their own for everybody else.
 * It used to read the LEVEL, so an Accounts associate, who manages prices,
 * saw an empty queue while the tile above it counted the requests waiting.
 * Null means the whole queue.
 */
async function requestsVisibleTo(): Promise<string | null> {
  const { user } = await resolveScope();
  return (await canFor(user, "pricelist.manage")) ? null : user.id;
}

export async function listRequests(filter?: { status?: "pending" | "all"; customerId?: string }): Promise<RequestView[]> {
  const { user } = await resolveScope();
  const pendingOnly = (filter?.status ?? "pending") === "pending";
  // The narrower answer is the default so a screen that forgets to say cannot leak one.
  const mineOnly = (await requestsVisibleTo()) !== null;
  const rows = await db.execute<RequestView & { requestedRateExGstPaise: number }>(sql`
    select q.id, q.customer_id as "customerId", c.name as "customerName",
           q.product_id as "productId", p.name as "productName",
           q.requested_rate_ex_gst_paise as "requestedRateExGstPaise",
           q.current_rate_ex_gst_paise as "currentRateExGstPaise",
           q.current_list_id as "currentListId",
           (select l.name from price_lists l where l.id = q.current_list_id) as "currentListName",
           q.reason, q.status,
           q.requested_by_id as "requestedById",
           (select u.name from users u where u.id = q.requested_by_id) as "requestedByName",
           to_char(q.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "requestedAt",
           (select u.name from users u where u.id = q.decided_by_id) as "decidedByName",
           to_char(q.decided_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "decidedAt",
           q.decision_note as "decisionNote", q.resulting_list_id as "resultingListId",
           coalesce((select l.gst_bp from price_lists l where l.id = q.current_list_id), 1800) as "gstBp"
      from price_requests q
      join customers c on c.id = q.customer_id
      join products p on p.id = q.product_id
     where (${!pendingOnly}::boolean or q.status = 'pending')
       and (${filter?.customerId ?? null}::text is null or q.customer_id = ${filter?.customerId ?? null})
       and (${!mineOnly}::boolean or q.requested_by_id = ${user.id})
     order by (q.status = 'pending') desc, q.created_at desc, q.id desc
     limit 300
  `);
  return [...rows].map((r) => {
    const gstBp = (r as RequestView & { gstBp?: number }).gstBp ?? 1800;
    const ex = Number(r.requestedRateExGstPaise);
    return {
      ...r,
      requestedRateExGstPaise: ex,
      requestedRateInclGstPaise: Math.round(ex * (1 + gstBp / 10_000)),
      currentRateExGstPaise: r.currentRateExGstPaise == null ? null : Number(r.currentRateExGstPaise),
    };
  });
}

/* --------------------------------------------------------------- options */

/**
 * What the pickers offer.
 *
 * Places come from the place master where it has been built, and from the
 * book's own raw text where it has not — which is prod today: `places` is
 * empty, `city` holds 1,165 strings and `region` about twenty. Offering
 * nothing there would make the scope editor unusable on the only book that
 * matters, so the fallback counts the shops behind each spelling and orders by
 * that, biggest first, exactly as the territory picker does.
 */
export async function pricingOptions(): Promise<PricingOptions> {
  const [products, placeRows, fallbackStates, fallbackCities, beats, salesmen, lists] = await Promise.all([
    db.execute<PricingOptions["products"][number]>(sql`
      select p.id, p.name, p.millilitres_per_can as "millilitresPerCan",
             p.cans_per_box as "cansPerBox", p.packing,
             b.name as "brandName", f.name as "formulationName", p.active
        from products p
        left join product_brands b on b.id = p.brand_id
        left join product_formulations f on f.id = p.formulation_id
       where p.finished_good_id is not null
       order by p.name asc
    `),
    db.execute<PlaceOption & { kind: string }>(sql`
      select p.kind, p.key, p.name as label, coalesce(q.key, '') as "parentKey",
             q.name as "parentLabel", p.shops
        from places p left join places q on q.id = p.parent_id
       where p.shops > 0
       order by p.shops desc, p.name asc
    `),
    db.execute<PlaceOption>(sql`
      select lower(regexp_replace(c.region, '[^a-zA-Z0-9]', '', 'g')) as key,
             min(c.region) as label, '' as "parentKey", null::text as "parentLabel",
             count(*)::int as shops
        from customers c
       where c.region is not null and c.region <> ''
       group by 1 order by 5 desc, 2 asc limit 200
    `),
    db.execute<PlaceOption>(sql`
      select lower(regexp_replace(c.city, '[^a-zA-Z0-9]', '', 'g')) as key,
             min(c.city) as label,
             lower(regexp_replace(coalesce(min(c.region), ''), '[^a-zA-Z0-9]', '', 'g')) as "parentKey",
             min(c.region) as "parentLabel",
             count(*)::int as shops
        from customers c
       where c.city is not null and c.city <> ''
       group by 1 order by 5 desc, 2 asc limit 500
    `),
    db.execute<{ beat: string }>(sql`
      select distinct c.beat from customers c where c.beat is not null and c.beat <> '' order by c.beat asc limit 300
    `),
    db.execute<{ id: string; name: string }>(sql`
      select u.id, u.name from users u where u.active order by u.name asc
    `),
    db.execute<PricingOptions["lists"][number]>(sql`
      select l.id, l.name, l.status, l.version, l.effective_from::text as "effectiveFrom"
        from price_lists l order by (l.status = 'published') desc, l.name asc
    `),
  ]);

  const byKind = (kind: string): PlaceOption[] =>
    [...placeRows]
      .filter((p) => p.kind === kind)
      .map((p) => ({ key: p.key, label: p.label, parentKey: p.parentKey, parentLabel: p.parentLabel, shops: p.shops }));
  const states = byKind("state");
  const cities = byKind("city");

  return {
    products: [...products],
    places: {
      states: states.length ? states : [...fallbackStates],
      districts: byKind("district"),
      cities: cities.length ? cities : [...fallbackCities],
      areas: byKind("area"),
    },
    beats: [...beats].map((b) => b.beat),
    salesmen: [...salesmen],
    customerTypes: ["dealer", "manufacturer", "distributor", "retailer"],
    lists: [...lists],
  };
}

export async function searchCustomers(q: string, limit = 10): Promise<CustomerHit[]> {
  const term = q.trim();
  if (term.length < 2) return [];
  const ids = await userIdsInScope();
  const like = `%${term}%`;
  const rows = await db.execute<CustomerHit>(sql`
    -- lead only while the one rule says so: a third-party shop is a lead
    -- underneath and must not be tagged one in the picker.
    select c.id, c.name, c.city, c.region, ${leadOrCustomerSql("c")} as kind
      from customers c
     where (c.name ilike ${like} or c.city ilike ${like} or c.dealer_code ilike ${like})
       and ${bookClause(ids)}
       and c.deleted_at is null
     order by c.name asc
     limit ${limit}
  `);
  return [...rows];
}

export async function pricingCounts(): Promise<PricingCounts> {
  /* The tile counts what the Requests tab lists — the queue for the price
     desk, their own for anybody else. */
  const mine = await requestsVisibleTo();
  const [row] = await db.execute<PricingCounts>(sql`
    select (select count(*)::int from price_lists where status = 'published') as published,
           (select count(*)::int from price_lists where status = 'draft') as drafts,
           (select count(*)::int from price_list_documents
             where parse_status not in ('published','rejected')) as "documentsWaiting",
           (select count(*)::int from price_requests
             where status = 'pending' and (${mine}::text is null or requested_by_id = ${mine})) as "requestsPending",
           null::int as "unresolvedCustomers"
  `);
  return row ?? { published: 0, drafts: 0, documentsWaiting: 0, requestsPending: 0, unresolvedCustomers: null };
}

/** The label a scope kind is shown under, for a screen that has only the code. */
export function scopeKindLabel(kind: PriceScopeKind): string {
  return SCOPE_KIND_LABEL[kind];
}

export type {
  PriceDocumentStatus,
  PriceFilenameHints,
  PriceMatchStatus,
  PriceParsedHeader,
  PriceDiscountKind,
};

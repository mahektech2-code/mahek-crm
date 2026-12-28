import "server-only";
import { DEAD_NO_NEW_ORDERS } from "@/lib/customer-status";
import { isThirdPartyShop, THIRD_PARTY_NOT_BILLED } from "@/lib/services/third-party-activity";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { customers, erpOrderIntakeLines, erpOrderIntakes, erpOrderReviews, erpOrders, orders, products, users } from "@/db/schema";
import { notifyEvent } from "@/lib/notify-event";
import type { EventKey, SlotOf } from "@/lib/notification-events";
import { err, fieldErr, ok, okVoid, type Result } from "@/lib/result";
import { erpId, nextNumber } from "./server";
import { erpLink } from "./registry";
import { bothChecked, decisionRefusal, duplicateLine, intakeEditable, intakeLockedWhy, nextCheck, sameOrder, CHECK_LABEL, type Checker, type CheckKind, type DuplicateDecision } from "./engines/order-hub";
import { getConfig } from "@/lib/config/store";

/* ---------------------------------------------------------------------------
 * THE ORDER HUB: every order is a TEMPORARY ORDER (a TO number) until the
 * back office and the Production Head have both checked it. The second check
 * makes the order number from the ERP's `order` series and writes the order
 * lines; from then on the order is not edited (see AGENTS.md, "The Order
 * Hub"). Rules are pure in `engines/order-hub.ts`; this is the wiring.
 *
 * Callable without an ERP context, because three doors open a TO: the ERP's
 * New order form, a TeleCRM call and the Salesman App.
 * ------------------------------------------------------------------------- */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type IntakeLineInput = {
  skuId: string;
  qtyCans: number;
  ratePaise: number | null;
  discountBp: number | null;
  listRatePaise?: number | null;
  rateSetById?: string | null;
  rateSetAt?: Date | null;
  discountAuthorisedById?: string | null;
  remark?: string | null;
};

export type IntakeInput = {
  origin: "erp" | "crm" | "mbos";
  originOrderId?: string | null;
  orderSource: string | null;
  orderDate: string;
  godownId: string | null;
  billingId: string;
  deliveryId?: string | null;
  transporter?: string | null;
  /** A Porter's vehicle number. */
  vehicleNo?: string | null;
  dispatchOn?: string | null;
  remark?: string | null;
  inboxId?: string | null;
  takenById: string | null;
  lines: IntakeLineInput[];
};

export type Intake = typeof erpOrderIntakes.$inferSelect;
export type IntakeLine = typeof erpOrderIntakeLines.$inferSelect;

async function holdersOf(power: string): Promise<string[]> {
  const rows = (await db.execute(sql`select p.user_id as id from erp_user_powers p join users u on u.id = p.user_id where p.power = ${power} and u.active`)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

/** One event, the record's people in one slot; who is told beyond them is the Admin Console's. */
async function tell<K extends EventKey>(
  key: K,
  slot: SlotOf<K>,
  userIds: (string | null | undefined)[],
  title: string,
  body: string,
  href: string,
  kind: "info" | "warn" = "info",
  actorId?: string | null,
) {
  const ids = [...new Set(userIds.filter((x): x is string => !!x && x !== actorId))];
  await notifyEvent(key, { message: { title, body, href, kind }, to: { [slot]: ids } as never, actorId }).catch(() => undefined);
}

async function writeLines(tx: Tx, intakeId: string, lines: IntakeLineInput[]) {
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    await tx.insert(erpOrderIntakeLines).values({
      id: erpId("toln"),
      intakeId,
      position: i,
      skuId: l.skuId,
      qtyCans: l.qtyCans,
      ratePaise: l.ratePaise,
      discountBp: l.discountBp,
      listRatePaise: l.listRatePaise ?? null,
      rateSetById: l.rateSetById ?? null,
      rateSetAt: l.rateSetAt ?? null,
      discountAuthorisedById: l.discountAuthorisedById ?? null,
      remark: l.remark ?? null,
    });
  }
}

/**
 * OPENS A TO. The number is the ERP's `tempOrder` series. Whoever checks a TO
 * is told one is waiting; nothing else in MahekOne sees it yet.
 */
export async function createIntake(
  userId: string,
  input: IntakeInput,
  outer?: Tx,
  opts: {
    /** What the person punching said about a duplicate they were shown. */
    duplicate?: DuplicateDecision | null;
    /**
     * `ask` (the ERP form): a duplicate nobody has answered stops the save with
     * a DuplicateFoundError, so the screen can ask. `flag` (TeleCRM inside its
     * call transaction, the Salesman App): the TO is made and marked a POSSIBLE
     * duplicate for Accounts — an order is never lost to the check.
     */
    onDuplicate?: "ask" | "flag";
  } = {},
): Promise<{ id: string; toNo: number; duplicateOf: string | null }> {
  if (!input.lines.length) throw new Error("A TO needs at least one line.");
  const id = erpId("to");
  let toNo = 0;
  let duplicateOf: string | null = null;
  const checking = await duplicateCheckOn();
  const write = async (tx: Tx) => {
    let dupFields: Partial<typeof erpOrderIntakes.$inferInsert> = {};
    if (checking) {
      /* One customer at a time, so two people saving the same order in the
         same minute cannot both get through without being asked. */
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`to-dup:${input.billingId}`}))`);
      const found = await sameOrdersFor(tx, { billingId: input.billingId, deliveryId: input.deliveryId ?? null, date: input.orderDate, lines: input.lines });
      if (found.length) {
        const d = opts.duplicate;
        if (d && !decisionRefusal(d, found.map((f) => f.id))) {
          dupFields = { duplicateOfId: d.ofId, duplicateState: "different", duplicateReason: d.reason.trim(), duplicateDecidedById: userId, duplicateDecidedAt: new Date() };
        } else if ((opts.onDuplicate ?? "flag") === "ask") {
          throw new DuplicateFoundError(found[0], input.lines);
        } else {
          dupFields = { duplicateOfId: found[0].id, duplicateState: "possible" };
        }
        duplicateOf = (dupFields.duplicateOfId as string) ?? null;
      }
    }
    toNo = await nextNumber(tx, "tempOrder");
    await tx.insert(erpOrderIntakes).values({
      id,
      toNo,
      origin: input.origin,
      originOrderId: input.originOrderId ?? null,
      orderSource: input.orderSource,
      orderDate: input.orderDate,
      godownId: input.godownId,
      billingCustomerId: input.billingId,
      deliveryCustomerId: input.deliveryId ?? input.billingId,
      transporter: input.transporter ?? null,
      vehicleNo: input.vehicleNo ?? null,
      dispatchOn: input.dispatchOn ?? null,
      remark: input.remark ?? null,
      inboxId: input.inboxId ?? null,
      takenById: input.takenById,
      createdById: userId,
      updatedById: userId,
      ...dupFields,
    });
    await writeLines(tx, id, input.lines);
  };
  if (outer) await write(outer);
  else await db.transaction(write);
  if (!outer) await tellNewIntake(toNo);
  return { id, toNo, duplicateOf };
}

/* ============================================================ duplicates */

export type SameOrderMatch = {
  id: string;
  toNo: number;
  orderNo: number | null;
  status: string;
  origin: string;
  orderSource: string | null;
  takenById: string | null;
  takenBy: string | null;
  takenAt: string;
  billingName: string;
  deliveryName: string;
  lines: { skuId: string; name: string; qtyCans: number }[];
};

/** What a duplicate warning shows: the order already punched beside the one being punched, and the comparison line. */
export type DuplicateFound = {
  match: SameOrderMatch;
  newLines: { skuId: string; name: string; qtyCans: number }[];
  line: string;
  ai: boolean;
};

/** Thrown by `createIntake` in `ask` mode: the save stops so the screen can ask. */
export class DuplicateFoundError extends Error {
  constructor(
    public match: SameOrderMatch,
    public newLines: { skuId: string; qtyCans: number }[],
  ) {
    super(`This order may already be punched as TO-${match.toNo}.`);
  }
}

export async function duplicateCheckOn(): Promise<boolean> {
  try {
    return (await getConfig())["erp.orders.duplicateCheck"] !== false;
  } catch {
    return true;
  }
}

/**
 * Every TO punched for the same parties on the same day with exactly the same
 * items (`sameOrder`), whatever happened to it since — waiting, sent back,
 * held or already given its order number — except cancelled and declined ones.
 */
export async function sameOrdersFor(
  q: Tx | typeof db,
  shape: { billingId: string; deliveryId: string | null; date: string; lines: { skuId: string; qtyCans: number }[] },
  excludeId?: string,
): Promise<SameOrderMatch[]> {
  const rows = (await q.execute(sql`
    select i.id, i.to_no as "toNo", i.order_no as "orderNo", i.status, i.origin, i.order_source as "orderSource",
           i.taken_by_id as "takenById", u.name as "takenBy", i.created_at as "takenAt",
           i.delivery_customer_id as "deliveryId", b.name as "billingName", coalesce(d.name, b.name) as "deliveryName",
           l.sku_id as "skuId", p.name as "skuName", l.qty_cans as "qtyCans"
      from erp_order_intakes i
      join customers b on b.id = i.billing_customer_id
      left join customers d on d.id = i.delivery_customer_id
      left join users u on u.id = i.taken_by_id
      join erp_order_intake_lines l on l.intake_id = i.id
      join products p on p.id = l.sku_id
     where i.billing_customer_id = ${shape.billingId}
       and i.order_date = ${shape.date}
       and i.status not in ('cancelled', 'declined')
       ${excludeId ? sql`and i.id <> ${excludeId}` : sql``}
     order by i.created_at asc, l.position asc
  `)) as unknown as {
    id: string;
    toNo: number;
    orderNo: number | null;
    status: string;
    origin: string;
    orderSource: string | null;
    takenById: string | null;
    takenBy: string | null;
    takenAt: Date | string;
    deliveryId: string | null;
    billingName: string;
    deliveryName: string;
    skuId: string;
    skuName: string;
    qtyCans: number;
  }[];
  const byId = new Map<string, SameOrderMatch & { deliveryId: string | null }>();
  for (const r of rows) {
    let m = byId.get(r.id);
    if (!m) {
      m = {
        id: r.id,
        toNo: Number(r.toNo),
        orderNo: r.orderNo == null ? null : Number(r.orderNo),
        status: r.status,
        origin: r.origin,
        orderSource: r.orderSource,
        takenById: r.takenById,
        takenBy: r.takenBy,
        takenAt: new Date(r.takenAt).toISOString(),
        billingName: r.billingName,
        deliveryName: r.deliveryName,
        deliveryId: r.deliveryId,
        lines: [],
      };
      byId.set(r.id, m);
    }
    m.lines.push({ skuId: r.skuId, name: r.skuName, qtyCans: Number(r.qtyCans) });
  }
  const me = { key: "new", billingId: shape.billingId, deliveryId: shape.deliveryId, date: shape.date, lines: shape.lines };
  return [...byId.values()]
    .filter((m) => sameOrder(me, { key: m.id, billingId: shape.billingId, deliveryId: m.deliveryId, date: shape.date, lines: m.lines }))
    .map((m) => {
      const { deliveryId, ...rest } = m;
      void deliveryId;
      return rest;
    });
}

/** "Priya (ERP)" — who punched it, and where. */
export function takenWhere(m: Pick<SameOrderMatch, "takenBy" | "origin" | "orderSource">): string {
  const where = m.origin === "crm" ? "TeleCRM" : m.origin === "mbos" ? "Salesman App" : "ERP";
  return `${m.takenBy ?? "Someone"} (${where})`;
}

/**
 * The warning a screen draws. The match is the rules'; the one line under it
 * is written by a model where one is set up, and by the rules where not — so
 * the warning never waits on, or depends on, a provider.
 */
export async function describeDuplicate(match: SameOrderMatch, newLines: { skuId: string; qtyCans: number }[], nowMs = Date.now()): Promise<DuplicateFound> {
  const names = new Map(match.lines.map((l) => [l.skuId, l.name]));
  const missing = newLines.filter((l) => !names.has(l.skuId)).map((l) => l.skuId);
  if (missing.length) {
    const rows = await db.select({ id: products.id, name: products.name }).from(products).where(inArray(products.id, missing));
    for (const r of rows) names.set(r.id, r.name);
  }
  const gap = Math.abs(nowMs - new Date(match.takenAt).getTime());
  const fallback = duplicateLine(gap);
  let line = fallback;
  let ai = false;
  try {
    const cfg = await getConfig();
    const { write } = await import("@/lib/writing-model");
    const out = await write({
      system:
        "You compare two paint-thinner orders punched by two people for one customer on one day. Answer in ONE short line of plain English, at most 12 words, no full stop, no quotes, that says why they look like the same order (items, parties, time apart). Never invent facts.",
      prompt: JSON.stringify({
        first: { by: takenWhere(match), at: match.takenAt, billing: match.billingName, delivery: match.deliveryName, items: match.lines.map((l) => `${l.name} x ${l.qtyCans}`) },
        second: { at: new Date(nowMs).toISOString(), items: newLines.map((l) => `${names.get(l.skuId) ?? l.skuId} x ${l.qtyCans}`) },
        rulesSay: fallback,
      }),
      openaiModel: String(cfg["erp.orders.duplicateAiModel"] || "gpt-5-mini"),
      providers: ["openai"],
      timeoutMs: 5_000,
    });
    if (out.ok && out.text.length <= 120 && !/\n/.test(out.text)) {
      line = out.text.replace(/[."“”]+$/g, "").trim() || fallback;
      ai = line !== fallback;
    }
  } catch {
    /* The rules' line stands. */
  }
  return { match, newLines: newLines.map((l) => ({ skuId: l.skuId, name: names.get(l.skuId) ?? l.skuId, qtyCans: l.qtyCans })), line, ai };
}

/**
 * THE PRE-CHECK a screen asks before it saves (TeleCRM asks it before its call
 * transaction opens, because a refusal inside that transaction would lose the
 * call). Null where nothing matches or the check is off.
 */
export async function checkForDuplicate(shape: { billingId: string; deliveryId: string | null; date: string; lines: { skuId: string; qtyCans: number }[] }): Promise<DuplicateFound | null> {
  if (!shape.lines.length || !(await duplicateCheckOn())) return null;
  const found = await sameOrdersFor(db, shape);
  return found.length ? describeDuplicate(found[0], shape.lines) : null;
}

/**
 * SAME ORDER: nothing is created, and whoever punched the first one is told
 * somebody tried to punch it again — the WhatsApp group sent it to two people.
 */
export async function tellSameOrder(matchId: string, byUserId: string): Promise<void> {
  const [m] = (await db.execute(sql`
    select i.to_no as "toNo", i.taken_by_id as "takenById", c.name as party, u.name as "byName"
      from erp_order_intakes i join customers c on c.id = i.billing_customer_id
      left join users u on u.id = ${byUserId}
     where i.id = ${matchId}
  `)) as unknown as { toNo: number; takenById: string | null; party: string; byName: string | null }[];
  if (!m) return;
  await tell("erp.to.duplicate", "taker", [m.takenById], `Same order not punched again · TO-${m.toNo}`, `${m.byName ?? "Someone"} tried to punch the same order for ${m.party} and chose not to create it.`, "/crm/my-orders", "info", byUserId);
}

/** After a TO is opened inside somebody else's transaction: the checkers are told. */
export async function tellNewIntake(toNo: number): Promise<void> {
  const [i] = await db
    .select({ name: sql<string>`(select name from customers where id = ${erpOrderIntakes.billingCustomerId})`, source: erpOrderIntakes.orderSource })
    .from(erpOrderIntakes)
    .where(eq(erpOrderIntakes.toNo, toNo));
  if (!i) return;
  await tell("orders.to.new", "approvers", await accountsApproverIds(), `New order to approve · TO-${toNo}`, `${i.name}${i.source ? ` · ${i.source}` : ""}. Approve it in Accounts › Order approvals; approving makes the order number.`, ACCOUNTS_APPROVALS_HREF);
}

export const ACCOUNTS_APPROVALS_HREF = "/accounts/approvals";

/** Everybody on the Accounts desk who can decide an order: a manager or admin of Accounts who holds Order approvals. */
export async function accountsApproverIds(): Promise<string[]> {
  const rows = (await db.execute(sql`
    select distinct u.id from users u join app_access a on a.user_id = u.id and a.app = 'accounts'
     where u.active and a.role in ('manager', 'admin')
       and (a.role = 'admin'
            or not exists (select 1 from app_module_access m where m.user_id = u.id and m.app = 'accounts')
            or exists (select 1 from app_module_access m where m.user_id = u.id and m.app = 'accounts' and m.module = 'accounts.approvals'))
  `)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

export async function intakeById(id: string): Promise<{ intake: Intake; lines: IntakeLine[] } | null> {
  const [intake] = await db.select().from(erpOrderIntakes).where(eq(erpOrderIntakes.id, id));
  if (!intake) return null;
  const lines = await db.select().from(erpOrderIntakeLines).where(eq(erpOrderIntakeLines.intakeId, id)).orderBy(asc(erpOrderIntakeLines.position));
  return { intake, lines };
}

export async function intakeByOriginOrder(orderId: string): Promise<Intake | null> {
  const [i] = await db.select().from(erpOrderIntakes).where(eq(erpOrderIntakes.originOrderId, orderId));
  return i ?? null;
}

/**
 * REWRITES A TO — header and lines, whole — while it is still a TO. An edit
 * is a different order from the one anybody checked, so both checks are
 * cleared and a TO that was sent back is waiting for its checks again.
 */
export async function editIntake(userId: string, id: string, header: Partial<Omit<IntakeInput, "lines" | "origin" | "originOrderId" | "takenById">>, lines: IntakeLineInput[] | null, opts: { syncOrigin?: boolean } = {}): Promise<Result<{ toNo: number }>> {
  const got = await intakeById(id);
  if (!got) return err("That TO no longer exists.", "not_found");
  const { intake } = got;
  if (!intakeEditable(intake.status)) return err(intakeLockedWhy(intake.toNo, intake.status, intake.orderNo), "rule_violation");
  if (lines && !lines.length) return err("A TO needs at least one line.");
  const unbilled = await thirdPartyBillingRefusal(header.billingId ?? intake.billingCustomerId);
  if (unbilled) return err(unbilled, "rule_violation");
  const lost = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(erpOrderIntakes)
      .set({
        ...(header.orderSource !== undefined ? { orderSource: header.orderSource } : {}),
        ...(header.orderDate !== undefined ? { orderDate: header.orderDate } : {}),
        ...(header.godownId !== undefined ? { godownId: header.godownId } : {}),
        ...(header.billingId !== undefined ? { billingCustomerId: header.billingId } : {}),
        ...(header.deliveryId !== undefined ? { deliveryCustomerId: header.deliveryId } : {}),
        ...(header.transporter !== undefined ? { transporter: header.transporter } : {}),
        ...(header.vehicleNo !== undefined ? { vehicleNo: header.vehicleNo } : {}),
        ...(header.dispatchOn !== undefined ? { dispatchOn: header.dispatchOn } : {}),
        ...(header.remark !== undefined ? { remark: header.remark } : {}),
        status: "open",
        backOfficeById: null,
        backOfficeAt: null,
        backOfficeNote: null,
        productionById: null,
        productionAt: null,
        productionNote: null,
        updatedAt: new Date(),
        updatedById: userId,
      })
      .where(and(eq(erpOrderIntakes.id, id), inArray(erpOrderIntakes.status, ["open", "correction"])))
      .returning({ id: erpOrderIntakes.id });
    /* Accounts decided it between the read above and this write. Nothing is written. */
    if (!row) return true;
    if (lines) {
      await tx.delete(erpOrderIntakeLines).where(eq(erpOrderIntakeLines.intakeId, id));
      await writeLines(tx, id, lines);
    }
    return false;
  });
  if (lost) return err(`TO-${intake.toNo} changed while you were editing it. Open it again.`, "conflict");
  /* A TeleCRM or handset TO: its `orders` row says what the TO now says. The
     handset's own edit has already rewritten that row in its transaction. */
  if (intake.originOrderId && opts.syncOrigin !== false) {
    const { syncOriginOrderFromIntake } = await import("./book");
    await syncOriginOrderFromIntake(id);
  }
  if (intake.status === "correction") await tellNewIntake(intake.toNo);
  return ok({ toNo: intake.toNo });
}

/** A TO cannot be billed to a third-party shop: it would raise a Mahek bill. */
async function thirdPartyBillingRefusal(billingId: string): Promise<string | null> {
  const [c] = await db.select({ name: customers.name, thirdParty: customers.thirdParty, status: customers.status }).from(customers).where(eq(customers.id, billingId));
  if (c && c.status === "dead") return `${c.name} ${DEAD_NO_NEW_ORDERS}`;
  return c && isThirdPartyShop(c) ? `${c.name} ${THIRD_PARTY_NOT_BILLED}` : null;
}

/**
 * ONE OF THE TWO CHECKS. Which one is the engine's to say (`nextCheck`); the
 * second makes the order number, in the same transaction, so a TO is never
 * left checked twice with no order behind it.
 */
export async function checkIntake(who: Checker, id: string, note: string | null): Promise<Result<{ check: CheckKind; orderNo: number | null; toNo: number }>> {
  const got = await intakeById(id);
  if (!got) return err("That TO no longer exists.", "not_found");
  const { intake, lines } = got;
  const next = nextCheck(intake, who);
  if (!next.ok) return err(`TO-${intake.toNo}: ${next.why}.`, "rule_violation");
  const unbilled = await thirdPartyBillingRefusal(intake.billingCustomerId);
  if (unbilled) return err(`TO-${intake.toNo}: ${unbilled}`, "rule_violation");
  if (!intake.godownId) return err(`TO-${intake.toNo} has no godown. Edit it and pick the godown that sends it.`, "rule_violation");
  const noRate = lines.filter((l) => l.ratePaise == null).length;
  if (noRate) return err(`TO-${intake.toNo} has ${noRate} line${noRate === 1 ? "" : "s"} with no rate. Edit it and add the rate: once it has its order number it cannot be changed.`, "rule_violation");
  const stamp = next.check === "production" ? { productionById: who.userId, productionAt: new Date(), productionNote: note } : { backOfficeById: who.userId, backOfficeAt: new Date(), backOfficeNote: note };
  const after = { ...intake, ...stamp };
  let orderNo: number | null = null;
  const conflict = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(erpOrderIntakes)
      .set({ ...stamp, updatedAt: new Date(), updatedById: who.userId })
      .where(and(eq(erpOrderIntakes.id, id), eq(erpOrderIntakes.status, "open"), next.check === "production" ? sql`${erpOrderIntakes.productionById} is null` : sql`${erpOrderIntakes.backOfficeById} is null`))
      .returning({ id: erpOrderIntakes.id });
    if (!row) return true;
    if (bothChecked(after)) orderNo = await makeOrder(tx, after, lines, who.userId);
    return false;
  });
  if (conflict) return err(`TO-${intake.toNo} changed while you were looking at it. Open it again.`, "conflict");
  if (orderNo != null) await afterOrderMade(orderNo, after);
  return ok({ check: next.check, orderNo, toNo: intake.toNo });
}

/**
 * THE ORDER NUMBER. The TO's lines become `erp_orders` lines — verified, since
 * that is what the two checks were, and waiting for Accounts and for the
 * Production Head's MRP clearance. A TO taken on a call or on the Salesman
 * App already has its `orders` row in the book; that row is adopted under the
 * order number, so the order is counted once.
 */
async function makeOrder(tx: Tx, intake: Intake, lines: IntakeLine[], userId: string, approvedByAccounts = false): Promise<number> {
  const no = await nextNumber(tx, "order");
  /* A Pending party (`partyStatus` in masters) is still marked, as the New order form always did —
     unless Accounts approved the TO, which IS the approval ("Approved By Admin" is no separate step). */
  const [party] = (await tx.execute(sql`select coalesce(p.pending_activation, false) as pending from customers c left join erp_customer_profiles p on p.customer_id = c.id where c.id = ${intake.billingCustomerId}`)) as unknown as { pending: boolean }[];
  const pending = !!party?.pending;
  const now = new Date();
  const by = intake.takenById ?? intake.createdById ?? userId;
  for (const l of lines)
    await tx.insert(erpOrders).values({
      id: `ODID-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`,
      orderNo: no,
      orderDate: intake.orderDate,
      godownId: intake.godownId!,
      billingCustomerId: intake.billingCustomerId,
      deliveryCustomerId: intake.deliveryCustomerId ?? intake.billingCustomerId,
      transporter: intake.transporter,
      vehicleNo: intake.vehicleNo,
      skuId: l.skuId,
      qtyCans: l.qtyCans,
      ratePaise: l.ratePaise,
      discountBp: l.discountBp,
      listRatePaise: l.listRatePaise,
      rateSetById: l.rateSetById,
      rateSetAt: l.rateSetAt,
      discountAuthorisedById: l.discountAuthorisedById,
      remark: l.remark,
      partyStatus: pending ? (approvedByAccounts ? "Approved By Admin" : "Pending") : null,
      dispatchOn: intake.dispatchOn,
      orderSource: intake.orderSource,
      orderCheck: "Verified",
      orderCheckedById: userId,
      orderCheckedAt: new Date(),
      intakeId: intake.id,
      accountsCheck: approvedByAccounts ? "Approved" : "Pending",
      ...(approvedByAccounts ? { accountsCheckedById: userId, accountsCheckedAt: now } : {}),
      productionCheck: "Pending",
      createdById: by,
      updatedById: userId,
    });
  await tx.insert(erpOrderReviews).values({ id: erpId("orv"), orderNo: no, kind: "order", result: "verified", note: approvedByAccounts ? `TO-${intake.toNo} approved by Accounts` : `TO-${intake.toNo} checked by the back office and the Production Head`, snapshot: { toNo: intake.toNo }, byId: userId });
  await tx.update(erpOrderIntakes).set({ status: "verified", orderNo: no, updatedAt: now, updatedById: userId }).where(eq(erpOrderIntakes.id, intake.id));
  if (intake.originOrderId)
    await tx
      .update(orders)
      .set({ externalRef: `ERP-${no}`, ...(approvedByAccounts ? { approvedById: userId, approvedAt: now } : {}), updatedAt: now })
      .where(eq(orders.id, intake.originOrderId));
  return no;
}

async function afterOrderMade(orderNo: number, intake: Intake) {
  const { syncBookOrders } = await import("./book");
  await syncBookOrders([orderNo]);
  if (intake.inboxId) {
    await db.execute(sql`update erp_order_inbox set status = 'Converted', order_no = ${orderNo}, decided_at = now() where id = ${intake.inboxId} and status = 'New'`).catch(() => undefined);
  }
  await tell("erp.to.order_made", "taker", [intake.takenById], `Order ${orderNo} made from TO-${intake.toNo}`, "Both checks are done. It is with Accounts for approval, and it can no longer be changed.", erpLink("orders", { f: "", fl: `Order ${orderNo}` }));
}

/** Sends a TO back to whoever took it, with the reason; both checks start again after their edit. */
export async function sendBackIntake(userId: string, id: string, note: string): Promise<Result<unknown>> {
  if (!note.trim()) return err("Say what needs correcting.", "validation");
  const got = await intakeById(id);
  if (!got) return err("That TO no longer exists.", "not_found");
  if (got.intake.status !== "open") return err(`TO-${got.intake.toNo} is not waiting for checks.`, "rule_violation");
  await db
    .update(erpOrderIntakes)
    .set({ status: "correction", correctionNote: note.trim(), correctionById: userId, correctionAt: new Date(), backOfficeById: null, backOfficeAt: null, productionById: null, productionAt: null, updatedAt: new Date(), updatedById: userId })
    .where(and(eq(erpOrderIntakes.id, id), eq(erpOrderIntakes.status, "open")));
  await tellTaker("orders.to.sent_back", got.intake, userId, `TO-${got.intake.toNo} sent back by Accounts`, `Correct it and send it again. ${note.trim()}`, "warn");
  return okVoid(`TO-${got.intake.toNo} sent back to whoever took it`);
}

/** Holds a TO at the hub (order verification). Releasing it asks both checks again. */
export async function holdIntake(userId: string, id: string, reason: string, note: string | null): Promise<Result<unknown>> {
  if (!reason.trim()) return err("Pick the reason.", "validation");
  const got = await intakeById(id);
  if (!got) return err("That TO no longer exists.", "not_found");
  if (!intakeEditable(got.intake.status)) return err(`TO-${got.intake.toNo} cannot be held now.`, "rule_violation");
  await db
    .update(erpOrderIntakes)
    .set({ status: "hold", holdReason: reason.trim(), holdNote: note?.trim() || null, heldById: userId, heldAt: new Date(), updatedAt: new Date(), updatedById: userId })
    .where(eq(erpOrderIntakes.id, id));
  await tellTaker("orders.to.on_hold", got.intake, userId, `TO-${got.intake.toNo} is on hold with Accounts`, `${reason}${note ? ` - ${note}` : ""}`, "warn");
  return okVoid(`TO-${got.intake.toNo} is on hold`);
}

export async function releaseIntake(userId: string, id: string, note: string | null): Promise<Result<unknown>> {
  const got = await intakeById(id);
  if (!got) return err("That TO no longer exists.", "not_found");
  if (got.intake.status !== "hold") return err(`TO-${got.intake.toNo} is not on hold.`, "rule_violation");
  await db
    .update(erpOrderIntakes)
    .set({
      status: "open",
      holdNote: [got.intake.holdNote, note?.trim() ? `Released: ${note.trim()}` : "Released"].filter(Boolean).join(" · "),
      backOfficeById: null,
      backOfficeAt: null,
      productionById: null,
      productionAt: null,
      updatedAt: new Date(),
      updatedById: userId,
    })
    .where(and(eq(erpOrderIntakes.id, id), eq(erpOrderIntakes.status, "hold")));
  await tellNewIntake(got.intake.toNo);
  return okVoid(`TO-${got.intake.toNo} released · back in Accounts > Order approvals`);
}

/** Cancels a TO. One taken on a call or the Salesman App takes its `orders` row with it. */
export async function cancelIntake(userId: string, id: string, reason: string): Promise<Result<unknown>> {
  if (!reason.trim()) return err("Say why it is cancelled.", "validation");
  const got = await intakeById(id);
  if (!got) return err("That TO no longer exists.", "not_found");
  if (got.intake.status === "verified") return err(`TO-${got.intake.toNo} has its order number ${got.intake.orderNo}; cancel the order instead.`, "rule_violation");
  if (got.intake.status === "cancelled") return err(`TO-${got.intake.toNo} is already cancelled.`, "rule_violation");
  await db.transaction(async (tx) => {
    await tx.update(erpOrderIntakes).set({ status: "cancelled", cancelReason: reason.trim(), cancelledById: userId, cancelledAt: new Date(), updatedAt: new Date(), updatedById: userId }).where(eq(erpOrderIntakes.id, id));
    if (got.intake.originOrderId) await tx.update(orders).set({ status: "cancelled", cancelledAt: new Date(), declineReason: reason.trim(), updatedAt: new Date() }).where(eq(orders.id, got.intake.originOrderId));
  });
  if (got.intake.originOrderId) {
    const { recomputeBuyingCycle } = await import("@/lib/recompute");
    await recomputeBuyingCycle(got.intake.billingCustomerId).catch(() => undefined);
  }
  await tell("erp.to.cancelled", "taker", [got.intake.takenById], `TO-${got.intake.toNo} cancelled`, reason.trim(), erpLink("orderHub"), "warn", userId);
  return okVoid(`TO-${got.intake.toNo} cancelled`);
}

/* ======================================================= Accounts decide */

/** Where the person who took a TO goes to act on it: TeleCRM, the handset, or the ERP. */
function takerLinks(intake: Pick<Intake, "origin">): { href: string; mbosHref: string | null } {
  if (intake.origin === "mbos") return { href: "/crm/my-orders", mbosHref: "/orders" };
  if (intake.origin === "crm") return { href: "/crm/my-orders", mbosHref: null };
  return { href: erpLink("orderHub"), mbosHref: null };
}

type TakerEvent = "orders.to.sent_back" | "orders.to.on_hold" | "orders.to.approved" | "orders.to.declined";

async function tellTaker(key: TakerEvent, intake: Intake, byUserId: string, title: string, body: string, kind: "info" | "warn" = "info") {
  const { href, mbosHref } = takerLinks(intake);
  const taker = intake.takenById && intake.takenById !== byUserId ? intake.takenById : null;
  await notifyEvent(key, { message: { title, body, href, mbosHref, kind }, to: { taker }, actorId: byUserId }).catch(() => undefined);
}

/** A line as Accounts may leave it: product, cans, rate, discount. Parties and godown are not theirs to change. */
export type ApprovalLine = { skuId: string; qtyCans: number; ratePaise: number | null; discountBp: number | null };

/** Why a set of lines cannot be approved, or null. */
export function approvalLinesRefusal(lines: ApprovalLine[], opts: { rateRequired?: boolean } = {}): { index: number; field: "skuId" | "qtyCans" | "ratePaise" | "discountBp"; message: string } | { index: -1; field: "lines"; message: string } | null {
  if (!lines.length) return { index: -1, field: "lines", message: "An order needs at least one line." };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.skuId) return { index: i, field: "skuId", message: "Pick the product" };
    if (!Number.isInteger(l.qtyCans) || l.qtyCans <= 0) return { index: i, field: "qtyCans", message: "Cans must be a whole number above 0" };
    /* Saving an edit may leave a rate for later; approving may not. */
    if (l.ratePaise == null) {
      if (opts.rateRequired === false) continue;
      return { index: i, field: "ratePaise", message: "No rate - add it to approve" };
    }
    if (!Number.isFinite(l.ratePaise) || l.ratePaise < 0) return { index: i, field: "ratePaise", message: "The rate cannot be below 0" };
    if (l.discountBp != null && (l.discountBp < 0 || l.discountBp > 10000)) return { index: i, field: "discountBp", message: "Discount must be between 0 and 100" };
  }
  return null;
}

/**
 * Accounts' lines as TO lines, keeping who set a rate or a discount that did
 * not move and naming Accounts on the ones that did.
 */
function accountsIntakeLines(userId: string, was: IntakeLine[], edited: ApprovalLine[]): IntakeLineInput[] {
  return edited.map((l, i) => {
    /* The line it was, to keep who set a rate that did not move. */
    const before = (was[i]?.skuId === l.skuId ? was[i] : was.find((x) => x.skuId === l.skuId)) ?? null;
    const rateMoved = !before || before.ratePaise !== l.ratePaise;
    const discMoved = !before || (before.discountBp ?? null) !== (l.discountBp ?? null);
    return {
      skuId: l.skuId,
      qtyCans: l.qtyCans,
      ratePaise: l.ratePaise,
      discountBp: l.discountBp,
      listRatePaise: before?.listRatePaise ?? null,
      rateSetById: rateMoved ? userId : (before?.rateSetById ?? null),
      rateSetAt: rateMoved ? new Date() : (before?.rateSetAt ?? null),
      discountAuthorisedById: discMoved && l.discountBp ? userId : (before?.discountAuthorisedById ?? null),
      remark: before?.remark ?? null,
    };
  });
}

/**
 * ACCOUNTS SAVE A TO'S LINES WITHOUT DECIDING IT — a rate filled in, cans
 * corrected — while it waits for them. Lines only: the parties and the godown
 * are the taker's, so a wrong one is sent back. A line may still lack a rate;
 * approving is what insists on one.
 */
export async function saveIntakeLinesByAccounts(userId: string, id: string, edited: ApprovalLine[]): Promise<Result<{ toNo: number }>> {
  const got = await intakeById(id);
  if (!got) return err("That TO no longer exists.", "not_found");
  if (got.intake.status !== "open") return err(got.intake.status === "verified" ? `TO-${got.intake.toNo} is already approved as order ${got.intake.orderNo}.` : `TO-${got.intake.toNo} is not waiting for Accounts.`, "conflict");
  const refusal = approvalLinesRefusal(edited, { rateRequired: false });
  if (refusal) return refusal.index < 0 ? err(refusal.message, "validation") : fieldErr(`l${refusal.index}.${refusal.field}`, refusal.message);
  return editIntake(userId, id, {}, accountsIntakeLines(userId, got.lines, edited));
}

/**
 * ACCOUNTS APPROVE A TO, and that makes the order number (Option A). The lines
 * may be changed while reviewing — product, cans, rate, discount, a line added
 * or taken off — for THIS order only; the parties and the godown are not
 * Accounts' to change (they send it back instead). Every line must carry a
 * rate. The order is born approved: the Production Head's MRP check is next.
 */
export async function approveIntake(userId: string, id: string, edited: ApprovalLine[] | null): Promise<Result<{ orderNo: number; toNo: number }>> {
  const got = await intakeById(id);
  if (!got) return err("That TO no longer exists.", "not_found");
  const { intake } = got;
  if (intake.status !== "open") return err(intake.status === "verified" ? `TO-${intake.toNo} is already approved as order ${intake.orderNo}.` : `TO-${intake.toNo} is not waiting for Accounts.`, "conflict");
  if (!intake.godownId) return err(`TO-${intake.toNo} has no godown. Send it back so the godown is picked.`, "rule_violation");
  const unbilled = await thirdPartyBillingRefusal(intake.billingCustomerId);
  if (unbilled) return err(`TO-${intake.toNo}: ${unbilled}`, "rule_violation");
  const lines: IntakeLine[] = edited
    ? accountsIntakeLines(userId, got.lines, edited).map((l, i) => ({
        id: erpId("toln"),
        intakeId: id,
        position: i,
        ...l,
        listRatePaise: l.listRatePaise ?? null,
        rateSetById: l.rateSetById ?? null,
        rateSetAt: l.rateSetAt ?? null,
        discountAuthorisedById: l.discountAuthorisedById ?? null,
        remark: l.remark ?? null,
      }))
    : got.lines;
  const refusal = approvalLinesRefusal(lines.map((l) => ({ skuId: l.skuId, qtyCans: l.qtyCans, ratePaise: l.ratePaise == null ? null : Number(l.ratePaise), discountBp: l.discountBp })));
  if (refusal) return refusal.index < 0 ? err(refusal.message, "validation") : fieldErr(`l${refusal.index}.${refusal.field}`, refusal.message);
  const after: Intake = { ...intake, backOfficeById: userId, backOfficeAt: new Date() };
  let orderNo = 0;
  const conflict = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(erpOrderIntakes)
      .set({ backOfficeById: userId, backOfficeAt: new Date(), backOfficeNote: "Approved by Accounts", updatedAt: new Date(), updatedById: userId })
      .where(and(eq(erpOrderIntakes.id, id), eq(erpOrderIntakes.status, "open")))
      .returning({ id: erpOrderIntakes.id });
    if (!row) return true;
    if (edited) {
      await tx.delete(erpOrderIntakeLines).where(eq(erpOrderIntakeLines.intakeId, id));
      for (const l of lines) await tx.insert(erpOrderIntakeLines).values(l);
    }
    orderNo = await makeOrder(tx, after, lines, userId, true);
    return false;
  });
  if (conflict) return err(`TO-${intake.toNo} changed while you were looking at it. Open it again.`, "conflict");
  /* The book row (a TeleCRM or handset order is adopted under the order number) is rewritten from the approved lines. */
  const { syncBookOrders } = await import("./book");
  await syncBookOrders([orderNo]);
  await (await import("./order-tracking")).syncOrderTracking([orderNo], { userId }).catch(() => undefined);
  if (intake.inboxId) {
    await db.execute(sql`update erp_order_inbox set status = 'Converted', order_no = ${orderNo}, decided_at = now() where id = ${intake.inboxId} and status = 'New'`).catch(() => undefined);
  }
  if (intake.originOrderId) {
    const { recomputeBuyingCycle } = await import("@/lib/recompute");
    await recomputeBuyingCycle(intake.billingCustomerId).catch(() => undefined);
  }
  const [party] = await db.execute(sql`select name from customers where id = ${intake.billingCustomerId}`) as unknown as { name: string }[];
  await tellTaker("orders.to.approved", intake, userId, `Order ${orderNo} approved · was TO-${intake.toNo}`, `${party?.name ?? "The customer"}: Accounts approved it. It is with the Production Head for the MRP check.`);
  await tell("erp.order.mrp_check", "checkers", await holdersOf("productionCheck"), `New order for the MRP check · Order ${orderNo}`, `${party?.name ?? "A customer"} · approved by Accounts.`, erpLink("mrpCheck"));
  return ok({ orderNo, toNo: intake.toNo }, `Order ${orderNo} approved · it is with the Production Head for the MRP check`);
}

/**
 * ACCOUNTS DECLINE A TO: no order number is made. The reason goes to whoever
 * took it (they ring the customer) and onto the customer's timeline; a TO taken
 * on a call or the handset declines its `orders` row with it, so the customer
 * returns to the Call Log on their own cycle.
 */
export async function declineIntake(userId: string, id: string, reason: string): Promise<Result<unknown>> {
  if (!reason.trim()) return fieldErr("reason", "Say why it is declined");
  const got = await intakeById(id);
  if (!got) return err("That TO no longer exists.", "not_found");
  const { intake } = got;
  if (!["open", "correction", "hold"].includes(intake.status)) return err(`TO-${intake.toNo} is not waiting for Accounts.`, "conflict");
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(erpOrderIntakes)
      .set({ status: "declined", declineReason: reason.trim(), declinedById: userId, declinedAt: now, updatedAt: now, updatedById: userId })
      .where(eq(erpOrderIntakes.id, id));
    if (intake.originOrderId)
      await tx.update(orders).set({ status: "declined", approvedById: userId, approvedAt: now, declineReason: reason.trim(), updatedAt: now }).where(eq(orders.id, intake.originOrderId));
    const { writeTimelineEvent, CRM_EVENT } = await import("@/lib/timeline");
    await writeTimelineEvent(tx, {
      customerId: intake.billingCustomerId,
      eventType: CRM_EVENT.order,
      sourceApp: "crm",
      sourceRecordId: `${intake.id}:declined`,
      occurredAt: now,
      actorUserId: userId,
      summary: `TO-${intake.toNo} declined by Accounts: ${reason.trim()}`,
    });
  });
  if (intake.originOrderId) {
    const { recomputeBuyingCycle } = await import("@/lib/recompute");
    await recomputeBuyingCycle(intake.billingCustomerId).catch(() => undefined);
  }
  await tellTaker("orders.to.declined", intake, userId, `TO-${intake.toNo} declined by Accounts`, `You will need to ring the customer back. Reason given: ${reason.trim()}`, "warn");
  return okVoid(`TO-${intake.toNo} declined`);
}

/** The names of the people on a set of TOs, for the screens. */
export async function peopleNames(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, want));
  return new Map(rows.map((r) => [r.id, r.name]));
}

export { CHECK_LABEL };

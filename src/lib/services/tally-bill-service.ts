import "server-only";
import { randomUUID } from "node:crypto";
import { and, arrayOverlaps, eq, ilike, inArray, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { erpOrders, tallyBillWrites, tallyItemLinks, tallyLedgers, tallyPartyLinks, tallyStockItems, tallySyncRuns } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { err, ok, type Result } from "@/lib/result";
import { ask, lastGoodTallyRun, parseHosts, TallyUnreachable } from "@/lib/services/tally-sync-service";
import { tallyReach, UNFINISHED_SEND, type OpenSend, type TallyReach } from "@/lib/tally/manual-bill";
import { billPrefix, buildSalesVoucher, nextBillNumber, parseImportResult, placeOfSupply, type VoucherLineInput } from "@/lib/tally/sales-voucher";
import { COMPANIES_REQUEST, otherCompanyNames, parseCompanies, parseVouchers, pickCompany, vouchersRequest } from "@/lib/tally/xml";
import { cancelledInvoiceNumbers } from "@/lib/services/cancelled-invoices";

/* ---------------------------------------------------------------------------
 * CREATING THE BILL IN TALLY (docs/agents/tally.md). Confirm on Accounts →
 * Bills to make in Tally sends one Sales voucher to Tally and only then
 * records the bill here with the number Tally took. The order of the two is
 * the point: a bill here without a voucher in Tally is exactly what this
 * exists to end (MMI/26-27/2198, 5 December 2026).
 *
 * What it will not do: create a stock item or a party ledger (an unlinked one
 * is refused, and Accounts link it once); bill when no Tally PC answers; send
 * a second voucher for a request whose first send has an unknown end — the
 * next Confirm finds that one in Tally and records it instead.
 * ------------------------------------------------------------------------- */

export type TallyBillLine = {
  productId: string;
  productName: string;
  qty: number;
  grossPaise: number;
  discountBp: number;
  discountPaise: number;
  transportPaise: number;
  gstBp: number;
};

export type TallyBillCustomer = { id: string; name: string; gstin: string | null; state: string | null };

export type TallyLinks = {
  company: string | null;
  party: { ledger: string | null; suggestions: string[] };
  items: Array<{ productId: string; productName: string; item: string | null; unit: string | null; problem: string | null; suggestions: string[] }>;
};

const squash = (s: string) => s.toUpperCase().replace(/\s+/g, " ").replace(/\s*([()/-])\s*/g, "$1").trim();
const partyKey = (s: string) => s.toUpperCase().replace(/^M\/S\.?\s*/, "").replace(/[^A-Z0-9]/g, "");

/** The company Tally was last read as — where the linked names are looked up. */
async function knownCompany(): Promise<string | null> {
  const config = await getConfig();
  return config["tally.company"].trim() || (await lastGoodTallyRun())?.company || null;
}

/**
 * WHICH TALLY NAMES THIS BILL WOULD CARRY, and what is missing. A link already
 * made is used; a product whose name is exactly one Tally item's, or a party
 * with exactly one ledger carrying its GSTIN, is linked on the spot (nobody
 * had a choice to make); anything else comes back with suggestions for a
 * person to pick. Read off the last Tally read — nothing here asks Tally.
 */
export async function tallyLinksFor(customer: TallyBillCustomer, products: Array<{ id: string; name: string }>): Promise<TallyLinks> {
  const company = await knownCompany();
  const uniq = [...new Map(products.map((p) => [p.id, p])).values()];
  if (!company) {
    return { company: null, party: { ledger: null, suggestions: [] }, items: uniq.map((p) => ({ productId: p.id, productName: p.name, item: null, unit: null, problem: "Tally has never been read", suggestions: [] })) };
  }
  const items = await db
    .select({ name: tallyStockItems.name, unit: tallyStockItems.baseUnit })
    .from(tallyStockItems)
    .where(and(eq(tallyStockItems.company, company), isNull(tallyStockItems.removedAt)));
  const itemByName = new Map(items.map((i) => [i.name, i]));
  const itemBySquash = new Map<string, typeof items>();
  for (const i of items) itemBySquash.set(squash(i.name), [...(itemBySquash.get(squash(i.name)) ?? []), i]);

  const links = uniq.length ? await db.select().from(tallyItemLinks).where(inArray(tallyItemLinks.productId, uniq.map((p) => p.id))) : [];
  const linked = new Map(links.map((l) => [l.productId, l.itemName]));

  const out: TallyLinks["items"] = [];
  for (const p of uniq) {
    let name = linked.get(p.id) ?? null;
    if (!name) {
      const exact = itemBySquash.get(squash(p.name)) ?? [];
      if (exact.length === 1) {
        name = exact[0].name;
        await db.insert(tallyItemLinks).values({ productId: p.id, itemName: name }).onConflictDoNothing();
      }
    }
    const it = name ? itemByName.get(name) : undefined;
    const problem = !name
      ? "not linked to a Tally stock item"
      : !it
        ? `"${name}" is no longer a stock item in Tally`
        : !/^cans?$/i.test(it.unit ?? "")
          ? `"${name}" is counted in ${it.unit ?? "no unit"} in Tally, not in cans`
          : null;
    out.push({ productId: p.id, productName: p.name, item: name, unit: it?.unit ?? null, problem, suggestions: problem ? suggest(p.name, items.filter((i) => /^cans?$/i.test(i.unit ?? "")).map((i) => i.name)) : [] });
  }

  const [pl] = await db.select().from(tallyPartyLinks).where(eq(tallyPartyLinks.customerId, customer.id));
  const debtors = await db
    .select({ name: tallyLedgers.name, gstin: tallyLedgers.gstin })
    .from(tallyLedgers)
    .where(and(eq(tallyLedgers.company, company), isNull(tallyLedgers.removedAt), eq(tallyLedgers.primaryGroup, "Sundry Debtors")));
  let ledger: string | null = pl?.ledgerName ?? null;
  if (ledger && !debtors.some((d) => d.name === ledger)) ledger = null;
  if (!ledger && customer.gstin) {
    const g = customer.gstin.trim().toUpperCase();
    const byGst = debtors.filter((d) => d.gstin?.trim().toUpperCase() === g);
    if (byGst.length === 1) {
      ledger = byGst[0].name;
      await db
        .insert(tallyPartyLinks)
        .values({ customerId: customer.id, ledgerName: ledger })
        .onConflictDoUpdate({ target: tallyPartyLinks.customerId, set: { ledgerName: ledger, linkedById: null, linkedAt: new Date() } });
    }
  }
  return { company, party: { ledger, suggestions: ledger ? [] : suggest(customer.name, debtors.map((d) => d.name)) }, items: out };
}

/** Up to eight names that share the most words with `name` — a starting point, never a choice made for anybody. */
function suggest(name: string, pool: string[]): string[] {
  const words = new Set(squash(name).split(/[^A-Z0-9.]+/).filter((w) => w.length > 1));
  const key = partyKey(name);
  return pool
    .map((n) => {
      const ws = squash(n).split(/[^A-Z0-9.]+/);
      let score = ws.filter((w) => words.has(w)).length;
      if (partyKey(n) === key) score += 100;
      return { n, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.n.localeCompare(b.n))
    .slice(0, 8)
    .map((x) => x.n);
}

/** Link a product to a Tally stock item — refused unless Tally has it, counted in cans. */
export async function linkTallyItem(userId: string, productId: string, itemName: string): Promise<Result<undefined>> {
  const company = await knownCompany();
  if (!company) return err("Tally has never been read, so there are no stock items to link to.", "rule_violation");
  const [it] = await db
    .select({ name: tallyStockItems.name, unit: tallyStockItems.baseUnit })
    .from(tallyStockItems)
    .where(and(eq(tallyStockItems.company, company), eq(tallyStockItems.name, itemName), isNull(tallyStockItems.removedAt)));
  if (!it) return err(`"${itemName}" is not a stock item in ${company}.`, "not_found");
  if (!/^cans?$/i.test(it.unit ?? "")) return err(`"${itemName}" is counted in ${it.unit ?? "no unit"} in Tally; a bill line here is in cans.`, "rule_violation");
  await db
    .insert(tallyItemLinks)
    .values({ productId, itemName, linkedById: userId })
    .onConflictDoUpdate({ target: tallyItemLinks.productId, set: { itemName, linkedById: userId, linkedAt: new Date() } });
  return ok(undefined, `Linked to ${itemName}`);
}

/** Link a customer to a Tally party ledger — refused unless it is one of Tally's debtors. */
export async function linkTallyParty(userId: string, customerId: string, ledgerName: string): Promise<Result<undefined>> {
  const company = await knownCompany();
  if (!company) return err("Tally has never been read, so there are no ledgers to link to.", "rule_violation");
  const [l] = await db
    .select({ name: tallyLedgers.name })
    .from(tallyLedgers)
    .where(and(eq(tallyLedgers.company, company), eq(tallyLedgers.name, ledgerName), eq(tallyLedgers.primaryGroup, "Sundry Debtors"), isNull(tallyLedgers.removedAt)));
  if (!l) return err(`"${ledgerName}" is not a debtor ledger in ${company}.`, "not_found");
  await db
    .insert(tallyPartyLinks)
    .values({ customerId, ledgerName, linkedById: userId })
    .onConflictDoUpdate({ target: tallyPartyLinks.customerId, set: { ledgerName, linkedById: userId, linkedAt: new Date() } });
  return ok(undefined, `Linked to ${ledgerName}`);
}

export type TallyBillMade = { writeId: string; number: string; date: string; totalPaise: number };

export type TallyBillAsk = {
  userId: string;
  requestIds: string[];
  orderNos: number[];
  customer: TallyBillCustomer;
  lines: TallyBillLine[];
  dispatch: { shippedBy: string | null; destination: string | null; terms: string[] };
  /** YYYY-MM-DD, India. */
  date: string;
};

/**
 * Send the voucher. Ok means Tally said CREATED and the write is on record as
 * `created`; the caller records the bill and then calls `tallyBillRecorded`
 * or `tallyBillUnrecorded`. One at a time across the whole app (an advisory
 * lock), because the number is "one past the highest" and two at once would
 * both pick it.
 */
export async function createBillInTally(a: TallyBillAsk): Promise<Result<TallyBillMade>> {
  const config = await getConfig();
  /* `app_settings.value` is jsonb: a text setting typed as 27 is stored, and read back, as the NUMBER 27. */
  const t = (k: "tally.billNumberFormat" | "tally.billVoucherType" | "tally.salesLedger" | "tally.cgstLedger" | "tally.sgstLedger" | "tally.igstLedger" | "tally.roundOffLedger" | "tally.freightLedger" | "tally.godown" | "tally.batch" | "tally.companyStateCode") =>
    String(config[k] ?? "").trim();
  const hosts = parseHosts(config["tally.hosts"]);
  if (!hosts.length) return err("No Tally PCs are set (Settings → Accounts → Tally), so the bill cannot be created.", "rule_violation");

  const links = await tallyLinksFor(a.customer, a.lines.map((l) => ({ id: l.productId, name: l.productName })));
  const missing = [...(links.party.ledger ? [] : [`${a.customer.name} is not linked to a Tally party ledger`]), ...links.items.filter((i) => i.problem).map((i) => `${i.productName}: ${i.problem}`)];
  if (missing.length) return err(`Not created in Tally: ${missing.join("; ")}. Link ${missing.length === 1 ? "it" : "them"} and confirm again.`, "rule_violation");
  const place = placeOfSupply({ gstin: a.customer.gstin, state: a.customer.state }, t("tally.companyStateCode"));
  if ("error" in place) return err(`Not created in Tally: ${place.error}.`, "rule_violation");
  const itemOf = new Map(links.items.map((i) => [i.productId, i]));
  const vlines: VoucherLineInput[] = a.lines.map((l) => ({
    stockItem: itemOf.get(l.productId)!.item!,
    unit: itemOf.get(l.productId)!.unit!,
    qty: l.qty,
    grossPaise: l.grossPaise,
    discountBp: l.discountBp,
    discountPaise: l.discountPaise,
    transportPaise: l.transportPaise,
    gstBp: l.gstBp,
  }));

  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('tally-bill-create'))`);

    const timeoutMs = config["tally.timeoutSeconds"] * 1000;
    const read = await readTallyNumbers(hosts, config["tally.company"], config["tally.otherCompanies"], timeoutMs);
    if ("why" in read) return err(`Tally could not be reached, so nothing was billed (${read.why}). Try again when a Tally PC is on, or make it in Tally by hand.`, "conflict");
    const { host, company, taken } = read;

    const settled = await settleAgainst(a.requestIds, company, taken);
    if (settled) return settled;

    const prefix = billPrefix(t("tally.billNumberFormat"), a.date);
    const ours = await tx.select({ n: erpOrders.tallyBillNo }).from(erpOrders).where(ilike(erpOrders.tallyBillNo, `${prefix.replace(/[%_]/g, "\\$&")}%`));
    const sent = await tx.select({ n: tallyBillWrites.voucherNumber }).from(tallyBillWrites).where(and(eq(tallyBillWrites.company, company), ne(tallyBillWrites.status, "failed")));
    const number = nextBillNumber(prefix, [...taken, ...ours.map((r) => r.n), ...sent.map((r) => r.n), ...(await cancelledInvoiceNumbers())]);

    const voucher = buildSalesVoucher({
      company,
      voucherType: t("tally.billVoucherType"),
      number,
      date: a.date,
      party: { ledger: links.party.ledger!, gstin: a.customer.gstin?.trim().toUpperCase() || null, state: place.state, interstate: place.interstate },
      lines: vlines,
      ledgers: {
        sales: t("tally.salesLedger"),
        cgst: t("tally.cgstLedger"),
        sgst: t("tally.sgstLedger"),
        igst: t("tally.igstLedger"),
        roundOff: t("tally.roundOffLedger"),
        freight: t("tally.freightLedger"),
      },
      godown: t("tally.godown"),
      batch: t("tally.batch"),
      dispatch: a.dispatch,
      narration: `MahekOne order${a.orderNos.length === 1 ? "" : "s"} ${a.orderNos.join(", ")}`,
    });
    if ("error" in voucher) return err(`Not created in Tally: ${voucher.error}.`, "rule_violation");

    /* On record BEFORE it is sent, outside this transaction, so a send that never comes back is still known. */
    const writeId = `tbw_${randomUUID().slice(0, 12)}`;
    await db.insert(tallyBillWrites).values({
      id: writeId,
      requestIds: a.requestIds,
      orderNos: a.orderNos,
      company,
      host,
      voucherNumber: number,
      voucherDate: a.date,
      totalPaise: voucher.totalPaise,
      status: "sending",
      request: voucher.xml,
      createdById: a.userId,
    });
    const finish = (v: Partial<typeof tallyBillWrites.$inferInsert>) => db.update(tallyBillWrites).set({ finishedAt: new Date(), ...v }).where(eq(tallyBillWrites.id, writeId));

    let answer: string;
    try {
      answer = await ask(host, voucher.xml, timeoutMs);
    } catch (e) {
      if (e instanceof TallyUnreachable) {
        await finish({ status: "unknown", error: e.message });
        return err(`Tally did not answer while making ${number} (${e.message}), so it may or may not have made it. Nothing was recorded here. Confirm again when Tally answers: MahekOne looks for ${number} in Tally first and records it if it is there, rather than making a second.`, "conflict");
      }
      const message = e instanceof Error ? e.message : String(e);
      await finish({ status: "failed", error: message });
      return err(`Tally refused the bill, so nothing was made: ${message}`, "rule_violation");
    }
    const res = parseImportResult(answer);
    if (res.created !== 1) {
      await finish({ status: "failed", response: answer.slice(0, 20000), error: res.message ?? `Tally made ${res.created} vouchers and reported ${res.errors} errors` });
      return err(`Tally refused the bill, so nothing was made: ${res.message ?? `it reported ${res.errors} error${res.errors === 1 ? "" : "s"}`}.`, "rule_violation");
    }
    await finish({ status: "created", response: answer.slice(0, 20000) });
    return ok({ writeId, number, date: a.date, totalPaise: voucher.totalPaise });
  });
}

/** The bill is recorded here too: the write's story is complete. */
export async function tallyBillRecorded(writeId: string) {
  await db.update(tallyBillWrites).set({ status: "recorded", finishedAt: new Date() }).where(eq(tallyBillWrites.id, writeId));
}

/** Made in Tally, refused here — the row a person has to act on, and says why. */
export async function tallyBillUnrecorded(writeId: string, why: string) {
  await db.update(tallyBillWrites).set({ status: "unrecorded", error: why, finishedAt: new Date() }).where(eq(tallyBillWrites.id, writeId));
}

/** Sends with an unfinished story, newest first — for Accounts → Tally. */
export async function tallyBillsNeedingAttention() {
  return db
    .select({ id: tallyBillWrites.id, number: tallyBillWrites.voucherNumber, date: tallyBillWrites.voucherDate, status: tallyBillWrites.status, orderNos: tallyBillWrites.orderNos, error: tallyBillWrites.error, at: tallyBillWrites.createdAt })
    .from(tallyBillWrites)
    .where(inArray(tallyBillWrites.status, ["sending", "unknown", "unrecorded"]))
    .orderBy(sql`${tallyBillWrites.createdAt} desc`);
}

/**
 * Tally's live voucher numbers, from the first PC that answers with the
 * company open — what the next number and every unfinished send are judged
 * against. `why` when none answered.
 */
export async function readTallyNumbers(hosts: string[], wanted: string, others: string, timeoutMs: number): Promise<{ host: string; company: string; taken: Array<string | null> } | { why: string }> {
  const why: string[] = [];
  for (const h of hosts) {
    try {
      const c = pickCompany(parseCompanies(await ask(h, COMPANIES_REQUEST, timeoutMs)), wanted, otherCompanyNames(others));
      if (!c) {
        why.push(`${h}: the company is not open in Tally`);
        continue;
      }
      const taken = parseVouchers(await ask(h, vouchersRequest(c.name), timeoutMs)).map((v) => v.number);
      return { host: h, company: c.name, taken };
    } catch (e) {
      why.push(`${h}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { why: why.join(" · ") || "no Tally PCs are set" };
}

/*
 * A SEND FOR THIS BILL ALREADY ON RECORD, unfinished — Tally never answered,
 * or made it and the bill here was refused. Tally's own list, just read,
 * settles it: the voucher is there → that one is the bill (never a second);
 * it is not → the send made nothing, and its number is free. Null when no
 * send for these requests was found in Tally.
 */
async function settleAgainst(requestIds: string[], company: string, taken: Array<string | null>): Promise<Result<TallyBillMade> | null> {
  const open = await db
    .select()
    .from(tallyBillWrites)
    .where(and(arrayOverlaps(tallyBillWrites.requestIds, requestIds), inArray(tallyBillWrites.status, [...UNFINISHED_SEND])));
  const inTally = new Set(taken.filter((n): n is string => !!n).map((n) => n.toUpperCase().replace(/\s+/g, "")));
  for (const w of open) {
    if (inTally.has(w.voucherNumber.toUpperCase().replace(/\s+/g, ""))) {
      if (w.company !== company) return err(`Voucher ${w.voucherNumber} was sent to ${w.company}, which is not the company open in Tally now. Open it and confirm again.`, "conflict");
      await db.update(tallyBillWrites).set({ status: "created", finishedAt: new Date() }).where(eq(tallyBillWrites.id, w.id));
      return ok({ writeId: w.id, number: w.voucherNumber, date: w.voucherDate, totalPaise: w.totalPaise });
    }
    await db.update(tallyBillWrites).set({ status: "failed", error: `${w.error ? `${w.error} · ` : ""}not in Tally when looked again`, finishedAt: new Date() }).where(eq(tallyBillWrites.id, w.id));
  }
  return null;
}

/**
 * CHECK TALLY: settle an unfinished send for these requests and nothing else —
 * never makes a voucher. `found` is the voucher to record; null means the send
 * made nothing and the bill is free for either tab again.
 */
export async function checkOpenSend(requestIds: string[]): Promise<Result<{ found: TallyBillMade | null }>> {
  const config = await getConfig();
  const hosts = parseHosts(config["tally.hosts"]);
  if (!hosts.length) return err("No Tally PCs are set (Settings → Accounts → Tally).", "rule_violation");
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('tally-bill-create'))`);
    const read = await readTallyNumbers(hosts, config["tally.company"], config["tally.otherCompanies"], config["tally.timeoutSeconds"] * 1000);
    if ("why" in read) return err(`Tally still can't be reached (${read.why}). Look on the office PC and say whether the bill is there.`, "conflict");
    const settled = await settleAgainst(requestIds, read.company, read.taken);
    if (settled && !settled.ok) return settled;
    return ok({ found: settled?.ok ? settled.data : null });
  });
}

/**
 * A PERSON'S ANSWER when Tally can't be asked: they looked on the office PC.
 * `in` makes the send `created` (the caller records the bill under its
 * number); `out` makes it `failed`, so its number is free. Either way the
 * answer is written on the send with who gave it. If they were wrong, the
 * comparison on Accounts → Tally shows the voucher with no bill here.
 */
export async function answerOpenSend(requestIds: string[], verdict: "in" | "out", who: string): Promise<Result<{ send: TallyBillMade | null }>> {
  const [w] = await db
    .select()
    .from(tallyBillWrites)
    .where(and(arrayOverlaps(tallyBillWrites.requestIds, requestIds), inArray(tallyBillWrites.status, ["sending", "unknown"])))
    .limit(1);
  if (!w) return err("There is no unanswered send for this bill any more. Reload and look again.", "conflict");
  const said = `${who} looked in Tally: ${verdict === "in" ? "it IS there" : "it is NOT there"}`;
  await db
    .update(tallyBillWrites)
    .set({ status: verdict === "in" ? "created" : "failed", error: `${w.error ? `${w.error} · ` : ""}${said}`, finishedAt: new Date() })
    .where(eq(tallyBillWrites.id, w.id));
  return ok({ send: verdict === "in" ? { writeId: w.id, number: w.voucherNumber, date: w.voucherDate, totalPaise: w.totalPaise } : null });
}

/** Every send not yet finished — what a typed number is checked against, and what locks a bill. */
export async function unfinishedSends(): Promise<OpenSend[]> {
  const rows = await db
    .select({ number: tallyBillWrites.voucherNumber, status: tallyBillWrites.status, requestIds: tallyBillWrites.requestIds, orderNos: tallyBillWrites.orderNos, at: tallyBillWrites.createdAt })
    .from(tallyBillWrites)
    .where(inArray(tallyBillWrites.status, [...UNFINISHED_SEND]));
  return rows;
}

/** How reachable Tally looked on its newest read — the chip on Bills to make in Tally and its dialog. */
export async function tallyReachNow(nowMs: number): Promise<TallyReach> {
  const config = await getConfig();
  const [last] = await db
    .select({ startedAt: tallySyncRuns.startedAt, ok: tallySyncRuns.ok, offline: tallySyncRuns.offline, error: tallySyncRuns.error })
    .from(tallySyncRuns)
    .orderBy(sql`${tallySyncRuns.startedAt} desc`)
    .limit(1);
  return tallyReach(last ?? null, nowMs, config["tally.onlineWithinMinutes"]);
}

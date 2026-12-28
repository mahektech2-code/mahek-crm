import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { tallyCompanies, tallyEinvoices, tallyLedgers, tallyStockItems, tallySyncRuns, tallyVoucherLines, tallyVouchers } from "@/db/schema";
import { calendarDate, localMinutesSince } from "@/lib/business-date";
import { addDaysIso } from "@/lib/erp/engines/sales";
import { settleAllSuppliers } from "@/lib/services/tally-suppliers-service";
import { getConfig } from "@/lib/config/store";
import { SyncAlreadyRunningError } from "@/lib/services/sheet-sync-core";
import {
  COMPANIES_REQUEST,
  einvoiceHash,
  einvoiceTagsSeen,
  einvoiceVouchersRequest,
  parseEinvoices,
  ledgerHash,
  ledgersRequest,
  isOtherCompany,
  otherCompanyNames,
  parseCompanies,
  parseLedgers,
  parseStockItems,
  parseVoucherLines,
  parseVouchers,
  pickCompany,
  stockItemHash,
  stockItemsRequest,
  tallyError,
  voucherHash,
  voucherLinesRequest,
  vouchersRequest,
  type TallyEinvoiceRow,
  type TallyLedgerRow,
  type TallyStockItemRow,
  type TallyVoucherRow,
} from "@/lib/tally/xml";
import { isMoneyLedger } from "@/lib/tally/ledger-map";
import { clockText, insideWindow, readWindow } from "@/lib/tally/window";
import { clearAgreedCorrections } from "@/lib/services/invoice-corrections-read";

/* ---------------------------------------------------------------------------
 * READING TALLY. See docs/agents/tally.md.
 *
 * TallyPrime runs on two office PCs that open ONE set of books (the data
 * folder lives on Tallyserver; the desktop opens it over the network), so
 * either PC gives the same answer. They are tried in `tally.hosts` order and
 * the first that answers is read. They are on from about 10am to 5:30pm, so
 * the cycle reads only inside `tally.readFrom`–`tally.readUntil` and skips the
 * rest of the day without recording anything (lib/tally/window.ts). A run
 * inside the window that finds every PC off records itself as OFFLINE — which
 * is not a failure — and the next run that finds a PC reads the whole year
 * again, so nothing entered while this was not looking is missed.
 *
 * The WHOLE year every time, not a cursor. Tally answers a year of vouchers in
 * about two seconds with the compact reports in lib/tally/xml.ts, and a full
 * read is the only way to see a voucher deleted in Tally; an AlterID cursor
 * sees edits and never deletions. Only rows whose content changed are written.
 * ------------------------------------------------------------------------- */

/** A run still `running` after this long was killed, not slow. */
const STALE_RUN_MS = 10 * 60 * 1000;
/** Offline runs are kept this long — long enough to show a pattern, short enough not to pile up. */
const RUN_RETENTION_DAYS = 90;

export function parseHosts(raw: string): string[] {
  return raw
    .split(/[,\s]+/)
    .map((h) => h.trim().replace(/^https?:\/\//, "").replace(/\/+$/, ""))
    .filter(Boolean)
    .map((h) => (/:\d+$/.test(h) ? h : `${h}:9000`));
}

/** Tally answers in UTF-8, or in UTF-16 with a byte-order mark when its export is set so. */
function decode(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(b);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(b);
  return new TextDecoder("utf-8").decode(b);
}

/** Why a PC did not answer, in words for the screen. */
function whyNot(e: unknown): string {
  const cause = (e as { cause?: { code?: string } })?.cause?.code;
  const name = (e as { name?: string })?.name;
  // Over Tailscale a PC that is off or asleep does not refuse — the packets go
  // nowhere and the wait runs out. So a timeout is, almost always, a PC off.
  if (name === "TimeoutError" || name === "AbortError") return "no answer — the PC is off or asleep, or Tailscale is not connected on it";
  if (cause === "ECONNREFUSED") return "PC is on but Tally is closed, or its server is off";
  if (cause === "EHOSTUNREACH" || cause === "ENETUNREACH" || cause === "UND_ERR_CONNECT_TIMEOUT") return "PC is off or not on Tailscale";
  return e instanceof Error ? e.message : String(e);
}

export class TallyUnreachable extends Error {}

/** One request to one PC: Tally's answer, decoded — a refusal thrown, a PC that is off thrown as `TallyUnreachable`. */
export async function ask(host: string, body: string, timeoutMs: number): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`http://${host}`, {
      method: "POST",
      headers: { "Content-Type": "text/xml; charset=utf-8" },
      body,
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
  } catch (e) {
    throw new TallyUnreachable(whyNot(e));
  }
  if (!res.ok) throw new Error(`Tally answered HTTP ${res.status}`);
  const text = decode(await res.arrayBuffer());
  const err = tallyError(text);
  if (err) throw new Error(`Tally refused the report: ${err}`);
  return text;
}

export type TallyProbe = { host: string; online: boolean; detail: string; ms: number };

/** Is each PC answering right now — Tally's own "Server is Running" page, nothing read. */
export async function probeTallyHosts(timeoutMs = 4000): Promise<TallyProbe[]> {
  const config = await getConfig();
  return Promise.all(
    parseHosts(config["tally.hosts"]).map(async (host) => {
      const started = Date.now();
      try {
        const res = await fetch(`http://${host}`, { signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
        const text = await res.text();
        const online = /TallyPrime Server is Running|Tally.*Server is Running/i.test(text);
        return { host, online, detail: online ? "Tally is open and answering" : `answered, but not as Tally (HTTP ${res.status})`, ms: Date.now() - started };
      } catch (e) {
        return { host, online: false, detail: whyNot(e), ms: Date.now() - started };
      }
    }),
  );
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

type Counts = { added: number; changed: number; removed: number };

/**
 * Write what changed for one company: new and changed rows upserted, rows no
 * longer in Tally marked removed (never deleted — the screen says what went),
 * and a removed row that reappears brought back.
 */
async function store<Row extends { guid: string }>(
  company: string,
  fresh: Row[],
  table: typeof tallyLedgers | typeof tallyVouchers | typeof tallyStockItems,
  fingerprint: (r: Row) => string,
  toValues: (r: Row, hash: string) => Record<string, unknown>,
): Promise<Counts> {
  const existing = await db
    .select({ guid: table.guid, hash: table.hash, removedAt: table.removedAt })
    .from(table)
    .where(eq(table.company, company));
  const known = new Map(existing.map((e) => [e.guid, e]));

  const byGuid = new Map<string, Row>();
  for (const r of fresh) byGuid.set(r.guid, r);

  const writes: Record<string, unknown>[] = [];
  let added = 0;
  let changed = 0;
  for (const r of byGuid.values()) {
    const hash = sha1(fingerprint(r));
    const k = known.get(r.guid);
    if (!k) added++;
    else if (k.hash !== hash || k.removedAt) changed++;
    else continue;
    writes.push({ ...toValues(r, hash), company, guid: r.guid, removedAt: null, changedAt: new Date() });
  }

  const now = new Date();
  for (let i = 0; i < writes.length; i += 500) {
    const chunk = writes.slice(i, i + 500);
    const set: Record<string, unknown> = {};
    for (const key of Object.keys(chunk[0])) {
      if (key === "company" || key === "guid") continue;
      const col = (table as unknown as Record<string, { name: string }>)[key];
      set[key] = sql.raw(`excluded."${col.name}"`);
    }
    await db
      .insert(table)
      .values(chunk as never)
      .onConflictDoUpdate({ target: [table.company, table.guid], set: set as never });
  }

  const gone = existing.filter((e) => !e.removedAt && !byGuid.has(e.guid)).map((e) => e.guid);
  for (let i = 0; i < gone.length; i += 500) {
    await db
      .update(table)
      .set({ removedAt: now, changedAt: now })
      .where(and(eq(table.company, company), inArray(table.guid, gone.slice(i, i + 500))));
  }
  return { added, changed, removed: gone.length };
}

export type TallySyncResult = { recordsAffected: number; detail: string };

/**
 * `manual` is Read Tally now: somebody pressed it, so the office-hours window
 * does not apply — they are looking at the screen and want an answer.
 */
export async function syncTally(opts: { manual?: boolean } = {}): Promise<TallySyncResult> {
  const config = await getConfig();
  if (!config["tally.enabled"]) return { recordsAffected: 0, detail: "Tally reading is off (Settings → Accounts → Tally) — nothing read" };

  const window = readWindow(config["tally.readFrom"], config["tally.readUntil"]);
  if (!opts.manual && window) {
    const now = new Date();
    const minute = localMinutesSince(calendarDate(now), now) ?? 0;
    if (!insideWindow(minute, window)) {
      return { recordsAffected: 0, detail: `outside office hours (${clockText(window.from)}–${clockText(window.until)} India time) — Tally not asked` };
    }
  }

  const [running] = await db
    .select({ startedAt: tallySyncRuns.startedAt })
    .from(tallySyncRuns)
    .where(and(isNull(tallySyncRuns.finishedAt), gt(tallySyncRuns.startedAt, new Date(Date.now() - STALE_RUN_MS))))
    .limit(1);
  if (running) throw new SyncAlreadyRunningError("Tally", running.startedAt);

  const runId = `tsr_${randomUUID().slice(0, 12)}`;
  const startedAt = new Date();
  await db.insert(tallySyncRuns).values({ id: runId, startedAt });
  const finish = (v: Partial<typeof tallySyncRuns.$inferInsert>) =>
    db.update(tallySyncRuns).set({ finishedAt: new Date(), ...v }).where(eq(tallySyncRuns.id, runId));

  // Housekeeping, cheap and indexed: old runs and runs a killed process left open.
  await db.delete(tallySyncRuns).where(lt(tallySyncRuns.startedAt, new Date(Date.now() - RUN_RETENTION_DAYS * 86_400_000)));
  await db
    .update(tallySyncRuns)
    .set({ finishedAt: new Date(), ok: false, error: "never finished — the process was stopped" })
    .where(and(isNull(tallySyncRuns.finishedAt), lt(tallySyncRuns.startedAt, new Date(Date.now() - STALE_RUN_MS))));

  const hosts = parseHosts(config["tally.hosts"]);
  if (hosts.length === 0) {
    await finish({ ok: false, error: "No Tally PCs are set (Settings → Accounts → Tally)." });
    return { recordsAffected: 0, detail: "no Tally PCs set" };
  }
  const timeoutMs = config["tally.timeoutSeconds"] * 1000;
  const unreachable: string[] = [];
  const others = otherCompanyNames(config["tally.otherCompanies"]);
  const readOthers = new Set<string>();

  for (const [at, host] of hosts.entries()) {
    try {
      const started = Date.now();
      const companies = parseCompanies(await ask(host, COMPANIES_REQUEST, timeoutMs));
      const company = pickCompany(companies, config["tally.company"], others);
      const beside = await readOtherCompanies(host, companies.filter((c) => c.name !== company?.name).map((c) => c.name), others, readOthers, timeoutMs);
      if (!company) {
        // Tally is open on this PC but not with the company: another PC may have it.
        unreachable.push(
          `${host}: ${companies.length === 0 ? "Tally is open with no company loaded" : `${config["tally.company"] ? `"${config["tally.company"]}"` : "the main company"} is not open (open: ${companies.map((c) => c.name).join(", ")})`}`,
        );
        continue;
      }
      const ledgerXml = await ask(host, ledgersRequest(company.name), timeoutMs);
      const voucherXml = await ask(host, vouchersRequest(company.name), timeoutMs);
      const itemXml = await ask(host, stockItemsRequest(company.name), timeoutMs);
      const tallyMs = Date.now() - started;
      const ledgers = parseLedgers(ledgerXml);
      const vouchers = parseVouchers(voucherXml);
      const items = parseStockItems(itemXml);

      // An empty answer from a company that had a book is Tally mid-load, not a
      // year of deletions. Refuse it rather than mark everything removed.
      const [had] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(tallyVouchers)
        .where(and(eq(tallyVouchers.company, company.name), isNull(tallyVouchers.removedAt)));
      if (vouchers.length === 0 && (had?.n ?? 0) > 0) {
        await finish({ ok: false, host, company: company.name, tallyMs, error: `Tally sent no vouchers for a company holding ${had.n} — nothing changed` });
        return { recordsAffected: 0, detail: `${host} sent no vouchers; refused` };
      }

      const { l, v } = await storeBooks(company.name, ledgers, vouchers);

      /* An empty item list is Tally mid-load as surely as an empty voucher list: keep what is known. */
      const i = items.length
        ? await store(company.name, items, tallyStockItems, stockItemHash, (r: TallyStockItemRow, hash) => ({
            name: r.name,
            parent: r.parent,
            baseUnit: r.baseUnit,
            altUnit: r.altUnit,
            perAltUnit: r.perAltUnit,
            alterId: r.alterId,
            hash,
          }))
        : { added: 0, changed: 0, removed: 0 };

      const counts = { added: l.added + v.added + i.added, changed: l.changed + v.changed + i.changed, removed: l.removed + v.removed + i.removed };
      const e = await readEinvoices(host, company.name, config, timeoutMs);
      const lines = await readLines(host, company.name, ledgers, vouchers, timeoutMs);
      /* The other company may be open only on the other PC. Its Tally is asked quickly: a PC that is off must not hold the run. */
      const elsewhere: string[] = [];
      for (const h of hosts.slice(at + 1)) {
        if (others.length <= readOthers.size) break;
        try {
          const open = parseCompanies(await ask(h, COMPANIES_REQUEST, Math.min(timeoutMs, 5000))).map((c) => c.name);
          elsewhere.push(...(await readOtherCompanies(h, open.filter((n) => n !== company.name), others, readOthers, timeoutMs)));
        } catch {
          /* Off or closed: that company simply stays as it was last read, and the screen says when. */
        }
      }
      /* Before the run is closed, so a screen that waits for it reads the list as it now is. */
      await clearAgreedCorrections(startedAt).catch((err) => console.error("[tally] could not check the corrections waiting for Tally", err));
      /* Suppliers' bills follow what was just read. A fault here is said, never a failed read. */
      const suppliers = await settleAllSuppliers(company.name).catch((x) => `supplier bills not settled: ${x instanceof Error ? x.message : String(x)}`);
      await finish({ ok: true, host, company: company.name, ledgers: ledgers.length, vouchers: vouchers.length, tallyMs, ...counts, einvoices: e.found, einvoiceError: e.error });
      return {
        recordsAffected: counts.added + counts.changed + counts.removed + e.changed,
        detail: `${host} · ${company.name} · ${ledgers.length} ledgers, ${vouchers.length} vouchers, ${items.length} stock items · ${counts.added} new, ${counts.changed} changed, ${counts.removed} removed · Tally took ${(tallyMs / 1000).toFixed(1)}s · ${[e.said, lines, ...(suppliers ? [suppliers] : []), ...beside, ...elsewhere].join(" · ")}`,
      };
    } catch (e) {
      if (e instanceof TallyUnreachable) {
        unreachable.push(`${host}: ${e.message}`);
        continue;
      }
      await finish({ ok: false, host, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }

  // Nobody answered: the PCs are off for the night, or Tally is closed.
  await finish({ ok: false, offline: true, error: unreachable.join(" · ") });
  return { recordsAffected: 0, detail: `no Tally PC answered — ${unreachable.join(" · ")}` };
}

/** One company's ledgers and voucher headers, stored. */
async function storeBooks(company: string, ledgers: TallyLedgerRow[], vouchers: TallyVoucherRow[]): Promise<{ l: Counts; v: Counts }> {
  const l = await store(company, ledgers, tallyLedgers, ledgerHash, (r: TallyLedgerRow, hash) => ({
    name: r.name,
    parent: r.parent,
    primaryGroup: r.primaryGroup,
    openingPaise: r.openingPaise,
    closingPaise: r.closingPaise,
    gstin: r.gstin,
    phone: r.phone,
    alterId: r.alterId,
    hash,
  }));
  const v = await store(company, vouchers, tallyVouchers, voucherHash, (r: TallyVoucherRow, hash) => ({
    voucherDate: r.date,
    voucherType: r.type,
    voucherNumber: r.number,
    party: r.party,
    amountPaise: r.amountPaise,
    cancelled: r.cancelled,
    optional: r.optional,
    alterId: r.alterId,
    hash,
  }));
  const readAt = new Date();
  await db.insert(tallyCompanies).values({ company, readAt }).onConflictDoUpdate({ target: tallyCompanies.company, set: { readAt } });
  return { l, v };
}

/**
 * THE COMPANIES BESIDE THE MAIN ONE (`tally.otherCompanies`), read for Money in
 * and out when Tally has them open. They write no `tally_sync_runs` row: the
 * newest good run names the main company to every screen. Nothing that goes
 * wrong here stops the main read.
 */
async function readOtherCompanies(host: string, open: string[], others: string[], done: Set<string>, timeoutMs: number): Promise<string[]> {
  const said: string[] = [];
  for (const name of open) {
    if (done.has(name) || !isOtherCompany(name, others)) continue;
    try {
      const ledgers = parseLedgers(await ask(host, ledgersRequest(name), timeoutMs));
      const vouchers = parseVouchers(await ask(host, vouchersRequest(name), timeoutMs));
      if (!ledgers.length || !vouchers.length) {
        said.push(`${name}: Tally sent nothing; kept as it was`);
        continue;
      }
      await storeBooks(name, ledgers, vouchers);
      done.add(name);
      said.push(`${name}: ${ledgers.length} ledgers, ${vouchers.length} vouchers, ${await readLines(host, name, ledgers, vouchers, timeoutMs)}`);
    } catch (e) {
      said.push(`${name} not read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return said;
}

/**
 * THE LINES OF EVERY VOUCHER THAT MOVES BANK OR CASH (docs/agents/tally.md,
 * "Money in and out"). Only vouchers above the highest AlterID already read
 * are asked for. All of them again when the bank and cash ledgers change (a
 * new account's old vouchers were passed over), or when Tally's numbers have
 * gone backwards (a backup restored). A refusal is `lines_error`, never the
 * run's failure, and does not move the cursor: the next read asks again.
 */
async function readLines(host: string, company: string, ledgers: TallyLedgerRow[], vouchers: TallyVoucherRow[], timeoutMs: number): Promise<string> {
  const note = (linesError: string | null) => db.update(tallyCompanies).set({ linesError }).where(eq(tallyCompanies.company, company));
  try {
    const money = ledgers.filter(isMoneyLedger);
    const moneyGuids = new Set(money.map((l) => l.guid));
    const byName = new Map(ledgers.map((l) => [l.name.toLowerCase(), l.guid]));
    const moneyKey = sha1([...moneyGuids].sort().join(","));
    const [at] = await db.select().from(tallyCompanies).where(eq(tallyCompanies.company, company));
    const highest = vouchers.reduce((m, v) => Math.max(m, v.alterId ?? 0), 0);
    const restart = !at || at.moneyKey !== moneyKey || highest < at.linesAlterId;
    const above = restart ? 0 : at.linesAlterId;

    let xml: string;
    let withoutBank = false;
    try {
      xml = await ask(host, voucherLinesRequest(above, company), timeoutMs);
    } catch (e) {
      if (e instanceof TallyUnreachable) throw e;
      /* This Tally does not know one of the bank fields: the money itself still comes. */
      xml = await ask(host, voucherLinesRequest(above, company, false), timeoutMs);
      withoutBank = true;
    }
    const got = parseVoucherLines(xml);
    if (got.length && !got.some((v) => v.lines.length)) throw new Error(`Tally sent ${got.length} vouchers and none of their lines`);
    if (restart && !got.length && vouchers.length) throw new Error("Tally sent no voucher lines");

    const rows: Array<typeof tallyVoucherLines.$inferInsert> = [];
    let kept = 0;
    let unbalanced = 0;
    for (const v of got) {
      const lines = v.lines.map((l) => ({ ...l, ledgerGuid: l.ledgerGuid ?? byName.get(l.ledgerName.toLowerCase()) ?? null }));
      if (!lines.some((l) => l.ledgerGuid && moneyGuids.has(l.ledgerGuid))) continue;
      kept++;
      if (lines.reduce((sum, l) => sum + l.amountPaise, 0) !== 0) unbalanced++;
      lines.forEach((l, i) =>
        rows.push({
          company,
          voucherGuid: v.guid,
          lineNo: i + 1,
          ledgerGuid: l.ledgerGuid,
          ledgerName: l.ledgerName,
          amountPaise: l.amountPaise,
          isMoney: !!l.ledgerGuid && moneyGuids.has(l.ledgerGuid),
          reference: l.reference,
          clearedOn: l.clearedOn,
          narration: i === 0 ? v.narration : null,
        }),
      );
    }
    const linesAlterId = got.reduce((m, v) => Math.max(m, v.alterId ?? 0), above);
    const problems = [
      withoutBank ? "Tally would not give the UTR and clearing date, so they are missing" : null,
      unbalanced ? `${unbalanced} voucher${unbalanced === 1 ? "" : "s"} whose lines do not add up to nothing` : null,
    ].filter(Boolean);
    await db.transaction(async (tx) => {
      if (restart) await tx.delete(tallyVoucherLines).where(eq(tallyVoucherLines.company, company));
      const guids = got.map((v) => v.guid);
      for (let i = 0; !restart && i < guids.length; i += 500)
        await tx.delete(tallyVoucherLines).where(and(eq(tallyVoucherLines.company, company), inArray(tallyVoucherLines.voucherGuid, guids.slice(i, i + 500))));
      for (let i = 0; i < rows.length; i += 500) await tx.insert(tallyVoucherLines).values(rows.slice(i, i + 500));
      await tx
        .update(tallyCompanies)
        .set({ linesAlterId, moneyKey, linesReadAt: new Date(), linesError: problems.length ? problems.join(" · ") : null })
        .where(eq(tallyCompanies.company, company));
    });
    return `lines of ${kept} bank and cash vouchers${restart ? " (all read)" : ""}${problems.length ? ` — ${problems.join(" · ")}` : ""}`;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    await note(why);
    return `lines not read: ${why}`;
  }
}

/**
 * E-INVOICE AND E-WAY BILL, READ BACK. After the main read, the sales bills of
 * the last `tally.einvoiceDays` days in full, for the numbers Accounts make in
 * Tally after the bill (lib/tally/xml.ts, `parseEinvoices`). Kept by voucher;
 * a bill is never forgotten for being older than the window. Its own failure
 * is the run's `einvoice_error`, never the run's: the read that matters has
 * already been stored.
 */
async function readEinvoices(
  host: string,
  company: string,
  config: Awaited<ReturnType<typeof getConfig>>,
  timeoutMs: number,
): Promise<{ found: number; changed: number; error: string | null; said: string }> {
  const days = config["tally.einvoiceDays"];
  if (!days) return { found: 0, changed: 0, error: null, said: "e-invoices not read (Settings: 0 days)" };
  try {
    const from = addDaysIso(calendarDate(new Date()), -days);
    const types = config["tally.salesVoucherTypes"].split(",").map((t) => t.trim()).filter(Boolean);
    const xml = await ask(host, einvoiceVouchersRequest(from, types, company), timeoutMs);
    const rows = parseEinvoices(xml);
    const changed = await storeEinvoices(company, rows);
    const sales = (xml.match(/<VOUCHER\b/g) ?? []).length;
    /* Sales bills came back but none carried a number: either none has an e-invoice yet, or this Tally names the tags otherwise — say which tags it used. */
    const error = sales > 0 && rows.length === 0 ? `no e-invoice found on ${sales} sales bills since ${from}; e-invoice tags seen: ${einvoiceTagsSeen(xml).join(", ") || "none"}` : null;
    return { found: rows.length, changed, error, said: `${rows.length} of ${sales} recent sales bills carry an e-invoice or e-way bill` };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { found: 0, changed: 0, error: msg, said: `e-invoices not read: ${msg}` };
  }
}

async function storeEinvoices(company: string, rows: TallyEinvoiceRow[]): Promise<number> {
  if (!rows.length) return 0;
  const have = new Map(
    (await db.select({ guid: tallyEinvoices.guid, hash: tallyEinvoices.hash }).from(tallyEinvoices).where(and(eq(tallyEinvoices.company, company), inArray(tallyEinvoices.guid, rows.map((r) => r.guid))))).map((r) => [r.guid, r.hash]),
  );
  let changed = 0;
  for (const r of rows) {
    const hash = einvoiceHash(r);
    if (have.get(r.guid) === hash) continue;
    const values = {
      voucherNumber: r.number,
      voucherDate: r.date,
      irn: r.irn,
      ackNo: r.ackNo,
      ackDate: r.ackDate,
      irnCancelled: r.irnCancelled,
      ewayBillNo: r.ewayBillNo,
      ewayBillDate: r.ewayBillDate,
      hash,
      changedAt: new Date(),
    };
    await db.insert(tallyEinvoices).values({ company, guid: r.guid, ...values }).onConflictDoUpdate({ target: [tallyEinvoices.company, tallyEinvoices.guid], set: values });
    changed++;
  }
  return changed;
}

/* ------------------------------------------------------------------ reads */

export async function tallyRuns(limit = 50) {
  return db.select().from(tallySyncRuns).orderBy(desc(tallySyncRuns.startedAt)).limit(limit);
}

export async function lastGoodTallyRun() {
  const [r] = await db.select().from(tallySyncRuns).where(eq(tallySyncRuns.ok, true)).orderBy(desc(tallySyncRuns.startedAt)).limit(1);
  return r ?? null;
}

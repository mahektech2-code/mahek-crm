/**
 * MONEY IN AND OUT — a read of a fake Tally, end to end, on a local port. No
 * test ever asks the office Tally.
 *
 *   npm run test:integration
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";
import { db } from "@/db";
import { withAuditMaintenance } from "@/lib/audit-maintenance";
import { appAccess, appSettings, auditLog, tallyCompanies, tallyLedgerRoles, tallyLedgers, tallySyncRuns, tallyVoucherLines, tallyVouchers, users } from "@/db/schema";
import { confirmTallyLedgers, syncTallyFromAccounts } from "@/lib/actions/tally";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig } from "@/lib/config/store";
import { storedSettingValue } from "@/lib/config/storage";
import { currentTallyCompany, tallyAccounts, tallyLedgerPurposes, tallyMovements } from "@/lib/services/tally-read-service";
import { syncTally } from "@/lib/services/tally-sync-service";

const MAIN = "MAHEK LINES TEST";
const OTHER = "MELODY MARKETING LINES TEST";

type Line = [ledger: string, rupees: number];
type V = { g: string; a: number; date: string; type?: string; lines: Line[]; cancelled?: boolean };
type Book = { ledgers: Record<string, [group: string, opening: number]>; vouchers: V[] };
let books: Record<string, Book>;
let open: string[];
let asked: string[];
let refuseBank = false;

const side = (n: number) => `${Math.abs(n)}`;
const deb = (n: number) => (n > 0 ? "Yes" : "No");

function answer(body: string): string {
  if (body.includes("MahekCompanies")) return `<ROWS>${open.map((n) => `<C><N>${n}</N><P>x</P><F>20260401</F></C>`).join("")}</ROWS>`;
  const b = books[/<SVCURRENTCOMPANY>(.*?)<\/SVCURRENTCOMPANY>/.exec(body)?.[1] ?? ""];
  if (!b) return "<ROWS></ROWS>";
  if (body.includes("MahekLedgers"))
    return `<ROWS>${Object.entries(b.ledgers)
      .map(([n, [g, o]]) => {
        const c = b.vouchers.filter((v) => !v.cancelled).reduce((s, v) => s + v.lines.filter((x) => x[0] === n).reduce((t, x) => t + x[1], 0), o);
        return `<L><G>l:${n}</G><A>1</A><N>${n}</N><P>${g}</P><R>${g}</R><OB>${side(o)}</OB><OD>${deb(o)}</OD><CB>${side(c)}</CB><CD>${deb(c)}</CD><GST/><PH/></L>`;
      })
      .join("")}</ROWS>`;
  if (body.includes("MahekVouchers"))
    return `<ROWS>${b.vouchers.map((v) => `<V><G>${v.g}</G><A>${v.a}</A><D>${v.date}</D><T>${v.type ?? "Payment"}</T><N>${v.g}</N><P>${v.lines[0][0]}</P><M>${side(v.lines[0][1])}</M><C>${v.cancelled ? "Yes" : "No"}</C><O>No</O></V>`).join("")}</ROWS>`;
  if (body.includes("MahekLines")) {
    const above = Number(/\$AlterID &gt; (\d+)/.exec(body)?.[1]);
    asked.push(`${above}${body.includes("BankAllocations") ? "+bank" : ""}`);
    if (refuseBank && body.includes("BankAllocations")) return "<RESPONSE><LINEERROR>Bad formula!</LINEERROR></RESPONSE>";
    return `<ROWS>${b.vouchers
      .filter((v) => v.a > above)
      .map((v) => `<V><G>${v.g}</G><A>${v.a}</A><NR>note ${v.g}</NR></V>${v.cancelled ? "" : v.lines.map(([n, r]) => `<E><LG>l:${n}</LG><LN>${n}</LN><M>${side(r)}</M><D>${deb(r)}</D><U>${n === "HDFC" ? `UTR-${v.g}` : ""}</U></E>`).join("")}`)
      .join("")}</ROWS>`;
  }
  return "<ROWS></ROWS>";
}

let server: Server;
let boss: typeof users.$inferSelect;
const wipe = async () => {
  for (const t of [tallyVoucherLines, tallyLedgerRoles, tallyCompanies, tallyVouchers, tallyLedgers]) await db.delete(t).where(inArray(t.company, [MAIN, OTHER]));
  await db.delete(tallySyncRuns);
  /* Counted below, so a second run on the same database must not see the first one's. */
  await withAuditMaintenance((tx) => tx.delete(auditLog).where(like(auditLog.entityId, "l:%")));
};
const setting = async (key: string, value: unknown, valueType: "text" | "boolean") => {
  await db.insert(appSettings).values({ key, value: storedSettingValue(value), valueType, category: "payments", label: key }).onConflictDoUpdate({ target: appSettings.key, set: { value: storedSettingValue(value) } });
};

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => res.end(answer(body)));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  await setting("tally.enabled", true, "boolean");
  await setting("tally.hosts", `127.0.0.1:${(server.address() as AddressInfo).port}`, "text");
  await setting("tally.company", "", "text");
  await setting("tally.otherCompanies", "MELODY MARKETING", "text");
  invalidateConfig();
  const id = `usr_${randomUUID().slice(0, 12)}`;
  [boss] = await db.insert(users).values({ id, name: "Ledger Desk", email: `${id}@test.local`, phone: `97${Math.floor(Math.random() * 1e8).toString().padStart(8, "0")}`, passwordHash: "x", role: "manager", initials: "LD" }).returning();
  await db.insert(appAccess).values({ id: `aca_${id}`, userId: id, app: "accounts", role: "manager" });
});
after(async () => {
  setTestUser(null);
  server.close();
  await wipe();
  await db.delete(appSettings).where(inArray(appSettings.key, ["tally.enabled", "tally.hosts", "tally.company", "tally.otherCompanies"]));
  invalidateConfig();
  await (db as unknown as { $client: { end(): Promise<void> } }).$client.end();
});

beforeEach(async () => {
  await wipe();
  asked = [];
  refuseBank = false;
  open = [OTHER, MAIN];
  books = {
    [MAIN]: {
      ledgers: { HDFC: ["Bank Accounts", 1000], Cash: ["Cash-in-hand", 0], Rent: ["Indirect Expenses", 0], "SUNDRY EXPENSES": ["Indirect Expenses", 0], Shop: ["Sundry Debtors", 0], "GST Sales": ["Sales Accounts", 0] },
      vouchers: [
        { g: "r1", a: 11, date: "20261201", type: "Receipt", lines: [["Shop", -500], ["HDFC", 500]] },
        { g: "p1", a: 12, date: "20261202", lines: [["SUNDRY EXPENSES", 120.5], ["HDFC", -120.5]] },
        { g: "s1", a: 13, date: "20261202", type: "Sales", lines: [["Shop", 900], ["GST Sales", -900]] },
        { g: "c1", a: 14, date: "20261203", type: "Contra", lines: [["Cash", 300], ["HDFC", -300]] },
      ],
    },
    [OTHER]: { ledgers: { "Cash M": ["Cash-in-Hand", 50], "PETROL EXPENSES": ["Direct Expenses", 0] }, vouchers: [{ g: "m1", a: 5, date: "20261201", lines: [["PETROL EXPENSES", 20], ["Cash M", -20]] }] },
  };
});

const dec = (company: string) => tallyMovements(company, "2026-12-01", "2026-12-31");

test("both companies are read; only bank and cash vouchers are kept; each account adds up to Tally's balance", async () => {
  const r = await syncTally({ manual: true });
  assert.match(r.detail, /lines of 3 bank and cash vouchers/);
  assert.equal((await currentTallyCompany())?.company, MAIN, "Melody stands first in Tally's list and is still not the main company");

  const ms = await dec(MAIN);
  assert.deepEqual(ms.map((m) => [m.voucher.guid, m.account, m.paise, m.transfer]), [["c1", "Cash", 30000, true], ["c1", "HDFC", -30000, true], ["p1", "HDFC", -12050, false], ["r1", "HDFC", 50000, false]]);
  assert.equal(ms[2].reference, "UTR-p1");
  assert.equal(ms[2].narration, "note p1");
  assert.deepEqual((await tallyAccounts(MAIN)).map((a) => [a.name, a.closingPaise, a.diffPaise]), [["HDFC", 107950, 0], ["Cash", 30000, 0]]);

  const [m] = await dec(OTHER);
  assert.deepEqual([m.account, m.paise, m.other[0].subcategory], ["Cash M", -2000, "EXP-14-04"]);
});

test("after the first read only what changed is asked for: an edit, a cancellation, and one deleted in Tally", async () => {
  await syncTally({ manual: true });
  books[MAIN].vouchers[1] = { g: "p1", a: 20, date: "20261202", lines: [["SUNDRY EXPENSES", 90], ["HDFC", -90]] };
  books[MAIN].vouchers[3] = { ...books[MAIN].vouchers[3], a: 21, cancelled: true };
  books[MAIN].vouchers.splice(0, 1);
  asked = [];
  await syncTally({ manual: true });
  assert.ok(asked.includes("14+bank"), `asked above the last AlterID: ${asked}`);
  assert.deepEqual((await dec(MAIN)).map((m) => [m.voucher.guid, m.paise]), [["p1", -9000]]);
  assert.ok((await tallyAccounts(MAIN)).every((a) => a.diffPaise === 0));
  assert.equal((await db.select().from(tallyVoucherLines).where(eq(tallyVoucherLines.voucherGuid, "p1"))).length, 2, "replaced, not added to");
});

test("a new bank account has every voucher read again, so its older ones are not missed", async () => {
  books[MAIN].ledgers.Kotak = ["Sundry Creditors", 0];
  books[MAIN].vouchers.push({ g: "k1", a: 15, date: "20261204", type: "Journal", lines: [["Kotak", 70], ["Shop", -70]] });
  await syncTally({ manual: true });
  assert.ok(!(await dec(MAIN)).some((m) => m.account === "Kotak"));
  books[MAIN].ledgers.Kotak = ["Bank Accounts", 0];
  await syncTally({ manual: true });
  assert.ok((await dec(MAIN)).some((m) => m.account === "Kotak" && m.paise === 7000));
});

test("a Tally that refuses the bank's fields still gives the money, and says what is missing", async () => {
  refuseBank = true;
  await syncTally({ manual: true });
  assert.equal((await dec(MAIN)).length, 4);
  const [c] = await db.select().from(tallyCompanies).where(eq(tallyCompanies.company, MAIN));
  assert.match(c.linesError ?? "", /UTR and clearing date/);
});

test("with only Melody open, nothing is read as the main company", async () => {
  await syncTally({ manual: true });
  open = [OTHER];
  const r = await syncTally({ manual: true });
  assert.match(r.detail, /main company is not open/);
  assert.equal((await currentTallyCompany())?.company, MAIN);
});

test("a ledger's purpose, confirmed, names every entry on it; only the Accounts desk may", async () => {
  await syncTally({ manual: true });
  const before = (await dec(MAIN)).find((m) => m.voucher.guid === "p1")!;
  assert.deepEqual([before.other[0].kind, before.other[0].subcategory], ["expense", null]);
  const guid = "l:SUNDRY EXPENSES";

  const [outsider] = await db.insert(users).values({ id: `usr_${randomUUID().slice(0, 12)}`, name: "Caller", email: `${randomUUID()}@test.local`, phone: `96${Math.floor(Math.random() * 1e8).toString().padStart(8, "0")}`, passwordHash: "x", role: "associate", initials: "CA" }).returning();
  setTestUser(outsider);
  assert.equal((await confirmTallyLedgers(MAIN, [{ guid, kind: "expense", subcategory: "EXP-08-06" }])).ok, false);

  assert.equal((await syncTallyFromAccounts()).ok, false, "nor may they start a read");
  setTestUser(boss);
  assert.ok((await syncTallyFromAccounts()).ok);
  assert.equal((await confirmTallyLedgers(MAIN, [{ guid, kind: "expense", subcategory: null }])).ok, false, "an expense needs its subcategory");
  assert.equal((await confirmTallyLedgers(MAIN, [{ guid: "l:NOBODY", kind: "tax", subcategory: null }])).ok, false);
  const done = await confirmTallyLedgers(MAIN, [{ guid, kind: "expense", subcategory: "EXP-08-06" }]);
  assert.ok(done.ok, done.ok ? "" : done.error);
  assert.equal((await dec(MAIN)).find((m) => m.voucher.guid === "p1")!.other[0].subcategory, "EXP-08-06");
  assert.equal((await tallyLedgerPurposes(MAIN)).find((l) => l.guid === guid)?.confirmed?.by, "Ledger Desk");
  assert.equal((await db.select().from(auditLog).where(eq(auditLog.entityId, guid))).length, 1);
});

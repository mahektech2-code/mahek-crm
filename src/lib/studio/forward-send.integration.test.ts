/**
 * SENDING AN UPLOADED POSTER, safely: nobody past the first fifty is left unreached, only the ticked are sent to, a
 * failure is never reported as sent and can be retried, an unanswered send is "not confirmed" until a person has
 * looked, a deactivated customer gets nothing, and a reply that is only STOP puts them on WhatsApp DND. Real database,
 * fake Kapso.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import sharp from "sharp";

import { db } from "@/db";
import { appAccess, appModuleAccess, appSettings, customers, notifications, studioForwardRecipients, users, whatsappDndEvents, whatsappServiceEvents } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { makePoster } from "@/lib/actions/studio";
import { openRecipientChat, previewForward, searchRecipients, startForward } from "@/lib/actions/studio-forward";
import { markSendNotArrived, sendForwardToRecipients } from "@/lib/actions/studio-inbox";
import { POST as uploadRoute } from "@/app/api/studio/forwards/upload/route";
import { POST as webhook } from "@/app/api/studio/whatsapp/webhook/route";
import { customerTimeline, customerTimelineCounts } from "@/lib/queries";
import { signBody } from "./domain/inbox-signature";
import { resetConnectionCache, resetRefreshThrottle } from "./inbox-service";
import { forwardRecipients, forwardSends } from "./forward-service";
import { setKapsoFetch } from "./kapso";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const COMPANY = "919137466424";
const SECRET = "test-webhook-secret";
process.env.KAPSO_API_KEY = "test-key";
process.env.KAPSO_WEBHOOK_SECRET = SECRET;

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let numbers: Record<string, unknown>[] = [];
let kapsoConversations: unknown[] = [];
let kapsoMessages: Record<string, unknown[]> = {};
let onSend: (() => Promise<void>) | null = null;
let sendAnswer: { status: number; body: unknown } | "throw" | null = null;
let nextWamid = "wamid.SENT1";
let seq = 0;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function installFake() {
  setKapsoFetch(async (url, init) => {
    const method = init?.method ?? "GET";
    let body: unknown = init?.body ?? null;
    if (typeof body === "string") body = JSON.parse(body);
    else if (body instanceof FormData) body = { form: true };
    calls.push({ url, method, body });
    if (url.includes("/whatsapp/phone_numbers")) return json(200, { data: numbers, meta: { page: 1, total_pages: 1 } });
    if (url.includes("/whatsapp/conversations")) return json(200, { data: kapsoConversations, paging: { cursors: {}, next: null } });
    if (url.includes("/whatsapp/messages")) {
      const c = new URL(url).searchParams.get("conversation_id") ?? "";
      return json(200, { data: kapsoMessages[c] ?? [], paging: { cursors: {}, next: null } });
    }
    if (url.endsWith("/media")) return json(200, { id: "MEDIA1" });
    if (url.endsWith("/messages") && method === "POST") {
      if (sendAnswer === "throw") throw new Error("socket hang up");
      if (sendAnswer) return json(sendAnswer.status, sendAnswer.body);
      if (onSend) await onSend();
      return json(200, { messages: [{ id: `${nextWamid}.${++seq}` }] });
    }
    return json(404, { error: "no such route in the fake" });
  });
}

const live = (over: Record<string, unknown> = {}) => ({ phone_number_id: "PN1", name: "Mahek", display_phone_number: "+91 91374 66424", display_phone_number_normalized: COMPANY, status: "CONNECTED", is_coexistence: true, meta_app_id: "app1", ...over });

const inboundBody = (wamid: string, over: { conv?: string; phone?: string; name?: string | null; at?: string; text?: string; pn?: string } = {}) => ({
  phone_number_id: over.pn ?? "PN1",
  is_new_conversation: false,
  message: { id: wamid, timestamp: over.at ?? String(Math.floor(Date.now() / 1000)), type: "text", from: over.phone ?? "919820011111", text: { body: over.text ?? "Hi" }, kapso: { direction: "inbound", status: "received", origin: "cloud_api", has_media: false } },
  conversation: { id: over.conv ?? "conv-1", phone_number: over.phone ?? "919820011111", phone_number_id: over.pn ?? "PN1", kapso: { contact_name: over.name === undefined ? "Shree WA" : over.name, last_inbound_at: new Date().toISOString() } },
});

async function post(event: string, body: unknown, key: string, opts: { secret?: string; sign?: boolean } = {}) {
  const raw = JSON.stringify(body);
  const headers: Record<string, string> = { "Content-Type": "application/json", "X-Webhook-Event": event, "X-Idempotency-Key": key };
  if (opts.sign !== false) headers["X-Webhook-Signature"] = signBody(raw, opts.secret ?? SECRET);
  return webhook(new Request("http://x/api/studio/whatsapp/webhook", { method: "POST", headers, body: raw }));
}

async function makeUser(name: string, modules: string[]) {
  const [row] = await db.insert(users).values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\W+/g, "")}-${randomUUID().slice(0, 4)}@test.local`, passwordHash: "x", role: "associate", initials: name.slice(0, 2).toUpperCase() }).returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app: "studio", role: "associate" });
  for (const m of modules) await db.insert(appModuleAccess).values({ id: id("amx"), userId: row.id, app: "studio", module: m });
  return row;
}

let priya: typeof users.$inferSelect;
const sends = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/messages"));

before(() => {
  assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run `npm run test:db` first.");
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table studio_wa_messages, studio_wa_conversations, studio_wa_events, studio_forward_recipients, studio_forwards, studio_poster_shares, studio_posters,
      customer_contacts, whatsapp_dnd_events, notifications, customers, attachment_bytes, audit_log, whatsapp_service_events, app_module_access, app_access, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  resetConnectionCache();
  resetRefreshThrottle();
  calls = [];
  numbers = [live()];
  kapsoConversations = [];
  kapsoMessages = {};
  onSend = null;
  sendAnswer = null;
  nextWamid = "wamid.SENT1";
  seq = 0;
  installFake();
  priya = await makeUser("Priya Sharma", ["studio.inbox", "studio.forward"]);
  /* The founder has WhatsApp sending switched on - every Inbox send now asks. */
  await db.insert(whatsappServiceEvents).values({ id: id("wse"), active: true, changedByName: "Founder" });
  setTestUser(priya);
});

after(async () => {
  setKapsoFetch(null);
  setTestUser(null);
  await db.$client.end();
});

/** A customer who has just written, so their 24-hour window is open. */
async function writer(n: number, over: Record<string, unknown> = {}) {
  const phone = `98200${String(20000 + n)}`;
  const cid = id("cus");
  await db.insert(customers).values({ id: cid, name: `Shop ${n}`, companyName: `Shop ${n}`, phone, city: "Nagpur", kind: "customer", ownerId: priya.id, salesAmId: priya.id, ...over } as never);
  await post("whatsapp.message.received", inboundBody(`wamid.IN${n}`, { conv: `conv-${n}`, phone: `91${phone}` }), `k-${n}`);
  return { cid, phone };
}

const picture = () => sharp({ create: { width: 600, height: 800, channels: 3, background: "#ff8800" } }).png().toBuffer();

async function uploaded(title = "Diwali") {
  const form = new FormData();
  form.set("title", title);
  form.set("file", new File([new Uint8Array(await picture())], "p.png", { type: "image/png" }));
  const res = await uploadRoute(new Request("http://x/api/studio/forwards/upload", { method: "POST", body: form }));
  return ((await res.json()) as { data: { id: string } }).data.id;
}

async function started(customerIds: string[]) {
  const forwardId = await uploaded();
  const r = await startForward({ forwardId, customerIds, caption: "Happy Diwali" });
  assert.ok(r.ok, r.ok ? "" : r.error);
  return forwardId;
}

const outcomes = (r: Awaited<ReturnType<typeof sendForwardToRecipients>>) => (r.ok ? r.data.outcomes : []);
const sentCount = (r: Awaited<ReturnType<typeof sendForwardToRecipients>>) => outcomes(r).filter((o) => o.outcome === "sent").length;
const noLimit = async () => {
  await db.insert(appSettings).values({ key: "whatsapp.contactsPerWeekLimit", value: 0, valueType: "integer", category: "whatsapp", label: "x" }).onConflictDoUpdate({ target: appSettings.key, set: { value: 0 } });
  invalidateConfig();
};

describe("a bulk send reaches the people it should, once", () => {
  test("a list longer than fifty reaches the rest on the next press", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 55; i++) ids.push((await writer(i)).cid);
    const fid = await started(ids);
    assert.equal(sentCount(await sendForwardToRecipients(fid)), 50);
    assert.equal(sentCount(await sendForwardToRecipients(fid)), 5);
    assert.equal(sends().length, 55);
    assert.equal((await sendForwardToRecipients(fid)).ok, false, "nobody is left");
  });

  test("only the ticked people are sent to, and a second press does not send again", async () => {
    const a = await writer(1);
    const b = await writer(2);
    const fid = await started([a.cid, b.cid]);
    const one = (await forwardRecipients(fid)).find((r) => r.customerId === b.cid)!;
    assert.equal(sentCount(await sendForwardToRecipients(fid, [one.id])), 1);
    assert.equal(outcomes(await sendForwardToRecipients(fid, [one.id]))[0]!.outcome, "skipped");
    assert.equal(sends().length, 1);
    assert.equal((await forwardSends([one.id])).get(one.id)!.status, "sent");
    const chat = await openRecipientChat(one.id);
    assert.ok(chat.ok);
    assert.doesNotMatch(chat.ok ? decodeURIComponent(chat.data.href) : "", /Happy/, "no message is written for a picture already sent");
    assert.equal((await forwardRecipients(fid)).find((r) => r.id === one.id)!.status, "pending");
  });

  test("a refused send is never reported as sent, and can be tried again", async () => {
    await noLimit();
    const a = await writer(1);
    const fid = await started([a.cid]);
    sendAnswer = { status: 422, body: { error: "bad number" } };
    assert.equal(outcomes(await sendForwardToRecipients(fid))[0]!.outcome, "failed");
    assert.equal(outcomes(await sendForwardToRecipients(fid))[0]!.outcome, "failed", "pressing again must not say Sent");
    sendAnswer = null;
    assert.equal(sentCount(await sendForwardToRecipients(fid)), 1);
  });

  test("no answer is 'not confirmed': nothing goes again until the sender says it did not arrive", async () => {
    const a = await writer(1);
    const fid = await started([a.cid]);
    const [rec] = await forwardRecipients(fid);
    sendAnswer = "throw";
    await sendForwardToRecipients(fid, [rec!.id]);
    sendAnswer = null;
    const earlier = sends().length;
    assert.equal(outcomes(await sendForwardToRecipients(fid, [rec!.id]))[0]!.outcome, "skipped");
    assert.equal(sends().length, earlier);
    const view = (await forwardSends([rec!.id])).get(rec!.id)!;
    assert.equal(view.status, "unknown");
    const look = await openRecipientChat(rec!.id);
    assert.ok(look.ok, "the chat is how one checks whether it arrived");
    assert.doesNotMatch(look.ok ? decodeURIComponent(look.data.href) : "", /Happy/);
    const other = await makeUser("Rakesh Iyer", ["studio.inbox", "studio.forward"]);
    setTestUser(other);
    assert.equal((await markSendNotArrived(view.messageId)).ok, false, "only the sender may say so");
    setTestUser(priya);
    assert.ok((await markSendNotArrived(view.messageId)).ok);
    assert.equal(sentCount(await sendForwardToRecipients(fid, [rec!.id])), 1);
  });

  test("somebody whose chat was opened by hand goes only when that is said", async () => {
    const a = await writer(1);
    const fid = await started([a.cid]);
    const [rec] = await forwardRecipients(fid);
    assert.ok((await openRecipientChat(rec!.id)).ok);
    assert.equal(outcomes(await sendForwardToRecipients(fid, [rec!.id]))[0]!.outcome, "skipped");
    assert.equal(sends().length, 0);
    assert.equal(sentCount(await sendForwardToRecipients(fid, [rec!.id], { includeOpened: true })), 1);
  });

  test("a picture already sent from the company number is asked about before it is forwarded again", async () => {
    const a = await writer(1);
    const first = await started([a.cid]);
    assert.equal(sentCount(await sendForwardToRecipients(first)), 1);
    const second = await uploaded("Diwali again");
    const res = await startForward({ forwardId: second, customerIds: [a.cid], caption: "" });
    assert.equal(res.ok ? res.data.repeats?.length : 0, 1);
  });
});

describe("who gets nothing", () => {
  test("a deactivated customer is not offered, cannot be added, and is not sent to if closed afterwards", async () => {
    const open = await writer(1);
    const closed = await writer(2, { status: "deactivated" });
    const listed = await searchRecipients("customer", "");
    assert.deepEqual(listed.ok ? listed.data.rows.map((r) => r.id) : [], [open.cid]);
    const fid = await started([open.cid, closed.cid]);
    assert.deepEqual((await db.select().from(studioForwardRecipients)).map((r) => r.customerId), [open.cid]);
    await db.update(customers).set({ status: "deactivated" }).where(eq(customers.id, open.cid));
    assert.match(outcomes(await sendForwardToRecipients(fid))[0]!.reason ?? "", /deactivated/);
    assert.equal(sends().length, 0);
    assert.equal((await makePoster({ customerId: open.cid, templateId: "any", language: "en", showProduct: false })).ok, false);
  });

  test("a reply rings the account's owner once until it is read", async () => {
    const a = await writer(1);
    const from = `91${a.phone}`;
    const bells = () => db.select().from(notifications);
    assert.equal((await bells()).length, 1, "their first message");
    await post("whatsapp.message.received", inboundBody("wamid.R2", { conv: "conv-1", phone: from, text: "rate?" }), "r2");
    assert.equal((await bells()).length, 1, "no second alert while the first is unread");
    assert.deepEqual((await bells()).map((n) => [n.userId, n.href, n.title]), [[priya.id, "/studio/inbox?c=conv-1", "Shop 1 replied on WhatsApp"]]);
    await db.update(notifications).set({ read: true });
    await post("whatsapp.message.received", inboundBody("wamid.R3", { conv: "conv-1", phone: from, text: "hello?" }), "r3");
    assert.equal((await bells()).length, 2);
  });

  test("a Studio send shows on the CRM timeline and is counted there", async () => {
    const a = await writer(1);
    const fid = await started([a.cid]);
    assert.equal(sentCount(await sendForwardToRecipients(fid)), 1);
    const page = await customerTimeline(a.cid, { kind: "WhatsApp" });
    assert.deepEqual(page.entries.map((e) => [e.content, e.meta]), [["Diwali", "Studio · sent"]]);
    assert.equal((await customerTimeline(a.cid)).entries.length, 1);
    const counts = await customerTimelineCounts(a.cid);
    assert.deepEqual([counts.WhatsApp, counts.all], [1, 1]);
  });

  test("a reply that is only STOP puts them on WhatsApp DND with its history and a bell; a sentence containing it does not", async () => {
    const a = await writer(1);
    const from = `91${a.phone}`;
    const dnd = async () => (await db.select({ d: customers.whatsappDnd }).from(customers).where(eq(customers.id, a.cid)))[0]!.d;
    await post("whatsapp.message.received", inboundBody("wamid.S1", { conv: "conv-1", phone: from, text: "machine did not stop" }), "s1");
    assert.equal(await dnd(), false);
    await post("whatsapp.message.received", inboundBody("wamid.S2", { conv: "conv-1", phone: from, text: "STOP." }), "s2");
    assert.equal(await dnd(), true);
    assert.deepEqual((await db.select().from(whatsappDndEvents)).map((e) => e.changedByName), ["Customer reply"]);
    assert.deepEqual((await db.select().from(notifications)).filter((n) => n.title.includes("stop")).map((n) => n.userId), [priya.id]);
    const fid = await uploaded();
    assert.equal((await startForward({ forwardId: fid, customerIds: [a.cid], caption: "" })).ok, false, "nobody left to forward to");
    assert.equal(sends().length, 0);
  });

  test("DND, no usable number and a shared number are left out of a forward, each with its reason", async () => {
    const first = await writer(1);
    const twin = await writer(2, { phone: `0${first.phone}` });
    const dnd = await writer(3, { whatsappDnd: true });
    const fake = await writer(4, { phone: "0000000000" });
    const ids = [first.cid, twin.cid, dnd.cid, fake.cid];
    const preview = await previewForward(ids);
    assert.deepEqual(
      preview.ok ? preview.data.leftOut.map((r) => [r.id, r.reason]) : [],
      [
        [twin.cid, "Same number as Shop 1"],
        [dnd.cid, "Asked not to be messaged on WhatsApp"],
        [fake.cid, "No usable phone number"],
      ],
    );
    await started(ids);
    assert.deepEqual((await db.select().from(studioForwardRecipients)).map((r) => r.customerId), [first.cid]);
  });

  test("records that come to share a number after the list is started get one picture between them", async () => {
    const a = await writer(1);
    const b = await writer(2);
    const fid = await started([a.cid, b.cid]);
    await db.update(customers).set({ phone: a.phone }).where(eq(customers.id, b.cid));
    const res = await sendForwardToRecipients(fid);
    assert.equal(sentCount(res), 1);
    assert.equal(sends().length, 1);
    assert.match(outcomes(res).find((o) => o.outcome === "skipped")!.reason ?? "", /Same number as/);
    const again = await sendForwardToRecipients(fid);
    assert.equal(sends().length, 1, "the next press does not send to the twin either");
    assert.equal(sentCount(again), 0);
  });
});

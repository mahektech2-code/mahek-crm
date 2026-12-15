/**
 * PRODUCT SHARING — a forward of kind `product_share`, sent as the approved `product_sharing` template. Real database,
 * FAKE Kapso: no message is ever really sent. What it proves:
 *
 *   1. it is made only with a catalogue product (and the Inbox), and names the product without its pack;
 *   2. each person gets the template — image header, {{1}} their own name, {{2}} the product — even with no chat yet;
 *   3. nobody is sent a broken template: an empty name is a reason, never a blank;
 *   4. every safeguard still holds: the founder's switch, DND set after the list was made, a staff member's number;
 *   5. a refusal is Failed and can be tried again; Kapso's later "delivered" moves the status;
 *   6. a plain forward is untouched — still free image + caption, still only inside the 24-hour window;
 *   7. a share can be made from a picture uploaded before, which it copies.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import sharp from "sharp";

import { db } from "@/db";
import { appAccess, appModuleAccess, appSettings, customers, products, studioForwards, users, whatsappServiceEvents } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { invalidateConfig, seedConfig } from "@/lib/config/store";
import { createProductShare, searchShareProducts, startForward } from "@/lib/actions/studio-forward";
import { sendForwardToRecipients } from "@/lib/actions/studio-inbox";
import { POST as uploadRoute } from "@/app/api/studio/forwards/upload/route";
import { POST as webhook } from "@/app/api/studio/whatsapp/webhook/route";
import { signBody } from "./domain/inbox-signature";
import { listConversationRows, resetConnectionCache, resetRefreshThrottle } from "./inbox-service";
import { forwardRecipients, forwardSends } from "./forward-service";
import { setKapsoFetch } from "./kapso";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;
const COMPANY = "919137466424";
const SECRET = "test-webhook-secret";
process.env.KAPSO_API_KEY = "test-key";
process.env.KAPSO_WEBHOOK_SECRET = SECRET;

type Call = { url: string; method: string; body: Record<string, unknown> | null };
let calls: Call[] = [];
let sendAnswer: { status: number; body: unknown } | null = null;
let seq = 0;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function installFake() {
  setKapsoFetch(async (url, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ url, method, body });
    if (url.includes("/whatsapp/phone_numbers")) return json(200, { data: [{ phone_number_id: "PN1", name: "Mahek", display_phone_number: "+91 91374 66424", display_phone_number_normalized: COMPANY, status: "CONNECTED", is_coexistence: true, meta_app_id: "app1" }], meta: { page: 1, total_pages: 1 } });
    if (url.endsWith("/media")) return json(200, { id: "MEDIA1" });
    if (url.endsWith("/messages") && method === "POST") {
      if (sendAnswer) return json(sendAnswer.status, sendAnswer.body);
      return json(200, { messages: [{ id: `wamid.SHARE.${++seq}` }] });
    }
    return json(404, { error: "no such route in the fake" });
  });
}

const sends = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/messages")).map((c) => c.body!);
const templates = () => sends().filter((b) => b.type === "template") as { to: string; template: { name: string; language: { code: string }; components: { type: string; parameters: Record<string, unknown>[] }[] } }[];
const bodyValues = (t: ReturnType<typeof templates>[number]) => t.template.components.find((c) => c.type === "body")!.parameters.map((p) => p.text);

async function makeUser(name: string, modules: string[], over: Record<string, unknown> = {}) {
  const [row] = await db.insert(users).values({ id: id("usr"), name, email: `${name.toLowerCase().replace(/\W+/g, "")}-${randomUUID().slice(0, 4)}@test.local`, passwordHash: "x", role: "associate", initials: name.slice(0, 2).toUpperCase(), ...over } as never).returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: row.id, app: "studio", role: "associate" });
  for (const m of modules) await db.insert(appModuleAccess).values({ id: id("amx"), userId: row.id, app: "studio", module: m });
  return row;
}

async function setting(key: string, value: unknown, valueType = "text") {
  await db.insert(appSettings).values({ key, value, valueType, category: "attachments", label: "x" } as never).onConflictDoUpdate({ target: appSettings.key, set: { value } });
  invalidateConfig();
}

let priya: typeof users.$inferSelect;
let productId: string;
let n = 0;

/** A customer who has NEVER written to the company number. */
async function customer(over: Record<string, unknown> = {}) {
  const phone = `98200${String(30000 + ++n)}`;
  const cid = id("cus");
  await db.insert(customers).values({ id: cid, name: `Shop ${n}`, companyName: `Shop ${n}`, contactPerson: `Owner ${n}`, phone, city: "Nagpur", kind: "customer", ownerId: priya.id, salesAmId: priya.id, ...over } as never);
  return { cid, phone };
}

const picture = () => sharp({ create: { width: 600, height: 800, channels: 3, background: "#2266aa" } }).png().toBuffer();

async function upload(fields: Record<string, string>) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set("file", new File([new Uint8Array(await picture())], "p.png", { type: "image/png" }));
  const res = await uploadRoute(new Request("http://x/api/studio/forwards/upload", { method: "POST", body: form }));
  return { status: res.status, json: (await res.json()) as { ok: boolean; error?: string; data?: { id: string } } };
}

async function share(customerIds: string[]) {
  const r = await upload({ title: "PU Thinner launch", kind: "product_share", productId });
  assert.ok(r.json.ok, r.json.error);
  const forwardId = r.json.data!.id;
  const s = await startForward({ forwardId, customerIds, caption: "typed text that must not go" });
  assert.ok(s.ok, s.ok ? "" : s.error);
  return forwardId;
}

const outcomes = (r: Awaited<ReturnType<typeof sendForwardToRecipients>>) => (r.ok ? r.data.outcomes : []);

before(() => assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/, "Run `npm run test:db` first."));

beforeEach(async () => {
  await db.execute(sql`
    truncate table studio_wa_messages, studio_wa_conversations, studio_wa_events, studio_forward_recipients, studio_forwards, studio_poster_shares, studio_posters,
      customer_contacts, whatsapp_dnd_events, notifications, customers, products, attachment_bytes, audit_log, whatsapp_service_events, app_module_access, app_access, users, app_settings
    restart identity cascade
  `);
  invalidateConfig();
  await seedConfig();
  resetConnectionCache();
  resetRefreshThrottle();
  calls = [];
  sendAnswer = null;
  seq = 0;
  installFake();
  priya = await makeUser("Priya Sharma", ["studio.inbox", "studio.forward"]);
  productId = id("prd");
  await db.insert(products).values({ id: productId, name: "PU Thinner - 5 Liter (6 Can/Box)", active: true } as never);
  await db.insert(whatsappServiceEvents).values({ id: id("wse"), active: true, changedByName: "Founder" });
  setTestUser(priya);
});

after(async () => {
  setKapsoFetch(null);
  setTestUser(null);
  await db.$client.end();
});

describe("making a product share", () => {
  test("it names a catalogue product, without the pack, and needs the Inbox", async () => {
    const found = await searchShareProducts("PU Thinner");
    assert.ok(found.ok);
    assert.equal(found.ok && found.data.rows[0]?.name, "PU Thinner");

    assert.equal((await upload({ title: "x", kind: "product_share" })).status, 400, "no product, no share");
    assert.equal((await upload({ title: "x", kind: "product_share", productId: "prd_nope" })).status, 400);
    const made = await upload({ title: "x", kind: "product_share", productId });
    const [row] = await db.select().from(studioForwards).where(eq(studioForwards.id, made.json.data!.id));
    assert.equal(row!.kind, "product_share");
    assert.equal(row!.productName, "PU Thinner");

    const rakesh = await makeUser("Rakesh Iyer", ["studio.forward"]);
    setTestUser(rakesh);
    assert.equal((await upload({ title: "x", kind: "product_share", productId })).status, 403, "Product Sharing sends through the Inbox");
    assert.equal((await upload({ title: "plain" })).status, 200, "a plain forward does not need it");
  });

  test("a picture uploaded before can be shared, as its own copy", async () => {
    const plain = (await upload({ title: "Diwali" })).json.data!.id;
    const r = await createProductShare({ productId, title: "From the Diwali picture", source: { type: "upload", id: plain } });
    assert.ok(r.ok, r.ok ? "" : r.error);
    const [copy] = await db.select().from(studioForwards).where(eq(studioForwards.id, r.ok ? r.data.id : ""));
    const [orig] = await db.select().from(studioForwards).where(eq(studioForwards.id, plain));
    assert.equal(copy!.sha256, orig!.sha256);
    assert.notEqual(copy!.sourceRef, orig!.sourceRef);
    assert.equal(copy!.kind, "product_share");
    assert.equal((await createProductShare({ productId, title: "x", source: { type: "upload", id: "fwd_nope" } })).ok, false);
  });
});

describe("sending a product share", () => {
  test("each person gets the approved template with their own name and the product, without having written", async () => {
    const a = await customer({ contactPerson: "Rahul Sharma" });
    const b = await customer({ contactPerson: null, companyName: "Gupta Colour House" });
    const fid = await share([a.cid, b.cid]);
    const [fwd] = await db.select().from(studioForwards).where(eq(studioForwards.id, fid));
    assert.equal(fwd!.caption, "", "no caption is kept for a template");

    const r = await sendForwardToRecipients(fid);
    assert.deepEqual(outcomes(r).map((o) => o.outcome), ["sent", "sent"]);
    const sent = templates();
    assert.equal(sent.length, 2);
    assert.equal(sends().length, 2, "nothing but the template goes");
    for (const t of sent) {
      assert.equal(t.template.name, "product_sharing");
      assert.equal(t.template.language.code, "en_US");
      const header = t.template.components.find((c) => c.type === "header")!;
      assert.deepEqual(header.parameters, [{ type: "image", image: { id: "MEDIA1" } }]);
    }
    const byTo = new Map(sent.map((t) => [t.to, bodyValues(t)]));
    assert.deepEqual(byTo.get(`91${a.phone}`), ["Rahul Sharma", "PU Thinner"]);
    assert.deepEqual(byTo.get(`91${b.phone}`), ["Gupta Colour House", "PU Thinner"]);

    const recs = await forwardRecipients(fid);
    const status = await forwardSends(recs.map((x) => x.id));
    assert.deepEqual([...status.values()].map((v) => v.status), ["sent", "sent"]);
    assert.equal((await listConversationRows({ scopeIds: null })).rows.length, 2, "each chat appears in the Inbox");
    assert.deepEqual(outcomes(await sendForwardToRecipients(fid)), [], "nobody is sent it twice");
  });

  test("a blank template setting sends nothing", async () => {
    const a = await customer();
    const fid = await share([a.cid]);
    await setting("studio.productShare.template", "");
    const r = await sendForwardToRecipients(fid);
    assert.equal(r.ok, false);
    assert.equal(sends().length, 0);
  });

  test("the safeguards still hold: the founder's switch, DND set later, a staff number", async () => {
    const ok1 = await customer();
    const dnd = await customer();
    const staff = await customer();
    await makeUser("Suresh Staff", [], { phone: staff.phone });
    const fid = await share([ok1.cid, dnd.cid, staff.cid]);
    await db.update(customers).set({ whatsappDnd: true }).where(eq(customers.id, dnd.cid));

    await db.insert(whatsappServiceEvents).values({ id: id("wse"), active: false, changedByName: "Founder", at: new Date(Date.now() + 1000) } as never);
    assert.equal((await sendForwardToRecipients(fid)).ok, false, "switched off: nothing goes");
    assert.equal(sends().length, 0);
    await db.insert(whatsappServiceEvents).values({ id: id("wse"), active: true, changedByName: "Founder", at: new Date(Date.now() + 2000) } as never);

    const byName = new Map(outcomes(await sendForwardToRecipients(fid)).map((o) => [o.name, o]));
    assert.equal(byName.get(`Shop ${n - 2}`)!.outcome, "sent");
    assert.equal(byName.get(`Shop ${n - 1}`)!.outcome, "skipped");
    assert.match(byName.get(`Shop ${n - 1}`)!.reason ?? "", /not to be messaged/);
    assert.equal(byName.get(`Shop ${n}`)!.outcome, "skipped");
    assert.match(byName.get(`Shop ${n}`)!.reason ?? "", /works at Mahek/);
    assert.equal(templates().length, 1);
  });

  test("nobody is sent a blank name", async () => {
    const nameless = await customer({ contactPerson: null, companyName: " ", name: " " });
    const fid = await share([nameless.cid]);
    const [o] = outcomes(await sendForwardToRecipients(fid));
    assert.equal(o!.outcome, "skipped");
    assert.match(o!.reason ?? "", /no name/);
    assert.equal(sends().length, 0);
  });

  test("a refusal is Failed and can be tried again; Kapso's delivered moves the status", async () => {
    await setting("whatsapp.contactsPerWeekLimit", 0, "integer");
    const a = await customer();
    const fid = await share([a.cid]);
    const [rec] = await forwardRecipients(fid);
    sendAnswer = { status: 422, body: { error: "Template parameter mismatch" } };
    const [first] = outcomes(await sendForwardToRecipients(fid));
    assert.equal(first!.outcome, "failed");
    assert.equal((await forwardSends([rec!.id])).get(rec!.id)!.status, "failed");
    sendAnswer = null;
    assert.equal(outcomes(await sendForwardToRecipients(fid))[0]!.outcome, "sent");
    const view = (await forwardSends([rec!.id])).get(rec!.id)!;
    assert.equal(view.status, "sent");

    const wamid = `wamid.SHARE.${seq}`;
    const raw = JSON.stringify({
      phone_number_id: "PN1",
      message: { id: wamid, timestamp: String(Math.floor(Date.now() / 1000)), type: "template", to: `91${a.phone}`, kapso: { direction: "outbound", status: "delivered", origin: "cloud_api", has_media: true } },
      conversation: { id: "conv-share", phone_number: `91${a.phone}`, phone_number_id: "PN1", kapso: { contact_name: "WA name" } },
    });
    const res = await webhook(new Request("http://x/api/studio/whatsapp/webhook", { method: "POST", headers: { "Content-Type": "application/json", "X-Webhook-Event": "whatsapp.message.delivered", "X-Idempotency-Key": "d-share", "X-Webhook-Signature": signBody(raw, SECRET) }, body: raw }));
    assert.equal(res.status, 200);
    assert.equal((await forwardSends([rec!.id])).get(rec!.id)!.status, "delivered");
  });
});

describe("the plain forward is unchanged", () => {
  test("it still sends no template, and only inside the 24-hour window", async () => {
    const a = await customer();
    const made = await upload({ title: "Diwali" });
    const fid = made.json.data!.id;
    const [row] = await db.select().from(studioForwards).where(eq(studioForwards.id, fid));
    assert.equal(row!.kind, "forward");
    assert.equal(row!.productName, null);
    assert.ok((await startForward({ forwardId: fid, customerIds: [a.cid], caption: "Happy Diwali" })).ok);
    const [fwd] = await db.select().from(studioForwards).where(eq(studioForwards.id, fid));
    assert.equal(fwd!.caption, "Happy Diwali", "a plain forward keeps its caption");
    const [o] = outcomes(await sendForwardToRecipients(fid));
    assert.equal(o!.outcome, "skipped");
    assert.match(o!.reason ?? "", /24-hour window/);
    assert.equal(sends().length, 0);
  });
});

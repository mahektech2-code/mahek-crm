/**
 * 2FA on the web: turning it on, the second step's codes, a lost phone.
 * Needs mahekone_test — `npm run test:db`.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, auditLog, sessions, twoFactorChallenges, twoFactorSecrets, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { confirmTwoFactorSetup, newTwoFactorCodes, startTwoFactorSetup, turnOffTwoFactor } from "@/lib/actions/two-factor";
import { resetTwoFactorFor } from "@/lib/actions/people";
import { checkSecondFactor, consumeChallenge, findChallenge, startChallenge, twoFactorOn, twoFactorStatus } from "@/lib/services/two-factor-service";
import { codeForStep, stepAt } from "@/lib/totp";
import { testPhone } from "@/lib/test-phone";

process.env.MBOS_JWT_SECRET ??= "a-test-secret-for-the-vault-key";

type Person = typeof users.$inferSelect;
let person: Person;
let admin: Person;

const make = async (name: string, role: Person["role"]) =>
  (
    await db
      .insert(users)
      .values({ id: `usr_${randomUUID().slice(0, 12)}`, name, email: `${randomUUID().slice(0, 8)}@test.local`, phone: testPhone(), passwordHash: "x", role, initials: "XX" })
      .returning()
  )[0];

/** The code an app would show `ahead` steps from now; each works once, so tests step forward. */
const codeOf = (key: string, ahead = 0) => codeForStep(key.replace(/ /g, ""), stepAt(Date.now()) + ahead);

/** Turns 2FA on and leaves the current step free to use. */
async function turnOn() {
  const s = await startTwoFactorSetup();
  assert.ok(s.ok);
  const c = await confirmTwoFactorSetup(codeOf(s.data.key, -1));
  assert.ok(c.ok, c.ok ? "" : c.error);
  return { key: s.data.key, codes: c.data.codes };
}

before(() => assert.match(process.env.DATABASE_URL ?? "", /mahekone_test/));

beforeEach(async () => {
  await db.execute(sql`truncate table audit_log, sessions, users restart identity cascade`);
  person = await make("Priya Sharma", "associate");
  admin = await make("Vikram Rao", "admin");
  setTestUser(person);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

test("a setup nobody finished changes nothing; the first right code turns it on", async () => {
  const s = await startTwoFactorSetup();
  assert.ok(s.ok);
  assert.equal(await twoFactorOn(person.id), false);
  const wrong = await confirmTwoFactorSetup(codeOf(s.data.key, 5));
  assert.equal(wrong.ok, false);
  assert.equal(await twoFactorOn(person.id), false);

  const right = await confirmTwoFactorSetup(codeOf(s.data.key));
  assert.ok(right.ok);
  assert.equal(right.data.codes.length, 8);
  const st = await twoFactorStatus(person.id);
  assert.ok(st.on && st.codesLeft === 8);

  const [row] = await db.select().from(twoFactorSecrets);
  assert.ok(!JSON.stringify(row).includes(s.data.key.replace(/ /g, "")), "the secret is never stored in the clear");
});

test("a code gets in once, even posted twice together", async () => {
  const { key } = await turnOn();
  const code = codeOf(key);
  const both = await Promise.all([checkSecondFactor(person.id, code), checkSecondFactor(person.id, code)]);
  assert.equal(both.filter((r) => r.ok).length, 1);
});

test("a recovery code gets in once, typed any way", async () => {
  const { codes } = await turnOn();
  const typed = codes[0].toLowerCase().replace("-", " ");
  assert.deepEqual(await checkSecondFactor(person.id, typed), { ok: true, recovery: true });
  assert.equal((await checkSecondFactor(person.id, codes[0])).ok, false);
  const st = await twoFactorStatus(person.id);
  assert.ok(st.on && st.codesLeft === 7);
});

test("wrong codes shut the door, even for a right one, and all at once counts", async () => {
  const { key } = await turnOn();
  const answers = await Promise.all(Array.from({ length: 12 }, () => checkSecondFactor(person.id, codeOf(key, 9))));
  assert.ok(answers.some((a) => !a.ok && /Too many wrong codes/.test(a.error)));
  const right = await checkSecondFactor(person.id, codeOf(key));
  assert.ok(!right.ok && /Too many wrong codes/.test(right.error));
  // The wait over, the count starts again.
  await db.update(twoFactorSecrets).set({ triesSince: new Date(Date.now() - 5 * 3_600_000) });
  assert.ok((await checkSecondFactor(person.id, codeOf(key))).ok);
});

test("once on, every change asks for a code", async () => {
  const { key, codes } = await turnOn();
  assert.equal((await turnOffTwoFactor("")).ok, false);
  assert.equal((await startTwoFactorSetup()).ok, false, "a new phone cannot be connected from an open tab");
  assert.equal((await newTwoFactorCodes("000")).ok, false);
  assert.equal(await twoFactorOn(person.id), true);

  // A new phone: the old one works until the new one has answered.
  const moved = await startTwoFactorSetup(codes[0]);
  assert.ok(moved.ok);
  assert.ok((await checkSecondFactor(person.id, codeOf(key))).ok);
  const done = await confirmTwoFactorSetup(codeOf(moved.data.key, -1));
  assert.ok(done.ok);
  assert.equal((await checkSecondFactor(person.id, codeOf(key, 1))).ok, false, "the old phone is out");
  assert.equal((await checkSecondFactor(person.id, codes[1])).ok, false, "and so are its recovery codes");

  const fresh = await newTwoFactorCodes(codeOf(moved.data.key));
  assert.ok(fresh.ok);
  assert.equal((await checkSecondFactor(person.id, done.data.codes[0])).ok, false);
  assert.ok((await turnOffTwoFactor(fresh.data.codes[0])).ok);
  assert.equal(await twoFactorOn(person.id), false);
});

test("the wait between the two steps works once, expires, and is not a session", async () => {
  const token = await startChallenge(person.id, false, "sign-in-code");
  const found = await findChallenge(token);
  assert.equal(found?.userId, person.id);
  assert.equal(found?.remember, false);
  assert.equal((await db.select().from(sessions)).length, 0);
  assert.equal(await findChallenge("made-up"), null);
  assert.deepEqual((await Promise.all([consumeChallenge(token), consumeChallenge(token)])).sort(), [false, true]);
  assert.equal(await findChallenge(token), null);

  const old = await startChallenge(person.id, true, "sign-in");
  await db.update(twoFactorChallenges).set({ expiresAt: new Date(Date.now() - 1000) });
  assert.equal(await findChallenge(old), null);
});

test("an administrator resets it with a reason, and every session ends", async () => {
  const { codes } = await turnOn();
  await db.insert(sessions).values({ id: randomUUID(), userId: person.id, expiresAt: new Date(Date.now() + 86_400_000) });

  assert.equal((await resetTwoFactorFor(person.id, "lost phone")).ok, false, "not by somebody without the console");
  assert.equal(await twoFactorOn(person.id), true);

  setTestUser(admin);
  await db.insert(appAccess).values({ id: randomUUID(), userId: admin.id, app: "admin", role: "admin" });
  assert.equal((await resetTwoFactorFor(person.id, " ")).ok, false);
  const r = await resetTwoFactorFor(person.id, "Phone lost");
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(await twoFactorOn(person.id), false);
  assert.equal((await checkSecondFactor(person.id, codes[0])).ok, false);
  assert.equal((await db.select().from(sessions).where(eq(sessions.userId, person.id))).length, 0);
  const [row] = await db.select().from(auditLog).where(eq(auditLog.action, "two-factor.reset"));
  assert.equal(row.actorId, admin.id);
});

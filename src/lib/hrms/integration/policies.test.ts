/**
 * The policy register, against a real database through the real handlers:
 * HR adds a policy and publishes versions, only HR may, an employee it applies
 * to acknowledges with their own record, a new version asks again, HR sees who
 * has not, and the audit trail reads it all back.
 *
 *   npm run test:integration
 *
 * Needs `mahekone_test` (npm run test:db). It truncates what it touches.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";

import { db } from "@/db";
import { appAccess, employees, hrmsPolicyAcks, hrmsPolicyVersions, hrmsUserPowers, users } from "@/db/schema";
import { setTestUser } from "@/lib/auth";
import { hrmsContext } from "@/lib/hrms/access";
import {
  acknowledgePolicy,
  createPolicy,
  discardDraft,
  pendingPolicyAcks,
  policyDetail,
  policyRegister,
  publishDraft,
  retirePolicy,
  saveDraft,
} from "@/lib/hrms/services/policies-register";
import { approvalMatrix, auditTrail } from "@/lib/hrms/services/policies-control";
import { testPhone } from "@/lib/test-phone";

const id = (p: string) => `${p}_${randomUUID().slice(0, 12)}`;

async function person(name: string, office: string) {
  const [e] = await db
    .insert(employees)
    .values({
      id: id("emp"),
      rowNumber: 0,
      employeeCode: `E-${Math.floor(Math.random() * 1e6)}`,
      name,
      officeName: office,
      position: "Operator",
      department: "Other",
      status: "active",
      raw: {},
      rowHash: "hrms",
      sheetStatus: "present",
      source: "hrms",
    })
    .returning();
  return e;
}

async function account(name: string, emp: { id: string } | null, powers: string[] = []) {
  const [u] = await db
    .insert(users)
    .values({
      id: id("usr"),
      name,
      email: `${name.toLowerCase().replace(/\s/g, ".")}@pol.test`,
      phone: testPhone(),
      passwordHash: "x",
      role: "associate",
      initials: name.slice(0, 2).toUpperCase(),
      employeeId: emp?.id ?? null,
    })
    .returning();
  await db.insert(appAccess).values({ id: id("aca"), userId: u.id, app: "hrms", role: "associate" });
  if (powers.length) await db.insert(hrmsUserPowers).values(powers.map((power) => ({ userId: u.id, power })));
  return u;
}

async function as(u: typeof users.$inferSelect) {
  setTestUser(u);
  return hrmsContext();
}

let hr: typeof users.$inferSelect;
let ravi: typeof users.$inferSelect;
let raviEmp: typeof employees.$inferSelect;
let sita: typeof users.$inferSelect;
let sitaEmp: typeof employees.$inferSelect;
let policyId = "";
let factoryOnly = "";

before(async () => {
  await db.execute(sql`truncate users, employees, hrms_policies, hrms_policy_versions, hrms_policy_acks, hrms_user_powers, notifications, audit_log restart identity cascade`);
  hr = await account("Hema HR", null, ["hr"]);
  raviEmp = await person("Ravi Patil", "Ambernath");
  ravi = await account("Ravi Patil", raviEmp);
  sitaEmp = await person("Sita Rao", "Bhandup");
  sita = await account("Sita Rao", sitaEmp);
});

after(async () => {
  setTestUser(null);
  await db.$client.end();
});

describe("the register", () => {
  test("only HR adds a policy, and it starts as a decision needed", async () => {
    const refused = await createPolicy(await as(ravi), { title: "Pay dates" });
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok ? refused.code : "", "not_permitted");

    const r = await createPolicy(await as(hr), { title: "Salary advance", summary: "tenure caps on combined outstanding" });
    assert.ok(r.ok, !r.ok ? r.error : "");
    policyId = r.ok ? r.data.id : "";
    const reg = await policyRegister(await as(hr));
    assert.equal(reg.rows[0].status, "decision");
    assert.equal(reg.rows[0].appliesTo, "All locations");
    assert.deepEqual(reg.counts, { signedOff: 0, draft: 0, decision: 1 });
    /* An employee does not see a policy with nothing published. */
    assert.equal((await policyRegister(await as(ravi))).rows.length, 0);
  });

  test("a draft is one row, edited in place, and publishing needs who signed it off", async () => {
    const ctx = await as(hr);
    assert.ok((await saveDraft(ctx, policyId, { body: "Up to two months' salary after a year.", pendingWith: "legal review" })).ok);
    assert.ok((await saveDraft(ctx, policyId, { body: "Up to two months' salary after twelve months of service.", effectiveOn: "2026-12-01", pendingWith: "legal review" })).ok);
    const drafts = await db.select().from(hrmsPolicyVersions).where(sql`policy_id = ${policyId}`);
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].version, null);
    const reg = await policyRegister(ctx);
    assert.equal(reg.rows[0].status, "draft");
    assert.equal(reg.rows[0].draft?.pendingWith, "legal review");

    const bare = await publishDraft(ctx, policyId, { signedBy: "" });
    assert.equal(bare.ok, false);
    assert.equal((await publishDraft(await as(ravi), policyId, { signedBy: "Me" })).ok, false, "an employee cannot publish");
    /* Nothing to acknowledge while it is a draft. */
    assert.deepEqual(await pendingPolicyAcks(raviEmp.id), []);

    const pub = await publishDraft(ctx, policyId, { signedBy: "Management" });
    assert.ok(pub.ok, !pub.ok ? pub.error : "");
    assert.equal(pub.ok ? pub.data.version : 0, 1);
    const after = await policyRegister(ctx);
    assert.equal(after.rows[0].status, "signed_off");
    assert.equal(after.rows[0].live?.version, 1);
    assert.equal(after.rows[0].live?.effectiveOn, "2026-12-01");
    assert.equal(after.rows[0].live?.signedBy, "Management");
    assert.deepEqual(after.rows[0].acks, { done: 0, of: 2 });
  });
});

describe("acknowledgement", () => {
  test("an employee it applies to sees it waiting, acknowledges once, and it leaves their list", async () => {
    const waiting = await pendingPolicyAcks(raviEmp.id);
    assert.equal(waiting.length, 1);
    assert.equal(waiting[0].title, "Salary advance");
    assert.equal(waiting[0].version, 1);

    const ctx = await as(ravi);
    const mine = await policyRegister(ctx);
    assert.equal(mine.manage, false);
    assert.equal(mine.rows.length, 1);
    assert.equal(mine.rows[0].draft, null, "an employee never sees a draft");
    assert.equal(mine.rows[0].mine.ackedAt, null);

    const r = await acknowledgePolicy(ctx, waiting[0].versionId);
    assert.ok(r.ok, !r.ok ? r.error : "");
    const again = await acknowledgePolicy(ctx, waiting[0].versionId);
    assert.ok(again.ok);
    assert.equal((await db.select().from(hrmsPolicyAcks)).length, 1, "twice is one acknowledgement");
    assert.deepEqual(await pendingPolicyAcks(raviEmp.id), []);
    assert.equal((await pendingPolicyAcks(sitaEmp.id)).length, 1);
  });

  test("HR sees who has not acknowledged, them first", async () => {
    const d = await policyDetail(await as(hr), policyId);
    assert.ok(d);
    assert.deepEqual(
      d.people.map((p) => [p.name, Boolean(p.ackedAt)]),
      [
        ["Sita Rao", false],
        ["Ravi Patil", true],
      ],
    );
    assert.equal(d.versions[0].acks, 1);
    /* An employee's view of a policy carries nobody else's acknowledgement. */
    const theirs = await policyDetail(await as(sita), policyId);
    assert.deepEqual(theirs?.people, []);
  });

  test("a new version supersedes the old and asks everybody again", async () => {
    const ctx = await as(hr);
    assert.ok((await saveDraft(ctx, policyId, { body: "Up to three months' salary after two years of service.", effectiveOn: "2027-01-01" })).ok);
    const pub = await publishDraft(ctx, policyId, { signedBy: "Management" });
    assert.ok(pub.ok);
    assert.equal(pub.ok ? pub.data.version : 0, 2);
    const versions = await db.select().from(hrmsPolicyVersions).where(sql`policy_id = ${policyId}`);
    assert.deepEqual(versions.map((v) => `${v.version}:${v.status}`).sort(), ["1:superseded", "2:published"]);
    const waiting = await pendingPolicyAcks(raviEmp.id);
    assert.equal(waiting.length, 1);
    assert.equal(waiting[0].version, 2);
    /* The old acknowledgement cannot be repeated against a replaced version. */
    const old = versions.find((v) => v.version === 1)!;
    const stale = await acknowledgePolicy(await as(sita), old.id);
    assert.equal(stale.ok, false);
    assert.equal(!stale.ok ? stale.code : "", "conflict");
    const reg = await policyRegister(ctx);
    assert.deepEqual(reg.rows[0].acks, { done: 0, of: 2 });
  });

  test("a policy for one office asks only that office, and refuses anybody else", async () => {
    const ctx = await as(hr);
    const r = await createPolicy(ctx, { title: "Factory safety", audienceOffices: ["Ambernath"] });
    assert.ok(r.ok);
    factoryOnly = r.ok ? r.data.id : "";
    assert.ok((await saveDraft(ctx, factoryOnly, { body: "Safety shoes on the floor at all times." })).ok);
    assert.ok((await publishDraft(ctx, factoryOnly, { signedBy: "Factory manager" })).ok);
    const reg = await policyRegister(ctx);
    const row = reg.rows.find((x) => x.id === factoryOnly)!;
    assert.equal(row.appliesTo, "Ambernath");
    assert.deepEqual(row.acks, { done: 0, of: 1 });
    assert.equal((await pendingPolicyAcks(sitaEmp.id)).some((p) => p.policyId === factoryOnly), false);
    assert.equal((await pendingPolicyAcks(raviEmp.id)).some((p) => p.policyId === factoryOnly), true);
    const refused = await acknowledgePolicy(await as(sita), row.live!.id);
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok ? refused.code : "", "not_permitted");
    assert.equal((await policyRegister(await as(sita))).rows.some((x) => x.id === factoryOnly), false, "not shown to somebody it does not apply to");
  });

  test("an account with no employee record cannot acknowledge", async () => {
    const reg = await policyRegister(await as(hr));
    const r = await acknowledgePolicy(await as(hr), reg.rows[0].live!.id);
    assert.equal(r.ok, false);
  });
});

describe("drafts, retiring and the trail", () => {
  test("throwing a draft away leaves the version in force", async () => {
    const ctx = await as(hr);
    assert.ok((await saveDraft(ctx, policyId, { body: "A third version nobody will publish." })).ok);
    assert.ok((await discardDraft(ctx, policyId)).ok);
    const reg = await policyRegister(ctx);
    const row = reg.rows.find((x) => x.id === policyId)!;
    assert.equal(row.draft, null);
    assert.equal(row.live?.version, 2);
  });

  test("a retired policy leaves the register and nobody's list, and needs a reason", async () => {
    const ctx = await as(hr);
    assert.equal((await retirePolicy(ctx, factoryOnly, "no")).ok, false);
    assert.ok((await retirePolicy(ctx, factoryOnly, "Folded into the factory handbook")).ok);
    assert.equal((await policyRegister(ctx)).rows.some((x) => x.id === factoryOnly), false);
    assert.equal((await pendingPolicyAcks(raviEmp.id)).some((p) => p.policyId === factoryOnly), false);
  });

  test("every step is in the HRMS audit trail, by name", async () => {
    const lines = await auditTrail({});
    const actions = lines.map((l) => l.action);
    for (const a of ["hrms.policy.add", "hrms.policy.draft", "hrms.policy.publish", "hrms.policy.acknowledge", "hrms.policy.discardDraft", "hrms.policy.retire"]) assert.ok(actions.includes(a), `${a} is missing`);
    const pub = lines.find((l) => l.action === "hrms.policy.publish" && l.what.includes("Salary advance"));
    assert.ok(pub);
    assert.equal(pub.who, "Hema HR");
    assert.match(pub.change ?? "", /version: v1 → v2/);
    assert.equal(pub.reason, "Signed off by Management");
    const acked = lines.find((l) => l.action === "hrms.policy.acknowledge");
    assert.match(acked?.what ?? "", /Ravi Patil/);
    assert.equal((await auditTrail({ who: ravi.id })).every((l) => l.who === "Ravi Patil"), true);
  });

  test("the approval matrix names who holds each step", async () => {
    const m = await approvalMatrix();
    const pol = m.find((r) => r.what === "Policy")!;
    assert.deepEqual(pol.steps[0][0].holders, ["Hema HR"]);
    const adv = m.find((r) => r.what === "Salary advance")!;
    assert.deepEqual(adv.steps[1][0].holders, [], "nobody holds payroll in this test");
  });
});

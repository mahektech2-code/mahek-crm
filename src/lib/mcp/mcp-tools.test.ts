import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CONNECTOR_NEVER_TABLES, TABLES, connectorTables } from "@/lib/team-ask/catalog";
import { CRM_TABLES } from "@/lib/team-ask/crm-catalog";
import type { Tool } from "./tool";
import { getModule } from "@/lib/modules";
import { defaultConfig } from "@/lib/config/registry";
import { FOLLOW_UP_SETTINGS, HOLDING_SETTINGS, MIX_SETTINGS, REASON_SETTINGS, SCORE_SETTINGS, findRuleFiles, ruleLines, ruleSymbols, settingKeysIn, settingsUsed } from "./explain";
import { LIST_TOOL, READ_TOOL, WRITE_TOOL, askedFor, catalogue, gatewayTools, wrongDoor } from "./gateway";
import { detectUnusual } from "./unusual";
import { countRows, maskLists, maskPhone, refusal, shouldMask, visibleTools, webAppsHeld, type AccessSnapshot, type McpSettings } from "./policy";

/* ---------------------------------------------------------------------------
 * The AI connector's standing rules, read from the source rather than by
 * importing the tools (which would open a database connection).
 * ------------------------------------------------------------------------- */

const DIR = join(process.cwd(), "src/lib/mcp/tools");
const files = readdirSync(DIR).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
const source = Object.fromEntries(files.map((f) => [f, readFileSync(join(DIR, f), "utf8")]));

/** Every `defineTool({ … })` block, cut at the next one. */
function toolBlocks(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  for (const [file, text] of Object.entries(source)) {
    const parts = text.split(/defineTool\(\{/).slice(1);
    for (const p of parts) out.push({ file, text: p });
  }
  return out;
}

test("pay, live location and handsets never reach the connector's SQL views", () => {
  for (const t of ["hrms_salaries", "mbos_positions", "mbos_activity_locations", "mbos_travel_legs", "mbos_devices"]) {
    assert.ok(CONNECTOR_NEVER_TABLES.has(t), t);
  }
  for (const set of [TABLES, CRM_TABLES]) {
    const kept = connectorTables(set).map((t) => t.table);
    for (const never of CONNECTOR_NEVER_TABLES) assert.ok(!kept.includes(never), never);
  }
});

test("no tool reads a table the connector must never share", () => {
  const banned = /\b(mbos_positions|mbosPositions|hrms_salaries|hrmsSalaries|payslip|app_secrets|appSecrets|locker_vault|vault-service|mbos_activity_locations|homePin|home_pin)\b/;
  for (const [file, text] of Object.entries(source)) {
    assert.ok(!banned.test(text), `${file} names something the connector never sends out`);
  }
});

test("every tool has a unique snake_case name, a title, a description and says whether it writes", () => {
  const names = new Set<string>();
  const blocks = toolBlocks();
  assert.ok(blocks.length >= 25, `found ${blocks.length} tools`);
  for (const b of blocks) {
    const name = /name: [`"]([^`"]+)[`"]/.exec(b.text)?.[1];
    assert.ok(name, `${b.file}: a tool without a name`);
    if (!name.includes("${")) {
      assert.match(name, /^[a-z][a-z_]+$/, name);
      assert.ok(!names.has(name), `${name} twice`);
      names.add(name);
    }
    assert.match(b.text, /title: /, `${name}: title`);
    assert.match(b.text, /description:/, `${name}: description`);
    assert.match(b.text, /write: (true|false)/, `${name}: write`);
    assert.match(b.text, /apps: /, `${name}: apps`);
  }
});

test("every write goes through an action the app's own button calls, and checks scope first where the action leaves it to its screen", () => {
  const writes = source["writes.ts"];
  assert.ok(writes, "writes.ts");
  assert.ok(!/from "@\/db"/.test(writes), "a write tool must not write to the database itself");
  for (const b of toolBlocks().filter((x) => /write: true/.test(x.text))) {
    assert.ok(/unwrap\(\s*await [a-zA-Z]+\(/.test(b.text), `${/name: "([^"]+)"/.exec(b.text)?.[1]}: calls an action`);
  }
  const complaint = toolBlocks().find((b) => b.text.includes('name: "raise_complaint"'));
  assert.ok(complaint && /inScope\(/.test(complaint.text), "raise_complaint checks scope: logComplaint does not");
});

test("every customer read checks scope before it reads", () => {
  for (const name of ["get_customer", "customer_statement", "customer_orders", "order_status", "explain_call", "explain_outstanding"]) {
    const b = toolBlocks().find((x) => x.text.includes(`name: "${name}"`));
    assert.ok(b && /inScope\(/.test(b.text), name);
  }
});

test("every tool names the screens it mirrors, for every app it may run in, and every screen exists", () => {
  for (const b of toolBlocks()) {
    const name = /name: [`"]([^`"]+)[`"]/.exec(b.text)?.[1] ?? "?";
    const apps = /apps: (\[[^\]]*\]|BOOK_APPS)/.exec(b.text)?.[1];
    const mods = /modules: (\{[^\n]*\}),\n/.exec(b.text)?.[1];
    assert.ok(apps, `${name}: apps`);
    assert.ok(mods, `${name}: names no screens (modules)`);
    if (apps === "[k.app]") continue;
    const appList = apps === "BOOK_APPS" ? ["crm", "accounts"] : [...apps.matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
    for (const app of appList) {
      assert.match(mods, new RegExp(`\\b${app}: `), `${name}: no screens named for ${app}`);
    }
    for (const key of mods.matchAll(/"([a-z]+\.[A-Za-z.-]+)"/g)) {
      assert.ok(getModule(key[1]), `${name}: ${key[1]} is not a screen`);
    }
  }
});

test("the settings an explanation names are real settings", () => {
  const config = defaultConfig();
  const keys = [...Object.values(REASON_SETTINGS).flat(), ...HOLDING_SETTINGS, ...FOLLOW_UP_SETTINGS, ...SCORE_SETTINGS, ...MIX_SETTINGS];
  for (const k of new Set(keys)) assert.equal(settingsUsed([k], config).length, 1, k);
  assert.deepEqual(settingsUsed(["no.such"], config), []);
});

test("the rule code is for administrators of the Admin Console, and only the files on the list", () => {
  for (const name of ["find_rules", "read_rule"]) {
    const b = toolBlocks().find((x) => x.text.includes(`name: "${name}"`));
    assert.ok(b && /adminOnly: true/.test(b.text) && /apps: \["admin"\]/.test(b.text), name);
  }
  const rules = [{ ...fake("read_rule", ["admin"], false, { admin: "app" }), adminOnly: true }];
  const seen = (level: "associate" | "manager" | "admin") => visibleTools(rules, person({ held: ["admin"], levels: { admin: level }, open: {} }), "read", SETTINGS).length;
  assert.deepEqual([seen("associate"), seen("manager"), seen("admin")], [0, 0, 1]);
  /* An administrator of the CRM alone is not an administrator of the platform. */
  assert.equal(visibleTools(rules, person({ levels: { crm: "admin" } }), "read", SETTINGS).length, 0);

  const listed = JSON.parse(readFileSync(join(process.cwd(), "src/lib/mcp/rule-files.json"), "utf8")) as { file: string; about: string }[];
  assert.equal(new Set(listed.map((f) => f.file)).size, listed.length, "a file twice");
  for (const f of listed) {
    assert.ok(!/(auth(?!ority)|secret|locker|vault|password|session|otp|fraud|key-pool|remote|trail|live-|home-time|dwell|payroll|\.test\.)/.test(f.file), `${f.file} must not be readable`);
    /* A type taken from the schema is gone at runtime; a value is not. */
    const code = readFileSync(join(process.cwd(), f.file), "utf8").replace(/^import type .*$/gm, "");
    assert.ok(!/from "(@\/db"|server-only|[^"]*schema")/.test(code), `${f.file} is not a pure rule file`);
  }
});

test("a rule file is found by what it is about, and read in parts that join up", () => {
  const files = [
    { file: "a/queue.ts", app: "CRM", about: "The Call Log: who to call today", code: 'export function buildQueue() {\n  return config["queue.quietDaysAfterOrder"];\n}\n' },
    { file: "a/leave.ts", app: "HRMS", about: "Leave entitlement", code: "export const leaveLeft = 1;\n// call\n" },
  ];
  assert.equal(findRuleFiles(files, "why is a customer on the call log")[0].file.file, "a/queue.ts");
  assert.equal(findRuleFiles(files, "leave")[0].file.file, "a/leave.ts");
  assert.deepEqual(findRuleFiles(files, "zebra"), []);
  assert.deepEqual(ruleSymbols(files[0].code), [{ name: "buildQueue", line: 1 }]);
  assert.deepEqual(settingKeysIn(files[0].code), ["queue.quietDaysAfterOrder"]);
  const one = ruleLines("a\nb\nc\n", 1, 2);
  assert.deepEqual([one.text, one.next, one.total], ["a\nb", 3, 3]);
  assert.equal(ruleLines("a\nb\nc\n", one.next!, 2).next, null);
});

const fake = (name: string, apps: Tool["apps"], write: boolean, modules: Tool["modules"] = {}): Tool => ({
  name,
  title: name,
  description: name,
  apps,
  modules,
  write,
  input: z.object({}),
  run: async () => ({ summary: "" }),
});

const SETTINGS: McpSettings = {
  enabled: true,
  writesEnabled: true,
  audience: "everyone",
  writesAudience: "everyone",
  writeTools: new Set(["crm_write"]),
};

function person(over: Partial<AccessSnapshot> = {}): AccessSnapshot {
  return {
    userId: "u1",
    accessVersion: 1,
    held: ["crm"],
    levels: { crm: "associate" },
    open: { crm: new Set(["crm.call-log", "crm.customers"]) },
    blocked: false,
    writes: "default",
    ...over,
  };
}

const TOOLS_FAKE = [
  fake("whoami", [], false),
  fake("crm_read", ["crm"], false, { crm: ["crm.customers"] }),
  fake("crm_dues", ["crm"], false, { crm: ["crm.outstanding"] }),
  fake("erp_read", ["erp"], false, { erp: "app" }),
  fake("crm_write", ["crm"], true, { crm: ["crm.call-log"] }),
  fake("crm_write_off", ["crm"], true, { crm: ["crm.call-log"] }),
];
const names = (s: AccessSnapshot, scopes = "read write", settings = SETTINGS) => visibleTools(TOOLS_FAKE, s, scopes, settings).map((v) => v.tool.name);

test("a tool is offered only where the person may open one of its screens", () => {
  assert.deepEqual(names(person()), ["whoami", "crm_read", "crm_write"]);
  assert.deepEqual(names(person({ open: { crm: new Set(["crm.outstanding"]) } })), ["whoami", "crm_dues"], "narrowed to dues only");
  assert.deepEqual(names(person({ held: ["crm", "erp"], levels: { crm: "associate", erp: "associate" }, open: { crm: new Set(), erp: new Set() } })), ["whoami", "erp_read"]);
});

test("a change needs the org switch, this tool switched on, the audience, and the connection's own scope", () => {
  assert.ok(!names(person(), "read").includes("crm_write"), "connected for reading only");
  assert.ok(!names(person(), "read write", { ...SETTINGS, writesEnabled: false }).includes("crm_write"));
  assert.ok(!names(person(), "read write", { ...SETTINGS, writeTools: new Set() }).includes("crm_write"));
  assert.ok(!names(person(), "read write", { ...SETTINGS, writesAudience: "nobody" }).includes("crm_write"));
  assert.ok(!names(person(), "read write", { ...SETTINGS, writesAudience: "managers" }).includes("crm_write"), "an associate under managers-only");
  assert.ok(names(person({ levels: { crm: "manager" } }), "read write", { ...SETTINGS, writesAudience: "managers" }).includes("crm_write"));
  assert.ok(names(person({ writes: "allowed" }), "read write", { ...SETTINGS, writesAudience: "nobody" }).includes("crm_write"), "allowed for this person alone");
  assert.ok(!names(person({ writes: "denied", levels: { crm: "admin" } })).includes("crm_write"), "refused for this person alone");
  assert.ok(!names(person({ writes: "allowed" }), "read write", { ...SETTINGS, writesEnabled: false }).includes("crm_write"), "the org switch beats a person's allowance");
});

test("who may connect: web apps only — never a Salesman App or factory account on its own", () => {
  const on = { enabled: true, audience: "everyone" as const };
  assert.equal(refusal(person(), on), null);
  assert.match(refusal(person({ held: ["field"] }), on) ?? "", /not available/);
  assert.match(refusal(person({ held: ["factory"] }), on) ?? "", /not available/);
  assert.match(refusal(person({ held: ["field", "factory", "connector"] }), on) ?? "", /not available/);
  assert.equal(refusal(person({ held: ["field", "sales"] }), on), null, "MBOS plus a web app is in");
  assert.match(refusal(person({ blocked: true }), on) ?? "", /administrator/);
  assert.match(refusal(person(), { enabled: false, audience: "everyone" }) ?? "", /switched off/);
  assert.match(refusal(person(), { enabled: true, audience: "granted" }) ?? "", /Access screen/);
  assert.equal(refusal(person({ held: ["crm", "connector"] }), { enabled: true, audience: "granted" }), null);
  assert.deepEqual(webAppsHeld(["field", "factory", "connector", "crm"]), ["crm"]);
});

test("phone numbers and emails are hidden in long lists, at any depth, and one record is left alone", () => {
  const list = [
    { name: "A", phone: "9714944352", email: "a.b@shop.in", details: "Pune · +91 97149 44352" },
    { name: "B", phone: "9804117363" },
  ];
  const out = maskLists({ customer: { phone: "9714944352" }, rows: list }, 2) as { customer: { phone: string }; rows: typeof list };
  assert.equal(out.customer.phone, "9714944352", "a single record is as the screen shows it");
  assert.equal(out.rows[0].phone, "97•••••352");
  assert.equal(out.rows[0].email, "a•••@shop.in");
  assert.ok(!out.rows[0].details!.includes("97149 44352"), out.rows[0].details);
  assert.ok(out.rows[0].details!.startsWith("Pune"));
  assert.equal((maskLists(list, 3) as typeof list)[0].phone, "9714944352", "below the threshold");
  /* Not phone numbers: dates, order numbers, codes and amounts pass untouched. */
  const other = Array.from({ length: 3 }, () => ({ date: "2026-12-01", details: "SO-2026-00123 · 27AABCU9603R1ZX · ₹16,53,062 · LR 2026120155 · at 2026-12-01 09:58" }));
  assert.deepEqual(maskLists(other, 2), other);
  const said = maskLists([{ note: "Call 98195 24897 or 09804117363 today" }, { note: "x" }], 2) as { note: string }[];
  assert.ok(!said[0].note.includes("24897") && !said[0].note.includes("117363"), said[0].note);
  assert.equal(maskPhone("12"), "•••");
  assert.equal(shouldMask("associate", "associates"), true);
  assert.equal(shouldMask("manager", "associates"), false);
  assert.equal(shouldMask("admin", "everyone"), true);
  assert.equal(shouldMask("associate", "nobody"), false);
});

test("rows are the records inside lists, at any depth — not words", () => {
  assert.equal(countRows({ rows: [{ a: 1 }, { a: 2 }], tags: ["x", "y"] }), 2);
  assert.equal(countRows({ orders: [{ products: [{ p: 1 }, { p: 2 }] }] }), 3);
  assert.equal(countRows({ summary: "x" }), 0);
});

test("unusual use: five times a usual day past a floor, repeated refusals, a sweep of customers, many places", () => {
  const base = { userId: "u", person: "P", rowsToday: 0, rowsUsual: 0, refusedHour: 0, customersHour: 0, ipsDay: 1 };
  assert.deepEqual(detectUnusual([base]), []);
  assert.deepEqual(detectUnusual([{ ...base, rowsToday: 600, rowsUsual: 100 }]).map((u) => u.kind), ["volume"]);
  assert.deepEqual(detectUnusual([{ ...base, rowsToday: 400, rowsUsual: 10 }]), [], "under the floor");
  assert.deepEqual(detectUnusual([{ ...base, rowsToday: 900, rowsUsual: 300 }]), [], "three times is a busy day");
  assert.deepEqual(detectUnusual([{ ...base, refusedHour: 12, customersHour: 45, ipsDay: 5 }]).map((u) => u.kind), ["probing", "sweep", "places"]);
});

test("the three permanent tools keep the names and inputs already-connected assistants hold", () => {
  const all = gatewayTools(true);
  assert.deepEqual(
    all.map((t) => [t.name, Object.keys(t.inputSchema.properties), t.annotations.readOnlyHint]),
    [
      ["mahekone_tools", ["names"], true],
      ["run_lookup", ["tool", "arguments"], true],
      ["run_change", ["tool", "arguments"], false],
    ],
    "changing one of these makes everybody refresh their assistant",
  );
  assert.deepEqual(gatewayTools(false).map((t) => t.name), [LIST_TOOL, READ_TOOL], "connected for reading only");
  for (const t of all) assert.ok(!Object.values(source).some((text) => text.includes(`name: "${t.name}"`)), `${t.name} is also an ordinary tool`);
});

test("a call through a permanent tool is the named tool's call, and a change never runs through the read-only one", () => {
  assert.deepEqual(askedFor({ name: "stock", arguments: { q: 1 } }), { kind: "run", name: "stock", args: { q: 1 }, expects: null });
  assert.deepEqual(askedFor({ name: READ_TOOL, arguments: { tool: "stock", arguments: { q: 1 } } }), { kind: "run", name: "stock", args: { q: 1 }, expects: "read" });
  assert.deepEqual(askedFor({ name: WRITE_TOOL, arguments: { tool: "log_call", arguments: '{"q":1}' } }), { kind: "run", name: "log_call", args: { q: 1 }, expects: "write" });
  assert.deepEqual(askedFor({ name: READ_TOOL }), { kind: "run", name: "", args: {}, expects: "read" });
  assert.deepEqual(askedFor({ name: LIST_TOOL, arguments: { names: ["stock", 4] } }), { kind: "list", names: ["stock"] });
  const [read, write] = [fake("r", ["crm"], false), fake("w", ["crm"], true)];
  assert.match(wrongDoor(write, "read") ?? "", /changes something/);
  assert.match(wrongDoor(read, "write") ?? "", /only reads/);
  for (const [t, e] of [[read, "read"], [write, "write"], [read, null], [write, null]] as const) assert.equal(wrongDoor(t, e), null);
});

test("the live list is only what this person may use, with a tool's fields when asked for it", () => {
  const visible = visibleTools(TOOLS_FAKE, person(), "read write", SETTINGS);
  const all = catalogue(visible, []).data as { tools: { name: string }[] };
  assert.deepEqual(all.tools.map((t) => t.name), ["whoami", "crm_read", "crm_write"]);
  const some = catalogue(visible, ["crm_write", "erp_read"]);
  assert.match(some.summary, /Not open to this person: erp_read/);
  const one = (some.data as { tools: { name: string; run_with: string; arguments: { type: string } }[] }).tools;
  assert.deepEqual(one.map((t) => [t.name, t.run_with, t.arguments.type]), [["crm_write", WRITE_TOOL, "object"]]);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CONNECTOR_NEVER_TABLES, TABLES, connectorTables } from "@/lib/team-ask/catalog";
import { CRM_TABLES } from "@/lib/team-ask/crm-catalog";
import type { Tool } from "./tool";
import { visibleTools } from "./visibility";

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
  for (const name of ["get_customer", "customer_statement", "customer_orders", "order_status"]) {
    const b = toolBlocks().find((x) => x.text.includes(`name: "${name}"`));
    assert.ok(b && /inScope\(/.test(b.text), name);
  }
});

const fake = (name: string, apps: Tool["apps"], write: boolean): Tool => ({
  name,
  title: name,
  description: name,
  apps,
  write,
  input: z.object({}),
  run: async () => ({ summary: "" }),
});

test("a connection sees reads for the apps the person holds, and writes only when allowed twice over", () => {
  const tools = [fake("whoami", [], false), fake("crm_read", ["crm"], false), fake("erp_read", ["erp"], false), fake("crm_write", ["crm"], true)];
  const names = (held: Parameters<typeof visibleTools>[1], scopes: string, on: boolean) => visibleTools(tools, held, scopes, on).map((v) => v.tool.name);
  assert.deepEqual(names(["crm"], "read write", true), ["whoami", "crm_read", "crm_write"]);
  assert.deepEqual(names(["crm"], "read", true), ["whoami", "crm_read"], "the person did not allow changes");
  assert.deepEqual(names(["crm"], "read write", false), ["whoami", "crm_read"], "changes are switched off");
  assert.deepEqual(names(["erp"], "read write", true), ["whoami", "erp_read"]);
});

test("a tool runs in the first of its apps the person holds", () => {
  const t = fake("book", ["crm", "accounts"], false);
  assert.equal(visibleTools([t], ["accounts", "crm"], "read", false)[0].app, "crm");
  assert.equal(visibleTools([t], ["accounts"], "read", false)[0].app, "accounts");
  assert.equal(visibleTools([t], ["hrms"], "read", false).length, 0);
});

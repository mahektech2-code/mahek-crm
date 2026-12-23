import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/* The status word and reorder date reach the handset as OPTIONAL wire fields:
 * selected in the ONE function the bootstrap and the delta share, and given a
 * column on the handset (else the upsert would drop them, or - worse - an extra
 * column throws). mbos-wire.test.ts pins the column list in general; this pins
 * the three names and the fallback rule. */

const root = join(__dirname, "..", "..");
const server = readFileSync(join(root, "src/lib/services/mbos-service.ts"), "utf8");
const handsetSchema = readFileSync(join(root, "mbos-app/src/db/schema.ts"), "utf8");
const handsetLabel = readFileSync(join(root, "mbos-app/src/lib/account-label.ts"), "utf8");
const handsetLeads = readFileSync(join(root, "mbos-app/src/engines/leads.ts"), "utf8");

test("customersForDevice selects the three optional fields, once, for bootstrap and delta alike", () => {
  const fn = server.slice(server.indexOf("async function customersForDevice"), server.indexOf("async function customersForDevice") + 9000);
  for (const col of ["statusWord", "reorderDueOn", "reorderState"]) {
    assert.match(fn, new RegExp(`as "${col}"`), `${col} is selected in the shared function`);
  }
  assert.match(server, /rows: await customersForDevice\(changed\.map/, "the delta reads the same function");
});

test("the handset has a column for each, so an old or new build never throws on them", () => {
  for (const col of ["statusWord TEXT", "reorderDueOn TEXT", "reorderState TEXT"]) {
    assert.ok(handsetSchema.includes(`ALTER TABLE customers ADD COLUMN ${col};`), `${col} migration`);
  }
});

test("the handset prefers the server's word and reorder answer, and falls back where they are absent", () => {
  assert.match(handsetLabel, /const said = serverStatusWord\(c\);\s*if \(said\) return said;/);
  assert.match(handsetLeads, /if \(c\.statusWord != null\) return c\.reorderState === 'due'/);
  assert.match(handsetLeads, /return reorderState\(c\.lastOrderDate, c\.cycleDays, today\);/);
});

test("the server sends null (keep your own reckoning) for a row it has not computed yet", () => {
  assert.match(server, /const computed = r\.statusWord != null/);
  assert.match(server, /reorderDueOn: !computed \|\| noReorder \? null/);
});

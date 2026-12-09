import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/* ---------------------------------------------------------------------------
 * ONE SHOP, ONE IDENTITY — and the readers are where it broke.
 *
 * A third-party shop is `kind = 'lead'` underneath and keeps its old
 * `lead_stage` on purpose (lifting the mark resumes the ladder). So "has a
 * lead stage" is NOT "is a lead", and every reader that asked only that drew
 * the same shop on Customers and on a lead screen at once — 155 of them on
 * the real book in December 2026, with no single bug to point at: each screen
 * had written its own definition and some forgot the mark.
 *
 * This fails the build when a reader picks leads by stage alone. If you are
 * here because it failed, use one of the shared predicates in
 * `lead-action-window.ts`:
 *   openLead / OPEN_LEAD  — a lead still being worked (every worklist)
 *   notConverted          — not a customer by any of the four facts
 *   everALead             — has been worked as a lead, never a third-party
 *                           shop (the funnel, nurture, won-lead history)
 * or, where stage alone really is the question (a single record's own page,
 * a count of leads ever raised), say so on the line or just above it with
 * `lead-identity-ok: <why>`.
 * ------------------------------------------------------------------------- */

const ROOT = join(process.cwd(), "src");

const STAGE_ONLY = /lead_stage is not null|isNotNull\(customers\.leadStage\)/;
const SHARED = /everALead|notConverted|openLead|OPEN_LEAD|convertedOff|third_party|thirdParty/;
const WINDOW = 15;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

const isComment = (line: string) => /^\s*(\*|\/\/|\/\*|--)/.test(line);

test("every reader that picks leads by stage also applies the identity rule", () => {
  const offenders: string[] = [];
  for (const file of walk(ROOT)) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!STAGE_ONLY.test(line) || isComment(line)) return;
      const near = lines.slice(Math.max(0, i - WINDOW), i + WINDOW + 1).join("\n");
      if (SHARED.test(near)) return;
      const marked = lines.slice(Math.max(0, i - 3), i + 1).some((l) => l.includes("lead-identity-ok:"));
      if (marked) return;
      offenders.push(`${relative(process.cwd(), file)}:${i + 1}  ${line.trim()}`);
    });
  }
  assert.deepEqual(
    offenders,
    [],
    `These pick leads by stage alone, so a third-party or converted shop shows as a lead too.\n` +
      `Use openLead / notConverted / everALead from lead-action-window.ts, or mark the line ` +
      `"lead-identity-ok: <why>":\n  ${offenders.join("\n  ")}`,
  );
});

test("the shared predicates still name the mark", () => {
  const src = readFileSync(join(ROOT, "lib/lead-action-window.ts"), "utf8");
  const body = (name: string) => src.slice(src.indexOf(`export function ${name}`)).split("\n}\n")[0];
  assert.match(body("notConverted"), /third_party/, "notConverted must leave third-party shops out");
  assert.match(body("everALead"), /third_party/, "everALead must leave third-party shops out");
});

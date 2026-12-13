import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { STEP_T } from "@/lib/factory/i18n";
import { STEPS } from "@/lib/factory/types";

/*
 * EVERY STEP THE RULES NAME HAS A SCREEN HERE. The steps of a job are shared
 * with the server; what draws them is this app's own. In December 2026 filling
 * was cut to four steps for the web page alone, and the app went out with a
 * blank third one and no way to save a filling. Read as text, because a screen
 * imports React Native and cannot be loaded here.
 */
test("every step of every job has a name and something that draws it", () => {
  const job = readFileSync(new URL("./screens/job.tsx", import.meta.url), "utf8");
  const form = readFileSync(new URL("./screens/job-form.tsx", import.meta.url), "utf8");
  const table = /^const STEPS.*= \{([^}]*)\};$/m.exec(form)?.[1] ?? "";
  assert.ok(table, "job-form.tsx still holds its table of steps");
  for (const [proc, steps] of Object.entries(STEPS))
    for (const s of steps) {
      assert.ok(STEP_T[s], proc + ": " + s + " has no name");
      const drawn = new RegExp("\\b" + s + ":").test(table) || job.includes('key === "' + s + '" ?');
      assert.ok(drawn, proc + ': nothing draws the step "' + s + '"');
    }
});

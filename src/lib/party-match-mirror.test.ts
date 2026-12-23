import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/*
 * ONE RULE, TWO COPIES. The office and the phone both ask "which shops look like
 * this one", and the phone cannot import from `src/`. So the engine is the same
 * file in both places, and this is what stops them drifting: a pop-up that
 * listed three shops on the phone and five at the desk, for one name, would be
 * a rule nobody could explain.
 */
test("the party-match engine is byte-identical on the handset and at the office", () => {
  const office = readFileSync("src/lib/engines/party-match.ts", "utf8");
  const phone = readFileSync("mbos-app/src/lib/party-match.ts", "utf8");
  assert.equal(office, phone);
});

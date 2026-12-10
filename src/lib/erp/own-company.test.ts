import assert from "node:assert/strict";
import test from "node:test";
import { isOwnCompanyName } from "./own-company";

test("every spelling the Sales Party sheet uses for our own company is ours", () => {
  for (const v of [
    "Mahek Marketing India",
    "MAHEK MARKETING INDIA",
    "Mahek Marekting India",
    "Mahek Maketing India",
    "Mahek Markting India",
    "Mahek marketing India",
    "Mahek Marketing india",
    "Mahek Marketing",
    "Mahek Marketing India Pvt. Ltd.",
    " Mylac ",
  ]) assert.equal(isOwnCompanyName(v), true, v);
});

test("a real party's legal name, and a shop that is merely called Mahek, are not ours", () => {
  for (const v of ["UMA SHANKAR ENTERPRISES", "Mahek Paint House", "Mahek paints & HW", "Mahek Mart", "", null, undefined]) {
    assert.equal(isOwnCompanyName(v), false, String(v));
  }
});

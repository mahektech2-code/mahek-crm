import test from "node:test";
import assert from "node:assert/strict";
import { bulkOffers } from "./bulk-fit";
import type { BulkSpec, ListRow } from "./ui";

/* SFG QC approve has one bulk action per product with a Testing list, and one
   for the products without. All share an id; `only` decides which is drawn. */

const spec = (product: string[], title: string) => ({ id: "qcApprove", l: "QC approve", only: { k: "product", in: product }, prompt: { title, submit: "Approve", fields: [] } }) as BulkSpec;
const bulk = [spec(["M5x4", "M245"], "none"), spec(["M126"], "M126"), spec(["PU Thinner M16"], "PU"), { id: "qcReject", l: "QC reject" } as BulkSpec];
const row = (id: string, product: string) => ({ id, v: { product }, actions: [{ id: "qcApprove", l: "QC approve" }, { id: "qcReject", l: "QC reject" }] }) as unknown as ListRow;
const rows = [row("a", "M126"), row("b", "M126"), row("c", "PU Thinner M16"), row("d", "M5x4"), row("e", "M245")];
const offered = (ids: string[]) => bulkOffers(bulk, rows, ids).map((o) => o.b.prompt?.title ?? o.b.id);

test("one product with a Testing list is offered that product's dialog", () => {
  assert.deepEqual(offered(["a", "b"]), ["M126", "qcReject"]);
  assert.deepEqual(offered(["c"]), ["PU", "qcReject"]);
});

test("products without a Testing list are approved together", () => {
  assert.deepEqual(offered(["d", "e"]), ["none", "qcReject"]);
});

test("a selection that mixes a listed product with anything else is not offered approve", () => {
  assert.deepEqual(offered(["a", "c"]), ["qcReject"]);
  assert.deepEqual(offered(["a", "d"]), ["qcReject"]);
});

test("over rows the page does not hold, one approve stands rather than three", () => {
  assert.deepEqual(offered(["a", "off-page"]).filter((x) => x !== "qcReject"), ["none"]);
});

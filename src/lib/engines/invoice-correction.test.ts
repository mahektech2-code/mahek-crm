import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { creditNoted, invoiceRefOfBill, liveGstPapers, parseInvoiceRef, readDraft, releaseAll, releaseExcess, tallyStillToDo, type PaidLine } from "./invoice-correction";
import { tallyNumberOf } from "./tally-compare";

const line = { id: "l1", orderNo: 5, skuId: "s", qtyCans: 2, ratePaise: 100, discountBp: 0, gstBp: 1800, transportCostPaise: 0 };
const edit = { act: "edit", ref: "erp:5", stamp: "x", customerId: "c", deliveryCustomerId: null, invoiceNo: " A/1 ", invoiceDate: "2026-12-01", lines: [line], amountPaise: null, fileId: null, reason: "wrong", gst: null };
const read = (over: object) => readDraft(JSON.stringify({ ...edit, ...over }));
const paid = (id: string, amount: number, o: Partial<PaidLine> = {}): PaidLine => ({ id, amount, status: "confirmed", creditNote: false, assumed: false, paidAt: "2026-12-01", ...o });

describe("a draft off the wire", () => {
  test("a good one is read, its number trimmed", () => {
    const r = read({});
    assert.ok("draft" in r && r.draft.act === "edit" && r.draft.invoiceNo === "A/1");
  });
  test("each missing or impossible part is named", () => {
    for (const [over, field] of [
      [{ reason: "  " }, "reason"],
      [{ invoiceNo: "" }, "invoiceNo"],
      [{ invoiceDate: "2026-13-45" }, "invoiceDate"],
      [{ customerId: "" }, "customer"],
      [{ lines: [] }, "lines"],
      [{ lines: [{ ...line, qtyCans: 1.5 }] }, "l0"],
      [{ lines: [{ ...line, qtyCans: 0 }] }, "l0"],
      [{ lines: [{ ...line, gstBp: 500 }] }, "l0"],
      [{ lines: [line, line] }, "l1"],
      [{ gst: { kind: "credit_note", reference: " " } }, "gst"],
      [{ ref: "bill:b1", amountPaise: 0 }, "amount"],
    ] as const) {
      const r = read(over);
      assert.ok("error" in r, JSON.stringify(over));
      assert.equal(r.field, field, JSON.stringify(over));
    }
    assert.ok("error" in readDraft("{"));
    assert.ok("error" in readDraft("null"));
    assert.ok("error" in read({ ref: "erp:1 or 1=1" }));
  });
  test("an ERP bill is its order's invoice; any other is itself", () => {
    assert.equal(invoiceRefOfBill({ id: "b1", externalRef: "ERPBILL-77" }), "erp:77");
    assert.equal(invoiceRefOfBill({ id: "b1", externalRef: "SHEETPAY-77" }), "bill:b1");
    assert.deepEqual(parseInvoiceRef("erp:77"), { kind: "erp", orderNo: 77 });
  });
});

describe("the money on the bill", () => {
  test("the newest money leaves first, and one payment is split", () => {
    const p = releaseExcess([paid("old", 500, { paidAt: "2026-11-01" }), paid("new", 700)], 900);
    assert.deepEqual(p, { release: [{ id: "new", amount: 300, whole: false }], trim: [], onAccountPaise: 300 });
  });
  test("an assumed settlement shrinks before anybody's money, and is never a credit", () => {
    const p = releaseExcess([paid("real", 400), paid("sheet", 600, { assumed: true })], 300);
    assert.deepEqual(p, { release: [{ id: "real", amount: 100, whole: false }], trim: [{ id: "sheet", amount: 0 }], onAccountPaise: 100 });
  });
  test("nothing moves while the bill still covers it, and unconfirmed money is not excess", () => {
    assert.deepEqual(releaseExcess([paid("a", 400), paid("b", 900, { status: "reported" })], 400), { release: [], trim: [], onAccountPaise: 0 });
  });
  test("a cancelled bill keeps nothing; only confirmed money is credit", () => {
    const p = releaseAll([paid("a", 400), paid("b", 100, { status: "reported" }), paid("c", 50, { assumed: true })]);
    assert.deepEqual(p.release.map((r) => r.id), ["a", "b"]);
    assert.deepEqual(p.trim, [{ id: "c", amount: 0 }]);
    assert.equal(p.onAccountPaise, 400);
  });
  test("only an issued credit note counts", () => {
    assert.equal(creditNoted([paid("a", 40, { creditNote: true }), paid("b", 9, { creditNote: true, status: "reversed" }), paid("c", 5)]), 40);
  });
});

test("GST papers live on the invoice", () => {
  assert.equal(liveGstPapers(null), null);
  assert.equal(liveGstPapers({ irn: "x", irnCancelled: true, ewayBillNo: "9" }), null);
  assert.equal(liveGstPapers({ irn: "x", irnCancelled: false, ewayBillNo: null }), "an e-invoice");
  assert.equal(liveGstPapers({ irn: null, irnCancelled: false, ewayBillNo: "9" }), "e-way bill 9");
});

describe("whether Tally agrees", () => {
  const v = (number: string, amountPaise = 100, date = "2026-12-01", party = "New") => ({ number, amountPaise, date, party });
  const want = { number: "A/2", date: "2026-12-01", amountPaise: 100, notParty: "Old" };
  test("a cancelled bill has to be gone", () => {
    assert.match(tallyStillToDo({ kind: "cancel", gone: ["A/1"], want: null }, [v("A/1")], 0)!, /Cancel A\/1/);
    assert.equal(tallyStillToDo({ kind: "cancel", gone: ["A/1"], want: null }, [v("A/11")], 0), null);
  });
  test("number, amount, date and party each hold it back", () => {
    const f = { kind: "edit" as const, gone: ["A/1"], want };
    assert.equal(tallyStillToDo(f, [v("A/1")], 0), "Change A/1 to A/2");
    assert.equal(tallyStillToDo(f, [], 0), "A/2 is not in Tally");
    assert.equal(tallyStillToDo(f, [v("A/2", 90, "2026-11-30", "Old"), v("A/1")], 5), "Cancel A/1 · Change the amount · Change the date · Change the party");
    assert.equal(tallyStillToDo(f, [v("A/2", 97)], 5), null);
  });
  test("our own per-order suffix on a shared invoice is the same Tally bill", () => {
    assert.equal(tallyNumberOf("MMI/26-27/1119/ERP1257"), "MMI/26-27/1119");
  });
});

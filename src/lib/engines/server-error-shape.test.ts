import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { MAX_MESSAGE, scrub, sessionIdFromCookie, shapeServerError, shouldRecord } from "./server-error-shape";

function withDigest(message: string, digest: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), { digest }, extra);
}

describe("shapeServerError", () => {
  test("keeps the digest, name, message and stack", () => {
    const s = shapeServerError(withDigest("boom", "1510643428"));
    assert.ok(s);
    assert.equal(s.digest, "1510643428");
    assert.equal(s.name, "Error");
    assert.equal(s.message, "boom");
    assert.match(s.stack ?? "", /boom/);
    assert.equal(s.cause, null);
  });

  test("nothing without a digest — nobody was shown a code", () => {
    assert.equal(shapeServerError(new Error("x")), null);
    assert.equal(shapeServerError("x"), null);
    assert.equal(shapeServerError(null), null);
  });

  test("Next's control flow is not a fault", () => {
    assert.equal(shapeServerError(withDigest("r", "NEXT_REDIRECT;replace;/x;307;")), null);
    assert.equal(shapeServerError(withDigest("n", "NEXT_HTTP_ERROR_FALLBACK;404")), null);
    assert.equal(shapeServerError(withDigest("d", "DYNAMIC_SERVER_USAGE")), null);
  });

  test("a failed query's parameters are never kept", () => {
    const err = withDigest("Failed query: select * from users where phone = $1\nparams: 9820011001", "42", {
      cause: new Error("column users.x does not exist"),
    });
    const s = shapeServerError(err)!;
    assert.doesNotMatch(s.message, /9820011001/);
    assert.match(s.message, /Failed query/);
    assert.doesNotMatch(s.stack ?? "", /9820011001/);
    assert.equal(s.cause, "column users.x does not exist");
  });

  test("long text is cut", () => {
    const s = shapeServerError(withDigest("a".repeat(MAX_MESSAGE * 2), "1"))!;
    assert.equal(s.message.length, MAX_MESSAGE);
    assert.equal(scrub("short", 10), "short");
  });
});

describe("sessionIdFromCookie", () => {
  test("finds the named cookie among others", () => {
    assert.equal(sessionIdFromCookie("a=1; mahekone_session=sess_x; b=2", "mahekone_session"), "sess_x");
    assert.equal(sessionIdFromCookie(["a=1", "mahekone_session=sess_y"], "mahekone_session"), "sess_y");
  });
  test("null when absent or empty", () => {
    assert.equal(sessionIdFromCookie(undefined, "mahekone_session"), null);
    assert.equal(sessionIdFromCookie("mahekone_session_old=x", "mahekone_session"), null);
    assert.equal(sessionIdFromCookie("mahekone_session=", "mahekone_session"), null);
  });
});

describe("shouldRecord", () => {
  test("drops a repeat inside the window, keeps it after", () => {
    const st = { recent: new Map<string, number>(), windowStart: 0, inWindow: 0 };
    assert.equal(shouldRecord(st, "k", 1_000), true);
    assert.equal(shouldRecord(st, "k", 3_000), false);
    assert.equal(shouldRecord(st, "other", 3_000), true);
    assert.equal(shouldRecord(st, "k", 7_000), true);
  });
  test("stops at the ceiling and resumes the next minute", () => {
    const st = { recent: new Map<string, number>(), windowStart: 0, inWindow: 0 };
    const opts = { repeatMs: 5_000, perMinute: 3 };
    assert.equal(shouldRecord(st, "a", 1, opts), true);
    assert.equal(shouldRecord(st, "b", 2, opts), true);
    assert.equal(shouldRecord(st, "c", 3, opts), true);
    assert.equal(shouldRecord(st, "d", 4, opts), false);
    assert.equal(shouldRecord(st, "d", 60_001, opts), true);
  });
});

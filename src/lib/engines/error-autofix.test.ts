import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PROTECTED,
  countsAgainstFix,
  fingerprintOf,
  isProtected,
  kindByRule,
  nextStep,
  normaliseMessage,
  problemTitle,
  readErrorMarker,
  errorMarker,
  routeKeyOf,
  stageOf,
  stableHash,
  type AutofixContext,
  type ProblemState,
} from "./error-autofix";

const H = 3_600_000;
const NOW = 1_800_000_000_000;

function problem(over: Partial<ProblemState> = {}): ProblemState {
  return {
    kind: null,
    kindByPerson: false,
    occurrences: 1,
    people: 0,
    firstSeenAt: NOW - H,
    lastSeenAt: NOW - H,
    diagnosedAt: null,
    confidence: null,
    rebuild: null,
    protected: false,
    issueNumber: null,
    aiFixRequestedAt: null,
    prState: null,
    liveAt: null,
    resolvedAt: null,
    regressedAt: null,
    rebuiltAt: null,
    notifiedAt: null,
    mutedAt: null,
    attempts: 0,
    ...over,
  };
}

function ctx(over: Partial<AutofixContext> = {}, config: Partial<AutofixContext["config"]> = {}): AutofixContext {
  return {
    now: NOW,
    githubConnected: true,
    triagesLeft: 10,
    fixesLeft: 5,
    hitAfterFix: false,
    ...over,
    config: { enabled: true, autoFix: true, autoRebuild: false, minOccurrences: 2, confidenceFloor: 50, maxAttempts: 2, quietHours: 48, ...config },
  };
}

describe("fingerprints survive what changes between occurrences", () => {
  const base = { origin: "server" as const, routePath: "/crm/customers/[id]", path: null, name: "TypeError", cause: null };
  test("different ids, numbers and values are one problem", () => {
    const a = fingerprintOf({ ...base, message: "Cannot read properties of undefined (reading 'name') for cus_ab12cd34ef at 2026-12-15T10:00:00Z" });
    const b = fingerprintOf({ ...base, message: "Cannot read properties of undefined (reading 'phone') for cus_zz99yy88xx at 2026-12-16T11:30:12.123Z" });
    assert.equal(a, b);
  });
  test("a failed query is its verb and table, not its parameters", () => {
    assert.equal(normaliseMessage('Failed query: select "users"."id" from "sessions" inner join users where x = $1\nparams: a,b'), "Failed query: select sessions");
  });
  test("a different route, kind or cause is a different problem", () => {
    const m = "boom";
    const a = fingerprintOf({ ...base, message: m });
    assert.notEqual(a, fingerprintOf({ ...base, routePath: "/erp", message: m }));
    assert.notEqual(a, fingerprintOf({ ...base, origin: "browser", message: m }));
    assert.notEqual(a, fingerprintOf({ ...base, message: m, cause: "column x does not exist" }));
  });
  test("without a route file the address stands in, records made general", () => {
    assert.equal(routeKeyOf("/crm/customers/cus_ab12cd34?tab=x"), "/crm/customers/[…]");
    assert.equal(routeKeyOf("/erp/orders/12345/"), "/erp/orders/[…]");
    const a = fingerprintOf({ ...base, routePath: null, path: "/crm/customers/cus_ab12cd34", message: "x" });
    const b = fingerprintOf({ ...base, routePath: null, path: "/crm/customers/cus_ff00ee11", message: "x" });
    assert.equal(a, b);
  });
  test("the hash is stable and 16 hex", () => {
    assert.equal(stableHash("abc"), stableHash("abc"));
    assert.match(stableHash("abc"), /^[0-9a-f]{16}$/);
    assert.notEqual(stableHash("abc"), stableHash("abd"));
  });
  test("a title says the error and its cause without ids", () => {
    assert.equal(
      problemTitle({ name: "Error", message: 'Failed query: select * from "users" where id = $1', cause: "column users.not_employee does not exist" }),
      "Failed query: select users — column users.not_employee does not exist",
    );
  });
});

describe("kinds a rule can tell", () => {
  const e = (message: string, origin: "server" | "browser" = "server", stack: string | null = null) => ({ origin, name: "Error", message, cause: null, stack });
  test("a tab older than the server", () => {
    assert.equal(kindByRule(e("ChunkLoadError: Loading chunk 123 failed", "browser")), "stale_tab");
    assert.equal(kindByRule(e('Server Action "abc" was not found on the server')), "stale_tab");
  });
  test("the database under strain", () => {
    assert.equal(kindByRule(e("canceling statement due to statement timeout")), "server_strain");
    assert.equal(kindByRule(e("sorry, too many clients already")), "server_strain");
  });
  test("an outside service refusing", () => {
    assert.equal(kindByRule(e("Your credit balance is too low to access the Anthropic API")), "outside_service");
    assert.equal(kindByRule(e("getaddrinfo ENOTFOUND live-mt-server.wati.io")), "outside_service");
  });
  test("browser noise, but only in the browser", () => {
    assert.equal(kindByRule(e("ResizeObserver loop completed with undelivered notifications.", "browser")), "noise");
    assert.equal(kindByRule(e("Script error.", "browser")), "noise");
    assert.equal(kindByRule(e("x", "browser", "at f (chrome-extension://abc/x.js:1:1)")), "noise");
    assert.equal(kindByRule(e("Script error.", "server")), null);
  });
  test("a real code fault is left to the model", () => {
    assert.equal(kindByRule(e("Cannot read properties of undefined (reading 'trim')")), null);
    assert.equal(kindByRule(e("column users.not_employee does not exist")), null);
  });
});

describe("protected screens", () => {
  test("the Live map and location tracking are never Claude's", () => {
    assert.equal(isProtected({ routePath: "/sales/live", path: null, stack: null, message: null }, DEFAULT_PROTECTED), true);
    assert.equal(isProtected({ routePath: "/api/x", path: null, stack: null, message: 'insert into "mbos_positions"' }, DEFAULT_PROTECTED), true);
    assert.equal(isProtected({ routePath: "/crm", path: "/crm", stack: null, message: "x" }, DEFAULT_PROTECTED), false);
  });
});

describe("what happens next", () => {
  test("a first anonymous sighting waits; a second, or a person, is read", () => {
    assert.equal(nextStep(problem(), ctx()).do, "wait");
    assert.equal(nextStep(problem({ occurrences: 2 }), ctx()).do, "read");
    assert.equal(nextStep(problem({ people: 1 }), ctx()).do, "read");
  });
  test("what a rule already knows is read at once, even past the cap — it costs nothing", () => {
    assert.equal(nextStep(problem({ ruleKind: "stale_tab" }), ctx()).do, "read");
    assert.equal(nextStep(problem({ ruleKind: "server_strain" }), ctx({ triagesLeft: 0 })).do, "read");
  });
  test("the daily cap on reads holds", () => {
    assert.equal(nextStep(problem({ people: 1 }), ctx({ triagesLeft: 0 })).do, "wait");
  });
  test("switched off, nothing happens", () => {
    assert.equal(nextStep(problem({ people: 3 }), ctx({}, { enabled: false })).do, "wait");
  });
  test("a sure code bug goes to Claude", () => {
    assert.deepEqual(nextStep(problem({ kind: "code_bug", confidence: 80 }), ctx()), { do: "ask_claude", regression: false });
  });
  test("an unsure one, a protected one, or one past the cap goes to the developer only", () => {
    assert.equal(nextStep(problem({ kind: "code_bug", confidence: 30 }), ctx()).do, "open_issue");
    assert.equal(nextStep(problem({ kind: "code_bug", confidence: 90, protected: true }), ctx()).do, "open_issue");
    assert.equal(nextStep(problem({ kind: "code_bug", confidence: 90 }), ctx({ fixesLeft: 0 })).do, "open_issue");
    assert.equal(nextStep(problem({ kind: "code_bug", confidence: 90 }), ctx({}, { autoFix: false })).do, "open_issue");
  });
  test("a person's code-bug call needs no confidence", () => {
    assert.equal(nextStep(problem({ kind: "code_bug", kindByPerson: true, confidence: 10 }), ctx()).do, "ask_claude");
  });
  test("once asked, or with a fix in review, it waits", () => {
    assert.equal(nextStep(problem({ kind: "code_bug", confidence: 90, aiFixRequestedAt: NOW - H }), ctx()).do, "wait");
    assert.equal(nextStep(problem({ kind: "code_bug", confidence: 90, prState: "open" }), ctx()).do, "wait");
  });
  test("without GitHub, nothing is sent", () => {
    assert.equal(nextStep(problem({ kind: "code_bug", confidence: 90 }), ctx({ githubConnected: false })).do, "wait");
  });
  test("a stale figure is rebuilt only when allowed, else the admins are told", () => {
    assert.deepEqual(nextStep(problem({ kind: "stale_data", rebuild: "outstanding" }), ctx({}, { autoRebuild: true })), { do: "rebuild", figure: "outstanding" });
    assert.equal(nextStep(problem({ kind: "stale_data", rebuild: "outstanding" }), ctx()).do, "tell_admins");
  });
  test("a figure that goes wrong again after its rebuild is a code bug", () => {
    assert.equal(nextStep(problem({ kind: "stale_data", rebuiltAt: NOW - 5 * H, lastSeenAt: NOW - H }), ctx()).do, "escalate_to_code");
  });
  test("outside services and strain tell the admins, once a day while it lasts", () => {
    assert.equal(nextStep(problem({ kind: "outside_service" }), ctx()).do, "tell_admins");
    assert.equal(nextStep(problem({ kind: "server_strain", notifiedAt: NOW - 2 * H, lastSeenAt: NOW - H }), ctx()).do, "wait");
    assert.equal(nextStep(problem({ kind: "server_strain", notifiedAt: NOW - 30 * H, lastSeenAt: NOW - H }), ctx()).do, "tell_admins");
    assert.equal(nextStep(problem({ kind: "server_strain", notifiedAt: NOW - 30 * H, lastSeenAt: NOW - 31 * H }), ctx()).do, "wait");
  });
  test("bad input a person hit is a code bug", () => {
    assert.equal(nextStep(problem({ kind: "bad_input", people: 1 }), ctx()).do, "escalate_to_code");
    assert.equal(nextStep(problem({ kind: "bad_input" }), ctx()).do, "wait");
  });
  test("muted stays muted", () => {
    assert.equal(nextStep(problem({ people: 5, mutedAt: NOW - H }), ctx()).do, "wait");
  });
});

describe("after the fix goes live", () => {
  const live = problem({ kind: "code_bug", confidence: 90, issueNumber: 7, aiFixRequestedAt: NOW - 50 * H, prState: "merged", liveAt: NOW - 49 * H, lastSeenAt: NOW - 60 * H, attempts: 1 });
  test("quiet for the window: resolved", () => {
    assert.equal(nextStep(live, ctx()).do, "resolve");
    assert.equal(nextStep({ ...live, liveAt: NOW - 2 * H }, ctx()).do, "wait");
  });
  test("hit again on a build with the fix: regressed, then Claude again", () => {
    assert.equal(nextStep(live, ctx({ hitAfterFix: true })).do, "regress");
    const back = { ...live, regressedAt: NOW - H, lastSeenAt: NOW - H };
    assert.equal(stageOf(back), "regressed");
    assert.deepEqual(nextStep(back, ctx()), { do: "ask_claude", regression: true });
  });
  test("a resolved problem that comes back is regressed too", () => {
    assert.equal(nextStep({ ...live, resolvedAt: NOW - H }, ctx({ hitAfterFix: true })).do, "regress");
    assert.equal(nextStep({ ...live, resolvedAt: NOW - H }, ctx()).do, "wait");
  });
  test("hits while already regressed do not regress it again", () => {
    const back = { ...live, regressedAt: NOW - H, lastSeenAt: NOW - H, attempts: 2 };
    assert.equal(nextStep(back, ctx({ hitAfterFix: true })).do, "wait");
  });
  test("past the attempts, or protected, a regression waits for a person", () => {
    const back = { ...live, regressedAt: NOW - H, lastSeenAt: NOW - H };
    assert.equal(nextStep({ ...back, attempts: 2 }, ctx()).do, "wait");
    assert.equal(nextStep({ ...back, protected: true }, ctx()).do, "wait");
  });
  test("asked again after the regression, it is with Claude, not regressed", () => {
    const again = { ...live, regressedAt: NOW - 2 * H, aiFixRequestedAt: NOW - H };
    assert.notEqual(stageOf(again), "regressed");
  });
});

describe("stages read in order", () => {
  test("each milestone moves the stage", () => {
    assert.equal(stageOf(problem()), "new");
    assert.equal(stageOf(problem({ kind: "stale_tab" })), "ignored");
    assert.equal(stageOf(problem({ kind: "code_bug", issueNumber: 3 })), "with_developer");
    assert.equal(stageOf(problem({ kind: "code_bug", issueNumber: 3, aiFixRequestedAt: NOW })), "with_claude");
    assert.equal(stageOf(problem({ kind: "code_bug", prState: "open" })), "fix_in_review");
    assert.equal(stageOf(problem({ kind: "code_bug", prState: "closed" })), "fix_not_merged");
    assert.equal(stageOf(problem({ kind: "code_bug", prState: "merged" })), "fix_merged");
    assert.equal(stageOf(problem({ kind: "code_bug", prState: "merged", liveAt: NOW })), "fix_live");
    assert.equal(stageOf(problem({ kind: "code_bug", liveAt: NOW - H, resolvedAt: NOW })), "resolved");
    assert.equal(stageOf(problem({ kind: "outside_service", notifiedAt: NOW })), "told_admins");
  });
});

describe("what counts against a fix", () => {
  const fix = { liveAt: NOW - 10 * H, liveBuild: "bbbbbbbb", buildsBefore: ["aaaaaaaa"] };
  test("any server occurrence after it went live", () => {
    assert.equal(countsAgainstFix({ origin: "server", build: "cccccccc", at: NOW }, fix), true);
    assert.equal(countsAgainstFix({ origin: "server", build: "cccccccc", at: NOW - 11 * H }, fix), false);
  });
  test("a browser only on a build that carries it — an old tab proves nothing", () => {
    assert.equal(countsAgainstFix({ origin: "browser", build: "aaaaaaaa", at: NOW }, fix), false);
    assert.equal(countsAgainstFix({ origin: "browser", build: "bbbbbbbb", at: NOW }, fix), true);
    assert.equal(countsAgainstFix({ origin: "browser", build: "dddddddd", at: NOW }, fix), true);
    assert.equal(countsAgainstFix({ origin: "browser", build: null, at: NOW }, fix), false);
  });
});

describe("the marker", () => {
  test("round-trips", () => {
    assert.deepEqual(readErrorMarker(`x\n${errorMarker(42, "abc1234")}\n`), { ref: "ERR-42", id: 42, build: "abc1234" });
    assert.deepEqual(readErrorMarker(errorMarker(7, null)), { ref: "ERR-7", id: 7, build: null });
    assert.equal(readErrorMarker("nothing"), null);
  });
});

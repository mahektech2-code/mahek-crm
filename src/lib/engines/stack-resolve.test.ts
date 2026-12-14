import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { chunkPathOf, parseStack, repoPathOf, resolveStack, resolvedStackMarkdown } from "../stack-resolve";

/* "AAAA" maps generated 0:0 to source 0, line 0, column 0; ";AACA" the next line to source line 1. */
const MAP = {
  version: 3,
  sources: ["../../../../src/lib/thing.ts"],
  sourcesContent: ["export function a() {\n  return b.c;\n}\n"],
  names: [],
  mappings: "AAAA;AACA",
};

describe("reading a production stack back into the source", () => {
  const stack = [
    "TypeError: Cannot read properties of undefined (reading 'c')",
    "    at a (/app/.next/server/chunks/ssr/x.js:2:1)",
    "    at async Promise.all (index 0)",
    "    at /app/node_modules/next/dist/server/app-render.js:10:5",
  ].join("\n");

  test("frames are parsed, and only chunk frames have a map", () => {
    const frames = parseStack(stack);
    assert.equal(frames.length, 2);
    assert.equal(chunkPathOf(frames[0].file), "chunks/ssr/x.js");
    assert.equal(chunkPathOf(frames[1].file), null);
  });

  test("a chunk frame resolves to the file and line under src/, with the code around it", () => {
    const [f, other] = resolveStack(stack, (c) => (c === "chunks/ssr/x.js" ? (MAP as never) : null));
    assert.equal(f.source, "src/lib/thing.ts");
    assert.equal(f.sourceLine, 2);
    assert.match(f.excerpt ?? "", />\s+2 \|\s+return b\.c;/);
    assert.equal(other.source, null);
    const md = resolvedStackMarkdown("TypeError: x", [f, other]);
    assert.match(md, /at a \(src\/lib\/thing\.ts:2:1\)/);
  });

  test("a sectioned map picks the section the position falls in", () => {
    const sectioned = { version: 3, sources: [], names: [], mappings: "", sections: [{ offset: { line: 0, column: 0 }, map: { ...MAP, sources: ["../src/a.ts"] } }, { offset: { line: 1, column: 0 }, map: { ...MAP, sources: ["../src/b.ts"] } }] };
    const [f] = resolveStack("E\n    at x (/app/.next/server/chunks/y.js:2:1)", () => sectioned as never);
    assert.equal(f.source, "src/b.ts");
    assert.equal(f.sourceLine, 1);
  });

  test("a missing or broken map leaves the frame as it was", () => {
    const [f] = resolveStack("E\n    at x (/app/.next/server/chunks/y.js:1:1)", () => {
      throw new Error("no file");
    });
    assert.equal(f.source, null);
    assert.equal(f.line, 1);
  });

  test("source names from any bundler land under src/", () => {
    assert.equal(repoPathOf("turbopack:///[project]/src/app/page.tsx"), "src/app/page.tsx");
    assert.equal(repoPathOf("../../../../src/lib/x.ts"), "src/lib/x.ts");
    assert.equal(repoPathOf("../../node_modules/next/dist/x.js"), null);
  });
});

/**
 * Resolves the stack in an error issue against the source maps of the build
 * that raised it, for the Claude fix workflow (.github/workflows/claude-fix.yml).
 *
 *   npx tsx scripts/resolve-stack.ts --maps <dir> --body <issue-body.md> --out <context.md>
 *
 * <dir> is the unpacked `server-sourcemaps-<sha>` artifact the deploy keeps:
 * the build's `.next/server` tree, maps only. The stack is read from between
 * the issue's stack markers (lib/engines/error-autofix.ts). Always exits 0 —
 * a stack that cannot be resolved is said so in the output, and the fix goes
 * ahead on the evidence the issue already has.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STACK_END, STACK_START } from "../src/lib/engines/error-autofix";
import { resolveStack, resolvedStackMarkdown } from "../src/lib/stack-resolve";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const maps = arg("maps");
const bodyFile = arg("body");
const out = arg("out");

function main(): string {
  if (!bodyFile || !out) return "_resolve-stack: --body and --out are required._";
  const body = readFileSync(bodyFile, "utf8");
  const start = body.indexOf(STACK_START);
  const end = body.indexOf(STACK_END);
  if (start < 0 || end < start) return "_No stack in the issue to resolve._";
  const stack = body
    .slice(start + STACK_START.length, end)
    .replace(/^\s*```\w*\s*$/gm, "")
    .trim();
  if (!maps || !existsSync(maps)) return "_The source maps for this build were not found (older than the artifact's 30 days, or deployed before they were kept). Work from the route file and the cause._";
  const frames = resolveStack(stack, (chunk) => {
    const file = join(maps, `${chunk}.map`);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  });
  const head = stack.split("\n").find((l) => !/^\s+at\s/.test(l)) ?? "Error";
  return resolvedStackMarkdown(head, frames);
}

const text = main();
if (out) writeFileSync(out, `${text}\n`);
console.log(text);

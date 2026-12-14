import { SourceMap, type SourceMapPayload } from "node:module";

/* ---------------------------------------------------------------------------
 * A PRODUCTION STACK, READ BACK INTO THE SOURCE.
 *
 * The server's code is bundled and minified, so a recorded stack says
 * `/app/.next/server/chunks/ssr/_0_3-ifr._.js:1:20311` — true, and of no use
 * to whoever fixes it. The build writes a source map beside every chunk; the
 * deploy keeps them (outside the image, which they would double) as a GitHub
 * artifact named for the commit, and the fix workflow resolves the issue's
 * stack with them before Claude starts (`scripts/resolve-stack.ts`).
 *
 * Node's own `SourceMap` reads Turbopack's maps, flat or in sections; nothing
 * is installed for it. The loader is passed in, so this is tested without the
 * file system.
 * ------------------------------------------------------------------------- */

export type Frame = { fn: string | null; file: string; line: number; column: number };

export type ResolvedFrame = Frame & {
  /** The source file under the repository root, e.g. `src/lib/queries.ts`, or null when not ours. */
  source: string | null;
  sourceLine: number | null;
  sourceColumn: number | null;
  name: string | null;
  /** A few lines of the source around it, for the first frames of our own. */
  excerpt: string | null;
};

const FRAME = /^\s*at\s+(?:(.*?)\s+\()?((?:\/|[A-Za-z]:\\|file:\/\/|webpack|https?:\/\/)[^)\s]+?):(\d+):(\d+)\)?\s*$/;

export function parseStack(stack: string): Frame[] {
  const out: Frame[] = [];
  for (const line of stack.split("\n")) {
    const m = FRAME.exec(line);
    if (m) out.push({ fn: m[1] ?? null, file: m[2].replace(/^file:\/\//, ""), line: Number(m[3]), column: Number(m[4]) });
  }
  return out;
}

/** `/app/.next/server/chunks/ssr/x.js` → `chunks/ssr/x.js`, the path under `.next/server`. */
export function chunkPathOf(file: string): string | null {
  const m = /\.next\/server\/(.+\.js)$/.exec(file);
  return m ? m[1] : null;
}

type Section = { offset: { line: number; column: number }; map: SourceMapPayload };
type AnyMap = SourceMapPayload & { sections?: Section[] };

/** The flat map that covers a position, and the position inside it. */
function pick(map: AnyMap, line0: number, col0: number): { map: SourceMapPayload; line0: number; col0: number } {
  if (!map.sections?.length) return { map, line0, col0 };
  let chosen = map.sections[0];
  for (const s of map.sections) {
    if (s.offset.line < line0 || (s.offset.line === line0 && s.offset.column <= col0)) chosen = s;
    else break;
  }
  const dl = line0 - chosen.offset.line;
  return { map: chosen.map, line0: dl, col0: dl === 0 ? col0 - chosen.offset.column : col0 };
}

/** `../../../../src/lib/x.ts` or `turbopack:///[project]/src/lib/x.ts` → `src/lib/x.ts`. */
export function repoPathOf(source: string | null | undefined): string | null {
  if (!source) return null;
  const s = decodeURIComponent(source).replace(/^turbopack:\/\/\/?(\[project\]\/)?/, "").replace(/^webpack:\/\/[^/]*\//, "");
  const at = s.search(/(?:^|\/)src\//);
  if (at < 0) return null;
  return s.slice(at).replace(/^\//, "");
}

function excerptOf(content: string | null | undefined, line1: number, around = 3): string | null {
  if (!content) return null;
  const lines = content.split("\n");
  const from = Math.max(1, line1 - around);
  const to = Math.min(lines.length, line1 + around);
  const width = String(to).length;
  const out: string[] = [];
  for (let n = from; n <= to; n++) out.push(`${n === line1 ? ">" : " "} ${String(n).padStart(width)} | ${lines[n - 1]}`);
  return out.join("\n");
}

/**
 * Every frame resolved where a map is found. `loadMap` is given the path under
 * `.next/server` (`chunks/ssr/x.js`) and answers the parsed map or null.
 */
export function resolveStack(stack: string, loadMap: (chunk: string) => AnyMap | null, opts = { excerpts: 4 }): ResolvedFrame[] {
  const cache = new Map<string, AnyMap | null>();
  let excerpts = 0;
  return parseStack(stack).map((f) => {
    const base: ResolvedFrame = { ...f, source: null, sourceLine: null, sourceColumn: null, name: null, excerpt: null };
    const chunk = chunkPathOf(f.file);
    if (!chunk) return base;
    if (!cache.has(chunk)) {
      try {
        cache.set(chunk, loadMap(chunk));
      } catch {
        cache.set(chunk, null);
      }
    }
    const map = cache.get(chunk);
    if (!map) return base;
    try {
      const at = pick(map, f.line - 1, f.column - 1);
      const entry = new SourceMap(at.map).findEntry(at.line0, at.col0) as {
        originalSource?: string;
        originalLine?: number;
        originalColumn?: number;
        name?: string;
      };
      if (!entry?.originalSource) return base;
      const source = repoPathOf(entry.originalSource);
      const line1 = (entry.originalLine ?? 0) + 1;
      let excerpt: string | null = null;
      if (source && excerpts < opts.excerpts) {
        const idx = at.map.sources.indexOf(entry.originalSource);
        excerpt = excerptOf(idx >= 0 ? at.map.sourcesContent?.[idx] : null, line1);
        if (excerpt) excerpts += 1;
      }
      return {
        ...base,
        source: source ?? decodeURIComponent(entry.originalSource),
        sourceLine: line1,
        sourceColumn: (entry.originalColumn ?? 0) + 1,
        name: entry.name ?? null,
        excerpt,
      };
    } catch {
      return base;
    }
  });
}

/** The resolved stack as Markdown for the issue and for Claude. */
export function resolvedStackMarkdown(head: string, frames: ResolvedFrame[]): string {
  const ours = frames.filter((f) => f.source?.startsWith("src/"));
  const lines = [
    "## Resolved stack",
    "",
    "```",
    head,
    ...frames.map((f) =>
      f.sourceLine
        ? `    at ${f.name ?? f.fn ?? "<anonymous>"} (${f.source}:${f.sourceLine}:${f.sourceColumn})`
        : `    at ${f.fn ?? "<anonymous>"} (${f.file}:${f.line}:${f.column})`,
    ),
    "```",
  ];
  if (!ours.length) lines.push("", "_No frame resolved to a file under `src/` — the error was raised inside a library or by Next itself; read the route and the cause._");
  for (const f of ours.filter((x) => x.excerpt)) lines.push("", `**${f.source}:${f.sourceLine}**`, "```ts", f.excerpt!, "```");
  return lines.join("\n");
}

/**
 * WHAT CHANGED, AS ROWS. The store keeps whole lists and maps and replaces them
 * on every change; the phone's database keeps one row for each thing in them.
 * Comparing by reference says which rows to write, so saving one job does not
 * rewrite the other forty, and everything one action changed goes to the disk
 * in one transaction: a job cannot leave the drafts without reaching the queue.
 *
 * PURE, so it is tested without a phone (`diff.test.ts`).
 */

/** One thing to write; `body` null takes the row away. A new row goes to the end; one already there keeps its place. */
export type Write = { kind: string; id: string; body: unknown | null };

/** A list whose order matters (the queue, the loading scans), each item with its own id. */
export function listWrites<T>(kind: string, prev: readonly T[], next: readonly T[], id: (x: T) => string): Write[] {
  if (prev === next) return [];
  const was = new Map(prev.map((x, i) => [id(x), { x, i }]));
  const ids = new Set(next.map(id));
  const gone: Write[] = [...was.keys()].filter((k) => !ids.has(k)).map((k) => ({ kind, id: k, body: null }));
  /* Places are given out by the database and never moved, so anything but "some gone, some changed, some added at the end" is written afresh. */
  let last = -1, added = false, moved = false;
  for (const x of next) {
    const at = was.get(id(x))?.i;
    if (at == null) added = true;
    else if (added || at < last) moved = true;
    else last = at;
  }
  if (moved) return [...[...was.keys()].map((k) => ({ kind, id: k, body: null })), ...next.map((x) => ({ kind, id: id(x), body: x }))];
  return [...gone, ...next.filter((x) => was.get(id(x))?.x !== x).map((x) => ({ kind, id: id(x), body: x }))];
}

/** A map by key: drafts, results, the parts of the floor. */
export function mapWrites<T>(kind: string, prev: Readonly<Record<string, T>>, next: Readonly<Record<string, T>>): Write[] {
  if (prev === next) return [];
  const out: Write[] = [];
  for (const [k, v] of Object.entries(next)) if (v !== undefined && prev[k] !== v) out.push({ kind, id: k, body: v });
  for (const k of Object.keys(prev)) if (prev[k] !== undefined && next[k] === undefined) out.push({ kind, id: k, body: null });
  return out;
}

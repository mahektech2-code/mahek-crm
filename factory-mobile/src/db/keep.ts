import type { FactoryData } from "@/lib/factory/types";
import { save, type LorryOut, type State } from "../model";
import { rt } from "../state/runtime";
import { listWrites, mapWrites, type Write } from "./diff";
import { write } from "./rows";

/** The floor's parts, each with the office's mark where this is still exactly what the office sent. */
function floorWrites(prev: FactoryData | null, next: FactoryData): Write[] {
  const was = (prev ?? {}) as unknown as Record<string, unknown>, now = next as unknown as Record<string, unknown>;
  return mapWrites("floor", was, now).map((w) => (w.body === null ? w : { ...w, body: { v: w.body, tag: rt.floor?.parts[w.id] === w.body ? (rt.floor?.tags[w.id] ?? null) : null } }));
}

/**
 * Whatever one change touched is on the phone's disk before the next thing
 * happens, all of it together.
 */
export function keep(cur: State, prev: State) {
  const me = cur.me?.key ?? null;
  if (!me) return;
  if (prev.me !== cur.me) save(null, "me", cur.me);
  const same = prev.me?.key === me;
  const w: Write[] = [];
  if (cur.db && prev.db !== cur.db) w.push(...floorWrites(same ? prev.db : null, cur.db));
  /* A sign-in brings the person and their work in together: what the last person left in the store is never written under this one's name. */
  if (same) {
    w.push(
      ...listWrites("job", prev.queue, cur.queue, (x) => x.key),
      ...mapWrites("draft", prev.drafts, cur.drafts),
      ...mapWrites("started", prev.started, cur.started),
      ...mapWrites("result", prev.results, cur.results),
    );
  }
  if (write(me, w)) return;
  /* The database is not in use: the whole of what changed, the old way. */
  if (cur.db && prev.db !== cur.db) save(me, "data", cur.db);
  if (!same) return;
  if (prev.queue !== cur.queue) save(me, "queue", cur.queue);
  if (prev.drafts !== cur.drafts) save(me, "drafts", cur.drafts);
  if (prev.started !== cur.started) save(me, "started", cur.started);
  if (prev.results !== cur.results) save(me, "results", cur.results);
}

export function keepScans(me: string, prev: LorryOut[], next: LorryOut[]) {
  if (!write(me, listWrites("scan", prev, next, (x) => x.id))) save(me, "lorry.queue", next.length ? next : null);
}

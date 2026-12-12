import { forget, load, save, type Flow, type LorryOut, type QItem } from "../model";
import type { FactoryData, SubmitResult } from "@/lib/factory/types";
import type { Write } from "./diff";
import { openDb, type SQLiteDatabase } from "./open";

/**
 * THE PHONE'S OWN DATABASE. What a person has done and not yet sent, and the
 * floor as this phone last saw it, one row for each thing, under that
 * person's key.
 *
 * It replaces whole lists written as text under one name each. Two things that
 * cost: every scan rewrote the whole outbox, and a job sent from the drafts to
 * the queue was two writes, with a dead battery able to land between them.
 *
 * WORK IS NEVER LOST TO THE DATABASE. Where it will not open (a full disk, a
 * damaged file) everything goes on being kept the old way, and what an older
 * version of the app left under the old names is brought in once, in one
 * transaction, and only then taken away from there.
 */

const FILE = "factory.db";
const KINDS = { job: "queue", draft: "drafts", started: "started", result: "results", scan: "lorry.queue" } as const;

let opened: SQLiteDatabase | null | undefined;

function db(): SQLiteDatabase | null {
  if (opened !== undefined) return opened;
  opened = null;
  try {
    const d = openDb(FILE);
    if (!d) return opened;
    /* FULL: a scan is on the disk when the beep sounds, not a moment later — a phone here dies of its battery. */
    d.execSync(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS rows (
        person TEXT NOT NULL,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0,
        body TEXT NOT NULL,
        PRIMARY KEY (person, kind, id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS brought_in (person TEXT PRIMARY KEY NOT NULL);
    `);
    opened = d;
  } catch (e) {
    console.warn("[factory db] not opened; keeping work the old way", e);
  }
  return opened;
}

/** Is the phone's database in use? */
export const hasRows = () => db() != null;

function put(d: SQLiteDatabase, person: string, writes: readonly Write[]) {
  for (const w of writes) {
    if (w.body === null) d.runSync("DELETE FROM rows WHERE person = ? AND kind = ? AND id = ?", person, w.kind, w.id);
    else d.runSync(
      `INSERT INTO rows (person, kind, id, seq, body)
       VALUES (?1, ?2, ?3, (SELECT coalesce(max(seq), 0) + 1 FROM rows WHERE person = ?1 AND kind = ?2), ?4)
       ON CONFLICT (person, kind, id) DO UPDATE SET body = excluded.body`,
      person, w.kind, w.id, JSON.stringify(w.body),
    );
  }
}

/** All of them or none of them. False where they could not be written, so the caller keeps them another way. */
export function write(person: string, writes: readonly Write[]): boolean {
  if (!writes.length) return true;
  const d = db();
  if (!d) return false;
  try {
    d.withTransactionSync(() => put(d, person, writes));
    return true;
  } catch (e) {
    console.warn("[factory db] not written", e);
    return false;
  }
}

/** What an older version of the app kept for this person, brought in once. */
function bringIn(d: SQLiteDatabase, person: string) {
  if (d.getFirstSync("SELECT 1 FROM brought_in WHERE person = ?", person)) return;
  const queue = load<QItem[]>(person, KINDS.job, []);
  const scans = load<LorryOut[]>(person, KINDS.scan, []);
  const maps = (["draft", "started", "result"] as const).flatMap((kind) => Object.entries(load<Record<string, unknown>>(person, KINDS[kind], {})).map(([id, body]) => ({ kind, id, body })));
  const floor = load<FactoryData | null>(person, "data", null);
  d.withTransactionSync(() => {
    put(d, person, [
      ...queue.map((x) => ({ kind: "job", id: x.key, body: x })),
      ...scans.map((x) => ({ kind: "scan", id: x.id, body: x })),
      ...maps,
      ...Object.entries(floor ?? {}).map(([id, body]) => ({ kind: "floor", id, body: { v: body, tag: null } })),
    ].filter((w) => w.body != null));
    d.runSync("INSERT INTO brought_in (person) VALUES (?)", person);
  });
  for (const k of [...Object.values(KINDS), "data"]) save(person, k, null);
}

/** Every thing of one kind, in order; null where the database is not in use. */
function read<T>(person: string, kind: string): [string, T][] | null {
  const d = db();
  if (!d) return null;
  try {
    bringIn(d, person);
    return d.getAllSync<{ id: string; body: string }>("SELECT id, body FROM rows WHERE person = ? AND kind = ? ORDER BY seq, id", person, kind).flatMap((r) => {
      try {
        return [[r.id, JSON.parse(r.body) as T] as [string, T]];
      } catch {
        return []; /* one damaged row is not a reason to lose the rest */
      }
    });
  } catch (e) {
    console.warn("[factory db] not read", e);
    return null;
  }
}

export const readJobs = (person: string): QItem[] => read<QItem>(person, "job")?.map((x) => x[1]) ?? load(person, KINDS.job, []);
export const readScans = (person: string): LorryOut[] => read<LorryOut>(person, "scan")?.map((x) => x[1]) ?? load(person, KINDS.scan, []);
const readMap = <T,>(person: string, kind: "draft" | "started" | "result"): Record<string, T> => {
  const r = read<T>(person, kind);
  return r ? Object.fromEntries(r) : load(person, KINDS[kind], {});
};
export const readDrafts = (person: string) => readMap<Flow>(person, "draft");
export const readStarted = (person: string) => readMap<1>(person, "started");
export const readResults = (person: string) => readMap<SubmitResult>(person, "result");

/** The floor as last seen, and the mark the office gave each part of it. */
export function readFloor(person: string): { data: FactoryData | null; tags: Record<string, string> } {
  const r = read<{ v: unknown; tag: string | null }>(person, "floor");
  if (!r) return { data: load<FactoryData | null>(person, "data", null), tags: {} };
  if (!r.length) return { data: null, tags: {} };
  const data = Object.fromEntries(r.map(([k, x]) => [k, x.v])) as unknown as FactoryData;
  /* A floor with a part missing is no floor: the screens read all of it. */
  if (!data.emp || !data.lots || !data.tasks || !data.teams) return { data: null, tags: {} };
  return { data, tags: Object.fromEntries(r.flatMap(([k, x]) => (x.tag ? [[k, x.tag]] : []))) };
}

/** A shared phone's sign-out: everything of theirs but what is waiting to be sent. */
export function forgetPerson(person: string) {
  forget(person);
  try {
    db()?.runSync("DELETE FROM rows WHERE person = ? AND kind NOT IN ('job', 'scan')", person);
  } catch (e) {
    console.warn("[factory db] not cleared", e);
  }
}

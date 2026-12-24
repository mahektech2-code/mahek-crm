import * as SQLite from 'expo-sqlite';
import * as Crypto from 'expo-crypto';
import { MIGRATIONS, SCHEMA_VERSION } from './schema';
import { createSerialiser } from './serialise';
import { runMigrations } from './migrate';

/**
 * One connection, opened once, migrated on open.
 *
 * `user_version` is what makes a handset that skipped two releases arrive at
 * the same schema as one that took every release in turn — the migrations run
 * from wherever it actually is, not from wherever we assume it is.
 */

/** The file's name, in expo-sqlite's default directory. `quarantine.ts` moves it. */
export const DB_NAME = 'mbos.db';

let db: SQLite.SQLiteDatabase | null = null;

/**
 * The IN-FLIGHT open, not just the finished one.
 *
 * This is the whole trick, and getting it wrong is a real bug rather than a
 * tidiness point. Checking only the resolved handle —
 *
 *     if (db) return db;
 *     const handle = await SQLite.openDatabaseAsync('mbos.db');
 *
 * — means every caller that arrives before the first `await` settles sees
 * `null` and opens a connection of its own. Home fires nine queries in one
 * `Promise.all` on mount, the status strip polls two more, and boot adds
 * another: fourteen connections, all running the migration at once, and
 * Android answers with fourteen `NativeDatabase.prepareAsync` NullPointer
 * rejections.
 *
 * Memoising the PROMISE means the fourteenth caller waits on the first
 * caller's open instead of starting a fifteenth.
 */
let opening: Promise<SQLite.SQLiteDatabase> | null = null;

export function openDb(): Promise<SQLite.SQLiteDatabase> {
  if (db) return Promise.resolve(db);

  if (!opening) {
    let opened: SQLite.SQLiteDatabase | null = null;
    opening = (async () => {
      const handle = await SQLite.openDatabaseAsync(DB_NAME);
      opened = handle;
      /*
       * WAIT FOR A LOCK RATHER THAN FAIL ON IT.
       *
       * This is the only connection THIS runtime opens, but it is not the only
       * one the file ever has: a reload starts a new JavaScript runtime while
       * the old one's native connection is still open, and SQLite's default
       * busy timeout is zero — so the first write that met the old
       * connection's lock threw `database is locked` straight away, as an
       * unhandled `NativeStatement.finalizeAsync` rejection on whatever screen
       * was open. Five seconds of waiting turns that into a pause nobody
       * notices. Per connection and never persisted, so it is set on every
       * open, before the migration's own writes.
       */
      await handle.execAsync('PRAGMA busy_timeout = 5000');
      await migrate(handle);
      db = handle;
      return handle;
    })().catch(async (e) => {
      /* A failed open must not poison every later attempt — the next caller
         gets a fresh try rather than this rejection forever. */
      opening = null;
      /* And it lets go of the file. A migration that threw left the native
         connection open, and an open connection is what stops a damaged file
         being moved aside (`quarantine.ts`) or a retry getting its lock. */
      const h = opened as SQLite.SQLiteDatabase | null;
      if (h) await h.closeAsync().catch(() => {});
      throw e;
    });
  }

  return opening;
}

/** For tests and for sign-out, which throws the whole store away. */
export function resetHandle() {
  db = null;
  opening = null;
}

/**
 * CLOSE THE STORE BEFORE THE APP RESTARTS ITSELF.
 *
 * `reloadAsync` replaces the JavaScript and keeps the process, so a write the
 * old runtime was in the middle of stayed open on its native connection — and
 * the new runtime, which opens a connection of its own, met "database is
 * locked" for as long as the app lived. That is what "Mahek MBOS could not
 * open" was on 24 Dec 2026, a few minutes after an over-the-air update.
 *
 * Queued behind any transaction still running, so nothing half-written is cut
 * off, and bounded: a pull that will not finish must not stop a restart.
 */
export async function closeForRestart(waitMs = 4000): Promise<void> {
  const handle = db;
  if (!handle) return;
  const closing = serialiser.run(
    async () => {
      resetHandle();
      await handle.closeAsync();
    },
    (body) => body(),
  );
  await Promise.race([closing.catch(() => {}), new Promise((r) => setTimeout(r, waitMs))]);
}

/** The loop and why it is shaped the way it is live in `./migrate`. */
async function migrate(handle: SQLite.SQLiteDatabase) {
  const userVersion = async () =>
    (await handle.getFirstAsync<{ user_version: number }>('PRAGMA user_version'))?.user_version ?? 0;
  if ((await userVersion()) >= SCHEMA_VERSION) return;

  await runMigrations({ exec: (sql) => handle.execAsync(sql), userVersion }, MIGRATIONS);
}

/* ------------------------------------------------------------ identifiers */

/**
 * A client-generated identifier, minted on the device before anything reaches
 * a server.
 *
 * This is the identity, not a placeholder the server later replaces. It is
 * what lets an offline visit own an offline order that owns an offline
 * payment, with all three referring to each other correctly while none of them
 * exists anywhere but this handset.
 */
export function newId(entity: string): string {
  return `mbos_${entity}_${Crypto.randomUUID()}`;
}

/**
 * A hash of the payload, used in the idempotency key.
 *
 * The key is `<entityId>:<op>:<payloadHash>`, which makes replaying a request
 * whose response we never saw safe — and on a 2G connection in a market that
 * is most of them.
 */
export async function payloadHash(payload: unknown): Promise<string> {
  const json = JSON.stringify(payload);
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, json);
}

/* ------------------------------------------------------------ conveniences */

export async function all<T>(sql: string, params: SQLite.SQLiteBindValue[] = []): Promise<T[]> {
  const handle = await openDb();
  return handle.getAllAsync<T>(sql, params);
}

export async function one<T>(sql: string, params: SQLite.SQLiteBindValue[] = []): Promise<T | null> {
  const handle = await openDb();
  return handle.getFirstAsync<T>(sql, params);
}

export async function run(sql: string, params: SQLite.SQLiteBindValue[] = []): Promise<void> {
  const handle = await openDb();
  await handle.runAsync(sql, params);
}

/**
 * A transaction, and only ever one at a time.
 *
 * Saving a visit is one of these and it matters: the visit, its order, its
 * payment, its reminder, its timeline event and its queue items either all
 * land or none do. A half-saved visit is how field data goes wrong in a way
 * nobody can reconstruct afterwards.
 *
 * The serialising is not optional. There is a single SQLite connection and no
 * nested transactions, so two async flows opening one on the same handle throw
 * `cannot start a transaction within a transaction` — and then `cannot
 * rollback - no transaction is active` as the loser unwinds, which reads like
 * an unrelated second bug and is really the wreckage of the first. Signing in
 * causes exactly that: the pull opens one while the background sync, started a
 * moment earlier, opens its own. See `serialise.test.ts`.
 */
const serialiser = createSerialiser();

export async function tx<T>(fn: (h: SQLite.SQLiteDatabase) => Promise<T>): Promise<T> {
  const handle = await openDb();
  /* `withTransactionAsync` resolves to void, so the result is carried out in a
     closure rather than through the return — losing it silently is exactly the
     kind of bug a cast would have hidden. */
  return serialiser.run(
    () => fn(handle),
    (body) => handle.withTransactionAsync(body),
  );
}

/** Small key/value store for cursors, the device id and the session. */
export async function getKv(key: string): Promise<string | null> {
  const row = await one<{ value: string }>('SELECT value FROM kv WHERE key = ?', [key]);
  return row?.value ?? null;
}

export async function setKv(key: string, value: string): Promise<void> {
  await run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
}

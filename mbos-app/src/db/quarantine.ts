import * as SQLite from 'expo-sqlite';
import {
  FileSystemUploadType,
  deleteAsync,
  documentDirectory,
  getInfoAsync,
  makeDirectoryAsync,
  moveAsync,
  readDirectoryAsync,
  uploadAsync,
} from 'expo-file-system/legacy';
import { DB_NAME, resetHandle } from './index';

/**
 * A DAMAGED STORE IS MOVED ASIDE, NEVER DELETED — and then sent to the office.
 *
 * When SQLite says `mbos.db` is no longer a database it can read, no retry
 * reads it (see `engines/boot-failure.ts`). The phone moves the file — with
 * its `-wal` and `-shm` companions, which belong to it and would be replayed
 * into a fresh file of the same name — into `mbos-broken/`, and starts a new
 * one. A sign-in fills the new one from the server.
 *
 * Whatever had not been sent is still in the moved file: the queue, a visit, a
 * collection. So the moved file is uploaded (`flushSalvage`, at the end of
 * every sync, signed in) to `/api/mbos/salvage`, and deleted from the phone
 * only once the server has it. Until then it waits, costing storage rather
 * than anybody's work.
 */

const BROKEN_DIR = `${documentDirectory ?? ''}mbos-broken/`;
/** Three damaged stores on one phone is a phone, not a file; older copies go. */
const KEEP = 2;
/** The server refuses more; a store this size is mostly the trail anyway. */
export const SALVAGE_MAX_BYTES = 60 * 1024 * 1024;

function asUri(path: string): string {
  return path.startsWith('file://') ? path : `file://${path}`;
}

function dbDir(): string {
  const dir = String(SQLite.defaultDatabaseDirectory ?? '');
  return asUri(dir.endsWith('/') ? dir : `${dir}/`);
}

export type Quarantined = { name: string; bytes: number };

/** Move the store aside. Null when there was nothing to move. Throws only if
    the move itself failed — the caller then shows the failure screen. */
export async function quarantineDatabase(now = Date.now()): Promise<Quarantined | null> {
  resetHandle();
  const source = `${dbDir()}${DB_NAME}`;
  const info = await getInfoAsync(source);
  if (!info.exists) return null;

  await makeDirectoryAsync(BROKEN_DIR, { intermediates: true }).catch(() => {});
  const name = `mbos-${now}.db`;
  await moveAsync({ from: source, to: `${BROKEN_DIR}${name}` });
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const side = `${source}${suffix}`;
    if ((await getInfoAsync(side)).exists) {
      await moveAsync({ from: side, to: `${BROKEN_DIR}${name}${suffix}` }).catch(() =>
        deleteAsync(side, { idempotent: true }),
      );
    }
  }
  await prune();
  return { name, bytes: 'size' in info && typeof info.size === 'number' ? info.size : 0 };
}

async function storedCopies(): Promise<string[]> {
  try {
    return (await readDirectoryAsync(BROKEN_DIR)).filter((f) => /^mbos-\d+\.db$/.test(f)).sort();
  } catch {
    return [];
  }
}

async function remove(name: string): Promise<void> {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    await deleteAsync(`${BROKEN_DIR}${name}${suffix}`, { idempotent: true }).catch(() => {});
  }
}

async function prune(): Promise<void> {
  const copies = await storedCopies();
  for (const name of copies.slice(0, Math.max(0, copies.length - KEEP))) await remove(name);
}

let flushing = false;

/**
 * Send every moved-aside store to the office, and forget the ones it has.
 * Quiet on every failure: no signal, signed out, a server without the route —
 * the file simply waits for the next sync. The `-wal` beside it is sent too
 * when there is one, because the last writes before the damage live there.
 */
export async function flushSalvage(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    const copies = await storedCopies();
    if (!copies.length) return;
    const api = await import('../sync/api');
    const token = await api.accessToken();
    if (!token) return;
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
      'x-mbos-device': await api.deviceId(),
      'x-mbos-app-version': api.versionHeader(),
    };
    for (const name of copies) {
      let sentAll = true;
      for (const suffix of ['', '-wal']) {
        const uri = `${BROKEN_DIR}${name}${suffix}`;
        const info = await getInfoAsync(uri);
        if (!info.exists) continue;
        const size = 'size' in info && typeof info.size === 'number' ? info.size : 0;
        /* Too big to send is kept and said, never silently dropped. */
        if (size > SALVAGE_MAX_BYTES) {
          sentAll = false;
          continue;
        }
        const res = await uploadAsync(`${api.BASE}/api/mbos/salvage`, uri, {
          httpMethod: 'POST',
          uploadType: FileSystemUploadType.BINARY_CONTENT,
          headers: { ...headers, 'x-mbos-salvage-name': `${name}${suffix}` },
        }).catch(() => null);
        if (!res || res.status < 200 || res.status >= 300) {
          sentAll = false;
          break;
        }
      }
      if (sentAll) await remove(name);
    }
  } catch {
    /* See the header. */
  } finally {
    flushing = false;
  }
}

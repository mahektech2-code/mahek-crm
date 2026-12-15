/**
 * WHAT TO DO WHEN THE PHONE'S STORAGE WILL NOT OPEN AT START-UP.
 *
 * Pure: the error text and how far the phone has already got in, and nothing
 * else. `state/boot.tsx` does what this answers.
 *
 * "Mahek MBOS could not open" used to be a dead end. It said the error, offered
 * "Try again", and the error went nowhere: the crash log lives in the very
 * database that would not open, and it is sent by the sync that never starts.
 * So the office heard only when a salesman phoned in, and the only repair was
 * one nobody in the field could do. This decides the repair the phone can do
 * for itself:
 *
 * - **busy** — another connection's lock, a native call refused while the
 *   runtime was still starting. These clear by themselves: retry, after a
 *   pause, a few times.
 * - **damaged** — SQLite says the file is not a database it can read. No
 *   number of retries reads it. The file is moved aside (KEPT, never deleted —
 *   anything not yet sent is still inside it, and it is uploaded for the office
 *   to recover) and the phone starts on a fresh one, which a sign-in fills
 *   from the server.
 * - **full** — no space left. A fresh database would fail the same way, and
 *   moving the old one aside frees nothing; only the salesman clearing space
 *   does. Said in those words.
 * - **other** — anything else, most likely a fault in our own code (a
 *   migration a new build got wrong). Retried, then shown and reported, and
 *   NOT repaired by starting fresh: a fresh database runs the same broken
 *   migration, and the salesman would lose his signed-in day for nothing. The
 *   report goes to the office's error loop, and the fix comes as an update.
 *
 * An I/O error is ambiguous — a dying WAL file, or a moment's storage hiccup —
 * so it is retried first and treated as damage only when the retries fail.
 */

export type BootFailureKind = 'busy' | 'damaged' | 'io' | 'full' | 'other';

export type BootStep =
  | { action: 'retry'; afterMs: number }
  | { action: 'quarantine' }
  | { action: 'show'; kind: BootFailureKind };

/** How many times start-up is tried again by itself before anything else. */
export const BOOT_RETRIES = 2;

const DAMAGED = /malformed|file is not a database|not a database|file is encrypted|SQLITE_CORRUPT|SQLITE_NOTADB|database corrupt/i;
const FULL = /disk is full|database or disk is full|SQLITE_FULL|no space left|ENOSPC/i;
const IO = /disk i\/o error|SQLITE_IOERR|SQLITE_CANTOPEN|unable to open database/i;
const BUSY =
  /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED|NullPointerException|has been rejected|prepareAsync|cannot start a transaction within a transaction/i;

export function classifyBootFailure(message: string): BootFailureKind {
  /* Order matters: "database or disk is full" must not read as damage, and a
     corrupt file can also surface as an I/O error on the way out. */
  if (FULL.test(message)) return 'full';
  if (DAMAGED.test(message)) return 'damaged';
  if (IO.test(message)) return 'io';
  if (BUSY.test(message)) return 'busy';
  return 'other';
}

/**
 * The next step, given the failure and the phone's progress so far.
 *
 * `attempt` counts the automatic retries already made for this launch (0 on
 * the first failure). `quarantined` is true once this launch has already moved
 * a database aside: if the FRESH one fails too, the file was never the
 * problem, and moving another aside would only throw away the new one.
 */
export function nextBootStep(message: string, attempt: number, quarantined: boolean): BootStep {
  const kind = classifyBootFailure(message);
  if (kind === 'full') return { action: 'show', kind };
  if (kind === 'damaged') return quarantined ? { action: 'show', kind } : { action: 'quarantine' };
  if (attempt < BOOT_RETRIES) return { action: 'retry', afterMs: 1500 * (attempt + 1) };
  if (kind === 'io' && !quarantined) return { action: 'quarantine' };
  return { action: 'show', kind };
}

/** What the failure screen says under its heading, by kind. */
export function bootFailureAdvice(kind: BootFailureKind): string {
  switch (kind) {
    case 'full':
      return 'This phone has no storage space left. Delete some photos, videos or unused apps, then tap Try again.';
    case 'damaged':
    case 'io':
      return 'The storage on this phone could not be repaired. The office has been told. Restart the phone and tap Try again.';
    case 'busy':
    case 'other':
      return 'The office has been told and is fixing it. Nothing you saved has been deleted. Tap Try again, or restart the phone.';
  }
}

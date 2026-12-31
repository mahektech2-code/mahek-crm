import { all, getKv, newId, one, run, setKv } from '../db';

/**
 * In-app notifications.
 *
 * They live in the local store like everything else, so a rejection raised
 * while the handset was offline is waiting on the screen whether or not a push
 * ever arrived. Push and in-app run in parallel; neither is the other's
 * fallback.
 */

export type Notification = {
  id: string;
  title: string;
  body: string;
  kind: 'danger' | 'amber' | 'success' | 'neutral';
  href: string | null;
  priority: number;
  acknowledged: number;
  readAt: number | null;
  createdAt: number;
};

export async function notify(args: {
  title: string;
  body: string;
  kind?: Notification['kind'];
  href?: string;
  /** Stored for the office; nothing on the phone repeats on it yet. */
  priority?: number;
}): Promise<string> {
  const id = newId('notif');
  await run(
    `INSERT INTO notifications (id, title, body, kind, href, priority, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, args.title, args.body, args.kind ?? 'neutral', args.href ?? null, args.priority ?? 0, Date.now()],
  );
  return id;
}

/*
 * ONE CLOCK FOR BOTH KINDS OF ROW.
 *
 * The office's rows have arrived with `createdAt` as an ISO string and the
 * phone's own as epoch milliseconds, and SQLite sorts every TEXT value above
 * every INTEGER — so every office row sat above every local one whatever its
 * time, and a fresh "Order not accepted" could fall past the hundred-row cap.
 * The pull now writes milliseconds; this reads either, so rows already on a
 * phone sort correctly too.
 */
const CREATED_MS = `CASE WHEN typeof(createdAt) = 'text'
       THEN CAST(ROUND((julianday(createdAt) - 2440587.5) * 86400000) AS INTEGER)
       ELSE createdAt END`;

export async function listNotifications(): Promise<Notification[]> {
  return all<Notification>(
    `SELECT id, title, body, kind, href, priority, acknowledged, readAt, ${CREATED_MS} AS createdAt
       FROM notifications ORDER BY ${CREATED_MS} DESC LIMIT 100`,
  );
}

/* ------------------------------------------------- the tour pop-up */

const SNOOZE = 'notif.snooze.';

/** Hide one pop-up until `until`. The row stays unread in the bell. */
export async function snoozeAlert(id: string, until: number): Promise<void> {
  await setKv(SNOOZE + id, String(until));
}

/** The newest unread notification about a tour that is not snoozed, and how
    many more are behind it. */
export async function tourAlert(): Promise<{ row: Notification; more: number } | null> {
  const rows = await all<Notification>(
    `SELECT id, title, body, kind, href, priority, acknowledged, readAt, ${CREATED_MS} AS createdAt
       FROM notifications WHERE readAt IS NULL AND href LIKE '/journey?tour=%'
      ORDER BY ${CREATED_MS} DESC LIMIT 10`,
  ).catch(() => []);
  const due: Notification[] = [];
  for (const row of rows) {
    if (Number(await getKv(SNOOZE + row.id).catch(() => null)) <= Date.now()) due.push(row);
  }
  return due.length ? { row: due[0], more: due.length - 1 } : null;
}

export async function unreadCount(): Promise<number> {
  const row = await one<{ n: number }>('SELECT COUNT(*) AS n FROM notifications WHERE readAt IS NULL');
  return row?.n ?? 0;
}

/**
 * Read, here AND at the office. The office's copy stayed unread for ever, so
 * the web bell of anybody who holds both kept counting what the phone had
 * already opened. Only a notification the office sent goes up — one this phone
 * raised for itself has no row there.
 */
export async function markRead(id: string): Promise<void> {
  const row = await one<{ readAt: number | null }>('SELECT readAt FROM notifications WHERE id = ?', [id]);
  await run('UPDATE notifications SET readAt = ? WHERE id = ? AND readAt IS NULL', [Date.now(), id]);
  if (row && row.readAt == null && !id.startsWith('mbos_notif_')) {
    const { enqueue } = await import('../sync/queue');
    await enqueue({ entityType: 'notification_read', entityId: id, op: 'update', payload: { id }, location: false }).catch(() => undefined);
  }
}

export async function markAllRead(): Promise<void> {
  await run('UPDATE notifications SET readAt = ? WHERE readAt IS NULL', [Date.now()]);
}

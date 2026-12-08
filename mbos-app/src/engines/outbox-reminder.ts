/**
 * When the "not sent to the office" reminder fires next: the first whole step
 * after now, counted from when the oldest unsent record was saved — so it rings
 * at 4h, 8h, 12h… of waiting, and a pass that reschedules it at 7h59m still
 * lands it on 8h rather than pushing it out. See `sync/outbox-reminder.ts`.
 */
export function nextReminderAt(oldestAt: number, now: number, stepMs: number): number {
  if (oldestAt + stepMs > now) return oldestAt + stepMs;
  return oldestAt + stepMs * (Math.floor((now - oldestAt) / stepMs) + 1);
}

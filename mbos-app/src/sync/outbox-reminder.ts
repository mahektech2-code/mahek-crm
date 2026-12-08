import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { AndroidImportance, SchedulableTriggerInputTypes } from 'expo-notifications';
import { getConfig } from '../data/config';
import type { OutboxReport } from './queue';
import { nextReminderAt } from '../engines/outbox-reminder';

/**
 * "YOUR ORDERS HAVE NOT REACHED THE OFFICE" — said by the phone itself.
 *
 * A record that cannot be sent waits in the outbox and is tried again on its
 * own, which is right, and silent, which is not: a salesman who saved three
 * orders in a dead lane and then put the phone in his pocket has no idea they
 * are still there. The office cannot tell him — a push needs the internet his
 * phone has not got — so the phone tells him, with a LOCAL notification the OS
 * fires on time whether or not the app is running and whether or not there is
 * any signal.
 *
 * Scheduled for when the oldest unsent record will have waited
 * `mbos.sync.outboxAlertHours`, and every that many hours after while it
 * still waits. Rescheduled after every sync pass (one fixed identifier, so
 * it replaces rather than stacks) and cancelled the moment the outbox is
 * empty. The office's half — his manager told — is `watchOutboxes` on the
 * server, off the count this phone reports.
 *
 * NEVER THROWS: a reminder is a courtesy on top of a sync.
 */

const ID = 'mbos-outbox-unsent';
export const OUTBOX_REMINDER_CHANNEL = 'outbox-reminders';

let last: string | null = null;

export async function refreshOutboxReminder(report: OutboxReport, now = Date.now()): Promise<void> {
  try {
    if (!report.outboxUnsent || report.oldestAt === null || report.oldestAt > now) {
      if (last !== 'none') {
        last = 'none';
        await Notifications.cancelScheduledNotificationAsync(ID).catch(() => undefined);
      }
      return;
    }
    const hours = Number(await getConfig<number>('mbos.sync.outboxAlertHours', 4)) || 4;
    const at = nextReminderAt(report.oldestAt, now, hours * 3_600_000);
    const key = `${report.outboxUnsent}@${at}`;
    if (key === last) return;
    last = key;

    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync(OUTBOX_REMINDER_CHANNEL, {
        name: 'Records not yet sent',
        importance: AndroidImportance.HIGH,
        sound: 'default',
        enableVibrate: true,
      });
    }
    const n = report.outboxUnsent;
    await Notifications.scheduleNotificationAsync({
      identifier: ID,
      content: {
        title: `${n} record${n === 1 ? '' : 's'} not sent to the office`,
        body: 'Saved on this phone and not yet with the office. Open MBOS where there is signal and they go on their own.',
        sound: 'default',
        data: { href: '/sync', kind: 'outbox' },
      },
      trigger: { type: SchedulableTriggerInputTypes.DATE, date: at, channelId: OUTBOX_REMINDER_CHANNEL },
    });
  } catch {
    /* See the header. */
    last = null;
  }
}

/** Signing out: nothing of the last person's is left to ring. */
export async function cancelOutboxReminder(): Promise<void> {
  last = null;
  await Notifications.cancelScheduledNotificationAsync(ID).catch(() => undefined);
}

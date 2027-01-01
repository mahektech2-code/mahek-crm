import React from 'react';
import { View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { color as C, weight } from '../../theme/tokens';
import { PrimaryButton, SecondaryButton, T } from '../ui/primitives';
import { BottomSheet } from '../ui/overlays';
import { markRead, snoozeAlert, tourAlert } from '../../data/notifications';

/**
 * A tour notification as a pop-up, as MahekOne's web bell draws one. It reads
 * the phone's own store, so it works with no signal once the tour has synced.
 */

const REMINDERS: [string, () => number][] = [
  ['In 15 minutes', () => Date.now() + 15 * 60_000],
  ['In 30 minutes', () => Date.now() + 30 * 60_000],
  ['In 1 hour', () => Date.now() + 60 * 60_000],
  ['In 3 hours', () => Date.now() + 3 * 60 * 60_000],
  [
    'Tomorrow morning',
    () => {
      const d = new Date();
      d.setDate(d.getDate() + 1);
      d.setHours(9, 0, 0, 0);
      return d.getTime();
    },
  ],
];

type Alert = Awaited<ReturnType<typeof tourAlert>>;

export function TourPopups({
  notify,
}: {
  notify: (message: string, tone?: 'success' | 'warn' | 'info' | 'error') => void;
}) {
  const [alert, setAlert] = React.useState<Alert>(null);
  const [picking, setPicking] = React.useState(false);

  const load = React.useCallback(async () => {
    setAlert(await tourAlert());
  }, []);

  /* A pull can bring a tour while he is looking at Home. */
  useFocusEffect(
    React.useCallback(() => {
      void load();
      const t = setInterval(() => void load(), 5000);
      return () => {
        clearInterval(t);
        setAlert(null);
      };
    }, [load]),
  );

  const done = async (work: () => Promise<unknown>) => {
    setPicking(false);
    await work().catch(() => notify('That did not save. Try again.', 'error'));
    await load();
  };

  return (
    <>
      <BottomSheet open={!!alert} onClose={() => alert && void done(() => snoozeAlert(alert.row.id, Date.now() + 15 * 60_000))}>
        {alert ? (
          <View style={{ gap: 10 }}>
            <Title>{alert.row.title}</Title>
            <Body>{alert.row.body}</Body>
            {picking ? (
              REMINDERS.map(([label, until]) => (
                <SecondaryButton key={label} label={label} onPress={() => void done(() => snoozeAlert(alert.row.id, until()))} />
              ))
            ) : (
              <>
                <PrimaryButton
                  label="Take action now"
                  tone="navy"
                  onPress={() =>
                    void done(async () => {
                      await markRead(alert.row.id);
                      router.push(alert.row.href as never);
                    })
                  }
                />
                <SecondaryButton label="Mark as done" onPress={() => void done(() => markRead(alert.row.id))} />
                <SecondaryButton label="Remind me" onPress={() => setPicking(true)} />
              </>
            )}
            {alert.more ? <Body muted>{alert.more} more waiting</Body> : null}
          </View>
        ) : null}
      </BottomSheet>

    </>
  );
}

function Title({ children }: { children: React.ReactNode }) {
  return <T style={[{ fontSize: 20, lineHeight: 26, color: C.ink }, weight(800)]}>{children}</T>;
}

function Body({ children, muted = false }: { children: React.ReactNode; muted?: boolean }) {
  return <T style={{ fontSize: 14, lineHeight: 20, color: muted ? C.muted : C.ink }}>{children}</T>;
}

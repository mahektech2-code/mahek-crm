import React from 'react';
import { View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { color as C, weight } from '../../theme/tokens';
import { PrimaryButton, SecondaryButton, T } from '../ui/primitives';
import { BottomSheet, ConfirmSheet } from '../ui/overlays';
import { markRead, snoozeAlert, tourAlert } from '../../data/notifications';
import { declineTrip, openTrip, startTrip, startableTrip, townsOf, type Trip } from '../../data/trip';
import { dmy, isoDate } from '../../lib/format';

/**
 * A tour notification as a pop-up, as MahekOne's web bell draws one, and after
 * it "Start tour" on the day. Both read the phone's own store, so they work
 * with no signal once the tour has synced.
 */

/* "Later" lasts until the app is next opened, or the day changes. */
const later = new Set<string>();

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
  onChanged,
}: {
  notify: (message: string, tone?: 'success' | 'warn' | 'info' | 'error') => void;
  onChanged: () => void;
}) {
  const [alert, setAlert] = React.useState<Alert>(null);
  const [day, setDay] = React.useState<Trip | null>(null);
  const [picking, setPicking] = React.useState(false);
  const [declining, setDeclining] = React.useState<Trip | null>(null);
  const [reason, setReason] = React.useState('');
  const [reasonMissing, setReasonMissing] = React.useState(false);

  const load = React.useCallback(async () => {
    const [a, open, ready] = await Promise.all([tourAlert(), openTrip(), startableTrip()]);
    setAlert(a);
    setDay(!open && ready && !later.has(`${ready.id}|${isoDate(new Date())}`) ? ready : null);
  }, []);

  /* A pull can bring a tour while he is looking at Home. */
  useFocusEffect(
    React.useCallback(() => {
      void load();
      const t = setInterval(() => void load(), 5000);
      return () => {
        clearInterval(t);
        setAlert(null);
        setDay(null);
      };
    }, [load]),
  );

  const done = async (work: () => Promise<unknown>) => {
    setPicking(false);
    await work().catch(() => notify('That did not save. Try again.', 'error'));
    await load();
  };

  const notLater = () => {
    if (day) later.add(`${day.id}|${isoDate(new Date())}`);
    setDay(null);
  };

  return (
    <>
      <BottomSheet open={!!alert && !declining} onClose={() => alert && void done(() => snoozeAlert(alert.row.id, Date.now() + 15 * 60_000))}>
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

      <BottomSheet open={!alert && !!day && !declining} onClose={notLater}>
        {day ? (
          <View style={{ gap: 10 }}>
            <Title>Your tour starts today</Title>
            <Body>{(townsOf(day) || 'Tour') + ' · till ' + dmy(day.endDate)}</Body>
            <Body muted>Start it when you leave home. It works without signal.</Body>
            <PrimaryButton
              label="Start tour"
              tone="navy"
              onPress={() =>
                void done(async () => {
                  setDay(null);
                  await startTrip(day.id);
                  notify('Tour started.', 'success');
                  onChanged();
                })
              }
            />
            <SecondaryButton label="Later" onPress={notLater} />
            <SecondaryButton
              label="I cannot go"
              onPress={() => {
                setReason('');
                setReasonMissing(false);
                setDeclining(day);
              }}
            />
          </View>
        ) : null}
      </BottomSheet>

      <ConfirmSheet
        open={!!declining}
        title="Decline this tour?"
        body="The tour is called off and whoever scheduled it is told."
        reasonLabel="Why can you not go?"
        confirmLabel="Decline tour"
        cancelLabel="Keep it"
        tone="danger"
        placeholder="Write the reason"
        reason={reason}
        onReason={(v) => {
          setReason(v);
          setReasonMissing(false);
        }}
        error={reasonMissing}
        onCancel={() => setDeclining(null)}
        onConfirm={() => {
          const tour = declining;
          if (!tour) return;
          if (!reason.trim()) return setReasonMissing(true);
          setDeclining(null);
          void done(async () => {
            await declineTrip(tour.id, reason.trim());
            notify('Tour declined.', 'info');
            onChanged();
          });
        }}
      />
    </>
  );
}

function Title({ children }: { children: React.ReactNode }) {
  return <T style={[{ fontSize: 20, lineHeight: 26, color: C.ink }, weight(800)]}>{children}</T>;
}

function Body({ children, muted = false }: { children: React.ReactNode; muted?: boolean }) {
  return <T style={{ fontSize: 14, lineHeight: 20, color: muted ? C.muted : C.ink }}>{children}</T>;
}

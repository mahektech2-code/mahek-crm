import React from 'react';
import { View, Pressable } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { color as C, weight } from '../../theme/tokens';
import { Input, T } from '../ui/primitives';
import { BottomSheet } from '../ui/overlays';
import { TourCardShell } from './TourParts';
import { requestTour } from '../../data/requests';
import {
  clearAutoEnd,
  endTrip,
  openTrip,
  readAutoEnd,
  startTrip,
  startableTrip,
  townsOf,
  watchTripHome,
  type AutoEnd,
  type Trip,
} from '../../data/trip';
import * as Location from 'expo-location';
import { dmy, hhmm, isoDate } from '../../lib/format';

/**
 * START TOUR / END TOUR, on Home, apart from punching in and out.
 *
 * Nothing is typed to start an approved tour. Without one he gives a town and
 * a return date, and the manager approves it before any meal is paid.
 */
export function TripCard({
  userId,
  ask,
  notify,
  version = 0,
}: {
  userId: string;
  /** Bumped when the pop-up starts or declines the tour, to read it again. */
  version?: number;
  /** Bumped by Home after a punch-in far from home with no tour. */
  ask: number;
  notify: (message: string, tone?: 'success' | 'warn' | 'info' | 'error') => void;
}) {
  const [open, setOpen] = React.useState<Trip | null>(null);
  const [ready, setReady] = React.useState<Trip | null>(null);
  const [auto, setAuto] = React.useState<AutoEnd | null>(null);
  const [quick, setQuick] = React.useState(false);
  const [asked, setAsked] = React.useState(false);
  const [ending, setEnding] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  const load = React.useCallback(async () => {
    const [o, r, a] = await Promise.all([openTrip(), startableTrip(), readAutoEnd()]);
    setOpen(o);
    setReady(o ? null : r);
    setAuto(a);
  }, []);

  useFocusEffect(
    React.useCallback(() => {
      void (async () => {
        /* Opening the app during a tour is a chance to see he is home. */
        const last = await Location.getLastKnownPositionAsync({ maxAge: 5 * 60_000 }).catch(() => null);
        if (last) {
          await watchTripHome({
            lat: last.coords.latitude,
            lng: last.coords.longitude,
            accuracyM: last.coords.accuracy ?? null,
            at: last.timestamp,
            mocked: last.mocked ?? null,
          }).catch(() => null);
        }
        await load();
      })();
    }, [load]),
  );

  React.useEffect(() => {
    if (version > 0) void load();
  }, [version, load]);

  React.useEffect(() => {
    if (ask > 0) setAsked(true);
  }, [ask]);

  const run = async (work: () => Promise<unknown>, said: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await work();
      notify(said, 'success');
    } catch {
      notify('That did not save. Try again.', 'error');
    } finally {
      setBusy(false);
      await load();
    }
  };

  return (
    <>
      {auto ? (
        <ReachedCard
          key={auto.at}
          at={auto.at}
          onKeep={() => void run(clearAutoEnd, 'Return time kept.')}
          onChange={(at) =>
            void run(async () => {
              await endTrip(auto.tourId, at);
              await clearAutoEnd();
            }, 'Return time corrected. Your manager can check it.')
          }
        />
      ) : null}

      <TourCardShell title="Tour">
        {open ? (
          <>
            <Line>
              {'On tour' + (townsOf(open) ? ' to ' + townsOf(open) : '') + ' since ' +
                dmy(isoDate(new Date(open.startedAt!))) + ', ' + hhmm(open.startedAt!) + '.'}
            </Line>
            {open.state !== 'Approved' ? <Line muted>Waiting for your manager. Meals are added once it is approved.</Line> : null}
            <Line muted>Punching out does not end the tour.</Line>
            {ending ? (
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 12 }}>
                <Button label="Still on tour" quiet onPress={() => setEnding(false)} />
                <Button
                  label="Yes, I am back"
                  disabled={busy}
                  onPress={() => {
                    setEnding(false);
                    void run(() => endTrip(open.id, Date.now()), 'Tour ended.');
                  }}
                />
              </View>
            ) : (
              <Button label="End tour" disabled={busy} onPress={() => setEnding(true)} />
            )}
          </>
        ) : ready ? (
          <>
            <Line>{(townsOf(ready) || 'Approved tour') + ' · till ' + dmy(ready.endDate)}</Line>
            <Line muted>Date, time and location are taken automatically.</Line>
            <Button label="Start tour" disabled={busy} onPress={() => void run(() => startTrip(ready.id), 'Tour started.')} />
          </>
        ) : (
          <>
            <Line muted>Going out of town without a tour request?</Line>
            <Button label="Start a tour" quiet onPress={() => setQuick(true)} />
          </>
        )}
      </TourCardShell>

      <BottomSheet open={asked} onClose={() => setAsked(false)}>
        <View style={{ padding: 16 }}>
          <T style={[{ fontSize: 20, lineHeight: 26, color: C.ink }, weight(800)]}>Are you on tour?</T>
          <Line muted>You punched in far from home and no tour is started.</Line>
          <Button
            label="Yes, start a tour"
            onPress={() => {
              setAsked(false);
              setQuick(true);
            }}
          />
          <Button label="No, local work" quiet onPress={() => setAsked(false)} />
        </View>
      </BottomSheet>

      <BottomSheet open={quick} onClose={() => setQuick(false)} scroll>
        {quick ? (
          <QuickStart
            busy={busy}
            onStart={(town, back) => {
              setQuick(false);
              void run(async () => {
                const result = await requestTour({
                  userId,
                  startDate: isoDate(new Date()),
                  endDate: back,
                  cities: [town],
                  purpose: 'Started from the phone',
                  estimatedCostPaise: null,
                  startedAt: Date.now(),
                });
                if (!result.ok) throw new Error(result.message);
              }, 'Tour started. Sent to your manager.');
            }}
          />
        ) : null}
      </BottomSheet>
    </>
  );
}

function QuickStart({ busy, onStart }: { busy: boolean; onStart: (town: string, back: string) => void }) {
  const [town, setTown] = React.useState('');
  const [days, setDays] = React.useState(1);
  const [err, setErr] = React.useState<string | null>(null);
  const back = isoDate(new Date(Date.now() + days * 86_400_000));
  return (
    <View style={{ padding: 16 }}>
      <T style={[{ fontSize: 20, lineHeight: 26, color: C.ink }, weight(800)]}>Start a tour</T>
      <T style={[{ fontSize: 12, color: C.ink, marginTop: 14 }, weight(700)]}>Going to</T>
      <Input
        value={town}
        accessibilityLabel="Going to, town"
        placeholder="Town"
        onChangeText={(v) => {
          setTown(v);
          setErr(null);
        }}
      />
      <T style={[{ fontSize: 12, color: C.ink, marginTop: 14 }, weight(700)]}>Back on</T>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <Button label="−" quiet onPress={() => setDays((d) => Math.max(0, d - 1))} />
        <T style={[{ flex: 1, textAlign: 'center', fontSize: 16, color: C.ink }, weight(700)]}>{dmy(back)}</T>
        <Button label="+" quiet onPress={() => setDays((d) => Math.min(30, d + 1))} />
      </View>
      <Line muted>Meals are added after your manager approves the tour.</Line>
      {err ? <T style={[{ fontSize: 13, color: C.danger, marginTop: 8 }, weight(600)]}>{err}</T> : null}
      <Button
        label="Start tour"
        disabled={busy}
        onPress={() => (town.trim() ? onStart(town.trim(), back) : setErr('Say which town you are going to.'))}
      />
    </View>
  );
}

/** The app ended the tour on seeing him home; the time may be later than he got there. */
function ReachedCard({ at, onKeep, onChange }: { at: number; onKeep: () => void; onChange: (at: number) => void }) {
  const [typed, setTyped] = React.useState(hhmm(at));
  const [dayBack, setDayBack] = React.useState(0);
  const [err, setErr] = React.useState<string | null>(null);
  const day = new Date(at - dayBack * 86_400_000);

  const save = () => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(typed.trim());
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return setErr('Write the time as 21:30.');
    const when = new Date(day);
    when.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (when.getTime() > Date.now()) return setErr('That time has not happened yet.');
    onChange(when.getTime());
  };

  return (
    <TourCardShell title="When did you reach home?">
      <Line>{'Your tour was ended at ' + hhmm(at) + ' on ' + dmy(isoDate(new Date(at))) + '.'}</Line>
      <Line muted>If you reached earlier, correct it.</Line>
      <View style={{ flexDirection: 'row', gap: 10, marginTop: 10, alignItems: 'center' }}>
        <Button label={dmy(isoDate(day))} quiet onPress={() => setDayBack((d) => (d + 1) % 3)} />
        <View style={{ flex: 1 }}>
          <Input value={typed} accessibilityLabel="Time you reached home, 24 hour" onChangeText={(v) => { setTyped(v); setErr(null); }} />
        </View>
      </View>
      {err ? <T style={[{ fontSize: 13, color: C.danger, marginTop: 8 }, weight(600)]}>{err}</T> : null}
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <Button label="Time is right" quiet onPress={onKeep} />
        <Button label="Save my time" onPress={save} />
      </View>
    </TourCardShell>
  );
}

function Line({ children, muted = false }: { children: React.ReactNode; muted?: boolean }) {
  return <T style={{ fontSize: 14, lineHeight: 20, color: muted ? C.muted : C.ink, marginTop: 6 }}>{children}</T>;
}

function Button({ label, onPress, quiet = false, disabled = false }: { label: string; onPress: () => void; quiet?: boolean; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexGrow: 1,
        marginTop: 12,
        minHeight: 48,
        minWidth: 48,
        paddingHorizontal: 16,
        borderRadius: 24,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: quiet ? C.canvas : C.navy,
        opacity: disabled ? 0.5 : pressed ? 0.85 : 1,
      })}>
      <T style={[{ fontSize: 15, lineHeight: 21, color: quiet ? C.ink : C.onNavy }, weight(700)]}>{label}</T>
    </Pressable>
  );
}

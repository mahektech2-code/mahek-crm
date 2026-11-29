import React from 'react';
import { Pressable, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { T } from '../ui/primitives';
import { color as C, weight } from '../../theme/tokens';
import { getKv } from '../../db';
import { getConfig } from '../../data/config';
import { readHomePin, type HomePinState } from '../../data/home-pin';
import type { WatchState } from '../../engines/home-watch';
import { hhmm } from '../../lib/format';
import { useTicker } from '../ui/use-ticker';

/**
 * HOME TIME ON HOME: the card that says, while it is true, that the minutes
 * at home are not being counted — and, with no pin, that one is needed.
 *
 * It reads what `sync/home-watch.ts` last worked out (kept in `kv`), so it
 * agrees with the reminders; it never measures anything itself. Silent while
 * he is out working, which is most of the day.
 * docs/agents/home-time-and-field-integrity.md.
 */
export function HomeTimeCard({ running, sessionInAt }: { running: boolean; sessionInAt: number | null }) {
  const router = useRouter();
  const now = useTicker(30_000);
  const [pin, setPin] = React.useState<(HomePinState & { proposedHere: number | null }) | null>(null);
  const [watch, setWatch] = React.useState<WatchState | null>(null);
  const [graceMin, setGraceMin] = React.useState(15);
  const [closeMin, setCloseMin] = React.useState(60);

  /* Re-read what the watcher last wrote every half minute while the screen is
     up — it is updated in the background and nothing else would redraw this. */
  const tick = Math.floor(now / 30_000);
  useFocusEffect(
    React.useCallback(() => {
      void tick;
      let live = true;
      void (async () => {
        const [p, raw, g, c] = await Promise.all([
          readHomePin(),
          getKv('homeWatch.state'),
          getConfig<number>('mbos.attendance.homeGraceMinutes', 15),
          getConfig<number>('mbos.attendance.homeAutoPunchOutMinutes', 60),
        ]);
        if (!live) return;
        setPin(p);
        try {
          setWatch(raw ? (JSON.parse(raw) as WatchState) : null);
        } catch {
          setWatch(null);
        }
        setGraceMin(g);
        setCloseMin(c);
      })();
      return () => {
        live = false;
      };
    }, [tick]),
  );

  if (!pin) return null;

  if (!pin.approved) {
    const waiting = pin.pending != null || pin.proposedHere != null;
    return (
      <Pressable
        accessibilityRole="button"
        onPress={() => router.push('/home-pin')}
        style={{ backgroundColor: C.lavender, borderRadius: 22, padding: 16 }}>
        <T style={[{ fontSize: 17, lineHeight: 23, color: C.lavenderInk }, weight(700)]}>
          {waiting ? 'Your home pin is waiting for approval' : 'Set your home location'}
        </T>
        <T style={{ fontSize: 13, lineHeight: 19, color: C.lavenderMuted, marginTop: 4 }}>
          {waiting
            ? 'Your manager approves it. Until then your hours are counted from the punch-in.'
            : 'Your day is counted from leaving home. Stand at home and save it once. Tap here.'}
        </T>
      </Pressable>
    );
  }

  if (!running || !sessionInAt || !watch || watch.sessionInAt !== sessionInAt || watch.closed || watch.homeSince == null) return null;

  const since = watch.left ? watch.homeSince : sessionInAt;
  const atHomeMin = Math.max(0, Math.floor((now - since) / 60_000));
  const notCounted = Math.max(0, atHomeMin - graceMin);
  const title = watch.left ? 'You are back home' : 'You are still at home';
  const body = watch.left
    ? `Your day is counted to ${hhmm(since)}. Punch out, or the app will close your day at ${hhmm(since + closeMin * 60_000)}.`
    : `You punched in at ${hhmm(sessionInAt)}. Your day counts from when you leave home. After the first ${graceMin} minutes, time at home is not counted.`;

  return (
    <View style={{ backgroundColor: C.warnBg, borderRadius: 22, padding: 16 }} accessible accessibilityLabel={`${title}. ${body}`}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: C.surface, alignItems: 'center', justifyContent: 'center' }}>
          <T style={[{ fontSize: 16, color: C.warnInk }, weight(800)]}>⌂</T>
        </View>
        <T style={[{ flex: 1, fontSize: 17, lineHeight: 23, color: C.warnInk }, weight(700)]}>{title}</T>
      </View>
      <T style={{ fontSize: 13, lineHeight: 19, color: C.body, marginTop: 8 }}>{body}</T>
      {!watch.left && notCounted > 0 ? (
        <T style={[{ fontSize: 13, lineHeight: 19, color: C.body, marginTop: 6 }, weight(600)]}>{notCounted} min not counted so far.</T>
      ) : null}
    </View>
  );
}

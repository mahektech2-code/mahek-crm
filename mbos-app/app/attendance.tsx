import React from 'react';
import { Pressable, View } from 'react-native';
import { useFocusEffect } from 'expo-router';

import { AppFrame, BackLink, useCameFrom } from '../src/components/shell/AppFrame';
import { Card, T } from '../src/components/ui/primitives';
import { BottomSheet } from '../src/components/ui/overlays';
import { PillButton } from '../src/components/ui/v3';
import { VoiceField } from '../src/components/ui/dictate';
import { feedback } from '../src/components/ui/feedback';
import { GLYPH, Glyph, type GlyphShape } from '../src/components/me/kit';
import { recentDays, requestRegularisation, today as todayIso, type AttendanceDay } from '../src/data/attendance';
import { lastVisitEndedAt } from '../src/data/visits';
import { cachedMyHr, loadMyHr } from '../src/data/my-hr';
import { getConfig } from '../src/data/config';
import { useStore } from '../src/state/store';
import { useBoot } from '../src/state/boot';
import { dmy, hhmm, monthName } from '../src/lib/format';
import { color as C, weight, tabular } from '../src/theme/tokens';

/**
 * ATTENDANCE (HR redesign, Dec 2026) — the canvas's "Attendance + fix a punch":
 * the month as a calendar of what this handset recorded, three counts above
 * it, and a day with no punch-out fixed from a sheet that asks only what the
 * manager needs — when he finished and why.
 *
 * **IT IS STILL THE PHONE'S MEMORY.** `recentDays` is a local read and the
 * server sends down only today's row, so a reinstalled handset holds nothing
 * before it. A day with no row is drawn blank, never "absent", and the line
 * under the calendar says the office keeps the full record.
 *
 * **NOTHING HERE EDITS A DAY.** A fix is an approval raised against that day's
 * own id (`requestRegularisation`), with the finish time, the reason and the
 * end of his last customer visit written into the one line his manager reads.
 * `regularizationId` marks a day already asked about, so it is not asked twice.
 */

const WEEK = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const REASONS = ['Phone was off', 'Forgot', 'No network', 'Something else'] as const;

type Kind = 'present' | 'late' | 'leave' | 'fix' | 'asked' | 'off' | 'today' | 'none' | 'future';

function kindOf(d: AttendanceDay | undefined, iso: string, today: string): Kind {
  if (iso === today) return 'today';
  if (iso > today) return 'future';
  if (!d) return new Date(iso + 'T00:00:00').getDay() === 0 ? 'off' : 'none';
  if (d.checkInAt != null && d.checkOutAt == null) return d.regularizationId ? 'asked' : 'fix';
  if (d.status === 'On Leave') return 'leave';
  if (d.status === 'Weekly Off') return 'off';
  if (d.status === 'Late') return 'late';
  if (d.status === 'Present' || d.status === 'Half Day' || d.checkInAt != null) return 'present';
  return 'none';
}

const CELL: Record<Kind, { bg: string; fg: string; border?: string }> = {
  present: { bg: C.successBg, fg: C.success },
  late: { bg: C.successBg, fg: C.warnInk },
  leave: { bg: C.warnBg, fg: C.warnInk },
  fix: { bg: C.surface, fg: C.danger, border: C.danger },
  asked: { bg: C.warnBg, fg: C.warnInk, border: C.warnInk },
  off: { bg: '#F7F9FC', fg: C.faint },
  today: { bg: C.navy, fg: C.lime },
  none: { bg: 'transparent', fg: C.muted },
  future: { bg: 'transparent', fg: C.faint },
};

const pad = (n: number) => String(n).padStart(2, '0');
const isoOf = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
/** Minutes after midnight IST of an instant. */
const istMinutes = (ms: number) => {
  const d = new Date(ms + 5.5 * 3600_000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
const clock = (min: number) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

export default function AttendanceScreen() {
  const back = useCameFrom('more');
  const askConfirm = useStore((s) => s.askConfirm);
  const notify = useStore((s) => s.notify);
  const boot = useBoot();
  const userId = boot.session?.user.id ?? null;
  const today = todayIso();

  const [days, setDays] = React.useState<AttendanceDay[]>([]);
  const [loaded, setLoaded] = React.useState(false);
  const [readFailed, setReadFailed] = React.useState(false);
  const [month, setMonth] = React.useState(today.slice(0, 7));
  const [manager, setManager] = React.useState<string | null>(cachedMyHr()?.managerName ?? null);
  const [fixing, setFixing] = React.useState<{ day: AttendanceDay; lastVisit: number | null } | null>(null);

  const load = React.useCallback(() => {
    if (!userId) return;
    void getConfig<number>('mbos.attendance.missedPunchOutWindowDays', 30)
      /* Enough to page back a couple of months on a phone that has them. */
      .then((w) => recentDays(userId, Math.max(93, w + 1)))
      .then((rows) => {
        setDays(rows);
        setReadFailed(false);
        setLoaded(true);
      })
      .catch(() => {
        setReadFailed(true);
        setLoaded(true);
      });
    void loadMyHr().then((r) => {
      if (r.me?.managerName !== undefined) setManager(r.me.managerName ?? null);
    });
  }, [userId]);
  useFocusEffect(load);

  const byDay = React.useMemo(() => new Map(days.map((d) => [d.day, d])), [days]);
  const [y, m] = month.split('-').map(Number);
  const daysInMonth = new Date(y, m, 0).getDate();
  const lead = (new Date(y, m - 1, 1).getDay() + 6) % 7; // Monday first
  const cells: (string | null)[] = [...Array(lead).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => isoOf(y, m, i + 1))];
  while (cells.length % 7) cells.push(null);

  const inMonth = days.filter((d) => d.day.startsWith(month) && d.day <= today);
  const kinds = inMonth.map((d) => kindOf(d, d.day, today));
  const present = kinds.filter((k) => k === 'present' || k === 'late' || k === 'fix' || k === 'asked').length;
  const late = kinds.filter((k) => k === 'late').length;
  const toFix = kinds.filter((k) => k === 'fix').length;

  const oldest = days.length ? days[days.length - 1].day.slice(0, 7) : month;
  const canBack = month > oldest;
  const canForward = month < today.slice(0, 7);
  const shift = (by: number) => {
    const d = new Date(y, m - 1 + by, 1);
    setMonth(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`);
  };

  const askCorrection = (d: AttendanceDay) => {
    if (d.regularizationId) {
      notify('You already asked your manager to fix ' + dmy(d.day) + '. Wait for their answer.', 'info');
      return;
    }
    askConfirm({
      title: 'Ask about ' + dmy(d.day) + '?',
      body: 'Your manager sees ' + dmy(d.day) + ', what the app saved, and your reason. Nothing changes until they approve it.',
      reasonLabel: 'What happened · needed',
      confirmLabel: 'Send to manager',
      tone: 'navy',
      placeholder: 'What happened that day',
      lead: { top: String(Number(d.day.slice(8, 10))), bottom: monthName(Number(d.day.slice(5, 7)) - 1).slice(0, 3) },
      subtitle: (d.checkInAt != null ? hhmm(d.checkInAt) : 'No punch-in') + ' – ' + (d.checkOutAt != null ? hhmm(d.checkOutAt) : 'no punch-out'),
      run: async (r) => {
        await requestRegularisation(d.id, r);
        load();
        notify('Sent to your manager · ' + dmy(d.day) + ' · nothing changes until they approve');
      },
    });
  };

  const open = async (iso: string) => {
    const d = byDay.get(iso);
    const k = kindOf(d, iso, today);
    if (k === 'future') return;
    if (!d) {
      notify('Nothing saved on this phone for ' + dmy(iso) + '. The office keeps your full record.', 'info');
      return;
    }
    if (k === 'fix' && userId) {
      setFixing({ day: d, lastVisit: await lastVisitEndedAt(userId, d.day).catch(() => null) });
      return;
    }
    if (k === 'today') return;
    askCorrection(d);
  };

  return (
    <AppFrame
      title="Attendance"
      activeTab={null}
      onBack={back.go}
      hero={<T style={{ fontSize: 12, color: C.lavenderMuted, marginTop: 2 }}>{monthName(m - 1)} · from your punches</T>}
      contentStyle={{ padding: 16, paddingBottom: 28, gap: 14 }}>
      <BackLink label={back.label} onPress={back.go} />

      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Stat n={present} label="Present" color={C.success} />
        <Stat n={late} label="Late" color={C.warnInk} />
        <Stat n={toFix} label="To fix" color={C.danger} />
      </View>

      <Card style={{ borderRadius: 20, paddingVertical: 14, paddingHorizontal: 12 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 10 }}>
          <MonthArrow dir="back" on={canBack} onPress={() => shift(-1)} />
          <T style={[{ flex: 1, textAlign: 'center', fontSize: 15, color: C.ink }, weight(700)]}>{monthName(m - 1) + ' ' + y}</T>
          <MonthArrow dir="forward" on={canForward} onPress={() => shift(1)} />
        </View>
        <View style={{ flexDirection: 'row', marginBottom: 6 }}>
          {WEEK.map((w, i) => (
            <T key={i} style={[{ flex: 1, textAlign: 'center', fontSize: 11, color: C.faint }, weight(600)]}>
              {w}
            </T>
          ))}
        </View>
        <View style={{ gap: 4 }}>
          {Array.from({ length: cells.length / 7 }, (_, r) => (
            <View key={r} style={{ flexDirection: 'row', gap: 4 }}>
              {cells.slice(r * 7, r * 7 + 7).map((iso, c) => {
                if (!iso) return <View key={c} style={{ flex: 1, height: 38 }} />;
                const k = kindOf(byDay.get(iso), iso, today);
                const s = CELL[k];
                const n = Number(iso.slice(8, 10));
                return (
                  <Pressable
                    key={iso}
                    accessibilityRole="button"
                    accessibilityLabel={`${DAY_NAMES[new Date(iso + 'T00:00:00').getDay()]} ${dmy(iso)}, ${LABEL[k]}`}
                    onPress={() => void open(iso)}
                    style={({ pressed }) => ({
                      flex: 1,
                      height: 38,
                      borderRadius: 12,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: s.bg,
                      borderWidth: s.border ? 2 : 0,
                      borderColor: s.border,
                      opacity: pressed ? 0.7 : 1,
                    })}>
                    <T style={[{ fontSize: 13, color: s.fg }, weight(600), tabular]}>{n}</T>
                  </Pressable>
                );
              })}
            </View>
          ))}
        </View>
      </Card>

      {!loaded ? (
        <T s="small" style={{ color: C.muted, paddingHorizontal: 4 }}>Loading…</T>
      ) : readFailed ? (
        <T s="small" style={{ color: C.ink, paddingHorizontal: 4 }}>Could not load. Open this screen again.</T>
      ) : null}

      {toFix ? (
        <View style={{ backgroundColor: C.dangerBg, borderRadius: 16, paddingVertical: 12, paddingHorizontal: 14, flexDirection: 'row', gap: 10 }}>
          <Glyph shapes={GLYPH.alert} size={18} color={C.danger} />
          <T style={{ flex: 1, fontSize: 13, lineHeight: 18, color: C.ink }}>
            {(toFix === 1 ? '1 day has' : toFix + ' days have') + ' no punch out. Tap the red day to tell ' + (manager ? manager.split(' ')[0] : 'your manager') + ' when you finished.'}
          </T>
        </View>
      ) : null}

      <View accessible style={{ flexDirection: 'row', gap: 8, paddingHorizontal: 4 }}>
        <Glyph shapes={LOCK} size={16} color={C.muted} />
        <T style={{ flex: 1, fontSize: 12, lineHeight: 17, color: C.muted }}>
          Days this phone saved. The office keeps your full record and pays from it. A day wrong? Tap it to ask your manager — nothing here can be edited.
        </T>
      </View>

      <BottomSheet open={fixing != null} onClose={() => setFixing(null)}>
        {fixing ? (
          <FixSheet
            key={fixing.day.id}
            day={fixing.day}
            lastVisit={fixing.lastVisit}
            manager={manager}
            onSent={() => {
              setFixing(null);
              load();
            }}
          />
        ) : null}
      </BottomSheet>
    </AppFrame>
  );
}

const LABEL: Record<Kind, string> = {
  present: 'present',
  late: 'late',
  leave: 'on leave',
  fix: 'no punch out, tap to fix',
  asked: 'fix asked, waiting for your manager',
  off: 'off',
  today: 'today',
  none: 'nothing saved on this phone',
  future: 'not yet',
};

function Stat({ n, label, color }: { n: number; label: string; color: string }) {
  return (
    <View accessible accessibilityLabel={`${n} ${label}`} style={{ flex: 1, backgroundColor: C.surface, borderRadius: 16, padding: 12 }}>
      <T style={[{ fontSize: 22, lineHeight: 28, color }, weight(600), tabular]}>{n}</T>
      <T style={{ fontSize: 12, color: C.muted }}>{label}</T>
    </View>
  );
}

function MonthArrow({ dir, on, onPress }: { dir: 'back' | 'forward'; on: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={dir === 'back' ? 'Previous month' : 'Next month'}
      accessibilityState={{ disabled: !on }}
      disabled={!on}
      onPress={onPress}
      hitSlop={8}
      style={{ width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', backgroundColor: C.wash, opacity: on ? 1 : 0.35 }}>
      <Glyph shapes={[{ p: dir === 'back' ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7' }]} size={18} color={C.ink} strokeWidth={2.4} />
    </Pressable>
  );
}

/**
 * Fix a day with no punch out: when he finished, why, and — from his own
 * visits — when his last customer visit ended. All three go into the reason
 * his manager reads, so "that will be shown to Santosh" is true.
 */
function FixSheet({ day, lastVisit, manager, onSent }: { day: AttendanceDay; lastVisit: number | null; manager: string | null; onSent: () => void }) {
  const notify = useStore((s) => s.notify);
  const inMin = day.checkInAt != null ? istMinutes(day.checkInAt) : 9 * 60;
  const visitMin = lastVisit != null ? istMinutes(lastVisit) : null;
  /* Start from the last visit, rounded up to five minutes; else 18:30. Never
     before the punch in. */
  const start = Math.max(inMin + 5, visitMin != null ? Math.ceil(visitMin / 5) * 5 : 18 * 60 + 30);
  const [finish, setFinish] = React.useState(Math.min(start, 23 * 60 + 55));
  const [reason, setReason] = React.useState<(typeof REASONS)[number] | null>(null);
  const [other, setOther] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const who = manager ? manager.split(' ')[0] : 'your manager';
  const weekday = DAY_NAMES[new Date(day.day + 'T00:00:00').getDay()];

  const send = async () => {
    if (sending) return;
    if (!reason) {
      feedback('warning');
      return notify('Choose what happened.', 'error');
    }
    if (reason === 'Something else' && !other.trim()) {
      feedback('warning');
      return notify('Say what happened.', 'error');
    }
    setSending(true);
    try {
      const text = [
        'Finished at ' + clock(finish),
        reason === 'Something else' ? other.trim() : reason + (other.trim() ? ' — ' + other.trim() : ''),
        visitMin != null ? 'last customer visit ended ' + clock(visitMin) : null,
      ]
        .filter(Boolean)
        .join(' · ');
      await requestRegularisation(day.id, text);
      notify('Sent to ' + who + ' · ' + dmy(day.day) + ' · nothing changes until they approve');
      onSent();
    } finally {
      setSending(false);
    }
  };

  const step = (by: number) => setFinish((f) => Math.min(23 * 60 + 55, Math.max(inMin + 5, f + by)));

  return (
    <View style={{ paddingHorizontal: 18, paddingBottom: 24, paddingTop: 4 }}>
      <T style={[{ fontSize: 19, lineHeight: 25, color: C.ink }, weight(700)]}>{`${weekday} ${dmy(day.day)} — no punch out`}</T>
      <T style={{ fontSize: 14, color: C.muted, marginTop: 2 }}>
        {day.checkInAt != null ? 'You punched in at ' + hhmm(day.checkInAt) + '.' : 'No punch in was saved.'}
      </T>

      <T style={[{ fontSize: 13, color: C.ink, marginTop: 16, marginBottom: 8 }, weight(700)]}>When did you finish?</T>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 14, height: 64, borderRadius: 16, backgroundColor: '#F7F9FC', borderWidth: 1.5, borderColor: C.navy }}>
        <StepButton label="−" a11y="Five minutes earlier" onPress={() => step(-5)} />
        <T style={[{ fontSize: 28, color: C.ink, minWidth: 96, textAlign: 'center' }, weight(600), tabular]}>{clock(finish)}</T>
        <StepButton label="+" a11y="Five minutes later" onPress={() => step(5)} />
      </View>

      <T style={[{ fontSize: 13, color: C.ink, marginTop: 16, marginBottom: 8 }, weight(700)]}>What happened?</T>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {REASONS.map((r) => {
          const on = r === reason;
          return (
            <Pressable
              key={r}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              onPress={() => setReason(r)}
              style={{ height: 40, paddingHorizontal: 14, borderRadius: 20, justifyContent: 'center', borderWidth: 1, borderColor: on ? C.navy : C.hairline, backgroundColor: on ? C.navy : C.surface }}>
              <T style={[{ fontSize: 14, color: on ? C.lime : C.ink }, weight(600)]}>{r}</T>
            </Pressable>
          );
        })}
      </View>
      {reason === 'Something else' ? (
        <View style={{ marginTop: 10 }}>
          <VoiceField value={other} onChangeText={setOther} placeholder="What happened" />
        </View>
      ) : null}

      <T style={{ fontSize: 12.5, lineHeight: 18, color: C.muted, marginTop: 14, marginBottom: 12 }}>
        {visitMin != null
          ? `Your last customer visit ended ${clock(visitMin)} — that will be shown to ${who}.`
          : `${who[0].toUpperCase() + who.slice(1)} sees the time you give and why. Nothing changes until they approve it.`}
      </T>
      <PillButton label={sending ? 'Sending…' : 'Send to ' + who} variant="navyLime" height={56} block onPress={send} disabled={sending} />
    </View>
  );
}

function StepButton({ label, a11y, onPress }: { label: string; a11y: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y}
      onPress={onPress}
      style={({ pressed }) => ({ width: 44, height: 44, borderRadius: 22, backgroundColor: pressed ? C.wash : C.surface, alignItems: 'center', justifyContent: 'center' })}>
      <T style={[{ fontSize: 20, color: C.ink }, weight(700)]}>{label}</T>
    </Pressable>
  );
}

const LOCK: GlyphShape[] = [{ r: [5, 11, 14, 10, 2] }, { p: 'M8 11V8a4 4 0 0 1 8 0v3' }];

import React from 'react';
import { Pressable, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';

import { AppFrame, BackLink, useCameFrom } from '../src/components/shell/AppFrame';
import { Badge, Card, T } from '../src/components/ui/primitives';
import { GLYPH, Glyph, type GlyphShape } from '../src/components/me/kit';
import { VoiceField } from '../src/components/ui/dictate';
import { BottomSheet, Calendar } from '../src/components/ui/overlays';
import { PillButton } from '../src/components/ui/v3';
import { Stagger, animateLayout, animateLayoutFor } from '../src/components/ui/motion';
import { feedback } from '../src/components/ui/feedback';
import { applyForLeave, leaveCalendar, listLeave, withdrawLeave, type LeaveRequest } from '../src/data/requests';
import { listHolidays, type HolidayItem } from '../src/data/attendance';
import { leaveDays, type LeaveCalendar } from '../src/engines/leave';
import { dmy, isoDate, monthName, plural, todayIst } from '../src/lib/format';
import { useStore } from '../src/state/store';
import { useBoot } from '../src/state/boot';
import { color as C, weight, tabular, type BadgeTone } from '../src/theme/tokens';

/**
 * LEAVE (HR redesign, Dec 2026) — the canvas's "Ask for leave": two tabs, Ask
 * and Mine. Ask is the form itself, on the screen rather than in a sheet:
 * the kind, the days off a week strip, why, and a line saying what will be
 * sent before it is.
 *
 * NO BALANCE IS SHOWN, ANYWHERE. The canvas drew "3 days left" under each
 * kind; Mahek decided (17 Dec 2026) that a salesman is not shown how many
 * days of leave he has — whether a request is paid is the office's decision.
 * Each kind says what it is for instead. The phone still holds
 * `leave_balances` because `applyForLeave` records the snapshot the office
 * reads, but nothing here draws a number from it.
 *
 * DAYS ARE COUNTED THE WAY THE OFFICE COUNTS THEM (`leaveDays` with the
 * office's working week and holidays): a holiday inside the days is named
 * and not counted.
 *
 * The kinds are the four the server records (`leaveTypeOf`), so a phone the
 * balances have not reached can still ask for sick leave on the morning it
 * is needed.
 */

const TYPES = ['Casual', 'Sick', 'Earned', 'Loss of pay'] as const;

/** What each kind is FOR — the line the canvas spent on a balance. */
const TYPE_LINE: Record<(typeof TYPES)[number], string> = {
  Casual: 'Personal work',
  Sick: 'When unwell',
  Earned: 'Planned time off',
  'Loss of pay': 'Without pay',
};

const HALVES: [string, string][] = [
  ['Morning', 'First half'],
  ['Afternoon', 'Second half'],
];

const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

type Draft = { type: string; from: string; to: string; half: string | null; reason: string };
const EMPTY: Draft = { type: 'Casual', from: '', to: '', half: null, reason: '' };

type RetakeParams = { retake?: string; kind?: string; fromDate?: string; toDate?: string; half?: string; reason?: string };

/** A refused request asked again, from Not accepted: the form opens with what he asked the first time. */
function draftFrom(p: RetakeParams): Draft | null {
  if (p.retake !== '1' || !p.fromDate) return null;
  return { type: p.kind || EMPTY.type, from: p.fromDate, to: p.toDate || p.fromDate, half: p.half || null, reason: p.reason ?? '' };
}

const TONE: Record<string, BadgeTone> = { Pending: 'amber', Approved: 'success', Rejected: 'danger', Withdrawn: 'neutral' };
const STATE_LABEL: Record<string, string> = { Pending: 'Waiting', Approved: 'Approved', Rejected: 'Rejected', Withdrawn: 'Withdrawn' };

/** "18 Aug – 19 Aug", or the single day with its half. */
function whenOf(l: { fromDate: string; toDate: string; halfDay: string | null }): string {
  if (l.fromDate !== l.toDate) return dmy(l.fromDate) + ' – ' + dmy(l.toDate);
  const half = l.halfDay ? HALVES.find((h) => h[0] === l.halfDay) : null;
  return dmy(l.fromDate) + (half ? ' · ' + half[1] : '');
}

function lengthOf(days: number): string {
  return days === 0.5 ? 'Half day' : plural(days, 'day');
}

/* Calendar days, in UTC so no zone moves them. */
const addDays = (iso: string, n: number) => {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const mondayOf = (iso: string) => {
  const dow = (new Date(iso + 'T00:00:00Z').getUTCDay() + 6) % 7;
  return addDays(iso, -dow);
};
/** "22–24 Dec", "30 Dec – 2 Jan", "22 Dec". */
function span(from: string, to: string): string {
  if (from === to) return dmy(from);
  if (from.slice(0, 7) === to.slice(0, 7)) return Number(from.slice(8)) + '–' + dmy(to);
  return dmy(from) + ' – ' + dmy(to);
}

export default function LeaveScreen() {
  const back = useCameFrom('more');
  const askConfirm = useStore((s) => s.askConfirm);
  const notify = useStore((s) => s.notify);
  const boot = useBoot();
  const manager = boot.session?.user.reportsToName?.split(' ')[0] ?? null;

  const params = useLocalSearchParams<RetakeParams>();
  const [retaken] = React.useState(() => draftFrom(params));
  const [tab, setTab] = React.useState<'ask' | 'mine'>('ask');
  const [rows, setRows] = React.useState<LeaveRequest[] | null>(null);
  const [lv, setLv] = React.useState<Draft>(retaken ?? EMPTY);
  const [err, setErr] = React.useState<'dates' | null>(null);
  const [sending, setSending] = React.useState(false);
  const [calendar, setCalendar] = React.useState<LeaveCalendar | null>(null);
  const [named, setNamed] = React.useState<Map<string, string>>(new Map());
  /* Today and the week shown — read when the screen loads, never in render. */
  const [today, setToday] = React.useState<string | null>(null);
  const [week, setWeek] = React.useState<string | null>(retaken ? mondayOf(retaken.from) : null);
  const [picking, setPicking] = React.useState(false);

  const load = React.useCallback(() => {
    let live = true;
    const t = todayIst();
    setToday(t);
    setWeek((w) => w ?? mondayOf(t));
    void leaveCalendar()
      .then((c) => live && setCalendar(c))
      .catch(() => {});
    const year = Number(t.slice(0, 4));
    void Promise.all([listHolidays(year), listHolidays(year + 1)])
      .then(([a, b]: HolidayItem[][]) => live && setNamed(new Map([...a, ...b].map((h) => [h.onDate, h.name]))))
      .catch(() => {});
    void listLeave()
      .then((l) => {
        if (!live) return;
        animateLayoutFor(l.length);
        setRows(l);
      })
      .catch(() => live && setRows([]));
    return () => {
      live = false;
    };
  }, []);
  useFocusEffect(load);

  const patch = (p: Partial<Draft>) => {
    setLv((d) => ({ ...d, ...p }));
    setErr(null);
  };

  /* A tap picks a day; a second tap on another day makes the range between
     them; a tap inside a range starts again from that day. */
  const tapDay = (iso: string) => {
    if (!lv.from || lv.from !== lv.to) return patch({ from: iso, to: iso, half: null });
    if (iso === lv.from) return patch({ from: '', to: '', half: null });
    return patch(iso < lv.from ? { from: iso, to: lv.from, half: null } : { to: iso, half: null });
  };

  const single = !!lv.from && lv.from === lv.to;
  const counted = lv.from
    ? leaveDays(
        { span: single ? 'single' : 'range', from: lv.from, to: lv.to, half: single && lv.half ? 'first_half' : null },
        calendar ?? undefined,
      )
    : null;
  const dayCount = counted?.days ?? 0;

  /* Holidays inside the days asked for, by name — said, not counted. */
  const holidaysInside: string[] = [];
  if (lv.from) for (let d = lv.from; d <= lv.to; d = addDays(d, 1)) if (calendar?.holidays.has(d)) holidaysInside.push(d);

  const send = async () => {
    if (sending) return notify('Sending this request. Please wait.', 'info');
    if (!lv.from || dayCount <= 0) {
      feedback('warning');
      return setErr('dates');
    }
    setSending(true);
    try {
      const outcome = await applyForLeave({
        userId: boot.session?.user.id ?? '',
        kind: lv.type,
        span: single ? (lv.half ? 'half' : 'one') : 'many',
        fromDate: lv.from,
        toDate: single ? null : lv.to,
        half: single && lv.half ? (lv.half as 'Morning' | 'Afternoon') : null,
        reason: lv.reason.trim(),
      });
      if (!outcome.ok) return notify(outcome.message, 'error');
      setLv(EMPTY);
      load();
      setTab('mine');
      notify('Leave request sent to ' + (manager ?? 'your manager'));
    } finally {
      setSending(false);
    }
  };

  const withdraw = (l: LeaveRequest) =>
    askConfirm({
      title: neverWent(l) ? 'Remove this request?' : 'Withdraw this request?',
      body: l.kind + ' · ' + whenOf(l) + (neverWent(l) ? '\n\nThe office never took it, so it is removed from this phone.' : ''),
      confirmLabel: 'Withdraw',
      run: () => {
        void withdrawLeave(l.id)
          .then((how) => {
            load();
            notify(how === 'removed' ? 'Removed from this phone. The office never had it.' : 'Request withdrawn');
          })
          .catch(() => notify('Could not withdraw it. Try again.', 'error'));
      },
    });

  const waiting = (rows ?? []).filter((r) => r.state === 'Pending');
  const history = (rows ?? []).filter((r) => r.state !== 'Pending');
  const days = week ? Array.from({ length: 7 }, (_, i) => addDays(week, i)) : [];
  const weekEnd = days[6] ?? '';
  const weekTitle =
    week && weekEnd
      ? week.slice(0, 7) === weekEnd.slice(0, 7)
        ? `${Number(week.slice(8))} – ${Number(weekEnd.slice(8))} ${monthName(Number(week.slice(5, 7)) - 1)}`
        : `${dmy(week)} – ${dmy(weekEnd)}`
      : '';

  return (
    <AppFrame
      title="Leave"
      activeTab={null}
      onBack={back.go}
      hero={
        <T style={{ fontSize: 12, color: C.lavenderMuted, marginTop: 2 }}>
          {(manager ?? 'Your manager') + ' decides first, then HR'}
        </T>
      }
      contentStyle={{ padding: 16, paddingBottom: 28, gap: 14 }}>
      <BackLink label={back.label} onPress={back.go} />

      <View accessibilityRole="tablist" style={{ flexDirection: 'row', backgroundColor: C.surface, borderRadius: 24, padding: 4 }}>
        {(
          [
            ['ask', 'Ask'],
            ['mine', 'Mine' + (rows?.length ? ' · ' + (waiting.length || rows.length) : '')],
          ] as const
        ).map(([k, label]) => {
          const on = tab === k;
          return (
            <Pressable
              key={k}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              onPress={() => {
                animateLayout();
                setTab(k);
              }}
              style={{ flex: 1, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: on ? C.navy : 'transparent' }}>
              <T style={[{ fontSize: 14, color: on ? C.lime : C.body }, weight(700)]}>{label}</T>
            </Pressable>
          );
        })}
      </View>

      {tab === 'ask' ? (
        <>
          <View>
            <T style={[label, weight(700)]}>What kind?</T>
            <View accessibilityRole="radiogroup" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {TYPES.map((k) => {
                const on = lv.type === k;
                return (
                  <Pressable
                    key={k}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: on }}
                    accessibilityLabel={k + ', ' + TYPE_LINE[k]}
                    onPress={() => patch({ type: k })}
                    style={{
                      width: '48.6%',
                      padding: 12,
                      borderRadius: 16,
                      backgroundColor: C.surface,
                      borderWidth: 2,
                      borderColor: on ? C.primary : 'transparent',
                    }}>
                    <T style={[{ fontSize: 15, color: C.ink }, weight(700)]}>{k}</T>
                    <T style={{ fontSize: 12, color: C.muted, marginTop: 2 }}>{TYPE_LINE[k]}</T>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View>
            <T style={[label, weight(700)]}>Which days?</T>
            <Card style={{ borderRadius: 20, padding: 14 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <WeekArrow dir="back" onPress={() => week && setWeek(addDays(week, -7))} disabled={!week || !today || weekEnd < today} />
                <T style={[{ flex: 1, fontSize: 15, color: C.ink }, weight(700)]}>{weekTitle}</T>
                <Pressable accessibilityRole="button" onPress={() => setPicking(true)} hitSlop={8}>
                  <T style={[{ fontSize: 13, color: C.primary }, weight(700)]}>Change week</T>
                </Pressable>
                <WeekArrow dir="forward" onPress={() => week && setWeek(addDays(week, 7))} />
              </View>
              <View style={{ flexDirection: 'row', gap: 6, marginTop: 12 }}>
                {days.map((iso, i) => {
                  const inRange = !!lv.from && iso >= lv.from && iso <= lv.to;
                  const past = !!today && iso < today;
                  const off = !!calendar && (calendar.holidays.has(iso) || !calendar.workingDays.includes(i + 1));
                  return (
                    <Pressable
                      key={iso}
                      accessibilityRole="button"
                      accessibilityState={{ selected: inRange, disabled: past }}
                      accessibilityLabel={`${DOW[i]} ${dmy(iso)}${named.get(iso) ? ', ' + named.get(iso) : off ? ', not a working day' : ''}`}
                      disabled={past}
                      onPress={() => tapDay(iso)}
                      style={{
                        flex: 1,
                        height: 60,
                        borderRadius: 14,
                        alignItems: 'center',
                        justifyContent: 'center',
                        backgroundColor: inRange ? (off ? C.primaryTint : C.navy) : C.canvas,
                        opacity: past ? 0.35 : 1,
                      }}>
                      <T style={{ fontSize: 11, color: inRange && !off ? C.onNavyMuted : C.muted }}>{DOW[i]}</T>
                      <T style={[{ fontSize: 17, color: inRange && !off ? C.lime : off ? C.faint : C.ink, marginTop: 2 }, weight(700), tabular]}>
                        {Number(iso.slice(8))}
                      </T>
                      {named.get(iso) ? <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: C.warnInk, marginTop: 2 }} /> : null}
                    </Pressable>
                  );
                })}
              </View>
              {(holidaysInside.length ? holidaysInside : days.filter((d) => named.has(d))).slice(0, 2).map((d) => (
                <T key={d} style={{ fontSize: 12.5, color: C.warnInk, marginTop: 10 }}>
                  {dmy(d) + ' is ' + named.get(d) + ' — a holiday, not counted.'}
                </T>
              ))}
              {single ? (
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
                  {([[null, 'Full day'], ...HALVES] as [string | null, string][]).map(([k, l]) => {
                    const on = lv.half === k;
                    return (
                      <Pressable
                        key={l}
                        accessibilityRole="radio"
                        accessibilityState={{ selected: on }}
                        onPress={() => patch({ half: k })}
                        style={{ flex: 1, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', backgroundColor: on ? C.navy : C.canvas }}>
                        <T style={[{ fontSize: 12.5, color: on ? C.lime : C.ink }, weight(700)]}>{l}</T>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
              {err === 'dates' || (counted && counted.days === 0) ? (
                <T style={{ fontSize: 13, color: C.danger, marginTop: 8 }}>{counted && counted.days === 0 ? counted.sentence : 'Tap the days you want off.'}</T>
              ) : null}
            </Card>
          </View>

          <View>
            <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6, marginHorizontal: 4, marginBottom: 8 }}>
              <T style={[{ fontSize: 13, color: C.ink }, weight(700)]}>Why?</T>
              <T style={{ fontSize: 12, color: C.muted }}>optional · tap and speak</T>
            </View>
            <VoiceField value={lv.reason} onChangeText={(v) => patch({ reason: v })} placeholder="Sister's wedding in Amravati" />
          </View>

          {lv.from && dayCount > 0 ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: C.primaryTint, borderRadius: 16, paddingVertical: 12, paddingHorizontal: 14 }}>
              <T style={[{ flex: 1, fontSize: 14.5, color: C.ink }, weight(700)]}>
                {lv.type + ' · ' + span(lv.from, lv.to) + (single && lv.half ? ' · ' + HALVES.find((h) => h[0] === lv.half)?.[1] : '')}
              </T>
              <T style={[{ fontSize: 14.5, color: C.primaryDeep }, weight(800), tabular]}>{lengthOf(dayCount)}</T>
            </View>
          ) : null}
          <PillButton label={sending ? 'Sending…' : 'Send request'} variant="navyLime" height={56} block onPress={send} />
        </>
      ) : rows === null ? null : rows.length === 0 ? (
        <T style={{ fontSize: 15, color: C.muted, textAlign: 'center', marginTop: 20 }}>You have not asked for leave yet.</T>
      ) : (
        <>
          {waiting.length ? (
            <View style={{ gap: 12 }}>
              <T style={[sectionTitle, weight(800)]}>Waiting for approval</T>
              {waiting.map((l, i) => (
                <Stagger key={l.id} index={i}>
                  <RequestCard l={l} onWithdraw={() => withdraw(l)} />
                </Stagger>
              ))}
            </View>
          ) : null}
          {history.length ? (
            <View style={{ gap: 12 }}>
              <T style={[sectionTitle, weight(800)]}>History</T>
              {history.map((l, i) => (
                <Stagger key={l.id} index={waiting.length + i}>
                  <RequestCard l={l} />
                </Stagger>
              ))}
            </View>
          ) : null}
        </>
      )}

      <BottomSheet open={picking} onClose={() => setPicking(false)}>
        <T style={[{ fontSize: 20, lineHeight: 26, color: C.ink, marginBottom: 10 }, weight(800)]}>Go to a week</T>
        <Calendar
          selected={lv.from}
          rangeFrom={lv.from || undefined}
          rangeTo={lv.to || undefined}
          disabledReason={(iso) => (today && iso < today ? 'That day has passed.' : null)}
          onPick={(iso) => {
            setWeek(mondayOf(iso));
            setPicking(false);
          }}
        />
      </BottomSheet>
    </AppFrame>
  );
}

const label = { fontSize: 13, color: C.ink, marginHorizontal: 4, marginBottom: 8 };

function WeekArrow({ dir, onPress, disabled }: { dir: 'back' | 'forward'; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={dir === 'back' ? 'Previous week' : 'Next week'}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={8}
      style={{ width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center', backgroundColor: C.canvas, opacity: disabled ? 0.35 : 1 }}>
      <Glyph shapes={[{ p: dir === 'back' ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7' }]} size={16} color={C.ink} strokeWidth={2.4} />
    </Pressable>
  );
}

const UNSENT: GlyphShape[] = [{ p: 'M7 18a5 5 0 1 1 1-9.9A6 6 0 0 1 19 10a4 4 0 0 1-1 8z' }, { p: 'M12 11v5M10 13l2-2 2 2' }];
const BY: GlyphShape[] = [{ c: [12, 8, 4] }, { p: 'M4 21c0-4 4-6 8-6s8 2 8 6' }];

const sectionTitle = { fontSize: 17, lineHeight: 22, color: C.ink, paddingTop: 4, paddingHorizontal: 6 };



/** The office never took it: refused, or the phone gave up sending it. */
function neverWent(l: LeaveRequest): boolean {
  return l.syncState === 'rejected' || l.syncState === 'failed' || l.syncState === 'blocked';
}

/** One request: what, when, and where it has got to. */
function RequestCard({ l, onWithdraw }: { l: LeaveRequest; onWithdraw?: () => void }) {
  /* Written on this phone and not yet with the office — waiting for signal.
     A REFUSAL IS NOT A WAIT: "goes with signal" over a request the office
     turned down sent him looking for signal that would change nothing. */
  const unsent = l.state === 'Pending' && l.syncState !== 'synced';
  const refused = unsent && neverWent(l);
  const unsentWords = refused
    ? l.syncState === 'rejected'
      ? 'Not accepted by the office'
      : 'Could not send · see Not accepted'
    : 'Not sent yet · goes with signal';
  const decided =
    (l.state === 'Approved' || l.state === 'Rejected') && (l.approverName || l.decidedAt)
      ? [l.approverName ? 'By ' + l.approverName : null, l.decidedAt ? dmy(isoDate(new Date(l.decidedAt))) : null]
          .filter(Boolean)
          .join(' · ')
      : null;

  return (
    <Card style={{ borderRadius: 22 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <T style={[{ flex: 1, minWidth: 0, fontSize: 17, lineHeight: 22, color: C.ink }, weight(800)]}>{l.kind}</T>
        <Badge tone={TONE[l.state] ?? 'neutral'}>{STATE_LABEL[l.state] ?? l.state}</Badge>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 6 }}>
        {l.state === 'Pending' ? <Glyph shapes={GLYPH.cal} size={14} color={C.muted} /> : null}
        <T style={{ flex: 1, fontSize: 14, lineHeight: 20, color: C.ink }}>{whenOf(l) + ' · ' + lengthOf(l.days)}</T>
      </View>
      {l.reason ? (
        <T numberOfLines={2} style={{ fontSize: 13, lineHeight: 18, color: C.muted, marginTop: 4 }}>
          {l.reason}
        </T>
      ) : null}

      {decided ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10 }}>
          <Glyph shapes={BY} size={14} color={C.muted} />
          <T style={{ flex: 1, fontSize: 12, lineHeight: 16, color: C.muted }}>{decided}</T>
        </View>
      ) : null}
      {l.decisionNote ? (
        <View style={{ marginTop: 6, backgroundColor: C.canvas, borderRadius: 14, paddingVertical: 10, paddingHorizontal: 12 }}>
          <T style={{ fontSize: 14, lineHeight: 20, color: C.body }}>{'“' + l.decisionNote + '”'}</T>
        </View>
      ) : null}

      {unsent || onWithdraw ? (
        <View style={{ marginTop: 10, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          {/* Written on this phone and not yet with the office. */}
          {unsent ? (
            <View
              accessible
              accessibilityLabel={refused ? unsentWords + (l.syncMessage ? '. ' + l.syncMessage : '') : 'Not sent yet — it goes when the phone has signal.'}
              style={{ minHeight: 28, paddingHorizontal: 10, borderRadius: 14, backgroundColor: refused ? C.dangerBg : C.warnBg, flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 1 }}>
              <Glyph shapes={UNSENT} size={13} color={refused ? C.danger : C.warnInk} strokeWidth={2.2} />
              <T style={[{ fontSize: 12, color: refused ? C.danger : C.warnInk, flexShrink: 1 }, weight(700)]}>{unsentWords}</T>
            </View>
          ) : null}
          <View style={{ flex: 1 }} />
          {onWithdraw ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Withdraw this request"
              onPress={onWithdraw}
              style={({ pressed }) => ({ minHeight: 44, paddingVertical: 6, paddingHorizontal: 16, borderRadius: 22, backgroundColor: C.dangerBg, justifyContent: 'center', opacity: pressed ? 0.85 : 1 })}>
              <T style={[{ fontSize: 13, color: C.danger }, weight(700)]}>Withdraw</T>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </Card>
  );
}

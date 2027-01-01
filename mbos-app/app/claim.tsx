import React from 'react';
import { Image, Pressable, Text, TextInput, View } from 'react-native';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import { useFocusEffect } from 'expo-router';

import { AppFrame, BackLink, useCameFrom } from '../src/components/shell/AppFrame';
import { PillButton } from '../src/components/ui/v3';
import { BottomSheet, Calendar } from '../src/components/ui/overlays';
import { useOnline } from '../src/components/ui/dictate';
import { animateLayout } from '../src/components/ui/motion';
import { feedback } from '../src/components/ui/feedback';
import { claimExpense, expensesOn } from '../src/data/requests';
import { activePolicy, previewClaim, type ClaimedLine, type LocalPolicy } from '../src/data/travel';
import { queuedPhotoUri, standingClaims, travelOn } from '../src/data/claim';
import { getConfig } from '../src/data/config';
import {
  CLAIM_CHIPS,
  billLine,
  chipFor,
  chipFromRead,
  claimChecks,
  claimRemarks,
  dayRefusal,
  routeLine,
  type ChipKey,
  type ClaimCheck,
  type StandingClaim,
} from '../src/engines/claim-checks';
import { takePhoto } from '../src/native/capture';
import { discardQueuedMedia } from '../src/sync/media';
import { readBill } from '../src/sync/api';
import { inrFromPaise, isoDate } from '../src/lib/format';
import { cleanAmount, paiseFromTyped, typedFromPaise } from '../src/lib/money-input';
import { useStore } from '../src/state/store';
import { useBoot } from '../src/state/boot';
import { color as C, tabular, weight } from '../src/theme/tokens';

/**
 * CLAIM A BILL (Dec 2026) — the HRMS canvas's `EssClaim`, photo first.
 *
 * He photographs the bill; the office reads the total, who was paid, the town,
 * the day and what it looks like (`/api/mbos/bill-read`), and every one of
 * those is his to correct — the amount is a box, the day opens the calendar,
 * the chips choose the kind. Without signal, or where nothing could be read,
 * he types the amount and the screen works exactly the same.
 *
 * THE CLAIM GOES THROUGH THE EXPENSES PATH, NOT A SECOND ONE. `claimExpense`
 * writes the local row, queues it, binds the photo and raises the approval, so
 * it reaches his manager and HRMS Expenses like every claim from the Expenses
 * screen does.
 *
 * THE CHECKS ARE WORKED OUT, NEVER DRAWN FOR SHOW — see `claim-checks.ts`.
 */

type Photo = { mediaId: string; uri: string };
type Read = { merchant: string | null; place: string | null; billNumber: string | null };

const NO_READ: Read = { merchant: null, place: null, billNumber: null };

export default function ClaimScreen() {
  const back = useCameFrom('more');
  const notify = useStore((s) => s.notify);
  const boot = useBoot();
  const userId = boot.session?.user.id ?? '';
  const online = useOnline();

  /* The clock, read once — never during render. */
  const [todayIso] = React.useState(() => isoDate(new Date()));

  const [photo, setPhoto] = React.useState<Photo | null>(null);
  const [reading, setReading] = React.useState(false);
  const [readError, setReadError] = React.useState<string | null>(null);
  const [read, setRead] = React.useState<Read>(NO_READ);
  /* Whether the amount on screen came off the photo, untouched by him. */
  const [amtFromRead, setAmtFromRead] = React.useState(false);
  const [amt, setAmt] = React.useState('');
  const [editingAmt, setEditingAmt] = React.useState(false);
  const [chip, setChip] = React.useState<ChipKey | null>(null);
  const [day, setDay] = React.useState(todayIso);
  const [cal, setCal] = React.useState(false);
  const [why, setWhy] = React.useState('');
  const [bad, setBad] = React.useState<'photo' | 'amount' | 'chip' | 'why' | null>(null);
  const [sending, setSending] = React.useState(false);

  const [policy, setPolicy] = React.useState<LocalPolicy | null>(null);
  const [maxAgeDays, setMaxAgeDays] = React.useState(30);
  const [standing, setStanding] = React.useState<StandingClaim[]>([]);
  const [dayLines, setDayLines] = React.useState<ClaimedLine[]>([]);
  const [travel, setTravel] = React.useState<{ trip: boolean; km: number | null } | null>(null);

  useFocusEffect(
    React.useCallback(() => {
      let live = true;
      void Promise.all([
        activePolicy(),
        /* The key the SERVER enforces — the Expenses screen's own. */
        getConfig<number>('mbos.expenses.backdatedDaysAllowed', 30),
        standingClaims(),
      ]).then(([p, age, s]) => {
        if (!live) return;
        setPolicy(p);
        setMaxAgeDays(age);
        setStanding(s);
      });
      return () => {
        live = false;
      };
    }, []),
  );

  /* What is already on the day (the policy caps a day), and the travel on it. */
  React.useEffect(() => {
    let live = true;
    void Promise.all([expensesOn(day), userId ? travelOn(userId, day) : Promise.resolve(null)]).then(([lines, t]) => {
      if (!live) return;
      setDayLines(lines);
      setTravel(t);
    });
    return () => {
      live = false;
    };
  }, [day, userId]);

  /* A photo taken and never claimed is thrown away rather than left to upload
     parented to nothing. The ref holds the one still unclaimed. */
  const unclaimed = React.useRef<string | null>(null);
  /* Once he has typed an amount himself, a reading never overwrites it. */
  const typedByHand = React.useRef(false);
  React.useEffect(
    () => () => {
      if (unclaimed.current) void discardQueuedMedia(unclaimed.current);
    },
    [],
  );

  const oldestIso = React.useMemo(() => {
    const o = new Date();
    o.setDate(o.getDate() - maxAgeDays);
    return isoDate(o);
  }, [maxAgeDays]);
  const refuse = (iso: string) => dayRefusal(iso, todayIso, oldestIso, maxAgeDays);
  const refusal = refuse(day);

  const amountPaise = paiseFromTyped(amt);
  const chosen = chip ? chipFor(chip) : null;

  const preview = React.useMemo(
    () =>
      chosen && policy
        ? previewClaim({
            policy,
            kind: chosen.kind,
            claimedPaise: amountPaise,
            hasBill: photo != null,
            day,
            alreadyClaimed: dayLines,
            recordedTrip: travel?.trip ?? false,
          })
        : null,
    [chosen, policy, amountPaise, photo, day, dayLines, travel],
  );

  const checks = chip
    ? claimChecks({ chip, amountPaise, day, billNumber: read.billNumber, standing, travel, preview, refusal })
    : refusal
      ? [{ key: 'day' as const, tone: 'danger' as const, text: refusal }]
      : [];
  const over = (preview?.excessPaise ?? 0) > 0;

  const shoot = async () => {
    setBad(null);
    const shot = await takePhoto({ parentType: 'expense', parentId: 'pending', kind: 'bill_photo', source: 'camera' });
    if (!shot.ok) {
      if (shot.reason !== 'cancelled') notify(shot.reason, 'error');
      return;
    }
    feedback('tap');
    /* A retake replaces the bill: the earlier photograph goes. */
    if (photo) void discardQueuedMedia(photo.mediaId);
    unclaimed.current = shot.mediaId;
    animateLayout();
    setPhoto({ mediaId: shot.mediaId, uri: shot.uri });
    setRead(NO_READ);
    setReadError(null);
    if (amtFromRead) {
      setAmt('');
      setAmtFromRead(false);
    }

    if (!online) {
      setReadError('No internet, so the bill was not read. Type the amount.');
      return;
    }
    setReading(true);
    const uri = (await queuedPhotoUri(shot.mediaId)) ?? shot.uri;
    const r = await readBill(uri);
    setReading(false);
    /* A retake while this was reading made this answer stale. */
    if (unclaimed.current !== shot.mediaId) return;
    if (!r.ok) {
      setReadError(r.error);
      return;
    }
    animateLayout();
    setRead({ merchant: r.merchant, place: r.place, billNumber: r.billNumber });
    /* Only what he has not already typed or chosen himself. */
    if (!typedByHand.current && r.amountPaise != null) {
      setAmt(typedFromPaise(r.amountPaise));
      setAmtFromRead(true);
    }
    setChip((c) => c ?? chipFromRead(r.category));
    if (r.date) setDay(r.date);
    if (r.amountPaise == null) setReadError('The amount could not be read. Type it.');
  };

  const send = async () => {
    if (sending) return;
    if (!photo) {
      feedback('warning');
      return setBad('photo');
    }
    if (!amountPaise) {
      feedback('warning');
      setEditingAmt(true);
      return setBad('amount');
    }
    if (!chosen) {
      feedback('warning');
      return setBad('chip');
    }
    if (refusal) {
      feedback('warning');
      return notify(refusal + '.', 'error');
    }
    if (over && !why.trim()) {
      feedback('warning');
      return setBad('why');
    }
    setSending(true);
    try {
      const remarks = claimRemarks(chosen.key, read);
      await claimExpense({
        userId,
        spentOn: day,
        category: chosen.category,
        kind: chosen.kind,
        amountPaise,
        billPhotoId: photo.mediaId,
        attachmentIds: [photo.mediaId],
        remarks,
        vendorName: read.merchant,
        billNumber: read.billNumber,
        exceptionReason: over ? why.trim() : null,
      });
      unclaimed.current = null;
      notify(
        over
          ? 'Claimed ' + inrFromPaise(amountPaise) + ' · above the limit, so your manager decides how much'
          : 'Claimed ' + inrFromPaise(amountPaise) + ' · sent to your manager',
        over ? 'warn' : 'success',
      );
      back.go();
    } catch (e) {
      notify(e instanceof Error && e.message ? `Not saved: ${e.message}` : 'Not saved. Press Send claim again.', 'error');
    } finally {
      setSending(false);
    }
  };

  const amountLabel = reading
    ? 'Reading the bill…'
    : amtFromRead
      ? 'Read from the photo'
      : photo
        ? 'Amount on the bill'
        : 'Photo first — then the amount';

  return (
    <AppFrame
      title="Claim a bill"
      activeTab={null}
      onBack={back.go}
      hero={<T2 style={{ fontSize: 12, lineHeight: 16, color: C.lavenderMuted, marginTop: 2 }}>Photo first — we read the amount</T2>}
      footerBg={C.canvas}
      footerInsetBg={C.surface}
      footer={
        <View
          style={{
            backgroundColor: C.surface,
            borderTopLeftRadius: 24,
            borderTopRightRadius: 24,
            boxShadow: '0 -4px 24px rgba(22,22,22,0.08)',
            paddingHorizontal: 16,
            paddingTop: 14,
            paddingBottom: 12,
          }}>
          <T2 style={{ fontSize: 13, lineHeight: 18, color: C.muted, textAlign: 'center', marginBottom: 10 }}>
            {routeLine(boot.session?.user.reportsToName)}
          </T2>
          <PillButton
            label={sending ? 'Sending…' : amountPaise > 0 ? `Send claim · ${inrFromPaise(amountPaise)}` : 'Send claim'}
            variant="navyLime"
            height={56}
            onPress={send}
            disabled={sending}
          />
        </View>
      }
      contentStyle={{ padding: 16, paddingBottom: 24, gap: 14 }}>
      <BackLink label={back.label} onPress={back.go} />

      {/* ------------------------------------------------ the photo and the read */}
      <View style={[card, { padding: 12, flexDirection: 'row', gap: 12, alignItems: 'center' }, bad === 'photo' ? { borderWidth: 1.5, borderColor: C.danger } : null]}>
        <Pressable
          onPress={shoot}
          accessibilityRole="button"
          accessibilityLabel={photo ? 'Retake the bill photo' : 'Take a photo of the bill'}
          style={{
            width: 84,
            height: 104,
            borderRadius: 12,
            backgroundColor: '#F7F9FC',
            borderWidth: 1,
            borderColor: C.hairline,
            overflow: 'hidden',
          }}>
          {photo ? (
            <Image source={{ uri: photo.uri }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
          ) : (
            <BillSketch />
          )}
        </Pressable>
        <View style={{ flex: 1, minWidth: 0 }}>
          <T2 style={{ fontSize: 12, lineHeight: 16, color: C.muted }}>{amountLabel}</T2>
          {editingAmt ? (
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              <T2 style={[{ fontSize: 26, lineHeight: 34, color: C.ink }, weight(600), tabular]}>₹</T2>
              <TextInput
                autoFocus
                value={amt}
                onChangeText={(v) => {
                  setAmt(cleanAmount(v));
                  typedByHand.current = true;
                  setAmtFromRead(false);
                  if (bad === 'amount') setBad(null);
                }}
                onBlur={() => setEditingAmt(false)}
                keyboardType="decimal-pad"
                inputMode="decimal"
                placeholder="0"
                placeholderTextColor={C.faint}
                accessibilityLabel="Amount on the bill, in rupees"
                style={[
                  { flex: 1, fontSize: 26, paddingVertical: 0, color: C.ink, borderBottomWidth: 1.5, borderColor: bad === 'amount' ? C.danger : C.primary },
                  weight(600),
                  tabular,
                ]}
              />
            </View>
          ) : (
            <Pressable
              onPress={() => setEditingAmt(true)}
              accessibilityRole="button"
              accessibilityLabel={amountPaise ? `Amount ${inrFromPaise(amountPaise)}. Tap to correct it` : 'Type the amount'}>
              <T2 style={[{ fontSize: 26, lineHeight: 34, color: amountPaise ? C.ink : bad === 'amount' ? C.danger : C.faint }, weight(600), tabular]}>
                {amountPaise ? inrFromPaise(amountPaise) : '₹ —'}
              </T2>
            </Pressable>
          )}
          <Pressable onPress={() => setCal(true)} accessibilityRole="button" accessibilityHint="Change the day of the bill">
            <T2 style={{ fontSize: 13, lineHeight: 18, color: refusal ? C.danger : C.body }}>{billLine(read, day)}</T2>
          </Pressable>
          {readError && !reading ? <T2 style={{ fontSize: 12, lineHeight: 16, color: C.warnInk, marginTop: 2 }}>{readError}</T2> : null}
          <Pressable onPress={shoot} accessibilityRole="button" hitSlop={8} style={{ alignSelf: 'flex-start', marginTop: 4 }}>
            <T2 style={[{ fontSize: 13, lineHeight: 18, color: C.primary }, weight(600)]}>{photo ? 'Retake photo' : 'Take a photo of the bill'}</T2>
          </Pressable>
        </View>
      </View>

      {/* ------------------------------------------------ what was it for */}
      <View>
        <T2 style={[{ fontSize: 13, lineHeight: 18, color: bad === 'chip' ? C.danger : C.ink, marginHorizontal: 4, marginBottom: 8 }, weight(700)]}>
          What was it for?
        </T2>
        {[CLAIM_CHIPS.slice(0, 3), CLAIM_CHIPS.slice(3, 6), CLAIM_CHIPS.slice(6)].map((row, ri) => (
          <View key={ri} style={{ flexDirection: 'row', gap: 8, marginTop: ri ? 8 : 0 }}>
            {row.map((c) => {
              const on = c.key === chip;
              return (
                <Pressable
                  key={c.key}
                  onPress={() => {
                    feedback('select');
                    setChip(c.key);
                    if (bad === 'chip') setBad(null);
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  accessibilityLabel={c.label}
                  style={{
                    flex: 1,
                    height: 70,
                    borderRadius: 16,
                    borderWidth: 1.5,
                    borderColor: on ? C.navy : C.border,
                    backgroundColor: on ? C.navy : C.surface,
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 4,
                  }}>
                  <ChipIcon k={c.key} color={on ? C.lime : C.body} />
                  <T2 style={[{ fontSize: 13, lineHeight: 17, color: on ? C.lime : C.ink }, weight(600)]}>{c.label}</T2>
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>

      {/* ------------------------------------------------ the checks */}
      {checks.length ? (
        <View style={[card, { paddingVertical: 4, paddingHorizontal: 16 }]}>
          {checks.map((c, i) => (
            <CheckRow key={c.key} c={c} last={i === checks.length - 1} />
          ))}
        </View>
      ) : null}

      {/* Asking for more than the policy allows takes a reason — the manager reads it. */}
      {over ? (
        <View style={[card, { padding: 16 }]}>
          <T2 style={[{ fontSize: 13, lineHeight: 18, color: C.ink, marginBottom: 6 }, weight(700)]}>Why is it over?</T2>
          <TextInput
            value={why}
            onChangeText={(v) => {
              setWhy(v);
              if (bad === 'why') setBad(null);
            }}
            placeholder="Only pump on the highway"
            placeholderTextColor={C.faint}
            multiline
            style={{
              minHeight: 72,
              borderWidth: bad === 'why' ? 1.5 : 1,
              borderColor: bad === 'why' ? C.danger : C.border,
              borderRadius: 16,
              paddingHorizontal: 14,
              paddingVertical: 10,
              fontSize: 15,
              color: C.ink,
              textAlignVertical: 'top',
            }}
          />
          {bad === 'why' ? <T2 style={{ fontSize: 12, color: C.danger, marginTop: 6 }}>Your manager decides on the reason. Please write it.</T2> : null}
        </View>
      ) : null}

      {bad === 'photo' ? <T2 style={{ fontSize: 13, color: C.danger, textAlign: 'center' }}>Take a photo of the bill first.</T2> : null}
      {bad === 'chip' ? <T2 style={{ fontSize: 13, color: C.danger, textAlign: 'center' }}>Choose what it was for.</T2> : null}

      <BottomSheet open={cal} onClose={() => setCal(false)}>
        <Calendar
          key={cal ? 'open' : 'shut'}
          selected={day}
          disabledReason={refuse}
          onPick={(iso) => {
            setDay(iso);
            setCal(false);
          }}
        />
        <T2 style={{ fontSize: 12, lineHeight: 17, color: C.muted, marginTop: 10 }}>
          {'Older than ' + maxAgeDays + ' days or a future day cannot be claimed'}
        </T2>
      </BottomSheet>
    </AppFrame>
  );
}

const card = {
  backgroundColor: C.surface,
  borderRadius: 20,
  boxShadow: '0 1px 2px rgba(22,22,22,0.04), 0 8px 24px -12px rgba(22,22,22,0.10)',
} as const;

function T2({ style, children }: { style?: React.ComponentProps<typeof Text>['style']; children: React.ReactNode }) {
  return <Text style={[weight(400), style]}>{children}</Text>;
}

function CheckRow({ c, last }: { c: ClaimCheck; last: boolean }) {
  const ink = c.tone === 'ok' ? C.success : c.tone === 'warn' ? C.warnInk : C.danger;
  return (
    <View
      accessible
      accessibilityLabel={c.text}
      style={{
        flexDirection: 'row',
        gap: 10,
        alignItems: 'center',
        minHeight: 46,
        paddingVertical: 8,
        borderBottomWidth: last ? 0 : 1,
        borderColor: C.hairline,
      }}>
      <Svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke={ink} strokeWidth={2.4}>
        {c.tone === 'ok' ? <Path d="M5 12l5 5 9-10" /> : <Path d="M12 4v10M12 19h.01" strokeLinecap="round" />}
      </Svg>
      <T2 style={{ flex: 1, fontSize: 14, lineHeight: 19, color: c.tone === 'ok' ? C.body : ink }}>{c.text}</T2>
    </View>
  );
}

/** The design's drawing of a bill, until there is a photograph. */
function BillSketch() {
  const bar = (w: `${number}%`, h: number, bg: string) => <View style={{ height: h, width: w, backgroundColor: bg, borderRadius: h / 2 }} />;
  return (
    <View style={{ flex: 1, paddingVertical: 10, paddingHorizontal: 8, gap: 5 }}>
      {bar('70%', 5, C.line)}
      {bar('90%', 4, C.hairline)}
      {bar('80%', 4, C.hairline)}
      {bar('60%', 4, C.hairline)}
      <View style={{ marginTop: 'auto', alignSelf: 'flex-end', height: 6, width: '50%', backgroundColor: C.navy, borderRadius: 3 }} />
    </View>
  );
}

/** The six chips' icons, as the canvas draws them. */
function ChipIcon({ k, color }: { k: ChipKey; color: string }) {
  const p = { fill: 'none', stroke: color, strokeWidth: 2 } as const;
  return (
    <Svg width={20} height={20} viewBox="0 0 24 24" {...p}>
      {k === 'fuel' ? <Path d="M4 21V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16M3 21h12M14 9h2a2 2 0 0 1 2 2v5a1.5 1.5 0 0 0 3 0V8l-3-3" /> : null}
      {k === 'travel' ? (
        <>
          <Rect x={5} y={3} width={14} height={14} rx={3} />
          <Path d="M5 11h14M8 21l1.5-4M16 21l-1.5-4" />
        </>
      ) : null}
      {k === 'hotel' ? (
        <>
          <Path d="M3 18V8M3 14h18v4M21 14v-3a3 3 0 0 0-3-3h-7v6" />
          <Circle cx={7} cy={11} r={1.5} />
        </>
      ) : null}
      {k === 'food' ? <Path d="M7 3v8a2 2 0 0 0 4 0V3M9 11v10M17 3c-2 0-3 2-3 6h3v12" /> : null}
      {k === 'local' ? (
        <>
          <Circle cx={6} cy={17} r={3} />
          <Circle cx={18} cy={17} r={3} />
          <Path d="M6 17l4-8h5l3 8M10 9H8" />
        </>
      ) : null}
      {k === 'freshup' ? <Path d="M4 12h16v3a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4v-3ZM6 12V6a2 2 0 0 1 4 0M8 19l-1 2M16 19l1 2" /> : null}
      {k === 'other' ? (
        <>
          <Circle cx={5} cy={12} r={1.5} />
          <Circle cx={12} cy={12} r={1.5} />
          <Circle cx={19} cy={12} r={1.5} />
        </>
      ) : null}
    </Svg>
  );
}

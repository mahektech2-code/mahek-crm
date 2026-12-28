import React from 'react';
import { View, Text, Pressable } from 'react-native';
import { color as C, weight, tabular } from '../../theme/tokens';
import { Input, T } from '../ui/primitives';
import { Glyph, type GlyphShape } from '../me/kit';
import { inrFromPaise, compactInrFromPaise, dmy, plural } from '../../lib/format';
import type { ActiveTour } from '../../engines/tour';
import type { TourSummary } from '../../data/tour';

/**
 * OUTSTATION MODE ON HOME — the pieces Version 3's "A day on tour" page draws:
 * the TOUR tag, the strip in the hero, the "Your tour" card, the "How does
 * today end?" choice and the "Tour over" summary. Home decides WHEN; these
 * only draw. docs/agents/mbos-travel-punch-and-visits.md.
 */

const ROUTE: GlyphShape[] = [{ c: [6, 18, 2] }, { c: [18, 6, 2] }, { p: 'M8 18h6a4 4 0 0 0 0-8h-4a4 4 0 0 1 0-8h6' }];
const MOON: GlyphShape[] = [{ p: 'M20 14a8 8 0 1 1-10-10 6 6 0 0 0 10 10z' }];
const TICK: GlyphShape[] = [{ p: 'M5 12l5 5 9-10' }];
const CAMERA: GlyphShape[] = [{ p: 'M4 8h3l2-3h6l2 3h3v11H4z' }, { c: [12, 13, 3.5] }];
const RECEIPT: GlyphShape[] = [{ p: 'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6' }];
const WALLET: GlyphShape[] = [{ r: [3, 6, 18, 13, 2] }, { p: 'M3 10h18M16 14h2' }];

/** The dashed TOUR mark: lime on the navy hero, violet on a white card. */
export function TourTag({ onNavy = false }: { onNavy?: boolean }) {
  return (
    <View
      style={{
        height: 20,
        paddingHorizontal: 7,
        borderRadius: 10,
        borderWidth: 1,
        borderStyle: 'dashed',
        borderColor: onNavy ? C.lime : C.primary,
        justifyContent: 'center',
        flexShrink: 0,
      }}>
      <Text style={[{ fontSize: 10, lineHeight: 14, letterSpacing: 0.6, color: onNavy ? C.lime : C.primaryDeep }, weight(800)]}>
        TOUR
      </Text>
    </View>
  );
}

/** The one-line strip at the top of the hero: where, which day, tonight. */
export function TourStrip({ title, sub }: { title: string; sub: string | null }) {
  return (
    <View
      accessible
      accessibilityLabel={'On tour. ' + title + (sub ? '. ' + sub : '')}
      style={{
        marginTop: 14,
        borderRadius: 18,
        backgroundColor: 'rgba(255,255,255,0.06)',
        paddingVertical: 10,
        paddingHorizontal: 12,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
      }}>
      <Glyph shapes={ROUTE} size={20} color={C.lime} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={[{ fontSize: 13, lineHeight: 18, color: C.onNavy }, weight(700)]}>{title}</Text>
        {sub ? (
          <Text numberOfLines={1} style={[{ fontSize: 12, lineHeight: 17, color: C.onNavyMuted, marginTop: 1 }, weight(400)]}>{sub}</Text>
        ) : null}
      </View>
      <TourTag onNavy />
    </View>
  );
}

/** A caption under the hero's buttons, with the tag in front. */
export function TourCaption({ text }: { text: string }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, marginTop: 10 }}>
      <TourTag onNavy />
      <Text style={[{ flexShrink: 1, fontSize: 12, lineHeight: 17, color: C.onNavyMuted }, weight(400)]}>{text}</Text>
    </View>
  );
}

/** A label-and-value row inside a tour card, hairline above. */
function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 10, paddingVertical: 8, borderTopWidth: 1, borderTopColor: C.hairline }}>
      <Text style={[{ fontSize: 13, lineHeight: 18, color: C.muted }, weight(400)]}>{label}</Text>
      <Text style={[{ flexShrink: 1, fontSize: 13, lineHeight: 18, color: C.ink, textAlign: 'right' }, weight(700)]}>{value}</Text>
    </View>
  );
}

/** A white card with a dashed lilac edge, a title and the tag. */
export function TourCardShell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={{ backgroundColor: C.surface, borderRadius: 22, padding: 16, borderWidth: 1, borderStyle: 'dashed', borderColor: C.primaryEdge }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 8 }}>
        <Text accessibilityRole="header" style={[{ flex: 1, fontSize: 15, lineHeight: 20, color: C.ink }, weight(800)]}>{title}</Text>
        <TourTag />
      </View>
      {children}
    </View>
  );
}

/** "Your tour": today's town, last night, tonight, and the advance left. */
export function TourCard({
  tour,
  lastNight,
  spentPaise,
}: {
  tour: ActiveTour;
  lastNight: { city: string | null; punchedOutAt: string | null } | null;
  spentPaise: number;
}) {
  const rows: { label: string; value: string }[] = [];
  if (tour.cityToday) rows.push({ label: 'Today', value: tour.cityToday });
  if (lastNight?.city) {
    rows.push({ label: 'Last night', value: lastNight.city + (lastNight.punchedOutAt ? ' · punched out ' + lastNight.punchedOutAt : '') });
  }
  rows.push({ label: 'Tonight', value: tour.tonight ? 'Night halt in ' + tour.tonight : 'Home, tour ends' });
  if (tour.advancePaise != null && tour.advancePaise > 0) {
    const left = tour.advancePaise - spentPaise;
    rows.push({
      label: left >= 0 ? 'Advance left' : 'Spent over advance',
      value: inrFromPaise(Math.abs(left)) + ' of ' + inrFromPaise(tour.advancePaise),
    });
  }
  return (
    <TourCardShell title="Your tour">
      {rows.map((r) => (
        <Row key={r.label} label={r.label} value={r.value} />
      ))}
    </TourCardShell>
  );
}

/** "Open until 10:00 Sunday": the overnight card, with the way to close it. */
export function OvernightCard({
  openUntil,
  serviceHours,
  tourHours,
  arriveLabel,
  disabled,
  onArrived,
}: {
  openUntil: string;
  serviceHours: number;
  tourHours: number;
  arriveLabel: string;
  disabled: boolean;
  onArrived: () => void;
}) {
  return (
    <View style={{ backgroundColor: C.warnBg, borderRadius: 22, padding: 16 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: C.surface, alignItems: 'center', justifyContent: 'center' }}>
          <Glyph shapes={MOON} size={18} color={C.warnInk} />
        </View>
        <Text style={[{ flex: 1, fontSize: 15, lineHeight: 20, color: C.ink }, weight(800)]}>{'Open until ' + openUntil}</Text>
        <TourTag />
      </View>
      <Text style={[{ fontSize: 13, lineHeight: 19, color: C.body, marginTop: 8 }, weight(400)]}>
        {`A day normally stops counting at ${serviceHours} hours. On tour it can run to ${tourHours}. Punch out when you arrive.`}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={arriveLabel + '. Takes your photo, closes this day and opens the next.'}
        disabled={disabled}
        onPress={onArrived}
        style={({ pressed }) => ({
          marginTop: 12,
          minHeight: 52,
          borderRadius: 26,
          backgroundColor: C.navy,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          paddingHorizontal: 12,
          opacity: disabled ? 0.6 : pressed ? 0.9 : 1,
        })}>
        <Glyph shapes={CAMERA} size={18} color={C.lime} />
        <Text numberOfLines={1} style={[{ flexShrink: 1, fontSize: 15, lineHeight: 21, color: C.onNavy }, weight(700)]}>{arriveLabel}</Text>
      </Pressable>
    </View>
  );
}

/* ----------------------------------------------------- how does today end */

export type DayEndChoice =
  | { kind: 'night_halt'; city: string; hotel: string }
  | { kind: 'other' }
  | { kind: 'overnight' }
  | { kind: 'home' };

/**
 * "How does today end?" — asked BEFORE the selfie on a tour day, because two
 * of the three answers are not the punch-out the camera would be taking.
 * Mounted fresh (by `key`) each time it is asked, so its first state is the
 * tour's: Back home on the last day, otherwise a night halt in tonight's town.
 */
export function DayEndChoiceSheet({
  tour,
  onDone,
}: {
  tour: ActiveTour;
  onDone: (answer: DayEndChoice | null) => void;
}) {
  const [kind, setKind] = React.useState<DayEndChoice['kind']>(tour.isLastDay ? 'home' : 'night_halt');
  const [city, setCity] = React.useState(tour.tonight ?? tour.cityToday ?? '');
  const [hotel, setHotel] = React.useState('');
  const [err, setErr] = React.useState<string | null>(null);

  const options: { kind: DayEndChoice['kind']; title: string; sub: string }[] = [
    { kind: 'night_halt', title: 'Hotel', sub: 'Staying at a hotel or lodge tonight' },
    { kind: 'overnight', title: 'Travelling overnight', sub: 'Night bus or train. The day stays open until you arrive.' },
    { kind: 'other', title: 'Other place', sub: 'With family, a dealer or elsewhere. No hotel bill.' },
    {
      kind: 'home',
      title: 'Back home, tour over',
      sub: tour.isLastDay ? 'Ends the tour and settles the advance.' : 'Ends the tour today, before ' + dmy(tour.lastDay) + '. Settles the advance.',
    },
  ];

  const next = () => {
    if (kind === 'night_halt') {
      if (!city.trim()) return setErr('Say where you are staying tonight.');
      return onDone({ kind, city: city.trim(), hotel: hotel.trim() });
    }
    onDone({ kind });
  };

  return (
    <View style={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 20 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <T style={[{ flex: 1, fontSize: 20, lineHeight: 26, letterSpacing: -0.4, color: C.ink }, weight(800)]}>How does today end?</T>
        <TourTag />
      </View>
      <T style={{ fontSize: 13, lineHeight: 18, color: C.muted, marginTop: 4 }}>You are on tour, so punching out is not going home.</T>

      <View style={{ gap: 10, marginTop: 16 }}>
        {options.map((o) => {
          const on = kind === o.kind;
          return (
            <Pressable
              key={o.kind}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              accessibilityLabel={o.title + '. ' + o.sub}
              onPress={() => {
                setKind(o.kind);
                setErr(null);
              }}
              style={{
                borderRadius: 20,
                padding: 14,
                backgroundColor: on ? C.primaryTint : C.canvas,
                borderWidth: 2,
                borderColor: on ? C.primary : 'transparent',
              }}>
              <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
                <View
                  style={{
                    width: 22,
                    height: 22,
                    borderRadius: 11,
                    borderWidth: on ? 7 : 2,
                    borderColor: on ? C.primary : C.faint,
                    backgroundColor: C.surface,
                  }}
                />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <T style={[{ fontSize: 15, lineHeight: 20, color: C.ink }, weight(800)]}>{o.title}</T>
                  <T style={{ fontSize: 13, lineHeight: 18, color: C.muted, marginTop: 2 }}>{o.sub}</T>
                </View>
              </View>
              {on && o.kind === 'night_halt' ? (
                <View style={{ marginTop: 12, marginLeft: 34 }}>
                  <T style={[{ fontSize: 12, lineHeight: 16, color: C.ink }, weight(700)]}>Staying in</T>
                  <View style={{ marginTop: 4, borderWidth: 1, borderColor: C.border, borderRadius: 14, backgroundColor: C.surface, paddingHorizontal: 12 }}>
                    <Input
                      value={city}
                      accessibilityLabel="Staying in, town"
                      onChangeText={(v) => {
                        setCity(v);
                        setErr(null);
                      }}
                      placeholder="Town"
                      style={{ borderWidth: 0, minHeight: 44, paddingHorizontal: 0, backgroundColor: 'transparent' }}
                    />
                  </View>
                  <T style={[{ fontSize: 12, lineHeight: 16, color: C.ink, marginTop: 10 }, weight(700)]}>Hotel name</T>
                  <View style={{ marginTop: 4, borderWidth: 1, borderColor: C.border, borderRadius: 14, backgroundColor: C.surface, paddingHorizontal: 12 }}>
                    <Input
                      value={hotel}
                      accessibilityLabel="Hotel name"
                      onChangeText={setHotel}
                      placeholder="Hotel or lodge"
                      style={{ borderWidth: 0, minHeight: 44, paddingHorizontal: 0, backgroundColor: 'transparent' }}
                    />
                  </View>
                </View>
              ) : null}
            </Pressable>
          );
        })}
      </View>

      {err ? <T style={[{ fontSize: 13, lineHeight: 18, color: C.danger, marginTop: 8 }, weight(600)]}>{err}</T> : null}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={kind === 'overnight' ? 'Keep the day open' : 'Next: punch-out photo'}
        onPress={next}
        style={({ pressed }) => ({
          marginTop: 16,
          minHeight: 60,
          borderRadius: 30,
          backgroundColor: C.navy,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          opacity: pressed ? 0.9 : 1,
        })}>
        <Glyph shapes={kind === 'overnight' ? MOON : CAMERA} size={18} color={C.lime} />
        <T style={[{ fontSize: 16, lineHeight: 22, color: C.onNavy }, weight(700)]}>
          {kind === 'overnight' ? 'Keep the day open' : 'Next: punch-out photo'}
        </T>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Stay punched in"
        onPress={() => onDone(null)}
        style={({ pressed }) => ({
          marginTop: 10,
          minHeight: 52,
          borderRadius: 26,
          backgroundColor: C.canvas,
          alignItems: 'center',
          justifyContent: 'center',
          opacity: pressed ? 0.85 : 1,
        })}>
        <T style={[{ fontSize: 15, lineHeight: 21, color: C.ink }, weight(700)]}>Stay punched in</T>
      </Pressable>
    </View>
  );
}

/* --------------------------------------------------------------- tour over */

function Stat({ v, l }: { v: string; l: string }) {
  return (
    <View style={{ flex: 1, minWidth: 0, backgroundColor: C.surface, borderRadius: 18, paddingVertical: 10, paddingHorizontal: 12 }}>
      <Text numberOfLines={1} style={[{ fontSize: 20, lineHeight: 25, color: C.ink }, weight(800), tabular]}>{v}</Text>
      <Text numberOfLines={1} style={[{ fontSize: 11, lineHeight: 15, color: C.muted }, weight(400)]}>{l}</Text>
    </View>
  );
}

function MoneyRow({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 10, paddingVertical: 10, borderTopWidth: 1, borderTopColor: C.hairline }}>
      <Text style={[{ fontSize: 14, lineHeight: 20, color: C.muted }, weight(400)]}>{label}</Text>
      <Text style={[{ fontSize: 14, lineHeight: 20, color: C.ink }, weight(strong ? 800 : 600), tabular]}>{value}</Text>
    </View>
  );
}

/**
 * "Tour over": what the tour came to, and the advance against what he logged
 * on its dates. Folded into the after-punch-out expenses prompt — on the day
 * the tour ends it IS that prompt — so the bills he has not added yet are one
 * tap away from the figure they would change.
 */
export function TourOverSheet({
  summary,
  onAddExpenses,
  onLater,
}: {
  summary: TourSummary;
  onAddExpenses: () => void;
  onLater: () => void;
}) {
  const s = summary;
  const hours = Math.round(s.workedMinutes / 60);
  const dates = s.from === s.to ? dmy(s.from) : dmy(s.from) + ' – ' + dmy(s.to);
  const where = s.cities.length ? s.cities.join(' and ') + ' · ' : '';
  const verdict =
    s.settlement.kind === 'company_owes'
      ? { title: 'Company owes you ' + inrFromPaise(s.settlement.paise), sub: 'Paid with your salary after your manager approves', bg: C.successBg, ink: C.success }
      : s.settlement.kind === 'return'
        ? { title: 'Return ' + inrFromPaise(s.settlement.paise) + ' of the advance', sub: 'Unless you still have bills to add', bg: C.warnBg, ink: C.warnInk }
        : { title: 'Advance and bills match', sub: 'Nothing owed either way', bg: C.successBg, ink: C.success };

  return (
    <View style={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 20 }}>
      <View style={{ backgroundColor: C.lavender, borderRadius: 22, padding: 16 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <T style={[{ flex: 1, fontSize: 26, lineHeight: 32, letterSpacing: -0.5, color: C.lavenderInk }, weight(800)]}>Tour over</T>
          <TourTag />
        </View>
        <T style={{ fontSize: 14, lineHeight: 20, color: C.lavenderMuted, marginTop: 2 }}>
          {where + dates + ' · ' + plural(s.days, 'day') + (s.nights ? ', ' + plural(s.nights, 'night') : '')}
        </T>
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 14 }}>
          <Stat v={hours + 'h'} l="worked" />
          <Stat v={String(s.visits)} l="shops visited" />
          <Stat v={compactInrFromPaise(s.orderValuePaise)} l="ordered" />
        </View>
      </View>

      <View style={{ backgroundColor: C.surface, borderRadius: 22, paddingHorizontal: 0, marginTop: 12 }}>
        <Text style={[{ fontSize: 15, lineHeight: 20, color: C.ink, paddingTop: 4, paddingBottom: 8 }, weight(800)]}>Spent on the tour</Text>
        {s.lines.length ? (
          s.lines.map((l) => <MoneyRow key={l.label} label={l.label} value={inrFromPaise(l.paise)} />)
        ) : (
          <MoneyRow label="Nothing added yet" value={inrFromPaise(0)} />
        )}
        <MoneyRow label="Total" value={inrFromPaise(s.spentPaise)} strong />
        <MoneyRow label="Advance received" value={s.advancePaise ? '− ' + inrFromPaise(s.advancePaise) : 'None'} />
      </View>

      <View style={{ backgroundColor: verdict.bg, borderRadius: 22, padding: 16, flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 12 }}>
        <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: C.surface, alignItems: 'center', justifyContent: 'center' }}>
          <Glyph shapes={s.settlement.kind === 'return' ? WALLET : TICK} size={18} color={verdict.ink} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <T style={[{ fontSize: 15, lineHeight: 20, color: verdict.ink }, weight(800)]}>{verdict.title}</T>
          <T style={{ fontSize: 12, lineHeight: 17, color: C.body }}>{verdict.sub}</T>
        </View>
      </View>

      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 12 }}>
        <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: C.warnBg, alignItems: 'center', justifyContent: 'center' }}>
          <Glyph shapes={RECEIPT} size={18} color={C.warnInk} />
        </View>
        <T style={{ flex: 1, fontSize: 14, lineHeight: 20, color: C.body }}>
          Hotel, fares, food bills and other costs: paid only if you add them, with a photo or PDF of each bill
        </T>
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Add expenses"
        onPress={onAddExpenses}
        style={({ pressed }) => ({
          marginTop: 18,
          minHeight: 60,
          borderRadius: 30,
          backgroundColor: C.navy,
          alignItems: 'center',
          justifyContent: 'center',
          opacity: pressed ? 0.9 : 1,
        })}>
        <T style={[{ fontSize: 17, lineHeight: 24, color: C.onNavy }, weight(700)]}>Add expenses</T>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Later"
        onPress={onLater}
        style={({ pressed }) => ({
          marginTop: 10,
          minHeight: 52,
          borderRadius: 26,
          backgroundColor: C.canvas,
          alignItems: 'center',
          justifyContent: 'center',
          opacity: pressed ? 0.85 : 1,
        })}>
        <T style={[{ fontSize: 15, lineHeight: 21, color: C.ink }, weight(700)]}>Later</T>
      </Pressable>
    </View>
  );
}

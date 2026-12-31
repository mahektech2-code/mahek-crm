import React from 'react';
import { Text, View } from 'react-native';

import { Glyph, type GlyphShape } from '../me/kit';
import { CountUp } from '../ui/motion';
import { color as C, weight, tabular, type as typeScale } from '../../theme/tokens';

/**
 * A figure with what it was against.
 *
 * Both, always. The percentage on its own hides that a target was small, and
 * the number on its own hides that it was missed. Version 3 draws each as its
 * own white card, two to a row, with the achievement as a tag.
 */
export function Figure({
  label,
  glyph,
  value,
  target,
  base,
  bp,
  count,
  bare = false,
}: {
  label: string;
  glyph: GlyphShape[];
  value: string;
  /*
   * The figure as a number, where it is one worth watching move. When the
   * office's live answer replaces the synced copy, revenue and volume run to
   * their new values rather than changing in place — so a morning's orders
   * landing reads as the figure rising. Not from zero: the figure itself is not
   * news on arrival, only its movement is.
   */
  count?: { n: number; format: (n: number) => string };
  target: string | null;
  /*
   * WHAT THE FIGURE IS A SHARE OF, for the two components where it is one.
   *
   * Collection is old debt worked down and activity is tasks completed out of
   * tasks set, and both were drawn as a bare number against an implied target.
   * "₹2.4L of ₹4.86L" told him the target and never what the target was 60% of
   * — so the one figure that explains his own number was on no screen he can
   * open. Null where the office sent none, which an older row legitimately is.
   */
  base?: string | null;
  bp: number | null;
  /** The target is a sentence of its own ("3 formulations set"), not "of" a figure. */
  bare?: boolean;
}) {
  const valueStyle = [typeScale.body, { fontSize: 24, lineHeight: 30, letterSpacing: -0.48, color: C.ink, marginTop: 6 }, weight(800), tabular];
  const met = bp !== null && bp >= 10_000;
  return (
    <View style={{ flex: 1, minWidth: 0, backgroundColor: C.surface, borderRadius: 20, padding: 14 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Glyph shapes={glyph} size={14} color={C.muted} />
        <Text numberOfLines={1} style={[{ flexShrink: 1, fontSize: 12, color: C.muted }, weight(700)]}>{label}</Text>
      </View>
      {count ? (
        <CountUp value={count.n} format={count.format} style={valueStyle} />
      ) : (
        <Text style={valueStyle}>{value}</Text>
      )}
      <Text style={{ marginTop: 4, fontSize: 12, lineHeight: 17, color: target ? C.muted : C.faint }}>
        {target ? (bare ? target : `of ${target}`) : 'no target'}
      </Text>
      {base ? <Text style={{ marginTop: 2, fontSize: 12, lineHeight: 17, color: C.muted }}>{base}</Text> : null}
      {bp === null ? null : (
        <View
          style={{
            marginTop: 8,
            alignSelf: 'flex-start',
            minHeight: 26,
            paddingVertical: 3,
            paddingHorizontal: 9,
            borderRadius: 13,
            backgroundColor: met ? C.successBg : C.warnBg,
            justifyContent: 'center',
          }}>
          <Text style={[{ fontSize: 12, lineHeight: 17, color: met ? C.success : C.warnInk }, weight(800), tabular]}>
            {(bp / 100).toFixed(0)}%
          </Text>
        </View>
      )}
    </View>
  );
}

/**
 * When the office last worked this out.
 *
 * Printed rather than hidden: these figures are a cache rebuilt hourly, and a
 * screen that implied they were live would be believed. The same courtesy the
 * credit limit and the outstanding balance already get here.
 */
export function asAt(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return 'unknown';
  return new Intl.DateTimeFormat('en-GB', {
    hour: 'numeric',
    minute: '2-digit',
    day: 'numeric',
    month: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(at);
}

export function monthName(period: string): string {
  const [y, m] = period.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  }).format(new Date(Date.UTC(y, m - 1, 15)));
}

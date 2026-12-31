import React from 'react';
import { View } from 'react-native';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';

import { AppFrame, useCameFrom } from '../src/components/shell/AppFrame';
import { T } from '../src/components/ui/primitives';
import { Glyph, type GlyphShape } from '../src/components/me/kit';
import { Appear } from '../src/components/ui/motion';
import { Figure, asAt } from '../src/components/performance/figure';
import { useCustomerTargets } from '../src/components/performance/customer-targets';
import { color as C, weight } from '../src/theme/tokens';
import { inrFromPaise, todayIst } from '../src/lib/format';
import { periodFor, rangeWords, wholeMonth } from '../src/engines/periods';
import {
  fetchPerformance,
  listPerformance,
  litres,
  priceNotVolume,
  type PerformanceMonth,
} from '../src/data/performance';

/**
 * Revenue and volume for the period picked on Performance.
 *
 * The two are read together: a price revision moves the rupees and cannot move
 * the litres, so a month at target on one and short on the other is not the
 * month it looks like.
 */
export default function RevenueVolumeScreen() {
  const back = useCameFrom('performance');
  const { start, end } = useLocalSearchParams<{ start?: string; end?: string }>();
  const fallback = periodFor('this-month', todayIst());
  const from = start ?? fallback.from;
  const to = end ?? fallback.to;
  const monthKey = wholeMonth({ from, to });

  const [months, setMonths] = React.useState<PerformanceMonth[] | null>(null);
  const [live, setLive] = React.useState<
    { key: string; month: PerformanceMonth | null; error: string | null } | null
  >(null);
  const [visit, setVisit] = React.useState(0);

  useFocusEffect(
    React.useCallback(() => {
      let alive = true;
      void listPerformance().then((rows) => {
        if (!alive) return;
        setMonths(rows);
        setVisit((v) => v + 1);
      });
      return () => {
        alive = false;
      };
    }, []),
  );

  const rangeKey = `${from}..${to}`;
  React.useEffect(() => {
    if (!visit) return;
    let alive = true;
    void fetchPerformance(from, to).then((out) => {
      if (!alive) return;
      setLive(out.ok ? { key: rangeKey, month: out.month, error: null } : { key: rangeKey, month: null, error: out.error });
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rangeKey IS the period
  }, [rangeKey, visit]);

  const answered = live?.key === rangeKey ? live : null;
  const current = answered?.month ?? (monthKey ? months?.find((m) => m.period === monthKey) : null) ?? null;
  const shops = useCustomerTargets(monthKey, visit);

  return (
    <AppFrame
      tone="canvas"
      title="Revenue and volume"
      activeTab={null}
      onBack={back.go}
      contentStyle={{ paddingHorizontal: 14, paddingTop: 16, paddingBottom: 24 }}>
      <T style={{ fontSize: 12, color: C.muted, paddingHorizontal: 6 }}>
        {rangeWords({ from, to })}
        {current?.computedAt ? ` · ${current.source === 'live' ? 'worked out' : 'synced'} ${asAt(current.computedAt)}` : ''}
      </T>

      {!current ? (
        <View style={{ marginTop: 10, borderRadius: 20, backgroundColor: C.surface, padding: 16 }}>
          <T style={{ fontSize: 13, color: C.muted }}>
            {answered?.error
              ? `The office could not be reached for this period. ${answered.error}`
              : months === null || !answered
                ? 'Loading…'
                : 'Nothing to show yet.'}
          </T>
        </View>
      ) : (
        <>
          {/* `inrFromPaise`, not `inr`: every money column here is paise. */}
          <View style={{ flexDirection: 'row', gap: 10, marginTop: 10 }}>
            <Figure
              glyph={RUPEE}
              label="Revenue excl. GST"
              value={inrFromPaise(current.revenueActualPaise)}
              count={{ n: current.revenueActualPaise, format: (n) => inrFromPaise(Math.round(n)) }}
              target={current.revenueTargetPaise ? inrFromPaise(current.revenueTargetPaise) : null}
              bp={current.revenueAchievementBp}
            />
            <Figure
              glyph={DROP}
              label="Volume"
              value={litres(current.volumeActualMl)}
              count={{ n: current.volumeActualMl, format: litres }}
              target={current.volumeTargetMl ? litres(current.volumeTargetMl) : null}
              bp={current.volumeAchievementBp}
            />
          </View>

          {priceNotVolume(current) ? (
            <Appear
              delay={360}
              style={{
                backgroundColor: C.warnBg,
                borderRadius: 18,
                paddingHorizontal: 14,
                paddingVertical: 12,
                marginTop: 10,
                flexDirection: 'row',
                gap: 10,
                alignItems: 'flex-start',
              }}>
              <Glyph shapes={WARN} size={18} color={C.warnInk} />
              <T style={{ flex: 1, fontSize: 13, lineHeight: 18, color: C.warnInk }}>
                Rupee target reached, litres not. Prices went up but you sold less quantity — this month
                is not as good as it looks.
              </T>
            </Appear>
          ) : null}

          {/* Revenue counts accepted orders only, so what is still waiting is
              shown beside it and never added to it. */}
          {shops && shops.summary.waitingPaise ? (
            <View
              accessible
              style={{ marginTop: 8, minHeight: 36, borderRadius: 18, backgroundColor: C.surface, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8 }}>
              <Glyph shapes={CLOCK} size={16} color={C.warnInk} />
              <T style={[{ flex: 1, fontSize: 13, lineHeight: 18, color: C.warnInk }, weight(600)]}>
                {inrFromPaise(shops.summary.waitingPaise)} waiting for the office · not in revenue yet
              </T>
            </View>
          ) : null}
        </>
      )}
    </AppFrame>
  );
}

const RUPEE: GlyphShape[] = [{ p: 'M7 5h10M7 9h10M10 5c3 0 4 2 4 4s-2 4-5 4h-2l7 7' }];
const DROP: GlyphShape[] = [{ p: 'M12 3s6 7 6 11a6 6 0 0 1-12 0c0-4 6-11 6-11z' }];
const WARN: GlyphShape[] = [{ p: 'M12 4l9 16H3z' }, { p: 'M12 10v4M12 17h.01' }];
const CLOCK: GlyphShape[] = [{ c: [12, 12, 8] }, { p: 'M12 8v4l3 2' }];

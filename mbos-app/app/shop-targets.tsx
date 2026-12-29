import React from 'react';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';

import { AppFrame, useCameFrom } from '../src/components/shell/AppFrame';
import { CustomerTargetsCard, useCustomerTargets } from '../src/components/performance/customer-targets';
import { periodFor, wholeMonth } from '../src/engines/periods';
import { monthName } from '../src/components/performance/figure';
import { todayIst } from '../src/lib/format';
import { useStore } from '../src/state/store';

/**
 * Each shop's monthly target, for the month picked on Performance — which are
 * short, by how much, and what is still waiting for the office.
 */
export default function ShopTargetsScreen() {
  const back = useCameFrom('performance');
  const { start, end } = useLocalSearchParams<{ start?: string; end?: string }>();
  const [today, setToday] = React.useState(todayIst);
  /* Bumped on every focus, so coming back from a shop reads again. */
  const [visit, setVisit] = React.useState(0);
  useFocusEffect(
    React.useCallback(() => {
      setToday(todayIst());
      setVisit((v) => v + 1);
    }, []),
  );
  const fallback = periodFor('this-month', today);
  const monthKey = wholeMonth({ from: start ?? fallback.from, to: end ?? fallback.to });
  const shops = useCustomerTargets(monthKey, visit);
  const setStore = useStore((s) => s.set);
  const openShop = (customerId: string) => {
    setStore({ custId: customerId });
    router.push('/customer?from=shop-targets');
  };

  return (
    <AppFrame
      tone="canvas"
      title="Shop targets"
      activeTab={null}
      onBack={back.go}
      contentStyle={{ paddingHorizontal: 14, paddingTop: 6, paddingBottom: 24 }}>
      <CustomerTargetsCard
        key={monthKey ?? 'range'}
        period={monthKey}
        monthWords={monthKey ? monthName(monthKey) : ''}
        data={shops}
        today={today}
        onOpen={openShop}
      />
    </AppFrame>
  );
}

import React from 'react';
import { Pressable, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { AppFrame, BackLink, useCameFrom } from '../src/components/shell/AppFrame';
import { Card, T } from '../src/components/ui/primitives';
import { cachedMyHr, loadMyHr, type MyHr, type MyRequest } from '../src/data/my-hr';
import { dmy, inrFromPaise } from '../src/lib/format';
import { color as C, tabular, weight } from '../src/theme/tokens';
import { RequestStatus } from '../src/components/me/RequestStatus';

/**
 * MY REQUESTS (Dec 2026): everything he has asked HR for lately — leave,
 * advances, expense claims, attendance corrections and questions — with
 * where each one is. HRMS's own list (`myHr().requests`), so it says what
 * the office sees. A row opens the screen it belongs to.
 */
const ROUTE: Record<MyRequest['kind'], string> = {
  Leave: 'leave',
  Advance: 'advance',
  Expense: 'expenses',
  Correction: 'attendance',
  Help: 'talk-to-hr',
};
const KIND_WORD: Record<MyRequest['kind'], string> = {
  Leave: 'Leave',
  Advance: 'Salary advance',
  Expense: 'Expense claim',
  Correction: 'Attendance correction',
  Help: 'Question to HR',
};

export default function MyRequestsScreen() {
  const back = useCameFrom('more');
  const [me, setMe] = React.useState<MyHr | null>(cachedMyHr());
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(!cachedMyHr());

  useFocusEffect(
    React.useCallback(() => {
      let live = true;
      void loadMyHr().then((r) => {
        if (!live) return;
        setMe(r.me);
        setError(r.error);
        setLoading(false);
      });
      return () => {
        live = false;
      };
    }, []),
  );

  const rows = me?.requests ?? [];
  return (
    <AppFrame title="My requests" activeTab={null} onBack={back.go} contentStyle={{ padding: 16, paddingBottom: 32, gap: 12 }}>
      <BackLink label={back.label} onPress={back.go} />
      {loading ? (
        <Card style={{ paddingVertical: 32 }}>
          <T s="small" style={{ color: C.muted, textAlign: 'center' }}>Reading your requests…</T>
        </Card>
      ) : !me ? (
        <Card style={{ paddingVertical: 28 }}>
          <T style={[{ fontSize: 16, color: C.ink, textAlign: 'center' }, weight(600)]}>Needs a connection</T>
          <T s="small" style={{ color: C.muted, textAlign: 'center', marginTop: 4 }}>{error ?? 'Try again when you have signal.'}</T>
        </Card>
      ) : !rows.length ? (
        <Card style={{ paddingVertical: 28 }}>
          <T style={[{ fontSize: 16, color: C.ink, textAlign: 'center' }, weight(600)]}>Nothing asked lately</T>
          <T s="small" style={{ color: C.muted, textAlign: 'center', marginTop: 4 }}>Leave, advances, claims and questions to HR show here.</T>
        </Card>
      ) : (
        <Card style={{ borderRadius: 20, paddingVertical: 4 }}>
          {rows.map((r, i) => (
            <Pressable
              key={r.kind + r.id}
              accessibilityRole="button"
              accessibilityLabel={`${KIND_WORD[r.kind]}, ${r.what}, ${r.status}`}
              onPress={() => router.push(`/${ROUTE[r.kind]}?from=my-requests`)}
              style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 60, borderTopWidth: i ? 1 : 0, borderColor: C.hairline, opacity: pressed ? 0.7 : 1 })}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <T style={[{ fontSize: 12, color: C.muted }, weight(600)]}>{KIND_WORD[r.kind] + ' · ' + dmy(r.date)}</T>
                <T numberOfLines={1} style={[{ fontSize: 14.5, color: C.ink, marginTop: 1 }, weight(600)]}>
                  {r.what}
                </T>
              </View>
              {r.amountPaise ? <T style={[{ fontSize: 14, color: C.ink }, tabular, weight(700)]}>{inrFromPaise(r.amountPaise)}</T> : null}
              <RequestStatus status={r.status} />
            </Pressable>
          ))}
        </Card>
      )}
    </AppFrame>
  );
}

import React from 'react';
import { Pressable, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { AppFrame, BackLink, useCameFrom } from '../src/components/shell/AppFrame';
import { Card, Input, T } from '../src/components/ui/primitives';
import { PillButton } from '../src/components/ui/v3';
import { tourMoneyRead, tourMoneySend } from '../src/sync/api';
import { cleanAmount, paiseFromTyped } from '../src/lib/money-input';
import { dmy, inrFromPaise } from '../src/lib/format';
import { newId } from '../src/db';
import { useStore } from '../src/state/store';
import { color as C, tabular, weight } from '../src/theme/tokens';

/**
 * TOUR MONEY — outstation tours: where he slept, the advance, and what is due.
 * Every figure is the office's; this screen works nothing out. Online, like the
 * salary advance. Hotel and fresh-up bills are claimed on Expenses.
 */
type Night = { night: string; type: string; hotelName: string | null; city: string | null };
type Tour = {
  id: string;
  from: string;
  to: string;
  cities: string[];
  ended: boolean;
  approved: boolean;
  foodPaise: number;
  expensePaise: number;
  pendingPaise: number;
  paidPaise: number;
  duePaise: number;
  nights: Night[];
  advances: { id: string; requestedPaise: number; approvedPaise: number | null; paidPaise: number; status: string; note: string | null }[];
  payments: { paidOn: string; amountPaise: number; kind: string; reference: string }[];
};
type Data = { on: boolean; tours: Tour[]; balance: { payablePaise: number; outstandingAdvancePaise: number } };

const HALTS = [
  ['hotel', 'Hotel'],
  ['train', 'Train'],
  ['bus', 'Bus'],
  ['other', 'Other'],
] as const;

function nightsOf(t: Tour): string[] {
  const out: string[] = [];
  const end = Date.parse(`${t.to}T00:00:00Z`);
  for (let at = Date.parse(`${t.from}T00:00:00Z`); at < end && out.length < 31; at += 86_400_000) {
    out.push(new Date(at).toISOString().slice(0, 10));
  }
  return out;
}

export default function TourMoneyScreen() {
  const back = useCameFrom('more');
  const notify = useStore((s) => s.notify);
  const [data, setData] = React.useState<Data | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(() => {
    let live = true;
    void tourMoneyRead().then((r) => {
      if (!live) return;
      if (r.ok) {
        setData(r.data as Data);
        setError(null);
      } else setError(r.error);
    });
    return () => {
      live = false;
    };
  }, []);
  useFocusEffect(load);

  const send = async (x: Record<string, unknown>) => {
    const r = await tourMoneySend(x);
    if (!r.ok) {
      notify(r.error, 'error');
      return false;
    }
    notify(r.message);
    load();
    return true;
  };

  return (
    <AppFrame title="Tour money" activeTab={null} onBack={back.go} contentStyle={{ padding: 16, paddingBottom: 32, gap: 14 }}>
      <BackLink label={back.label} onPress={back.go} />
      {!data ? (
        <Card style={{ paddingVertical: 28 }}>
          <T s="small" style={{ color: C.muted, textAlign: 'center' }}>{error ?? 'Reading your tours…'}</T>
        </Card>
      ) : !data.on || !data.tours.length ? (
        <Card style={{ paddingVertical: 28 }}>
          <T s="small" style={{ color: C.muted, textAlign: 'center' }}>No outstation tour to show.</T>
        </Card>
      ) : (
        <>
          <Card style={{ borderRadius: 20 }}>
            <Line label="Company owes you" value={inrFromPaise(data.balance.payablePaise)} />
            <Line label="Advance still with you" value={inrFromPaise(data.balance.outstandingAdvancePaise)} />
          </Card>
          {data.tours.map((t) => (
            <TourCard key={t.id} tour={t} send={send} />
          ))}
        </>
      )}
    </AppFrame>
  );
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 3 }}>
      <T style={{ fontSize: 13.5, color: C.muted }}>{label}</T>
      <T style={[{ fontSize: 14, color: C.ink }, weight(700), tabular]}>{value}</T>
    </View>
  );
}

function TourCard({ tour, send }: { tour: Tour; send: (x: Record<string, unknown>) => Promise<boolean> }) {
  const [amount, setAmount] = React.useState('');
  const [reason, setReason] = React.useState('');
  const [sending, setSending] = React.useState(false);
  /* One id for one request, so pressing again after a lost answer is not two. */
  const [requestId, setRequestId] = React.useState(() => newId('adv'));

  const ask = async () => {
    const paise = paiseFromTyped(amount);
    if (!paise || sending) return;
    setSending(true);
    const sent = await send({ action: 'advance', id: requestId, tourId: tour.id, amountPaise: paise, reason: reason.trim() });
    if (sent) {
      setAmount('');
      setReason('');
      setRequestId(newId('adv'));
    }
    setSending(false);
  };

  return (
    <Card style={{ borderRadius: 22 }}>
      <T style={[{ fontSize: 16, color: C.ink }, weight(800)]}>{tour.cities.join(', ') || 'Tour'}</T>
      <T style={{ fontSize: 12.5, color: C.muted, marginBottom: 8 }}>
        {dmy(tour.from)} to {dmy(tour.to)}
        {tour.approved ? ' · HR approved' : tour.ended ? ' · waiting for HR' : ''}
      </T>
      <Line label="Food allowance" value={inrFromPaise(tour.foodPaise)} />
      <Line label="Approved so far" value={inrFromPaise(tour.expensePaise)} />
      {tour.pendingPaise > 0 ? <Line label="Waiting for HR" value={inrFromPaise(tour.pendingPaise)} /> : null}
      <Line label="Paid to you" value={inrFromPaise(tour.paidPaise)} />
      {tour.duePaise > 0 ? <Line label="To be paid" value={inrFromPaise(tour.duePaise)} /> : null}

      {nightsOf(tour).map((night) => {
        const row = tour.nights.find((n) => n.night === night);
        return (
          <View key={night} style={{ marginTop: 12 }}>
            <T style={[{ fontSize: 13, color: C.ink, marginBottom: 6 }, weight(700)]}>Night of {dmy(night)}</T>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {HALTS.map(([key, label]) => (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityState={{ selected: row?.type === key }}
                  onPress={() => void send({ action: 'night', tourId: tour.id, night, type: key, hotelName: row?.hotelName, city: row?.city })}
                  style={{ flex: 1, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: row?.type === key ? C.navy : C.canvas }}>
                  <T style={[{ fontSize: 13, color: row?.type === key ? C.lime : C.ink }, weight(700)]}>{label}</T>
                </Pressable>
              ))}
            </View>
            {row?.type === 'hotel' ? <HotelBoxes tourId={tour.id} row={row} send={send} /> : null}
          </View>
        );
      })}

      {tour.advances.map((a) => (
        <T key={a.id} style={{ fontSize: 12.5, color: C.body, marginTop: 10 }}>
          Advance {inrFromPaise(a.requestedPaise)}:{' '}
          {a.status === 'requested'
            ? 'waiting for HR'
            : a.status === 'rejected'
              ? `not approved — ${a.note ?? ''}`
              : `approved ${inrFromPaise(a.approvedPaise ?? 0)}, paid ${inrFromPaise(a.paidPaise)}`}
        </T>
      ))}
      {tour.payments.map((p, i) => (
        <T key={i} style={{ fontSize: 12.5, color: C.muted, marginTop: 4 }}>
          {dmy(p.paidOn)} · {inrFromPaise(p.amountPaise)} paid · ref {p.reference}
        </T>
      ))}

      {!tour.approved ? (
        <View style={{ marginTop: 14, gap: 8 }}>
          <T style={[{ fontSize: 13, color: C.ink }, weight(700)]}>Ask for an advance (₹)</T>
          <Input value={amount} onChangeText={(v) => setAmount(cleanAmount(v))} keyboardType="decimal-pad" placeholder="Amount" />
          <Input value={reason} onChangeText={setReason} placeholder="What it is for" />
          <PillButton label={sending ? 'Sending…' : 'Send request'} variant="navyLime" height={52} block onPress={ask} disabled={sending || !paiseFromTyped(amount)} />
        </View>
      ) : null}
    </Card>
  );
}

function HotelBoxes({ tourId, row, send }: { tourId: string; row: Night; send: (x: Record<string, unknown>) => Promise<boolean> }) {
  const [hotelName, setHotelName] = React.useState(row.hotelName ?? '');
  const [city, setCity] = React.useState(row.city ?? '');
  return (
    <View style={{ marginTop: 8, gap: 8 }}>
      <Input value={hotelName} onChangeText={setHotelName} placeholder="Hotel name" />
      <Input value={city} onChangeText={setCity} placeholder="City and location" />
      <PillButton label="Save hotel" variant="outline" height={44} block onPress={() => void send({ action: 'night', tourId, night: row.night, type: 'hotel', hotelName, city })} />
    </View>
  );
}

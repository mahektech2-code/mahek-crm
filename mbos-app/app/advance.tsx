import React from 'react';
import { Pressable, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { AppFrame, BackLink, useCameFrom } from '../src/components/shell/AppFrame';
import { Card, Input, T } from '../src/components/ui/primitives';
import { VoiceField } from '../src/components/ui/dictate';
import { PillButton } from '../src/components/ui/v3';
import { feedback } from '../src/components/ui/feedback';
import { ADVANCE_STEPS, advanceStep, askAdvance, cachedMyHr, loadMyHr, verdictWords, type MyHr, type MyRequest } from '../src/data/my-hr';
import { cleanAmount, paiseFromTyped } from '../src/lib/money-input';
import { dmy, inrFromPaise } from '../src/lib/format';
import { useStore } from '../src/state/store';
import { color as C, tabular, weight } from '../src/theme/tokens';

/**
 * SALARY ADVANCE (Dec 2026). Where his latest request is, how much he can
 * take, and asking for one — HRMS's own figures, read off `/api/mbos/my-hr`.
 *
 * THE LIMIT IS THE OFFICE'S ANSWER, NEVER WORKED OUT HERE. It covers what
 * earlier advances still owe and what else is waiting, which only the office
 * knows, so the phone shows the number it was given and sends the request
 * online; the server checks it again and says why if it refuses.
 *
 * Interest-free and recovered from salary: said once, on the form, because
 * it is the question everybody asks before asking.
 */
export default function AdvanceScreen() {
  const back = useCameFrom('more');
  const notify = useStore((s) => s.notify);
  const [me, setMe] = React.useState<MyHr | null>(cachedMyHr());
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(!cachedMyHr());
  const [amount, setAmount] = React.useState('');
  const [months, setMonths] = React.useState(3);
  const [reason, setReason] = React.useState('');
  const [bad, setBad] = React.useState<'amount' | 'reason' | null>(null);
  const [sending, setSending] = React.useState(false);

  const load = React.useCallback(() => {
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
  }, []);
  useFocusEffect(load);

  const adv = me?.advance ?? null;
  const latest: MyRequest | undefined = me?.requests.find((r) => r.kind === 'Advance');
  const room = adv?.verdict.roomPaise ?? 0;
  const maxMonths = adv?.maxMonths ?? 6;

  const send = async () => {
    if (sending) return;
    const paise = paiseFromTyped(amount);
    if (!paise) {
      feedback('warning');
      return setBad('amount');
    }
    if (!reason.trim()) {
      feedback('warning');
      return setBad('reason');
    }
    setSending(true);
    try {
      const r = await askAdvance({ amount, months, reason: reason.trim() });
      if (!r.ok) return notify(r.error, 'error');
      setAmount('');
      setReason('');
      setBad(null);
      notify(r.message);
      load();
    } finally {
      setSending(false);
    }
  };

  return (
    <AppFrame title="Salary advance" activeTab={null} onBack={back.go} contentStyle={{ padding: 14, paddingBottom: 32, gap: 12 }}>
      <BackLink label={back.label} onPress={back.go} />

      {loading ? (
        <Card style={{ paddingVertical: 32 }}>
          <T s="small" style={{ color: C.muted, textAlign: 'center' }}>Reading your record…</T>
        </Card>
      ) : !me ? (
        <Card style={{ paddingVertical: 28 }}>
          <T style={[{ fontSize: 16, color: C.ink, textAlign: 'center' }, weight(600)]}>Needs a connection</T>
          <T s="small" style={{ color: C.muted, textAlign: 'center', marginTop: 4 }}>{error ?? 'Try again when you have signal.'}</T>
        </Card>
      ) : (
        <>
          {latest && advanceStep(latest.status) >= 0 && latest.status !== 'Paid' ? <StatusCard r={latest} /> : null}

          <Card style={{ borderRadius: 22 }}>
            <T style={[{ fontSize: 13, color: C.muted }, weight(700)]}>How much you can take</T>
            <T style={[{ fontSize: 30, lineHeight: 36, color: room > 0 ? C.ink : C.muted, marginTop: 4 }, weight(800), tabular]}>
              {inrFromPaise(room)}
            </T>
            {adv ? (
              <>
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
                  <Figure label="Your limit" value={adv.verdict.capPaise ? inrFromPaise(adv.verdict.capPaise) : '—'} />
                  <Figure label="Still owed" value={inrFromPaise(adv.owedPaise)} />
                  <Figure label="Waiting" value={inrFromPaise(adv.pendingPaise)} />
                </View>
                <T style={{ fontSize: 12.5, lineHeight: 18, color: C.muted, marginTop: 10 }}>{verdictWords(adv.verdict, inrFromPaise)}</T>
              </>
            ) : null}
          </Card>

          {room > 0 ? (
            <Card style={{ borderRadius: 22 }}>
              <T style={[{ fontSize: 17, color: C.ink }, weight(800)]}>Ask for an advance</T>
              <T style={{ fontSize: 12.5, lineHeight: 18, color: C.muted, marginTop: 4 }}>
                Interest-free, taken back from your salary. HR checks it, management approves, accounts pays.
              </T>

              <T style={[{ fontSize: 13, color: C.ink, marginTop: 14, marginBottom: 6 }, weight(700)]}>How much (₹)</T>
              <Input
                value={amount}
                onChangeText={(v) => {
                  setAmount(cleanAmount(v));
                  if (bad === 'amount') setBad(null);
                }}
                keyboardType="decimal-pad"
                invalid={bad === 'amount'}
                placeholder={`Up to ${inrFromPaise(room)}`}
              />

              <T style={[{ fontSize: 13, color: C.ink, marginTop: 14, marginBottom: 6 }, weight(700)]}>Pay it back over</T>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {Array.from({ length: maxMonths }, (_, i) => i + 1).map((m) => (
                  <Pressable
                    key={m}
                    accessibilityRole="button"
                    accessibilityState={{ selected: m === months }}
                    accessibilityLabel={`${m} month${m === 1 ? '' : 's'}`}
                    onPress={() => setMonths(m)}
                    style={{
                      minWidth: 48,
                      height: 40,
                      paddingHorizontal: 12,
                      borderRadius: 20,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: m === months ? C.navy : C.canvas,
                    }}>
                    <T style={[{ fontSize: 14, color: m === months ? C.lime : C.ink }, weight(700)]}>{m === 1 ? '1 month' : String(m)}</T>
                  </Pressable>
                ))}
              </View>
              {paiseFromTyped(amount) > 0 ? (
                <T style={{ fontSize: 12.5, color: C.muted, marginTop: 8 }}>
                  About {inrFromPaise(Math.ceil(paiseFromTyped(amount) / months / 100) * 100)} a month from your salary
                </T>
              ) : null}

              <T style={[{ fontSize: 13, color: C.ink, marginTop: 14, marginBottom: 6 }, weight(700)]}>What it is for</T>
              <VoiceField
                value={reason}
                onChangeText={(v) => {
                  setReason(v);
                  if (bad === 'reason') setBad(null);
                }}
                invalid={bad === 'reason'}
                placeholder="Mother’s hospital bill"
              />
              {bad ? (
                <T style={{ fontSize: 12, color: C.danger, marginTop: 6 }}>
                  {bad === 'amount' ? 'Enter how much you need.' : 'HR approves on the reason. Please write it.'}
                </T>
              ) : null}

              <PillButton label={sending ? 'Sending…' : 'Send request'} variant="navyLime" height={56} block onPress={send} disabled={sending} style={{ marginTop: 16 }} />
            </Card>
          ) : null}

          <PastRequests rows={me.requests.filter((r) => r.kind === 'Advance')} />
        </>
      )}
    </AppFrame>
  );
}

function StatusCard({ r }: { r: MyRequest }) {
  const step = advanceStep(r.status);
  return (
    <View style={{ backgroundColor: C.navy, borderRadius: 24, padding: 18 }}>
      <T style={[{ fontSize: 13, color: C.onNavyMuted }, weight(700)]}>Your request · {dmy(r.date)}</T>
      <T style={[{ fontSize: 32, lineHeight: 38, color: C.onNavy, marginTop: 6 }, weight(800), tabular]}>
        {r.amountPaise != null ? inrFromPaise(r.amountPaise) : '—'}
      </T>
      <T style={{ fontSize: 12.5, color: C.onNavyMuted }}>{r.what}</T>
      <View style={{ flexDirection: 'row', gap: 6, marginTop: 16 }}>
        {ADVANCE_STEPS.map((s, i) => (
          <View key={s} style={{ flex: 1 }}>
            <View style={{ height: 6, borderRadius: 3, backgroundColor: i <= step ? C.lime : 'rgba(255,255,255,0.16)' }} />
            <T style={[{ fontSize: 11, lineHeight: 15, marginTop: 6, color: i <= step ? C.onNavy : C.onNavyMuted }, weight(i === step + 1 ? 700 : 400)]}>{s}</T>
          </View>
        ))}
      </View>
    </View>
  );
}

function PastRequests({ rows }: { rows: MyRequest[] }) {
  if (!rows.length) return null;
  return (
    <Card style={{ borderRadius: 22 }}>
      <T style={[{ fontSize: 13, color: C.muted, marginBottom: 6 }, weight(700)]}>Your requests</T>
      {rows.map((r, i) => (
        <View key={r.id} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 10, borderTopWidth: i ? 1 : 0, borderColor: C.line }}>
          <View style={{ flex: 1 }}>
            <T style={[{ fontSize: 15, color: C.ink }, weight(700), tabular]}>{r.amountPaise != null ? inrFromPaise(r.amountPaise) : r.what}</T>
            <T style={{ fontSize: 12, color: C.muted }}>{dmy(r.date)} · {r.what}</T>
          </View>
          <T style={[{ fontSize: 12.5, color: r.status === 'Paid' ? C.success : r.status === 'Declined' ? C.danger : C.warnInk }, weight(700)]}>{r.status}</T>
        </View>
      ))}
    </Card>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flex: 1, backgroundColor: C.canvas, borderRadius: 14, paddingVertical: 8, paddingHorizontal: 10 }}>
      <T style={{ fontSize: 11, color: C.muted }}>{label}</T>
      <T style={[{ fontSize: 14, color: C.ink, marginTop: 2 }, weight(800), tabular]}>{value}</T>
    </View>
  );
}

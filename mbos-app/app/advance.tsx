import React from 'react';
import { Linking, Pressable, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { AppFrame, BackLink, useCameFrom } from '../src/components/shell/AppFrame';
import { Card, Input, T } from '../src/components/ui/primitives';
import { VoiceField } from '../src/components/ui/dictate';
import { PillButton } from '../src/components/ui/v3';
import { feedback } from '../src/components/ui/feedback';
import { askAdvance, cachedMyHr, cancelAdvance, loadMyHr, verdictWords, type MyHr, type MyRequest } from '../src/data/my-hr';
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
  const askConfirm = useStore((s) => s.askConfirm);
  const [me, setMe] = React.useState<MyHr | null>(cachedMyHr());
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(!cachedMyHr());
  const [amount, setAmount] = React.useState('');
  const [months, setMonths] = React.useState(3);
  const [reason, setReason] = React.useState('');
  const [bad, setBad] = React.useState<'amount' | 'reason' | null>(null);
  const [sending, setSending] = React.useState(false);
  const [cancelling, setCancelling] = React.useState(false);
  /* Months with the company — worked out when the record arrives, never in render. */
  const [service, setService] = React.useState<number | null>(null);

  const load = React.useCallback(() => {
    let live = true;
    void loadMyHr().then((r) => {
      if (!live) return;
      setMe(r.me);
      setService(r.me?.advance?.joined ? monthsSince(r.me.advance.joined) : null);
      setError(r.error);
      setLoading(false);
    });
    return () => {
      live = false;
    };
  }, []);
  useFocusEffect(load);

  const adv = me?.advance ?? null;
  const room = adv?.verdict.roomPaise ?? 0;
  const maxMonths = adv?.maxMonths ?? 6;

  const cancel = () => {
    const open = me?.advanceOpen;
    if (!open || cancelling) return;
    askConfirm({
      title: 'Cancel this request?',
      body: inrFromPaise(open.amountPaise) + ' asked on ' + dmy(open.appliedOn) + '. You can ask again later.',
      confirmLabel: 'Cancel request',
      run: async () => {
        setCancelling(true);
        try {
          const r = await cancelAdvance(open.id);
          if (!r.ok) return notify(r.error, 'error');
          notify(r.message);
          load();
        } finally {
          setCancelling(false);
        }
      },
    });
  };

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
    <AppFrame
      title="Salary advance"
      activeTab={null}
      onBack={back.go}
      hero={<T style={{ fontSize: 12, color: C.lavenderMuted, marginTop: 2 }}>No interest. Paid back from salary.</T>}
      contentStyle={{ padding: 16, paddingBottom: 32, gap: 14 }}>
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
          {me.advanceOpen ? <RequestCard me={me} onCancel={cancel} cancelling={cancelling} /> : null}

          {adv ? <LimitCard me={me} service={service} /> : null}

          {adv && adv.owedPaise > 0 ? (
            <Card style={{ borderRadius: 20, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <View style={{ flex: 1 }}>
                <T style={[{ fontSize: 15, color: C.ink }, weight(700)]}>Left to repay</T>
                <T style={{ fontSize: 12.5, color: C.muted, marginTop: 2 }}>
                  {me.advanceRepay
                    ? inrFromPaise(me.advanceRepay.monthlyPaise) + ' cut each month' + (me.advanceRepay.lastOn ? ' · last on ' + dmy(me.advanceRepay.lastOn) : '')
                    : 'Cut from your salary each month'}
                </T>
              </View>
              <T style={[{ fontSize: 20, color: C.ink }, weight(800), tabular]}>{inrFromPaise(adv.owedPaise)}</T>
            </Card>
          ) : null}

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

          <PastRequests rows={me.requests.filter((r) => r.kind === 'Advance' && r.id !== me.advanceOpen?.id)} />

          {me.hrPhone ? (
            <PillButton label={'Call HR' + (me.hrContact ? ' · ' + me.hrContact.split(' ')[0] : '')} variant="outline" height={52} block onPress={() => void Linking.openURL('tel:' + me.hrPhone)} />
          ) : null}
        </>
      )}
    </AppFrame>
  );
}

/* Where the request is, as the canvas draws it: four steps down the card, the
   one waiting named with who has it. */
const STEPS: { at: string[]; label: (hr: string) => string; sub?: (hr: string) => string }[] = [
  { at: ['Requested', 'Verified', 'Approved', 'Paid'], label: () => 'You asked' },
  { at: ['Verified', 'Approved', 'Paid'], label: () => 'HR is checking', sub: (hr) => hr },
  { at: ['Approved', 'Paid'], label: () => 'Owner approves' },
  { at: ['Paid'], label: () => 'Money in your bank' },
];

function RequestCard({ me, onCancel, cancelling }: { me: MyHr; onCancel: () => void; cancelling: boolean }) {
  const r = me.advanceOpen!;
  const monthly = Math.ceil(r.amountPaise / Math.max(1, r.months) / 10000) * 10000;
  const current = STEPS.findIndex((st) => !st.at.includes(r.status));
  const hr = me.hrContact ? me.hrContact.split(' ')[0] : 'HR';
  return (
    <Card style={{ borderRadius: 22 }}>
      <T style={{ fontSize: 13, color: C.muted }}>Your request · sent {dmy(r.appliedOn)}</T>
      <T style={[{ fontSize: 32, lineHeight: 38, color: C.ink, marginTop: 4, letterSpacing: -1 }, weight(800), tabular]}>{inrFromPaise(r.amountPaise)}</T>
      <T style={{ fontSize: 13, color: C.body }}>
        {inrFromPaise(monthly)} a month for {r.months} month{r.months === 1 ? '' : 's'}
      </T>
      <View style={{ marginTop: 14 }}>
        {STEPS.map((st, i) => {
          const done = st.at.includes(r.status);
          const now = i === current;
          return (
            <View key={i} style={{ flexDirection: 'row', gap: 12 }}>
              <View style={{ alignItems: 'center', width: 22 }}>
                <View
                  style={{
                    width: 22,
                    height: 22,
                    borderRadius: 11,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: done ? C.success : now ? C.warnBg : C.canvas,
                    borderWidth: now ? 2 : 0,
                    borderColor: C.warnInk,
                  }}>
                  {done ? <T style={[{ fontSize: 12, color: '#FFFFFF' }, weight(800)]}>✓</T> : null}
                </View>
                {i < STEPS.length - 1 ? <View style={{ width: 2, flex: 1, minHeight: 14, backgroundColor: done ? C.success : C.hairline }} /> : null}
              </View>
              <View style={{ flex: 1, paddingBottom: 12 }}>
                <T style={[{ fontSize: 14.5, color: done || now ? C.ink : C.muted }, weight(now ? 700 : 600)]}>
                  {now && i === 1 ? 'HR is checking' : i === 1 && done ? 'HR checked' : st.label(hr)}
                </T>
                {now && st.sub ? <T style={{ fontSize: 12, color: C.muted }}>{st.sub(hr)}</T> : null}
              </View>
            </View>
          );
        })}
      </View>
      {r.status === 'Requested' || r.status === 'Verified' ? (
        <PillButton label={cancelling ? 'Cancelling…' : 'Cancel request'} variant="outline" height={48} block onPress={onCancel} disabled={cancelling} style={{ marginTop: 4 }} />
      ) : null}
    </Card>
  );
}

/** "How much you can take": the limit, what is owed and waiting, and what is left — the office's figures. */
function LimitCard({ me, service }: { me: MyHr; service: number | null }) {
  const adv = me.advance!;
  const cap = adv.verdict.capPaise;
  const times = adv.monthlyPaise ? Math.round((cap / adv.monthlyPaise) * 10) / 10 : 0;
  const thisReq = me.advanceOpen?.amountPaise ?? 0;
  const otherWaiting = Math.max(0, adv.pendingPaise - thisReq);
  const room = adv.verdict.roomPaise;
  return (
    <Card style={{ borderRadius: 22 }}>
      <T style={[{ fontSize: 15, color: C.ink, marginBottom: 6 }, weight(700)]}>How much you can take</T>
      {cap ? (
        <Row
          label={(times ? (times === 1 ? '1 month’s pay' : `${times} months’ pay`) : 'Your limit') + (service != null ? ` · ${service} months with us` : '')}
          value={inrFromPaise(cap)}
        />
      ) : null}
      {adv.owedPaise ? <Row label="Still to repay" value={'− ' + inrFromPaise(adv.owedPaise)} /> : null}
      {thisReq ? <Row label="This request" value={'− ' + inrFromPaise(thisReq)} /> : null}
      {otherWaiting ? <Row label="Other requests waiting" value={'− ' + inrFromPaise(otherWaiting)} /> : null}
      <View style={{ flexDirection: 'row', alignItems: 'center', borderTopWidth: 1, borderColor: C.hairline, marginTop: 6, paddingTop: 10 }}>
        <T style={[{ flex: 1, fontSize: 15, color: C.ink }, weight(700)]}>Still open to you</T>
        <T style={[{ fontSize: 20, color: room > 0 ? C.success : C.muted }, weight(800), tabular]}>{inrFromPaise(room)}</T>
      </View>
      <T style={{ fontSize: 12.5, lineHeight: 18, color: C.muted, marginTop: 8 }}>{verdictWords(adv.verdict, inrFromPaise)}</T>
    </Card>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', minHeight: 34 }}>
      <T style={{ flex: 1, fontSize: 14, color: C.body }}>{label}</T>
      <T style={[{ fontSize: 14.5, color: C.ink }, weight(600), tabular]}>{value}</T>
    </View>
  );
}

/** Whole months from a joining date to the phone's today. Called from the load, not from render. */
function monthsSince(joined: string): number {
  const [y, m, d] = joined.split('-').map(Number);
  const now = new Date();
  let n = (now.getFullYear() - y) * 12 + (now.getMonth() + 1 - m);
  if (now.getDate() < d) n -= 1;
  return Math.max(0, n);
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

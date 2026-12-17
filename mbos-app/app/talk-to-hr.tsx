import React from 'react';
import { View } from 'react-native';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { AppFrame, BackLink, useCameFrom } from '../src/components/shell/AppFrame';
import { Card, T } from '../src/components/ui/primitives';
import { VoiceField } from '../src/components/ui/dictate';
import { PillButton } from '../src/components/ui/v3';
import { feedback } from '../src/components/ui/feedback';
import { cachedMyHr, loadMyHr, talkToHr, type MyHr } from '../src/data/my-hr';
import { dmy } from '../src/lib/format';
import { useStore } from '../src/state/store';
import { color as C, weight } from '../src/theme/tokens';
import { RequestStatus } from '../src/components/me/RequestStatus';

/**
 * TALK TO HR (Dec 2026): a question or a problem, in his own words or his
 * voice, sent as an HRMS help request — the Help screen's own handler, so it
 * reaches whoever resolves help requests and his managers, and the answer
 * comes back to his bell. Below it, what he has asked before and where each
 * stands. Sending needs a connection: the office answers it, not the phone.
 */
export default function TalkToHrScreen() {
  const back = useCameFrom('more');
  const notify = useStore((s) => s.notify);
  const [me, setMe] = React.useState<MyHr | null>(cachedMyHr());
  /* A screen may open this with the subject written — "My November payslip: ". */
  const { about } = useLocalSearchParams<{ about?: string }>();
  const [text, setText] = React.useState(about ?? '');
  const [bad, setBad] = React.useState(false);
  const [sending, setSending] = React.useState(false);

  const load = React.useCallback(() => {
    let live = true;
    void loadMyHr().then((r) => {
      if (live && r.me) setMe(r.me);
    });
    return () => {
      live = false;
    };
  }, []);
  useFocusEffect(load);

  const send = async () => {
    if (sending) return;
    if (!text.trim()) {
      setBad(true);
      feedback('warning');
      return;
    }
    setSending(true);
    try {
      const r = await talkToHr(text.trim());
      if (!r.ok) return notify(r.error, 'error');
      notify(r.message);
      setText('');
      load();
    } finally {
      setSending(false);
    }
  };

  const asked = (me?.requests ?? []).filter((r) => r.kind === 'Help');
  const who = me?.hrContact ? me.hrContact.split(' ')[0] : 'HR';

  return (
    <AppFrame title="Talk to HR" activeTab={null} onBack={back.go} contentStyle={{ padding: 16, paddingBottom: 32, gap: 16 }}>
      <BackLink label={back.label} onPress={back.go} />
      <Card style={{ borderRadius: 20 }}>
        <T style={[{ fontSize: 17, color: C.ink }, weight(800)]}>What do you want to ask?</T>
        <T style={{ fontSize: 13, lineHeight: 19, color: C.muted, marginTop: 4, marginBottom: 12 }}>
          {who} reads it and answers in your notifications. Write it or tap the mic and speak.
        </T>
        <VoiceField
          value={text}
          onChangeText={(v) => {
            setText(v);
            if (bad) setBad(false);
          }}
          invalid={bad}
          placeholder="My salary for November is less than usual"
        />
        {bad ? <T style={{ fontSize: 12, color: C.danger, marginTop: 6 }}>Write what you want to ask.</T> : null}
        <PillButton label={sending ? 'Sending…' : 'Send to HR'} variant="navyLime" height={56} block onPress={send} disabled={sending} style={{ marginTop: 16 }} />
      </Card>

      {asked.length ? (
        <View>
          <T style={[{ fontSize: 13, color: C.ink, marginHorizontal: 4, marginBottom: 8 }, weight(700)]}>Asked before</T>
          <Card style={{ borderRadius: 20, paddingVertical: 4 }}>
            {asked.map((r, i) => (
              <View key={r.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 52, borderTopWidth: i ? 1 : 0, borderColor: C.hairline }}>
                <View style={{ flex: 1 }}>
                  <T numberOfLines={1} style={[{ fontSize: 14.5, color: C.ink }, weight(600)]}>{r.what}</T>
                  <T style={{ fontSize: 12, color: C.muted }}>{dmy(r.date)}</T>
                </View>
                <RequestStatus status={r.status} />
              </View>
            ))}
          </Card>
        </View>
      ) : null}
    </AppFrame>
  );
}

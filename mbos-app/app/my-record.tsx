import React from 'react';
import { Pressable, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { AppFrame, BackLink, useCameFrom } from '../src/components/shell/AppFrame';
import { Card, Input, T } from '../src/components/ui/primitives';
import { PillButton, Ring } from '../src/components/ui/v3';
import { feedback } from '../src/components/ui/feedback';
import { cachedMyHr, loadMyHr, saveNominee, type MyHr } from '../src/data/my-hr';
import { useStore } from '../src/state/store';
import { dmy } from '../src/lib/format';
import { color as C, weight } from '../src/theme/tokens';

/**
 * MY RECORD (Dec 2026): how complete his HR record is, what is missing, his
 * nominee and the company things with him — HRMS's own answer, read online.
 *
 * HE FILLS IN ONE THING HERE: his nominee — who receives his dues if
 * something happens to him. Everything else is HR's to enter from his
 * documents, so a missing PAN or bank account says "HR fills this in", not
 * a form he could get wrong.
 */
const RELATIONS = ['Spouse', 'Father', 'Mother', 'Son', 'Daughter', 'Brother', 'Sister', 'Other'];

export default function MyRecordScreen() {
  const back = useCameFrom('more');
  const notify = useStore((s) => s.notify);
  const [me, setMe] = React.useState<MyHr | null>(cachedMyHr());
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(!cachedMyHr());
  const [editing, setEditing] = React.useState(false);
  const [name, setName] = React.useState('');
  const [relation, setRelation] = React.useState('');
  const [mobile, setMobile] = React.useState('');
  const [saving, setSaving] = React.useState(false);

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

  const startEdit = () => {
    setName(me?.nominee?.name ?? '');
    setRelation(me?.nominee?.relation ?? '');
    setMobile(me?.nominee?.mobile ?? '');
    setEditing(true);
  };

  const save = async () => {
    if (saving) return;
    if (!name.trim() || !relation) {
      feedback('warning');
      return notify(!name.trim() ? 'Write your nominee’s name.' : 'Choose how they are related to you.', 'error');
    }
    setSaving(true);
    try {
      const r = await saveNominee({ name: name.trim(), relation, mobile });
      if (!r.ok) return notify(r.error, 'error');
      notify(r.message);
      setEditing(false);
      load();
    } finally {
      setSaving(false);
    }
  };

  const gaps = me?.gaps ?? [];
  const done = me ? me.recordChecks - gaps.length : 0;
  const pct = me && me.recordChecks ? Math.round((done / me.recordChecks) * 100) : 0;
  const docs = (me?.documents ?? []).filter((d) => d.key !== 'address');
  const address = (me?.documents ?? []).find((d) => d.key === 'address') ?? null;
  const assets = me?.assets ?? [];
  const tellHr = () => router.push('/talk-to-hr?from=my-record');

  return (
    <AppFrame
      title="Profile & documents"
      activeTab={null}
      onBack={back.go}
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
          <Card style={{ borderRadius: 22, flexDirection: 'row', alignItems: 'center', gap: 16 }}>
            <Ring done={done} total={me.recordChecks} label={`${pct}%`} />
            <View style={{ flex: 1 }}>
              <T style={[{ fontSize: 17, color: C.ink }, weight(800)]}>
                {gaps.length === 0 ? 'Your record is complete.' : gaps.length === 1 ? 'One thing left.' : `${gaps.length} things left.`}
              </T>
              <T style={{ fontSize: 13, lineHeight: 18, color: C.muted, marginTop: 2 }}>HR checks everything you send.</T>
            </View>
          </Card>

          {/* NOMINEE — the one thing he fills in himself. */}
          <Card style={{ borderRadius: 22, borderWidth: me.nominee ? 0 : 1.5, borderColor: C.danger }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <T style={[{ flex: 1, fontSize: 16, color: C.ink }, weight(800)]}>Nominee</T>
              {me.nominee ? (
                !editing ? (
                  <Pressable accessibilityRole="button" accessibilityLabel="Change nominee" onPress={startEdit} hitSlop={8}>
                    <T style={[{ fontSize: 14, color: C.primary }, weight(700)]}>Change</T>
                  </Pressable>
                ) : null
              ) : (
                <Tag text="Missing" tone="danger" />
              )}
            </View>
            {!editing ? (
              <>
                <T style={{ fontSize: 13.5, lineHeight: 19, color: me.nominee ? C.body : C.muted, marginTop: 4 }}>
                  {me.nominee
                    ? [me.nominee.name, me.nominee.relation, me.nominee.mobile].filter(Boolean).join(' · ')
                    : 'Who gets your PF and insurance if something happens to you.'}
                </T>
                {!me.nominee ? (
                  <PillButton label="Add nominee" variant="navyLime" height={48} block onPress={startEdit} style={{ marginTop: 12 }} />
                ) : null}
              </>
            ) : (
              <>
                <T style={[{ fontSize: 13, color: C.ink, marginTop: 12, marginBottom: 6 }, weight(700)]}>Name</T>
                <Input value={name} onChangeText={setName} placeholder="Full name" />
                <T style={[{ fontSize: 13, color: C.ink, marginTop: 12, marginBottom: 6 }, weight(700)]}>Relation to you</T>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  {RELATIONS.map((r) => (
                    <Pressable
                      key={r}
                      accessibilityRole="button"
                      accessibilityState={{ selected: r === relation }}
                      onPress={() => setRelation(r)}
                      style={{ height: 36, paddingHorizontal: 14, borderRadius: 18, justifyContent: 'center', backgroundColor: r === relation ? C.navy : C.canvas }}>
                      <T style={[{ fontSize: 13.5, color: r === relation ? C.lime : C.ink }, weight(700)]}>{r}</T>
                    </Pressable>
                  ))}
                </View>
                <T style={[{ fontSize: 13, color: C.ink, marginTop: 12, marginBottom: 6 }, weight(700)]}>Their mobile</T>
                <Input value={mobile} onChangeText={(v) => setMobile(v.replace(/\D/g, '').slice(0, 10))} keyboardType="number-pad" placeholder="10 digits" />
                <View style={{ flexDirection: 'row', gap: 10, marginTop: 16 }}>
                  <PillButton label="Cancel" variant="outline" height={52} onPress={() => setEditing(false)} style={{ flex: 1 }} />
                  <PillButton label={saving ? 'Saving…' : 'Save'} variant="navyLime" height={52} onPress={save} disabled={saving} style={{ flex: 1.6 }} />
                </View>
              </>
            )}
          </Card>

          {docs.length ? (
            <View>
              <T style={[{ fontSize: 13, color: C.ink, marginHorizontal: 4, marginBottom: 8 }, weight(700)]}>Documents</T>
              <Card style={{ borderRadius: 20, paddingVertical: 4 }}>
                {docs.map((d, i) => (
                  <View key={d.key} style={{ flexDirection: 'row', alignItems: 'center', minHeight: 48, borderTopWidth: i ? 1 : 0, borderColor: C.hairline, gap: 10 }}>
                    <View style={{ flex: 1 }}>
                      <T style={[{ fontSize: 15, color: C.ink }, weight(600)]}>{d.label}</T>
                      {d.detail ? <T style={{ fontSize: 12, color: C.muted }}>{d.detail}</T> : null}
                    </View>
                    {d.status === 'checked' ? <Tag text="Checked" tone="success" /> : <Tag text="With HR" tone="warn" />}
                  </View>
                ))}
              </Card>
            </View>
          ) : null}

          {address ? (
            <Card style={{ borderRadius: 20, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <View style={{ flex: 1 }}>
                <T style={[{ fontSize: 15, color: C.ink }, weight(600)]}>Address</T>
                <T style={{ fontSize: 12.5, lineHeight: 17, color: address.detail ? C.body : C.muted }} numberOfLines={2}>
                  {address.detail ?? 'Not on your record yet'}
                </T>
              </View>
              <Pressable
                accessibilityRole="button"
                onPress={() => router.push(`/talk-to-hr?from=my-record&about=${encodeURIComponent('Please change my address to: ')}`)}
                hitSlop={8}>
                <T style={[{ fontSize: 13.5, color: C.primary }, weight(700)]}>Change with HR</T>
              </Pressable>
            </Card>
          ) : null}

          <View>
            <T style={[{ fontSize: 13, color: C.ink, marginHorizontal: 4, marginBottom: 8 }, weight(700)]}>Company things with you</T>
            <Card style={{ borderRadius: 20 }}>
              {assets.length ? (
                <>
                  <T style={[{ fontSize: 15, color: C.ink }, weight(700)]}>
                    {assets.map((a) => (a.qty > 1 ? `${a.name} × ${a.qty}` : a.name)).join(' · ')}
                  </T>
                  <T style={{ fontSize: 12.5, color: C.muted, marginTop: 3 }}>
                    Given {dmy(assets.map((a) => a.issuedOn).sort()[0])} · you signed for them
                  </T>
                </>
              ) : (
                <T style={{ fontSize: 14, color: C.muted }}>
                  {me.assetsWithMe ? `${me.assetsWithMe} with you` : 'Nothing on your name.'}
                </T>
              )}
            </Card>
          </View>

          <PillButton label="Something is wrong — tell HR" variant="outline" height={52} block onPress={tellHr} />
          <T style={{ fontSize: 12.5, color: C.muted, textAlign: 'center' }}>Checked details can only be changed by HR.</T>
        </>
      )}
    </AppFrame>
  );
}

function Tag({ text, tone }: { text: string; tone: 'success' | 'warn' | 'danger' }) {
  const bg = tone === 'success' ? C.successBg : tone === 'warn' ? C.warnBg : C.dangerBg;
  const ink = tone === 'success' ? C.success : tone === 'warn' ? C.warnInk : C.danger;
  return (
    <View style={{ height: 24, paddingHorizontal: 10, borderRadius: 12, justifyContent: 'center', backgroundColor: bg }}>
      <T style={[{ fontSize: 12, color: ink }, weight(700)]}>{text}</T>
    </View>
  );
}

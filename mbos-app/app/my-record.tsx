import React from 'react';
import { Pressable, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { AppFrame, BackLink, useCameFrom } from '../src/components/shell/AppFrame';
import { Card, Input, T } from '../src/components/ui/primitives';
import { PillButton, Ring } from '../src/components/ui/v3';
import { feedback } from '../src/components/ui/feedback';
import { cachedMyHr, loadMyHr, saveNominee, type MyHr } from '../src/data/my-hr';
import { useStore } from '../src/state/store';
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
  const hrGaps = gaps.filter((g) => g.key !== 'nominee');

  return (
    <AppFrame title="My record" activeTab={null} onBack={back.go} contentStyle={{ padding: 14, paddingBottom: 32, gap: 12 }}>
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
          <View style={{ backgroundColor: C.navy, borderRadius: 24, padding: 18, flexDirection: 'row', alignItems: 'center', gap: 16 }}>
            <Ring done={done} total={me.recordChecks} label={`${done} of ${me.recordChecks} filled`} />
            <View style={{ flex: 1 }}>
              <T style={[{ fontSize: 18, color: C.onNavy }, weight(800)]}>{gaps.length ? 'Almost there' : 'Your record is complete'}</T>
              <T style={{ fontSize: 12.5, lineHeight: 18, color: C.onNavyMuted, marginTop: 4 }}>
                {me.employee.code}
                {me.employee.position ? ' · ' + me.employee.position : ''}
                {me.employee.office ? ' · ' + me.employee.office : ''}
              </T>
            </View>
          </View>

          <Card style={{ borderRadius: 22, borderWidth: me.nominee ? 0 : 1, borderColor: C.danger }}>
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              <T style={[{ flex: 1, fontSize: 17, color: C.ink }, weight(800)]}>Nominee</T>
              {!editing ? (
                <Pressable accessibilityRole="button" accessibilityLabel={me.nominee ? 'Change nominee' : 'Add nominee'} onPress={startEdit} hitSlop={8}>
                  <T style={[{ fontSize: 14, color: C.primary }, weight(700)]}>{me.nominee ? 'Change' : 'Add'}</T>
                </Pressable>
              ) : null}
            </View>
            {!editing ? (
              <T style={{ fontSize: 14, lineHeight: 20, color: me.nominee ? C.body : C.danger, marginTop: 6 }}>
                {me.nominee
                  ? [me.nominee.name, me.nominee.relation, me.nominee.mobile].filter(Boolean).join(' · ')
                  : 'Not added. Your nominee receives your dues if something happens to you.'}
              </T>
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

          {hrGaps.length ? (
            <Card style={{ borderRadius: 22 }}>
              <T style={[{ fontSize: 13, color: C.muted }, weight(700)]}>HR still needs</T>
              {hrGaps.map((g, i) => (
                <View key={g.key} style={{ paddingVertical: 10, borderTopWidth: i ? 1 : 0, borderColor: C.line }}>
                  <T style={[{ fontSize: 15, color: C.ink }, weight(600)]}>{g.label}</T>
                </View>
              ))}
              <T style={{ fontSize: 12.5, lineHeight: 18, color: C.muted, marginTop: 6 }}>
                HR fills these in from your documents. Give them a copy, or tell the office.
              </T>
            </Card>
          ) : null}

          <Card style={{ borderRadius: 22 }}>
            <T style={[{ fontSize: 13, color: C.muted }, weight(700)]}>Company things with you</T>
            <T style={[{ fontSize: 22, color: C.ink, marginTop: 4 }, weight(800)]}>{me.assetsWithMe || 'None'}</T>
            <T style={{ fontSize: 12.5, color: C.muted, marginTop: 2 }}>Phone, SIM and anything else HR gave you. They are returned when you leave.</T>
          </Card>
        </>
      )}
    </AppFrame>
  );
}

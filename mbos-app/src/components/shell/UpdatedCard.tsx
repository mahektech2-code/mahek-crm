import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { color as C, shadow, weight } from '../../theme/tokens';
import { Icon } from '../ui/Icon';
import { useStore } from '../../state/store';
import { dismissJustUpdated } from '../../native/update-moment';

/**
 * "MBOS IS UP TO DATE" — on Home after a new version lands, with what the
 * office said is new in it, until he closes it.
 *
 * The other half of the update sheet: without it the only sign an install
 * took is the sheet no longer appearing, which reads as nothing at all, and a
 * fix nobody knows arrived is a fix people keep working around.
 */
export function UpdatedCard() {
  const updated = useStore((s) => s.justUpdated);
  if (!updated) return null;
  return (
    <View
      style={{
        backgroundColor: C.surface,
        borderRadius: 20,
        padding: 16,
        gap: 12,
        boxShadow: shadow.card,
      }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 10,
            backgroundColor: C.successBg,
            alignItems: 'center',
            justifyContent: 'center',
          }}>
          <Icon name="tick" size={20} color={C.success} strokeWidth={2.4} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={[{ fontSize: 16, lineHeight: 22, color: C.ink }, weight(700)]}>MBOS is up to date</Text>
          <Text style={[{ fontSize: 13, lineHeight: 19, color: C.muted }, weight(400)]}>Version {updated.version}</Text>
        </View>
        <Pressable
          onPress={() => void dismissJustUpdated()}
          accessibilityRole="button"
          accessibilityLabel="Close"
          hitSlop={8}
          style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="close" size={18} color={C.muted} strokeWidth={2} />
        </Pressable>
      </View>
      {updated.notes.length > 0 ? (
        <View style={{ gap: 6 }}>
          {updated.notes.map((n) => (
            <Text key={n} style={[{ fontSize: 14, lineHeight: 20, color: C.body }, weight(400)]}>
              {'• ' + n}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

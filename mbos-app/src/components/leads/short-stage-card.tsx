import React from 'react';
import { Text, View } from 'react-native';
import { PrimaryButton } from '../ui/primitives';
import { PillButton } from '../ui/v3';
import { LeadCard, StagePill } from './v3-parts';
import { SHORT_STEPS, type ShortFlow } from '../../engines/short-flow';
import { color as C, weight } from '../../theme/tokens';

/**
 * Where a direct or third-party lead stands, and the one thing to do about it.
 * The activities of a Qualified lead are the tiles under this card.
 */
export function ShortStageCard({
  flow,
  managerName,
  since,
  returnedNote,
  canVerify,
  fastAsked,
  canFastOrder,
  onAnswer,
  onVerify,
  onFastOrder,
  onSubmit,
}: {
  flow: ShortFlow;
  managerName: string | null;
  /** The day it reached this rung, already formatted. */
  since: string | null;
  returnedNote: string | null;
  /** The reader may make the manager's verification call. */
  canVerify: boolean;
  fastAsked: boolean;
  /** The office takes a fast order request only while the lead is a Prospect. */
  canFastOrder: boolean;
  onAnswer: () => void;
  onVerify: () => void;
  onFastOrder: () => void;
  onSubmit: () => void;
}) {
  const waiting = flow.phase === 'pending';
  return (
    <LeadCard style={{ borderRadius: 22 }}>
      <View
        accessible
        accessibilityLabel={flow.label + '. ' + flow.next}
        style={{ flexDirection: 'row', flexWrap: 'wrap', rowGap: 10 }}>
        {SHORT_STEPS.map((name, i) => (
          <View key={name} style={{ width: '33.33%', paddingHorizontal: 3 }}>
            <View style={{ height: 6, borderRadius: 3, backgroundColor: i < flow.step ? C.success : i === flow.step ? C.primary : C.border }} />
            <Text style={[{ marginTop: 4, fontSize: 11, lineHeight: 15, color: i === flow.step ? C.ink : C.muted }, weight(i === flow.step ? 700 : 400)]}>
              {name}
            </Text>
          </View>
        ))}
      </View>

      <Text accessibilityRole="header" style={[{ marginTop: 14, fontSize: 16, lineHeight: 22, color: C.ink }, weight(800)]}>
        {waiting ? 'Pending Manager Verification' : flow.next}
      </Text>

      {waiting ? (
        <View style={{ marginTop: 8, gap: 6 }}>
          <StagePill tone="amber" text="Waiting for call" />
          <Text style={[{ fontSize: 13, lineHeight: 19, color: C.muted }, weight(400)]}>
            {[managerName ? 'Manager: ' + managerName : null, since ? 'Sent: ' + since : null].filter(Boolean).join(' · ')}
          </Text>
          <Text style={[{ fontSize: 13, lineHeight: 19, color: C.muted }, weight(400)]}>
            {canVerify
              ? 'Call the customer, then approve, return, hold or reject.'
              : 'Nothing to do. Your Sales Manager verifies this lead and the result comes back here.'}
          </Text>
        </View>
      ) : null}

      {returnedNote && flow.phase === 'returned' ? (
        <View style={{ marginTop: 10, backgroundColor: C.warnBg, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 12 }}>
          <Text style={[{ fontSize: 14, lineHeight: 20, color: C.warnInk }, weight(600)]}>{'Returned by manager: ' + returnedNote}</Text>
        </View>
      ) : null}

      {flow.phase === 'suspect' ? (
        <PrimaryButton label="Convert to Prospect" onPress={onAnswer} style={{ marginTop: 12, minHeight: 52, borderRadius: 26 }} />
      ) : null}

      {flow.phase === 'draft' || flow.phase === 'returned' ? (
        <>
          <PrimaryButton
            label={flow.phase === 'draft' ? 'Submit for Verification' : 'Resubmit for Verification'}
            onPress={onSubmit}
            style={{ marginTop: 12, minHeight: 52, borderRadius: 26 }}
          />
          <PillButton
            label={flow.phase === 'draft' ? 'Check the answers' : 'Correct the answers'}
            variant="outline"
            height={48}
            onPress={onAnswer}
            style={{ marginTop: 10 }}
          />
        </>
      ) : null}

      {canVerify && (flow.phase === 'pending' || flow.phase === 'returned') ? (
        <PillButton label="Manager verification call" variant="navyLime" height={52} onPress={onVerify} style={{ marginTop: 12 }} />
      ) : null}

      {flow.phase === 'pending' && canFastOrder ? (
        fastAsked ? (
          <Text style={[{ marginTop: 10, fontSize: 13, lineHeight: 18, color: C.muted }, weight(600)]}>
            Fast order request sent. The manager still has to verify.
          </Text>
        ) : (
          <PillButton label="Customer wants to order now" variant="outline" height={48} onPress={onFastOrder} style={{ marginTop: 10 }} />
        )
      ) : null}
    </LeadCard>
  );
}

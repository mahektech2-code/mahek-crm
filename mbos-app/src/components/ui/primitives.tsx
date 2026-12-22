import React from 'react';
import {
  Animated,
  View,
  Text,
  Pressable,
  TextInput,
  StyleSheet,
  type ViewStyle,
  type TextStyle,
  type StyleProp,
} from 'react-native';
import { BADGE, color as C, HIT, radius, shadow, type, weight, tabular, type BadgeTone } from '../../theme/tokens';
import { FillBar, Presence, useReduceMotion, usePressScale, useShake, EASE } from './motion';
import { feedback } from './feedback';
import type { HealthBandValue } from '../../data/customers';

/**
 * A pressable that scales has two boxes: the wrapper that carries the
 * transform, and the button inside it. Layout has to go on the OUTER one and
 * appearance on the inner, or the two fight.
 *
 * This is not theoretical. `style={{ flex: 1 }}` on a Cancel/Save pair landed
 * on the inner button while the wrapper sized to its content, so thirteen
 * paired buttons across the app stopped dividing their row — the symptom being
 * two buttons huddled at one end of a sheet instead of filling it.
 *
 * Splitting here means every call site keeps writing the obvious thing and it
 * simply works.
 */
const LAYOUT_KEYS = [
  'flex', 'flexGrow', 'flexShrink', 'flexBasis', 'alignSelf',
  'width', 'minWidth', 'maxWidth',
  'margin', 'marginTop', 'marginBottom', 'marginLeft', 'marginRight',
  'marginHorizontal', 'marginVertical', 'marginStart', 'marginEnd',
  'position', 'top', 'bottom', 'left', 'right', 'zIndex',
] as const;

function splitStyle(style: StyleProp<ViewStyle>): { outer: ViewStyle; inner: ViewStyle } {
  const flat = (StyleSheet.flatten(style) ?? {}) as Record<string, unknown>;
  const outer: Record<string, unknown> = {};
  const inner: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(flat)) {
    if ((LAYOUT_KEYS as readonly string[]).includes(k)) outer[k] = v;
    else inner[k] = v;
  }
  return { outer: outer as ViewStyle, inner: inner as ViewStyle };
}

/**
 * The pieces the design repeats on nearly every screen.
 *
 * Each one is the design's own recipe, not a generic component library: the
 * card really is 16px radius with that exact two-layer shadow, and the section
 * label really is 12px 600 uppercase at 0.04em. Keeping them here is what stops
 * twenty screens from each getting one of those values slightly wrong.
 */

/* ------------------------------------------------------------------ text */

export function T({
  s,
  style,
  children,
  numberOfLines,
  /**
   * Lets the text be long-pressed and copied.
   *
   * Off by default, because selectable body copy fights scrolling. It is on
   * for the few places holding something somebody has to get OUT of the app —
   * a mobile number on a screen whose whole purpose is a phone call, where the
   * alternative is memorising ten digits and retyping them into the dialer.
   */
  selectable,
}: {
  s?: keyof typeof type;
  style?: StyleProp<TextStyle>;
  children: React.ReactNode;
  numberOfLines?: number;
  selectable?: boolean;
}) {
  return (
    <Text style={[s ? type[s] : type.body, style]} numberOfLines={numberOfLines} selectable={selectable}>
      {children}
    </Text>
  );
}

/** The uppercase caption that sits above almost every card in the design. */
export function SectionLabel({ children, style }: { children: React.ReactNode; style?: StyleProp<TextStyle> }) {
  return <Text style={[type.label, style]}>{children}</Text>;
}

/* ------------------------------------------------------------------ card */

export function Card({
  children,
  style,
  padded = true,
}: {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  padded?: boolean;
}) {
  return <View style={[s.card, padded && { padding: 16 }, style]}>{children}</View>;
}

/** A card that clips its children — used wherever rows sit flush to the edge. */
export function ListCard({ children, style }: { children: React.ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[s.card, { overflow: 'hidden' }, style]}>{children}</View>;
}

/* ----------------------------------------------------------------- badge */

export function Badge({ tone, children, style }: { tone: BadgeTone; children: React.ReactNode; style?: StyleProp<ViewStyle> }) {
  const t = BADGE[tone];
  return (
    <View style={[s.badge, { backgroundColor: t.bg }, style]}>
      <Text style={[s.badgeText, { color: t.fg }]}>{children}</Text>
    </View>
  );
}

/* ---------------------------------------------------------------- health */

/**
 * The health score, coloured by band. It is the most-looked-at number on a
 * customer card, so it carries its own verdict rather than making the reader
 * remember where 70 and 50 sit.
 */
/**
 * The retention band, as the server computed it. `null` means the customer has
 * never ordered — not a band anybody can invent.
 *
 * The VALUES are the server's (`HealthBand` in engines/inactivity.ts) and
 * arrive on the wire; only the words are here, because this project cannot
 * import from the server's tree. Keep them in step with
 * `HEALTH_BAND_LABELS` — the wire test pins the column, not the labels.
 */
const BAND_WORD: Record<HealthBandValue, string> = {
  active: 'Active',
  'at-risk': 'At risk',
  dormant: 'Dormant',
  lost: 'Lost',
};

const BAND_COLOUR: Record<HealthBandValue, { bg: string; fg: string }> = {
  active: { bg: C.successBg, fg: C.success },
  'at-risk': { bg: C.warnBg, fg: C.warnInk },
  dormant: { bg: C.dangerBg, fg: C.danger },
  lost: { bg: C.dangerBg, fg: C.danger },
};

/** The same tone map as the web (lib/customer-status.ts): Deactivated, Lost and Dead are never green. */
const WORD_COLOUR: Record<string, { bg: string; fg: string }> = {
  Active: { bg: C.successBg, fg: C.success },
  'At Risk': { bg: C.warnBg, fg: C.warnInk },
  Inactive: { bg: C.canvas, fg: C.muted },
  Lost: { bg: C.dangerBg, fg: C.danger },
  Deactivated: { bg: C.dangerBg, fg: C.danger },
  Dead: { bg: C.dangerBg, fg: C.danger },
};

/**
 * HEALTH, AND THE TWO QUESTIONS IT ANSWERS — B3-16.
 *
 * The BAND is whether they have stopped buying, measured in their own cycles.
 * The SCORE is how the relationship is doing across five components. This drew
 * only the score, coloured at a hardcoded 70 and 50, and the manager's console
 * called a low score "At risk" — the same phrase the owner's report uses for a
 * customer who is genuinely going quiet. One shop, one afternoon, two people
 * reading one phrase and meaning different things.
 *
 * The band gets the word. The score keeps its number and never borrows it. The
 * thresholds are configuration now and arrive with the payload, because
 * nothing business-critical is a constant.
 */
export function HealthPill({
  value,
  band = null,
  word = null,
  strongAtOrAbove = 70,
  watchBelow = 40,
  large = false,
}: {
  value: number | null;
  band?: HealthBandValue | null;
  /** The server's status word; where present it replaces the local band's word and colour. */
  word?: string | null;
  strongAtOrAbove?: number;
  watchBelow?: number;
  large?: boolean;
}) {
  const tone = word ? (WORD_COLOUR[word] ?? WORD_COLOUR.Active) : band ? BAND_COLOUR[band] : null;
  const scoreFg =
    value === null
      ? C.muted
      : value >= strongAtOrAbove
        ? C.success
        : value < watchBelow
          ? C.danger
          : C.warnInk;

  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
      {/* The headline. Absent where the customer has never ordered — they have
          not stopped buying, they have not started, and a band drawn there
          would be an invention. */}
      {band || word ? (
        <View
          style={{
            minHeight: large ? 32 : 28,
            paddingHorizontal: 10,
            borderRadius: 14,
            backgroundColor: tone!.bg,
            alignItems: 'center',
            justifyContent: 'center',
          }}>
          <Text style={[{ fontSize: large ? 13 : 12, lineHeight: large ? 18 : 16, color: tone!.fg }, weight(600)]}>
            {word ?? (band ? BAND_WORD[band] : '')}
          </Text>
        </View>
      ) : null}
      {value !== null ? (
        /* "Black circle 72" was what a screen reader made of the dot. */
        <Text
          accessibilityLabel={'Health score ' + value}
          style={[{ fontSize: large ? 14 : 13, color: scoreFg }, weight(600), tabular]}>
          {'● ' + value}
        </Text>
      ) : null}
    </View>
  );
}

/* --------------------------------------------------------------- buttons */

export function PrimaryButton({
  label,
  onPress,
  disabled,
  tone = 'primary',
  /**
   * Off for a button that should be only as wide as its label — the one in an
   * empty state, say, where a full-width bar would read as the main action of
   * the screen rather than a way out of a dead end.
   */
  fullWidth = true,
  /**
   * Why the button is off, in a sentence.
   *
   * A greyed-out "Submit order" with nothing saying why leaves somebody
   * tapping it and guessing. It reaches a screen reader, and pressing the
   * disabled button surfaces it as a toast rather than doing nothing at all.
   */
  whyDisabled,
  style,
}: {
  label: string;
  onPress?: () => void;
  disabled?: boolean;
  tone?: 'primary' | 'warn' | 'navy' | 'danger' | 'lime';
  fullWidth?: boolean;
  whyDisabled?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const bg = disabled
    ? C.hairline
    : tone === 'warn'
      ? C.warn
      : tone === 'navy'
        ? C.navy
        : tone === 'danger'
          ? C.danger
          : tone === 'lime'
            ? C.lime
            : C.primary;
  const fg = disabled ? C.faint : tone === 'lime' ? C.navy : '#FFFFFF';
  const press = usePressScale();
  /* A disabled button that still answers (it has a `whyDisabled`) shakes and
     buzzes as it answers: the reason arrives as a toast at the bottom of the
     screen, and the shake is what ties that sentence to THIS button. */
  const refusal = useShake('warning');
  const { outer, inner } = splitStyle(style);

  return (
    <Animated.View
      style={[
        { transform: [...(disabled ? [] : press.style.transform), ...refusal.style.transform] },
        { alignSelf: fullWidth ? 'stretch' : 'center' },
        outer,
      ]}>
      <Pressable
        /* When a reason exists the button stays PRESSABLE and the press runs
           the handler, which already refuses with that reason in words — see
           `collect()` in pay.tsx. A button that swallows the tap teaches
           people it is broken; one that answers teaches them what is missing. */
        onPress={
          disabled && !whyDisabled
            ? undefined
            : disabled
              ? () => {
                  refusal.shake();
                  onPress?.();
                }
              : onPress
        }
        onPressIn={disabled ? undefined : press.onPressIn}
        onPressOut={disabled ? undefined : press.onPressOut}
        disabled={disabled && !whyDisabled}
        accessibilityRole="button"
        accessibilityState={{ disabled: Boolean(disabled) }}
        accessibilityHint={disabled ? whyDisabled : undefined}
        style={[
          s.primaryBtn,
          !fullWidth && s.autoWidthBtn,
          { backgroundColor: bg },
          !disabled && tone === 'primary' && { boxShadow: shadow.primary },
          inner,
        ]}>
        <Text style={[{ fontSize: 16, lineHeight: 21, color: fg, textAlign: 'center' }, weight(700)]}>{label}</Text>
      </Pressable>
    </Animated.View>
  );
}

export function SecondaryButton({
  label,
  onPress,
  fullWidth = true,
  style,
}: {
  label: string;
  onPress?: () => void;
  fullWidth?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const press = usePressScale();
  const { outer, inner } = splitStyle(style);
  return (
    <Animated.View
      style={[press.style, { alignSelf: fullWidth ? 'stretch' : 'center' }, outer]}>
      <Pressable
        onPress={onPress}
        onPressIn={press.onPressIn}
        onPressOut={press.onPressOut}
        accessibilityRole="button"
        style={({ pressed }) => [
          s.secondaryBtn,
          !fullWidth && s.autoWidthBtn,
          pressed && { backgroundColor: '#F1F4F9' },
          inner,
        ]}>
        <Text style={[{ fontSize: 16, lineHeight: 21, color: C.ink, textAlign: 'center' }, weight(600)]}>{label}</Text>
      </Pressable>
    </Animated.View>
  );
}

/** The dashed "add / explain yourself" affordance the design uses in six places. */
export function DashedButton({
  label,
  onPress,
  tone = 'muted',
  style,
}: {
  label: string;
  onPress?: () => void;
  tone?: 'muted' | 'primary';
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => [
        {
          width: '100%',
          minHeight: 52,
          borderRadius: 18,
          borderWidth: 1.5,
          borderStyle: 'dashed',
          borderColor: tone === 'primary' ? '#B9A6FF' : '#B8C2D3',
          backgroundColor: tone === 'primary' ? '#F7F4FF' : 'transparent',
          alignItems: 'center',
          justifyContent: 'center',
          paddingHorizontal: 14,
          paddingVertical: 10,
          opacity: pressed ? 0.7 : 1,
        },
        style,
      ]}>
      <Text
        style={[
          { fontSize: tone === 'primary' ? 15 : 14, lineHeight: 19, textAlign: 'center', color: tone === 'primary' ? C.primaryDeep : C.muted },
          weight(tone === 'primary' ? 700 : 600),
        ]}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * A choice chip. `selected` is the only thing that changes, and it changes
 * three properties at once — border, fill and weight — because one of them
 * alone does not read as chosen on a sunlit phone in a market.
 */
export function Choice({
  label,
  sub,
  selected,
  onPress,
  style,
}: {
  label: string;
  sub?: string;
  selected: boolean;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <Pressable
      onPress={
        onPress
          ? () => {
              /* A choice moving is felt as a tick — the same one a tab and a
                 switch give — so a chip pressed with the phone held low is
                 known to have taken. Only when it is a CHANGE: tapping the
                 chip already chosen is not news. */
              if (!selected) feedback('select');
              onPress();
            }
          : undefined
      }
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      style={[
        {
          minHeight: sub ? 56 : 48,
          borderRadius: sub ? 18 : 24,
          borderWidth: selected ? 2 : 0,
          borderColor: C.primary,
          backgroundColor: selected ? '#F7F4FF' : C.surface,
          alignItems: 'center',
          justifyContent: 'center',
          paddingHorizontal: 12,
          paddingVertical: 6,
        },
        style,
      ]}>
      <Text style={[{ fontSize: 14, lineHeight: 19, textAlign: 'center', color: selected ? C.primaryDeep : C.ink }, weight(selected ? 700 : 600)]}>
        {label}
      </Text>
      {sub ? (
        <Text style={[{ fontSize: 12, lineHeight: 16, marginTop: 2, textAlign: 'center', color: selected ? C.primaryDeep : C.muted }]}>{sub}</Text>
      ) : null}
    </Pressable>
  );
}

/* ----------------------------------------------------------------- input */

/**
 * The label a `Field` draws, handed to the `Input` inside it.
 *
 * The label is a separate Text above the box, so a screen reader landing on the
 * box heard "edit box" and nothing about what to type. Every form in the app is
 * built from `Field` around `Input`, so passing it down here names all of them
 * at once; an `accessibilityLabel` given to the Input itself still wins.
 */
const FieldLabel = React.createContext<string | undefined>(undefined);

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label?: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <View>
      {label ? <SectionLabel style={{ marginBottom: 6 }}>{label}</SectionLabel> : null}
      <FieldLabel.Provider value={label}>{children}</FieldLabel.Provider>
      {/* The error drops in under the field rather than shoving the form down a
          line in one frame — which is exactly when the thumb is on its way to
          the button below it. */}
      <Presence show={!!error}>
        <Text style={{ fontSize: 13, lineHeight: 18, color: C.danger, marginTop: 6 }}>{error}</Text>
      </Presence>
      {!error && hint ? <Text style={[type.caption, { marginTop: 6 }]}>{hint}</Text> : null}
    </View>
  );
}

export function Input({
  value,
  onChangeText,
  placeholder,
  invalid,
  keyboardType,
  secureTextEntry,
  multiline,
  style,
  wholeHint,
  ...rest
}: React.ComponentProps<typeof TextInput> & {
  invalid?: boolean;
  /**
   * A whole-number box (cans, days) says so the moment a point is typed into
   * it — `cleanWhole` keeps "1." rather than letting the next digit make 15,
   * and this is the sentence that explains why the half did not land.
   */
  wholeHint?: string;
}) {
  const [focused, setFocused] = React.useState(false);
  const fieldLabel = React.useContext(FieldLabel);
  const box = (
    <TextInput
      accessibilityLabel={fieldLabel ?? placeholder}
      value={value}
      onChangeText={onChangeText}
      placeholder={placeholder}
      placeholderTextColor={C.faint}
      keyboardType={keyboardType}
      secureTextEntry={secureTextEntry}
      multiline={multiline}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={[
        {
          width: '100%',
          minHeight: multiline ? 88 : 52,
          borderWidth: invalid || focused ? 1.5 : 1,
          borderColor: invalid ? C.danger : focused ? C.primary : C.border,
          borderRadius: multiline ? 18 : 16,
          paddingHorizontal: 14,
          paddingVertical: multiline ? 12 : 0,
          fontSize: 16,
          color: C.ink,
          backgroundColor: C.surface,
          textAlignVertical: multiline ? 'top' : 'center',
        },
        style,
      ]}
      {...rest}
    />
  );
  /* A fragment rather than a wrapping View, so the box keeps its place in the
     tree and its focus when the hint appears — a remount would drop the
     keyboard mid-number. Without a hint it is the TextInput alone, as before. */
  if (!wholeHint) return box;
  return (
    <>
      {box}
      {value?.includes('.') ? <Text style={{ fontSize: 13, lineHeight: 18, color: C.danger, marginTop: 6 }}>{wholeHint}</Text> : null}
    </>
  );
}

/* --------------------------------------------------------------- toggle */

/**
 * The design draws two sizes of this: 52×32 on the login screen and 48×28 in
 * the profile preferences. Both keep the full 48px hit area around the track,
 * which is the part that matters — the switch is small, the target is not.
 */
export function Toggle({
  on,
  onPress,
  size = 'lg',
  label,
}: {
  on: boolean;
  onPress?: () => void;
  size?: 'lg' | 'sm';
  /** What the switch turns on. Without it TalkBack reads "switch, on" and nothing else. */
  label?: string;
}) {
  const w = size === 'lg' ? 52 : 48;
  const h = size === 'lg' ? 32 : 28;
  const knob = h - 6;
  const reduce = useReduceMotion();
  /* The knob SLIDES and the track fills behind it. A switch that jumped read
     as a redraw; one that travels reads as a thing you moved. Two values
     because the knob's travel runs on the native driver and a colour cannot. */
  const travel = React.useRef(new Animated.Value(on ? 1 : 0)).current;
  const tint = React.useRef(new Animated.Value(on ? 1 : 0)).current;
  React.useEffect(() => {
    if (reduce) {
      travel.setValue(on ? 1 : 0);
      tint.setValue(on ? 1 : 0);
      return;
    }
    const a = Animated.parallel([
      Animated.timing(travel, { toValue: on ? 1 : 0, duration: 180, easing: EASE, useNativeDriver: true }),
      Animated.timing(tint, { toValue: on ? 1 : 0, duration: 180, easing: EASE, useNativeDriver: false }),
    ]);
    a.start();
    return () => a.stop();
  }, [on, reduce, travel, tint]);

  return (
    <Pressable
      onPress={
        onPress
          ? () => {
              feedback('select');
              onPress();
            }
          : undefined
      }
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: on, disabled: !onPress }}
      style={{ width: Math.max(w, HIT), height: HIT, justifyContent: 'center' }}>
      <Animated.View
        style={{
          width: w,
          height: h,
          borderRadius: h / 2,
          backgroundColor: tint.interpolate({ inputRange: [0, 1], outputRange: [C.line, C.primary] }),
        }}>
        <Animated.View
          style={{
            position: 'absolute',
            top: 3,
            left: 3,
            width: knob,
            height: knob,
            borderRadius: knob / 2,
            backgroundColor: '#FFFFFF',
            transform: [{ translateX: travel.interpolate({ inputRange: [0, 1], outputRange: [0, w - knob - 6] }) }],
          }}
        />
      </Animated.View>
    </Pressable>
  );
}

/* ------------------------------------------------------------------ misc */

/** The thin progress track used by targets, credit and the period card. */
export function Bar({ pct, fill }: { pct: number; fill: string }) {
  /* It FILLS to its value rather than appearing at it — a target bar that
     grows says "this far", one that is simply drawn says only "this". */
  return <FillBar pct={pct} fill={fill} track={C.hairline} />;
}

export function Divider({ style }: { style?: StyleProp<ViewStyle> }) {
  return <View style={[{ height: 1, backgroundColor: C.hairline }, style]} />;
}

/** A row in a list card. `first` suppresses the hairline so the card edge is clean. */
export function Row({
  children,
  onPress,
  first,
  style,
}: {
  children: React.ReactNode;
  onPress?: () => void;
  first?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const body = (
    <View
      style={[
        {
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
          paddingHorizontal: 16,
          paddingVertical: 14,
          borderTopWidth: first ? 0 : 1,
          borderTopColor: C.hairline,
        },
        style,
      ]}>
      {children}
    </View>
  );
  if (!onPress) return body;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => (pressed ? { backgroundColor: '#F7F4FF' } : null)}>
      {body}
    </Pressable>
  );
}

const s = StyleSheet.create({
  /* Version 3: a white card on the slate canvas, no outline, 20 corners and
     a shadow soft enough that the cards read as resting on the page. */
  card: {
    backgroundColor: C.surface,
    borderRadius: radius.card,
    boxShadow: '0 1px 2px rgba(15,27,51,0.04), 0 8px 24px -14px rgba(15,27,51,0.16)',
  },
  /* A pill tag, sentence case, the way Version 3 writes "Prospect" and
     "Approved". */
  badge: {
    alignSelf: 'flex-start',
    minHeight: 26,
    justifyContent: 'center',
    borderRadius: 13,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  badgeText: {
    fontSize: 12,
    lineHeight: 16,
    letterSpacing: 0,
    ...weight(700),
  },
  primaryBtn: {
    width: '100%',
    /* A MINIMUM, not a height. Two of these side by side get half the row
       each, and a label like "Ask for different cities" does not fit half a
       phone: at a fixed 52 it wrapped onto two left-aligned lines that ran
       out through the border. The label is centred and the button grows to
       hold it; 52 is still the floor for the touch target. */
    minHeight: 56,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /* Wide enough to look deliberate, never edge-to-edge. The 52 height stays,
     because the touch target should not shrink just because the label is short. */
  autoWidthBtn: {
    width: 'auto',
    minWidth: 140,
    paddingHorizontal: 24,
  },
  secondaryBtn: {
    width: '100%',
    /* A MINIMUM, not a height. Two of these side by side get half the row
       each, and a label like "Ask for different cities" does not fit half a
       phone: at a fixed 52 it wrapped onto two left-aligned lines that ran
       out through the border. The label is centred and the button grows to
       hold it; 52 is still the floor for the touch target. */
    minHeight: 56,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: C.line,
    backgroundColor: C.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

/* ---------------------------------------------------------------------------
 * THE FACTORY APP'S OWN PARTS.
 *
 * Every screen is built from React Native's views and these. Sizes are the
 * design's, in points: somebody on the floor learns where a button is and
 * stops reading, so a part that moves by a few points is a regression.
 *
 * Three rules a screen can rely on:
 *   - words are always inside a `Txt`, and nothing inherits from a box around
 *     it: a Txt says its own size, weight and colour;
 *   - in a row, whatever holds words has `flex: 1` or `flexShrink: 1`, so a
 *     long name wraps instead of pushing its neighbour off the screen;
 *   - everything pressed is a `Press`, which answers the finger.
 * ------------------------------------------------------------------------- */
import { createContext, memo, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, FlatList, Keyboard, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View, type StyleProp, type TextInputProps, type TextStyle, type ViewStyle } from "react-native";
import { ic } from "../art";
import { feel } from "./feedback";
import { lessMotion } from "./motion";
import { AVATAR, C } from "./theme";

export { C, shadow } from "./theme";
export { feel } from "./feedback";
export { FadeIn, Pulse, RiseIn, ScanLine, Spin, StepSlide } from "./motion";

/* ------------------------------------------------------------ words */

type TxtProps = {
  children?: ReactNode;
  /** Size, in points. 16 unless said. */
  s?: number;
  /** Weight: 400 unless said. */
  w?: 400 | 500 | 600 | 700 | 800;
  /** Colour: ink unless said. */
  c?: string;
  /** Line height. */
  lh?: number;
  /** Letter spacing, in points (the design's 0.06em at 13 is 0.78). */
  ls?: number;
  center?: boolean;
  mono?: boolean;
  /** Cut to this many lines, with an ellipsis. */
  lines?: number;
  style?: StyleProp<TextStyle>;
  label?: string;
};

const wt = (w: TxtProps["w"]) => (w == null ? undefined : (String(w) as TextStyle["fontWeight"]));

/** A paragraph or a label. */
export function Txt({ children, s = 16, w, c = C.ink, lh, ls, center, mono, lines, style, label }: TxtProps) {
  return (
    <Text numberOfLines={lines} ellipsizeMode="tail" accessibilityLabel={label} style={[{ fontSize: s, color: c, fontWeight: wt(w), lineHeight: lh, letterSpacing: ls, textAlign: center ? "center" : undefined, fontFamily: mono ? "monospace" : undefined }, style]}>
      {children}
    </Text>
  );
}

/** Some words inside a `Txt` drawn differently; what it does not say, it takes from the Txt. */
export function Bit({ children, s, w, c, mono, style }: Pick<TxtProps, "children" | "s" | "w" | "c" | "mono" | "style">) {
  return <Text style={[s != null && { fontSize: s }, w != null && { fontWeight: wt(w) }, c != null && { color: c }, mono && { fontFamily: "monospace" }, style]}>{children}</Text>;
}

/* ------------------------------------------------------------ pressing */

type PressProps = {
  onPress?: () => void;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  label?: string;
  disabled?: boolean;
  /** What the finger feels: a tap, one of several picked, or nothing (a scanner screen). */
  touch?: "tap" | "pick" | "none";
  /** Chosen, for a tab or one of several. */
  selected?: boolean;
  hitSlop?: number;
};

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

/** Anything that can be pressed: it dips under the finger and gives a light buzz. */
export function Press({ onPress, children, style, label, disabled, touch = "tap", selected, hitSlop }: PressProps) {
  const [a] = useState(() => new Animated.Value(0));
  const to = (v: number) => {
    if (!lessMotion()) Animated.timing(a, { toValue: v, duration: v ? 70 : 130, useNativeDriver: true }).start();
  };
  return (
    <AnimatedPressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled, selected }}
      disabled={disabled}
      hitSlop={hitSlop}
      onPressIn={() => to(1)}
      onPressOut={() => to(0)}
      onPress={() => {
        if (touch !== "none") feel[touch]();
        onPress?.();
      }}
      style={[style, { opacity: a.interpolate({ inputRange: [0, 1], outputRange: [1, 0.82] }), transform: [{ scale: a.interpolate({ inputRange: [0, 1], outputRange: [1, 0.975] }) }] }]}
    >
      {children}
    </AnimatedPressable>
  );
}

export type ButtonKind = "p" | "d" | "g" | "off" | "s" | "plain";
const BUTTON: Record<ButtonKind, { bg: string; fg: string; border?: string }> = {
  p: { bg: C.violet, fg: C.white },
  d: { bg: C.red, fg: C.white },
  g: { bg: C.green, fg: C.white },
  off: { bg: C.line2, fg: C.faint },
  s: { bg: C.white, fg: C.ink, border: C.grey },
  plain: { bg: "transparent", fg: C.violetInk },
};

/** p main · s second · g go · d danger · off cannot be pressed yet (it still says why, through onPress) · plain words only. */
export function Button({ kind = "p", label, onPress, h = 60, icon, after, fg, s = 18, style, disabled }: { kind?: ButtonKind; label: string; onPress?: () => void; h?: number; icon?: string; after?: ReactNode; fg?: string; s?: number; style?: StyleProp<ViewStyle>; disabled?: boolean }) {
  const b = BUTTON[kind], color = fg ?? b.fg;
  return (
    <Press onPress={onPress} disabled={disabled} label={label} touch={kind === "off" ? "none" : "tap"} style={[ui.button, { height: h, backgroundColor: b.bg }, b.border ? { borderWidth: 1.5, borderColor: b.border } : null, style]}>
      {icon ? ic(icon, 22, color) : null}
      <Txt s={s} w={700} c={color} center style={ui.shrink}>{label}</Txt>
      {after}
    </Press>
  );
}

/* ------------------------------------------------------------ boxes */

/** Side by side, centred on the line. */
export function Row({ children, style, gap }: { children?: ReactNode; style?: StyleProp<ViewStyle>; gap?: number }) {
  return <View style={[ui.row, gap != null && { gap }, style]}>{children}</View>;
}

export function Card({ children, style }: { children?: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[ui.card, style]}>{children}</View>;
}

/** N equal columns, filled left to right. */
export function Grid({ cols, gap, children }: { cols: number; gap: number; children: ReactNode[] }) {
  const cells = children.filter((c) => c != null && c !== false);
  const rows: ReactNode[][] = [];
  for (let i = 0; i < cells.length; i += cols) rows.push(cells.slice(i, i + cols));
  return (
    <View style={{ gap }}>
      {rows.map((r, i) => (
        <View key={i} style={{ flexDirection: "row", gap }}>
          {r.map((c, j) => <View key={j} style={ui.cell}>{c}</View>)}
          {Array.from({ length: cols - r.length }, (_, j) => <View key={"pad" + j} style={ui.cell} />)}
        </View>
      ))}
    </View>
  );
}

/** A round or square tile with an icon in the middle. */
export function IconTile({ icon, size, radius, bg, color, iconSize, style }: { icon: string; size: number; radius?: number; bg: string; color: string; iconSize: number; style?: StyleProp<ViewStyle> }) {
  return <View style={[ui.middle, { width: size, height: size, borderRadius: radius ?? size / 2, backgroundColor: bg }, style]}>{ic(icon, iconSize, color)}</View>;
}

/** The pale square a product's picture sits in. */
export function ArtWell({ w, r, children, style }: { w: number; r: number; children?: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[ui.middle, { width: w, height: w, borderRadius: r, backgroundColor: C.bg }, style]}>{children}</View>;
}

export function Pill({ l, bg, fg, style }: { l: string; bg: string; fg: string; style?: StyleProp<ViewStyle> }) {
  return (
    <View style={[ui.pill, { backgroundColor: bg }, style]}>
      <Txt s={13} w={600} c={fg} lines={1}>{l}</Txt>
    </View>
  );
}

/** A person, as their initials on their own colour. `at` is their place in the roster. */
export function Avatar({ at, ini, size = 56, onPress, label, style }: { at: number; ini: string; size?: number; onPress?: () => void; label?: string; style?: StyleProp<ViewStyle> }) {
  const box = [ui.middle, { width: size, height: size, borderRadius: size / 2, backgroundColor: AVATAR[(at < 0 ? 0 : at) % AVATAR.length] }, style];
  const words = <Txt s={Math.round(size * 0.36)} w={700} c={C.white} center>{ini}</Txt>;
  return onPress ? <Press onPress={onPress} label={label} style={box}>{words}</Press> : <View style={box}>{words}</View>;
}

export type Tone = "warn" | "bad" | "ok" | "info";
const TONES: Record<Tone, [string, string, string]> = {
  warn: [C.amberTint, C.amber, "alert"],
  bad: [C.redTint, C.red, "x"],
  ok: [C.greenTint, C.green, "check"],
  info: [C.violetTint, C.violetDeep, "help"],
};

/** Something the worker should read before going on. */
export function Notice({ t, tone = "info", style }: { t: string; tone?: Tone; style?: StyleProp<ViewStyle> }) {
  const [bg, fg, icon] = TONES[tone];
  return (
    <View style={[ui.notice, { backgroundColor: bg }, style]}>
      <View style={ui.noticeIcon}>{ic(icon, 20, fg)}</View>
      <Txt s={15} lh={21} w={600} c={fg} style={ui.shrink}>{t}</Txt>
    </View>
  );
}

/* ------------------------------------------------------------ scrolling, and the field being typed in
 * The app shrinks when the keyboard opens (`app.tsx`), but a scrolling box does not
 * move to the field being typed in. Each offers `reveal`, and a `Field` that
 * gains focus asks for itself once the keyboard is up. A form that scrolls in
 * anything but a `Scroller` loses this.
 */
/** Pulling the page down asks the office again: is it asking now, and how to ask. */
export type Pull = { on: boolean; run: () => void };
const puller = (p?: Pull) => (p ? <RefreshControl refreshing={p.on} onRefresh={p.run} colors={[C.violet]} tintColor={C.violet} /> : undefined);

type Reveal = (field: TextInput | null) => void;
const RevealCtx = createContext<Reveal | null>(null);

type Inner = { getInnerViewRef?: () => unknown };

/** Scroll `to` the field, a little below the top. Both kinds of scrolling box use this, so a field behaves the same in either. */
function showField(field: TextInput | null, scroll: unknown, to: (y: number) => void) {
  const node = (scroll as Inner | null | undefined)?.getInnerViewRef?.();
  if (!field || !node) return;
  try {
    field.measureLayout(node as never, (_x: number, y: number) => to(Math.max(0, y - 96)), () => undefined);
  } catch {
    /* A field that cannot be measured stays where it is. */
  }
}

export function Scroller({ children, style, inner, horizontal, sheet, pull }: { children?: ReactNode; style?: StyleProp<ViewStyle>; inner?: StyleProp<ViewStyle>; horizontal?: boolean; /** In a sheet: as tall as its content, up to the sheet's limit. */ sheet?: boolean; pull?: Pull }) {
  const ref = useRef<ScrollView>(null);
  const reveal = useCallback<Reveal>((field) => {
    const sv = ref.current;
    if (sv && !horizontal) showField(field, sv, (y) => sv.scrollTo({ y, animated: true }));
  }, [horizontal]);
  return (
    <RevealCtx.Provider value={reveal}>
      <ScrollView ref={ref} style={[horizontal ? ui.across : sheet ? ui.inSheet : ui.fill, style]} contentContainerStyle={inner} horizontal={horizontal} showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" refreshControl={puller(pull)}>
        {children}
      </ScrollView>
    </RevealCtx.Provider>
  );
}

type FieldProps = {
  value: string;
  onChange: (v: string) => void;
  /** Enter, or the keyboard's own done key. */
  onEnter?: () => void;
  /** number: whole digits only · decimal: a point allowed · secret: a PIN · code: an SMS code the phone can fill. */
  kind?: "text" | "number" | "decimal" | "secret" | "code" | "phone";
  placeholder?: string;
  maxLength?: number;
  autoFocus?: boolean;
  multiline?: boolean;
  /** Enter sends without leaving the box. */
  keepFocus?: boolean;
  label?: string;
  style?: StyleProp<TextStyle>;
};

const KEYBOARD: Record<NonNullable<FieldProps["kind"]>, TextInputProps["keyboardType"]> = { text: "default", number: "number-pad", decimal: "decimal-pad", secret: "number-pad", code: "number-pad", phone: "number-pad" };

export function Field({ value, onChange, onEnter, kind = "text", placeholder, maxLength, autoFocus, multiline, keepFocus, label, style }: FieldProps) {
  const reveal = useContext(RevealCtx);
  const field = useRef<TextInput>(null);
  /* Scrolled into view now, and again once the keyboard has finished opening and the window has shrunk. */
  const onFocus = useCallback(() => {
    if (!reveal) return;
    reveal(field.current);
    const sub = Keyboard.addListener("keyboardDidShow", () => {
      sub.remove();
      reveal(field.current);
    });
    setTimeout(() => sub.remove(), 1500);
  }, [reveal]);
  return (
    <TextInput
      ref={field}
      onFocus={onFocus}
      value={value}
      onChangeText={onChange}
      onSubmitEditing={onEnter}
      submitBehavior={keepFocus ? "submit" : undefined}
      keyboardType={KEYBOARD[kind]}
      secureTextEntry={kind === "secret"}
      maxLength={maxLength}
      autoFocus={autoFocus}
      placeholder={placeholder}
      placeholderTextColor={C.faint}
      accessibilityLabel={label}
      textContentType={kind === "code" ? "oneTimeCode" : undefined}
      autoComplete={kind === "code" ? "sms-otp" : kind === "phone" ? "tel" : "off"}
      multiline={multiline}
      textAlignVertical={multiline ? "top" : undefined}
      style={[ui.field, !multiline && ui.fieldLine, style]}
    />
  );
}

/* ------------------------------------------------------------ long lists */

/**
 * A list that can grow without end: only the rows on the screen are drawn.
 * `row` is drawn again only when its own item changes, so give it everything
 * it shows through the item. Use it for a list that can pass about thirty.
 */
export function LongList<T>({ items, id, row, gap = 0, head, foot, empty, style, inner, pull }: { items: readonly T[]; id: (x: T) => string; row: (x: T, i: number) => ReactNode; gap?: number; head?: ReactNode; foot?: ReactNode; empty?: ReactNode; style?: StyleProp<ViewStyle>; inner?: StyleProp<ViewStyle>; pull?: Pull }) {
  const ref = useRef<FlatList<T>>(null);
  const reveal = useCallback<Reveal>((field) => {
    const list = ref.current;
    if (list) showField(field, list.getNativeScrollRef(), (offset) => list.scrollToOffset({ offset, animated: true }));
  }, []);
  /* One component for as long as the gap is the same: a new one each time would draw every separator again. */
  const Gap = useMemo(() => (gap ? () => <View style={{ height: gap }} /> : undefined), [gap]);
  return (
    <RevealCtx.Provider value={reveal}>
      <FlatList
        ref={ref}
        data={items as T[]}
        keyExtractor={id}
        renderItem={({ item, index }) => <>{row(item, index)}</>}
        ItemSeparatorComponent={Gap}
        ListHeaderComponent={head ? <View style={{ paddingBottom: items.length ? gap : 0 }}>{head}</View> : null}
        ListFooterComponent={foot ? <View style={{ paddingTop: gap }}>{foot}</View> : null}
        ListEmptyComponent={empty ? <View style={{ paddingTop: gap }}>{empty}</View> : null}
        style={[ui.fill, style]}
        contentContainerStyle={inner}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={10}
        maxToRenderPerBatch={10}
        windowSize={7}
        removeClippedSubviews={Platform.OS === "android"}
        refreshControl={puller(pull)}
      />
    </RevealCtx.Provider>
  );
}

/** A row of a long list, drawn again only when what it is given changes. */
export const memoRow = memo;

export const ui = StyleSheet.create({
  fill: { flex: 1, minHeight: 0 },
  across: { flexGrow: 0, flexShrink: 1 },
  /* Never grows: Android would stretch the sheet to its limit round a single box. */
  inSheet: { flexGrow: 0, flexShrink: 1, flexBasis: "auto" },
  shrink: { flexShrink: 1 },
  /** Holds the words in a row: takes what is left and lets them wrap. */
  grow: { flex: 1, minWidth: 0 },
  cell: { flex: 1, minWidth: 0 },
  row: { flexDirection: "row", alignItems: "center" },
  middle: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  card: { backgroundColor: C.white, borderWidth: 1, borderColor: C.line, borderRadius: 18 },
  button: { width: "100%", borderRadius: 16, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, flexShrink: 0 },
  pill: { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", height: 26, paddingHorizontal: 10, borderRadius: 13, flexShrink: 0 },
  notice: { flexDirection: "row", gap: 10, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 14 },
  noticeIcon: { marginTop: 1, flexShrink: 0 },
  field: { color: C.ink, fontSize: 16 },
  fieldLine: { paddingVertical: 0 },
  /** A page's own scroll: the space round it and between its parts. */
  page: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 24, gap: 14 },
});

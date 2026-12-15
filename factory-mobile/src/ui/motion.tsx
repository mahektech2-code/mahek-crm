import { useEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, Animated, Easing, type StyleProp, type ViewStyle } from "react-native";

/** Does this phone ask for less movement? Then things appear in place. */
let reduced = false;
void AccessibilityInfo.isReduceMotionEnabled?.().then((v) => { reduced = v; }).catch(() => {});
AccessibilityInfo.addEventListener?.("reduceMotionChanged", (v) => { reduced = v; });
export const lessMotion = () => reduced;

const EASE = Easing.bezier(0.2, 0, 0.2, 1);

type P = { children?: ReactNode; style?: StyleProp<ViewStyle> };

/** Turns while something is working. */
export function Spin({ on = true, children, style }: P & { on?: boolean }) {
  const [a] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!on) return;
    const l = Animated.loop(Animated.timing(a, { toValue: 1, duration: 1200, easing: Easing.linear, useNativeDriver: true }));
    l.start();
    return () => { l.stop(); a.setValue(0); };
  }, [a, on]);
  return <Animated.View style={[style, { transform: [{ rotate: a.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) }] }]}>{children}</Animated.View>;
}

/** Breathes: something is waiting. */
export function Pulse({ on = true, children, style }: P & { on?: boolean }) {
  const [a] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!on) return;
    const half = (toValue: number) => Animated.timing(a, { toValue, duration: 700, easing: Easing.inOut(Easing.ease), useNativeDriver: true });
    const l = Animated.loop(Animated.sequence([half(1), half(0)]));
    l.start();
    return () => { l.stop(); a.setValue(0); };
  }, [a, on]);
  return <Animated.View style={[style, { opacity: a.interpolate({ inputRange: [0, 1], outputRange: [1, 0.35] }) }]}>{children}</Animated.View>;
}

/** The scan line, running down the 240-point viewfinder and back. */
export function ScanLine({ style }: { style?: StyleProp<ViewStyle> }) {
  const [a] = useState(() => new Animated.Value(0));
  useEffect(() => {
    const half = (toValue: number) => Animated.timing(a, { toValue, duration: 1200, easing: Easing.inOut(Easing.ease), useNativeDriver: true });
    const l = Animated.loop(Animated.sequence([half(1), half(0)]));
    l.start();
    return () => l.stop();
  }, [a]);
  return <Animated.View style={[style, { top: 14, transform: [{ translateY: a.interpolate({ inputRange: [0, 1], outputRange: [0, 202] }) }] }]} />;
}

/** Rises into place once: a sheet, a toast, a result. */
export function RiseIn({ children, style, ms = 200, from = 28 }: P & { ms?: number; from?: number }) {
  const [a] = useState(() => new Animated.Value(reduced ? 1 : 0));
  useEffect(() => {
    Animated.timing(a, { toValue: 1, duration: ms, easing: EASE, useNativeDriver: true }).start();
  }, [a, ms]);
  return <Animated.View style={[style, { opacity: a, transform: [{ translateY: a.interpolate({ inputRange: [0, 1], outputRange: [from, 0] }) }] }]}>{children}</Animated.View>;
}

/** Fades in once: the dark behind a sheet. */
export function FadeIn({ children, style, ms = 160 }: P & { ms?: number }) {
  const [a] = useState(() => new Animated.Value(reduced ? 1 : 0));
  useEffect(() => {
    Animated.timing(a, { toValue: 1, duration: ms, easing: EASE, useNativeDriver: true }).start();
  }, [a, ms]);
  return <Animated.View style={[style, { opacity: a }]}>{children}</Animated.View>;
}

/**
 * The steps of one job, moving the way the worker moves: forward comes in from
 * the right, back from the left. `step` is the place in the job.
 */
export function StepSlide({ step, children, style }: P & { step: number }) {
  const [a] = useState(() => new Animated.Value(1));
  const [way] = useState(() => new Animated.Value(1));
  const was = useRef(step);
  useEffect(() => {
    if (was.current === step) return;
    way.setValue(step > was.current ? 1 : -1);
    was.current = step;
    if (reduced) return;
    a.setValue(0);
    Animated.timing(a, { toValue: 1, duration: 220, easing: EASE, useNativeDriver: true }).start();
  }, [a, way, step]);
  const x = Animated.multiply(a.interpolate({ inputRange: [0, 1], outputRange: [36, 0] }), way);
  return <Animated.View style={[{ flex: 1, minHeight: 0 }, style, { opacity: a.interpolate({ inputRange: [0, 1], outputRange: [0.2, 1] }), transform: [{ translateX: x }] }]}>{children}</Animated.View>;
}

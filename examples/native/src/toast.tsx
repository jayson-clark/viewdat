import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AccessibilityInfo, Animated, Platform, StyleSheet, Text } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { usePalette, type Tone } from "./theme";

interface Toast {
  id: number;
  text: string;
  tone: Tone;
}

// A tiny in-app toast store: one toast at a time, the newest wins.
let current: Toast | null = null;
let nextId = 1;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function showToast(text: string, tone: Tone = "neutral", durationMs = 2500): void {
  current = { id: nextId++, text, tone };
  clearTimeout(timer);
  timer = setTimeout(() => {
    current = null;
    emit();
  }, durationMs);
  // Android announces the toast through its `accessibilityLiveRegion`; iOS has no live
  // regions, so it is announced there explicitly (doing both on Android announces twice).
  if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(text);
  emit();
}

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
const getSnapshot = () => current;

/** Renders the current toast above the app. Mount once, last in the root layout. */
/** Whether the user asked the system to reduce motion. */
function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let alive = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((v) => alive && setReduced(v));
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduced);
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return reduced;
}

export function ToastHost(): ReactNode {
  const toast = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const reduceMotion = useReducedMotion();
  const [shown, setShown] = useState<Toast | null>(toast);
  const opacity = useRef(new Animated.Value(0)).current;
  const insets = useSafeAreaInsets();
  const palette = usePalette();

  useEffect(() => {
    if (toast) {
      setShown(toast);
      Animated.timing(opacity, { toValue: 1, duration: reduceMotion ? 0 : 150, useNativeDriver: true }).start();
    } else {
      Animated.timing(opacity, { toValue: 0, duration: reduceMotion ? 0 : 200, useNativeDriver: true }).start(({ finished }) => finished && setShown(null));
    }
  }, [toast, opacity, reduceMotion]);

  // The view stays mounted while hidden: unmounting an Animated.View driven by
  // the native driver mid-animation makes React Native warn
  // "Sending `onAnimatedValueUpdate` with no listeners registered".
  const tone = shown?.tone ?? "neutral";
  const bg = tone === "neutral" ? (palette.scheme === "dark" ? "#3a3a3c" : "#1c1c1e") : palette.tone[tone];
  return (
    <Animated.View
      pointerEvents="none"
      accessibilityLiveRegion="polite"
      accessibilityElementsHidden={!shown}
      importantForAccessibility={shown ? "auto" : "no-hide-descendants"}
      style={[
        styles.toast,
        {
          bottom: insets.bottom + 24,
          backgroundColor: bg,
          opacity,
          transform: [{ translateY: reduceMotion ? 0 : opacity.interpolate({ inputRange: [0, 1], outputRange: [16, 0] }) }],
        },
      ]}
    >
      <Text style={styles.text}>{shown?.text ?? ""}</Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  toast: {
    position: "absolute",
    left: 24,
    right: 24,
    alignItems: "center",
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 12,
    elevation: 4,
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
  },
  text: { color: "#ffffff", fontSize: 15, fontWeight: "600", textAlign: "center" },
});

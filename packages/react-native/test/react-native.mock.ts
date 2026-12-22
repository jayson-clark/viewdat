// What the tests use for `react-native`, which can't load under Node: DOM elements for its components, and only the
// parts of its APIs that the package uses. `rn` is the device: tests set it, and read what was called.
import { createElement, forwardRef, type ReactNode, type Ref } from "react";
import { vi } from "vitest";

type Listener = (value: never) => void;
type Box = { width: number; height: number };

const defaults = () => ({
  os: "ios",
  /** Where every `View` is in the window. */
  top: 0,
  height: 100,
  appState: "active",
  window: { width: 400, height: 800 } as Box,
  colorScheme: "light",
  reduceMotion: false,
  modal: null as null | { presentationStyle?: string; onRequestClose?: () => void },
});

const listeners = { appState: new Set<Listener>(), window: new Set<Listener>(), colorScheme: new Set<Listener>(), reduceMotion: new Set<Listener>() };
const listen = (to: Set<Listener>, fn: Listener) => {
  to.add(fn);
  return { remove: () => void to.delete(fn) };
};
const tell = (to: Set<Listener>, value: unknown) => {
  for (const fn of [...to]) fn(value as never);
};

export const rn = {
  ...defaults(),
  listeners,
  openURL: vi.fn(async (_url: string) => true),
  configureNext: vi.fn(),
  experimental: vi.fn(),
  setAppState(s: string) {
    rn.appState = s;
    tell(listeners.appState, s);
  },
  setWindow(w: Box) {
    rn.window = w;
    tell(listeners.window, { window: w });
  },
  setColorScheme(s: string) {
    rn.colorScheme = s;
    tell(listeners.colorScheme, { colorScheme: s });
  },
  setReduceMotion(on: boolean) {
    rn.reduceMotion = on;
    tell(listeners.reduceMotion, on);
  },
  reset() {
    Object.assign(rn, defaults());
  },
};

interface Children {
  children?: ReactNode;
}

export const reactNative = {
  Platform: {
    get OS() {
      return rn.os;
    },
    select: (o: Record<string, unknown>) => o[rn.os] ?? o.default,
  },
  AppState: {
    get currentState() {
      return rn.appState;
    },
    addEventListener: (_type: "change", fn: Listener) => listen(listeners.appState, fn),
  },
  Appearance: { getColorScheme: () => rn.colorScheme, addChangeListener: (fn: Listener) => listen(listeners.colorScheme, fn) },
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => rn.reduceMotion,
    addEventListener: (_type: string, fn: Listener) => listen(listeners.reduceMotion, fn),
  },
  Dimensions: { get: () => rn.window, addEventListener: (_type: "change", fn: Listener) => listen(listeners.window, fn) },
  LayoutAnimation: {
    configureNext: rn.configureNext,
    Types: { easeInEaseOut: "easeInEaseOut", spring: "spring", linear: "linear" },
    Properties: { opacity: "opacity", scaleXY: "scaleXY" },
  },
  UIManager: {
    get setLayoutAnimationEnabledExperimental() {
      return rn.os === "android" ? rn.experimental : undefined;
    },
  },
  Linking: { openURL: rn.openURL },
  View: forwardRef((p: Children, ref: Ref<unknown>) =>
    createElement(
      "div",
      {
        ref: (el: (HTMLDivElement & { measureInWindow?: unknown }) | null) => {
          if (el) el.measureInWindow = (cb: (x: number, y: number, w: number, h: number) => void) => cb(0, rn.top, 100, rn.height);
          if (typeof ref === "function") ref(el);
          else if (ref) (ref as { current: unknown }).current = el;
        },
      },
      p.children,
    ),
  ),
  ScrollView: forwardRef((p: Children, ref: Ref<unknown>) => createElement("div", { ref: ref as never, "data-testid": "rn-scroll" }, p.children)),
  Modal: (p: Children & { presentationStyle?: string; onRequestClose?: () => void }) => {
    rn.modal = p;
    return createElement("div", { "data-testid": "rn-modal", "data-style": p.presentationStyle }, p.children);
  },
};

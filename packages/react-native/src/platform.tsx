import { useRef, type ComponentRef, type ReactNode } from "react";
import { AccessibilityInfo, Appearance, Dimensions, View } from "react-native";
import type { ThemeFont } from "@viewdat/catalog/runtime";
import type { Diagnostic } from "@viewdat/client";
import type { ViewdatPlatform } from "@viewdat/react";
import { notifyAppearScroll, useMeasuredVisibility } from "./appear.js";

// Declared here so no Node or bundler typings are needed; Metro resolves the literal call below.
declare const require: (id: string) => unknown;

/** The part of `expo-font` this uses. */
export interface ExpoFontLike {
  loadAsync(map: Record<string, { uri: string; display?: string }>): Promise<void>;
}

/**
 * `expo-font` when the app has it, else undefined. The `require` is guarded by `try`/`catch` so Metro treats
 * it as an optional dependency (as `expoFetch` does for `expo/fetch`).
 */
export function expoFont(): ExpoFontLike | undefined {
  try {
    const m = require("expo-font") as Partial<ExpoFontLike> | undefined;
    return typeof m?.loadAsync === "function" ? (m as ExpoFontLike) : undefined;
  } catch {
    return undefined;
  }
}

const registered = new Set<string>();

/**
 * Registers a theme's font files with `expo-font`. A native app addresses a weight by its own font name, so a
 * file is registered as `"{family}-{key}"` (`Fraunces-700`, `Fraunces-400italic`), and the `400` file also as `"{family}"`.
 * Once per name and url; a file that fails to load is reported as `font_failed`. Without `expo-font`: `font_unsupported`.
 */
export function loadFonts(fonts: Readonly<Record<string, ThemeFont>>, report: (d: Diagnostic) => void, font: ExpoFontLike | undefined = expoFont()): void {
  if (!font) {
    report({ code: "font_unsupported", message: "theme fonts need the optional peer dependency `expo-font`" });
    return;
  }
  for (const f of Object.values(fonts)) {
    for (const [key, uri] of Object.entries(f.files)) {
      for (const name of key === "400" ? [`${f.family}-${key}`, f.family] : [`${f.family}-${key}`]) {
        const id = `${name}|${uri}`;
        if (registered.has(id)) continue;
        registered.add(id);
        font.loadAsync({ [name]: { uri, display: "swap" } }).catch((e: unknown) => {
          registered.delete(id);
          report({ code: "font_failed", message: `theme font ${JSON.stringify(name)}: ${(e as Error)?.message ?? String(e)}`, detail: { url: uri } });
        });
      }
    }
  }
}

/**
 * A view that sizes to its content and reports whether it intersects the viewport (the `useAppear` measurement). An
 * empty one counts too: if it were hidden, the refresh that gives it content would wait for it to be shown.
 */
function Region({ onViewport, children }: { onViewport(inViewport: boolean): void; children?: ReactNode }): ReactNode {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const last = useRef<boolean | null>(null);
  const report = (now: boolean) => {
    if (last.current === now) return;
    last.current = now;
    onViewport(now);
  };
  useMeasuredVisibility(ref, true, report, true);
  return (
    <View ref={ref} collapsable={false} onLayout={notifyAppearScroll}>
      {children}
    </View>
  );
}

const scheme = (s: string | null | undefined): "light" | "dark" => (s === "dark" ? "dark" : "light");

/** What `@viewdat/react-native`'s `ViewdatProvider` adds: device facts, regions, fonts. */
export const nativePlatform: ViewdatPlatform = {
  readEnv() {
    const { width, height } = Dimensions.get("window");
    return { viewport: { width, height }, colorScheme: scheme(Appearance.getColorScheme()) };
  },
  watchEnv(set) {
    let alive = true;
    const dimensions = Dimensions.addEventListener("change", ({ window }: { window: { width: number; height: number } }) =>
      set({ viewport: { width: window.width, height: window.height } }),
    );
    const appearance = Appearance.addChangeListener(({ colorScheme }) => set({ colorScheme: scheme(colorScheme) }));
    const motion = AccessibilityInfo.addEventListener("reduceMotionChanged", (reduced) => set({ reducedMotion: reduced }));
    void AccessibilityInfo.isReduceMotionEnabled().then((reduced) => alive && set({ reducedMotion: reduced }));
    return () => {
      alive = false;
      dimensions.remove();
      appearance.remove();
      motion.remove();
    };
  },
  Region,
  loadFonts: (fonts, report) => loadFonts(fonts, report),
};

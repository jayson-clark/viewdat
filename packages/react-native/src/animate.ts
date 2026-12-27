import { AccessibilityInfo, LayoutAnimation, Platform, UIManager, type LayoutAnimationConfig } from "react-native";
import type { Animator } from "@viewdat/react";
import { own } from "@viewdat/catalog/internal";
import { createAnimator } from "@viewdat/react/internal";

/** Options for `layoutAnimations`. */
export interface LayoutAnimationsOptions {
  /**
   * The theme's `transition` tokens: transition name to a `LayoutAnimation` config. Merged over
   * the built-in `fade`, `slide` and `scale` presets; names without a preset (and `animate: true`) use `default`.
   */
  presets?: Readonly<Record<string, LayoutAnimationConfig>>;
  /** The config for `animate: true` and unknown names (default: ease in/out, 250 ms). */
  default?: LayoutAnimationConfig;
}

const ease = LayoutAnimation.Types.easeInEaseOut;
const props = LayoutAnimation.Properties;
const config = (
  duration: number,
  create?: LayoutAnimationConfig["create"],
  remove?: LayoutAnimationConfig["delete"],
  update: LayoutAnimationConfig["update"] = { type: ease },
): LayoutAnimationConfig => ({
  duration,
  ...(create && { create }),
  ...(remove && { delete: remove }),
  update,
});

const BUILT_IN: Readonly<Record<string, LayoutAnimationConfig>> = {
  fade: config(250, { type: ease, property: props.opacity }, { type: ease, property: props.opacity }),
  slide: config(
    300,
    { type: ease, property: props.opacity },
    { type: ease, property: props.opacity },
    { type: LayoutAnimation.Types.spring, springDamping: 0.85 },
  ),
  scale: config(250, { type: ease, property: props.scaleXY }, { type: ease, property: props.scaleXY }),
};
const DEFAULT = config(250, { type: ease, property: props.opacity }, { type: ease, property: props.opacity });

/**
 * Honors `animate` hints with `LayoutAnimation.configureNext`, called just before the batch is
 * rendered. Opt-in: `<ViewdatProvider animator={layoutAnimations()}>`. Skipped while the OS
 * "reduce motion" setting is on, or not yet known (the batch still applies, immediately). Create it
 * once: it keeps one app-lifetime listener. `configureNext` is armed just before React is told to
 * render the batch, so a batch that changes no layout leaves it armed for the next layout change. On Android it enables
 * `UIManager.setLayoutAnimationEnabledExperimental` where the old architecture needs it.
 */
export function layoutAnimations(options: LayoutAnimationsOptions = {}): Animator {
  // Only the old architecture needs it; the new one (Fabric, which sets `nativeFabricUIManager`) warns that it's a no-op.
  if (Platform.OS === "android" && (globalThis as { nativeFabricUIManager?: unknown }).nativeFabricUIManager == null)
    UIManager.setLayoutAnimationEnabledExperimental?.(true);
  const presets = { ...BUILT_IN, ...options.presets };
  const fallback = options.default ?? DEFAULT;
  // Conservative until the OS answers (a few ms): no animation, never an unwanted one.
  let reduceMotion = true;
  void AccessibilityInfo.isReduceMotionEnabled().then(
    (on) => {
      reduceMotion = on;
    },
    () => {
      reduceMotion = false;
    },
  );
  // Lives as long as the app: create the animator once (module scope), not per render.
  AccessibilityInfo.addEventListener("reduceMotionChanged", (on) => {
    reduceMotion = on;
  });
  return createAnimator((hint, render) => {
    if (!reduceMotion) {
      const name = hint.names.find((n) => own(presets, n) !== undefined);
      LayoutAnimation.configureNext(name === undefined ? fallback : presets[name]!);
    }
    render();
  });
}

import { defineTheme } from "@viewdat/catalog/runtime";
import type { Std } from "./catalog.js";
import { stdTokens } from "./catalog.generated.js";

/** All `defineTheme` reads of the catalog: its name and tokens. Not the components, so a theme-only bundle leaves their schemas out. */
const stdTokensCatalog = { name: "std", tokens: stdTokens } as unknown as Std;

/** What a `tone` token's theme value holds. */
export interface ToneValue {
  /** Text and icon color in this tone, and the fill of a solid control. */
  color: string;
  /** Text on a `color` fill. */
  onColor: string;
  /** A tinted background in this tone. */
  subtle: string;
}

/** What a `textStyle` token's theme value holds. */
export interface TextStyleValue {
  size: number;
  lineHeight: number;
  weight: "100" | "200" | "300" | "400" | "500" | "600" | "700" | "800" | "900";
  family?: string;
  letterSpacing?: number;
}

const tone = (color: string, onColor: string, subtle: string): ToneValue => ({ color, onColor, subtle });

/**
 * Suggested minimum widths in px for std's `breakpoint` values: pass them to `createClient({ breakpoints })`
 * (or the provider's `breakpoints` when rendering without a client). Widths are client configuration, not theme
 * values, so `$env.breakpoint`, `visible`, and breakpoint map props all follow the same ones.
 */
export const stdBreakpoints = { sm: 0, md: 768, lg: 1024 } as const;

/**
 * The default theme for the std catalog: light values, with dark values for tones, surfaces, shadows, and gradients that apply in the
 * dark color scheme (no server needed). A server theme may override all of it but the breakpoints.
 */
export const stdTheme = defineTheme(
  stdTokensCatalog,
  {
    space: { none: 0, xs: 4, sm: 8, md: 16, lg: 24, xl: 32 },
    radius: { none: 0, sm: 4, md: 8, lg: 16, full: 9999 },
    tone: {
      neutral: tone("#18181b", "#ffffff", "#f4f4f5"),
      muted: tone("#71717a", "#ffffff", "#f4f4f5"),
      primary: tone("#2563eb", "#ffffff", "#dbeafe"),
      success: tone("#15803d", "#ffffff", "#dcfce7"),
      warning: tone("#b45309", "#ffffff", "#fef3c7"),
      danger: tone("#dc2626", "#ffffff", "#fee2e2"),
    },
    surface: { base: "#ffffff", raised: "#f4f4f5", sunken: "#e4e4e7", border: "#d4d4d8" },
    // CSS `box-shadow` values, which React Native takes too.
    shadow: {
      none: "none",
      sm: "0 1px 3px rgba(0, 0, 0, 0.12)",
      md: "0 4px 12px rgba(0, 0, 0, 0.12)",
      lg: "0 12px 32px rgba(0, 0, 0, 0.16)",
    },
    // CSS `linear-gradient(...)` values, which React Native takes too. `scrim` darkens the bottom of a photo for a caption.
    gradient: {
      none: "none",
      primary: "linear-gradient(180deg, #dbeafe, #ffffff)",
      subtle: "linear-gradient(180deg, #ffffff, #f4f4f5)",
      scrim: "linear-gradient(180deg, rgba(0, 0, 0, 0) 40%, rgba(0, 0, 0, 0.6))",
    },
    textStyle: {
      display: { size: 40, lineHeight: 48, weight: "700" },
      title: { size: 32, lineHeight: 40, weight: "700" },
      heading: { size: 24, lineHeight: 32, weight: "600" },
      subheading: { size: 20, lineHeight: 28, weight: "600" },
      body: { size: 16, lineHeight: 24, weight: "400" },
      label: { size: 14, lineHeight: 20, weight: "500" },
      caption: { size: 12, lineHeight: 16, weight: "400" },
      code: { size: 14, lineHeight: 20, weight: "400", family: "monospace" },
    },
  },
  {
    dark: {
      tone: {
        neutral: tone("#fafafa", "#18181b", "#27272a"),
        muted: tone("#a1a1aa", "#18181b", "#27272a"),
        primary: tone("#60a5fa", "#0b1220", "#1e3a8a"),
        success: tone("#4ade80", "#052e16", "#14532d"),
        warning: tone("#fbbf24", "#1c1917", "#78350f"),
        danger: tone("#f87171", "#450a0a", "#7f1d1d"),
      },
      surface: { base: "#09090b", raised: "#18181b", sunken: "#000000", border: "#3f3f46" },
      gradient: {
        primary: "linear-gradient(180deg, #1e3a8a, #09090b)",
        subtle: "linear-gradient(180deg, #09090b, #18181b)",
      },
      shadow: {
        sm: "0 1px 3px rgba(0, 0, 0, 0.5)",
        md: "0 4px 12px rgba(0, 0, 0, 0.5)",
        lg: "0 12px 32px rgba(0, 0, 0, 0.6)",
      },
    },
    serverOverridable: ["space", "radius", "tone", "surface", "shadow", "gradient", "textStyle"],
  },
);

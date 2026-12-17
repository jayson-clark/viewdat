import { useColorScheme, type TextStyle } from "react-native";
import { darkThemeOf, type ThemeValues } from "@viewdat/catalog/runtime";
import { useTheme } from "@viewdat/react-native";
import { stdTheme, type TextStyleValue, type ToneValue } from "@viewdat/std/client";
import { shopTheme } from "@example/catalog/theme";
import type { catalog } from "@example/catalog";

/** The app's built-in theme (std's values plus the app's own `elevation` group), shared with the web example. */
export { shopTheme as theme };

type Tone = keyof typeof catalog.tokens.tone;
type Space = keyof typeof catalog.tokens.space;
type TextVariant = keyof typeof catalog.tokens.textStyle;

export interface Palette {
  scheme: "light" | "dark";
  /** The color of each tone (`ToneValue.color`). */
  tone: Record<Tone, string>;
  background: string;
  card: string;
  text: string;
  secondaryText: string;
  border: string;
  skeleton: string;
  onTone: string;
  elevation: Record<"flat" | "raised", number>;
}

const toneOf = (t: ThemeValues, name: Tone): ToneValue => (t.tone?.[name] ?? stdTheme.tone[name]) as ToneValue;
const surfaceOf = (t: ThemeValues, name: keyof typeof stdTheme.surface): string => (t.surface?.[name] ?? stdTheme.surface[name]) as string;

/** Colors and values out of a theme (the app's built-in one, or a view's, which a server theme may have overridden). */
function paletteOf(theme: ThemeValues, scheme: "light" | "dark"): Palette {
  const tone = Object.fromEntries((Object.keys(stdTheme.tone) as Tone[]).map((n) => [n, toneOf(theme, n).color])) as Record<Tone, string>;
  return {
    scheme,
    tone,
    background: surfaceOf(theme, "base"),
    card: surfaceOf(theme, "raised"),
    text: toneOf(theme, "neutral").color,
    secondaryText: toneOf(theme, "muted").color,
    border: surfaceOf(theme, "border"),
    skeleton: surfaceOf(theme, "sunken"),
    onTone: toneOf(theme, "primary").onColor,
    elevation: { flat: 0, raised: (theme.elevation?.raised as number | undefined) ?? 6 },
  };
}

const schemeOf = (scheme: ReturnType<typeof useColorScheme>) => (scheme === "dark" ? "dark" : "light");

/** The built-in palette for the color scheme: for the app chrome around views (the stack header, the toast, load errors). */
export function usePalette(): Palette {
  const scheme = schemeOf(useColorScheme());
  return paletteOf(scheme === "dark" ? darkThemeOf(shopTheme) : shopTheme, scheme);
}

/** The palette of the view being rendered: the built-in theme with its server theme (and the color scheme's values) applied. */
export function useViewPalette(): Palette {
  return paletteOf(useTheme(), schemeOf(useColorScheme()));
}

/** A theme value's text style as a React Native style. */
export function textStyle(theme: ThemeValues, name: TextVariant = "body"): TextStyle {
  const t = (theme.textStyle?.[name] ?? stdTheme.textStyle[name]) as TextStyleValue;
  return { fontSize: t.size, lineHeight: t.lineHeight, fontWeight: t.weight, ...(t.family && { fontFamily: t.family }) };
}

export const space = (theme: ThemeValues, s: Space | undefined, fallback = 0): number =>
  s === undefined ? fallback : ((theme.space?.[s] ?? stdTheme.space[s]) as number);
export const radius = (theme: ThemeValues, name: keyof typeof stdTheme.radius): number => (theme.radius?.[name] ?? stdTheme.radius[name]) as number;
export type { Tone, Space, TextVariant };

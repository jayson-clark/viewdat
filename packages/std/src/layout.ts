import { createContext, useContext } from "react";
import type { Responsive, ThemeValues } from "@viewdat/catalog";
import { useTheme } from "@viewdat/react";
import { ThemeContext } from "@viewdat/react/internal";
import { isBreakpointMap, levelsIn } from "@viewdat/catalog/runtime";
import { stdTheme, type TextStyleValue, type ToneValue } from "./theme.js";

// Layout shared by the web and native registries: breakpoint maps resolve to one flat style object per level
// (React Native style keys are CSS's in camelCase, so one object serves both), and the registries apply it
// (web: inline, or as media queries when a prop is a breakpoint map; native: for the current window width).

export type Style = Record<string, string | number>;
type Dir = "row" | "column" | "layers";
export type Props = Record<string, any>;

export interface BoxSize {
  width: number;
  height: number;
}

/** The flex container a node is in: what the node needs to size itself. */
export interface FlexParent {
  direction: Responsive<Dir>;
  /** The gap between children (a `space` token), which fractions leave room for. */
  gap?: Responsive<string> | undefined;
  /** The gap between children side by side, over `gap`. */
  gapX?: Responsive<string> | undefined;
  /** The gap between children one above another (between lines, in a wrapping row), over `gap`. */
  gapY?: Responsive<string> | undefined;
  /** How it aligns its children, which a node that hugs its content keeps. */
  align?: Responsive<keyof typeof ALIGN> | undefined;
  /** Native only (CSS has `calc`): the container's content size, null until it is measured. */
  content?: BoxSize | null;
  /** Native only: measures the content while something follows it. */
  follow?: (onSize: (size: BoxSize) => void) => () => void;
}

/** The nearest `Stack` or `Scroll`. Null: no flex parent. */
export const ParentContext = createContext<FlexParent | null>(null);

// ── Breakpoint maps ──

/**
 * A layout level: the breakpoints in effect, narrowest first, in the catalog's order (`[]` is `base`). A
 * breakpoint map's value at a level is that of the widest breakpoint in it the map has a key for, else `base`.
 */
export type Level = readonly string[];
export const BASE: Level = Object.freeze([]);

/** The value of a breakpoint map prop at `level` (a plain value is returned as it is). */
export function at<T>(value: Responsive<T> | undefined, level: Level): T | undefined {
  if (!isBreakpointMap(value)) return value as T | undefined;
  for (let i = level.length - 1; i >= 0; i--) {
    const v = value[level[i]!];
    if (v !== undefined) return v as T;
  }
  return value.base as T;
}

const levelCache = new WeakMap<readonly string[], Level[]>();
/** The level of `index` breakpoints in effect (0 is `base`) for the catalog's breakpoint `order`. */
export function levelAt(order: readonly string[], index: number): Level {
  let levels = levelCache.get(order);
  if (!levels) levelCache.set(order, (levels = order.map((_, i) => order.slice(0, i + 1))));
  return index <= 0 ? BASE : (levels[Math.min(index, order.length) - 1] ?? BASE);
}

/** The levels above `base` (indices into `order`, plus one; ascending) at which a prop of the node, or one of its parent's it depends on, has its own value. */
export function levelsOf(props: Props, parent: FlexParent | null, order: readonly string[]): number[] {
  const found = new Set<number>();
  for (const v of Object.values(props)) for (const l of levelsIn(v, order)) found.add(l);
  for (const v of [parent?.direction, parent?.align]) for (const l of levelsIn(v, order)) found.add(l);
  if (hasFraction(props)) for (const v of [parent?.gap, parent?.gapX, parent?.gapY]) for (const l of levelsIn(v, order)) found.add(l);
  return [...found].sort((a, b) => a - b);
}

// ── Theme values (a theme without a group or value falls back to the default theme's) ──

export function themeValue<T>(theme: ThemeValues, group: string, name: string): T {
  return ((theme[group] as Props | undefined)?.[name] ?? (stdTheme as Props)[group]?.[name]) as T;
}

// Raw values (`defineStd({ raw })`): a number of px for a `space` or `radius` token, and a hex color, or one per
// scheme, for a `surface` or `tone` token. Production clients don't validate props, so the resolvers check what they
// read: a raw value that isn't one resolves like no value at all.

const SCHEME = Symbol("viewdat-std-scheme");
const schemed = new WeakMap<ThemeValues, Partial<Record<"light" | "dark", ThemeValues>>>();
/**
 * The theme with the color scheme it is in, for raw `{ light, dark }` colors. The same object for the same theme
 * and scheme (theme values are read through it, unchanged).
 */
export function withScheme(theme: ThemeValues, scheme: "light" | "dark"): ThemeValues {
  let byScheme = schemed.get(theme);
  if (!byScheme) schemed.set(theme, (byScheme = {}));
  return (byScheme[scheme] ??= Object.create(theme, { [SCHEME]: { value: scheme } }) as ThemeValues);
}
/** The view's theme (`useTheme()`), in the color scheme it is in. */
export function useLook(): ThemeValues {
  const merged = useContext(ThemeContext);
  return withScheme(useTheme(), merged?.scheme ?? "light");
}
const schemeOf = (theme: ThemeValues): "light" | "dark" => ((theme as Record<symbol, unknown>)[SCHEME] as "light" | "dark" | undefined) ?? "light";

const HEX = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const isHex = (v: unknown): v is string => typeof v === "string" && HEX.test(v);
/** A raw color in the theme's scheme; undefined for a value that isn't one (a token name, or something invalid). */
export function rawColorOf(theme: ThemeValues, v: unknown): string | undefined {
  if (isHex(v)) return v;
  if (v && typeof v === "object") {
    const c = (v as Props)[schemeOf(theme)];
    return isHex(c) ? c : undefined;
  }
  return undefined;
}
const isRaw = (v: unknown): boolean => typeof v === "object" || (typeof v === "string" && v.startsWith("#"));

/** A raw size in px (finite and not negative), else undefined. */
const rawPx = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

export const spacing = (theme: ThemeValues, name: string | number | undefined): number | undefined =>
  name === undefined ? undefined : typeof name === "number" ? (rawPx(name) ?? 0) : Number(themeValue(theme, "space", name) ?? 0);

/** The text drawn on a fill of `hex`: black or white, whichever contrasts more (WCAG relative luminance). */
function onColorOf(hex: string): string {
  const h = hex.length <= 5 ? [...hex.slice(1, 4)].map((c) => c + c).join("") : hex.slice(1, 7);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = Number.parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  // Contrast with white is 1.05 / (l + 0.05), with black (l + 0.05) / 0.05: white wins below l ≈ 0.179.
  return l < 0.179 ? "#ffffff" : "#000000";
}

/** A tone token's value, or a raw color as a tone: its own color, the text on it, and itself as the subtle tint. */
export function toneOf(theme: ThemeValues, name: unknown): ToneValue {
  if (isRaw(name)) {
    const color = rawColorOf(theme, name);
    if (color) return { color, onColor: onColorOf(color), subtle: color };
    return themeValue(theme, "tone", "neutral");
  }
  return themeValue(theme, "tone", (name as string | undefined) ?? "neutral");
}
export const textStyleOf = (theme: ThemeValues, name: string | undefined): TextStyleValue => themeValue(theme, "textStyle", name ?? "body");
/** A surface token's color, or a raw color (`transparent` for an invalid one). */
export const surfaceOf = (theme: ThemeValues, name: unknown): string =>
  isRaw(name) ? (rawColorOf(theme, name) ?? "transparent") : themeValue(theme, "surface", name as string);
/** A `gradient` token's CSS `linear-gradient(...)`; undefined for `none`, or a theme value that isn't one (never a `url`). */
export function gradientOf(theme: ThemeValues, name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const value = themeValue<unknown>(theme, "gradient", name);
  return typeof value === "string" && value.startsWith("linear-gradient(") && !/url\(/i.test(value) ? value : undefined;
}
export const radiusOf = (theme: ThemeValues, name: string | number | undefined): number | undefined =>
  name === undefined ? undefined : typeof name === "number" ? rawPx(name) : Number(themeValue(theme, "radius", name));

// ── Raw type (`defineStd({ raw: ["font"] })`) ──

/** A text style with a node's own `fontFamily`, `fontSize`, `fontWeight`, `lineHeight`, and `letterSpacing` over it, at a level. */
export function withFont(t: TextStyleValue, p: Props, level: Level): TextStyleValue {
  const family = at<unknown>(p.fontFamily, level);
  const size = at<unknown>(p.fontSize, level);
  const weight = at<unknown>(p.fontWeight, level);
  const lineHeight = at<unknown>(p.lineHeight, level);
  const letterSpacing = at<unknown>(p.letterSpacing, level);
  if (family === undefined && size === undefined && weight === undefined && lineHeight === undefined && letterSpacing === undefined) return t;
  const positive = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
  const out = { ...t };
  if (typeof family === "string" && /^[A-Za-z0-9 _-]{1,64}$/.test(family)) out.family = family;
  out.size = positive(size) ?? t.size;
  if (typeof weight === "string" && /^[1-9]00$/.test(weight)) out.weight = weight as TextStyleValue["weight"];
  // A node that sets its size but not its line height keeps the style's proportion.
  out.lineHeight = positive(lineHeight) ?? (out.size === t.size ? t.lineHeight : Math.round((t.lineHeight / t.size) * out.size));
  if (typeof letterSpacing === "number" && Number.isFinite(letterSpacing)) out.letterSpacing = letterSpacing;
  return out;
}

// ── Styles ──

const put = (style: Style, key: string, value: string | number | undefined) => {
  if (value !== undefined) style[key] = value;
};

const ALIGN = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch" } as const;
const JUSTIFY = { start: "flex-start", center: "center", end: "flex-end", between: "space-between", around: "space-around" } as const;

/**
 * Padding, from `padding`, `paddingX`, `paddingY`, and the sides: `paddingTop`, `paddingBottom`, `paddingStart`,
 * `paddingEnd`. Each prop resolves at the level first, then the most specific wins: a side over its axis over all.
 * The inline sides are logical (`paddingInlineStart`, which CSS and React Native both take), so they follow the text
 * direction.
 */
export function paddingStyle(p: Props, theme: ThemeValues, level: Level): Style {
  const style: Style = {};
  const of = (key: string) => spacing(theme, at(p[key], level));
  const all = of("padding");
  const x = of("paddingX") ?? all;
  const y = of("paddingY") ?? all;
  put(style, "paddingTop", of("paddingTop") ?? y);
  put(style, "paddingBottom", of("paddingBottom") ?? y);
  put(style, "paddingInlineStart", of("paddingStart") ?? x);
  put(style, "paddingInlineEnd", of("paddingEnd") ?? x);
  return style;
}

type Gaps = Pick<FlexParent, "gap" | "gapX" | "gapY">;

/** The gap between children side by side (`x`) or one above another (`y`): the axis's own, else `gap`. */
const gapOf = (p: Gaps | null | undefined, axis: "x" | "y", theme: ThemeValues, level: Level): number | undefined =>
  spacing(theme, at(axis === "x" ? p?.gapX : p?.gapY, level) ?? at(p?.gap, level));

/**
 * The gaps of a flex container: `gap`, or with `gapX` or `gapY` (at any level, so that levels never mix the shorthand
 * with its parts), `columnGap` and `rowGap`.
 */
export function gapStyle(p: Gaps, theme: ThemeValues, level: Level): Style {
  const style: Style = {};
  if (p.gapX === undefined && p.gapY === undefined) put(style, "gap", spacing(theme, at(p.gap, level)));
  else {
    put(style, "columnGap", gapOf(p, "x", theme, level));
    put(style, "rowGap", gapOf(p, "y", theme, level));
  }
  return style;
}

/** A border's side props and the style keys of those sides (CSS's: the inline sides are logical). */
const SIDES = [
  ["borderTop", "borderTop"],
  ["borderBottom", "borderBottom"],
  ["borderStart", "borderInlineStart"],
  ["borderEnd", "borderInlineEnd"],
] as const;

/**
 * Hairline borders in `surface` colors: `border` all round, a side's own prop over it (`none` for no line). Always one side at a time,
 * never the `border-width` or `border-color` shorthand, so that a breakpoint that drops `border` can't reset a side.
 */
export function borderStyle(p: Props, theme: ThemeValues, level: Level): Style {
  const style: Style = {};
  const all = at<string>(p.border, level);
  for (const [prop, key] of SIDES) {
    const color = at<string>(p[prop], level) ?? all;
    if (color && color !== "none") Object.assign(style, { [`${key}Width`]: 1, [`${key}Style`]: "solid", [`${key}Color`]: surfaceOf(theme, color) });
  }
  return style;
}

/** The same edge in a reversed container, whose main axis starts at the other one. */
const FLIPPED: Record<string, string> = { "flex-start": "flex-end", "flex-end": "flex-start" };

/** A corner's radius prop and its style key (CSS's logical one: `start` and `end` follow the text direction). */
const CORNERS = [
  ["radiusTopStart", "borderStartStartRadius"],
  ["radiusTopEnd", "borderStartEndRadius"],
  ["radiusBottomStart", "borderEndStartRadius"],
  ["radiusBottomEnd", "borderEndEndRadius"],
] as const;

/** Whether a node rounds a corner of its own (at any level), so that its corners are set one at a time. */
const hasCorner = (p: Props): boolean => CORNERS.some(([prop]) => p[prop] !== undefined);

/**
 * The rounded corners: `radius` all round, or with a corner's own prop (at any level, so levels never mix the shorthand
 * with its parts), each corner: its own, else `radius`.
 */
export function radiusStyle(p: Props, theme: ThemeValues, level: Level): Style {
  const style: Style = {};
  const all = radiusOf(theme, at(p.radius, level));
  if (!hasCorner(p)) put(style, "borderRadius", all);
  else for (const [prop, key] of CORNERS) put(style, key, radiusOf(theme, at(p[prop], level)) ?? all);
  return style;
}

/** Whether a `Stack` puts its children on top of each other at some level. */
export const isLayered = (p: Props): boolean => valuesOf(p.direction).includes("layers");

/**
 * The flex container of a `Stack`. Its shadow falls on what is `around` it, which may be in another color scheme. With
 * `layers` it is a column (for the first child, which sets the size) that the later children are laid over.
 */
export function stackStyle(p: Props, theme: ThemeValues, level: Level, around = theme): Style {
  const layers = at(p.direction, level) === "layers";
  const direction: string = layers ? "column" : (at(p.direction, level) ?? "column");
  const reverse = !layers && at(p.reverse, level);
  const style: Style = { display: "flex", flexDirection: reverse ? `${direction}-reverse` : direction, ...paddingStyle(p, theme, level) };
  Object.assign(style, gapStyle(p, theme, level));
  const align = at<keyof typeof ALIGN>(p.align, level);
  if (align) style.alignItems = ALIGN[align];
  // `reverse` changes the order of the children, not the edge they are packed at.
  const justify = JUSTIFY[at<keyof typeof JUSTIFY>(p.justify, level) ?? "start"];
  if (reverse) style.justifyContent = FLIPPED[justify] ?? justify;
  else if (p.justify) style.justifyContent = justify;
  if (at(p.wrap, level)) style.flexWrap = "wrap";
  const background = at<string>(p.background, level);
  if (background) style.backgroundColor = surfaceOf(theme, background);
  // Over a background image, the gradient is a layer of its own (the image's `Backdrop`).
  if (!p.backgroundImage) put(style, "backgroundImage", gradientOf(theme, at(p.gradient, level)));
  Object.assign(style, borderStyle(p, theme, level));
  const shadow = at<string>(p.shadow, level);
  if (shadow) style.boxShadow = themeValue<string>(around, "shadow", shadow);
  Object.assign(style, radiusStyle(p, theme, level));
  if (at(p.clip, level)) style.overflow = "hidden";
  put(style, "opacity", at(p.opacity, level));
  return style;
}

/** Every value a prop takes: its value, or each level's of a breakpoint map. */
export const valuesOf = (v: unknown): unknown[] => (isBreakpointMap(v) ? Object.values(v) : v === undefined ? [] : [v]);

/** Whether a number prop (or breakpoint map of one) exceeds `n` at some level. */
export const anyAbove = (v: unknown, n: number): boolean => valuesOf(v).some((x) => typeof x === "number" && x > n);

const isFraction = (v: unknown): boolean => typeof v === "object" && v !== null && "fraction" in v;

/** Whether a node's `width` or `height` is a fraction of its parent, at any level. */
export const hasFraction = (p: Props): boolean =>
  [p.width, p.height].some((v) => isFraction(v) || (isBreakpointMap(v) && Object.values(v as Props).some(isFraction)));

/**
 * A share of the parent along its axis. The gaps come out of the shares, so fractions that add up to 1 fill the
 * line exactly: each is `fraction * (size + gap) - gap`, as if it spanned that many columns of a grid.
 */
function share(fraction: number, gap: number, content: number | null | undefined): string {
  const percent = fraction * 100;
  const less = (1 - fraction) * gap;
  if (less <= 0 || content === null || content === 0) return `${percent}%`;
  if (content === undefined) return `calc(${percent}% - ${less}px)`;
  // Rounded down, so that rounding never pushes the last child onto the next line.
  return `${Math.max(0, Math.floor((percent - (less / content) * 100) * 1000) / 1000)}%`;
}

/**
 * Keeps a node that clips its content from being squashed in a full column: the browser may shrink it to nothing, as
 * its content doesn't hold it open. (React Native never shrinks by default.)
 */
export const keepHeight = (parent: FlexParent | null, level: Level): Style => (parent && at(parent.direction, level) === "column" ? { flexShrink: 0 } : {});

/** Where a node that isn't stretched sits across its parent's axis: as the parent aligns it, at the start for `stretch`. */
const unstretched = (parent: FlexParent | null, level: Level): string => {
  const align = at(parent?.align, level);
  return ALIGN[align && align !== "stretch" ? align : "start"];
};

/**
 * Keeps a node whose height follows its width (an `Image`) at its aspect ratio in a row: stretched to the height of
 * the line, as a row's children are by default, it would lose it.
 */
export const keepRatio = (parent: FlexParent | null, level: Level): Style =>
  parent && at(parent.direction, level) === "row" ? { alignSelf: unstretched(parent, level) } : {};

/** The size of a node along its parent's axis (`width`, `height`, and the `min`/`max` props). */
export function sizeStyle(p: Props, parent: FlexParent | null, theme: ThemeValues, level: Level): Style {
  const style: Style = {};
  // A layer covers the others rather than sharing a line with them: it sizes as if it had no flex parent.
  const direction = at(parent?.direction, level);
  const axis = direction === "layers" ? undefined : direction;
  for (const dim of ["width", "height"] as const) {
    const size = at<unknown>(p[dim], level);
    if (size === undefined) continue;
    const main = axis === (dim === "width" ? "row" : "column");
    if (size === "hug") {
      // Not stretched, but still where the parent aligns it.
      if (axis && !main) style.alignSelf = unstretched(parent, level);
    } else if (size === "fill") {
      if (!axis) style[dim] = "100%";
      else if (main) Object.assign(style, { flexGrow: 1, flexShrink: 1, flexBasis: 0, [dim === "width" ? "minWidth" : "minHeight"]: 0 });
      else style.alignSelf = "stretch";
    } else {
      const s = size as { fixed?: number; fraction?: number };
      const gap = main ? (gapOf(parent, dim === "width" ? "x" : "y", theme, level) ?? 0) : 0;
      style[dim] = s.fixed ?? share(s.fraction ?? 0, gap, parent?.content === null ? null : parent?.content?.[dim]);
      if (main) style.flexShrink = 0;
    }
  }
  for (const key of ["minWidth", "maxWidth", "minHeight", "maxHeight"]) put(style, key, at<number>(p[key], level));
  if (axis) put(style, "order", orderOf(p, parent, level));
  return style;
}

/**
 * The box of an `Image`, a `Video`, or an `Embed`: the free width by default, and its `aspect` (else `ratio`) at
 * levels with no `height`, where neither a row nor a full column changes its shape.
 */
export function mediaBox(p: Props, ratio: string | number, parent: FlexParent | null, theme: ThemeValues, level: Level): Style {
  const shaped = at(p.height, level) === undefined;
  const style: Style = { overflow: "hidden" };
  if (shaped) style.aspectRatio = at<number>(p.aspect, level) ?? ratio;
  Object.assign(style, radiusStyle(p, theme, level));
  put(style, "opacity", at(p.opacity, level));
  if (shaped) Object.assign(style, keepHeight(parent, level));
  Object.assign(style, sizeStyle({ ...p, width: p.width ?? "fill" }, parent, theme, level));
  if (shaped) Object.assign(style, keepRatio(parent, level));
  return style;
}

/** A node's place among its siblings at a level (none outside a Stack, or among layers, which keep document order). */
export function orderOf(p: Props, parent: FlexParent | null, level: Level): number | undefined {
  const direction = at(parent?.direction, level);
  return direction && direction !== "layers" ? at<number>(p.order, level) : undefined;
}

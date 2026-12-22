import type { Catalog } from "./define.js";
import { DARK_VALUES, SERVER_OVERRIDABLE, readMark, setMark } from "./marks.js";

/*
 * Themes (zod-free; also exported from `@viewdat/catalog/runtime`). A server theme resource overrides
 * parts of the app's built-in theme at runtime; the built-in theme says which parts with
 * `defineTheme(catalog, values, { serverOverridable })`, and may carry its own `dark` values.
 */

/** Token values of a theme: group → value → app-defined JSON. */
export type ThemeValues = { readonly [group: string]: { readonly [value: string]: unknown } | undefined };

/** One font of a theme resource: file URLs by weight and style (`"400"`, `"700italic"`). */
export interface ThemeFont {
  family: string;
  files: Record<string, string>;
}

/** The JSON a server serves at `GET /_viewdat/themes/{id}`. */
export interface ThemeResource {
  /** Light / default values. */
  tokens?: Record<string, Record<string, unknown>>;
  /** Overrides in dark mode. */
  dark?: Record<string, Record<string, unknown>>;
  fonts?: Record<string, ThemeFont>;
}

/** What a built-in theme lets a server theme override: token groups, `group.value` paths, and `"fonts"`. */
export function serverOverridableOf(theme: object): readonly string[] {
  return (readMark(theme, SERVER_OVERRIDABLE) as readonly string[] | undefined) ?? [];
}

const darkCache = new WeakMap<object, ThemeValues>();

/**
 * A built-in theme with its `defineTheme` `dark` values laid over it (the theme itself when it has none).
 * Memoized per theme; groups `dark` doesn't touch keep the built-in object.
 */
export function darkThemeOf<T extends ThemeValues>(theme: T): ThemeValues {
  const dark = readMark(theme, DARK_VALUES) as ThemeValues | undefined;
  if (!dark) return theme;
  let out = darkCache.get(theme);
  if (!out) {
    const merged: Record<string, { readonly [value: string]: unknown } | undefined> = { ...theme };
    for (const [group, values] of Object.entries(dark)) if (values) merged[group] = { ...theme[group], ...values };
    darkCache.set(theme, (out = merged));
  }
  return out;
}

/** Whether a built-in theme has `dark` values (so its look depends on the color scheme). */
export function hasDarkValues(theme: object): boolean {
  return readMark(theme, DARK_VALUES) !== undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const httpsUrl = (v: unknown): boolean => typeof v === "string" && /^https:\/\/[^\s/?#]\S*$/.test(v);

function validFont(f: unknown): f is ThemeFont {
  return isObject(f) && typeof f.family === "string" && isObject(f.files) && Object.values(f.files).every(httpsUrl);
}

/**
 * Applies a server theme to a built-in one. `options` (`serverOverridable`) allows whole groups (`"tone"`),
 * single tokens (`"tone.primary"`, split at the first dot), and `"fonts"`; the same paths apply to `dark`. What
 * isn't allowed, groups and values the built-in theme doesn't have, and invalid fonts are ignored, and each
 * ignored path is reported (`tokens.tone` for a group with nothing allowed, `tokens.tone.danger`, `dark.space.xl`,
 * `fonts.brand`, `fonts`). `dark` applies only for the `"dark"`
 * color scheme, over `tokens`. Fonts are returned apart from the token values, and only when `"fonts"`
 * is allowed. Groups the server theme doesn't touch keep the built-in object.
 */
export function mergeServerTheme(
  builtIn: ThemeValues,
  server: ThemeResource | null | undefined,
  options: readonly string[] | undefined,
  colorScheme: "light" | "dark",
): { theme: ThemeValues; fonts: Record<string, ThemeFont> | undefined; ignored: string[] } {
  const ignored: string[] = [];
  let theme = builtIn;
  const allowed = new Set(options);
  // Groups some single token of which is allowed (`"tone.primary"` → `tone`).
  const partly = new Set<string>();
  for (const p of allowed) if (p.includes(".")) partly.add(p.slice(0, p.indexOf(".")));
  const apply = (from: unknown, key: "tokens" | "dark", use: boolean) => {
    if (!isObject(from)) return;
    for (const [group, values] of Object.entries(from)) {
      const base = Object.hasOwn(builtIn, group) ? builtIn[group] : undefined;
      const whole = allowed.has(group);
      if (group === "breakpoint" || (!whole && !partly.has(group)) || !base || !isObject(values)) {
        ignored.push(`${key}.${group}`);
        continue;
      }
      let next: Record<string, unknown> | undefined;
      for (const [value, v] of Object.entries(values)) {
        if (!Object.hasOwn(base, value) || !(whole || allowed.has(`${group}.${value}`))) ignored.push(`${key}.${group}.${value}`);
        else if (use) (next ??= { ...(theme[group] as object) })[value] = v;
      }
      if (next) theme = { ...theme, [group]: next };
    }
  };
  apply(server?.tokens, "tokens", true);
  apply(server?.dark, "dark", colorScheme === "dark");

  let fonts: Record<string, ThemeFont> | undefined;
  if (isObject(server?.fonts)) {
    const entries = Object.entries(server.fonts);
    if (entries.length && !allowed.has("fonts")) ignored.push("fonts");
    else
      for (const [name, f] of entries) {
        if (validFont(f)) (fonts ??= {})[name] = f;
        else ignored.push(`fonts.${name}`);
      }
  }
  return { theme, fonts, ignored };
}

/**
 * The current breakpoint for a viewport width: the name with the largest minimum width at most `width`,
 * or the smallest one when `width` is below all of them. `undefined` when there are none.
 */
export function currentBreakpoint(breakpoints: Readonly<Record<string, number>>, width: number): string | undefined {
  let best: string | undefined;
  let bestMin = -Infinity;
  let smallest: string | undefined;
  let smallestMin = Infinity;
  for (const name in breakpoints) {
    const min = breakpoints[name]!;
    if (min <= width && min > bestMin) [best, bestMin] = [name, min];
    if (min < smallestMin) [smallest, smallestMin] = [name, min];
  }
  return best ?? smallest;
}

// ── Built-in themes ────────────────────────────────────────────────────────

/** Maps every token value of every group (but `breakpoint`, whose widths are client configuration) to a platform value (e.g. pixels, colors). */
export type Theme<Cat extends Catalog<any, any, any>, V = unknown> = {
  [G in Exclude<keyof Cat["tokens"], "breakpoint">]?: { [value in keyof Cat["tokens"][G]]?: V };
};
/** Rejects theme groups and values that aren't in the catalog. */
type NoExtraTokens<Cat extends Catalog<any, any, any>, Th> = {
  [G in keyof Th]: G extends Exclude<keyof Cat["tokens"], "breakpoint"> ? { [V in keyof Th[G]]: V extends keyof Cat["tokens"][G] ? Th[G][V] : never } : never;
};
type ThemeGroups<Cat extends Catalog<any, any, any>> = Exclude<keyof Cat["tokens"] & string, "breakpoint">;
/** An entry of `serverOverridable`: a token group, `group.value`, or `"fonts"`. */
export type OverridablePath<Cat extends Catalog<any, any, any>> =
  | { [G in ThemeGroups<Cat>]: G | `${G}.${keyof Cat["tokens"][G] & string}` }[ThemeGroups<Cat>]
  | "fonts";
/** Options of `defineTheme`: the built-in dark values, and which parts of the theme a server theme may override at runtime. */
export interface ThemeOptions<Cat extends Catalog<any, any, any>, Dk = Theme<Cat>> {
  /** Values that replace the theme's in the dark color scheme (same groups and values as the theme, any subset). */
  dark?: Dk;
  /**
   * What a server theme may override: a token group (`"radius"`: every value in it), one token (`"tone.primary"`),
   * or `"fonts"`. Default: nothing. Never `breakpoint` (widths are client configuration).
   */
  serverOverridable?: readonly OverridablePath<Cat>[];
}

/**
 * Type-checks a built-in theme against the catalog's token groups and values. `dark` holds the built-in
 * values for the dark color scheme (read back with `darkThemeOf`); `serverOverridable` marks the groups a server
 * theme resource may override (read back with `serverOverridableOf`).
 */
export function defineTheme<Cat extends Catalog<any, any, any>, const Th extends Theme<Cat>, const Dk extends Theme<Cat> = {}>(
  catalog: Cat,
  theme: Th & NoExtraTokens<Cat, Th>,
  options?: ThemeOptions<Cat, Dk & NoExtraTokens<Cat, Dk>>,
): Th {
  const overridable = options?.serverOverridable;
  const dark = options?.dark;
  for (const t of [theme, dark])
    if (t && Object.hasOwn(t, "breakpoint"))
      throw new Error("defineTheme: a theme can't set breakpoint widths; pass them to createClient({ breakpoints }) (protocol §4.4)");
  if (!overridable?.length && !dark) return theme;
  for (const path of overridable ?? []) {
    if (path === "fonts") continue;
    const dot = path.indexOf(".");
    const group = dot < 0 ? path : path.slice(0, dot);
    const value = dot < 0 ? undefined : path.slice(dot + 1);
    if (group === "breakpoint") throw new Error("defineTheme: breakpoint can't be server-overridable (widths are client configuration)");
    if (group === "fonts") throw new Error(`defineTheme: serverOverridable "${path}": "fonts" is all or nothing`);
    const values = Object.hasOwn(catalog.tokens, group) ? (catalog.tokens as Record<string, Record<string, unknown>>)[group] : undefined;
    if (!values) throw new Error(`defineTheme: serverOverridable "${path}": "${group}" is not a token group of ${catalog.name}`);
    if (value !== undefined && !Object.hasOwn(values, value))
      throw new Error(`defineTheme: serverOverridable "${path}": "${value}" is not a value of the ${group} group of ${catalog.name}`);
  }
  const out = Object.isExtensible(theme) ? theme : { ...theme };
  if (overridable?.length) setMark(out, SERVER_OVERRIDABLE, [...overridable]);
  if (dark) setMark(out, DARK_VALUES, dark);
  return out;
}

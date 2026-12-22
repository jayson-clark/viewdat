import { useCallback, useContext, useEffect, useSyncExternalStore } from "react";
import type { Diagnostic, Env, EnvKey } from "@viewdat/client";
import { checkFontUrls } from "@viewdat/client/internal";
import { hasDarkValues, mergeServerTheme, serverOverridableOf } from "@viewdat/catalog/internal";
import { darkThemeOf, type ThemeFont, type ThemeResource, type ThemeValues } from "@viewdat/catalog/runtime";
import { ThemeContext, useViewdatContext } from "./context.js";
import type { BreakpointTable } from "./env.js";
import { useLatest } from "./latest.js";
import type { Runtime } from "./runtime.js";

/** A view's theme (protocol §15): the app's built-in values overlaid by what the server theme may change. */
export interface MergedTheme {
  readonly theme: ThemeValues;
  /** The fonts to load: the server theme's, when the app allows fonts and the URL allowlist lets them through. */
  readonly fonts: Readonly<Record<string, ThemeFont>> | undefined;
  /** What the server theme set that the app doesn't allow (`tokens.tone`, `fonts`, ...). */
  readonly ignored: readonly string[];
  /** What it was merged from, so a part of the view can use the other scheme. */
  readonly resource: ThemeResource | null;
  readonly scheme: "light" | "dark";
}

/** The built-in theme of a provider, and its merges with server themes (memoized per resource and color scheme). */
export class ThemeHost {
  private readonly overridable: readonly string[];
  private readonly none: MergedTheme;
  private readonly darkNone: MergedTheme;
  /** Whether the built-in theme has dark values: the color scheme then matters even without a server theme. */
  readonly hasDark: boolean;
  private readonly merges = new WeakMap<ThemeResource, { allowed: ThemeResource; light?: MergedTheme; dark?: MergedTheme }>();

  constructor(
    readonly builtIn: ThemeValues,
    private readonly allowsUrl: (url: string) => boolean,
  ) {
    this.overridable = serverOverridableOf(builtIn);
    this.hasDark = hasDarkValues(builtIn);
    this.none = { theme: builtIn, fonts: undefined, ignored: [], resource: null, scheme: "light" };
    this.darkNone = this.hasDark ? { ...this.none, theme: darkThemeOf(builtIn), scheme: "dark" } : this.none;
  }

  /** The theme for a view whose server theme is `resource` (null: none), in `scheme`. Same inputs, same object. */
  merged(resource: ThemeResource | null, scheme: "light" | "dark"): MergedTheme {
    if (!resource) return scheme === "dark" ? this.darkNone : this.none;
    let entry = this.merges.get(resource);
    if (!entry) {
      const fonts = checkFontUrls(resource, this.allowsUrl);
      const allowed: ThemeResource = fonts ? { ...resource, fonts } : { ...resource };
      if (!fonts) delete allowed.fonts;
      this.merges.set(resource, (entry = { allowed }));
    }
    return (entry[scheme] ??= {
      ...mergeServerTheme(scheme === "dark" ? darkThemeOf(this.builtIn) : this.builtIn, entry.allowed, this.overridable, scheme),
      resource,
      scheme,
    });
  }

  /** Reports what the app rejected, once per theme id: `url_blocked` fonts, ignored overrides. For effects, not render. */
  report(rt: Runtime, id: string, resource: ThemeResource, merged: MergedTheme): void {
    if (rt.checkedThemes.has(resource)) return;
    rt.checkedThemes.add(resource);
    if (rt.client) checkFontUrls(resource, this.allowsUrl, (d) => rt.diagnostic(d));
    if (merged.ignored.length && !rt.reportedThemes.has(id)) {
      rt.reportedThemes.add(id);
      rt.diagnostic({
        code: "theme_override_ignored",
        message: `theme ${JSON.stringify(id)}: the app doesn't allow overriding ${merged.ignored.join(", ")}`,
        detail: { id, ignored: merged.ignored },
      });
    }
  }
}

const NO_THEME: ThemeValues = Object.freeze({});

/**
 * The theme of the nearest `<ViewdatView>`: the provider's `theme` with the view's server theme applied (only
 * what `defineTheme(..., { serverOverridable })` allows). While the color scheme is dark, the built-in `dark` values apply over the built-in values, and the server theme's `dark` after its tokens). It
 * switches when the view's theme changes, and is the built-in theme while there is none. Without a provider
 * `theme`, an empty object. Pass the type of the built-in theme to read it typed:
 * `useTheme<typeof theme>()`.
 */
export function useTheme<T extends ThemeValues = ThemeValues>(): T {
  const merged = useContext(ThemeContext);
  const host = useViewdatContext().themes;
  return (merged?.theme ?? host?.builtIn ?? NO_THEME) as T;
}

/**
 * The view's theme in another color scheme, for a component that sets one for its part of the view (with
 * `ThemeContext`): `inverse` is the opposite of the one around it. Without a `scheme`, the theme around it.
 */
export function useSchemeTheme(scheme: "light" | "dark" | "inverse" | undefined): MergedTheme | null {
  const around = useContext(ThemeContext);
  const host = useViewdatContext().themes;
  if (!scheme || !host || !around) return around;
  return host.merged(around.resource, scheme === "inverse" ? (around.scheme === "dark" ? "light" : "dark") : scheme);
}

const noopSubscribe = () => () => {};

/**
 * One fact of the environment (protocol §4.4). Subscribes to that
 * fact only, so the component re-renders when it changes and not for the others. `enabled: false` skips
 * the subscription (it then reads the current value without following it).
 */
export function useEnv<K extends EnvKey>(key: K, enabled = true): Env[K] | undefined {
  const { rt, env } = useViewdatContext();
  const subscribe = useCallback((cb: () => void) => (enabled ? env.subscribe(cb, key) : noopSubscribe()), [enabled, env, key]);
  return useSyncExternalStore(
    subscribe,
    () => env.get()[key],
    () => rt.initialEnv?.[key],
  );
}

/**
 * The breakpoints `$env.breakpoint` is computed from (null without configured widths): `byName` gives each one's
 * minimum width, and `order` the catalog's order, for components that resolve breakpoint map props (catalog-format §2).
 */
export function useBreakpoints(): BreakpointTable | null {
  return useViewdatContext().breakpoints;
}

/** The color scheme the client reports (`light` until it knows), for the theme merge. Subscribes only when `enabled`. */
export function useColorScheme(enabled: boolean): "light" | "dark" {
  return useEnv("colorScheme", enabled) ?? "light";
}

/** The props a view takes for a theme the app holds (editors, previews, tests). */
export interface LocalThemeProps {
  /**
   * A theme resource the app holds (the same shape the server serves), used instead of the view's server
   * theme: for editors, previews, and tests. It goes through the same merge as a server theme, so the
   * provider theme's `serverOverridable` and the client's `allowUrls` apply: a preview shows exactly what
   * the server could do.
   */
  theme?: ThemeResource;
  /** Called with what `theme` set that the app doesn't allow (`tokens.tone.danger`, `fonts`, ...), so an editor can show it. */
  onThemeIgnored?: (ignored: readonly string[]) => void;
}

/**
 * A view's merged theme: the provider's built-in theme overlaid by the server theme, or by the app's own
 * `local` resource in its place. Reports and loads fonts as an effect. Null without a provider theme.
 */
export function useViewTheme(
  server: { id: string; resource: ThemeResource } | null,
  local: ThemeResource | undefined,
  onIgnored: ((ignored: readonly string[]) => void) | undefined,
): MergedTheme | null {
  const { rt, themes } = useViewdatContext();
  const resource = local ?? server?.resource ?? null;
  const scheme = useColorScheme(themes !== null && (resource !== null || themes.hasDark));
  const merged = themes ? themes.merged(resource, scheme) : null;
  const onIgnoredRef = useLatest(onIgnored);
  useEffect(() => {
    if (!themes || !resource || !merged) return;
    // A local theme has no id: its rejections go to `onThemeIgnored`, not to once-per-id diagnostics.
    const id = local ? "(local)" : server!.id;
    // Blocked font URLs are diagnostics either way.
    if (local) onIgnoredRef.current?.(merged.ignored);
    themes.report(rt, id, resource, local ? { ...merged, ignored: [] } : merged);
    const fonts = merged.fonts;
    if (!fonts) return;
    const loadFonts = rt.platform?.loadFonts;
    if (!loadFonts) return reportFontsUnsupported(rt, id, (d) => rt.diagnostic(d));
    loadFonts(fonts, (d) => (d.code === "font_unsupported" ? reportFontsUnsupported(rt, id, (x) => rt.diagnostic(x), d) : rt.diagnostic(d)));
  }, [themes, resource, local, server, merged, rt]);
  return merged;
}

/** `font_unsupported` is reported once per theme id. */
function reportFontsUnsupported(rt: Runtime, id: string, report: (d: Diagnostic) => void, d?: Diagnostic): void {
  const key = `font_unsupported:${id}`;
  if (rt.reportedThemes.has(key)) return;
  rt.reportedThemes.add(key);
  report(d ?? { code: "font_unsupported", message: `theme ${JSON.stringify(id)}: this platform can't load theme fonts`, detail: { id } });
}

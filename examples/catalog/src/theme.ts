import { darkThemeOf, defineTheme } from "@viewdat/catalog/runtime";
import { stdBreakpoints, stdTheme } from "@viewdat/std/client";
import { catalog } from "./client";

const stdDark = darkThemeOf(stdTheme);

/**
 * The app's built-in theme, shared by the web and native clients: std's values (so std's components look as they
 * do by default) plus the app's own `elevation` group. Colors come in light and dark (applied with the color
 * scheme, no server needed); a server theme such as `shop@1` may override tone, radius, and fonts.
 */
export const shopTheme = defineTheme(
  catalog,
  {
    space: stdTheme.space,
    radius: stdTheme.radius,
    tone: stdTheme.tone,
    surface: stdTheme.surface,
    textStyle: stdTheme.textStyle,
    elevation: { flat: 0, raised: 6 },
  },
  { dark: { tone: stdDark.tone as typeof stdTheme.tone, surface: stdDark.surface as typeof stdTheme.surface }, serverOverridable: ["tone", "radius", "fonts"] },
);

/** The minimum width in px of each `breakpoint` token (client configuration, not theme values); pass them to `createClient({ breakpoints })`. */
export const shopBreakpoints = stdBreakpoints;

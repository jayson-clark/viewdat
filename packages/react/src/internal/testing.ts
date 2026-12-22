// Not public API. The combinations a document is rendered at by `renderMatrix` (`@viewdat/react-dom/testing`) and
// `renderMatrixNative` (`@viewdat/react-native/testing`). An entry of its own, so apps don't ship it.
import type { Env } from "@viewdat/client";
import { currentBreakpoint } from "@viewdat/catalog/internal";
import type { ThemeValues } from "@viewdat/catalog/runtime";
import type { AppActions, ViewdatRegistry } from "../types.js";

/** Options for `renderMatrix`: the registry, and the widths, environments and themes to render at. */
export interface MatrixOptions {
  /** The registry to check, with its catalog. */
  registry: ViewdatRegistry<any>;
  actions?: AppActions;
  /**
   * The minimum width in px of each breakpoint (the provider's `breakpoints`): what turns a width into `$env.breakpoint`.
   * Without it there is no `breakpoint` fact.
   */
  breakpoints?: Readonly<Record<string, number>>;
  /** Viewport widths in px: a list (named by the number), or a record from a name to a width (`{ phone: 390, desktop: 1280 }`). */
  widths: readonly number[] | Readonly<Record<string, number>>;
  /** The viewport height in px (default 800); with the width it decides `$env.orientation`. */
  height?: number;
  /** Variants of the rest of the environment, each rendered at every width. Default: one variant with no facts beyond the viewport's. */
  env?: readonly Partial<Env>[];
  /** Built-in themes (the provider's `theme`, what `useTheme()` returns) by name; each is rendered at every width and env. Default: none. */
  themes?: Readonly<Record<string, ThemeValues>>;
}

/** One combination of the matrix. */
export interface MatrixCase {
  /** `snapshotName` of the rest. */
  name: string;
  /** The label of the width (its number, or its key in a record). */
  width: string;
  /** The viewport width in px. */
  px: number;
  /** The environment the document is rendered in: the viewport's facts (`breakpoint`, `orientation`) and the variant's. */
  env: Env;
  /** The theme's name, or `""` for none. */
  theme: string;
}

/** A stable name for a rendering, for snapshot keys and file names: `md 700px breakpoint=md colorScheme=dark theme=brand`. */
export function snapshotName(entry: Omit<MatrixCase, "name">): string {
  const parts = [String(entry.px) === entry.width ? `${entry.px}px` : `${entry.width} ${entry.px}px`];
  for (const key of Object.keys(entry.env).sort()) parts.push(`${key}=${String((entry.env as Record<string, unknown>)[key])}`);
  if (entry.theme) parts.push(`theme=${entry.theme}`);
  return parts.join(" ");
}

function viewports(widths: MatrixOptions["widths"]): [label: string, px: number][] {
  return Array.isArray(widths) ? (widths as readonly number[]).map((w) => [String(w), w]) : Object.entries(widths as Record<string, number>);
}

/** Every combination of width, `env` variant and theme, each with the props of the provider to render it in. */
export function matrixCases({ registry, actions, breakpoints, widths, height = 800, env: variants, themes }: MatrixOptions) {
  const named: [string, ThemeValues | undefined][] = themes ? Object.entries(themes) : [["", undefined]];
  return viewports(widths).flatMap(([width, px]) =>
    (variants?.length ? variants : [{}]).flatMap((variant) =>
      named.map(([theme, builtIn]) => {
        const breakpoint = breakpoints && currentBreakpoint(breakpoints, px);
        const env: Env = { ...(breakpoint && { breakpoint }), orientation: px > height ? "landscape" : "portrait", ...variant };
        const at = { width, px, env, theme };
        const entry: MatrixCase = { ...at, name: snapshotName(at) };
        return { entry, provider: { registry, actions, breakpoints, initialEnv: env, theme: builtIn } };
      }),
    ),
  );
}

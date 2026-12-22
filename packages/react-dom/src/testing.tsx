import { renderToString } from "react-dom/server";
import type { Env } from "@viewdat/client";
import { currentBreakpoint } from "@viewdat/catalog/internal";
import type { ThemeValues } from "@viewdat/catalog/runtime";
import type { Document } from "@viewdat/protocol";
import { ViewdatView, type AppActions, type ViewdatRegistry } from "@viewdat/react";
import { formatHtml } from "./format-html.js";
import { ViewdatProvider } from "./provider.js";

/** Options for `renderMatrix`: the registry, and the widths, environments and themes to render at. */
export interface RenderMatrixOptions {
  /** The registry to check, with its catalog (its catalog is the one the client validates against). */
  registry: ViewdatRegistry<any>;
  actions?: AppActions;
  /**
   * The minimum width in px of each breakpoint (the provider's `breakpoints`): what turns a width into `$env.breakpoint`
   * and into the CSS that hides `visible` on it. Without it there is no `breakpoint` fact.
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

/** One rendering of the matrix. */
export interface MatrixEntry {
  /** `snapshotName(entry)`. */
  name: string;
  /** The label of the width (its number, or its key in a record). */
  width: string;
  /** The viewport width in px. */
  px: number;
  /** The environment the document was rendered in: the viewport's facts (`breakpoint`, `orientation`) and the variant's. */
  env: Env;
  /** The theme's name, or `""` for none. */
  theme: string;
  /** The HTML, normalized to snapshot: one tag per line, attributes sorted, comments dropped, and `useId` ids renamed. */
  html: string;
}

function viewportOf(widths: RenderMatrixOptions["widths"]): [label: string, px: number][] {
  return Array.isArray(widths) ? (widths as readonly number[]).map((w) => [String(w), w]) : Object.entries(widths as Record<string, number>);
}

/** A stable name for a rendering, for snapshot keys and file names: `md 700px breakpoint=md colorScheme=dark theme=brand`. */
export function snapshotName(entry: Pick<MatrixEntry, "width" | "px" | "env" | "theme">): string {
  const parts = [String(entry.px) === entry.width ? `${entry.px}px` : `${entry.width} ${entry.px}px`];
  for (const key of Object.keys(entry.env).sort()) parts.push(`${key}=${String((entry.env as Record<string, unknown>)[key])}`);
  if (entry.theme) parts.push(`theme=${entry.theme}`);
  return parts.join(" ");
}

/**
 * Renders `document` with the web provider and `registry` at every combination of width, `env` variant and
 * theme, with no network and no DOM (`react-dom/server`, as `renderDocumentToString` does): `$env` references
 * read the environment of the combination, and `visible` on `$env.breakpoint` becomes the CSS that hides it. Each result is normalized HTML to snapshot (`expect(html).toMatchSnapshot()`,
 * `toMatchFileSnapshot`), so a catalog or registry change is checked against fixture documents.
 */
export function renderMatrix(document: Document, options: RenderMatrixOptions): MatrixEntry[] {
  const { registry, actions, breakpoints, height = 800 } = options;
  const variants = options.env?.length ? options.env : [{}];
  const themes: [string, ThemeValues | undefined][] = options.themes ? Object.entries(options.themes) : [["", undefined]];
  const out: MatrixEntry[] = [];
  for (const [width, px] of viewportOf(options.widths)) {
    for (const variant of variants) {
      for (const [theme, builtIn] of themes) {
        const bp = breakpoints && currentBreakpoint(breakpoints, px);
        const env: Env = {
          ...(bp && { breakpoint: bp }),
          orientation: px > height ? "landscape" : "portrait",
          ...variant,
        };
        const html = renderToString(
          <ViewdatProvider
            registry={registry}
            initialEnv={env}
            {...(breakpoints && { breakpoints })}
            {...(actions && { actions })}
            {...(builtIn && { theme: builtIn })}
          >
            <ViewdatView document={document} />
          </ViewdatProvider>,
        );
        const entry = { width, px, env, theme };
        out.push({ ...entry, name: snapshotName(entry), html: formatHtml(html) });
      }
    }
  }
  return out;
}

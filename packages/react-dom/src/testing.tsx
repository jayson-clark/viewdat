import { renderToString } from "react-dom/server";
import type { Env } from "@viewdat/client";
import { currentBreakpoint } from "@viewdat/catalog/internal";
import type { ThemeValues } from "@viewdat/catalog/runtime";
import type { Document } from "@viewdat/protocol";
import { ViewdatView, type AppActions, type ViewdatRegistry } from "@viewdat/react";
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
  /** Normalized, pretty-printed HTML (see `formatHtml`). */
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

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["style", "script", "textarea"]);
const TOKEN = /<!--[\s\S]*?-->|<(\/?)([A-Za-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|[^<]+|</gy;
const ATTR = /([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

function attrs(src: string): string {
  const list: [string, string | undefined][] = [];
  for (const m of src.matchAll(ATTR)) list.push([m[1]!, m[2] ?? m[3] ?? m[4]]);
  list.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return list.map(([k, v]) => (v === undefined ? ` ${k}` : ` ${k}="${v}"`)).join("");
}

/**
 * Normalizes server-rendered HTML for snapshots: one tag per line, indented by depth, attributes sorted, comments
 * (React's `<!-- -->` and suspense markers) dropped, and `useId` ids renamed in order of appearance (`id-1`, ...)
 * so they don't change with an unrelated component's hook.
 */
export function formatHtml(html: string): string {
  const lines: string[] = [];
  let depth = 0;
  const pad = () => "  ".repeat(depth);
  const re = new RegExp(TOKEN);
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const [tok, close, name, rest] = m;
    if (tok.startsWith("<!--")) continue;
    if (name === undefined) {
      const text = tok.replace(/\s+/g, " ").trim();
      if (text) lines.push(pad() + text);
      continue;
    }
    const tag = name.toLowerCase();
    if (close) {
      depth = Math.max(0, depth - 1);
      lines.push(`${pad()}</${tag}>`);
      continue;
    }
    const isVoid = VOID.has(tag);
    lines.push(`${pad()}<${tag}${attrs(rest!.replace(/\/\s*$/, ""))}${isVoid ? " /" : ""}>`);
    if (isVoid) continue;
    depth++;
    if (RAW.has(tag)) {
      // The body of a raw text element is kept as written.
      const end = html.indexOf(`</${tag}`, re.lastIndex);
      if (end >= 0) {
        const body = html.slice(re.lastIndex, end).trim();
        if (body) lines.push(pad() + body);
        re.lastIndex = end;
      }
    }
  }
  return renameIds(lines.join("\n"));
}

function renameIds(text: string): string {
  const seen = new Map<string, string>();
  return text.replace(/_R_[a-z0-9]+_|:R?[a-z0-9]+:/g, (id) => {
    let n = seen.get(id);
    if (n === undefined) seen.set(id, (n = `id-${seen.size + 1}`));
    return n;
  });
}

import { act, type ReactElement } from "react";
import { currentBreakpoint, type ThemeValues } from "@viewdat/catalog/runtime";
import type { Env } from "@viewdat/client";
import type { Document } from "@viewdat/protocol";
import { ViewdatView, type AppActions, type ViewdatRegistry } from "@viewdat/react";
import { CoreProvider } from "@viewdat/react/internal";
import { nativePlatform } from "./platform.js";

/** A node of a rendered tree: what `react-test-renderer`'s `toJSON()` returns, with the props made serializable. */
export interface NativeNode {
  type: string;
  props?: Record<string, unknown>;
  children?: (NativeNode | string)[];
}

/** Renders an element and returns its host tree (`react-test-renderer`'s `toJSON()` shape). Default: `react-test-renderer`. */
export type NativeRender = (element: ReactElement) => unknown | Promise<unknown>;

export interface RenderMatrixNativeOptions {
  /** The registry to check. It runs under whatever `react-native` the test environment provides (the jest preset, or a mock). */
  registry: ViewdatRegistry<any>;
  actions?: AppActions;
  /** The minimum width in px of each breakpoint: what turns a width into `$env.breakpoint`. Without it there is no `breakpoint` fact. */
  breakpoints?: Readonly<Record<string, number>>;
  /** Viewport widths in px: a list (named by the number), or a record from a name to a width. */
  widths: readonly number[] | Readonly<Record<string, number>>;
  /** The viewport height in px (default 800); with the width it decides `$env.orientation`. */
  height?: number;
  /** Variants of the rest of the environment, each rendered at every width. */
  env?: readonly Partial<Env>[];
  /** Built-in themes (the provider's `theme`, what `useTheme()` returns) by name. */
  themes?: Readonly<Record<string, ThemeValues>>;
  /**
   * How to render. Default: `react-test-renderer` (an optional peer dependency; it is deprecated by React but is
   * what the React Native jest preset renders with). Pass your own to render with another library: return the
   * `{ type, props, children }` tree.
   */
  render?: NativeRender;
}

/** One rendering of the matrix. */
export interface NativeMatrixEntry {
  /** `snapshotName(entry)`. */
  name: string;
  /** The label of the width (its number, or its key in a record). */
  width: string;
  /** The viewport width in px. */
  px: number;
  /** The environment the document was rendered in. */
  env: Env;
  /** The theme's name, or `""` for none. */
  theme: string;
  /** The rendered host tree (`null`: nothing rendered), with function props dropped and keys sorted, ready to snapshot. */
  tree: NativeNode | (NativeNode | string)[] | null;
}

function viewportOf(widths: RenderMatrixNativeOptions["widths"]): [label: string, px: number][] {
  return Array.isArray(widths) ? (widths as readonly number[]).map((w) => [String(w), w]) : Object.entries(widths as Record<string, number>);
}

/** A stable name for a rendering, for snapshot keys and file names: `md 700px breakpoint=md colorScheme=dark theme=brand`. */
export function snapshotName(entry: Pick<NativeMatrixEntry, "width" | "px" | "env" | "theme">): string {
  const parts = [String(entry.px) === entry.width ? `${entry.px}px` : `${entry.width} ${entry.px}px`];
  for (const key of Object.keys(entry.env).sort()) parts.push(`${key}=${String((entry.env as Record<string, unknown>)[key])}`);
  if (entry.theme) parts.push(`theme=${entry.theme}`);
  return parts.join(" ");
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function cleanValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(cleanValue);
  if (!isRecord(v)) return v;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(v).sort()) if (typeof v[key] !== "function" && v[key] !== undefined) out[key] = cleanValue(v[key]);
  return out;
}

/** Makes a rendered tree snapshot-stable: function props (handlers, refs) are dropped, `undefined` props too, keys are sorted. */
export function normalizeTree(tree: unknown): NativeMatrixEntry["tree"] {
  if (Array.isArray(tree)) return tree.map((t) => (typeof t === "string" ? t : (normalizeTree(t) as NativeNode)));
  if (!isRecord(tree)) return null;
  const node: NativeNode = { type: String(tree.type) };
  const props = cleanValue(tree.props);
  if (isRecord(props) && Object.keys(props).length) node.props = props;
  if (Array.isArray(tree.children)) node.children = tree.children.map((c) => (typeof c === "string" ? c : (normalizeTree(c) as NativeNode)));
  return node;
}

/** Without the device's facts: each render has the environment it is given. */
const { readEnv: _read, watchEnv: _watch, ...still } = nativePlatform;

async function testRenderer(element: ReactElement): Promise<unknown> {
  // Not a literal, so a bundler or the type checker doesn't need the optional peer.
  const name = "react-test-renderer";
  const mod = (await import(/* @vite-ignore */ name)) as { default?: unknown } & Record<string, unknown>;
  const lib = (mod.default ?? mod) as { create(el: ReactElement): { toJSON(): unknown; unmount(): void } };
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const was = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    let renderer!: ReturnType<typeof lib.create>;
    await act(async () => {
      renderer = lib.create(element);
    });
    const json = renderer.toJSON();
    await act(async () => renderer.unmount());
    return json;
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = was;
  }
}

/**
 * Renders `document` with the native provider and `registry` at every combination of width, `env` variant and
 * theme, with no network, and returns each host tree to snapshot (`expect(tree).toMatchSnapshot()`). `$env`
 * references read the environment of the combination. Render with `react-test-renderer` (default) or `render`.
 * React Native's `useWindowDimensions` and `Dimensions` are not changed: a component that reads them directly
 * sees the test environment's window, so read `$env` or props in components you want to check.
 */
export async function renderMatrixNative(document: Document, options: RenderMatrixNativeOptions): Promise<NativeMatrixEntry[]> {
  const { registry, actions, breakpoints, height = 800, render = testRenderer } = options;
  const variants = options.env?.length ? options.env : [{}];
  const themes: [string, ThemeValues | undefined][] = options.themes ? Object.entries(options.themes) : [["", undefined]];
  const out: NativeMatrixEntry[] = [];
  for (const [width, px] of viewportOf(options.widths)) {
    for (const variant of variants) {
      for (const [theme, builtIn] of themes) {
        const breakpoint = breakpoints && currentBreakpoint(breakpoints, px);
        const env: Env = { ...(breakpoint && { breakpoint }), orientation: px > height ? "landscape" : "portrait", ...variant };
        const tree = await render(
          <CoreProvider
            platform={still}
            registry={registry}
            initialEnv={env}
            {...(breakpoints && { breakpoints })}
            {...(actions && { actions })}
            {...(builtIn && { theme: builtIn })}
          >
            <ViewdatView document={document} />
          </CoreProvider>,
        );
        const entry = { width, px, env, theme };
        out.push({ ...entry, name: snapshotName(entry), tree: normalizeTree(tree) });
      }
    }
  }
  return out;
}

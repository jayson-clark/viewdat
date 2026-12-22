import type { ComponentType, ReactNode } from "react";
import type { Document } from "@viewdat/protocol";
import type { ThemeFont } from "@viewdat/catalog/runtime";
import type { Diagnostic, Env } from "@viewdat/client";
import type { ViewdatRegistry } from "./types.js";

/** Device facts a platform reports to the client's environment (protocol §4.4). */
export interface EnvFacts {
  /** The window size in px: sets `breakpoint` (from the client's `breakpoints`) and `orientation`. */
  viewport?: { width: number; height: number };
  colorScheme?: "light" | "dark";
  reducedMotion?: boolean;
}

/** What decides the markup of a document: the render options on the server, the provider's and the view's setup on the client. */
export interface RenderSetup {
  as: "route" | "region";
  registry: ViewdatRegistry<any>;
  initialEnv?: Partial<Env> | undefined;
  breakpoints?: Readonly<Record<string, number>> | undefined;
  theme?: unknown;
  initialTheme?: unknown;
  allowUrls?: unknown;
}

/**
 * What a platform package (`@viewdat/react-dom`, `@viewdat/react-native`) adds to the provider. Apps use
 * the platform package's `ViewdatProvider`, which passes this; it is fixed for the provider's lifetime.
 */
export interface ViewdatPlatform {
  /** The facts the device has right now (read once per client before the first render). Empty where there is no window (SSR). */
  readEnv?(): EnvFacts;
  /** Calls `set` when device facts change (resize, rotation, scheme, reduced motion); returns the stop function. */
  watchEnv?(set: (facts: EnvFacts) => void): () => void;
  /**
   * Renders a node whose `visible` is an `$env` reference on `breakpoint` mounted, hidden outside its
   * breakpoints (protocol §4.4, "Hidden by breakpoint"): the platform decides visibility without JavaScript, so
   * server and client markup match. `hidden` holds the indices (into `widths`, the minimum widths in
   * ascending order) of the breakpoints where the node is hidden.
   */
  hideByBreakpoint?(element: ReactNode, hidden: readonly number[], widths: readonly number[]): ReactNode;
  /**
   * The frame of a `<ViewdatView>` that is not a route's view (a region): reports whether it intersects the
   * viewport through `onViewport`. It sizes to its content.
   */
  Region?: ComponentType<{
    /** Called with whether the region intersects the viewport, when that changes. */
    onViewport(inViewport: boolean): void;
    children?: ReactNode;
  }>;
  /** What server-rendered markup needs to load a theme's fonts before JavaScript runs (nothing on the client, which has `loadFonts`). */
  serverFonts?(fonts: Readonly<Record<string, ThemeFont>>): ReactNode;
  /** Loads a theme's fonts (called once per theme, with the fonts the app allows and the URL allowlist let through). */
  loadFonts?(fonts: Readonly<Record<string, ThemeFont>>, report: (d: Diagnostic) => void): void;
  /** Called when a document that came with the page hydrates, with this client's setup: reports how the server's differed. */
  checkHydration?(doc: Document, setup: RenderSetup, report: (d: Diagnostic) => void): void;
}

import { createContext, useContext, type ComponentType, type ReactElement, type ReactNode } from "react";
import type { Action, Node as RNode } from "@viewdat/protocol";
import type { Origin, Outcome, ViewdatClient, View } from "@viewdat/client";
import type { ClientRuntime, EnvStore, ViewStore } from "@viewdat/client/internal";
import type { BreakpointTable } from "./breakpoints.js";
import type { Runtime } from "./runtime.js";
import type { MergedTheme, ThemeHost } from "./theme.js";
import type { NavigationAdapter, ViewdatRegistry, ViewDefaults } from "./types.js";

export interface ViewdatContextValue {
  readonly rt: Runtime;
  /** The provider's client (in the value, so a new client re-renders consumers in the same pass). */
  readonly client: ClientRuntime | null;
  /** What `$env` references read: the client's environment, or the provider's own without one. */
  readonly env: EnvStore;
  readonly registry: ViewdatRegistry<any>;
  /** The breakpoints by minimum width (the client's, else the provider's), for nodes hidden by breakpoint. */
  readonly breakpoints: BreakpointTable | null;
  /** The provider's built-in theme, or null without one. */
  readonly themes: ThemeHost | null;
}

export const ViewdatContext = createContext<ViewdatContextValue | null>(null);

/** Provider props only views read. Apart from `ViewdatContext`, so passing them inline doesn't re-render every node. */
export interface ViewSettings {
  readonly navigation: NavigationAdapter | undefined;
  readonly viewDefaults: ViewDefaults | undefined;
}

export const ViewSettingsContext = createContext<ViewSettings>({ navigation: undefined, viewDefaults: undefined });

/** One rendered document: a server view or an embedded view. Stable per store. */
export interface ViewContextValue {
  readonly store: ViewStore;
  readonly view: View | null;
  dispatch(action: Action, origin?: Origin): Promise<Outcome>;
}

export const ViewContext = createContext<ViewContextValue | null>(null);

/**
 * The renderer's one extension point, used by `@viewdat/react/editor`: without a provider the
 * renderer does nothing extra. The value must be stable (it re-renders every node when it changes).
 */
export interface EditorSeam {
  /** Wraps every rendered node; `path` is the node's JSON Pointer from the document root. When set, paths are computed. */
  readonly decorate?: (node: RNode, path: string, element: ReactElement) => ReactNode;
  /** Runs before a component event dispatches; `"handled"` stops it. */
  readonly interceptAction?: (action: Action, node: RNode) => "handled" | "continue";
  /** Renders a node the registry has no implementation for; `undefined` leaves it to the node's fallback. */
  readonly renderUnknown?: (node: RNode) => ReactNode | undefined;
}

export const EditorContext = createContext<EditorSeam | null>(null);

/** The theme of the nearest `<ViewdatView>` (what `useTheme` reads). */
export const ThemeContext = createContext<MergedTheme | null>(null);

/** What a platform's route component (`ViewdatRouteScreen`) tells the views inside it. */
export interface RouteScreen {
  /** Rendered inside the route's view (it can read the view's store): the platform's document title or screen title. */
  readonly Inside?: ComponentType;
}

/** Set by `ViewdatRouteScreen`: the view directly inside it is the route's view; any other `<ViewdatView>` is a region. */
export const RouteScreenContext = createContext<RouteScreen | null>(null);

/** Whether the nearest region frame (`ViewdatPlatform.Region`) says its view intersects the viewport; null outside one. */
export const RegionContext = createContext<boolean | null>(null);

/** True inside the provider's presentation layer (outside the app's route tree). */
export const PresentedContext = createContext(false);

export function useViewdatContext(): ViewdatContextValue {
  const ctx = useContext(ViewdatContext);
  if (!ctx) throw new Error("viewdat: wrap your app in <ViewdatProvider>");
  return ctx;
}

export function useViewContext(): ViewContextValue {
  const ctx = useContext(ViewContext);
  if (!ctx) throw new Error("viewdat: this hook must be used inside <ViewdatView>");
  return ctx;
}

/** The provider's client, or an error naming the consumer and the fix. */
export function useClientFor(consumer: string): ClientRuntime {
  const c = useViewdatContext().client;
  if (!c) throw new Error(`viewdat: ${consumer} needs \`client\` on ViewdatProvider`);
  return c;
}

/** The client passed to `<ViewdatProvider>`. */
export function useViewdatClient(): ViewdatClient {
  return useClientFor("useViewdatClient");
}

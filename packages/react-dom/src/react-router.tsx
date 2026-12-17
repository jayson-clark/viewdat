import type { ReactNode } from "react";
import { useLocation, useNavigate, type NavigateFunction } from "react-router";
import { ViewdatView, type NavigationAdapter } from "@viewdat/react";
import { useStableAdapter } from "@viewdat/react/internal";
import { RouteFrame } from "./route-frame.js";
import { webAdapter, type ViewdatRouteScreenProps, type WebAdapterOptions } from "./web-adapter.js";

export type { ViewdatRouteScreenProps };

/** Options for `reactRouterAdapter`: the options every web adapter shares. */
export type ReactRouterAdapterOptions = WebAdapterOptions;

/**
 * BrowserRouter and createBrowserRouter keep the entry's index in
 * `history.state.idx` (0: the app's first entry, also after a replace).
 * Undefined when the router doesn't use browser history.
 */
function browserHistoryIndex(): number | undefined {
  if (typeof window === "undefined") return undefined;
  const idx = (window.history.state as { idx?: unknown } | null)?.idx;
  return typeof idx === "number" ? idx : undefined;
}

function historyCanGoBack(): boolean {
  return (browserHistoryIndex() ?? 1) > 0;
}

/**
 * A navigation adapter over a React Router `navigate` function: `navigate`
 * pushes (or replaces), `back` goes back one history entry (or to
 * `backFallback` when there is no in-app history; by default read from React Router's
 * browser history index, so with a memory router pass your own `canGoBack`), external URLs
 * open in a new window, and `modal`/`sheet` render in the provider's dialog
 * layer (where `back` dismisses them first, and so does browser back).
 */
export function reactRouterAdapter(navigate: NavigateFunction, options: ReactRouterAdapterOptions = {}): NavigationAdapter {
  return webAdapter({ go: (href, replace) => navigate(href, replace ? { replace: true } : undefined), back: () => navigate(-1) }, options, historyCanGoBack);
}

/**
 * The React Router adapter as a hook; call it inside your router and pass the
 * result to `<ViewdatProvider navigation>`. The returned adapter is stable;
 * `options` are read once.
 */
export function useReactRouterAdapter(options?: ReactRouterAdapterOptions): NavigationAdapter {
  return useStableAdapter(useNavigate(), (current) => reactRouterAdapter(((to: never, opts?: never) => current()(to, opts)) as NavigateFunction, options));
}

/** A route element rendering the Viewdat view for the current location, e.g. `<Route path="*" element={<ViewdatRouteScreen />} />`. */
export function ViewdatRouteScreen({ path, className, style, ...rest }: ViewdatRouteScreenProps): ReactNode {
  const location = useLocation();
  const p = path ? path(location) : location.pathname + location.search;
  return (
    <RouteFrame path={p} className={className} style={style}>
      <ViewdatView {...rest} path={p} />
    </RouteFrame>
  );
}

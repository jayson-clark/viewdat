// Pure, platform-free logic (testable without React Native).
import type { NavigateRequest } from "@viewdat/client";

export interface PresentationRoutes {
  /** Route presenting `modal` (registered with `presentation: "modal"`). */
  modal?: string;
  /** Route presenting `sheet` (registered with `presentation: "formSheet"`). */
  sheet?: string;
}

export const DEFAULT_PRESENTATION_ROUTES: Required<PresentationRoutes> = { modal: "/viewdat-modal", sheet: "/viewdat-sheet" };

export type ExpoHref = string | { pathname: string; params: Record<string, string> };

export interface ExpoNavigation {
  method: "push" | "replace";
  href: ExpoHref;
}

/**
 * The search param presentation routes receive the Viewdat path in. Reserved:
 * the catch-all route never reads it, so a `?__viewdatPath=` in a Viewdat URL
 * stays an ordinary query parameter.
 */
export const PATH_PARAM = "__viewdatPath";

/**
 * Maps a Viewdat navigation to an Expo Router call. `push`/`replace` go to
 * `href(to)`; `modal`/`sheet` go to the presentation route with the Viewdat
 * path as its `PATH_PARAM` param (when `routes` has one).
 */
export function expoNavigation(req: NavigateRequest, href: (to: string) => ExpoHref, routes: PresentationRoutes | false): ExpoNavigation {
  const method = req.replace ? "replace" : "push";
  const p = req.presentation;
  if ((p === "modal" || p === "sheet") && routes && routes[p]) {
    return { method, href: { pathname: routes[p]!, params: { [PATH_PARAM]: req.to } } };
  }
  return { method, href: href(req.to) };
}

/** A same-app Viewdat path: starts with one `/` (not `//host`). */
function isAppPath(p: string): boolean {
  return p.startsWith("/") && !p.startsWith("//");
}

/**
 * The Viewdat path for an Expo Router route's params. On a presentation route
 * (no catch-all `viewdat` segments) it is the `PATH_PARAM` param, when that is
 * an app path. Otherwise it is the catch-all segments `viewdat` plus every
 * other param as the query string (Expo Router turns `?email=x` into search
 * params), including a `PATH_PARAM` one.
 */
export function viewdatPathFromParams(params: Readonly<Record<string, string | string[] | undefined>>): string {
  const { viewdat, ...query } = params;
  const presented = query[PATH_PARAM];
  if (viewdat === undefined && typeof presented === "string" && isAppPath(presented)) return presented;
  const segments = Array.isArray(viewdat) ? viewdat : viewdat ? [viewdat] : [];
  let path = `/${segments.map(encodeURIComponent).join("/")}`;
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined) search.append(k, x);
  const qs = search.toString();
  if (qs) path += `?${qs}`;
  return path;
}

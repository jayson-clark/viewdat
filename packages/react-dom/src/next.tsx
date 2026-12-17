"use client";

import type { ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation.js";
import { ViewdatView, type NavigationAdapter } from "@viewdat/react";
import { useStableAdapter } from "@viewdat/react/internal";
import { RouteFrame } from "./route-frame.js";
import { webAdapter, type ViewdatRouteScreenProps, type WebAdapterOptions } from "./web-adapter.js";

export type { ViewdatRouteScreenProps };

/** Options for `nextAdapter`: the options every web adapter shares. */
export type NextAdapterOptions = WebAdapterOptions;

/** The part of the App Router's `useRouter()` result this uses. */
export interface NextRouterLike {
  /** Navigates to `href`, adding a history entry. */
  push(href: string): void;
  /** Navigates to `href`, replacing the current entry. */
  replace(href: string): void;
  /** Goes back one history entry. */
  back(): void;
}

// Next doesn't expose an entry index; more than one entry is the best browser-wide signal.
const historyCanGoBack = () => typeof window === "undefined" || window.history.length > 1;

/**
 * A navigation adapter over the Next.js App Router: `router.push`/`replace`/`back`, external URLs
 * in a new window, and `modal`/`sheet` in the provider's dialog layer (a presented view
 * takes a marked history entry at the same URL, so browser back dismisses it). `back` goes to
 * `backFallback` (default `"/"`) when the page was opened directly.
 */
export function nextAdapter(router: NextRouterLike, options: NextAdapterOptions = {}): NavigationAdapter {
  return webAdapter({ go: (href, replace) => (replace ? router.replace(href) : router.push(href)), back: () => router.back() }, options, historyCanGoBack);
}

/**
 * The adapter as a hook (call it in a client component under your layout) for
 * `<ViewdatProvider navigation>`. Stable across renders; `options` are read once.
 */
export function useNextAdapter(options?: NextAdapterOptions): NavigationAdapter {
  return useStableAdapter(useRouter(), (current) =>
    nextAdapter({ push: (h) => current().push(h), replace: (h) => current().replace(h), back: () => current().back() }, options),
  );
}

/**
 * Renders the Viewdat view for the current URL, e.g. in `app/[[...viewdat]]/page.tsx`
 * (a client component). `useSearchParams` needs a `<Suspense>` boundary above it when
 * the page is statically rendered; pass `initialDocument` for server-rendered pages.
 */
export function ViewdatRouteScreen({ path, className, style, ...rest }: ViewdatRouteScreenProps): ReactNode {
  const pathname = usePathname();
  const q = useSearchParams()?.toString();
  const search = q ? `?${q}` : "";
  const p = path ? path({ pathname, search }) : pathname + search;
  return (
    <RouteFrame path={p} className={className} style={style}>
      <ViewdatView {...rest} path={p} />
    </RouteFrame>
  );
}

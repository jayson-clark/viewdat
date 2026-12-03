import type { ComponentType, CSSProperties } from "react";
import { isExternalUrl } from "@viewdat/client/internal";
import type { NavigationAdapter, PresenterProps } from "@viewdat/react";
import type { ViewdatRouteScreenProps as BaseRouteScreenProps } from "@viewdat/react/internal";
import { DialogPresenter } from "./dialog.js";
import { collapsePresentationHistory, hasPresentationHistory } from "./history.js";
import { useDocumentVisible } from "./visibility.js";

/** What every web router adapter shares. */
export interface WebAdapterOptions {
  /** Maps a Viewdat path to the app's route (default: unchanged). */
  href?: (to: string) => string;
  /**
   * Renders `modal`/`sheet` presentations in the provider's dialog layer
   * (default `DialogPresenter`). `false` falls back to push navigation.
   */
  Presenter?: ComponentType<PresenterProps> | false;
  /** Opens external URLs (default: `window.open(url, "_blank", "noopener")`). */
  openUrl?: (url: string) => void;
  /**
   * Where `back` goes when there is no in-app history (the view was opened
   * directly, from a link or a reload), instead of leaving the site. Replaces
   * the current entry. Default `"/"`; `false` always goes back in browser
   * history.
   */
  backFallback?: string | false;
  /** Whether there is in-app history to go back to. Each router has its own default. */
  canGoBack?: () => boolean;
}

/** Props of the web `ViewdatRouteScreen`s (React Router, Next.js). */
export type ViewdatRouteScreenProps = BaseRouteScreenProps & {
  /** Maps the router location to a Viewdat path (default: pathname + search). */
  path?: (location: { pathname: string; search: string }) => string;
  /** Class of the frame around the view. */
  className?: string;
  /** Style of the frame, over its own (`minHeight: "100dvh"`, safe-area padding). An app with a header might set `minHeight`. */
  style?: CSSProperties;
};

/** The router calls an adapter is built on. */
export interface WebRouter {
  go(href: string, replace: boolean): void | Promise<void>;
  back(): void;
}

function defaultOpenUrl(url: string) {
  if (typeof window !== "undefined") window.open(url, "_blank", "noopener");
}

/**
 * A navigation adapter over a router's `go`/`back`: `navigate` pushes (or replaces),
 * `back` goes back one history entry (or to `backFallback` when there is no in-app
 * history), external URLs open in a new window, and `modal`/`sheet` render in the
 * provider's dialog layer (where `back` dismisses them first, and so does browser back).
 */
export function webAdapter(router: WebRouter, options: WebAdapterOptions, defaultCanGoBack: () => boolean): NavigationAdapter {
  const href = options.href ?? ((to: string) => to);
  const openUrl = options.openUrl ?? defaultOpenUrl;
  const fallback = options.backFallback === undefined ? "/" : options.backFallback;
  const canGoBack = options.canGoBack ?? defaultCanGoBack;
  const adapter: NavigationAdapter = {
    navigate(req) {
      // The provider has dismissed any presented views; drop their history entries first.
      const go = () => (isExternalUrl(req.to) ? openUrl(req.to) : router.go(href(req.to), req.replace === true));
      return hasPresentationHistory() ? collapsePresentationHistory().then(go) : go();
    },
    back: () => (fallback !== false && !canGoBack() ? router.go(href(fallback), true) : router.back()),
    openUrl,
    href,
    useScreenVisible: useDocumentVisible,
  };
  const Presenter = options.Presenter === undefined ? DialogPresenter : options.Presenter;
  if (Presenter) adapter.Presenter = Presenter;
  return adapter;
}

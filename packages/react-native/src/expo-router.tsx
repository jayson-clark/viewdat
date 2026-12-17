import { useState, type ReactNode } from "react";
import { Linking } from "react-native";
import { router as expoRouter, useIsFocused, useLocalSearchParams, useNavigation, type Href } from "expo-router";
import { isExternalUrl } from "@viewdat/client/internal";
import { ViewdatView, type NavigationAdapter } from "@viewdat/react";
import type { ViewdatRouteScreenProps } from "@viewdat/react/internal";
import { useRouteVisible } from "./app-state.js";
import { DEFAULT_PRESENTATION_ROUTES, expoNavigation, viewdatPathFromParams, type ExpoHref, type PresentationRoutes } from "./logic.js";
import { NativeModalPresenter } from "./modal.js";
import { RouteFrame, titledRoute } from "./route-frame.js";

/** Options for `expoRouterAdapter`. */
export interface ExpoRouterAdapterOptions {
  /**
   * Maps a Viewdat path to an Expo Router href for push/replace. Default: the
   * path itself, served by a catch-all route such as `app/[...viewdat].tsx`
   * rendering `<ViewdatRouteScreen />`.
   */
  href?: (to: string) => ExpoHref;
  /**
   * Routes that present `modal` and `sheet` (default `/viewdat-modal` and
   * `/viewdat-sheet`), each receiving the Viewdat path as its `__viewdatPath` param (`PATH_PARAM`) and
   * registered in the stack layout with `presentation: "modal"` /
   * `presentation: "formSheet"`. `false` presents them with React Native's
   * `Modal` in the provider's layer instead.
   */
  presentationRoutes?: PresentationRoutes | false;
  /** The router (default: expo-router's `router`). */
  router?: Pick<typeof expoRouter, "push" | "replace" | "back" | "canGoBack">;
}

const route = titledRoute(useNavigation);

const useExpoScreenVisible = () => useRouteVisible(useIsFocused());

/**
 * The Expo Router navigation adapter: `router.push`/`replace`/`back`,
 * `Linking.openURL` for external URLs, `modal`/`sheet` mapped to modal and
 * form-sheet routes, and view visibility from route focus plus AppState.
 */
export function expoRouterAdapter(options: ExpoRouterAdapterOptions = {}): NavigationAdapter {
  const router = options.router ?? expoRouter;
  const href = options.href ?? ((to: string) => to);
  const routes = options.presentationRoutes === undefined ? DEFAULT_PRESENTATION_ROUTES : options.presentationRoutes;
  const openUrl = (url: string) => Linking.openURL(url).then(() => undefined);
  const adapter: NavigationAdapter = {
    navigate(req) {
      if (isExternalUrl(req.to)) return openUrl(req.to);
      const nav = expoNavigation(req, href, routes);
      router[nav.method](nav.href as Href);
    },
    back() {
      if (router.canGoBack()) router.back();
    },
    openUrl,
    useScreenVisible: useExpoScreenVisible,
  };
  if (routes) {
    adapter.presents = (["modal", "sheet"] as const).filter((p) => routes[p] !== undefined);
  } else {
    adapter.Presenter = NativeModalPresenter;
  }
  return adapter;
}

/** `expoRouterAdapter` memoized for use in a component (stable across renders). */
export function useExpoRouterAdapter(options?: ExpoRouterAdapterOptions): NavigationAdapter {
  return useState(() => expoRouterAdapter(options))[0];
}

export type { ViewdatRouteScreenProps };

/**
 * A route component rendering the Viewdat view named by the route: the
 * `__viewdatPath` search param (presentation routes) or the catch-all segments. It fills the screen and
 * scrolls (the view never does), and the screen's title follows `meta.head.title` (else `meta.title`).
 *
 * ```tsx
 * // app/[...viewdat].tsx, app/viewdat-modal.tsx, app/viewdat-sheet.tsx
 * export default function Screen() { return <ViewdatRouteScreen loading={<Spinner />} />; }
 * ```
 */
export function ViewdatRouteScreen(props: ViewdatRouteScreenProps): ReactNode {
  const params = useLocalSearchParams<Record<string, string | string[]>>();
  return (
    <RouteFrame screen={route}>
      <ViewdatView {...props} path={viewdatPathFromParams(params)} />
    </RouteFrame>
  );
}

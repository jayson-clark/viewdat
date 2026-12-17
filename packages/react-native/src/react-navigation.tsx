import type { ComponentType, ReactNode } from "react";
import { Linking } from "react-native";
import { StackActions, useIsFocused, useNavigation, useRoute } from "@react-navigation/native";
import { isExternalUrl } from "@viewdat/client/internal";
import { ViewdatView, type NavigationAdapter } from "@viewdat/react";
import { useStableAdapter, type ViewdatRouteScreenProps } from "@viewdat/react/internal";
import { useRouteVisible } from "./app-state.js";
import { PATH_PARAM } from "./logic.js";
import { NativeModalPresenter } from "./modal.js";
import { RouteFrame, titledRoute } from "./route-frame.js";

/** The route names `ViewdatStack` registers (override with its `routes` prop). */
export const VIEWDAT_ROUTES = { view: "Viewdat", modal: "ViewdatModal", sheet: "ViewdatSheet" } as const;

/** The route names the Viewdat screens are registered under. */
export interface ViewdatRoutes {
  /** Route for pushed Viewdat views: one instance per path, with the path in its `PATH_PARAM` (`__viewdatPath`) param. Default `"Viewdat"`. */
  view?: string;
  /** Route presenting `modal` (registered with `presentation: "modal"`). Default `"ViewdatModal"`. */
  modal?: string;
  /** Route presenting `sheet` (registered with `presentation: "formSheet"`). Default `"ViewdatSheet"`. */
  sheet?: string;
}

/** What the adapter needs of a React Navigation `navigation` object (a view's, or `useNavigation()`'s). */
export interface NavigationLike {
  /** Dispatches a navigation action (the adapter sends `StackActions.push` and `replace`). */
  dispatch(action: never): void;
  /** Goes back one screen. */
  goBack(): void;
  /** True if there is a screen to go back to. */
  canGoBack(): boolean;
}

/** Options for `reactNavigationAdapter`. */
export interface ReactNavigationAdapterOptions {
  /** The route names, when `ViewdatStack` registers them under other names. Default: `VIEWDAT_ROUTES`. */
  routes?: ViewdatRoutes;
  /**
   * Maps a Viewdat path to one of your own routes (to mix native screens with Viewdat ones).
   * Return undefined to show it as a Viewdat view.
   */
  route?: (to: string) => { name: string; params?: object } | undefined;
  /** `false` presents `modal`/`sheet` with React Native's `Modal` in the provider's layer instead of routes. */
  presentationRoutes?: boolean;
}

const route = titledRoute(useNavigation);

const useNavigationScreenVisible = () => useRouteVisible(useIsFocused());

const openUrl = (url: string) => Linking.openURL(url).then(() => undefined);

/**
 * The React Navigation adapter, for a stack navigator: `navigate` pushes a `Viewdat` route with the
 * path (or `replace`s), `modal`/`sheet` push the `ViewdatModal`/`ViewdatSheet` routes, `back` goes
 * back (when it can), external URLs go through `Linking.openURL` (after the client's allowlist), and
 * a view is visible while its route is focused and the app is in the foreground.
 */
export function reactNavigationAdapter(navigation: NavigationLike, options: ReactNavigationAdapterOptions = {}): NavigationAdapter {
  const routes = { ...VIEWDAT_ROUTES, ...options.routes };
  const adapter: NavigationAdapter = {
    navigate(req) {
      if (isExternalUrl(req.to)) return openUrl(req.to);
      const own = options.route?.(req.to);
      const p = req.presentation;
      const name = own?.name ?? (p === "modal" || p === "sheet" ? routes[p] : routes.view);
      const params = own ? own.params : { [PATH_PARAM]: req.to };
      const action = req.replace ? StackActions.replace(name, params) : StackActions.push(name, params);
      navigation.dispatch(action as never);
    },
    back() {
      if (navigation.canGoBack()) navigation.goBack();
    },
    openUrl,
    useScreenVisible: useNavigationScreenVisible,
  };
  if (options.presentationRoutes === false) adapter.Presenter = NativeModalPresenter;
  else adapter.presents = ["modal", "sheet"];
  return adapter;
}

/**
 * `reactNavigationAdapter` as a hook, for use inside `<NavigationContainer>`. Stable across renders;
 * `options` are read once.
 */
export function useReactNavigationAdapter(options?: ReactNavigationAdapterOptions): NavigationAdapter {
  return useStableAdapter(useNavigation(), (current) =>
    reactNavigationAdapter({ dispatch: (a) => current().dispatch(a), goBack: () => current().goBack(), canGoBack: () => current().canGoBack() }, options),
  );
}

export type { ViewdatRouteScreenProps };

/**
 * A route component rendering the Viewdat view named by the route's `PATH_PARAM` param (what `ViewdatStack` registers). It
 * fills the screen and scrolls (the view never does), and the screen's title follows `meta.head.title` (else `meta.title`).
 */
export function ViewdatRouteScreen(props: ViewdatRouteScreenProps): ReactNode {
  const params = useRoute().params as Record<string, string | undefined> | undefined;
  return (
    <RouteFrame screen={route}>
      <ViewdatView {...props} path={params?.[PATH_PARAM] ?? "/"} />
    </RouteFrame>
  );
}

/** The part of a navigator created by `createNativeStackNavigator()` (or the JS stack) that `ViewdatStack` uses. */
export interface StackLike {
  Navigator: ComponentType<any>;
  Screen: ComponentType<any>;
  Group: ComponentType<any>;
}

/** Props of `ViewdatStack`. */
export interface ViewdatStackProps {
  /** `const Stack = createNativeStackNavigator()`. */
  Stack: StackLike;
  routes?: ViewdatRoutes;
  /** Your own screens, alongside Viewdat's. */
  children?: ReactNode;
  /** Everything else (`initialRouteName`, `screenOptions`, ...) goes to the navigator. */
  [navigatorProp: string]: unknown;
}

/**
 * A stack navigator with the Viewdat routes registered: `Viewdat` (a view per path), and
 * `ViewdatModal` / `ViewdatSheet` in groups with `presentation: "modal"` / `"formSheet"`.
 *
 * ```tsx
 * const Stack = createNativeStackNavigator();
 * <ViewdatStack Stack={Stack} initialRouteName="Home">
 *   <Stack.Screen name="Home" component={Home} />
 * </ViewdatStack>
 * ```
 */
export function ViewdatStack({ Stack, routes, children, ...navigatorProps }: ViewdatStackProps): ReactNode {
  const r = { ...VIEWDAT_ROUTES, ...routes };
  return (
    <Stack.Navigator {...navigatorProps}>
      {children}
      <Stack.Screen name={r.view} component={ViewdatRouteScreen} />
      <Stack.Group screenOptions={{ presentation: "modal" }}>
        <Stack.Screen name={r.modal} component={ViewdatRouteScreen} />
      </Stack.Group>
      <Stack.Group screenOptions={{ presentation: "formSheet" }}>
        <Stack.Screen name={r.sheet} component={ViewdatRouteScreen} />
      </Stack.Group>
    </Stack.Navigator>
  );
}

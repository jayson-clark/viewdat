import { useEffect, useRef, type ComponentRef, type ReactNode } from "react";
import { ScrollView } from "react-native";
import { RouteScreenContext, metaTitle, useViewSelector, type RouteScreen } from "@viewdat/react/internal";
import { AppearViewport, notifyAppearScroll } from "./appear.js";

/** The part of a React Navigation `navigation` object that sets a screen's title. */
export interface TitledNavigation {
  setOptions(options: { title: string }): void;
}

/**
 * A route screen whose title follows the view's `meta.head.title` (else `meta.title`): `useNavigation` is the
 * navigation hook of the router the adapter is for.
 */
export function titledRoute(useNavigation: () => TitledNavigation): RouteScreen {
  // biome-ignore lint/correctness/noComponentHookFactories: built once per adapter at module level, so the component's identity is stable.
  function ScreenTitle(): null {
    const navigation = useNavigation();
    const title = useViewSelector((store) => metaTitle(store.getMeta()));
    useEffect(() => {
      if (title !== undefined) navigation.setOptions({ title });
    }, [navigation, title]);
    return null;
  }
  return { Inside: ScreenTitle };
}

/** A full-height scroll container that adjusts for the system bars and is the viewport of the `useAppear` hooks inside it. */
export function ScreenScroll({ children }: { children?: ReactNode }): ReactNode {
  const ref = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <AppearViewport viewRef={ref}>
      <ScrollView
        ref={ref}
        style={{ flex: 1 }}
        contentContainerStyle={{ flexGrow: 1 }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={16}
        onScroll={notifyAppearScroll}
        onLayout={notifyAppearScroll}
        onContentSizeChange={notifyAppearScroll}
      >
        {children}
      </ScrollView>
    </AppearViewport>
  );
}

/** What `ViewdatRouteScreen` renders around the route's view: it fills the screen and scrolls (the view never does). */
export function RouteFrame({ screen, children }: { screen: RouteScreen; children?: ReactNode }): ReactNode {
  return (
    <RouteScreenContext value={screen}>
      <ScreenScroll>{children}</ScreenScroll>
    </RouteScreenContext>
  );
}

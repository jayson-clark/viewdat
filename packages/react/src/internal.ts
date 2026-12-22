// Not public API. What the platform packages (react-dom, react-native) and devtools build on: the renderer's pieces,
// the view hooks, the appear and animation primitives. It follows the package version but carries no stability
// promise. Apps import from "@viewdat/react" (or their platform package).

import type { RemoteViewProps } from "./view.js";

export { urlMatches } from "@viewdat/client/internal";
export { CoreProvider } from "./provider.js";
export { useViewSelector, useActionHref, useDiagnostic } from "./view.js";
export { metaTitle } from "./meta.js";
export { useSchemeTheme } from "./theme.js";
export { ThemeContext, RouteScreenContext, type RouteScreen } from "./context.js";
export { isInViewport, appearTransition, type Rect } from "./appear.js";
export { createAnimator, animationHint, type AnimationHint } from "./animation.js";
export { PresentationStack } from "./runtime.js";
export { needsClient, type ClientNeed } from "./needs-client.js";
export { NestedView } from "./nested.js";
export { isFrameworkError } from "./guard.js";
export { useLatest } from "./latest.js";
export { useStableAdapter } from "./stable-adapter.js";
export { setRenderedWith, type RenderedWith, type RenderSetup } from "./hydration.js";
export { hydrationDifferences, renderedWith } from "./hydration-check.js";

/** What a route component passes to `<ViewdatView>`: everything but `path`, which the route supplies. */
export type ViewdatRouteScreenProps = Omit<RemoteViewProps, "path">;

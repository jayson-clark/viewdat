export * from "@viewdat/react";
// The web provider: feeds the environment, renders breakpoint visibility with CSS, frames regions, loads fonts.
export { ViewdatProvider } from "./provider.js";
export { createClient, type WebClientOptions } from "./client.js";
// The web `useAppear` (IntersectionObserver); registry components import it from here.
export { useWebAppear as useAppear } from "./appear.js";
export { a11yProps, type A11yOptions, type WebA11yAttributes } from "./a11y.js";
export { useDocumentVisible } from "./visibility.js";
export { DialogPresenter } from "./dialog.js";
export { usePresentationHistory } from "./history.js";
// The React Router adapter is at "@viewdat/react-dom/react-router" (react-router is an optional peer).
export { readDocumentScript, type PageSnapshot } from "./document-script.js";
export { useHydratedInput } from "./hydrated-input.js";
export { headTags } from "./head.js";
export { RouteFrame, type RouteFrameProps } from "./route-frame.js";
// SSR helpers are at "@viewdat/react-dom/server", the Next.js adapter at "@viewdat/react-dom/next", animations at "@viewdat/react-dom/animate".

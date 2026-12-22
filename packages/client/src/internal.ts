// Not public API. The runtime pieces the sibling packages (react, react-dom, react-native, devtools, conformance) and
// the SDK build on: the store, the dispatcher, the transport helpers, the value helpers. It follows the package version
// but carries no stability promise. Apps import from "@viewdat/client".

export { createRuntime, runtimeOf, type ClientRuntime, type RuntimeOptions } from "./client.js";
export { LOADING, View } from "./view.js";
export { isExternalUrl, isLinkUrl, isViewPath, urlAllowed, urlMatches } from "./url.js";
export {
  DEFAULT_LIMITS,
  ViewStore,
  isSectionRef,
  type PreviousTree,
  type StoreOptions,
} from "./store.js";
export {
  Dispatcher,
  type DispatchHost,
  type Scheduler,
} from "./dispatcher.js";
export { PROGRESSIVE_ACCEPT, parseRetryAfter } from "./transport.js";
export { fetchTextStream, ndjsonLines, utf8Length } from "./text-stream.js";
export { collectRefKeys, deepEqual, isObj, isPlainRef, resolve, truthy, type StateReader } from "./values.js";
export { currentBreakpoint } from "@viewdat/catalog/internal";
export { EnvStore } from "./environment.js";
export { checkFontUrls } from "./themes.js";
export { devBuild } from "./dev-build.js";

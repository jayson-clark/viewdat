// The public API of @viewdat/client: what an app uses. Everything the sibling packages (react, react-dom, react-native,
// devtools, conformance) and the SDK build on lives in `@viewdat/client/internal`, which has no stability promise.

export {
  createClient,
  type ChannelState,
  type ClientEvent,
  type ChannelStatus,
  type Channels,
  type ClientOptions,
  type IncompleteInfo,
  type ViewdatClient,
  type ViewInspection,
  type StreamingOptions,
  type ValidateMode,
} from "./client.js";
export type { View, ViewError, ViewHost, ViewSnapshot, ViewTheme } from "./view.js";
export type { EnvStore } from "./environment.js";
export type { Env, EnvKey } from "./values.js";
export type { Persistence } from "./persist.js";
export { isSnapshot, snapshotFits, type Snapshot } from "./snapshot.js";
export { DEFAULT_ALLOWED_URLS, type UrlAllowList } from "./url.js";
export type { Diagnostic, LimitName, Limits } from "./store.js";
export type { AppActionContext, EventResult, NavigateRequest, Origin, Outcome } from "./dispatcher.js";
export type {
  ClientIdentity,
  LoadOptions,
  LoadResult,
  StreamFetch,
  StreamLine,
  StreamRequest,
  StreamingResponse,
  StreamingTransport,
  Transport,
} from "./transport.js";

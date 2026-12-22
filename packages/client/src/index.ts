// The public API of @viewdat/client: what an app uses. Everything the sibling packages (react, react-dom, react-native,
// devtools, conformance) and the SDK build on lives in `@viewdat/client/internal`, which has no stability promise.

export { createClient, type ViewdatClient } from "./client.js";
export type { ClientOptions, IncompleteInfo, StreamingOptions, ValidateMode } from "./options.js";
export type { ChannelState, ChannelStatus, Channels } from "./stream/lazy-channels.js";
export type { ClientEvent, ViewInspection } from "./observe.js";
export type { View, ViewError, ViewHost, ViewSnapshot, ViewTheme } from "./view.js";
export type { EnvStore } from "./environment.js";
export type { Env, EnvKey } from "./values.js";
export type { Persistence } from "./persister.js";
export { isSnapshot, type Snapshot } from "./snapshot.js";
export { DEFAULT_ALLOWED_URLS, type UrlAllowList } from "./url.js";
export type { Diagnostic, LimitName, Limits } from "./store.js";
export type { AppActionContext, EventResult, NavigateRequest, Origin, Outcome } from "./dispatcher.js";
export type { ClientIdentity, LoadOptions, LoadResult, StreamingTransport, Transport } from "./transport.js";
export type { StreamFetch, StreamLine, StreamRequest, StreamingResponse } from "./text-stream.js";

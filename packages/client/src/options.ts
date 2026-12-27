import type { Catalog } from "@viewdat/catalog";
import type { CatalogJson, ClientCatalogJson } from "@viewdat/catalog/runtime";
import type { Persistence } from "./persister.js";
import type { Snapshot } from "./snapshot.js";
import type { Diagnostic, Limits } from "./store.js";
import type { StreamFetch } from "./text-stream.js";
import type { Transport } from "./transport.js";
import type { UrlAllowList } from "./url.js";

/** When the client validates app-action params against the catalog: development builds only (`dev`), `always`, or `never`. */
export type ValidateMode = "dev" | "always" | "never";

/** Streaming (spec/streaming.md). Off unless configured. */
export interface StreamingOptions {
  /** Progressive (NDJSON) view loads and refreshes (§1). Default false. */
  progressive?: boolean;
  /** Live channels (§2) over SSE. Default false. */
  channels?: boolean;
}

/** A progressive load that ended with placeholders still deferred (streaming §1.2). */
export interface IncompleteInfo {
  path: string;
  /** Placeholder ids that never arrived. */
  deferred: readonly string[];
  /** Refreshes the view, keeping bound input. */
  retry(): void;
}

/** Options for `createClient`. Only `baseUrl` and `catalog` are required. */
export interface ClientOptions {
  /** e.g. "https://api.example.com/ui". */
  baseUrl: string;
  /** The compiled-in catalog: a TypeScript catalog, its catalog.json, or the client's part of that (`viewdat export --client`). */
  catalog: Catalog<any, any, any> | CatalogJson | ClientCatalogJson;
  /**
   * Talk to the server of one of the catalog's parts (catalog-format §4): the client announces that part, at the
   * version its catalog contains, instead of the whole catalog. For a vendor's views in another app's page.
   */
  part?: string;
  /** "web" (default), "ios", "android", ... (set by the platform package). */
  platform?: string;
  appVersion?: string;
  /** Extra headers for every request (auth), read before each one. */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  /** The resolved app locale. Default: the runtime's Intl locale. */
  locale?: () => string;
  /** The IANA time zone sent as `Viewdat-Timezone`. Default: the runtime's Intl time zone, else `UTC`. */
  timezone?: () => string;
  /** Connectivity. Default: navigator.onLine where available, else true. */
  online?: () => boolean;
  /** Called when a load, event or channel connection gets a 401 or 403 (e.g. to send the user to sign in). */
  onUnauthorized?: () => void;
  /** Called when a load or event gets a 426: the server no longer supports this app version. */
  onUpgradeRequired?: () => void;
  /** Receives every diagnostic the client reports, with the path of the view it came from when there is one. */
  onDiagnostic?: (d: Diagnostic & { path?: string }) => void;
  /** Payload and tree limits (protocol §11). */
  limits?: Partial<Limits>;
  /**
   * URLs that `openUrl` may open (security.md). Anything else
   * is refused with a `url_blocked` diagnostic. Default: `DEFAULT_ALLOWED_URLS`, plus
   * `http://localhost` (any port) outside production builds.
   */
  allowUrls?: UrlAllowList;
  /** Catalog validation of app-action params: in development (default), always, or never. */
  validate?: ValidateMode;
  /** Swap the transport (tests, custom protocols). */
  transport?: Transport;
  /** The `fetch` the default HTTP transport uses. Default: the global `fetch`. */
  fetch?: typeof fetch;
  /**
   * How long a page load or event may take, in ms, before it fails like a lost connection (`network`). Default 60,000;
   * 0 turns the limit off. A progressive load only needs its first part by then; after that it ends (`onIncomplete`)
   * when nothing arrives for this long, or for 45,000 if that is longer. Set it above your server's `deferTimeout`.
   */
  timeout?: number;
  streaming?: StreamingOptions;
  /** Called when a progressive load ends with placeholders still deferred (streaming §1.2). */
  onIncomplete?: (info: IncompleteInfo) => void;
  /**
   * Incremental body reads for progressive loads and the channel stream.
   * Default: `fetch` + `ReadableStream`. `@viewdat/react-native` sets an XMLHttpRequest-based one.
   */
  streamFetch?: StreamFetch;
  /** The prefetch document cache (`client.prefetch`). `size` is the number of documents (default 32; 0 turns the cache off). */
  cache?: { size?: number };
  /**
   * Where documents with `options.offline: true` are persisted, with their latest state (protocol §10).
   * Adapters: `memoryPersistence`/`webStoragePersistence` (`@viewdat/client/persistence`),
   * `asyncStoragePersistence` (`@viewdat/react-native`). Clients of different servers or catalogs can share one store.
   * Off when unset.
   */
  persistence?: Persistence;
  /**
   * Called after each copy of an offline view is saved, with what was saved (its theme isn't part of it). Copies are
   * saved after every change (debounced), so the same view comes again: use it to keep what the copy needs to show
   * offline, such as the images its documents name, which the app knows how to find (its own image props). An
   * error it throws or rejects with is a `persist_failed` diagnostic.
   */
  onPersist?: (snapshot: Snapshot) => void | Promise<void>;
  /**
   * Snapshots bundled with the app (protocol §10.1), for example written by `viewdat snapshot`. A view with one (for
   * this catalog and locale) opens from it as from a persisted copy: at once when its document says
   * `options.offline: "first"` (then it revalidates), and otherwise only when the network fails. A persisted copy
   * wins over a seed.
   */
  seed?: readonly Snapshot[];
  /**
   * Namespaces persisted entries and prefetched documents. Default: a constant, which is only right for an app without users.
   * An app with users must return the signed-in user's id, with or without `persistence`: when it changes, a refresh
   * replaces a view with nothing of the previous user's kept. Return `""` while nobody is signed in: what a visitor
   * typed before signing in is then kept. Call `client.clearPersisted()` and `client.refreshAll()` on logout.
   */
  identity?: () => string;
  /**
   * The default theme id (protocol §15.1): the theme of a view whose document names none. Fetched from
   * `{baseUrl}/_viewdat/themes/{id}`. Without it, such a view uses the app's built-in theme.
   */
  theme?: string;
  /**
   * The minimum width in px of each value of the catalog's `breakpoint` token group (protocol §4.4), for
   * `client.setViewport`. The widths must increase in the catalog's breakpoint order (narrowest first).
   * Without them there is no `breakpoint` fact.
   */
  breakpoints?: Readonly<Record<string, number>>;
}

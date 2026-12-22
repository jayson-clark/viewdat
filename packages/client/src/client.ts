import type { Document, Json, Op, SideEffectOp } from "@viewdat/protocol";
import { breakpointWidthErrors, infoOf, isCatalog } from "@viewdat/catalog/internal";
import { partVersion, type CatalogInfo, type CatalogJson, type ClientCatalogJson, type PartTable } from "@viewdat/catalog/runtime";
import type { Catalog } from "@viewdat/catalog";
import { realScheduler, type BatchSource, type Scheduler } from "./dispatcher.js";
import { View, type ViewHost } from "./view.js";
import { DEFAULT_LIMITS, type Diagnostic, type Limits } from "./store.js";
import { devBuild } from "./env.js";
import { EnvStore } from "./environment.js";
import type { ThemeResource } from "@viewdat/catalog/runtime";
import { defaultAllowedUrls, urlAllowed, type UrlAllowList } from "./url.js";
import { HttpTransport, type StreamFetch, type Transport } from "./transport.js";
import { DocCache, type CacheEntry } from "./cache.js";
import type { Persister, Persistence } from "./persist.js";
import { snapshotFits, type Snapshot } from "./snapshot.js";
import type { ObserveHooks } from "./observe.js";

// ── Options ────────────────────────────────────────────────────────────────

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
   * 0 turns the limit off. A progressive load only needs its first part by then.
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
   * `asyncStoragePersistence` (`@viewdat/react-native`). Off when unset.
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

/** Where the live-channel connection is (streaming §2). */
export type ChannelState =
  /** `streaming.channels` is off (only reported by hooks; `client.channels` is null then). */
  | "off"
  /** No channels, so no connection. */
  | "idle"
  | "connecting"
  | "open"
  /** Dropped; waiting out the backoff, or reconnecting after a failure. */
  | "reconnecting"
  /** The server rejected the connection (401/403); retried when a new channel is wanted. */
  | "unauthorized"
  /** The server has no stream endpoint (404); subscriptions are ignored. */
  | "unsupported";

/** A snapshot of the live-channel connection: its state and the channels it carries. */
export interface ChannelStatus {
  readonly state: ChannelState;
  /** Channels the connection has. */
  readonly channels: readonly string[];
}

/** The client's live-channel connection (streaming §2). */
export interface Channels {
  /** The current connection status. Stable until it changes (for `useSyncExternalStore`). */
  getSnapshot(): ChannelStatus;
  /** Calls `fn` when the status changes. Returns the unsubscribe function. */
  subscribe(fn: () => void): () => void;
  /** Resolves once the channel code has loaded (it is loaded on demand). */
  readonly ready: Promise<void>;
  /** Reconnects now with every channel (connection context changed). `refreshAll` calls it. */
  reconnect(): void;
  /** Closes the connection and its timers. The next subscription change reopens it. */
  close(): void;
}

/**
 * What `client.observe` listeners receive (devtools, analytics). Nothing is built while no listener is
 * attached. A view's document and state are read with `client.inspect()`, not carried by events.
 */
export type ClientEvent =
  | { type: "view"; viewId: number; path: string; phase: "open" | "ready" | "refresh" | "close" }
  | {
      type: "ops";
      viewId: number;
      path: string;
      source: BatchSource;
      ops: readonly Op[];
      ok: boolean;
      /** The side effects (navigate, refresh, ...) the batch asked for, when it applied. */
      effects?: readonly SideEffectOp[];
      error?: { code: string; message: string };
    }
  | { type: "state"; viewId: number; path: string; keys: readonly string[] }
  | { type: "diagnostic"; path?: string; code: string; message: string; detail?: unknown }
  | { type: "request"; id: number; method: "GET" | "POST"; url: string; status?: number; ms?: number; bytes?: number; error?: string; phase: "start" | "end" }
  | { type: "channel"; channel: string; seq?: number; ops?: readonly Op[]; error?: { code: string } }
  | { type: "channelStatus"; status: ChannelStatus };

/** One mounted view as `client.inspect()` reports it. `status` is the view's `ViewSnapshot` status. */
export interface ViewInspection {
  viewId: number;
  path: string;
  document: Document | null;
  state: Record<string, Json>;
  status: string;
}

const EMPTY_IDS: readonly string[] = Object.freeze([]);
const IDLE_STATUS: ChannelStatus = Object.freeze({ state: "idle", channels: EMPTY_IDS });

declare const process: { env: { NODE_ENV?: string } };

/**
 * Starts loading the development-only schema validator, or returns null in production builds.
 * The literal `process.env.NODE_ENV` is what bundlers replace: in a production build the `if` is
 * constant-false, so the dynamic import (and with it the validator and its generated code) is dead
 * code and never reaches the bundle. The import must sit inside the `if` for that to hold.
 * Without a bundler define and without a global `process` (unbundled browser ESM) the read throws
 * and schema validation is simply off.
 */
function loadDevValidator(): Promise<typeof import("./dev/validator.js")> | null {
  try {
    if (process.env.NODE_ENV !== "production") return import("./dev/validator.js");
  } catch {
    // no `process` and no bundler define
  }
  return null;
}

function defaultLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return "en";
  }
}
function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}
const nav = () => (globalThis as { navigator?: { onLine?: boolean } }).navigator;

// ── Client ─────────────────────────────────────────────────────────────────

/** The client an app holds: open views, refresh, prefetch, persistence, and observation. */
export interface ViewdatClient {
  /** The live-channel connection, or null when `streaming.channels` is off. */
  readonly channels: Channels | null;
  /**
   * Marks the client in use (the React provider calls it on mount). The returned function releases it;
   * when the last holder releases, the channel connection is closed right away instead of lingering.
   */
  retain(): () => void;
  /**
   * The environment `$env` references read (protocol §4.4): the platform packages feed it (`env.set`,
   * `env.setViewport`), and each fact notifies on its own (`env.subscribe(fn, key)`).
   */
  readonly env: EnvStore;
  /** Creates a view runtime. Call `load()` to fetch it, `dispose()` on unmount. */
  openView(path: string, host: ViewHost): View;
  /**
   * Refreshes every mounted view, keeping bound input, and reconnects the channel stream
   * (the connection context changed: locale, time zone, signed-in user). When `identity` says the user changed,
   * every view, hidden ones too, loads from scratch instead.
   */
  refreshAll(cause?: string): void;
  /**
   * Loads `path` into the document cache (an LRU: 32 documents by default; key: path, locale, catalog
   * version), so opening it renders at once and then revalidates with `If-None-Match`. Never rejects:
   * a failure is a `prefetch_failed` diagnostic. A no-op when `cache.size` is 0 or the document is cached.
   */
  prefetch(path: string): Promise<void>;
  /**
   * Removes every persisted document (all identities). Call it on logout. Views on screen are saved again only once
   * they load a document requested after the call. A no-op without `persistence`.
   */
  clearPersisted(): Promise<void>;
  /**
   * Writes pending offline documents now (they are debounced) and resolves when the writes settle.
   * On the web the client does this itself on `pagehide` and when the page becomes hidden. React Native
   * has no such event: call it when `AppState` changes to `background`.
   */
  flushPersisted(): Promise<void>;
  /**
   * Subscribes to client events (devtools, analytics). Returns the unsubscribe function. Registers the
   * listener at once, but the observation code is its own chunk, loaded on the first call: events from
   * the few milliseconds before it arrives are not reported.
   */
  observe(listener: (e: ClientEvent) => void): () => void;
  /**
   * A snapshot of every mounted view: its document, state and status. Synchronous, so it is empty
   * until the observation chunk has loaded (after the first `observe()`); devtools calls it after.
   */
  inspect(): { views: ViewInspection[] };
}

/** What the sibling packages and tests reach through `@viewdat/client/internal`. */
export interface ClientRuntime extends ViewdatClient {
  readonly options: ClientOptions;
  /** The catalog the client announces (`name@version`): its own, or the part it was created for. */
  readonly catalogId: string;
  readonly info: CatalogInfo;
  /** The effective limits: `options.limits` over the protocol defaults. */
  readonly limits: Readonly<Limits>;
  /** The TypeScript catalog, if one was given (used for dev validation). */
  readonly catalog: Catalog<any, any, any> | null;
  /** Swapped for a request-reporting wrapper while observed. */
  transport: Transport;
  readonly scheduler: Scheduler;
  readonly random: () => number;
  readonly validate: boolean;
  /** The event builders, set only while observers are attached and their chunk is loaded. */
  obs: ObserveHooks | null;
  /** Whether prefetched documents are kept (`cache.size` isn't 0): without it, `prefetch` does nothing. */
  readonly caching: boolean;
  /** The cached prefetch entry for `path`, if any. */
  peek(path: string): CacheEntry | undefined;
  /** The prefetch of `path` still in flight, if any (a view opening meanwhile waits for it). */
  prefetching(path: string): Promise<void> | undefined;
  /**
   * Whose documents are requested now: the count of `clearPersisted` calls, the identity, and the locale. A document
   * requested in another scope is not saved, nor served from the prefetch cache.
   */
  scope(): string;
  /** The bundled snapshot of `path` (`options.seed`) for this catalog and locale, if any. */
  seeded(path: string): Snapshot | undefined;
  /** Offline persistence (loaded on demand), or null when `persistence` is unset. */
  readonly persister: Promise<Persister | null> | null;
  /** The themes fetched so far, shared by every view (protocol §15.3). */
  readonly themes: ThemeCache;
  isOnline(): boolean;
  /** Whether `allowUrls` lets `openUrl` open `url` (relative URLs resolve against `baseUrl`). */
  allowsUrl(url: string): boolean;
  diagnostic(d: Diagnostic, path?: string): void;
  /**
   * Development only: checks an incoming payload against protocol.schema.json and reports a
   * `schema_violation` diagnostic. Advisory (never changes behavior); a no-op in production builds
   * and when `validate` is off. Hook new batch sources (streams, channels) in by calling this
   * with their decoded payload. Until the lazily-loaded validator is ready, payloads are queued
   * and checked when it resolves.
   */
  schemaCheck(kind: "document" | "batch" | "channel", value: unknown, path?: string): void;
}

/** `ClientOptions` plus the seams tests drive: a fake clock and a fixed random source. */
export interface RuntimeOptions extends ClientOptions {
  scheduler?: Scheduler;
  random?: () => number;
}

/** The runtime behind a client from `createClient`: what the sibling packages build on. */
export const runtimeOf = (client: ViewdatClient): ClientRuntime => client as ClientRuntime;

/** Creates the client (see `ClientOptions`). */
export function createClient(options: ClientOptions): ViewdatClient {
  return createRuntime(options);
}

export function createRuntime(options: RuntimeOptions): ClientRuntime {
  const tsCatalog = isCatalog(options.catalog) ? options.catalog : null;
  const info = infoOf(options.catalog);
  const announced = announcedCatalog(options.catalog, info, options.part);
  const catalogId = `${announced.name}@${announced.version}`;
  const limits: Readonly<Limits> = Object.freeze({ ...DEFAULT_LIMITS, ...options.limits });
  const allowUrls = options.allowUrls ?? defaultAllowedUrls;
  const locale = options.locale ?? defaultLocale;
  const streaming = options.streaming;
  const observers = new Set<(e: ClientEvent) => void>();
  // The core defaults to "web", so a React Native app that imports it from here sends the wrong platform.
  if (
    devBuild &&
    !options.transport &&
    options.platform === undefined &&
    (globalThis as { navigator?: { product?: string } }).navigator?.product === "ReactNative"
  ) {
    console.warn('[viewdat] createClient has no `platform` and this is React Native, so it would send "web": import createClient from @viewdat/react-native');
  }
  const baseTransport =
    options.transport ??
    new HttpTransport({
      baseUrl: options.baseUrl,
      fetch: options.fetch,
      headers: options.headers,
      payloadBytes: limits.payloadBytes,
      timeout: options.timeout,
      streamFetch: options.streamFetch,
      identity: {
        catalog: announced,
        platform: options.platform ?? "web",
        appVersion: options.appVersion,
        locale,
        timezone: options.timezone ?? defaultTimezone,
      },
    });
  const views = new Set<View>();
  const cacheSize = options.cache?.size ?? 32;
  const cache = cacheSize > 0 ? new DocCache(cacheSize) : null;
  const inflight = new Map<string, Promise<void>>();
  let generation = 0;
  const identity = options.identity ?? (() => "default");
  let clears = 0;
  const scope = () => `${clears}:${encodeURIComponent(identity())}:${encodeURIComponent(locale())}:`;
  const cacheKey = (path: string) => scope() + path;
  const mode = options.validate ?? "dev";
  const wantValidate = mode === "always" || (mode === "dev" && devBuild);
  const devLoad = wantValidate ? loadDevValidator() : null;
  let devValidator: typeof import("./dev/validator.js") | null = null;
  devLoad?.then(
    (m) => (devValidator = m),
    () => {},
  );
  let channels: LazyChannels | null = null;
  let holders = 0;
  // The persistence code is its own chunk, loaded only when `persistence` is configured.
  const persister: Promise<Persister | null> | null = options.persistence
    ? import("./persist.js").then(
        (m) => m.createPersister(client, locale),
        () => null,
      )
    : null;
  let hooks: ObserveHooks | null = null;
  let observeLoading = false;
  /** Points `client.obs` at the hooks while there are observers and the chunk is loaded. */
  const sync = () => {
    const on = observers.size > 0 ? hooks : null;
    if (on === client.obs) return;
    client.obs = on;
    hooks?.active(on !== null);
  };
  if (options.breakpoints) {
    const problems = breakpointWidthErrors(info.breakpoints, options.breakpoints);
    if (problems.length) throw new TypeError(`createClient: breakpoints: ${problems.join("; ")}`);
  }
  const env = new EnvStore(options.breakpoints);
  const client: ClientRuntime = {
    options,
    env,
    themes: new ThemeCache(),
    info,
    catalogId,
    limits,
    catalog: tsCatalog,
    transport: baseTransport,
    obs: null,
    scheduler: options.scheduler ?? realScheduler,
    random: options.random ?? Math.random,
    validate: wantValidate,
    get channels() {
      return channels;
    },
    retain() {
      holders++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (--holders === 0) channels?.close();
      };
    },
    openView(path, host) {
      const view = new View(client, path, host, () => {
        views.delete(view);
        channels?.detach(view);
      });
      views.add(view);
      channels?.attach(view);
      client.obs?.view(view, "open");
      return view;
    },
    refreshAll(cause = "refreshAll") {
      cache?.clear();
      inflight.clear(); // a prefetch started now must not join a request from before the change
      generation++;
      for (const view of views) view.refresh({ kind: "recovery", cause });
      channels?.reconnect();
    },
    prefetch(path) {
      if (!cache) return Promise.resolve();
      const key = cacheKey(path);
      if (cache.get(key)) return Promise.resolve();
      let p = inflight.get(key);
      if (!p) {
        const gen = generation;
        p = client.transport.loadDocument(path, {}).then(
          (r) => {
            if (r.kind === "document") {
              if (gen === generation) cache.set(key, { document: r.document, etag: r.etag });
            } else if (r.kind === "empty") {
              if (gen === generation) cache.set(key, { document: null, etag: r.etag });
            } else if (r.kind !== "not_modified") {
              client.diagnostic({ code: "prefetch_failed", message: `prefetch ${path}: ${r.kind === "error" ? `HTTP ${r.status}` : r.message}` }, path);
            }
          },
          (e: unknown) => client.diagnostic({ code: "prefetch_failed", message: `prefetch ${path}: ${(e as Error)?.message ?? e}` }, path),
        );
        inflight.set(key, p);
        void p.then(() => inflight.get(key) === p && inflight.delete(key));
      }
      return p;
    },
    caching: cache !== null,
    scope,
    peek: (path) => cache?.get(cacheKey(path)),
    seeded: (path) => options.seed?.find((s) => s.path === path && snapshotFits(s, catalogId, locale())),
    prefetching: (path) => inflight.get(cacheKey(path)),
    persister,
    clearPersisted: async () => {
      clears++; // at once: what is shown now must not be saved again
      await (await persister)?.clear();
    },
    flushPersisted: async () => void (await (await persister)?.flushAll()),
    observe(fn) {
      observers.add(fn);
      if (!observeLoading) {
        observeLoading = true;
        void import("./observe.js").then(
          (m) => {
            hooks = m.install(client, observers, views);
            sync();
          },
          () => {},
        );
      }
      sync();
      return () => {
        observers.delete(fn);
        sync();
      };
    },
    inspect: () => hooks?.inspect() ?? { views: [] },
    isOnline: () => (options.online ? options.online() : (nav()?.onLine ?? true)),
    allowsUrl: (url) => urlAllowed(url, options.baseUrl, allowUrls),
    schemaCheck(kind, value, path) {
      if (!devLoad) return;
      const run = (m: typeof import("./dev/validator.js")) => {
        const issues = m.checkSchema(kind, value);
        if (!issues.length) return;
        const first = issues[0]!;
        client.diagnostic(
          {
            code: "schema_violation",
            message: `${kind} violates protocol.schema.json at ${first.path || "/"}: ${first.message}${issues.length > 1 ? ` (+${issues.length - 1} more)` : ""}`,
            detail: { kind, issues },
          },
          path,
        );
      };
      if (devValidator) run(devValidator);
      else devLoad.then(run, () => {});
    },
    diagnostic(d, path) {
      client.obs?.diagnostic(d, path);
      if (options.onDiagnostic) options.onDiagnostic(path ? { ...d, path } : d);
      else if (devBuild) console.warn(`[viewdat] ${d.code}: ${d.message}`);
    },
  };
  client.themes.fetcher = (id) => import("./themes.js").then((m) => m.fetchTheme(client, id));
  if (streaming?.channels) channels = new LazyChannels(client);
  return client;
}

/**
 * The client's themes (protocol §15.3): in memory by id for the life of the client, one fetch per id in flight
 * at a time (shared by every view). The fetching code is its own chunk, loaded with the first theme id.
 * A failure isn't cached.
 */
export class ThemeCache {
  /** The themes that have arrived. One that came with the page is put here directly. */
  readonly ready = new Map<string, ThemeResource>();
  private readonly inflight = new Map<string, Promise<ThemeResource | null>>();
  fetcher: (id: string) => Promise<ThemeResource | null> = () => Promise.resolve(null);

  /** The theme if it has arrived. */
  get(id: string): ThemeResource | undefined {
    return this.ready.get(id);
  }

  /** The theme, fetching it unless cached; null when it couldn't be had (`theme_failed` was reported). */
  load(id: string): Promise<ThemeResource | null> {
    const hit = this.ready.get(id);
    if (hit) return Promise.resolve(hit);
    let p = this.inflight.get(id);
    if (!p) {
      p = this.fetcher(id).then(
        (t) => {
          if (t) this.ready.set(id, t);
          return t;
        },
        () => null,
      );
      this.inflight.set(id, p);
      void p.then(() => this.inflight.delete(id));
    }
    return p;
  }
}

/**
 * The channel connection's public face. The implementation (SSE parser,
 * backoff, seq tracking) is a separate chunk loaded with a dynamic `import()`,
 * so apps that don't enable channels don't ship it. Views attached before it
 * loads are handed over when it does.
 */
class LazyChannels implements Channels {
  private impl: import("./stream/channels.js").ChannelManager | null = null;
  private early = new Set<View>();
  private status: ChannelStatus = IDLE_STATUS;
  private listeners = new Set<() => void>();
  readonly ready: Promise<void>;

  constructor(client: ClientRuntime) {
    this.ready = import("./stream/channels.js").then(
      (m) => {
        this.impl = new m.ChannelManager(client, {
          setStatus: (status) => {
            this.status = status;
            client.obs?.channelStatus(status);
            for (const fn of [...this.listeners]) fn();
          },
        });
        for (const view of this.early) this.impl.attach(view);
        this.early.clear();
      },
      (e: unknown) => client.diagnostic({ code: "channel_stream_unsupported", message: `channel code failed to load: ${(e as Error)?.message ?? e}` }),
    );
  }

  getSnapshot = (): ChannelStatus => this.status;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  attach(view: View): void {
    if (this.impl) this.impl.attach(view);
    else this.early.add(view);
  }
  detach(view: View): void {
    if (this.impl) this.impl.detach(view);
    else this.early.delete(view);
  }
  reconnect(): void {
    this.impl?.reconnect();
  }
  close(): void {
    this.impl?.close();
  }
}

/** The catalog a client announces: its own, or one of its parts at the version it contains (catalog-format §4). */
function announcedCatalog(
  catalog: Catalog<any, any, any> | CatalogJson | ClientCatalogJson,
  info: CatalogInfo,
  part: string | undefined,
): { name: string; version: number } {
  if (part === undefined || part === info.name) return { name: info.name, version: info.version };
  const version = partVersion(catalog as { parts?: Record<string, PartTable> }, part, info.version);
  if (version === undefined) throw new Error(`createClient: catalog ${info.name}@${info.version} has no part "${part}"`);
  return { name: part, version };
}

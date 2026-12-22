import { breakpointWidthErrors, infoOf, isCatalog } from "@viewdat/catalog/internal";
import { partVersion, type CatalogInfo, type CatalogJson, type ClientCatalogJson, type PartTable } from "@viewdat/catalog/runtime";
import type { Catalog } from "@viewdat/catalog";
import { realScheduler, type Scheduler } from "./dispatcher.js";
import { View, type ViewHost } from "./view.js";
import { DEFAULT_LIMITS, type Diagnostic, type Limits } from "./store.js";
import { devBuild } from "./env.js";
import { EnvStore } from "./environment.js";
import { defaultAllowedUrls, urlAllowed } from "./url.js";
import { HttpTransport, type Transport } from "./transport.js";
import { DocCache, type CacheEntry } from "./cache.js";
import type { ClientOptions } from "./options.js";
import type { Persister } from "./persist.js";
import { snapshotFits, type Snapshot } from "./snapshot.js";
import type { ClientEvent, ObserveHooks, ViewInspection } from "./observe.js";
import { LazyChannels, type Channels } from "./stream/lazy-channels.js";
import { ThemeCache } from "./theme-cache.js";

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

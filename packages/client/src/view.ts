import type { CacheEntry } from "./cache.js";
import { PROTOCOL_VERSION, isThemeId, type Action, type Document, type Json, type Op } from "@viewdat/protocol";
import type { ThemeResource } from "@viewdat/catalog/runtime";
import type { ClientRuntime } from "./client.js";
import { Dispatcher, type AppActionContext, type BatchSource, type NavigateRequest, type Origin, type Outcome, type RefreshRequest } from "./dispatcher.js";
import { carriedKeys, type RefreshTrigger } from "./refresh.js";
import { ViewStore, type Diagnostic, type DocumentError } from "./store.js";
import type { Snapshot } from "./snapshot.js";
import type { StreamLine } from "./transport.js";
import { isViewPath } from "./url.js";
import { setKey } from "./values.js";

/** What a view needs from the app: navigation and compiled-in app actions. */
export interface ViewHost {
  /** Navigates within the app (a `navigate` action). */
  navigate(req: NavigateRequest): void | Promise<void>;
  /** Goes back (a `back` action). */
  back(): void | Promise<void>;
  /** Opens an external URL. Only URLs the allowlist accepts reach it. */
  openUrl(url: string): void | Promise<void>;
  /** True if the app implements this app action. */
  hasAppAction(name: string): boolean;
  /** Runs an app action with resolved params. */
  runAppAction(name: string, params: Record<string, Json>, ctx: AppActionContext): unknown;
}

/** Why a view load or refresh failed. `kind` classifies it: `http` is any other HTTP error status, `network` a lost connection or timeout. */
export interface ViewError {
  kind: "not_found" | "unauthorized" | "upgrade_required" | "overloaded" | "http" | "network" | "invalid_document";
  status?: number;
  /** The server's error code, or `limit_exceeded` for a document over the payload limit. */
  code?: string;
  message: string;
}

/** What a view shows right now; replaced (never mutated) on every change. */
export interface ViewSnapshot {
  /** `error` only when there is nothing to show: a failed refresh keeps a `ready` view (see `refreshError`). */
  readonly status: "loading" | "ready" | "empty" | "error";
  readonly store: ViewStore | null;
  /** Why the view couldn't load (status `error`). */
  readonly error: ViewError | null;
  /** A refresh is in flight. */
  readonly refreshing: boolean;
  /**
   * The last refresh of a ready view failed. The view and its input are kept (and `stale`
   * is set); `retry()` runs the refresh again. Cleared by the next successful refresh.
   */
  readonly refreshError: ViewError | null;
  /** The view missed a recovery (while hidden, or because the refresh failed) and will refresh when visible. */
  readonly stale: boolean;
  /**
   * The view's server theme (protocol §15): `null` while there is none, it hasn't arrived, or it failed
   * (the app's built-in theme applies). Switches when the theme id changes and the new theme has arrived.
   */
  readonly theme: ViewTheme | null;
  /** Progressive loads: ids of the document's `deferred` placeholders still to come, or that never came when `incomplete` (streaming §1.2). */
  readonly deferred: readonly string[];
  /** The progressive load ended with `deferred` ids left. Cleared by the next document. */
  readonly incomplete: boolean;
}

/** A server theme (protocol §15): its id and the resource fetched for it. */
export interface ViewTheme {
  id: string;
  resource: ThemeResource;
}

/** How long a view whose document names an uncached theme waits for it (protocol §15.3). */
const THEME_WAIT_MS = 2000;

const EMPTY_IDS: readonly string[] = Object.freeze([]);

/** The `ViewError` kind of an HTTP error status. */
const KIND_OF_STATUS: Readonly<Record<number, ViewError["kind"]>> = {
  401: "unauthorized",
  403: "unauthorized",
  404: "not_found",
  426: "upgrade_required",
  429: "overloaded",
  503: "overloaded",
};

const MAX_OVERLOAD_RETRIES = 3;

/**
 * A refresh waiting to run. Requests that meet (a queued refresh, a scheduled `within`) are
 * merged so none loses what it carries over: explicit `keep` lists are united, and a recovery
 * merged with an explicit refresh keeps both the bound keys and the listed ones.
 */
type PendingRefresh = { keep: readonly string[] | null; recovery: string | null };

function pendingOf(req: RefreshRequest): PendingRefresh {
  return req.kind === "explicit" ? { keep: req.keep ?? [], recovery: null } : { keep: null, recovery: req.cause };
}

function mergeRefresh(a: PendingRefresh, b: PendingRefresh): PendingRefresh {
  const keep = a.keep && b.keep ? [...new Set([...a.keep, ...b.keep])] : (a.keep ?? b.keep);
  return { keep, recovery: b.recovery ?? a.recovery };
}

type Fetched =
  | { kind: "document"; document: Document; etag?: string; rest?: AsyncIterable<StreamLine>; controller: AbortController }
  | { kind: "not_modified" }
  | { kind: "error"; error: ViewError }
  | { kind: "aborted" };

let nextViewId = 1;

/**
 * One mounted view: loads its document, owns its store and dispatcher, and
 * performs refreshes (protocol §6.10) with the carry-over rules.
 */
export class View {
  /** Identifies the view in observer events. */
  readonly id = nextViewId++;
  private snapshot: ViewSnapshot = {
    status: "loading",
    store: null,
    error: null,
    refreshing: false,
    refreshError: null,
    stale: false,
    theme: null,
    deferred: EMPTY_IDS,
    incomplete: false,
  };
  private themeOff: (() => void) | null = null;
  /** Keeps `status` at `empty` or `ready` as `root` ops empty and fill the view (protocol §2.1). */
  private statusOff: (() => void) | null = null;
  private listeners = new Set<() => void>();
  private dispatcher: Dispatcher | null = null;
  private visible = true;
  private wasHidden = false;
  private etag: string | undefined;
  private loadedVersion = -1;
  /** When the request for the shown document was sent (`Date.now()`): what a channel published since may be missing from it. */
  private requestedAt = 0;
  /** When the last document request was sent. */
  private sentAt = 0;
  /** The client's scope when the shown document was requested, and when the last request was sent: whose document it is. */
  private owner = "";
  private sentScope = "";
  /** Batches applied while a refresh is in flight: its document may be older than they are. */
  private during: (readonly Op[])[] | null = null;
  /** Recoveries in a row, each within `RECOVERY_STREAK_MS` of the one before. */
  private recoveries = 0;
  private recoveredAt = 0;
  /** The prefetched entry the view opened with; its refreshes update it, for the next open. */
  private cached: CacheEntry | undefined;
  private scheduledRefresh: { timer: unknown; req: PendingRefresh } | null = null;
  /** The load or refresh in flight (its fetch, retries, and overload sleeps). A new load aborts it. */
  private op: AbortController | null = null;
  private queued: PendingRefresh | null = null;
  /** The refresh that failed last (re-run by `retry()` and when the stale view becomes visible). */
  private failedRefresh: PendingRefresh | null = null;
  private disposed = false;
  /** A recovery came for the hidden view while a request was in flight, whose document may predate the cause. */
  private missed = false;
  private subscriptionsListener: (() => void) | null = null;
  /** The progressive stream being read (streaming §1). */
  private stream: AbortController | null = null;
  private deferredOff: (() => void) | null = null;
  /** Offline persistence: the store subscription, whether an entry exists, and the reconnect wait. */
  private persistOff: (() => void) | null = null;
  private offOnline: (() => void) | null = null;

  constructor(
    readonly client: ClientRuntime,
    private path: string,
    private readonly host: ViewHost,
    private readonly onDispose: () => void,
  ) {}

  // ── observing ──

  /** The current `ViewSnapshot`. Stable until the view changes (for `useSyncExternalStore`). */
  getSnapshot = (): ViewSnapshot => this.snapshot;
  /** Calls `fn` when the snapshot changes. Returns the unsubscribe function. */
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  /** Calls `fn` when the view's channel subscriptions may have changed (the streaming layer's one listener). */
  onSubscriptionsChanged(fn: () => void): () => void {
    this.subscriptionsListener = fn;
    return () => {
      if (this.subscriptionsListener === fn) this.subscriptionsListener = null;
    };
  }
  /** The view's server theme (`getSnapshot().theme`); subscribe with `subscribe`. */
  get theme(): ViewTheme | null {
    return this.snapshot.theme;
  }
  get currentPath(): string {
    return this.snapshot.store?.getPath() ?? this.path;
  }

  private set(patch: Partial<ViewSnapshot>) {
    if (this.missed && patch.stale === false) {
      this.missed = false;
      patch = { ...patch, stale: true };
    }
    this.snapshot = { ...this.snapshot, ...patch };
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch (e) {
        this.client.diagnostic({ code: "listener_error", message: `a view listener threw: ${(e as Error)?.message ?? e}`, detail: e }, this.path);
      }
    }
  }

  // ── loading ──

  /**
   * Loads the document from scratch (first mount). Aborts a load or refresh still in flight,
   * so only the latest call installs a document. Discards the current store and its state;
   * use `retry()` or `refresh()` to keep input.
   */
  async load(): Promise<void> {
    if (this.disposed) return;
    this.cancelStream();
    this.op?.abort();
    this.queued = null;
    this.failedRefresh = null;
    this.cancelScheduled();
    this.op = null;
    this.missed = false;
    this.sentScope = this.client.scope();
    // A prefetch still in flight is waited for, not repeated.
    const prefetch = this.client.prefetching(this.path);
    if (prefetch) {
      const wait = new AbortController();
      this.op = wait;
      await prefetch;
      if (this.disposed || wait.signal.aborted) return;
      this.op = null;
    }
    // A prefetched document installs at once, then revalidates (If-None-Match).
    const scope = this.client.scope();
    const hit = (this.cached = this.client.peek(this.path));
    if (hit) {
      const ctl = new AbortController();
      this.op = ctl;
      const gate = hit.document ? this.themeGate(hit.document.theme, ctl.signal) : undefined;
      if (gate) {
        await gate;
        if (this.op === ctl) this.op = null;
        if (this.disposed || ctl.signal.aborted) return;
      } else this.op = null;
      // Revalidated at once, so nothing published before now can be missed.
      this.requestedAt = Date.now();
      this.owner = scope;
      this.install(hit.document ?? emptyDocument(this.path), hit.etag);
      if (this.snapshot.store) void this.performRefresh({ keep: null, recovery: "revalidate" });
      return;
    }
    // `options.offline: "first"`: the saved (or bundled) copy opens at once, online too, then revalidates (protocol §10).
    // Read once: an offline load falls back to the same copy.
    const savedCopy = this.client.persister || this.client.options.seed ? this.savedCopy(scope) : null;
    if (savedCopy) {
      const ctl = new AbortController();
      this.op = ctl;
      const saved = await savedCopy;
      if (this.disposed || ctl.signal.aborted) return;
      const first = saved?.document?.options?.offline === "first" ? saved.document : null;
      const gate = first ? this.themeGate(first.theme, ctl.signal) : undefined;
      if (gate) await gate;
      if (this.op === ctl) this.op = null;
      if (this.disposed || ctl.signal.aborted) return;
      if (first) {
        this.requestedAt = Date.now();
        this.owner = scope;
        this.install(first, saved?.etag);
        if (this.snapshot.store) void this.performRefresh({ keep: null, recovery: "revalidate" });
        return;
      }
    }
    const ctl = new AbortController();
    this.op = ctl;
    this.set({ status: "loading", error: null, refreshing: false, refreshError: null });
    const r = await this.fetchDocument(undefined, ctl);
    if (this.op === ctl) this.op = null;
    if (this.disposed || ctl.signal.aborted || r.kind === "aborted" || r.kind === "not_modified") return;
    if (r.kind === "error") {
      // Offline: a persisted (or bundled) copy of an `options.offline` document stands in, marked stale (protocol §10).
      const copy = r.error.kind === "network" && savedCopy ? await savedCopy : null;
      const p = copy && this.client.persister ? await this.client.persister : null;
      if (this.disposed || ctl.signal.aborted) return;
      if (!copy) return this.fail(r.error);
      // A copy saved unchanged keeps its ETag, so the next load can be answered `304`.
      this.owner = scope;
      this.install(copy.document ?? emptyDocument(this.path), copy.etag);
      if (this.snapshot.store) {
        this.set({ stale: true });
        if (p) this.offOnline = p.online(() => void this.performRefresh({ keep: null, recovery: "online" }));
      }
      return;
    }
    const gate = this.themeGate(r.document.theme, ctl.signal);
    if (gate) {
      await gate;
      if (this.disposed || ctl.signal.aborted) return;
    }
    this.requestedAt = this.sentAt;
    this.owner = this.sentScope;
    this.install(r.document, r.etag, r.rest !== undefined);
    if (r.rest) void this.consumeStream(r.rest, r.controller);
  }

  /**
   * The persisted copy of this view, else its bundled snapshot (`options.seed`). A snapshot's theme goes into the
   * theme cache, so the view opens with it.
   */
  private async savedCopy(scope: string): Promise<Snapshot | null> {
    const p = this.client.persister ? await this.client.persister : null;
    const copy = (p ? await p.load(this.path, scope) : null) ?? this.client.seeded(this.path) ?? null;
    const id = copy?.document?.theme;
    if (copy?.theme && isThemeId(id) && !this.client.themes.get(id)) this.client.themes.ready.set(id, copy.theme);
    return copy;
  }

  /**
   * A view whose document names an uncached theme waits for it, at most 2 s (protocol §15.3). Returns
   * undefined when there is nothing to wait for. Starts the fetch.
   */
  private themeGate(id: string | undefined, signal: AbortSignal): Promise<void> | undefined {
    if (!isThemeId(id) || this.client.themes.get(id)) return undefined;
    const timer = new AbortController();
    const stop = () => timer.abort();
    signal.addEventListener("abort", stop, { once: true });
    return Promise.race([this.client.themes.load(id), this.sleep(THEME_WAIT_MS, timer.signal)]).then(() => {
      signal.removeEventListener("abort", stop);
      timer.abort();
    });
  }

  /**
   * Retries after a failure: re-runs the failed refresh of a ready view, refreshes one whose progressive load ended
   * incomplete (both keep its input), or loads a view that has nothing to show.
   */
  retry = (): Promise<void> => {
    if (this.disposed) return Promise.resolve();
    if (!this.snapshot.store) return this.load();
    return this.performRefresh(this.failedRefresh ?? { keep: null, recovery: "retry" });
  };

  /** Installs a document directly (embedded, prefetched, or SSR-provided) instead of fetching it. */
  setDocument(doc: Document, etag?: string): void {
    // Rendered with the page: at the earliest when the page was requested.
    this.requestedAt = globalThis.performance?.timeOrigin ?? 0;
    this.owner = this.client.scope();
    this.install(doc, etag);
  }

  private makeStore(doc: Document): ViewStore {
    this.client.schemaCheck("document", doc, doc?.path);
    return new ViewStore(doc, {
      limits: this.client.limits,
      hasSlot: this.client.info.hasSlot,
      onDiagnostic: (d) => this.client.diagnostic(d, doc.path),
      env: this.client.env.get,
      breakpoints: this.client.info.breakpoints,
    });
  }

  private install(doc: Document, etag: string | undefined, progressive = false) {
    let store: ViewStore;
    try {
      store = this.makeStore(doc);
    } catch (e) {
      this.fail({ kind: "invalid_document", message: (e as Error).message, ...codeOf(e) });
      return;
    }
    this.mount(store, doc, etag, progressive);
  }

  /** Releases everything a store owned (a refresh made the view empty, or a new store replaces it). */
  private dropStore() {
    this.statusOff?.();
    this.statusOff = null;
    this.cancelStream();
    this.deferredOff?.();
    this.deferredOff = null;
    this.persistOff?.();
    this.persistOff = null;
    this.themeOff?.();
    this.themeOff = null;
    this.dispatcher?.dispose();
    this.dispatcher = null;
    if (this.snapshot.store) this.snapshot.store.onState = null;
  }

  private mount(store: ViewStore, doc: Document, etag: string | undefined, progressive: boolean) {
    if (this.snapshot.store && this.snapshot.store !== store) {
      store.inherit(this.snapshot.store); // what both trees have stays mounted
      this.dropStore();
    }
    this.etag = etag;
    this.loadedVersion = store.getVersion();
    this.dispatcher?.dispose();
    this.dispatcher = new Dispatcher(store, {
      // read per call: `client.transport` is swapped while observed
      transport: { sendEvent: (path, req, o) => this.client.transport.sendEvent(path, req, o) },
      scheduler: this.client.scheduler,
      host: this.dispatchHost(),
      allowsUrl: (u) => this.client.allowsUrl(u),
      onApply: (ops, source, result) => {
        if (result.ok && (source === "channel" || source === "event")) this.during?.push(ops);
        this.client.obs?.ops(this, ops, source, result);
      },
    });
    this.offOnline?.();
    this.offOnline = null;
    // `refreshing: false`: a prefetched document installed by `load()` may have aborted a refresh in flight.
    this.themeOff?.();
    this.themeOff = store.subscribeTheme(() => this.syncTheme(store));
    this.statusOff?.();
    this.statusOff = store.subscribe(() => {
      const status = statusOf(store);
      if (this.snapshot.store === store && this.snapshot.status !== status && this.snapshot.status !== "error") this.set({ status });
    });
    this.set({
      status: statusOf(store),
      store,
      error: null,
      refreshing: false,
      refreshError: null,
      stale: false,
      ...this.themePatch(store),
      ...this.trackPending(doc, store, progressive),
    });
    this.watchPersist(store, doc, etag);
    this.hintPrefetch(store);
    this.client.obs?.view(this, "ready");
    this.subscriptionsListener?.();
  }

  // ── prefetch hints (meta.prefetch) ──

  private hintTimer: unknown = null;
  private hinted: readonly string[] | null = null;

  /**
   * Prefetches the paths the document's `meta.prefetch` names (the views it most likely leads to), a moment after it
   * is shown and one at a time, into the client's prefetch cache. A hidden view waits until it is shown again. Nothing
   * is fetched when the cache is off (`cache.size` 0), or the device asks to save data.
   */
  private hintPrefetch(store: ViewStore) {
    if (this.hintTimer !== null) this.client.scheduler.clearTimeout(this.hintTimer);
    this.hintTimer = null;
    this.hinted = null;
    if (!this.client.caching) return;
    const paths = prefetchHints(store.getMeta().prefetch, store.getPath());
    if (!paths.length || savesData()) return;
    this.hinted = paths;
    if (this.visible) this.scheduleHints();
  }

  private scheduleHints() {
    const paths = this.hinted;
    if (!paths || this.hintTimer !== null) return;
    this.hintTimer = this.client.scheduler.setTimeout(async () => {
      this.hintTimer = null;
      this.hinted = null;
      for (const path of paths) {
        if (this.disposed) return;
        await this.client.prefetch(path);
      }
    }, PREFETCH_HINT_DELAY_MS);
  }

  // ── themes (protocol §15) ──

  /** The theme id of the view: the document's, else the client's default. */
  private themeId(store: ViewStore): string | undefined {
    return store.getTheme() ?? this.client.options.theme;
  }

  /** What `theme` becomes now: the cached theme at once, else the current theme stays while the new one is fetched. */
  private themePatch(store: ViewStore): { theme: ViewTheme | null } | Record<string, never> {
    const id = this.themeId(store);
    if (!isThemeId(id)) return { theme: null };
    const have = this.snapshot.theme;
    if (have?.id === id) return {};
    const resource = this.client.themes.get(id);
    if (resource) return { theme: { id, resource } };
    void this.client.themes.load(id).then((r) => {
      if (this.disposed || this.snapshot.store !== store || this.themeId(store) !== id) return;
      if (r) this.set({ theme: { id, resource: r } });
      else if (this.snapshot.theme) this.set({ theme: null }); // failed: the built-in theme applies
    });
    return {};
  }

  private syncTheme(store: ViewStore) {
    const patch = this.themePatch(store);
    if ("theme" in patch) this.set(patch);
  }

  // ── offline persistence (protocol §10) ──

  /**
   * Persists the view while its document has `options.offline` (see `Persister.watch`). An empty document with nothing
   * else (a `204`) carries no data, so it is persisted with its ETag without the opt-in (protocol §2.1): it can't change
   * until the next load, because it has no tree, state, or channels.
   */
  private watchPersist(store: ViewStore, doc: Document, etag: string | undefined) {
    this.persistOff?.();
    this.persistOff = null;
    const bare = isBareEmpty(doc);
    void this.client.persister?.then((p) => {
      if (!p || this.snapshot.store !== store) return;
      if (bare) return p.saveEmpty(this.path, this.owner, etag);
      // The served ETag goes with the copy only while the store holds exactly what was served (HTTP §3.1).
      const off = p.watch(
        store,
        this.path,
        () => this.owner,
        () => (this.snapshot.store === store && this.pristine(store) ? this.etag : undefined),
      );
      if (!this.disposed) this.persistOff = off;
      else off(); // closed before the chunk loaded: writes what it had
    });
  }

  /** The store holds exactly the served document: no change since it was installed, nothing streaming or deferred. */
  private pristine(store: ViewStore): boolean {
    return store.getVersion() === this.loadedVersion && this.stream === null && !this.snapshot.deferred.length;
  }

  // ── progressive documents (streaming §1) ──

  /** `deferred` from line 1 of a progressive response (only there), limited to ids in the tree. */
  private trackPending(doc: Document, store: ViewStore, progressive: boolean): { deferred: readonly string[]; incomplete: false } {
    this.deferredOff?.();
    this.deferredOff = null;
    const ids = progressive && Array.isArray(doc.deferred) ? doc.deferred.filter((id) => typeof id === "string" && store.has(id)) : [];
    if (!ids.length) return { deferred: EMPTY_IDS, incomplete: false };
    // A deferred id whose node leaves the tree (an event removed it) is dropped.
    this.deferredOff = store.subscribe(() => {
      const left = this.snapshot.deferred.filter((id) => store.has(id));
      if (left.length !== this.snapshot.deferred.length) this.setDeferred(left);
    });
    return { deferred: Object.freeze([...new Set(ids)]), incomplete: false };
  }

  private setDeferred(ids: readonly string[]) {
    if (!ids.length) {
      this.deferredOff?.();
      this.deferredOff = null;
    }
    this.set({ deferred: ids.length ? Object.freeze([...ids]) : EMPTY_IDS });
  }

  /** Applies lines 2+ of a progressive response as they arrive. */
  private async consumeStream(rest: AsyncIterable<StreamLine>, controller: AbortController): Promise<void> {
    this.stream = controller;
    const live = () => this.stream === controller && !controller.signal.aborted && !this.disposed;
    let broken: { message: string; limit: boolean } | null = null;
    try {
      for await (const line of rest) {
        if (!live()) return;
        if (!line.ok) {
          broken = { message: line.message, limit: line.code === "limit_exceeded" };
          break;
        }
        const v = line.value as { ops?: unknown } | null;
        if (typeof v !== "object" || v === null || !Array.isArray(v.ops)) {
          broken = { message: "progressive line is not a batch", limit: false };
          break;
        }
        const ops = v.ops as Op[];
        const ok = await this.applyBatch(ops, "stream");
        if (!live()) return;
        if (ok && this.snapshot.deferred.length) {
          // A deferred id is resolved by an applied `replace` with that id (§1.2).
          const replaced = new Set<string>();
          for (const op of ops) if (op.op === "replace") replaced.add(op.id);
          const left = this.snapshot.deferred.filter((id) => !replaced.has(id));
          if (left.length !== this.snapshot.deferred.length) this.setDeferred(left);
        }
      }
    } catch (e) {
      if (!live()) return;
      broken = { message: (e as Error)?.message ?? String(e), limit: false };
    }
    if (!live()) return;
    this.stream = null;
    if (broken !== null) {
      this.client.diagnostic(
        broken.limit
          ? { code: "limit_exceeded", message: `progressive load: ${broken.message}`, detail: { limit: "payloadBytes" } }
          : { code: "progressive_error", message: `progressive load broke: ${broken.message}` },
        this.currentPath,
      );
    }
    this.finishStream();
  }

  /** The stream ended (cleanly or not): any ids still deferred make the view incomplete. */
  private finishStream() {
    const deferred = this.snapshot.deferred;
    if (!deferred.length) return;
    this.client.diagnostic(
      { code: "progressive_incomplete", message: `progressive load ended with ${deferred.length} deferred: ${deferred.join(", ")}`, detail: { deferred } },
      this.currentPath,
    );
    this.set({ incomplete: true });
    this.client.options.onIncomplete?.({ path: this.currentPath, deferred, retry: this.retry });
  }

  /** Stops reading the progressive stream (a refresh, reload, or dispose replaces it). */
  private cancelStream() {
    const c = this.stream;
    if (!c) return;
    this.stream = null;
    c.abort();
  }

  private fail(error: ViewError) {
    this.client.diagnostic({ code: "view_error", message: `${this.path}: ${error.message}`, detail: error }, this.path);
    this.set({ status: "error", error });
  }

  /** GETs the document, retrying overload responses. Aborting `ctl` ends it (including an overload wait). */
  private async fetchDocument(etag: string | undefined, ctl: AbortController): Promise<Fetched> {
    const progressive = this.client.options.streaming?.progressive === true;
    const signal = ctl.signal;
    for (let attempt = 0; ; attempt++) {
      this.sentAt = Date.now();
      this.sentScope = this.client.scope();
      const res = await this.client.transport.loadDocument(this.currentPath, progressive ? { etag, signal, progressive } : { etag, signal });
      if (this.disposed || signal.aborted) {
        ctl.abort();
        return { kind: "aborted" };
      }
      switch (res.kind) {
        case "document":
          return res.rest
            ? { kind: "document", document: res.document, etag: res.etag, rest: res.rest, controller: ctl }
            : { kind: "document", document: res.document, etag: res.etag, controller: ctl };
        case "not_modified":
          return res;
        case "empty":
          // A `204` is the short form of an empty document with nothing else (protocol §2.1).
          return { kind: "document", document: emptyDocument(this.currentPath), ...(res.etag !== undefined ? { etag: res.etag } : {}), controller: ctl };
        case "network":
          return { kind: "error", error: { kind: "network", message: res.message } };
        case "invalid":
          return { kind: "error", error: { kind: "invalid_document", message: res.message, ...(res.code ? { code: res.code } : {}) } };
        case "error": {
          const { status } = res;
          if ((status === 429 || status === 503) && attempt < MAX_OVERLOAD_RETRIES) {
            const base = res.retryAfterMs ?? 1000 * 2 ** attempt;
            await this.sleep(base * (1 + this.client.random() * 0.5), signal);
            if (this.disposed || signal.aborted) return { kind: "aborted" };
            continue;
          }
          if (status === 401 || status === 403) this.client.options.onUnauthorized?.();
          if (status === 426) this.client.options.onUpgradeRequired?.();
          const kind = KIND_OF_STATUS[status] ?? "http";
          return {
            kind: "error",
            error: { kind, status, ...(res.error?.code ? { code: res.error.code } : {}), message: res.error?.message ?? `HTTP ${status}` },
          };
        }
      }
    }
  }

  /** Waits `ms` on the client's scheduler; resolves early (and clears the timer) when `signal` aborts. */
  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => {
        this.client.scheduler.clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = this.client.scheduler.setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  // ── dispatching ──

  /** Dispatches an action on this view (component events call this). */
  dispatch(action: Action, origin?: Origin): Promise<Outcome> {
    if (!this.dispatcher) return Promise.resolve("cancelled");
    return this.dispatcher.dispatch(action, origin);
  }

  /** Applies a batch from outside (progressive stream, channel). A rejected one is recovered from within `recoverWithin` ms. */
  applyBatch(ops: readonly Op[], source: BatchSource, recoverWithin?: number): Promise<boolean> {
    if (!this.dispatcher) return Promise.resolve(false);
    return this.dispatcher.applyBatch(ops, source, recoverWithin);
  }

  private dispatchHost() {
    const client = this.client;
    return {
      navigate: (r: NavigateRequest) => this.host.navigate(r),
      back: () => this.host.back(),
      openUrl: (u: string) => this.host.openUrl(u),
      refresh: (r: RefreshRequest) => (r.kind === "recovery" ? this.recover(r.cause, r.within) : this.refresh(r)),
      hasAppAction: (n: string) => this.host.hasAppAction(n),
      runAppAction: (n: string, params: Record<string, Json>, ctx: AppActionContext) => {
        if (client.validate && client.catalog) {
          const def = client.catalog.actions[n];
          if (!def) {
            client.diagnostic({ code: "unknown_action", message: `app action "${n}" is not in the catalog` }, this.currentPath);
          } else {
            const r = def.params.safeParse(params);
            if (!r.success) {
              client.diagnostic({ code: "invalid_action_params", message: `${n}: ${r.error.message}`, detail: r.error.issues }, this.currentPath);
            }
          }
        }
        return this.host.runAppAction(n, params, ctx);
      },
      subscriptionsChanged: () => this.subscriptionsListener?.(),
      isOnline: () => client.isOnline(),
      diagnostic: (d: Diagnostic) => client.diagnostic(d, this.currentPath),
      schemaCheckBatch: (ops: readonly Op[]) => client.schemaCheck("batch", { ops }, this.currentPath),
      onUnauthorized: client.options.onUnauthorized,
      onUpgradeRequired: client.options.onUpgradeRequired,
    };
  }

  // ── refresh (§6.10) ──

  /**
   * Requests a refresh. `within` spreads it over a random delay (or runs it as
   * soon as the view becomes visible); a recovery refresh of a hidden view
   * marks it stale instead. An immediate refresh absorbs a scheduled one, and
   * requests that meet are merged (keeping everything each carries over).
   */
  refresh(req: RefreshRequest): void {
    if (this.disposed) return;
    if (req.kind === "recovery") {
      // Observers only: a recovery is routine (every gap, every conflict), not a warning.
      this.client.obs?.diagnostic({ code: "recovery_refresh", message: `recovery refresh (${req.cause})` }, this.currentPath);
      // A hidden view waits until it is shown, unless it has (or is loading) the content of a user who left.
      if (!this.visible && !this.strangers()) {
        this.missed = this.op !== null;
        this.set({ stale: true });
        return;
      }
    }
    let pending = pendingOf(req);
    if (req.within && req.within > 0) {
      if (this.scheduledRefresh) {
        // One scheduled refresh per view; it carries what both requests keep.
        this.scheduledRefresh.req = mergeRefresh(this.scheduledRefresh.req, pending);
        return;
      }
      const timer = this.client.scheduler.setTimeout(() => {
        const scheduled = this.scheduledRefresh;
        this.scheduledRefresh = null;
        if (!scheduled) return;
        // Recoveries refresh only visible views (streaming §2.5); one hidden meanwhile goes stale.
        if (scheduled.req.keep === null && !this.visible) this.set({ stale: true });
        else void this.performRefresh(scheduled.req);
      }, this.client.random() * Math.min(req.within, 300_000));
      this.scheduledRefresh = { timer, req: pending };
      return;
    }
    // An immediate refresh makes a scheduled one pointless; it takes over what that one carries.
    const scheduled = this.cancelScheduled();
    if (scheduled) pending = mergeRefresh(scheduled, pending);
    void this.performRefresh(pending);
  }

  /**
   * A recovery refresh the client starts by itself (an invalid batch, a gap, a conflict). The first is as quick as
   * `within` says; ones that follow soon after are spread ever wider, so a recovery that doesn't help can't become a
   * tight loop (streaming §2.5).
   */
  recover(cause: string, within = 0): void {
    if (this.visible && !this.scheduledRefresh && !this.snapshot.refreshing) {
      const now = Date.now();
      this.recoveries = now - this.recoveredAt < RECOVERY_STREAK_MS ? this.recoveries + 1 : 0;
      this.recoveredAt = now;
    }
    const backoff = this.recoveries ? Math.min(MAX_RECOVERY_BACKOFF_MS, 500 * 2 ** this.recoveries) : 0;
    this.refresh({ kind: "recovery", cause, within: Math.max(within, backoff) });
  }

  /**
   * A batch was published to one of the view's channels at `at` (`Date.now()`) that this view didn't get. Its document
   * may predate the batch, unless it was requested later (streaming §2.2.1).
   */
  missedPublish(channel: string, at: number): void {
    if (at >= (this.snapshot.refreshing ? this.sentAt : this.requestedAt)) this.recover(`channel_missed ${channel}`);
  }

  private cancelScheduled(): PendingRefresh | null {
    const s = this.scheduledRefresh;
    if (!s) return null;
    this.client.scheduler.clearTimeout(s.timer);
    this.scheduledRefresh = null;
    return s.req;
  }

  /**
   * Whether the view shows, or is loading, the document of a user who isn't the one now. An empty identity is nobody:
   * what a visitor typed before signing in stays theirs.
   */
  private strangers(): boolean {
    const user = userOf(this.snapshot.store ? this.owner : this.sentScope);
    return !!user && user !== userOf(this.client.scope());
  }

  /**
   * The signed-in user changed: nothing of the previous one's stays (their document, what they typed, the answers of
   * events they sent), and the view loads from scratch (protocol §6.10).
   */
  private startOver(): Promise<void> {
    this.dropStore();
    this.set({
      status: "loading",
      store: null,
      error: null,
      refreshing: false,
      stale: false,
      refreshError: null,
      theme: null,
      deferred: EMPTY_IDS,
      incomplete: false,
    });
    this.subscriptionsListener?.();
    return this.load();
  }

  private async performRefresh(req: PendingRefresh): Promise<void> {
    const store = this.snapshot.store;
    if (!store) return this.load();
    if (this.strangers()) return this.startOver();
    if (this.snapshot.refreshing) {
      this.queued = this.queued ? mergeRefresh(this.queued, req) : req;
      return;
    }
    // A refresh cancels a progressive load still streaming (streaming §1.2).
    const wasStreaming = this.stream !== null;
    this.cancelStream();
    const ctl = new AbortController();
    this.op = ctl;
    this.missed = false;
    this.set({ refreshing: true });
    // Conditional reload only for an untouched, complete view (HTTP §3.1).
    const pristine = !wasStreaming && this.pristine(store);
    const during: (readonly Op[])[] = [];
    this.during = during;
    const result = await this.fetchDocument(pristine ? this.etag : undefined, ctl);
    if (this.during === during) this.during = null;
    if (this.op === ctl) this.op = null;
    // Aborted: disposed, or a load() replaced this refresh (and reset `refreshing` itself).
    if (this.disposed || result.kind === "aborted") return;
    // The user changed while it was on its way (a retry of it may even have been sent as the new one).
    if (this.strangers()) {
      if (result.kind === "document") result.controller.abort();
      return this.startOver();
    }
    const before = this.owner;
    const moved = this.sentScope !== before;
    if (result.kind === "document") {
      this.owner = this.sentScope; // first: the store tells the persister about the new document at once
      this.client.schemaCheck("document", result.document, result.document?.path);
      let failure: ViewError | null = null;
      try {
        store.reload(result.document, this.carried(req, store, result.document));
      } catch (e) {
        failure = { kind: "invalid_document", message: (e as Error).message, ...codeOf(e) };
      }
      if (failure) {
        this.owner = before;
        result.controller.abort();
        this.refreshFailed(req, failure);
        if (wasStreaming) this.finishStream();
      } else {
        this.etag = result.etag;
        // The entry is keyed by scope (locale, user): another scope's document isn't its.
        if (moved) this.cached = undefined;
        if (this.cached) {
          if (result.rest || this.currentPath !== this.path) this.cached.outdated = true;
          else Object.assign(this.cached, { document: isBareEmpty(result.document) ? null : result.document, etag: result.etag });
        }
        this.requestedAt = this.sentAt;
        this.loadedVersion = store.getVersion();
        // Nodes without ids can't be recognized in the new document, so only a newer document settles them.
        if (!during.map((ops) => reapply(store, ops)).every(Boolean)) this.recover("inserts_without_ids", 3000);
        this.failedRefresh = null;
        this.offOnline?.();
        this.offOnline = null;
        // A watch already running follows the store while the document is the same user's; an empty view with nothing
        // else is saved again with its new ETag.
        if (moved || isBareEmpty(result.document) || !this.persistOff) this.watchPersist(store, result.document, result.etag);
        this.set({
          status: statusOf(store),
          error: null,
          refreshError: null,
          stale: false,
          ...this.themePatch(store),
          ...this.trackPending(result.document, store, result.rest !== undefined),
        });
        this.client.obs?.view(this, "refresh");
        this.subscriptionsListener?.();
        if (result.rest) void this.consumeStream(result.rest, result.controller);
      }
    } else if (result.kind === "not_modified") {
      this.requestedAt = this.sentAt;
      // The server answered this scope with the document shown (sent only for an unchanged store), so it is this scope's.
      this.owner = this.sentScope;
      if (moved) this.watchPersist(store, store.toDocument(), this.etag);
      this.failedRefresh = null;
      this.set({ stale: false, refreshError: null });
    } else if (result.kind === "error") {
      this.refreshFailed(req, result.error);
      if (wasStreaming) this.finishStream();
    }
    this.set({ refreshing: false });
    const next = this.queued;
    this.queued = null;
    if (next) void this.performRefresh(next);
  }

  /** State keys a refresh carries over (§6.10): `keep`, plus the bound keys for a recovery, with their current values. */
  private carried(req: PendingRefresh, store: ViewStore, next: Document): Record<string, Json> {
    const triggers: RefreshTrigger[] = [];
    if (req.keep !== null) triggers.push({ kind: "explicit", keep: req.keep });
    if (req.recovery !== null) triggers.push({ kind: "recovery" });
    const out: Record<string, Json> = {};
    for (const t of triggers) {
      for (const k of carriedKeys(t, store.getRoot(), next.root, this.client.info.bindable)) {
        const v = store.getState(k);
        if (v !== undefined) setKey(out, k, v);
      }
    }
    return out;
  }

  /**
   * A refresh of a ready view failed (protocol §6.10 is recovery, not replacement): the
   * view and its input stay, `refreshError` says why, and `stale` makes the next
   * visibility change (or `retry()`) run the same refresh again.
   */
  private refreshFailed(req: PendingRefresh, error: ViewError) {
    this.failedRefresh = this.failedRefresh ? mergeRefresh(this.failedRefresh, req) : req;
    this.client.diagnostic({ code: "refresh_failed", message: `${this.currentPath}: refresh failed: ${error.message}`, detail: error }, this.currentPath);
    this.set({ refreshError: error, stale: true });
  }

  /**
   * Tells the view whether it is visible (navigation focus, app foreground).
   * Runs pending `within` refreshes, stale recoveries, and `refreshOnFocus`.
   */
  setVisible(visible: boolean): void {
    if (visible === this.visible) return;
    this.visible = visible;
    if (!visible) {
      this.wasHidden = true;
      // Hints not yet sent wait until the view is shown again (`hinted` is kept).
      if (this.hintTimer !== null) {
        this.client.scheduler.clearTimeout(this.hintTimer);
        this.hintTimer = null;
      }
      return;
    }
    this.scheduleHints();
    const scheduled = this.cancelScheduled();
    if (scheduled) {
      void this.performRefresh(scheduled);
      return;
    }
    if (this.snapshot.stale) {
      void this.performRefresh(this.failedRefresh ?? { keep: null, recovery: "stale" });
      return;
    }
    if (this.wasHidden && this.snapshot.store?.getOptions()?.refreshOnFocus) {
      void this.performRefresh({ keep: null, recovery: "refreshOnFocus" });
    }
  }

  /** Unmounts the view: aborts its requests and stream, cancels its timers and drops its listeners. Safe to call twice. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.op?.abort();
    this.op = null;
    this.cancelStream();
    this.deferredOff?.();
    this.persistOff?.();
    this.themeOff?.();
    this.statusOff?.();
    this.offOnline?.();
    this.cancelScheduled();
    if (this.hintTimer !== null) this.client.scheduler.clearTimeout(this.hintTimer);
    this.dispatcher?.dispose();
    this.client.obs?.view(this, "close");
    if (this.snapshot.store) this.snapshot.store.onState = null;
    this.listeners.clear();
    this.onDispose();
  }
}

/** The identity in a `ClientRuntime.scope`. */
const userOf = (scope: string): string | undefined => scope.split(":")[1];

/** How long after a view is shown its prefetch hints wait, so its own images and requests go first. */
const PREFETCH_HINT_DELAY_MS = 1000;
/** The most paths one document's `meta.prefetch` prefetches. */
const MAX_PREFETCH_HINTS = 8;

/** The view paths in a `meta.prefetch` value, without `self`, duplicates, and anything that isn't a view path. */
function prefetchHints(value: unknown, self: string): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const p of value) {
    if (!isViewPath(p) || p === self || out.includes(p)) continue;
    out.push(p);
    if (out.length === MAX_PREFETCH_HINTS) break;
  }
  return out;
}

/** Whether the device asks apps to use less data (`navigator.connection.saveData`, where the platform has it). */
const savesData = (): boolean => (globalThis as { navigator?: { connection?: { saveData?: boolean } } }).navigator?.connection?.saveData === true;

const RECOVERY_STREAK_MS = 10_000;
const MAX_RECOVERY_BACKOFF_MS = 8000;

/** Ops not applied again after a refresh: state is left as the refresh carried it, and effects ran already. */
const ONCE: ReadonlySet<string> = new Set(["setState", "run"]);

/**
 * Applies a batch again on a refreshed document that may or may not include it. Each op stands alone: one the document
 * already reflects (an inserted node that is there, a removed one that isn't) is skipped. Returns false when it left out
 * an insert of nodes without ids, which would appear twice if the document has them.
 */
function reapply(store: ViewStore, ops: readonly Op[]): boolean {
  let complete = true;
  for (const op of ops) {
    if (ONCE.has(op.op)) continue;
    if (op.op === "insert" && op.nodes.some((n) => n.id === undefined)) complete = false;
    else store.apply([op], { tolerant: true });
  }
  return complete;
}

/** The document a `204` stands for: empty, with nothing else (protocol §2.1). */
function emptyDocument(path: string): Document {
  return { viewdat: PROTOCOL_VERSION, path, root: null };
}

/** An empty document with nothing else: what a `204` stands for, persisted without the `options.offline` opt-in. */
function isBareEmpty(doc: Document): boolean {
  const empty = (o: object | undefined) => !o || Object.keys(o).length === 0;
  return (
    doc.root === null &&
    empty(doc.state) &&
    !doc.channels?.length &&
    empty(doc.meta) &&
    doc.theme === undefined &&
    !doc.options?.offline &&
    !doc.options?.refreshOnFocus
  );
}

function statusOf(store: ViewStore): "empty" | "ready" {
  return store.isEmpty() ? "empty" : "ready";
}

function codeOf(e: unknown): { code?: string } {
  const code = (e as DocumentError | undefined)?.code;
  return typeof code === "string" ? { code } : {};
}

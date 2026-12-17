import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { isThemeId, type Action, type Document, type EventRequest, type Json, type Op } from "@viewdat/protocol";
import type { ChannelStatus, Diagnostic, EventResult, Origin, View, ViewError, ViewSnapshot } from "@viewdat/client";
import { Dispatcher, ViewStore, type ClientRuntime, type DispatchHost, type StoreOptions } from "@viewdat/client/internal";
import type { Env } from "@viewdat/client";
import {
  PresentedContext,
  RegionContext,
  RouteScreenContext,
  ThemeContext,
  ViewContext,
  ViewSettingsContext,
  useClientFor,
  useViewdatContext,
  type ViewContextValue,
} from "./context.js";
import { actionHref } from "./href.js";
import { ViewdatRoot, adoptInstances, carryInstances } from "./renderer.js";
import type { ViewdatPlatform } from "./platform.js";
import { devBuild, type Runtime } from "./runtime.js";
import { hydrationDifferences, renderedWith, renderedWithOf } from "./hydration.js";
import type { ViewdatRegistry } from "./types.js";
import { useColorScheme, type MergedTheme } from "./theme.js";
import type { ThemeResource } from "@viewdat/catalog/runtime";

/** The props a view takes for a theme the app holds (editors, previews, tests). */
export interface LocalThemeProps {
  /**
   * A theme resource the app holds (the same shape the server serves), used instead of the view's server
   * theme: for editors, previews, and tests. It goes through the same merge as a server theme, so the
   * provider theme's `serverOverridable` and the client's `allowUrls` apply: a preview shows exactly what
   * the server could do.
   */
  theme?: ThemeResource;
  /** Called with what `theme` set that the app doesn't allow (`tokens.tone.danger`, `fonts`, ...), so an editor can show it. */
  onThemeIgnored?: (ignored: readonly string[]) => void;
}

/** Handles the `server` events of an embedded document; returned ops are applied like a server's batch. */
// biome-ignore lint/suspicious/noConfusingVoidType: handlers may return nothing (`void`/`Promise<void>`); `undefined` would reject them.
export type ViewEventHandler = (request: EventRequest) => void | readonly Op[] | Promise<void | readonly Op[]>;

/**
 * A store for a document the app holds (no server). Created once from the first document, like
 * `useState`; `apply` ops to change it. `sourceMode` (protocol §9) keeps section references as
 * opaque leaves; both are for `@viewdat/react/editor`.
 */
export function useDocumentStore(doc: Document, options: { sourceMode?: boolean } = {}): ViewStore {
  const { rt, registry } = useViewdatContext();
  const [store] = useState(() => {
    let created: ViewStore | null = null;
    const opts: StoreOptions = {
      hasSlot: registry.info.hasSlot,
      limits: rt.client?.options.limits,
      env: () => rt.env.get(),
      breakpoints: registry.info.breakpoints,
      // The current path (a reload may change it), not the first document's.
      onDiagnostic: (d) => rt.diagnostic(d, created ? created.getPath() : doc.path),
    };
    created = new ViewStore(doc, options.sourceMode ? { ...opts, sourceMode: true } : opts);
    return created;
  });
  return store;
}

export interface LocalViewProps extends LocalThemeProps {
  path?: undefined;
  /** The document to render. Passing a new document object reloads the view's store with it. */
  document: Document;
  /** Server events go here; without it they fail (running `onError`) with a `no_event_handler` diagnostic. */
  onEvent?: ViewEventHandler;
}

function LocalView({ document, onEvent, theme, onThemeIgnored }: LocalViewProps): ReactNode {
  const store = useDocumentStore(document);
  const loaded = useRef(document);
  // Before paint, so the old document is never shown for a frame.
  useLayoutEffect(() => {
    if (document !== loaded.current) {
      loaded.current = document;
      store.reload(document);
    }
  }, [document, store]);
  return <StoreView store={store} onEvent={onEvent} theme={theme} onThemeIgnored={onThemeIgnored} />;
}

export interface RemoteViewProps extends LocalThemeProps {
  document?: undefined;
  onEvent?: undefined;
  /** Server path of the view, e.g. "/cart". */
  path: string;
  /** Shown before the document arrives. Default: the provider's `viewDefaults.loading`, else nothing. */
  loading?: ReactNode;
  /** Shown when loading failed; `retry` reloads. Default: the provider's `viewDefaults.error`, else nothing. */
  error?: (err: ViewError, retry: () => void) => ReactNode;
  /**
   * Whether this view is visible; drives `view.setVisible` (refreshOnFocus, deferred refreshes). It is
   * combined with the navigation adapter's `useScreenVisible` (route focus, app foreground). Default: a
   * route's view is visible; any other `<ViewdatView>` is visible while it intersects the viewport.
   */
  visible?: boolean;
  /**
   * A document the app already has (server-rendered, see `@viewdat/react-dom/server`): the
   * view installs it instead of fetching it, so hydration renders the server's markup
   * and no request is made. Used for the first `path`, and for a later `path` when a new `initialDocument` with that path arrives (e.g. after a Next.js navigation); other paths load normally.
   */
  initialDocument?: Document;
  /** The `ETag` the server sent with `initialDocument`, so the first refresh can be conditional. */
  initialEtag?: string;
  /**
   * The theme resource `initialDocument` was server-rendered with (the theme it names, else the client's default
   * one), so hydration starts from the same values and doesn't fetch it.
   */
  initialTheme?: ThemeResource;
}

/**
 * A view's props: a server view (`path`, loaded and kept live by the client) or a document the app already
 * holds (`document`: cached or bundled, with `onEvent` for its server events).
 */
export type ViewdatViewProps = RemoteViewProps | LocalViewProps;

/**
 * Renders a view: loads a server view by `path`, or renders a `document` the app already holds. A view sizes to
 * its content and never scrolls itself: the route's `ViewdatRouteScreen` fills the screen and scrolls. A view that
 * is not a route's (a region) sits in the platform's region frame, which reports whether it intersects the viewport.
 */
export function ViewdatView(props: ViewdatViewProps): ReactNode {
  const { rt } = useViewdatContext();
  const route = useContext(RouteScreenContext);
  const parent = useContext(ViewContext);
  const presented = useContext(PresentedContext);
  const view = props.document === undefined ? <RemoteView {...props} /> : <LocalView {...props} />;
  const Region = rt.platform?.Region;
  return Region && !presented && !(route && !parent) ? <RegionFrame Region={Region}>{view}</RegionFrame> : view;
}

function RegionFrame({ Region, children }: { Region: NonNullable<ViewdatPlatform["Region"]>; children: ReactNode }): ReactNode {
  const [inViewport, setInViewport] = useState(true);
  return (
    <Region onViewport={setInViewport}>
      <RegionContext value={inViewport}>{children}</RegionContext>
    </Region>
  );
}

const NO_IDS: readonly string[] = Object.freeze([]);
const LOADING: ViewSnapshot = Object.freeze({
  status: "loading",
  store: null,
  error: null,
  refreshing: false,
  stale: false,
  refreshError: null,
  deferred: NO_IDS,
  incomplete: false,
  theme: null,
});
const noopSubscribe = () => () => {};
const alwaysVisible = () => true;
const NO_ENV: Env = Object.freeze({});

/**
 * Loads and renders a server view. The view is opened on mount and
 * disposed on unmount or when `path` changes.
 */
function RemoteView({
  path,
  loading: ownLoading,
  error: ownError,
  visible,
  initialDocument,
  initialEtag,
  initialTheme,
  theme,
  onThemeIgnored,
}: RemoteViewProps): ReactNode {
  const { rt, registry } = useViewdatContext();
  const { navigation, viewDefaults } = useContext(ViewSettingsContext);
  const routeScreen = useContext(RouteScreenContext);
  const loading = ownLoading !== undefined ? ownLoading : (viewDefaults?.loading ?? null);
  const error = ownError ?? viewDefaults?.error;
  const client = useClientFor("ViewdatView");

  // An initial document is rendered from a detached store (nothing registers with the client
  // while rendering, so SSR and discarded renders leak nothing; the markup is the same as
  // `<ViewdatView document>`). The effect opens the real view and installs the document into it,
  // keeping the root's key so hydrated DOM isn't rebuilt. It is used for the first `path`, and
  // for a later path whose own (new) `initialDocument` arrives, e.g. from a server component.
  const first = useRef({ path, settled: false, spent: initialDocument === undefined, doc: initialDocument });
  const [pre] = useState<ViewStore | null>(() => (first.current.spent ? null : detached(initialDocument!, registry.info, client.limits, rt.initialEnv)));
  const [view, setView] = useState<View | null>(null);

  // An initial document is installed once: a view that reopens (a new client, a hidden `<Activity>` shown again)
  // loads, since the document may be another user's or out of date by then. StrictMode's second run of the effect
  // comes before the microtask that settles the first, so it installs the document again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above.
  useEffect(() => {
    const f = first.current;
    const newPath = path !== f.path;
    f.path = path;
    if (newPath) f.spent = true;
    const fromPre = !f.spent;
    let doc: Document | undefined;
    if (initialDocument && (fromPre || (newPath && initialDocument !== f.doc && initialDocument.path === path))) {
      doc = f.doc = initialDocument;
    }
    queueMicrotask(() => {
      f.settled = true;
    });
    const s = client.openView(path, rt.host);
    if (doc) {
      const id = doc.theme ?? client.options.theme;
      if (initialTheme && isThemeId(id)) {
        client.themes.ready.set(id, initialTheme);
        void client.persister?.then((p) => p?.saveTheme(id, initialTheme));
      }
      s.setDocument(doc, initialEtag);
      if (devBuild && fromPre) checkHydration(rt, client, registry, doc, routeScreen !== null, initialTheme);
      const installed = s.getSnapshot().store;
      if (fromPre && pre && installed) {
        storeKeys.set(installed, storeKey(pre));
        adoptInstances(pre, installed);
        carryState(pre, installed);
      }
    } else void s.load();
    setView(s);
    return () => {
      s.dispose();
      if (f.settled) f.spent = true;
      setView((cur) => (cur === s ? null : cur));
    };
  }, [client, path, rt]);

  const snap = useSyncExternalStore(view ? view.subscribe : noopSubscribe, view ? view.getSnapshot : () => LOADING, view ? view.getSnapshot : () => LOADING);

  // Rules of hooks: the adapter is fixed for the provider's lifetime, and a
  // view is either in the presentation layer or in a route for its lifetime.
  // Presented views are outside the route tree, so route focus doesn't apply.
  const presented = useContext(PresentedContext);
  const useAdapterVisible = (!presented && navigation?.useScreenVisible) || alwaysVisible;
  const adapterVisible = useAdapterVisible();
  const region = useContext(RegionContext);
  const isVisible = (visible ?? region ?? true) && adapterVisible;
  useEffect(() => {
    view?.setVisible(isVisible);
  }, [view, isVisible]);

  const store = snap.store ?? (!view && !first.current.spent ? pre : null);
  // A refresh (or a revalidated copy) replaces the view's store: keep the tree mounted where the new document agrees
  // with the old one, so scroll positions and local state survive (protocol §6.10).
  const shown = useRef<{ view: View | null; store: ViewStore | null }>({ view: null, store: null });
  const last = shown.current;
  if (store && view && last.view === view && last.store && last.store !== store && !storeKeys.has(store)) {
    storeKeys.set(store, storeKey(last.store));
    carryInstances(last.store, store);
  }
  shown.current = { view, store };
  const ctx = useMemo<ViewContextValue | null>(
    () => (store ? { store, view, dispatch: (action: Action, origin?: Origin) => (view ? view.dispatch(action, origin) : Promise.resolve("dropped")) } : null),
    [view, store],
  );

  // The view's theme (protocol §15): the built-in theme overlaid by what the app lets the server theme change.
  const themeId = initialDocument?.theme ?? client.options.theme;
  const initial = useMemo(() => (initialTheme && isThemeId(themeId) ? { id: themeId, resource: initialTheme } : null), [initialTheme, themeId]);
  const merged = useViewTheme(view ? snap.theme : initial, theme, onThemeIgnored);

  if (!view && !ctx) return loading;
  if (view && snap.status === "error" && snap.error) return error ? error(snap.error, () => void view.retry()) : null;
  if (!ctx) return loading;
  return (
    <ThemeContext value={merged}>
      <ViewBody ctx={ctx} />
    </ThemeContext>
  );
}

/**
 * What every view renders, whether it was loaded or built from a document: server rendering uses the second and the
 * browser hydrates with the first, and `useId` only agrees when both render the same tree.
 */
function ViewBody({ ctx }: { ctx: ViewContextValue }): ReactNode {
  // The route's own additions (the document title) belong to the route's view, not to a view nested in it.
  const route = useContext(RouteScreenContext);
  const parent = useContext(ViewContext);
  const presented = useContext(PresentedContext);
  const { rt } = useViewdatContext();
  const fonts = useContext(ThemeContext)?.fonts;
  const Inside = !presented && !parent ? route?.Inside : undefined;
  return (
    <ViewContext value={ctx}>
      {fonts && rt.platform?.serverFonts?.(fonts)}
      {Inside && <Inside />}
      <ViewdatRoot key={storeKey(ctx.store)} />
    </ViewContext>
  );
}

/**
 * A view's merged theme: the provider's built-in theme overlaid by the server theme, or by the app's own
 * `local` resource in its place. Reports and loads fonts as an effect. Null without a provider theme.
 */
function useViewTheme(
  server: { id: string; resource: ThemeResource } | null,
  local: ThemeResource | undefined,
  onIgnored: ((ignored: readonly string[]) => void) | undefined,
): MergedTheme | null {
  const { rt, themes } = useViewdatContext();
  const resource = local ?? server?.resource ?? null;
  const scheme = useColorScheme(themes !== null && (resource !== null || themes.hasDark));
  const merged = themes ? themes.merged(resource, scheme) : null;
  const onIgnoredRef = useRef(onIgnored);
  useLayoutEffect(() => {
    onIgnoredRef.current = onIgnored;
  });
  useEffect(() => {
    if (!themes || !resource || !merged) return;
    // A local theme has no id: its rejections go to `onThemeIgnored`, not to once-per-id diagnostics.
    const id = local ? "(local)" : server!.id;
    // Blocked font URLs are diagnostics either way.
    if (local) onIgnoredRef.current?.(merged.ignored);
    themes.report(rt, id, resource, local ? { ...merged, ignored: [] } : merged);
    const fonts = merged.fonts;
    if (!fonts) return;
    const loadFonts = rt.platform?.loadFonts;
    if (!loadFonts) return reportFontsUnsupported(rt, id, (d) => rt.diagnostic(d));
    loadFonts(fonts, (d) => (d.code === "font_unsupported" ? reportFontsUnsupported(rt, id, (x) => rt.diagnostic(x), d) : rt.diagnostic(d)));
  }, [themes, resource, local, server, merged, rt]);
  return merged;
}

/** `font_unsupported` is reported once per theme id. */
function reportFontsUnsupported(rt: Runtime, id: string, report: (d: Diagnostic) => void, d?: Diagnostic): void {
  const key = `font_unsupported:${id}`;
  if (rt.reportedThemes.has(key)) return;
  rt.reportedThemes.add(key);
  report(d ?? { code: "font_unsupported", message: `theme ${JSON.stringify(id)}: this platform can't load theme fonts`, detail: { id } });
}

/** A store for a document to render before its view opens; null when the document is unusable (the view reports it). */
function detached(
  doc: Document,
  info: { hasSlot: (type: string, slot: string) => boolean; breakpoints: readonly string[] },
  limits: ClientRuntime["limits"],
  initialEnv: Env | undefined,
): ViewStore | null {
  const env = () => initialEnv ?? NO_ENV;
  try {
    return new ViewStore(doc, { limits, hasSlot: info.hasSlot, env, breakpoints: info.breakpoints });
  } catch {
    return null;
  }
}

const storeKeys = new WeakMap<ViewStore, number>();
let nextStoreKey = 1;
function storeKey(store: ViewStore): number {
  let k = storeKeys.get(store);
  if (k === undefined) storeKeys.set(store, (k = nextStoreKey++));
  return k;
}

/** The `View` of the nearest `<ViewdatView>` (null for a view rendered from a `document`). */
function useView(): View | null {
  return useContext(ViewContext)?.view ?? null;
}

/**
 * The function that dispatches an action on the nearest `<ViewdatView>`, the one node events use: for a server
 * view and for a view rendered from a `document` alike. Null outside a view. A server view that hasn't opened yet drops it.
 */
export function useViewDispatch(): ViewContextValue["dispatch"] | null {
  return useContext(ViewContext)?.dispatch ?? null;
}

/** Reports a diagnostic from a component, on the nearest provider, with the path of the view it is in. */
export function useDiagnostic(): (d: Diagnostic) => void {
  const { rt } = useViewdatContext();
  const store = useContext(ViewContext)?.store;
  return useCallback((d) => rt.diagnostic(d, store?.getPath()), [rt, store]);
}

/** `actionHref` for the nearest provider: the URL an action goes to, if it goes to one. */
export function useActionHref(): (action: Parameters<typeof actionHref>[0]) => string | undefined {
  const { rt } = useViewdatContext();
  return useCallback((action) => actionHref(action, rt), [rt]);
}

/** A value derived from the nearest view's store, re-read on every commit. `select` must return a primitive (or a stable object). */
export function useViewSelector<T>(select: (store: ViewStore) => T): T {
  const store = useContext(ViewContext)?.store;
  if (!store) throw new Error("viewdat: useViewSelector must be used inside <ViewdatView>");
  const subscribe = useCallback((cb: () => void) => store.subscribe(cb), [store]);
  const read = () => select(store);
  return useSyncExternalStore(subscribe, read, read);
}

/** What `useViewStatus` returns: the nearest view's load and refresh status. */
export interface ViewStatus {
  status: ViewSnapshot["status"];
  error: ViewError | null;
  refreshing: boolean;
  /** Rendered from a stale copy (missed a recovery while hidden, a failed refresh, or offline persistence). */
  stale: boolean;
  /** Why the last refresh failed (the view stays ready and `stale`); `retry` re-runs it. Null otherwise. */
  refreshError: ViewError | null;
  /** Progressive loads: placeholder ids still to come (or, when `incomplete`, that never came). */
  deferred: readonly string[];
  /** The progressive load ended with placeholders still deferred. */
  incomplete: boolean;
}

const READY: ViewStatus = Object.freeze({
  status: "ready",
  error: null,
  refreshing: false,
  stale: false,
  refreshError: null,
  deferred: NO_IDS,
  incomplete: false,
});

/**
 * Status of the nearest view, for banners and pull-to-refresh indicators.
 * For a view rendered from a `document` it is always "ready".
 */
export function useViewStatus(): ViewStatus {
  const view = useView();
  const snap = useSyncExternalStore(view ? view.subscribe : noopSubscribe, view ? view.getSnapshot : () => null, view ? view.getSnapshot : () => null);
  return useMemo(
    () =>
      snap
        ? {
            status: snap.status,
            error: snap.error,
            refreshing: snap.refreshing,
            stale: snap.stale,
            refreshError: snap.refreshError,
            deferred: snap.deferred,
            incomplete: snap.incomplete,
          }
        : READY,
    [snap],
  );
}

/** What `useDeferred` returns for one node. */
export interface DeferredStatus {
  /** This node is a placeholder of a progressive load whose content hasn't arrived (streaming §1.2). */
  deferred: boolean;
  /** The load ended without it: show an inline error and offer `retry`. */
  failed: boolean;
  /** Refreshes the view (keeping bound input). A no-op outside a `<ViewdatView>`. */
  retry: () => void;
}

const noop = () => {};
const NOT_DEFERRED: DeferredStatus = Object.freeze({ deferred: false, failed: false, retry: noop });

/**
 * For placeholder components (`Skeleton`, `Spinner`): whether the node is still
 * deferred in a progressive load, or failed to arrive. Pass the component's
 * `node` prop (or its id). Re-renders only when this node's status changes.
 *
 * ```tsx
 * Skeleton: ({ node }) => {
 *   const { failed, retry } = useDeferred(node);
 *   return failed ? <InlineError onRetry={retry} /> : <Shimmer />;
 * }
 * ```
 */
export function useDeferred(node: { id?: string | undefined } | string | undefined): DeferredStatus {
  const view = useView();
  const id = typeof node === "string" ? node : node?.id;
  // 0: not deferred, 1: deferred, 2: failed. A number, so other ids' changes don't re-render.
  const read = () => {
    if (!view || id === undefined) return 0;
    const s = view.getSnapshot();
    return s.deferred.includes(id) ? (s.incomplete ? 2 : 1) : 0;
  };
  const code = useSyncExternalStore(view ? view.subscribe : noopSubscribe, read, read);
  return useMemo(() => (code === 0 && !view ? NOT_DEFERRED : { deferred: code !== 0, failed: code === 2, retry: view ? view.retry : noop }), [code, view]);
}

const CHANNELS_OFF: ChannelStatus = Object.freeze({ state: "off", channels: NO_IDS });

/** The client's live-channel connection status (streaming §2), for connection banners and devtools. */
export function useChannelStatus(): ChannelStatus {
  const channels = useViewdatContext().client?.channels ?? null;
  return useSyncExternalStore(
    channels ? channels.subscribe : noopSubscribe,
    channels ? channels.getSnapshot : () => CHANNELS_OFF,
    channels ? channels.getSnapshot : () => CHANNELS_OFF,
  );
}

/** Renders a store the caller holds and applies ops to (`@viewdat/react/editor`). */
export function StoreView({
  store,
  onEvent,
  theme,
  onThemeIgnored,
}: {
  store: ViewStore;
  onEvent?: ViewEventHandler | undefined;
  theme?: ThemeResource | undefined;
  onThemeIgnored?: LocalThemeProps["onThemeIgnored"] | undefined;
}): ReactNode {
  const { rt } = useViewdatContext();
  const merged = useViewTheme(null, theme, onThemeIgnored);
  const onEventRef = useRef(onEvent);
  useLayoutEffect(() => {
    onEventRef.current = onEvent;
  });

  // Created lazily on first dispatch and disposed on unmount (StrictMode-safe: a
  // disposed dispatcher is replaced on the next dispatch).
  const current = useRef<{ store: ViewStore; dispatcher: Dispatcher; disposed: boolean } | null>(null);
  useEffect(
    () => () => {
      const c = current.current;
      if (c && c.store === store) {
        c.dispatcher.dispose();
        c.disposed = true;
      }
    },
    [store],
  );

  const ctx = useMemo<ViewContextValue>(() => {
    const get = () => {
      let c = current.current;
      if (!c || c.store !== store || c.disposed) {
        c = { store, dispatcher: createViewDispatcher(store, rt, () => onEventRef.current), disposed: false };
        current.current = c;
      }
      return c.dispatcher;
    };
    return { store, view: null, dispatch: (action, origin) => get().dispatch(action, origin) };
  }, [store, rt]);
  return (
    <ThemeContext value={merged}>
      <ViewBody ctx={ctx} />
    </ThemeContext>
  );
}

function createViewDispatcher(store: ViewStore, rt: Runtime, onEvent: () => ViewEventHandler | undefined): Dispatcher {
  const host: DispatchHost = {
    navigate: (r) => rt.host.navigate(r),
    back: () => rt.host.back(),
    openUrl: (u) => rt.host.openUrl(u),
    refresh: () => rt.diagnostic({ code: "refresh_unsupported", message: "refresh: an embedded document has no server to reload from" }, store.getPath()),
    hasAppAction: (n) => rt.host.hasAppAction(n),
    runAppAction: (n, p, ctx) => rt.host.runAppAction(n, p, ctx),
    isOnline: () => true,
    diagnostic: (d) => rt.diagnostic(d, store.getPath()),
  };
  return new Dispatcher(store, {
    host,
    scheduler: rt.client?.scheduler,
    allowsUrl: (u) => rt.allowsUrl(u),
    transport: {
      async sendEvent(_path, body): Promise<EventResult> {
        const handler = onEvent();
        if (!handler) {
          rt.diagnostic({ code: "no_event_handler", message: `server event "${body.event}" in an embedded document without onEvent` }, store.getPath());
          return { ok: false, status: 0, error: { code: "network", message: "no onEvent handler" } };
        }
        const ops = await handler(body);
        return { ok: true, ops: ops ? [...ops] : [] };
      },
    },
  });
}

/**
 * Development builds: when a server-rendered document hydrates, compares the setup the server rendered it with (if the
 * page said, through `documentScript(doc, { render })`) with this client's, and reports each setting that differs.
 */
function checkHydration(
  rt: Runtime,
  client: ClientRuntime,
  registry: ViewdatRegistry<any>,
  doc: Document,
  route: boolean,
  initialTheme: ThemeResource | undefined,
): void {
  const server = renderedWithOf(doc);
  if (!server) return;
  const here = renderedWith({
    as: route ? "route" : "region",
    registry,
    initialEnv: rt.initialEnv,
    breakpoints: client.options.breakpoints ?? rt.setup.breakpoints,
    theme: rt.setup.theme,
    initialTheme,
    allowUrls: client.options.allowUrls,
  });
  const differences = hydrationDifferences(server, here);
  if (differences.length === 0) return;
  rt.diagnostic(
    {
      code: "hydration_mismatch",
      message: `${doc.path} was server-rendered with another setup, so its markup may not match: ${differences.join("; ")}`,
      detail: { server, client: here },
    },
    doc.path,
  );
}

/**
 * State written to the pre-hydration store before the view opened (input typed before hydration, which
 * `useHydratedInput` writes on the first commit) carries over to the view's own store.
 */
function carryState(from: ViewStore, to: ViewStore): void {
  const before = from.getStateObject();
  const after = to.getStateObject();
  let changed: Record<string, Json> | null = null;
  for (const k in before) if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) (changed ??= {})[k] = before[k]!;
  for (const k in after) if (!(k in before)) (changed ??= {})[k] = null;
  if (changed) to.writeStateValues(changed);
}

import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { isThemeId, type Action, type Document, type Json } from "@viewdat/protocol";
import type { Env, Origin, View, ViewError } from "@viewdat/client";
import { LOADING, ViewStore, devBuild, type ClientRuntime } from "@viewdat/client/internal";
import type { ThemeResource } from "@viewdat/catalog/runtime";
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
import type { RenderSetup, ViewdatPlatform } from "./platform.js";
import { StoreView, useDocumentStore, type ViewEventHandler } from "./store-view.js";
import { useViewTheme, type LocalThemeProps } from "./theme.js";
import { ViewBody } from "./view-body.js";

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
  const { rt, registry, breakpoints, themes } = useViewdatContext();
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
      if (devBuild && fromPre) {
        const setup: RenderSetup = {
          as: routeScreen ? "route" : "region",
          registry,
          initialEnv: rt.initialEnv,
          breakpoints: breakpoints?.byName,
          theme: themes?.builtIn,
          initialTheme,
          allowUrls: client.options.allowUrls,
        };
        rt.platform?.checkHydration?.(doc, setup, (d) => rt.diagnostic(d, path));
      }
      const installed = s.getSnapshot().store;
      if (fromPre && pre && installed) {
        installed.inherit(pre); // the tree hydration rendered stays mounted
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

import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { Env, UrlAllowList, ViewdatClient } from "@viewdat/client";
import type { ThemeValues } from "@viewdat/catalog/runtime";
import { EnvStore, runtimeOf } from "@viewdat/client/internal";
import { PresentedContext, ViewSettingsContext, ViewdatContext, useViewdatContext, type ViewdatContextValue } from "./context.js";
import type { Animator } from "./animation.js";
import { breakpointTable } from "./env.js";
import type { EnvFacts, ViewdatPlatform } from "./platform.js";
import { ThemeHost } from "./theme.js";
import { devBuild } from "@viewdat/client/internal";
import { Runtime } from "./runtime.js";
import { ViewdatView } from "./view.js";
import type { AppActions, DiagnosticHandler, NavigationAdapter, ViewdatRegistry, ViewDefaults } from "./types.js";

/** Props of `ViewdatProvider`. */
export interface ViewdatProviderProps {
  /** Required for `<ViewdatView path>`; optional for apps that only render documents they hold (`<ViewdatView document>`). */
  client?: ViewdatClient;
  registry: ViewdatRegistry<any>;
  actions?: AppActions;
  navigation?: NavigationAdapter;
  /**
   * Default `loading` and `error` UI for every `<ViewdatView>` that doesn't
   * pass its own, including the views the provider presents as
   * `modal`/`sheet` (which have no other way to get them).
   */
  viewDefaults?: ViewDefaults;
  /**
   * Honors `animate` hints (protocol §6.1.1): `viewTransitions()` from `@viewdat/react-dom/animate`, `layoutAnimations()` from
   * `@viewdat/react-native/animate`. Off by default, and fixed for the provider's lifetime.
   */
  animator?: Animator;
  /**
   * Diagnostics from the React layer (unknown types, invalid props, embedded
   * views). Default: the client's `onDiagnostic`. View-level diagnostics
   * always go to the client's `onDiagnostic`.
   */
  onDiagnostic?: DiagnosticHandler;
  /**
   * The app's built-in theme (`defineTheme(catalog, values, { serverOverridable })`), which `useTheme()` returns
   * overlaid by the view's server theme (protocol §15). Read as given: pass a stable object.
   */
  theme?: ThemeValues;
  /**
   * The environment (protocol §4.4) that server rendering, and the hydration that follows, use for `$env`
   * references, e.g. `{ breakpoint: "md", colorScheme: "light" }`. Everything re-resolves from the device's
   * facts after hydration. Fixed for the provider's lifetime. (A `visible` on `breakpoint` needs none: CSS decides.)
   */
  initialEnv?: Env;
  /** The minimum width in px of each breakpoint, where there is no `client`. Default: the client's `breakpoints`. Fixed for the provider's lifetime. */
  breakpoints?: Readonly<Record<string, number>>;
  /** Which URLs may be opened and loaded, where there is no `client` (server rendering). Default: the client's `allowUrls`, else its default. Fixed for the provider's lifetime. */
  allowUrls?: UrlAllowList;
  children?: ReactNode;
}

export interface CoreProviderProps extends ViewdatProviderProps {
  platform?: ViewdatPlatform;
  /**
   * Server rendering's second try, after a component threw: called with what components throw. Each node is in a
   * `Suspense` with its fallback, as error boundaries don't run on the server (see `ViewGuard`).
   */
  onComponentError?: (error: unknown) => void;
}

function applyFacts(env: EnvStore, facts: EnvFacts): void {
  if (facts.viewport) env.setViewport(facts.viewport);
  const { colorScheme, reducedMotion } = facts;
  if (colorScheme !== undefined || reducedMotion !== undefined)
    env.set({ ...(colorScheme !== undefined && { colorScheme }), ...(reducedMotion !== undefined && { reducedMotion }) });
}

const seeded = new WeakSet<EnvStore>();
const watched = new WeakMap<EnvStore, { holders: number; stop: () => void }>();

/** Holds the platform's watch of the device facts for `env`: one per store, however many providers share the client it belongs to. */
function watchEnv(env: EnvStore, platform: ViewdatPlatform): () => void {
  let w = watched.get(env);
  if (!w) {
    const stop = platform.watchEnv?.((facts) => applyFacts(env, facts)) ?? (() => {});
    watched.set(env, (w = { holders: 0, stop }));
  }
  w.holders++;
  if (platform.readEnv) applyFacts(env, platform.readEnv());
  const held = w;
  return () => {
    if (--held.holders === 0) {
      held.stop();
      watched.delete(env);
    }
  };
}

/** Fields read in effects and event handlers: written after commit, so a render React discards never leaks. */
function syncCommitted(rt: Runtime, props: CoreProviderProps): void {
  rt.client = props.client ? runtimeOf(props.client) : null;
  rt.registry = props.registry;
  rt.actions = props.actions;
  rt.navigation = props.navigation;
  rt.onDiagnostic = props.onDiagnostic;
}

/** The provider under each platform package's `ViewdatProvider`, which passes `platform`. */
export function CoreProvider(props: CoreProviderProps): ReactNode {
  const rtRef = useRef<Runtime | null>(null);
  if (rtRef.current === null) {
    // Initialized from the first props (nothing else can see it yet). Callbacks are read at call
    // time, so changing them never changes the context value.
    const rt = new Runtime();
    syncCommitted(rt, props);
    rt.animator = props.animator;
    rt.View = ViewdatView;
    rt.platform = props.platform;
    rt.initialEnv = props.initialEnv;
    rt.onComponentError = props.onComponentError;
    rt.allowUrls = props.allowUrls;
    rt.hydrationSetup = { theme: props.theme, breakpoints: props.breakpoints };
    rt.ownEnv = new EnvStore(props.breakpoints);
    if (props.initialEnv) rt.ownEnv.set(props.initialEnv);
    rtRef.current = rt;
  }
  const rt = rtRef.current;
  useLayoutEffect(() => syncCommitted(rt, props));

  // Fixed for the provider's lifetime (the first is read once, the second is a hook called by every view).
  const fixed = useRef({ animator: props.animator, useScreenVisible: props.navigation?.useScreenVisible });
  useEffect(() => {
    if (!devBuild) return;
    const f = fixed.current;
    if (f.animator !== props.animator || f.useScreenVisible !== props.navigation?.useScreenVisible) {
      fixed.current = { animator: props.animator, useScreenVisible: props.navigation?.useScreenVisible };
      rt.diagnostic({
        code: "provider_prop_changed",
        message:
          "ViewdatProvider: `animator` and `navigation.useScreenVisible` are fixed for the provider's lifetime; changing them has no effect (or breaks hook order)",
      });
    }
  });

  // Holds the client while mounted: the last provider to unmount closes its channel connection.
  const client = props.client ? runtimeOf(props.client) : null;
  useEffect(() => client?.retain(), [client]);

  // The device's facts are in the environment before its first render (so a view that opens
  // at once resolves its `$env` references), and kept current while any provider uses the client.
  const platform = rt.platform;
  const env = client?.env ?? rt.ownEnv;
  if (platform?.readEnv && !seeded.has(env)) {
    seeded.add(env);
    applyFacts(env, platform.readEnv());
  }
  // Before other effects, so the facts are set when views subscribe.
  useLayoutEffect(() => (platform ? watchEnv(env, platform) : undefined), [env, platform]);

  const { registry, navigation, viewDefaults } = props;
  const breakpointOption = client?.options.breakpoints ?? props.breakpoints;
  const order = props.registry.info.breakpoints;
  const breakpoints = useMemo(() => breakpointTable(breakpointOption, order), [breakpointOption, order]);
  const builtIn = props.theme;
  const themes = useMemo(() => (builtIn ? new ThemeHost(builtIn, (url) => rt.allowsUrl(url)) : null), [builtIn, rt]);
  const value = useMemo<ViewdatContextValue>(
    // `client` is part of the value, so views reopen against a new client.
    () => ({ rt, client, env, registry, breakpoints, themes }),
    [rt, client, env, registry, breakpoints, themes],
  );
  const settings = useMemo(() => ({ navigation, viewDefaults }), [navigation, viewDefaults]);
  return (
    <ViewdatContext value={value}>
      <ViewSettingsContext value={settings}>
        {props.children}
        <PresentationLayer />
      </ViewSettingsContext>
    </ViewdatContext>
  );
}

/** Views presented as `modal`/`sheet` when the navigation adapter doesn't map them to routes. */
function PresentationLayer(): ReactNode {
  const { rt } = useViewdatContext();
  const { navigation } = useContext(ViewSettingsContext);
  const entries = useSyncExternalStore(rt.presented.subscribe, rt.presented.getSnapshot, rt.presented.getSnapshot);
  const Presenter = navigation?.Presenter;
  if (!entries.length || !Presenter) return null;
  return (
    <PresentedContext value={true}>
      {entries.map((e, index) => (
        <Presenter key={e.key} presentation={e.presentation} index={index} onDismiss={() => rt.presented.dismiss(e.key)}>
          <ViewdatView path={e.path} />
        </Presenter>
      ))}
    </PresentedContext>
  );
}

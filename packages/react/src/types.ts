import type { ComponentType, ReactNode } from "react";
import type { ActionName, BindableProp, Catalog, CatalogInfo, ComponentName, EventName, ParamsOf, PropsOf, SlotName } from "@viewdat/catalog";
import type { AppActionContext, Diagnostic, NavigateRequest, ViewError } from "@viewdat/client";

// ── Accessibility ──────────────────────────────────────────────────────────

/** The standard accessibility props a catalog adds with `a11y: true`. */
export type { A11yProps } from "@viewdat/catalog";

// ── Component implementations ──────────────────────────────────────────────

type Props<Cat, N extends ComponentName<Cat>> = PropsOf<Cat, N>;

/** Names of the bindable props of component N. */
export type BindablePropName<Cat, N extends ComponentName<Cat>> = BindableProp<Cat, N>;

/** Setters for bindable props. A setter is present only when the prop is bound by a plain `{ $state }` reference. */
export type BindOf<Cat, N extends ComponentName<Cat>> = {
  [K in BindablePropName<Cat, N>]?: (value: K extends keyof Props<Cat, N> ? Exclude<Props<Cat, N>[K], undefined> : never) => void;
};

/**
 * The props a component receives. A bindable prop may be absent even when the catalog requires it: the state key it
 * is bound to may have no value yet, or may have been cleared.
 */
export type ResolvedProps<Cat, N extends ComponentName<Cat>> = Omit<Props<Cat, N>, BindablePropName<Cat, N>> &
  Partial<Pick<Props<Cat, N>, BindablePropName<Cat, N> & keyof Props<Cat, N>>>;

/** One handler per declared event; `undefined` when the node has no action for it. */
export type EventsOf<Cat, N extends ComponentName<Cat>> = { [E in EventName<Cat, N>]?: () => void };

/** The URL of each event whose action only goes to one. */
export type LinksOf<Cat, N extends ComponentName<Cat>> = { readonly [E in EventName<Cat, N>]?: string };

/** Every declared slot, as rendered elements (empty when the node has none). */
export type SlotsOf<Cat, N extends ComponentName<Cat>> = { [S in SlotName<Cat, N>]: ReactNode[] };

/** What a registry component receives (docs/guide/catalogs.md, "Implementing a registry per platform"). */
export interface ViewdatComponentProps<Cat, N extends ComponentName<Cat>> {
  /** Resolved props (including the a11y props when the component enables `a11y`). */
  props: ResolvedProps<Cat, N>;
  bind: BindOf<Cat, N>;
  events: EventsOf<Cat, N>;
  /**
   * The URL of each event whose action is a `navigate` or `openUrl`, so that a web component can render a real link:
   * `<a href={links.press}>`, with `events.press` for plain clicks.
   */
  links: LinksOf<Cat, N>;
  children: ReactNode[];
  slots: SlotsOf<Cat, N>;
  /** For analytics or test ids. Don't use it for logic. */
  node: NodeInfo<N>;
}

/** A registry component: renders one catalog component from its resolved props, bindings, events and children. */
export type ViewdatComponent<Cat, N extends ComponentName<Cat>> = (p: ViewdatComponentProps<Cat, N>) => ReactNode;

/** The implementations a registry needs: exactly one per catalog component. */
export type RegistryImpls<Cat> = { [N in ComponentName<Cat>]: ViewdatComponent<Cat, N> };

/** A node's id (when it has one) and type. */
export interface NodeInfo<T extends string = string> {
  id?: string;
  type: T;
}

/** Precomputed, per-type lookups the renderer uses on every node. */
export interface TypeEntry {
  readonly impl: ComponentType<any>;
  /** Declared slot names (each always passed, possibly empty). */
  readonly slots: readonly string[];
  /** Bindable prop names. */
  readonly bindable: readonly string[];
  /** Dev-mode prop validation. */
  readonly validate: ((props: unknown) => { success: true } | { success: false; error: { message: string; issues?: unknown } }) | null;
  /** What the component does without a script (`staticBehavior`), for `needsClient`. */
  readonly staticBehavior: StaticBehavior;
}

/**
 * What a component's server-rendered markup does before (or without) the client, for `needsClient`. By default a
 * component is plain markup: anything its node does (events, state) needs the client.
 */
export interface StaticBehavior {
  /**
   * Events, and props holding actions (inline links in text runs), whose `navigate` and `openUrl` actions the
   * component renders as real links (`<a href>`, from `links` or `useActionHref`), so they work with no script.
   */
  readonly links?: readonly string[];
  /** The markup needs a script to work at all (a widget that is built in an effect, for example). */
  readonly needsScript?: boolean;
}

/** A catalog and the app's component for each of its types (`createRegistry`). */
export interface ViewdatRegistry<Cat = Catalog<any, any, any>> {
  readonly catalog: Cat;
  readonly info: CatalogInfo;
  /** Lookup by node type; `undefined` for types this app doesn't implement. */
  get(type: string): TypeEntry | undefined;
}

// ── App actions ────────────────────────────────────────────────────────────

/** Implements one app action. It may return a promise; a throw or rejection is the action failing (`action_failed`). */
export type AppActionHandler<P = any> = (params: P, ctx: AppActionContext) => unknown;
/** One handler per app action the catalog declares, with typed params (`defineActions`). */
export type AppActionHandlers<Cat> = { [A in ActionName<Cat>]: AppActionHandler<ParamsOf<Cat, A>> };
/** What `ViewdatProvider` accepts as `actions`. */
export type AppActions = Readonly<Record<string, AppActionHandler>>;

// ── Navigation ─────────────────────────────────────────────────────────────

/** The presentations shown over the current view rather than pushed. */
export type PresentedKind = "modal" | "sheet";

/** Loading and error UI for a view (`<ViewdatView>` props, or provider-wide defaults). */
export interface ViewDefaults {
  /** Shown before the document arrives. */
  loading?: ReactNode;
  /** Shown when loading failed; `retry` loads again. */
  error?: (err: ViewError, retry: () => void) => ReactNode;
}

/** What a `NavigationAdapter.Presenter` receives for one presented view. */
export interface PresenterProps {
  presentation: PresentedKind;
  /** Position in the presentation stack (0 = lowest). */
  index: number;
  /** Dismisses this presented view (and anything presented over it). */
  onDismiss(): void;
  children: ReactNode;
}

/**
 * Connects Viewdat's `navigate`/`back`/`openUrl` to the app's router.
 * Platform packages provide implementations (React Router, Expo Router).
 */
export interface NavigationAdapter {
  /** Goes to an in-app path (a `navigate` action), pushing or replacing as asked. */
  navigate(req: NavigateRequest): void | Promise<void>;
  /** Goes back (a `back` action). */
  back(): void | Promise<void>;
  /** Opens an external URL. Only URLs the client's allowlist accepts reach it. */
  openUrl(url: string): void | Promise<void>;
  /** The URL of a Viewdat path in the app's router, for links (default: the path itself). Read when a node renders. */
  href?(to: string): string;
  /**
   * Presentations the adapter maps itself (e.g. to modal routes). Requests with
   * any other `modal`/`sheet` presentation render in the provider's
   * presentation layer through `Presenter`, or fall back to push when there is
   * no `Presenter`.
   */
  presents?: readonly PresentedKind[];
  /** Renders one presented view in the provider's presentation layer (e.g. a dialog). */
  Presenter?: ComponentType<PresenterProps>;
  /**
   * A hook called by every `ViewdatView`: whether the route showing it is
   * focused and the app is in the foreground. Drives `view.setVisible`.
   */
  useScreenVisible?: () => boolean;
}

/** Receives a diagnostic, with the path of the view it came from when there is one. */
export type DiagnosticHandler = (d: Diagnostic & { path?: string }) => void;
